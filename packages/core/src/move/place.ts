import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { homedir } from 'node:os'
import { stableId } from '@cockpit/shared'
import { COCKPIT_HOME, PROJECTS_ROOT, loadConfig, updateConfig } from '../config.js'
import { getDb } from '../db.js'
import { git } from '../git.js'
import { engineDirFor } from '../engineTranscript.js'
import { append } from '../journal.js'
import * as registry from '../registry.js'
import type { MoveManifest } from './pack.js'

/**
 * The receiving half of a move (pack.ts): a package unpacked in `dir` becomes
 * a project of this core, next to the others in its projects folder.
 *
 * A project already here under that name is added to, never replaced: a
 * second machine moving the same project brings only what it has that this
 * one does not. Nothing here is overwritten that is newer than what arrives,
 * and nothing already here is deleted.
 */

type Row = Record<string, unknown>

export interface Placed {
  projectId: string
  report: string[]
}

export async function place(dir: string, step: (s: string) => void): Promise<Placed> {
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as MoveManifest
  if (m.version !== 1) throw new Error('This package is from a newer Cockpit: update this server first')
  const report: string[] = [...m.skipped]
  const machine = m.machine.replace(/[^\w.-]/g, '-') || 'moved'

  const base = PROJECTS_ROOT ?? loadConfig().devRoot ?? join(homedir(), 'projects')
  const name = m.from.root.split(m.from.sep).filter(Boolean).pop() ?? m.project.name
  const root = join(base, name)
  const mapPath = pathMapper(m.from.root, m.from.sep, root)
  const fresh = new Set<string>()

  // ── repositories: cloned from origin, then what origin lacks ─────────────
  const renamed = new Map<string, Map<string, string>>()
  for (const r of m.repos) {
    const dest = mapPath(r.path)
    const rel = relative(root, dest) || basename(dest)
    if (!existsSync(join(dest, '.git'))) {
      step('Cloning ' + rel)
      mkdirSync(dirname(dest), { recursive: true })
      const cloned = r.url ? await clone(r.url, dest) : await initEmpty(dest)
      if (cloned !== true) {
        report.push(rel + ': ' + cloned)
        continue
      }
      fresh.add(dest)
    }
    if (r.bundle) {
      step('Adding the commits of ' + rel)
      renamed.set(dest, await takeBranches(dest, join(dir, r.bundle), machine, report, rel))
    }
    if (fresh.has(dest)) {
      const want = r.branch ? ['checkout', '-q', renamed.get(dest)?.get(r.branch) ?? r.branch] : r.head ? ['checkout', '-q', '--detach', r.head] : null
      if (want) {
        const c = await git(dest, want, 120_000)
        if (!c.ok) report.push(rel + ': stayed on its default branch (' + lastLine(c.stderr) + ')')
      }
    }
  }

  // ── topic branches, checked out where they were ──────────────────────────
  for (const w of m.worktrees) {
    const dest = mapPath(w.path)
    const main = mapPath(w.repo)
    const rel = relative(root, dest)
    if (existsSync(dest)) continue
    if (!existsSync(join(main, '.git'))) {
      report.push(rel + ': not checked out, its repository is not here')
      continue
    }
    step('Checking out ' + rel)
    mkdirSync(dirname(dest), { recursive: true })
    const branch = w.branch ? (renamed.get(main)?.get(w.branch) ?? w.branch) : null
    const r = await git(main, branch ? ['worktree', 'add', dest, branch] : ['worktree', 'add', '--detach', dest, w.head ?? 'HEAD'], 120_000)
    if (r.ok) fresh.add(dest)
    else report.push(rel + ': not checked out (' + lastLine(r.stderr) + ')')
  }

  // ── work not committed ───────────────────────────────────────────────────
  step('Putting back changes not committed')
  for (const c of m.changes) {
    const dest = mapPath(c.path)
    const rel = relative(root, dest) || basename(dest)
    if (!existsSync(dest)) {
      report.push(rel + ': its changes not committed were not put back (no checkout)')
      continue
    }
    const busy = !fresh.has(dest) && ((await git(dest, ['status', '--porcelain'])).stdout.trim() !== '')
    if (busy) {
      // Never mixed into changes already there: set aside, said where.
      const aside = join(root, '.cockpit', 'moved', machine, rel)
      cpSync(join(dir, c.files), aside, { recursive: true })
      report.push(rel + ': already had changes here; the ones from ' + m.machine + ' are in ' + relative(root, aside))
      continue
    }
    if (existsSync(join(dir, c.files))) cpSync(join(dir, c.files), dest, { recursive: true, preserveTimestamps: true })
    for (const d of c.deleted) {
      try {
        unlinkSync(join(dest, d))
      } catch {
        /* already gone */
      }
    }
  }

  // ── the project's own files: the newer copy wins ─────────────────────────
  step('Copying the project’s files')
  let kept = 0
  copyNewer(join(dir, 'files'), root, () => kept++)
  if (kept) report.push(kept + ' file(s) here were newer than the ones from ' + m.machine + ' and were kept')

  // ── the project in this core's list ──────────────────────────────────────
  const projectId = stableId('prj', root)
  const settings = mapSettings(m.project.settings, mapPath)
  updateConfig((c) => {
    const row = c.projects.find((x) => x.root === root)
    if (!row) {
      c.projects.push({ root, addedAt: Date.now(), ...(m.project.configName ? { name: m.project.configName } : {}), settings: settings as never })
    } else {
      // What this server already says stays: the arriving settings fill gaps.
      row.settings = { ...(settings as object), ...(row.settings ?? {}) } as never
    }
  })

  // ── the conversations and the rest of the journal ────────────────────────
  step('Adding conversations')
  const mark = 'move:' + machine + ':' + m.project.id + ':' + m.createdAt
  const d = getDb()
  if (!d.prepare('SELECT 1 FROM repairs WHERE name = ?').get(mark)) {
    const rows = JSON.parse(readFileSync(join(dir, 'rows.json'), 'utf8')) as Record<string, Row[]>
    const rewrite = rewriter(m, root, projectId, mapPath)
    d.transaction(() => {
      for (const [table, list] of Object.entries(rows)) insertRows(table, list, rewrite, mapPath)
      d.prepare('INSERT INTO repairs (name, at) VALUES (?, ?)').run(mark, Date.now())
    })()
  } else {
    report.push('Its conversations were already here from an earlier move')
  }

  // ── transcripts and attachments ─────────────────────────────────────────
  step('Adding transcripts')
  for (const t of m.transcripts) {
    const to = engineDirFor(mapPath(t.cwd))
    mkdirSync(to, { recursive: true })
    const file = join(dir, 'transcripts', t.engineId + '.jsonl')
    if (existsSync(file) && !existsSync(join(to, t.engineId + '.jsonl'))) copyFileSync(file, join(to, t.engineId + '.jsonl'))
    const sub = join(dir, 'transcripts', t.engineId)
    if (existsSync(sub)) cpSync(sub, join(to, t.engineId), { recursive: true, force: false })
  }
  for (const sid of m.attachments) {
    cpSync(join(dir, 'attachments', sid), join(COCKPIT_HOME, 'attachments', sid), { recursive: true, force: false })
  }

  step('Opening the project')
  if (!registry.getProject(projectId)) registry.addProject(root)
  await registry.reconcile(projectId, { fetch: 'never' })
  append({ type: 'project.moved_in', projectId, payload: { from: m.machine, root: m.from.root } })
  return { projectId, report }
}

/* ── repositories ───────────────────────────────────────────────────────── */

/**
 * The SSH spelling first: this server holds a key, not a browser's sign-in.
 * Then the address as it was.
 */
async function clone(url: string, dest: string): Promise<true | string> {
  const tries = [...new Set([sshForm(url), url].filter((x): x is string => !!x))]
  let last = ''
  for (const u of tries) {
    const r = await git(dirname(dest), ['clone', '-q', u, dest], 30 * 60_000)
    if (r.ok) return true
    last = lastLine(r.stderr)
  }
  const key = serverKey()
  return 'could not be cloned (' + last + ')' + (key ? '. This server’s key, to add on the code host: ' + key : '')
}

async function initEmpty(dest: string): Promise<true | string> {
  const r = await git(dirname(dest), ['init', '-q', dest])
  return r.ok ? true : 'could not be made (' + lastLine(r.stderr) + ')'
}

function sshForm(url: string): string | null {
  const m = /^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(url)
  return m ? 'git@' + m[1] + ':' + m[2] + '.git' : null
}

function serverKey(): string | null {
  for (const f of ['id_ed25519.pub', 'id_rsa.pub']) {
    try {
      return readFileSync(join(homedir(), '.ssh', f), 'utf8').trim()
    } catch {
      /* next */
    }
  }
  return null
}

/**
 * The bundle's branches, beside this repository's own: a new one is made, one
 * that only moves forward moves, and one that went another way here is kept
 * under `<name>-<machine>`. Returns the names that changed.
 */
async function takeBranches(repo: string, bundle: string, machine: string, report: string[], rel: string): Promise<Map<string, string>> {
  const renamed = new Map<string, string>()
  const ns = 'refs/cockpit-moved/' + machine
  const f = await git(repo, ['fetch', '-q', bundle, '+refs/heads/*:' + ns + '/heads/*', '+refs/tags/*:' + ns + '/tags/*'], 10 * 60_000)
  if (!f.ok) {
    report.push(rel + ': its unpushed commits could not be added (' + lastLine(f.stderr) + ')')
    return renamed
  }
  const listed = await git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', ns])
  const out = await git(repo, ['worktree', 'list', '--porcelain'])
  const checkedOut = new Map<string, string>()
  let at = ''
  for (const l of out.stdout.split('\n')) {
    if (l.startsWith('worktree ')) at = l.slice(9)
    if (l.startsWith('branch ')) checkedOut.set(l.slice(7), at)
  }
  for (const line of listed.stdout.split('\n').filter(Boolean)) {
    const [ref, sha] = line.split(' ') as [string, string]
    if (ref.startsWith(ns + '/tags/')) {
      const tag = 'refs/tags/' + ref.slice(ns.length + 6)
      await git(repo, ['update-ref', tag, sha, ''])
      continue
    }
    const name = ref.slice(ns.length + 7)
    const local = 'refs/heads/' + name
    const have = (await git(repo, ['rev-parse', '-q', '--verify', local])).stdout.trim()
    if (!have) {
      await git(repo, ['update-ref', local, sha, ''])
      continue
    }
    if (have === sha) continue
    if ((await git(repo, ['merge-base', '--is-ancestor', sha, have])).ok) continue
    const forward = (await git(repo, ['merge-base', '--is-ancestor', have, sha])).ok
    const where = checkedOut.get(local)
    if (forward && !where) {
      await git(repo, ['update-ref', local, sha, have])
      continue
    }
    if (forward && where && (await git(where, ['status', '--porcelain'])).stdout.trim() === '') {
      if ((await git(where, ['merge', '-q', '--ff-only', sha], 120_000)).ok) continue
    }
    const kept = name + '-' + machine
    await git(repo, ['update-ref', 'refs/heads/' + kept, sha])
    renamed.set(name, kept)
    report.push(rel + ': ' + name + ' went another way here; the one from ' + machine + ' is ' + kept)
  }
  for (const line of listed.stdout.split('\n').filter(Boolean)) await git(repo, ['update-ref', '-d', line.split(' ')[0]!])
  return renamed
}

/* ── paths, ids and rows ────────────────────────────────────────────────── */

/** A path on the other machine, as it is here: under the project, or as it was. */
function pathMapper(fromRoot: string, fromSep: string, root: string): (p: string) => string {
  const norm = (p: string) => p.split(fromSep).join('/').replace(/\/+$/, '')
  const r = norm(fromRoot)
  const win = fromSep === '\\'
  return (p: string) => {
    const x = norm(p)
    const same = win ? x.toLowerCase() === r.toLowerCase() : x === r
    const inside = win ? x.toLowerCase().startsWith(r.toLowerCase() + '/') : x.startsWith(r + '/')
    if (same) return root
    if (inside) return root + x.slice(r.length)
    return p
  }
}

/**
 * Text as it reads here: every id made from a path made again from the path
 * here, and the project's folder and the old core's home renamed. Ids are
 * `<kind>_<16 hex>`, unique enough to replace wherever they stand.
 */
function rewriter(m: MoveManifest, root: string, projectId: string, mapPath: (p: string) => string): (s: string) => string {
  const ids = new Map<string, string>()
  ids.set(m.project.id, projectId)
  for (const [id, path] of m.workspaces) ids.set(id, stableId('ws', mapPath(path)))
  for (const [id, slug] of m.topics) ids.set(id, stableId('feat', projectId, slug))
  const subs: [RegExp, string][] = []
  const both = (from: string, to: string) => {
    subs.push([new RegExp(escape(from) + '(?=[/\\\\"\']|$)', 'g'), to])
    // As it stands inside JSON: a Windows path's backslashes are doubled.
    const json = JSON.stringify(from).slice(1, -1)
    if (json !== from) subs.push([new RegExp(escape(json) + '(?=\\\\|"|$)', 'g'), to])
  }
  both(m.from.root, root)
  both(m.from.home, COCKPIT_HOME)
  return (s: string) => {
    let t = s.replace(/\b(?:prj|ws|feat)_[0-9a-f]{16}\b/g, (x) => ids.get(x) ?? x)
    for (const [re, to] of subs) t = t.replace(re, to)
    return t
  }
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const columnsOf = new Map<string, Set<string>>()
function columns(table: string): Set<string> {
  let c = columnsOf.get(table)
  if (!c) {
    c = new Set((getDb().prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((x) => x.name))
    columnsOf.set(table, c)
  }
  return c
}

const TABLES = new Set(['agent_sessions', 'agent_turns', 'events', 'topics', 'repo_marks', 'terminal_history', 'touches', 'peer_messages', 'usage_hours'])

function insertRows(table: string, list: Row[], rewrite: (s: string) => string, mapPath: (p: string) => string): void {
  if (!TABLES.has(table) || !list.length) return
  const have = columns(table)
  if (!have.size) return
  const d = getDb()
  for (const raw of list) {
    const row: Row = {}
    for (const [k, v] of Object.entries(raw)) {
      if (!have.has(k)) continue
      if ((table === 'events' && k === 'seq') || (table === 'terminal_history' && k === 'id')) continue
      row[k] = typeof v === 'string' ? rewrite(v) : v
    }
    if (table === 'agent_sessions') {
      // The paths precisely, separators and all; the account and the lock are this machine's.
      try {
        row.paths = JSON.stringify((JSON.parse(String(raw.paths)) as string[]).map(mapPath))
      } catch {
        /* as rewritten */
      }
      row.account = null
      row.lease_id = null
    }
    if (table === 'topics' && typeof raw.root_path === 'string') row.root_path = mapPath(raw.root_path)
    const keys = Object.keys(row)
    // Or ignore: a row already here came from an earlier move of the same work.
    const sql = `INSERT OR IGNORE INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`
    d.prepare(sql).run(...keys.map((k) => row[k] as never))
  }
}

function mapSettings(s: unknown, mapPath: (p: string) => string): Record<string, unknown> {
  const out = { ...((s && typeof s === 'object' ? s : {}) as Record<string, unknown>) }
  if (typeof out.docsPath === 'string' && out.docsPath) out.docsPath = mapPath(out.docsPath)
  return out
}

/* ── files ──────────────────────────────────────────────────────────────── */

function copyNewer(from: string, to: string, keptHere: () => void): void {
  if (!existsSync(from)) return
  for (const n of readdirSync(from)) {
    const a = join(from, n)
    const b = join(to, n)
    const st = statSync(a)
    if (st.isDirectory()) {
      copyNewer(a, b, keptHere)
      continue
    }
    if (existsSync(b) && statSync(b).mtimeMs >= st.mtimeMs) {
      if (readFileSync(b).equals(readFileSync(a)) === false) keptHere()
      continue
    }
    mkdirSync(dirname(b), { recursive: true })
    copyFileSync(a, b)
    utimesSync(b, st.atime, st.mtime)
  }
}

function lastLine(s: string): string {
  return s.trim().split('\n').pop()?.replace(/^fatal:\s*/, '') || 'no reason given'
}
