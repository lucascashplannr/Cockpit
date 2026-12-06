import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { newId } from '@cockpit/shared'
import { COCKPIT_HOME } from './config.js'
import { run } from './exec.js'
import type { RunResult } from './exec.js'

/**
 * How the core reaches another machine: the system's own `ssh`, so whatever
 * the core machine's ~/.ssh/config says (a Host alias, a ProxyCommand through
 * cloudflared, an agent) applies unchanged, on a Mac and on a server alike.
 *
 * One connection per machine is kept open and every command rides on it
 * (OpenSSH's ControlMaster): a git status is then a few milliseconds of
 * round trip, not a new handshake. Windows has no ControlMaster, so there each
 * command opens its own connection, slower but the same.
 *
 * Never a prompt: `BatchMode` makes a missing key or a changed host key an
 * error the window can show, not a question nobody can answer. A machine seen
 * for the first time is recorded (`accept-new`) in Cockpit's own known_hosts;
 * one whose key changed is refused.
 */

export interface SshHost {
  target: string
  port: number | null
  keyId: string | null
}

const IS_WIN = process.platform === 'win32'

function dir(): string {
  const d = join(COCKPIT_HOME, 'ssh')
  if (!existsSync(d)) mkdirSync(d, { recursive: true, mode: 0o700 })
  return d
}

/* ── keys ─────────────────────────────────────────────────────────────── */

function keyPath(keyId: string): string {
  return join(dir(), 'keys', keyId)
}

/** A pasted private key, saved 0600 where only `ssh -i` reads it. Never logged. */
export function saveKey(pem: string): string {
  const text = pem.replace(/\r\n/g, '\n').trim()
  if (!/^-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text) || !/-----END [A-Z ]*PRIVATE KEY-----$/.test(text)) {
    throw new Error('That is not a private key. Paste the whole file, from -----BEGIN to -----END.')
  }
  const keys = join(dir(), 'keys')
  if (!existsSync(keys)) mkdirSync(keys, { recursive: true, mode: 0o700 })
  const id = newId('key_').replace(/[^\w-]/g, '')
  writeFileSync(keyPath(id), text + '\n', { mode: 0o600 })
  return id
}

/**
 * Cockpit's own key on the machine its service runs on: made the first time
 * it is asked for, kept for every repository after. Its public half is what
 * the person adds to the server, once; nothing on either machine's own ssh
 * setup changes. A core on a server has its own, as it should.
 */
export const COCKPIT_KEY = 'cockpit'

export async function cockpitPublicKey(): Promise<string> {
  const keys = join(dir(), 'keys')
  if (!existsSync(keys)) mkdirSync(keys, { recursive: true, mode: 0o700 })
  const priv = keyPath(COCKPIT_KEY)
  const pub = priv + '.pub'
  if (!existsSync(priv)) {
    const host = hostname().replace(/\.local$/, '').replace(/[^\w.-]/g, '') || 'cockpit'
    const r = await run('ssh-keygen', ['-t', 'ed25519', '-N', '', '-q', '-C', 'cockpit@' + host, '-f', priv], { timeoutMs: 20_000 })
    if (!r.ok || !existsSync(priv)) throw new Error('Could not make a key: ' + (r.stderr.trim() || 'ssh-keygen failed'))
  }
  if (!existsSync(pub)) {
    const r = await run('ssh-keygen', ['-y', '-f', priv], { timeoutMs: 10_000 })
    if (!r.ok) throw new Error('Could not read the key: ' + r.stderr.trim())
    writeFileSync(pub, r.stdout.trim() + '\n', { mode: 0o644 })
  }
  return readFileSync(pub, 'utf8').trim()
}

export function removeKey(keyId: string | null): void {
  // Cockpit's own key outlives every repository that used it.
  if (!keyId || keyId === COCKPIT_KEY || !/^[\w-]+$/.test(keyId)) return
  rmSync(keyPath(keyId), { force: true })
}

/* ── the connection ───────────────────────────────────────────────────── */

/** Short on purpose: a unix socket path is at most 104 bytes on macOS. */
function controlPath(h: SshHost): string {
  const id = createHash('sha1').update(h.target + '\0' + (h.port ?? '') + '\0' + (h.keyId ?? '')).digest('hex').slice(0, 16)
  return join(dir(), 'cm-' + id)
}

/** Everything but the command: who, how, and never a question. */
export function sshArgs(h: SshHost, opts: { tty?: boolean; master?: boolean } = {}): string[] {
  const d = dir()
  const known = /\s/.test(d) ? [] : ['-o', 'UserKnownHostsFile=' + join(d, 'known_hosts') + ' ~/.ssh/known_hosts']
  // -M opens the master, -N runs nothing, -f goes to the background once
  // signed in: the process waited for exits then, and the master stays.
  const control = IS_WIN
    ? []
    : opts.master
      ? ['-M', '-N', '-f', '-o', 'ControlPersist=600', '-o', 'ControlPath=' + controlPath(h)]
      : ['-o', 'ControlMaster=no', '-o', 'ControlPath=' + controlPath(h)]
  return [
    opts.tty ? '-tt' : '-T',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    ...known,
    '-o', 'ConnectTimeout=15',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    // Rides on the connection `ensure` opened; with no socket there yet it
    // simply connects on its own.
    ...control,
    ...(h.port ? ['-p', String(h.port)] : []),
    ...(h.keyId ? ['-i', keyPath(h.keyId), '-o', 'IdentitiesOnly=yes'] : []),
    '--',
    h.target,
  ]
}

const opening = new Map<string, Promise<void>>()
/** When each shared connection was last seen answering. */
const checked = new Map<string, number>()

/**
 * Whether the socket still has a master behind it. One that died with the
 * network leaves its file: every command would then fall back to a whole new
 * connection (ten times slower) and nothing would ever open a fresh master.
 */
async function alive(cp: string, h: SshHost): Promise<boolean> {
  const at = checked.get(cp) ?? 0
  if (Date.now() - at < 60_000) return true
  const r = await run('ssh', ['-o', 'ControlPath=' + cp, '-O', 'check', '--', h.target], { timeoutMs: 5_000 })
  if (r.ok) checked.set(cp, Date.now())
  return r.ok
}

/**
 * The shared connection, opened once and kept for ten idle minutes. Started
 * on its own with no pipes: a master that inherited a command's stdout would
 * hold it open, and that command would never be seen to finish.
 */
export function ensure(h: SshHost): Promise<void> {
  if (IS_WIN) return Promise.resolve()
  const cp = controlPath(h)
  const had = opening.get(cp)
  if (had) return had
  const p = (async () => {
    if (existsSync(cp)) {
      if (await alive(cp, h)) return
      rmSync(cp, { force: true })
    }
    await openMaster(h, cp)
  })().finally(() => opening.delete(cp))
  opening.set(cp, p)
  return p
}

function openMaster(h: SshHost, cp: string): Promise<void> {
  return new Promise<void>((resolve) => {
    const child = spawn('ssh', sshArgs(h, { master: true }), {
      stdio: 'ignore',
      env: { ...process.env },
    })
    const done = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, 20_000)
    child.on('exit', () => {
      if (existsSync(cp)) checked.set(cp, Date.now())
      done()
    })
    child.on('error', done)
  })
}

/** POSIX single quotes: the remote shell reads it back as exactly this string. */
export function q(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'"
}

/** A command line the remote shell runs in `cwd`, with these variables set. */
export function line(cwd: string | null, cmd: string, args: string[], env?: Record<string, string>): string {
  const vars = Object.entries(env ?? {})
  const pre = vars.length ? 'env ' + vars.map(([k, v]) => k + '=' + q(v)).join(' ') + ' ' : ''
  return (cwd ? 'cd ' + q(cwd) + ' && ' : '') + 'exec ' + pre + [cmd, ...args].map(q).join(' ')
}

/**
 * A script as that machine's `sh` runs it, whatever the login shell is: zsh
 * refuses a glob that matches nothing, fish reads another language.
 */
export function posix(script: string): string {
  return 'exec sh -c ' + "'" + script.replace(/'/g, "'\\''") + "'"
}

/**
 * `posix`, and stopped there too when this end gives up on it. Killing the
 * local ssh does not reach a command on the other machine that is not
 * writing (a fetch waiting on its network): it would run on, orphaned, on a
 * server that may be production. `timeout` where that machine has one.
 */
export function bounded(script: string, timeoutMs: number): string {
  const s = Math.max(1, Math.floor(timeoutMs / 1000))
  const body = posix(script)
  return 'command -v timeout >/dev/null 2>&1 && exec timeout -k 5 ' + s + ' ' + body.slice('exec '.length) + '; ' + body
}

/** One shell line on that machine. */
export async function exec(
  h: SshHost,
  script: string,
  opts: { input?: string; timeoutMs?: number; maxBuffer?: number } = {},
): Promise<RunResult> {
  await ensure(h)
  const ms = opts.timeoutMs ?? 30_000
  return run('ssh', [...sshArgs(h), bounded(script, ms)], { timeoutMs: ms, input: opts.input, maxBuffer: opts.maxBuffer })
}

/**
 * What ssh said, as one line a person can act on. Its own words are kept:
 * "Permission denied (publickey)" and "Could not resolve hostname" already
 * say what is wrong better than a paraphrase would.
 */
export function reason(r: RunResult): string {
  const lines = r.stderr
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^Warning: Permanently added/.test(l) && !l.startsWith('[cockpit]'))
  if (r.code === 124) return 'No answer in time.'
  if (r.code === 255) return lines.pop() ?? 'Could not connect.'
  return lines.pop() ?? 'Exited with ' + r.code + '.'
}
