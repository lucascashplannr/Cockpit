import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { WebSocket } from 'ws'
import type { MovedProject, MoveJob, MovePlan, MoveStep, Project } from '@cockpit/shared'
import { COCKPIT_HOME, loadConfig, updateConfig } from '../config.js'
import { run } from '../exec.js'
import { append } from '../journal.js'
import * as registry from '../registry.js'
import { pack, plan as planOne, sessionIds } from './pack.js'
import { stop as stopAgent } from '../agents.js'
import { place } from './place.js'

/**
 * §13 — moving projects to another core, a server: this core packs each
 * project (pack.ts), sends it over the server's own socket, and the server
 * puts it in place (place.ts). Then the project leaves this core's list; its
 * folder and its history stay on this disk, and "Bring back" undoes it.
 */

const NEED = { major: 2, minor: 54 }
const CHUNK = 2 * 1024 * 1024

/* ── this machine's side ────────────────────────────────────────────────── */

let job: MoveJob | null = null

export async function plan(projectIds: string[]): Promise<MovePlan[]> {
  const out: MovePlan[] = []
  for (const id of projectIds) out.push(await planOne(id))
  return out
}

export function status(): MoveJob | null {
  return job
}

export function start(to: { url: string; token: string; name: string }, projectIds: string[], changed: () => void): MoveJob {
  if (job && !job.done) throw new Error('A move is already under way')
  if (!/^wss?:\/\//.test(to.url)) throw new Error('That is not a server address')
  const steps: MoveStep[] = projectIds.map((id) => ({
    projectId: id,
    name: registry.getProject(id)?.name ?? id,
    step: 'Waiting',
    done: false,
    error: null,
    report: [],
  }))
  const current: MoveJob = { id: 'mv_' + randomBytes(6).toString('hex'), to: to.name, startedAt: Date.now(), done: false, projects: steps }
  job = current
  void (async () => {
    let peer: Peer | null = null
    try {
      peer = await connect(to.url, to.token)
      const st = (await peer.call('core.status')) as { protocol: { major: number; minor: number } }
      if (st.protocol.major !== NEED.major || st.protocol.minor < NEED.minor) {
        throw new Error(to.name + ' runs an older Cockpit: update it first')
      }
      for (const s of steps) {
        await moveOne(peer, s, () => changed()).catch((e: unknown) => {
          s.error = e instanceof Error ? e.message : String(e)
          s.step = 'Not moved'
        })
        s.done = true
        changed()
      }
    } catch (e) {
      for (const s of steps) {
        if (s.done) continue
        s.done = true
        s.step = 'Not moved'
        s.error = e instanceof Error ? e.message : String(e)
      }
    } finally {
      peer?.close()
      current.done = true
      changed()
    }
  })()
  return current
}

async function moveOne(peer: Peer, s: MoveStep, changed: () => void): Promise<void> {
  const p = registry.getProject(s.projectId)
  if (!p) throw new Error('It is no longer in the list here')
  const work = join(COCKPIT_HOME, 'outgoing', s.projectId)
  rmSync(work, { recursive: true, force: true })
  const say = (step: string) => {
    s.step = step
    changed()
  }
  try {
    const content = join(work, 'package')
    await pack(s.projectId, content, say)
    say('Compressing')
    const file = join(work, 'package.tgz')
    const t = await run('tar', ['-czf', file, '-C', content, '.'], { timeoutMs: 30 * 60_000 })
    if (!t.ok) throw new Error('Could not compress it: ' + t.stderr.trim())
    const bytes = statSync(file).size

    const { moveId } = (await peer.call('move.receive.begin', { name: p.name, machine: process.platform, bytes })) as { moveId: string }
    const fd = openSync(file, 'r')
    try {
      const buf = Buffer.alloc(CHUNK)
      for (let offset = 0; offset < bytes; ) {
        const n = readSync(fd, buf, 0, CHUNK, offset)
        await peer.call('move.receive.put', { moveId, offset, data: buf.subarray(0, n).toString('base64') })
        offset += n
        say('Sending ' + mb(offset) + ' of ' + mb(bytes))
      }
    } finally {
      closeSync(fd)
    }
    await peer.call('move.receive.finish', { moveId })
    for (;;) {
      await new Promise((r) => setTimeout(r, 1500))
      const r = (await peer.call('move.receive.status', { moveId })) as { step: string; done: boolean; error: string | null; report: string[] }
      s.report = r.report
      say(r.step)
      if (!r.done) continue
      if (r.error) throw new Error(r.error)
      break
    }

    // It is there: it leaves the list here, and its folder stays. An engine
    // kept warm between turns is let go: the next turn is the server's.
    for (const id of sessionIds(s.projectId)) stopAgent(id)
    // It is there: it leaves the list here, and its folder stays.
    keepMoved({ root: p.root, name: p.name, to: job?.to ?? '', at: Date.now() }, p)
    registry.forgetProject(p.id)
    append({ type: 'project.moved_out', projectId: p.id, payload: { root: p.root, to: job?.to ?? '' } })
    say('Moved')
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

function mb(n: number): string {
  return (n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + ' MB'
}

/* ── moved away, and back ───────────────────────────────────────────────── */

const MOVED_FILE = () => join(COCKPIT_HOME, 'moved.json')

interface MovedRecord extends MovedProject {
  /** This machine's config row, as it was: name and settings come back with it. */
  row: unknown
}

function readMoved(): MovedRecord[] {
  try {
    const a = JSON.parse(readFileSync(MOVED_FILE(), 'utf8'))
    return Array.isArray(a) ? a : []
  } catch {
    return []
  }
}

function keepMoved(m: MovedProject, p: Project): void {
  const row = loadConfig().projects.find((x) => x.root === p.root) ?? null
  const list = readMoved().filter((x) => x.root !== m.root)
  writeFileSync(MOVED_FILE(), JSON.stringify([...list, { ...m, row }], null, 1))
}

export function moved(): MovedProject[] {
  return readMoved().map(({ row: _row, ...m }) => m)
}

export function bringBack(root: string): Project {
  const rec = readMoved().find((x) => x.root === root)
  if (!rec) throw new Error('That project was not moved from here')
  if (!existsSync(root)) throw new Error('Its folder is no longer at ' + root)
  const back = rec.row as { name?: string; settings?: unknown } | null
  updateConfig((c) => {
    if (!c.projects.some((x) => x.root === root)) {
      c.projects.push({ root, addedAt: Date.now(), ...(back?.name ? { name: back.name } : {}), ...(back?.settings ? { settings: back.settings as never } : {}) })
    }
  })
  writeFileSync(MOVED_FILE(), JSON.stringify(readMoved().filter((x) => x.root !== root), null, 1))
  return registry.addProject(root)
}

/* ── the server's side ──────────────────────────────────────────────────── */

interface Receiving {
  dir: string
  bytes: number
  received: number
  step: string
  done: boolean
  error: string | null
  report: string[]
  projectId: string | null
}

const receiving = new Map<string, Receiving>()

export function receiveBegin(p: { name: string; machine: string; bytes: number }): { moveId: string } {
  const moveId = 'in_' + randomBytes(8).toString('hex')
  const dir = join(COCKPIT_HOME, 'incoming', moveId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.tgz'), '')
  receiving.set(moveId, { dir, bytes: p.bytes, received: 0, step: 'Receiving', done: false, error: null, report: [], projectId: null })
  return { moveId }
}

export function receivePut(p: { moveId: string; offset: number; data: string }): { received: number } {
  const r = need(p.moveId)
  if (p.offset !== r.received) throw new Error('A piece arrived out of order')
  const buf = Buffer.from(p.data, 'base64')
  appendFileSync(join(r.dir, 'package.tgz'), buf)
  r.received += buf.length
  return { received: r.received }
}

export function receiveFinish(p: { moveId: string }, placed: (projectId: string) => void): { ok: true } {
  const r = need(p.moveId)
  if (r.received !== r.bytes) throw new Error('Only ' + r.received + ' of ' + r.bytes + ' bytes arrived')
  void (async () => {
    try {
      r.step = 'Unpacking'
      const content = join(r.dir, 'package')
      mkdirSync(content, { recursive: true })
      const t = await run('tar', ['-xzf', join(r.dir, 'package.tgz'), '-C', content, '--no-same-owner'], { timeoutMs: 30 * 60_000 })
      if (!t.ok) throw new Error('Could not unpack it: ' + t.stderr.trim())
      const res = await place(content, (s) => (r.step = s))
      r.projectId = res.projectId
      r.report = res.report
      r.step = 'Done'
      placed(res.projectId)
    } catch (e) {
      r.error = e instanceof Error ? e.message : String(e)
      r.step = 'Stopped'
    } finally {
      r.done = true
      rmSync(r.dir, { recursive: true, force: true })
    }
  })()
  return { ok: true }
}

export function receiveStatus(p: { moveId: string }): Omit<Receiving, 'dir' | 'bytes' | 'received'> {
  const { dir: _d, bytes: _b, received: _r, ...rest } = need(p.moveId)
  return rest
}

function need(moveId: string): Receiving {
  const r = receiving.get(moveId)
  if (!r) throw new Error('No move under way with that id')
  return r
}

/* ── the socket to the other core ───────────────────────────────────────── */

interface Peer {
  call(method: string, params?: unknown): Promise<unknown>
  close(): void
}

function connect(url: string, token: string): Promise<Peer> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, ['cockpit'], { headers: { authorization: 'Bearer ' + token }, maxPayload: 64 * 1024 * 1024 })
    const waiting = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>()
    let next = 0
    const timer = setTimeout(() => {
      ws.terminate()
      reject(new Error('The server did not answer'))
    }, 20_000)
    ws.on('open', () => {
      clearTimeout(timer)
      resolve({
        call: (method, params) =>
          new Promise((ok, fail) => {
            const id = ++next
            waiting.set(id, { ok, fail })
            ws.send(JSON.stringify({ t: 'req', id, method, params }))
          }),
        close: () => ws.close(),
      })
    })
    ws.on('message', (raw) => {
      let m: { t?: string; id?: number; ok?: boolean; result?: unknown; error?: { message?: string } }
      try {
        m = JSON.parse(String(raw))
      } catch {
        return
      }
      if (m.t !== 'res' || m.id === undefined) return
      const w = waiting.get(m.id)
      if (!w) return
      waiting.delete(m.id)
      if (m.ok) w.ok(m.result)
      else w.fail(new Error(m.error?.message ?? 'The server refused'))
    })
    const lost = (why: string) => {
      clearTimeout(timer)
      for (const w of waiting.values()) w.fail(new Error(why))
      waiting.clear()
    }
    ws.on('error', (e) => {
      lost('The connection to the server failed: ' + e.message)
      reject(new Error('Could not reach the server: ' + e.message))
    })
    ws.on('close', (code, reason) => lost('The server closed the connection' + (reason.length ? ': ' + reason.toString() : ' (' + code + ')')))
  })
}
