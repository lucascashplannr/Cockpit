import { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import { newId } from '@cockpit/shared'
import { loadConfig } from './config.js'
import { getProject, requireWorkspace } from './registry.js'
import { append } from './journal.js'
import { integrationEnv, recorder, scan } from './terminalHistory.js'
import * as remote from './remote.js'
import { mountOf } from './remoteMap.js'
import type { Mount } from './remoteMap.js'
import { q, sshArgs } from './ssh.js'

/**
 * §2 — "Il en embarque un, indispensable comme porte de sortie. Il ne remplace
 * pas le shell configuré." So: a real TTY, the user's own shell, their profile.
 * §14 — node-pty, because agent CLIs demand a genuine TTY.
 */

const require = createRequire(import.meta.url)

interface IPty {
  onData(cb: (d: string) => void): void
  onExit(cb: (e: { exitCode: number }) => void): void
  write(d: string): void
  resize(cols: number, rows: number): void
  kill(): void
  pid: number
}

interface PtyModule {
  spawn(file: string, args: string[], opts: Record<string, unknown>): IPty
}

let ptyModule: PtyModule | null = null
let ptyError: string | null = null

function loadPty(): PtyModule | null {
  if (ptyModule || ptyError) return ptyModule
  try {
    ptyModule = require('node-pty') as PtyModule
  } catch (e) {
    ptyError = String(e)
  }
  return ptyModule
}

export const termBus = new EventEmitter<{
  data: [{ termId: string; data: string }]
  exit: [{ termId: string; code: number }]
}>()
termBus.setMaxListeners(200)

interface Session {
  id: string
  pty: IPty
  /** Null for a shell at a project's root: it is in no one checkout. */
  workspaceId: string | null
  /** The shell reports its prompts and commands (`terminalHistory.ts`). */
  integrated: boolean
  /**
   * Replayed when a window attaches again: the shell outlives the panel, the
   * window and the app, and what it printed meanwhile is still there to read.
   */
  scrollback: string[]
  /** Characters held in `scrollback`. */
  held: number
}

const sessions = new Map<string, Session>()
/** Of output, in characters: a long build log, not a day of a dev server's. */
const SCROLLBACK_CHARS = 2_000_000

function defaultShell(): string {
  const cfg = loadConfig()
  if (cfg.shell) return cfg.shell
  if (process.platform === 'win32') return process.env.COMSPEC ?? 'cmd.exe'
  return process.env.SHELL ?? '/bin/zsh'
}

/**
 * How each shell is started without its banner. A POSIX shell starts as a login
 * shell, so it loads the user's aliases, PATH and prompt (§2). PowerShell has
 * `-NoLogo`. cmd.exe has no switch that hides "Microsoft Windows [Version …]",
 * so it runs `cls` before showing its first prompt.
 */
function shellArgs(file: string): string[] {
  const name = file.replace(/^.*[\\/]/, '').toLowerCase().replace(/\.exe$/, '')
  if (name === 'cmd') return ['/k', 'cls']
  if (name === 'powershell' || name === 'pwsh') return ['-NoLogo']
  return ['-l']
}

/** Where a shell opens: one checkout, or the root folder of a project. */
export type TerminalTarget = { workspaceId?: string; projectId?: string }

/**
 * `integrated`: the shell reports its commands and prompts to the core
 * (`terminalHistory.ts`), and has the key that runs a line as it was written.
 */
export function open(
  target: TerminalTarget,
  cols: number,
  rows: number,
  shell?: string,
): { termId: string; integrated: boolean } {
  const mod = loadPty()
  if (!mod) throw new Error('node-pty unavailable: ' + ptyError)

  // §7 — the project's root is where a project-wide agent's repositories sit
  // side by side; a shell there is in none of them, so its journal lines
  // belong to no workspace.
  let ws: { name: string; path: string }
  let workspaceId: string | null = null
  let projectId: string
  let far: Mount | null = null
  if (target.workspaceId) {
    const w = requireWorkspace(target.workspaceId)
    ws = w
    // A repository on another machine: the shell is that machine's, over SSH,
    // opened in the repository the way a person would land there.
    far = w.remote ? mountOf(w.path) : null
    workspaceId = w.id
    projectId = w.projectId
  } else {
    const project = target.projectId ? getProject(target.projectId) : null
    if (!project) throw new Error('unknown project: ' + target.projectId)
    ws = { name: project.name, path: project.root }
    projectId = project.id
  }
  const id = newId('term_')
  const file = shell ?? defaultShell()

  const integration = far ? {} : integrationEnv(file, process.env)
  const farHost = far ? remote.hostOf(far.repo) : null
  const p = mod.spawn(far ? 'ssh' : file, farHost ? [...sshArgs(farHost, { tty: true }), 'cd ' + q(far!.repo.path) + ' && exec "${SHELL:-sh}" -l'] : shellArgs(file), {
    name: 'xterm-256color',
    cols,
    rows,
    cwd: ws.path,
    env: { ...process.env, ...integration, COCKPIT_WORKSPACE: ws.name, TERM: 'xterm-256color' },
  })
  const history = recorder(projectId, workspaceId)

  const integrated = 'ZDOTDIR' in integration
  const session: Session = { id, pty: p, workspaceId, integrated, scrollback: [], held: 0 }
  sessions.set(id, session)

  p.onData((data) => {
    scan(history, data)
    session.scrollback.push(data)
    session.held += data.length
    while (session.held > SCROLLBACK_CHARS && session.scrollback.length > 1) {
      session.held -= session.scrollback.shift()!.length
    }
    termBus.emit('data', { termId: id, data })
  })
  p.onExit(({ exitCode }) => {
    sessions.delete(id)
    termBus.emit('exit', { termId: id, code: exitCode })
    append({ type: 'terminal.closed', workspaceId, payload: { termId: id, code: exitCode } })
  })

  append({ type: 'terminal.opened', workspaceId, payload: { termId: id, shell: file, cwd: ws.path } })
  return { termId: id, integrated }
}

/**
 * A window coming back to a shell it opened earlier: everything it printed,
 * to draw again, and the window's size. Throws for one that is gone (it
 * exited, or the core restarted), so the window opens another in its place.
 */
export function attach(termId: string, cols: number, rows: number): { scrollback: string; integrated: boolean } {
  const s = sessions.get(termId)
  if (!s) throw new Error('terminal gone: ' + termId)
  resize(termId, cols, rows)
  return { scrollback: s.scrollback.join(''), integrated: s.integrated }
}

export function write(termId: string, data: string): void {
  sessions.get(termId)?.pty.write(data)
}

export function resize(termId: string, cols: number, rows: number): void {
  try {
    sessions.get(termId)?.pty.resize(cols, rows)
  } catch {
    /* pty already gone */
  }
}

export function close(termId: string): void {
  const s = sessions.get(termId)
  if (!s) return
  try {
    s.pty.kill()
  } catch {
    /* already dead */
  }
  sessions.delete(termId)
}

export function scrollback(termId: string): string {
  return sessions.get(termId)?.scrollback.join('') ?? ''
}

export function closeAll(): void {
  for (const id of [...sessions.keys()]) close(id)
}

export function available(): boolean {
  return !!loadPty()
}
