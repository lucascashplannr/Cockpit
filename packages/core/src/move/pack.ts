import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { stableId } from '@cockpit/shared'
import type { MovePlan, Workspace } from '@cockpit/shared'
import { COCKPIT_HOME, loadConfig } from '../config.js'
import { getDb } from '../db.js'
import { git } from '../git.js'
import { engineProjectsDir } from '../engineTranscript.js'
import * as registry from '../registry.js'
import { isBusy } from '../agents.js'

/**
 * A project packed for another core (a server): what it needs to be the same
 * project there, conversations included, and nothing it can fetch itself.
 *
 * The repositories are not copied: the server clones each from its origin.
 * What origin does not have travels: commits in a bundle, changes not
 * committed as files, the project's own files (memory, docs, cockpit.yaml),
 * the journal rows and the engine's transcripts, so a conversation goes on
 * there where it stopped here.
 *
 * Left behind: the checkpoints (Undo of turns taken here) and running
 * servers. Nothing here is changed or deleted.
 */

export interface MoveManifest {
  version: 1
  machine: string
  createdAt: number
  from: { root: string; home: string; sep: string }
  project: { id: string; name: string; configName: string | null; settings: unknown }
  repos: RepoOut[]
  worktrees: WorktreeOut[]
  changes: ChangeOut[]
  /** Old checkout id → its path then, so the server can name it for its own path. */
  workspaces: [string, string][]
  /** Old topic id → its slug. */
  topics: [string, string][]
  transcripts: TranscriptOut[]
  /** Conversations whose attachments folder is in the package. */
  attachments: string[]
  /** What was left out, and why: shown on the server's report. */
  skipped: string[]
}

export interface RepoOut {
  path: string
  url: string | null
  /** Checked out in the main folder: a branch, or null when detached. */
  branch: string | null
  head: string | null
  /** In the package, or null when origin already has everything. */
  bundle: string | null
}

export interface WorktreeOut {
  path: string
  /** The main checkout it hangs off. */
  repo: string
  branch: string | null
  head: string | null
}

export interface ChangeOut {
  /** The checkout. */
  path: string
  /** Folder in the package holding the changed files, at their paths. */
  files: string
  deleted: string[]
}

export interface TranscriptOut {
  engineId: string
  /** The working directory the engine filed it under. */
  cwd: string
}

const SKIP_NAMES = new Set(['node_modules', '.DS_Store', '.venv', '__pycache__', 'Thumbs.db'])
const FILE_MAX = 20 * 1024 * 1024
const CHANGES_MAX = 3000
const FILES_MAX = 1024 * 1024 * 1024

type Row = Record<string, unknown>

/* ── reading the project ────────────────────────────────────────────────── */

function under(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep)
}

function hasGit(dir: string): boolean {
  return existsSync(join(dir, '.git'))
}

function parseList(v: unknown): string[] {
  try {
    const a = JSON.parse(String(v ?? '[]'))
    return Array.isArray(a) ? a.map(String) : []
  } catch {
    return []
  }
}

function checkouts(projectId: string): { mains: Workspace[]; trees: Workspace[] } {
  const all = registry.allWorkspaces(projectId).filter((w) => !w.remote)
  return { mains: all.filter((w) => w.kind === 'main'), trees: all.filter((w) => w.kind === 'worktree') }
}

async function out(cwd: string, args: string[]): Promise<string | null> {
  const r = await git(cwd, args)
  return r.ok ? r.stdout.trim() || null : null
}

/** origin's default branch, as this clone last saw it. */
async function originBase(cwd: string): Promise<string | null> {
  const head = await out(cwd, ['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD'])
  if (head) return head
  for (const b of ['origin/main', 'origin/master', 'origin/dev']) {
    if (await out(cwd, ['rev-parse', '--verify', '-q', 'refs/remotes/' + b])) return b
  }
  return null
}

/** Changed, added and deleted files in a checkout, ignored ones aside. */
async function changesIn(cwd: string): Promise<{ present: string[]; deleted: string[] }> {
  const r = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], 60_000)
  const present: string[] = []
  const deleted: string[] = []
  if (!r.ok) return { present, deleted }
  const parts = r.stdout.split('\0')
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]!
    if (e.length < 4) continue
    const xy = e.slice(0, 2)
    const path = e.slice(3)
    if (xy[0] === 'R' || xy[0] === 'C') {
      const from = parts[++i]
      if (xy[0] === 'R' && from) deleted.push(from)
    }
    if (existsSync(join(cwd, path))) present.push(path)
    else deleted.push(path)
  }
  return { present, deleted }
}

/** The project's own files: everything in its folder that is not a checkout. */
function walkFiles(root: string, each: (abs: string, rel: string, size: number) => boolean | void): void {
  const walk = (dir: string): boolean => {
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      return true
    }
    for (const n of names) {
      if (SKIP_NAMES.has(n)) continue
      const abs = join(dir, n)
      let st
      try {
        st = lstatSync(abs)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        if (hasGit(abs)) continue
        if (!walk(abs)) return false
      } else if (st.isFile()) {
        if (each(abs, relative(root, abs), st.size) === false) return false
      }
    }
    return true
  }
  walk(root)
}

/** The conversations of a project: run in its folder, or on it. */
function sessionsOf(projectId: string, root: string, topicIds: Set<string>): Row[] {
  const rows = getDb().prepare('SELECT * FROM agent_sessions').all() as Row[]
  return rows.filter(
    (r) =>
      r.scope_id === projectId ||
      (r.topic_id && topicIds.has(String(r.topic_id))) ||
      parseList(r.paths).some((p) => under(p, root)),
  )
}

/**
 * What stops a move: a turn under way, or a server running. A conversation
 * that is only open, between turns, moves as it is.
 */
export function blockers(projectId: string): string[] {
  const p = registry.getProject(projectId)
  if (!p) return []
  const out: string[] = []
  for (const w of registry.allWorkspaces(projectId)) {
    if (w.runtime && (w.runtime.status === 'up' || w.runtime.status === 'starting')) out.push(w.name + ': a server is running')
  }
  const topicIds = new Set(registry.allTopics(projectId, true).map((t) => t.id))
  for (const s of sessionsOf(projectId, p.root, topicIds)) {
    if (isBusy(String(s.id))) out.push('“' + (String(s.title || '') || 'A conversation') + '” is mid-turn')
  }
  return out
}

/** The conversations a move takes, by id. */
export function sessionIds(projectId: string): string[] {
  const p = registry.getProject(projectId)
  if (!p) return []
  const topicIds = new Set(registry.allTopics(projectId, true).map((t) => t.id))
  return sessionsOf(projectId, p.root, topicIds).map((s) => String(s.id))
}

/* ── the plan: what the sheet shows before anything moves ───────────────── */

export async function plan(projectId: string): Promise<MovePlan> {
  const p = registry.getProject(projectId)
  if (!p) throw new Error('unknown project: ' + projectId)
  const problems = blockers(projectId)
  const { mains, trees } = checkouts(projectId)
  const repos: MovePlan['repos'] = []
  for (const w of mains) {
    const url = await out(w.path, ['remote', 'get-url', 'origin'])
    const base = url ? await originBase(w.path) : null
    const count = await out(w.path, ['rev-list', '--count', '--branches', ...(base ? ['--not', base] : [])])
    const c = await changesIn(w.path)
    repos.push({ name: w.name, url, unpushed: Number(count ?? 0), changed: c.present.length + c.deleted.length })
  }
  for (const w of trees) {
    const c = await changesIn(w.path)
    const r = repos.find((x) => x.name === w.repoName)
    if (r) r.changed += c.present.length + c.deleted.length
  }
  let bytes = 0
  walkFiles(p.root, (_a, _r, size) => {
    bytes += size
    return bytes < FILES_MAX * 2
  })
  if (bytes > FILES_MAX) problems.push('Its own files outside the repositories are over 1 GB')
  const topicIds = new Set(registry.allTopics(projectId, true).map((t) => t.id))
  return {
    projectId,
    name: p.name,
    root: p.root,
    repos,
    worktrees: trees.length,
    conversations: sessionsOf(projectId, p.root, topicIds).filter((r) => r.hidden_at == null).length,
    filesBytes: bytes,
    problems,
  }
}

/* ── the package ────────────────────────────────────────────────────────── */

/**
 * Writes the package into `dir` (made empty first) and returns its manifest.
 * `step` names what it is doing, for the sheet.
 */
export async function pack(projectId: string, dir: string, step: (s: string) => void): Promise<MoveManifest> {
  const p = registry.getProject(projectId)
  if (!p) throw new Error('unknown project: ' + projectId)
  const live = blockers(projectId)
  if (live.length) throw new Error('Not now: ' + live.join('; '))
  const root = p.root
  const skipped: string[] = []
  mkdirSync(dir, { recursive: true })

  const { mains, trees } = checkouts(projectId)

  // Repositories: where the server clones each from, and what origin lacks.
  step('Packing commits not on origin')
  const repos: RepoOut[] = []
  mkdirSync(join(dir, 'bundles'), { recursive: true })
  for (const [i, w] of mains.entries()) {
    const url = await out(w.path, ['remote', 'get-url', 'origin'])
    const branch = await out(w.path, ['symbolic-ref', '--short', '-q', 'HEAD'])
    const head = await out(w.path, ['rev-parse', '-q', '--verify', 'HEAD'])
    const base = url ? await originBase(w.path) : null
    const file = 'bundles/' + i + '.bundle'
    // Every branch and tag, less what origin's default branch already holds:
    // that one the server's clone is sure to have, whatever else origin lost.
    const r = await git(w.path, ['bundle', 'create', join(dir, file), '--branches', '--tags', ...(base ? ['--not', base] : [])], 10 * 60_000)
    let bundle: string | null = file
    if (!r.ok) {
      bundle = null
      if (!/empty bundle/i.test(r.stderr)) skipped.push(w.name + ': its unpushed commits could not be packed (' + r.stderr.trim().split('\n').pop() + ')')
    }
    repos.push({ path: w.path, url, branch, head, bundle })
  }

  const worktrees: WorktreeOut[] = []
  for (const w of trees) {
    const common = await out(w.path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    const repo = common ? dirname(resolve(common)) : (mains.find((m) => m.repoName === w.repoName)?.path ?? null)
    if (!repo) {
      skipped.push(w.name + ': its repository was not found')
      continue
    }
    worktrees.push({
      path: w.path,
      repo,
      branch: await out(w.path, ['symbolic-ref', '--short', '-q', 'HEAD']),
      head: await out(w.path, ['rev-parse', '-q', '--verify', 'HEAD']),
    })
  }

  // Work not committed, in every checkout, as files.
  step('Packing changes not committed')
  const changes: ChangeOut[] = []
  for (const [i, w] of [...mains, ...trees].entries()) {
    const c = await changesIn(w.path)
    if (!c.present.length && !c.deleted.length) continue
    if (c.present.length > CHANGES_MAX) {
      skipped.push(w.name + ': ' + c.present.length + ' files changed, too many to carry (build output not ignored?); commit or ignore them')
      continue
    }
    const files = 'changes/' + i
    for (const rel of c.present) {
      const src = join(w.path, rel)
      let size = 0
      try {
        size = statSync(src).size
      } catch {
        continue
      }
      if (size > FILE_MAX) {
        skipped.push(w.name + ': ' + rel + ' is over 20 MB')
        continue
      }
      copyKeepingTime(src, join(dir, files, rel))
    }
    changes.push({ path: w.path, files, deleted: c.deleted })
  }

  // The project's own files: memory, docs, the manifest.
  step('Packing the project’s files')
  let bytes = 0
  walkFiles(root, (abs, rel, size) => {
    bytes += size
    if (bytes > FILES_MAX) {
      skipped.push('The project’s own files stopped at 1 GB: the rest stayed here')
      return false
    }
    copyKeepingTime(abs, join(dir, 'files', rel))
  })

  // The journal: the conversations, their turns, the topics and the rest.
  step('Packing conversations')
  const d = getDb()
  const topics = d.prepare('SELECT * FROM topics WHERE project_id = ?').all(projectId) as Row[]
  const topicIds = new Set(topics.map((t) => String(t.id)))
  const sessions = sessionsOf(projectId, root, topicIds)
  const sids = sessions.map((s) => String(s.id))
  const sidJson = JSON.stringify(sids)

  const wsPairs = new Map<string, string>()
  for (const w of registry.allWorkspaces(projectId)) if (!w.remote) wsPairs.set(w.id, w.path)
  for (const s of sessions) {
    const paths = parseList(s.paths)
    const ids = parseList(s.workspace_ids)
    paths.forEach((path, i) => {
      if (ids[i] && under(path, root)) wsPairs.set(ids[i]!, path)
    })
  }
  for (const t of topics) if (t.root_path) wsPairs.set(stableId('ws', String(t.root_path)), String(t.root_path))
  const wsJson = JSON.stringify([...wsPairs.keys()])

  const owners = JSON.stringify(['p:' + projectId, ...sids.map((s) => 's:' + s), ...[...wsPairs.keys()].map((w) => 'w:' + w)])
  const rows: Record<string, Row[]> = {
    agent_sessions: sessions,
    agent_turns: d.prepare('SELECT * FROM agent_turns WHERE session_id IN (SELECT value FROM json_each(?))').all(sidJson) as Row[],
    events: d
      .prepare(
        "SELECT * FROM events WHERE type != 'runtime.log' AND (project_id = ? OR workspace_id IN (SELECT value FROM json_each(?)) OR json_extract(actor, '$.sessionId') IN (SELECT value FROM json_each(?))) ORDER BY seq",
      )
      .all(projectId, wsJson, sidJson) as Row[],
    topics,
    repo_marks: d.prepare('SELECT * FROM repo_marks WHERE project_id = ?').all(projectId) as Row[],
    terminal_history: d.prepare('SELECT * FROM terminal_history WHERE project_id = ?').all(projectId) as Row[],
    touches: d.prepare('SELECT * FROM touches WHERE workspace_id IN (SELECT value FROM json_each(?))').all(wsJson) as Row[],
    peer_messages: d
      .prepare('SELECT * FROM peer_messages WHERE from_session IN (SELECT value FROM json_each(?)) OR to_session IN (SELECT value FROM json_each(?))')
      .all(sidJson, sidJson) as Row[],
    usage_hours: d.prepare('SELECT * FROM usage_hours WHERE owner IN (SELECT value FROM json_each(?))').all(owners) as Row[],
  }
  writeFileSync(join(dir, 'rows.json'), JSON.stringify(rows))

  // The engine's transcripts, so `--resume` finds them there.
  step('Packing transcripts')
  const engineIds = new Set<string>()
  for (const s of sessions) for (const k of ['engine_session_id', 'fork_engine']) if (s[k]) engineIds.add(String(s[k]))
  for (const t of rows.agent_turns!) if (t.anchor_session) engineIds.add(String(t.anchor_session))
  const found = indexTranscripts(engineIds)
  const transcripts: TranscriptOut[] = []
  for (const [id, folder] of found) {
    const s = sessions.find((x) => x.engine_session_id === id || x.fork_engine === id)
    const candidates = [...(s ? parseList(s.paths) : []), ...sessions.flatMap((x) => parseList(x.paths)), root]
    const cwd = candidates.find((c) => encode(c) === folder) ?? (s ? parseList(s.paths)[0] : null) ?? root
    const from = join(engineProjectsDir(), folder)
    copyKeepingTime(join(from, id + '.jsonl'), join(dir, 'transcripts', id + '.jsonl'))
    if (existsSync(join(from, id))) cpSync(join(from, id), join(dir, 'transcripts', id), { recursive: true })
    transcripts.push({ engineId: id, cwd })
  }

  const attachments: string[] = []
  for (const sid of sids) {
    const at = join(COCKPIT_HOME, 'attachments', sid)
    if (!existsSync(at)) continue
    cpSync(at, join(dir, 'attachments', sid), { recursive: true })
    attachments.push(sid)
  }

  const row = loadConfig().projects.find((x) => x.root === root)
  const manifest: MoveManifest = {
    version: 1,
    machine: machineLabel(),
    createdAt: Date.now(),
    from: { root, home: COCKPIT_HOME, sep },
    project: { id: projectId, name: p.name, configName: row?.name ?? null, settings: row?.settings ?? {} },
    repos,
    worktrees,
    changes,
    workspaces: [...wsPairs],
    topics: topics.map((t) => [String(t.id), String(t.slug)]),
    transcripts,
    attachments,
    skipped,
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 1))
  return manifest
}

/**
 * What the server calls this machine: in a branch kept beside its own
 * (`feature-mac`) and in the folder its changes are set aside in.
 */
function machineLabel(): string {
  return process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : 'linux'
}

/** The engine files a transcript under its working directory, so spelled. */
function encode(cwd: string): string {
  return resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-')
}

/** Where each of these transcripts is, by its engine id. */
function indexTranscripts(ids: Set<string>): Map<string, string> {
  const found = new Map<string, string>()
  const base = engineProjectsDir()
  let folders: string[] = []
  try {
    folders = readdirSync(base)
  } catch {
    return found
  }
  for (const f of folders) {
    for (const id of ids) {
      if (!found.has(id) && existsSync(join(base, f, id + '.jsonl'))) found.set(id, f)
    }
  }
  return found
}

function copyKeepingTime(src: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(src, dest)
  try {
    const st = statSync(src)
    utimesSync(dest, st.atime, st.mtime)
  } catch {
    /* the time is a courtesy */
  }
}
