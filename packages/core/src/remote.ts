import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
import type { FileEntry, RemoteRepo } from '@cockpit/shared'
import { COCKPIT_HOME } from './config.js'
import { setRemoteRoute } from './exec.js'
import type { RunResult } from './exec.js'
import * as ssh from './ssh.js'
import type { SshHost } from './ssh.js'
import { allMounts, dropMount, mountOf, remoteAt, remoteJoin, setMount, standInFor } from './remoteMap.js'
import type { Mount } from './remoteMap.js'

/**
 * A repository on another machine — a production VPS, a box under a desk —
 * that a project holds beside the ones on this disk.
 *
 * The core keeps a folder for it (`remoteMap.standInFor`): that folder is the
 * workspace's `path`, so everything keyed by path (ids, leases, the scope of a
 * conversation, its memory) treats it like any other checkout. What is in it
 * is not the code. Every `git` started there is sent over SSH to the real
 * folder (`route`, below), and the file reads, writes and shells that git does
 * not cover come through this module. Nothing is installed on that machine:
 * it needs git and an SSH login, and nothing else.
 */

export function hostOf(r: Pick<RemoteRepo, 'target' | 'port' | 'keyId'>): SshHost {
  return { target: r.target, port: r.port, keyId: r.keyId }
}

/* ── mounts ───────────────────────────────────────────────────────────── */

/** Registers a project's remote repository and returns the folder that stands for it. */
export function mount(projectId: string, repo: RemoteRepo): string {
  const standIn = standInFor(repo.id)
  if (!existsSync(standIn)) {
    mkdirSync(standIn, { recursive: true })
    // For whoever opens the folder by hand.
    writeFileSync(
      join(COCKPIT_HOME, 'remote', 'README.txt'),
      'Each folder here stands for a repository on another machine, reached over SSH.\n' +
        'The code is not here: Cockpit keeps only its memory in these folders.\n',
    )
  }
  setMount({ standIn, projectId, repo })
  return standIn
}

/** Forgets the mounts of a project that are no longer in its list. */
export function keepOnly(projectId: string, ids: Set<string>): void {
  for (const m of allMounts()) if (m.projectId === projectId && !ids.has(m.repo.id)) dropMount(m.standIn)
}

export function isRemote(path: string): boolean {
  return !!remoteAt(path)
}

/* ── git, routed ──────────────────────────────────────────────────────── */

const CHECKPOINTS = join(COCKPIT_HOME, 'checkpoints')
/** Where a remote repository's Undo snapshots live, on its own machine. */
const FAR_CHECKPOINTS = '~/.cockpit-remote/checkpoints'

/**
 * One argument of a git call, as that machine has to read it. A path in a
 * stand-in folder becomes the real one; the Undo store becomes the one kept
 * there. Any other path of this machine (a scratch file, another project) has
 * no meaning there, and the call is refused rather than run against the wrong
 * thing: `false`.
 */
function translate(v: string, here: Mount): string | false {
  const eq = /^(--[\w-]+=)(.+)$/.exec(v)
  if (eq) {
    const t = translate(eq[2]!, here)
    return t === false ? false : eq[1]! + t
  }
  if (!isAbsolute(v) || v === '/dev/null') return v
  const far = remoteAt(v)
  if (far) return far.mount === here ? far.remotePath : false
  if (v === CHECKPOINTS || v.startsWith(CHECKPOINTS + sep)) {
    return remoteJoin(FAR_CHECKPOINTS, v.slice(CHECKPOINTS.length))
  }
  // Already a path of that machine: inside the repository it runs in.
  if (v === here.repo.path || v.startsWith(here.repo.path.replace(/\/+$/, '') + '/')) return v
  // Anything else is a path of this machine (a scratch file, another
  // project): meaningless there.
  return false
}

/** Removes a repository's Undo store from its machine, once it is no longer one of ours. */
export async function forgetStore(repo: RemoteRepo, workspaceId: string): Promise<void> {
  if (!/^ws_[\w-]+$/.test(workspaceId)) return
  await ssh.exec(hostOf(repo), 'rm -rf ' + farQuote(remoteJoin(FAR_CHECKPOINTS, workspaceId + '.git')), { timeoutMs: 10_000 })
}

/** `~/…` is left for that machine's shell to expand; the rest is quoted. */
function farQuote(s: string): string {
  return s.startsWith('~/') ? '~/' + ssh.q(s.slice(2)) : ssh.q(s)
}

setRemoteRoute((cmd, args, cwd, env, timeoutMs) => {
  const at = remoteAt(cwd)
  if (!at) return null
  const refuse = (why: string) => ({ refused: why })
  if (cmd !== 'git') return refuse(cmd + ' does not run on a repository on another machine')
  const farArgs: string[] = []
  for (const a of args) {
    const t = translate(a, at.mount)
    if (t === false) return refuse('a path of this machine')
    farArgs.push(t)
  }
  // Never a question nobody can answer, there as here (exec.ts sets it locally).
  const farEnv: string[] = ['GIT_TERMINAL_PROMPT=0']
  for (const [k, v] of Object.entries(env ?? {})) {
    if (!k.startsWith('GIT_')) continue
    const t = translate(v, at.mount)
    if (t === false) return refuse('a path of this machine')
    farEnv.push(k + '=' + farQuote(t))
  }
  const script = 'cd ' + ssh.q(at.remotePath) + ' && exec env ' + farEnv.join(' ') + ' git ' + farArgs.map(farQuote).join(' ')
  return { command: 'ssh', args: [...ssh.sshArgs(hostOf(at.mount.repo)), ssh.bounded(script, timeoutMs)] }
})

/* ── reaching it ──────────────────────────────────────────────────────── */

/** Opens the shared connection; the reason it failed, or null. */
export async function reach(h: SshHost, timeoutMs = 20_000): Promise<string | null> {
  const r = await ssh.exec(h, 'true', { timeoutMs })
  return r.ok ? null : ssh.reason(r)
}

/**
 * What a folder of that machine is: there at all, a git repository, on which
 * branch. `~` and `~/x` are that machine's home.
 */
export async function inspect(
  h: SshHost,
  path: string,
): Promise<{ ok: true; path: string; home: string; repo: boolean; branch: string | null; dirs: { name: string; repo: boolean }[]; parent: string | null } | { ok: false; reason: string }> {
  const p = path.trim() || '~'
  const target = p === '~' ? '"$HOME"' : p.startsWith('~/') ? '"$HOME"/' + ssh.q(p.slice(2)) : ssh.q(p)
  const script = [
    'printf "%s\\n" "$HOME"',
    'cd ' + target + ' || exit 3',
    'pwd',
    'if git rev-parse --is-inside-work-tree >/dev/null 2>&1 && [ "$(git rev-parse --show-toplevel)" = "$(pwd -P)" ]; then echo repo; git branch --show-current; else echo no; echo; fi',
    'for d in * .[!.]*; do [ -d "$d" ] && [ ! -L "$d" ] && { [ -e "$d/.git" ] && printf "r%s\\n" "$d" || printf "d%s\\n" "$d"; }; done',
    'exit 0',
  ].join('\n')
  const r = await ssh.exec(h, script, { timeoutMs: 25_000 })
  if (r.code === 3) return { ok: false, reason: 'There is no folder ' + p + ' there.' }
  if (!r.ok) return { ok: false, reason: ssh.reason(r) }
  const [home = '', here = '', repo = '', branch = '', ...dirs] = r.stdout.split('\n')
  const parent = here === '/' ? null : here.replace(/\/[^/]*$/, '') || '/'
  return {
    ok: true,
    path: here,
    home,
    repo: repo === 'repo',
    branch: branch || null,
    dirs: dirs
      .filter((d) => d.length > 1 && d.slice(1) !== '.git')
      .map((d) => ({ name: d.slice(1), repo: d[0] === 'r' }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    parent,
  }
}

/* ── files ────────────────────────────────────────────────────────────── */

const MAX_READ = 2 * 1024 * 1024
const MAX_IMAGE = 20 * 1024 * 1024
const HIDDEN = new Set(['node_modules', '.git', 'vendor', 'dist', '.next', '.turbo', '.DS_Store'])

function need(standIn: string): Mount {
  const m = mountOf(standIn)
  if (!m) throw new Error('not a repository on another machine')
  return m
}

/** A path inside the repository, never above it. */
function inside(m: Mount, rel: string): string {
  const parts = rel.split(/[\\/]+/).filter((p) => p && p !== '.')
  if (parts.includes('..')) throw new Error('path escapes the repository: ' + rel)
  return remoteJoin(m.repo.path, parts.join('/'))
}

/** Modification time in ms, from GNU stat or BSD stat. */
const MTIME = (f: string) => '{ stat -c %Y ' + f + ' 2>/dev/null || stat -f %m ' + f + '; }'

function fail(r: RunResult): never {
  throw new Error(ssh.reason(r))
}

export async function list(
  standIn: string,
  rel: string,
  marks: Map<string, string> | Promise<Map<string, string>>,
): Promise<FileEntry[]> {
  const m = need(standIn)
  const dir = inside(m, rel)
  // GNU find says it all in one go; anything else gets a portable loop.
  const script =
    'cd ' + ssh.q(dir) + ' || exit 3\n' +
    "find . -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\n' 2>/dev/null || " +
    'for f in * .[!.]* ..?*; do [ -e "$f" ] || [ -L "$f" ] || continue; ' +
    'if [ -L "$f" ]; then t=l; elif [ -d "$f" ]; then t=d; else t=f; fi; printf "%s\\t0\\t0\\t%s\\n" "$t" "$f"; done'
  // The listing and the marks side by side: two round trips cost one.
  const [r, status] = await Promise.all([ssh.exec(hostOf(m.repo), script, { timeoutMs: 20_000 }), marks])
  if (r.code === 3) throw new Error('There is no folder ' + (rel || '.') + ' there.')
  if (!r.ok) fail(r)
  const out: FileEntry[] = []
  for (const l of r.stdout.split('\n')) {
    const [t, size, mtime, ...rest] = l.split('\t')
    const name = rest.join('\t')
    if (!t || !name || HIDDEN.has(name) || name === '.cockpit') continue
    const path = rel ? rel.replace(/\/+$/, '') + '/' + name : name
    out.push({
      name,
      path,
      kind: t === 'd' ? 'dir' : t === 'l' ? 'symlink' : 'file',
      size: Number(size) || 0,
      mtimeMs: Math.round(Number(mtime) * 1000) || 0,
      gitStatus: status.get(path) ?? null,
    })
  }
  return out.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'dir' ? -1 : 1) : a.name.localeCompare(b.name)))
}

/** The bytes of a file, at most `max` of them, and when it last changed. */
async function bytes(m: Mount, rel: string, max: number): Promise<{ buf: Buffer; size: number; mtimeMs: number }> {
  const f = ssh.q(inside(m, rel))
  const script =
    '[ -f ' + f + ' ] || exit 3\n' +
    MTIME(f) + '\n' +
    '{ wc -c < ' + f + '; } | tr -d " "\n' +
    'head -c ' + (max + 1) + ' ' + f + ' | base64'
  const r = await ssh.exec(hostOf(m.repo), script, { timeoutMs: 60_000, maxBuffer: Math.ceil(max * 1.4) + 4096 })
  if (r.code === 3) throw new Error('There is no file ' + rel + ' there.')
  if (!r.ok) fail(r)
  const [mtime = '0', size = '0', ...b64] = r.stdout.split('\n')
  return { buf: Buffer.from(b64.join(''), 'base64'), size: Number(size) || 0, mtimeMs: Number(mtime) * 1000 }
}

export async function read(standIn: string, rel: string) {
  const m = need(standIn)
  const { buf, mtimeMs } = await bytes(m, rel, MAX_READ)
  const n = Math.min(buf.length, 4096)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return { content: '', mtimeMs, truncated: false, binary: true }
  return { content: buf.subarray(0, MAX_READ).toString('utf8'), mtimeMs, truncated: buf.length > MAX_READ, binary: false }
}

export async function readImage(standIn: string, rel: string, mediaType: string) {
  const m = need(standIn)
  const { buf, size, mtimeMs } = await bytes(m, rel, MAX_IMAGE)
  return { data: size > MAX_IMAGE ? null : buf.toString('base64'), mediaType, bytes: size, mtimeMs }
}

/**
 * Writes a file there, refusing when it changed since `expectMtimeMs` (§16).
 * Written in place, so its owner and mode stay what they were.
 */
export async function write(
  standIn: string,
  rel: string,
  content: string,
  expectMtimeMs: number | null,
): Promise<{ ok: true; mtimeMs: number } | { ok: false; conflict: true; mtimeMs: number }> {
  const m = need(standIn)
  const full = inside(m, rel)
  const f = ssh.q(full)
  const dir = ssh.q(full.replace(/\/[^/]*$/, '') || '/')
  const expect = expectMtimeMs === null ? '' : String(Math.floor(expectMtimeMs / 1000))
  const script =
    (expect ? 'if [ -e ' + f + ' ]; then now=$(' + MTIME(f) + '); [ "$now" = ' + expect + ' ] || { echo "conflict $now"; exit 0; }; fi\n' : '') +
    'mkdir -p ' + dir + ' && cat > ' + f + ' && ' + MTIME(f)
  const r = await ssh.exec(hostOf(m.repo), script, { input: content, timeoutMs: 60_000 })
  if (!r.ok) fail(r)
  const out = r.stdout.trim()
  if (out.startsWith('conflict ')) return { ok: false, conflict: true, mtimeMs: Number(out.slice(9)) * 1000 }
  return { ok: true, mtimeMs: Number(out) * 1000 }
}

/** Deletes files of the repository there (an Undo taking back files it created). */
export async function remove(standIn: string, rels: string[]): Promise<void> {
  const m = need(standIn)
  for (let i = 0; i < rels.length; i += 100) {
    const r = await ssh.exec(hostOf(m.repo), 'rm -f -- ' + rels.slice(i, i + 100).map((x) => ssh.q(inside(m, x))).join(' '), { timeoutMs: 30_000 })
    if (!r.ok) fail(r)
  }
}

/** Renamed there, never over something already in the way. */
export async function rename(standIn: string, from: string, to: string): Promise<void> {
  const m = need(standIn)
  if (inside(m, from) === inside(m, '')) throw new Error('The repository itself is not renamed from here.')
  const [f, t] = [ssh.q(inside(m, from)), ssh.q(inside(m, to))]
  const r = await ssh.exec(hostOf(m.repo), '{ [ -e ' + t + ' ] || [ -L ' + t + ' ]; } && exit 4\nmv -- ' + f + ' ' + t)
  if (r.code === 4) throw new Error(to.split('/').pop() + ' already exists in this folder.')
  if (!r.ok) fail(r)
}

/** An empty file or a folder, made there. */
export async function create(standIn: string, rel: string, kind: 'file' | 'dir'): Promise<void> {
  const m = need(standIn)
  const f = ssh.q(inside(m, rel))
  const r = await ssh.exec(
    hostOf(m.repo),
    '{ [ -e ' + f + ' ] || [ -L ' + f + ' ]; } && exit 4\n' + (kind === 'dir' ? 'mkdir -- ' + f : ': > ' + f),
  )
  if (r.code === 4) throw new Error(rel.split('/').pop() + ' already exists in this folder.')
  if (!r.ok) fail(r)
}

/** Every file git knows of there, tracked or not, ignored ones left out. */
export async function files(standIn: string): Promise<string[]> {
  const m = need(standIn)
  const r = await ssh.exec(
    hostOf(m.repo),
    'cd ' + ssh.q(m.repo.path) + ' && git ls-files -z --cached --others --exclude-standard',
    { timeoutMs: 30_000, maxBuffer: 32 * 1024 * 1024 },
  )
  if (!r.ok) fail(r)
  return [...new Set(r.stdout.split('\0').filter(Boolean))]
}

/**
 * A shell command in the repository, the way a person at that machine would
 * type it: a login shell, so the PATH has what their terminal has.
 */
export async function shell(
  standIn: string,
  command: string,
  timeoutMs: number,
): Promise<RunResult> {
  const m = need(standIn)
  const script =
    'cd ' + ssh.q(m.repo.path) + ' || exit 3\n' +
    'if command -v bash >/dev/null 2>&1; then exec bash -lc ' + ssh.q(command) + '; else exec sh -lc ' + ssh.q(command) + '; fi'
  return ssh.exec(hostOf(m.repo), script, { timeoutMs, maxBuffer: 4 * 1024 * 1024 })
}

/**
 * The start of each instruction file there. Small on purpose: this goes into
 * the system prompt, which on Windows rides on the engine's command line
 * (32 767 characters in all, or `spawn ENAMETOOLONG`). A longer file is
 * said to be longer, so the agent reads the rest with remote_read.
 */
const INSTRUCTIONS_MAX = 8_000

/** The repository's instruction files there, for an agent that cannot read them itself. */
export async function instructions(standIn: string): Promise<string> {
  const m = mountOf(standIn)
  if (!m) return ''
  const r = await ssh.exec(
    hostOf(m.repo),
    'cd ' + ssh.q(m.repo.path) + ' || exit 0\nfor f in CLAUDE.md AGENTS.md; do [ -f "$f" ] && { ' +
      'printf "\\n<<%s>>\\n" "$f"; head -c ' + INSTRUCTIONS_MAX + ' "$f"; ' +
      'n=$(wc -c < "$f" | tr -d " "); [ "$n" -gt ' + INSTRUCTIONS_MAX + ' ] && ' +
      'printf "\\n[… cut: %s is %s bytes; read the rest with remote_read]\\n" "$f" "$n"; }; done; exit 0',
    { timeoutMs: 15_000 },
  )
  return r.ok ? r.stdout.trim() : ''
}

/* ── changes made there by anyone ─────────────────────────────────────── */

/**
 * The watcher's half for these repositories: nothing on this disk changes
 * when someone edits a file there, so each one is asked every few seconds
 * what `git status` says, and a refresh is raised when the answer moved.
 * Only a checksum of the answer crosses: on a large repository the answer
 * itself is megabytes. Never a write there (GIT_OPTIONAL_LOCKS=0: `status`
 * leaves the index alone). Spaced to the repository: ten times what one look
 * costs, never under 4 seconds; 30 while unreachable.
 */
const seen = new Map<string, string>()
let timer: NodeJS.Timeout | null = null
let tick: (() => Promise<void>) | null = null
let ticking = false

/** Something was just changed there from here: look now rather than in a few seconds. */
export function nudge(): void {
  if (!tick || ticking) return
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => void tick?.(), 300)
  timer.unref?.()
}

/**
 * With git switched off for a repository, git is not asked: the sizes and
 * times of its files are, and which branch HEAD names (protection is judged
 * on it). `.git` and `node_modules` are left out, at any depth: without
 * .gitignore to go by, a walk into either is most of the tree and none of the
 * work. Still only a checksum crosses. `-printf` is GNU find's; elsewhere each
 * entry is listed with `ls -ld`, which says the same at a coarser time.
 */
const GIT_SUM = '{ GIT_OPTIONAL_LOCKS=0 git status --porcelain=v2 --branch --untracked-files=all; git log -1 --format=%H; } 2>&1 | cksum'
const PRUNED = '\\( -name .git -o -name node_modules \\) -prune -o'
const FILES_SUM =
  '{ cat .git/HEAD 2>/dev/null; find . ' + PRUNED + " -printf '%T@ %s %p\\n' 2>/dev/null || find . " + PRUNED +
  ' -exec ls -ld {} + 2>/dev/null; } | cksum'

export function poll(onChange: (standIns: string[]) => void, gitOff: (standIn: string) => boolean = () => false): void {
  if (timer) clearTimeout(timer)
  tick = async () => {
    ticking = true
    const changed: string[] = []
    let down = false
    let slowest = 0
    await Promise.all(
      allMounts().map(async (m) => {
        const t0 = Date.now()
        const r = await ssh.exec(
          hostOf(m.repo),
          'cd ' + ssh.q(m.repo.path) + ' && ' + (gitOff(m.standIn) ? FILES_SUM : GIT_SUM),
          { timeoutMs: 20_000 },
        )
        slowest = Math.max(slowest, Date.now() - t0)
        const now = r.ok ? r.stdout : '\0' + ssh.reason(r)
        if (!r.ok) down = true
        if (seen.get(m.standIn) !== now) {
          if (seen.has(m.standIn)) changed.push(m.standIn)
          seen.set(m.standIn, now)
        }
      }),
    )
    ticking = false
    if (changed.length) onChange(changed)
    timer = setTimeout(() => void tick?.(), down ? 30_000 : Math.min(60_000, Math.max(4_000, slowest * 10)))
    timer.unref?.()
  }
  timer = setTimeout(() => void tick?.(), 4_000)
  timer.unref?.()
}

export function stopPoll(): void {
  if (timer) clearTimeout(timer)
  timer = null
}
