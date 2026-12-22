import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { newId } from '@cockpit/shared'
import type { ProcessLog, SupervisedProcess } from '@cockpit/shared'
import { getDb } from './db.js'
import { append } from './journal.js'
import { spawnable } from './exec.js'

/**
 * §13 rule 2 — dev servers and agents outlive the window. The supervisor owns
 * them; the UI only ever asks about them.
 * §16 — a persistent registry of processes and ports, reaped at boot.
 */

interface Managed {
  id: string
  child: ChildProcess
  label: string
  workspaceId: string | null
  ring: string[]
  startedAt: number
  cwd: string
  exit: { code: number | null; at: number } | null
}

const live = new Map<string, Managed>()
const RING_MAX = 500

/**
 * The output of processes that have already died.
 *
 * A dev server that fails to boot writes the only explanation there will ever
 * be and then exits, and until now that took the ring buffer with it: the
 * window asked what happened and the answer was an empty string. Keeping the
 * last few corpses is what turns "it didn't start" into a stack trace.
 */
const dead = new Map<string, Managed>()
const DEAD_MAX = 24

/**
 * Registered by the server so a chunk reaches the window while it is being
 * written rather than on the next poll. Output is pushed beside the journal
 * for the same reason agent deltas are (§3.3): a log line is not an event.
 */
export type OutputSink = (o: {
  procId: string
  workspaceId: string | null
  label: string
  chunk: string
}) => void

let sink: OutputSink | null = null

export function onOutput(fn: OutputSink | null): void {
  sink = fn
}

export interface StartOptions {
  workspaceId: string | null
  label: string
  cwd: string
  command: string
  args: string[]
  env?: Record<string, string>
}

/**
 * Windows only: a hop between the core and the server, so the server gets a
 * console nobody sees.
 *
 * `detached` is what lets a server outlive the core (§13): without it libuv
 * puts the child in a job that is killed with the core. But on Windows it also
 * means DETACHED_PROCESS — no console at all — and `windowsHide` cannot help,
 * since CREATE_NO_WINDOW is ignored beside it. `cmd.exe` gets by without one;
 * the `node.exe` it starts for `npm`, and the `next-server` under that, are
 * console programs with no console to inherit, so Windows opens a fresh,
 * visible one for each. One window per process in the tree.
 *
 * So the detached child is this: a node that has no console either, and
 * spawns the real command *not* detached, with every stdio piped. That is the
 * case where libuv adds CREATE_NO_WINDOW, so the command gets a hidden console
 * and everything under it inherits that one instead of making its own. The
 * pipes are copied straight through, and the exit code with them. It stays the
 * recorded pid, so `taskkill /T` and adoption at boot work as before.
 */
const HIDDEN_CONSOLE = `
const { spawn } = require('node:child_process')
const [cmd, verbatim, ...args] = process.argv.slice(1)
const c = spawn(cmd, args, {
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
  windowsVerbatimArguments: verbatim === '1',
})
c.stdout.pipe(process.stdout)
c.stderr.pipe(process.stderr)
c.on('error', (e) => { process.stderr.write(String(e.message || e) + '\\n'); process.exitCode = 127 })
c.on('exit', (code) => { process.exitCode = code ?? 1 })
`

export function start(opts: StartOptions): SupervisedProcess {
  const id = newId('proc_')
  const target = spawnable(opts.command, opts.args)
  const win = process.platform === 'win32'
  const child = spawn(
    win ? process.execPath : target.command,
    win
      ? ['-e', HIDDEN_CONSOLE, target.command, target.windowsVerbatimArguments ? '1' : '0', ...target.args]
      : target.args,
    {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env, FORCE_COLOR: '1' },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  )

  const managed: Managed = {
    id,
    child,
    label: opts.label,
    workspaceId: opts.workspaceId,
    ring: [],
    startedAt: Date.now(),
    cwd: opts.cwd,
    exit: null,
  }
  live.set(id, managed)

  const record = (chunk: Buffer) => {
    const text = chunk.toString('utf8')
    managed.ring.push(text)
    if (managed.ring.length > RING_MAX) managed.ring.shift()
    sink?.({ procId: id, workspaceId: opts.workspaceId, label: opts.label, chunk: text })
    append({
      type: 'runtime.log',
      level: 'debug',
      actor: { kind: 'system' },
      workspaceId: opts.workspaceId,
      payload: { procId: id, label: opts.label, chunk: text.slice(0, 4000) },
    })
  }
  child.stdout?.on('data', record)
  child.stderr?.on('data', record)

  const db = getDb()
  db.prepare(
    'INSERT INTO processes (id, workspace_id, label, pid, cwd, command, started_at, status, exit_code) VALUES (?,?,?,?,?,?,?,?,NULL)',
  ).run(
    id,
    opts.workspaceId,
    opts.label,
    child.pid ?? null,
    opts.cwd,
    [opts.command, ...opts.args].join(' '),
    Date.now(),
    'running',
  )

  append({
    type: 'process.spawned',
    actor: { kind: 'system' },
    workspaceId: opts.workspaceId,
    payload: { id, label: opts.label, pid: child.pid, command: opts.command, cwd: opts.cwd },
  })

  /**
   * The end of this process, however it ends — including never having begun.
   *
   * One path, because everything downstream of a process ending is the same
   * bookkeeping whether it ran for an hour or was never a process at all: the
   * waiters are released, the corpse is kept for its output (`dead`), the row
   * stops saying `running`, and the journal gets a line.
   */
  const finish = (code: number | null): void => {
    if (!live.has(id)) return
    live.delete(id)
    for (const w of waiters.get(id) ?? []) w(code)
    waiters.delete(id)
    managed.exit = { code, at: Date.now() }
    dead.set(id, managed)
    // Oldest first: a Map iterates in insertion order, so this is the corpse
    // that has been lying around longest.
    while (dead.size > DEAD_MAX) dead.delete(dead.keys().next().value as string)
    getDb().prepare('UPDATE processes SET status = ?, exit_code = ? WHERE id = ?').run(
      code === 0 ? 'exited' : 'failed',
      code ?? -1,
      id,
    )
    append({
      type: 'process.exited',
      level: code === 0 ? 'info' : 'warn',
      actor: { kind: 'system' },
      workspaceId: opts.workspaceId,
      payload: { id, label: opts.label, code },
    })
  }

  child.on('exit', finish)

  /**
   * It never started — a mistyped command line, most often (§11: the manifest
   * is hand-writable, so a typo in it is a normal Tuesday, not an incident).
   *
   * Three things were wrong without this, and only the first was visible.
   * `ChildProcess` emits `error` and *no* `exit` when the spawn itself fails,
   * and an unhandled `error` on an EventEmitter throws — so `spawn ddd ENOENT`
   * came out of the core as an uncaught exception, survived only because
   * `index.ts` installs a handler that writes it to stderr and shrugs.
   *
   * Underneath that: with no `exit`, nothing ever cleaned the process up. It
   * stayed in `live` for the rest of the session, so the Servers tool reported
   * a dev server `running` that had never existed, and its row in `processes`
   * still says `running` in a database that outlives the window. And `waitFor`
   * never resolved, so a `runs:` list with one bad line in it waited forever,
   * on a step that had already failed, with no way to end it.
   *
   * The message goes through `record` rather than straight into the ring, so
   * it reaches the window the way every other line of output does — the toast
   * that is already streaming this process says what went wrong instead of
   * staying blank.
   */
  child.on('error', (err: Error) => {
    record(Buffer.from(String(err.message ?? err) + '\n', 'utf8'))
    finish(null)
  })

  return {
    id,
    label: opts.label,
    pid: child.pid ?? null,
    status: 'running',
    startedAt: Date.now(),
    exitCode: null,
    cwd: opts.cwd,
  }
}

export function stop(id: string): boolean {
  const m = live.get(id)
  if (m) {
    killTree(m.child.pid)
    return true
  }
  return stopAdopted([id]) > 0
}

/** §16 — "Arrêt par groupe": every process attached to a workspace at once. */
export function stopWorkspace(workspaceId: string): number {
  let n = 0
  const own = new Set<string>()
  for (const m of [...live.values()]) {
    if (m.workspaceId === workspaceId) {
      own.add(m.id)
      killTree(m.child.pid)
      n++
    }
  }

  // §13 — a process started by a PREVIOUS core is adopted at boot, so it is in
  // the table but not in `live`. Stopping only what this core spawned left it
  // running and unstoppable: the port stayed bound, health kept reporting up,
  // and a parked topic went on holding a resource nobody could release.
  const rows = getDb()
    .prepare("SELECT id FROM processes WHERE workspace_id = ? AND status = 'running'")
    .all(workspaceId) as { id: string }[]
  n += stopAdopted(rows.map((r) => r.id).filter((id) => !own.has(id)))
  return n
}

/**
 * §8 — the same group stop, narrowed to servers named in the manifest.
 *
 * By label, because that is the only thread between a `servers:` key and a
 * running process: `declaredRuntime` starts each one with `label: s.name`.
 * Adopted rows are matched the same way, so a server this core did not spawn
 * is still stoppable by name — the case `stopWorkspace` had to grow a second
 * half for, and for the same reason.
 */
export function stopLabelled(workspaceId: string, names: string[]): number {
  const wanted = new Set(names)
  let n = 0
  const own = new Set<string>()
  for (const m of [...live.values()]) {
    if (m.workspaceId === workspaceId && wanted.has(m.label)) {
      own.add(m.id)
      killTree(m.child.pid)
      n++
    }
  }
  const rows = getDb()
    .prepare("SELECT id, label FROM processes WHERE workspace_id = ? AND status = 'running'")
    .all(workspaceId) as { id: string; label: string }[]
  n += stopAdopted(
    rows.filter((r) => wanted.has(r.label) && !own.has(r.id)).map((r) => r.id),
  )
  return n
}

/** How long a server has to leave on SIGTERM, and then on SIGKILL. */
const TERM_GRACE_MS = 5_000
const KILL_GRACE_MS = 1_000

/** What a stop is about to end: taken before it, for `gone` to wait on. */
export function targetsOf(workspaceId: string, names?: string[]): { id: string; pid: number | null }[] {
  return listForWorkspace(workspaceId)
    .filter((p) => !names?.length || names.includes(p.label))
    .map((p) => ({ id: p.id, pid: p.pid }))
}

/**
 * §8 — resolves once these processes, and everything under them, have ended.
 *
 * SIGTERM only asks. A stop that answered on the line after it had the next
 * probe find the server still there and call it running, so the switch stayed
 * on "Stop" until it was pressed again. What ignores the asking is killed.
 */
export async function gone(targets: { id: string; pid: number | null }[]): Promise<boolean> {
  const left = () => targets.filter((t) => live.has(t.id) || groupAlive(t.pid))
  const wait = async (ms: number): Promise<boolean> => {
    const until = Date.now() + ms
    while (left().length) {
      if (Date.now() >= until) return false
      await new Promise((r) => setTimeout(r, 40))
    }
    return true
  }
  if (await wait(TERM_GRACE_MS)) return true
  for (const t of left()) killTree(t.pid ?? undefined, 'SIGKILL')
  return wait(KILL_GRACE_MS)
}

/** The wrapper may leave first: the group is alive while the server under it is. */
function groupAlive(pid: number | null): boolean {
  if (!pid) return false
  return isAlive(process.platform === 'win32' ? pid : -pid)
}

/**
 * The labels this workspace has a live process for.
 *
 * Over `listForWorkspace` rather than over `live`, so it answers the same way
 * the window's own process list does: a row whose pid is gone is not running
 * however the table remembers it, and a process adopted from a previous core
 * is (§13).
 */
export function runningLabels(workspaceId: string): Set<string> {
  return new Set(listForWorkspace(workspaceId).map((p) => p.label))
}

/** Kills by recorded pid and settles the row; the child emits no exit here. */
function stopAdopted(ids: string[]): number {
  if (!ids.length) return 0
  const db = getDb()
  let n = 0
  for (const id of ids) {
    const row = db.prepare('SELECT pid, workspace_id, label FROM processes WHERE id = ?').get(id) as
      | { pid: number | null; workspace_id: string | null; label: string }
      | undefined
    if (!row) continue
    if (isAlive(row.pid)) {
      killTree(row.pid ?? undefined)
      n++
    }
    db.prepare("UPDATE processes SET status = 'exited', exit_code = -1 WHERE id = ?").run(id)
    append({
      type: 'process.exited',
      level: 'info',
      actor: { kind: 'system' },
      workspaceId: row.workspace_id,
      payload: { id, label: row.label, code: null, adopted: true },
    })
  }
  return n
}

function killTree(pid: number | undefined, signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM'): void {
  if (!pid) return
  if (process.platform === 'win32') {
    // No process groups here, and the pid is `cmd.exe` wrapping `npm` wrapping
    // the server: killing it alone leaves the server holding the port. `/T`
    // takes the whole tree.
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on(
      'error',
      () => undefined,
    )
    return
  }
  try {
    // Negative pid targets the detached process group, so a `npm run dev`
    // wrapper does not leave the real server behind.
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {
      /* already gone */
    }
  }
}

export function listForWorkspace(workspaceId: string): SupervisedProcess[] {
  const rows = getDb()
    .prepare("SELECT * FROM processes WHERE workspace_id = ? AND status = 'running' ORDER BY started_at DESC")
    .all(workspaceId) as {
    id: string
    label: string
    pid: number | null
    started_at: number
    cwd: string
    status: string
    exit_code: number | null
  }[]
  return rows
    .filter((r) => live.has(r.id) || isAlive(r.pid))
    .map((r) => ({
      id: r.id,
      label: r.label,
      pid: r.pid,
      status: 'running' as const,
      startedAt: r.started_at,
      exitCode: null,
      cwd: r.cwd,
    }))
}

export function logsFor(procId: string): string {
  return (live.get(procId) ?? dead.get(procId))?.ring.join('') ?? ''
}

/**
 * §8 — everything this core has run for a workspace and can still account for,
 * the ones that died included.
 *
 * `up` reports a failure by handing back the tail of this, which is the whole
 * difference between "it didn't start" and a reason.
 */
export function logsForWorkspace(workspaceId: string): ProcessLog[] {
  const out: ProcessLog[] = []
  for (const m of [...live.values(), ...dead.values()]) {
    if (m.workspaceId !== workspaceId) continue
    out.push({
      procId: m.id,
      label: m.label,
      cwd: m.cwd,
      startedAt: m.startedAt,
      status: m.exit ? (m.exit.code === 0 ? 'exited' : 'failed') : 'running',
      exitCode: m.exit?.code ?? null,
      text: m.ring.join(''),
    })
  }
  return out.sort((a, b) => b.startedAt - a.startedAt)
}

/**
 * §8 — the Clear on the output pane, and it forgets for real.
 *
 * Dropping the text in the window alone would bring every line back the next
 * time the pane asked for the history, which is a Clear that lasts until you
 * look away. A running process keeps running and writes into an empty ring;
 * the finished ones go altogether, since their text was all that was left.
 */
export function clearWorkspace(workspaceId: string): void {
  for (const m of live.values()) if (m.workspaceId === workspaceId) m.ring = []
  for (const [id, m] of dead) if (m.workspaceId === workspaceId) dead.delete(id)
}

/** Whether a process this core started is still up, and how it ended if not. */
export function statusOf(procId: string): { alive: boolean; exitCode: number | null } | null {
  if (live.has(procId)) return { alive: true, exitCode: null }
  const d = dead.get(procId)
  if (d) return { alive: false, exitCode: d.exit?.code ?? null }
  return null
}

/**
 * What this process was called, alive or dead.
 *
 * Only worth having because a workspace can hold several (§8): "exited with
 * code 1" is unreadable when three servers started together, and "worker
 * exited with code 1" names the line to fix.
 */
/**
 * §8 — resolves when a process ends, for the one caller that must wait: a
 * command whose `runs` list has to stop at the first failure.
 *
 * Nothing else here waits, and nothing else should — a dev server that ends
 * is news, not a step completing.
 */
const waiters = new Map<string, ((code: number | null) => void)[]>()

export function waitFor(procId: string): Promise<number | null> {
  const known = statusOf(procId)
  if (!known) return Promise.resolve(null)
  if (!known.alive) return Promise.resolve(known.exitCode)
  return new Promise((resolve) => {
    const list = waiters.get(procId) ?? []
    list.push(resolve)
    waiters.set(procId, list)
  })
}

export function labelOf(procId: string): string {
  return live.get(procId)?.label ?? dead.get(procId)?.label ?? 'server'
}

/** The last `n` non-empty lines, which is what a failure is usually made of. */
export function tail(procId: string, n = 12): string {
  return logsFor(procId)
    .split('\n')
    .map((l) => l.replace(/\r/g, '').trimEnd())
    .filter(Boolean)
    .slice(-n)
    .join('\n')
}

function isAlive(pid: number | null): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * §13 — "nettoyage des process orphelins au démarrage". Anything the previous
 * core started that is no longer alive is marked dead; anything still alive is
 * adopted rather than duplicated.
 */
export function reapOrphans(): { reaped: number; adopted: number } {
  const db = getDb()
  const rows = db.prepare("SELECT id, pid FROM processes WHERE status = 'running'").all() as {
    id: string
    pid: number | null
  }[]
  let reaped = 0
  let adopted = 0
  for (const r of rows) {
    if (isAlive(r.pid)) {
      adopted++
    } else {
      db.prepare("UPDATE processes SET status = 'exited', exit_code = -1 WHERE id = ?").run(r.id)
      reaped++
    }
  }
  if (reaped || adopted) {
    append({ type: 'core.orphan_reaped', actor: { kind: 'system' }, payload: { reaped, adopted } })
  }
  return { reaped, adopted }
}

export function shutdownAll(): void {
  for (const m of [...live.values()]) killTree(m.child.pid)
}
