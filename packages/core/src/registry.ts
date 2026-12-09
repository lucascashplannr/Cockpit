import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { featuresOff, hasMemoryEntries, protectedPatterns, stableId } from '@cockpit/shared'
import type {
  Capability, ManifestV1, ProjectSettings, RemoteRepo, Setup, Topic, Project, Workspace, WorkspaceDetails,
} from '@cockpit/shared'
import * as topicStore from './topics/store.js'
import type { TopicRecord } from './topics/store.js'
import * as preparing from './topics/preparing.js'
import { markOf } from './repoMarks.js'
import { absolutePath, loadConfig, migrateLegacyLocks, updateConfig, projectSettings, setProjectSettings } from './config.js'
import { childRepos, detectCapabilities, findManifest, groupedRepos, projectNameFor, readManifest } from './detect.js'
import { commonDirOf, fetchRemote, git, isRepo, isWorktree, listWorktrees, probeGit } from './git.js'
import { run } from './exec.js'
import * as remote from './remote.js'
import { remoteAt } from './remoteMap.js'
import { append } from './journal.js'
import { leaseCovering, leasesCovering } from './leases.js'
import { runtimeStateFor } from './runtime/index.js'
import { releaseForWorkspace } from './ports.js'
import { covers, liveSessions, sessionsTouching } from './agents.js'

/**
 * §13 — "Réconciliation plutôt que mutation." Desired state is the manifest;
 * real state is probed; the difference is what the UI shows. Nothing that git,
 * the filesystem or the process table already knows is persisted (§3.4).
 */

/** §3.4 — probe, never remember: the declared state is re-read, not cached. */
function manifestOf(project: Project): ManifestV1 | null {
  return project.manifestPath ? readManifest(project.manifestPath).manifest : null
}

const projects = new Map<string, Project>()
const workspaces = new Map<string, Workspace>()
const topics = new Map<string, Topic>()

export function allProjects(): Project[] {
  return [...projects.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export function allWorkspaces(projectId?: string): Workspace[] {
  const list = [...workspaces.values()]
  // Read on the way out: a probe rebuilds the checkout, the status outlives it.
  for (const w of list) if (w.kind === 'main') w.mark = markOf(w)
  const filtered = projectId ? list.filter((w) => w.projectId === projectId) : list
  return filtered.sort((a, b) => {
    if (a.projectId !== b.projectId) return a.projectId.localeCompare(b.projectId)
    // main checkouts first: they are workspaces in their own right (§4).
    if (a.kind !== b.kind) return a.kind === 'main' ? -1 : b.kind === 'main' ? 1 : 0
    return a.name.localeCompare(b.name)
  })
}

/**
 * §4 — persisted topics first, inferred ones after. A topic Cockpit merely
 * guessed from matching branch names is real enough to display, but it is
 * never allowed to shadow one the user actually opened.
 */
export function allTopics(projectId?: string, includeArchived = false): Topic[] {
  const list = [...topics.values()].map(withRecord)
  // An archived topic has no workspaces left to derive it from, so it never
  // enters the map. Without this it was a row nobody could see, reopen or
  // remove — invisible state, which §3.4 exists to prevent.
  if (includeArchived) {
    for (const rec of topicStore.list(projectId)) {
      if (rec.state !== 'closed' || list.some((f) => f.id === rec.id)) continue
      list.push({
        id: rec.id,
        projectId: rec.projectId,
        name: rec.name,
        slug: rec.slug,
        rootPath: rec.rootPath,
        workspaceIds: [],
        state: 'closed',
        ticket: rec.ticket,
        review: rec.review,
        mark: rec.mark,
        setup: rec.setup,
        derived: false,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      })
    }
  }
  const filtered = projectId ? list.filter((f) => f.projectId === projectId) : list
  return filtered.sort((a, b) => {
    if ((a.state === 'closed') !== (b.state === 'closed')) return a.state === 'closed' ? 1 : -1
    if (a.derived !== b.derived) return a.derived ? 1 : -1
    return b.updatedAt - a.updatedAt
  })
}

export function getTopic(id: string): Topic | null {
  const f = topics.get(id)
  if (f) return withRecord(f)
  return allTopics(undefined, true).find((x) => x.id === id) ?? null
}

/**
 * §3.4 applied to the topic itself: membership is probed and cached in the
 * map, but the mutable half — its name, its live/parked state, what it has
 * cost — lives in the table and is read back on every call. Activating a
 * topic must not have to trigger a full reconcile to become true.
 */
function withRecord(f: Topic): Topic {
  if (f.derived) return f
  const rec = topicStore.get(f.id)
  if (!rec) return f
  return {
    ...f,
    name: rec.name,
    state: rec.state,
    ticket: rec.ticket,
    review: rec.review,
    mark: rec.mark,
    // Read here, not at reconcile: it moves line by line while nothing else does.
    preparing: preparing.get(rec.id, rec.rootPath),
    updatedAt: rec.updatedAt,
  }
}

export function getProject(id: string): Project | null {
  return projects.get(id) ?? null
}

export function getWorkspace(id: string): Workspace | null {
  return workspaces.get(id) ?? null
}

/** Read on request for the details sheet; see `WorkspaceDetails`. */
export async function workspaceDetails(id: string): Promise<WorkspaceDetails | null> {
  const w = workspaces.get(id)
  if (!w) return null
  let createdAt: number | null = null
  try {
    const st = statSync(w.path)
    // Zero is what a filesystem without birth times reports.
    createdAt = st.birthtimeMs > 0 ? st.birthtimeMs : null
  } catch {
    createdAt = null
  }
  if (!isRepo(w.path)) return { createdAt, remoteUrl: null, head: null }

  const [remote, log] = await Promise.all([
    git(w.path, ['remote', 'get-url', 'origin']),
    git(w.path, ['log', '-1', '--format=%H%x00%s%x00%an%x00%ct']),
  ])
  const [sha, subject, author, ct] = log.ok ? log.stdout.trim().split('\0') : []
  return {
    createdAt,
    remoteUrl: remote.ok ? remote.stdout.trim() || null : null,
    head: sha ? { sha, subject: subject ?? '', author: author ?? '', at: Number(ct) * 1000 } : null,
  }
}

/**
 * §6 + §21.2 — whose memory a checkout's work reads and writes.
 *
 * The topic's, when it is in one: the understanding belongs to the work, not
 * to one of the checkouts it spans. Otherwise the **project's**, at its root —
 * which is what lets an agent on the frontend leave the backend's agent a
 * note without either of them being in a topic. A repository on its own is
 * never the unit: two repositories of one project doing one thing is exactly
 * the case a memory is for.
 */
export function memoryFileOf(ws: Workspace): string {
  const topic = ws.topicId ? getTopic(ws.topicId) : null
  if (topic) return topicMemoryFile(topic)
  return join(getProject(ws.projectId)?.root ?? ws.path, '.cockpit', 'memory.md')
}

/**
 * Every topic has its own memory, whatever its setup. One laid out in its own
 * folder keeps it there, beside CONTEXT.md. A topic that is only a branch in
 * the existing checkout has no folder of its own, so its memory lives with the
 * project's, one file per topic — it used to fall through to the project's
 * memory itself, and a topic's understanding mixed into everything else is
 * exactly what a topic is for keeping apart.
 */
export function topicMemoryFile(topic: Pick<Topic, 'rootPath' | 'projectId' | 'slug'>): string {
  if (topic.rootPath) return join(topic.rootPath, '.cockpit', 'memory.md')
  const project = getProject(topic.projectId)
  return join(project?.root ?? '.', '.cockpit', 'topics', topic.slug + '.md')
}

/** Whether a memory file has anything in it beyond the template. */
function memoryWritten(file: string): boolean {
  try {
    return existsSync(file) && hasMemoryEntries(readFileSync(file, 'utf8'))
  } catch {
    return false
  }
}

export function requireWorkspace(id: string): Workspace {
  const w = workspaces.get(id)
  if (!w) throw new Error('unknown workspace: ' + id)
  return w
}

export function workspaceForPath(path: string): Workspace | null {
  const p = resolve(path)
  let best: Workspace | null = null
  for (const w of workspaces.values()) {
    if (p === w.path || p.startsWith(w.path + '/')) {
      if (!best || w.path.length > best.path.length) best = w
    }
  }
  return best
}

export function addProject(root: string): Project {
  const abs = absolutePath(root, 'the project folder')
  if (!existsSync(abs) || !statSync(abs).isDirectory()) {
    throw new Error('not a directory: ' + abs)
  }
  updateConfig((c) => {
    if (!c.projects.some((p) => p.root === abs)) c.projects.push({ root: abs, addedAt: Date.now() })
  })
  return buildProject(abs)
}

/** The machine-local display override, if the user set one. */
function configNameFor(root: string): string | null {
  const entry = loadConfig().projects.find((p) => p.root === root)
  const n = entry?.name?.trim()
  return n ? n : null
}

function requireProject(projectId: string): Project {
  const p = projects.get(projectId)
  if (!p) throw new Error('unknown project: ' + projectId)
  return p
}

/** Forget everything derived from a root, so it can be rebuilt from scratch. */
function dropProject(p: Project): void {
  for (const wid of p.workspaceIds) workspaces.delete(wid)
  for (const fid of p.topicIds) topics.delete(fid)
  projects.delete(p.id)
}

/**
 * §16 — what would be pulled out from under someone. Moving or trashing a
 * folder while a dev server writes to it or an agent is mid-turn corrupts both,
 * so both operations refuse rather than warn.
 */
function liveWork(p: Project): string[] {
  const out: string[] = []
  for (const wid of p.workspaceIds) {
    const w = workspaces.get(wid)
    if (w) out.push(...liveIn(w))
  }
  return out
}

function liveIn(w: Workspace): string[] {
  const out: string[] = []
  if (w.runtime && (w.runtime.status === 'up' || w.runtime.status === 'starting')) {
    out.push(w.name + ': runtime is ' + w.runtime.status)
  }
  if (w.agentSessions.length) {
    out.push(w.name + ': ' + w.agentSessions.length + ' agent session(s) open')
  }
  return out
}

/**
 * The same question as `liveWork`, asked of a path rather than of a project:
 * what is running under this folder that moving it would pull the ground out
 * from under (§16). Used before a folder is wrapped into a project of its own.
 */
export function liveWorkUnder(path: string): string[] {
  const p = resolve(path)
  const out: string[] = []
  for (const w of workspaces.values()) {
    if (w.path !== p && !w.path.startsWith(p + '/')) continue
    out.push(...liveIn(w))
  }
  return out
}

/**
 * §15 — the machine's settings for one project, merged and written to
 * `~/.cockpit`. Journaled because a protected branch is a rule, and a rule that
 * appears from nowhere is one nobody can account for later (§3.3).
 */
export function setSettings(projectId: string, patch: Partial<ProjectSettings>): Project {
  const p = requireProject(projectId)
  const next = setProjectSettings(p.root, patch)
  append({ type: 'project.settings', projectId, payload: { root: p.root, settings: next } })
  return buildProject(p.root)
}

/* ── repositories on other machines (remote.ts) ───────────────────────── */

export function addRemote(projectId: string, r: Omit<RemoteRepo, 'id'>): Project {
  const p = requireProject(projectId)
  const list = p.settings.remoteRepos
  const name = r.name.trim()
  if (!name) throw new Error('Give it a name.')
  const taken = new Set([...list.map((x) => x.name), ...allWorkspaces(projectId).filter((w) => w.kind === 'main').map((w) => w.name)])
  if (taken.has(name)) throw new Error(p.name + ' already has a repository called ' + name + '.')
  const repo: RemoteRepo = { ...r, name, id: stableId('rmt', projectId + '\0' + r.target + '\0' + r.path + '\0' + Date.now()) }
  setProjectSettings(p.root, { remoteRepos: [...list, repo] })
  append({ type: 'project.remote_added', projectId, payload: { name, target: r.target, path: r.path } })
  return buildProject(p.root)
}

export function updateRemote(projectId: string, id: string, patch: Partial<Omit<RemoteRepo, 'id'>>): Project {
  const p = requireProject(projectId)
  const list = p.settings.remoteRepos
  const was = list.find((x) => x.id === id)
  if (!was) throw new Error('That repository is no longer in ' + p.name + '.')
  const next = { ...was, ...patch, id }
  if (patch.name !== undefined) {
    next.name = patch.name.trim()
    if (!next.name) throw new Error('Give it a name.')
    if (next.name !== was.name && allWorkspaces(projectId).some((w) => w.kind === 'main' && w.name === next.name)) {
      throw new Error(p.name + ' already has a repository called ' + next.name + '.')
    }
  }
  setProjectSettings(p.root, { remoteRepos: list.map((x) => (x.id === id ? next : x)) })
  append({ type: 'project.remote_changed', projectId, payload: { id, name: next.name } })
  return buildProject(p.root)
}

export function removeRemote(projectId: string, id: string): Project {
  const p = requireProject(projectId)
  const list = p.settings.remoteRepos
  const was = list.find((x) => x.id === id)
  if (!was) return p
  const ws = [...workspaces.values()].find((w) => w.remote?.id === id)
  if (ws) {
    const live = [...liveIn(ws), ...(leaseCovering(ws.path) ? [ws.name + ': an agent holds it'] : [])]
    if (live.length) throw new Error('stop these first — ' + live.join('; '))
  }
  setProjectSettings(p.root, { remoteRepos: list.filter((x) => x.id !== id) })
  append({ type: 'project.remote_removed', projectId, payload: { name: was.name, target: was.target, path: was.path } })
  return buildProject(p.root)
}

export function renameProject(projectId: string, name: string | null): Project {
  const p = requireProject(projectId)
  const next = name?.trim() ?? ''
  updateConfig((c) => {
    const entry = c.projects.find((x) => x.root === p.root)
    if (!entry) return
    if (next) entry.name = next
    else delete entry.name
  })
  append({ type: 'project.renamed', projectId, payload: { root: p.root, name: next || null } })
  return buildProject(p.root)
}

/**
 * The project id is `stableId('prj', root)`, so a move is not a mutation: the
 * old project and its workspaces cease to exist and a new set is built at the
 * new path. The caller gets the new project and must re-select it.
 */
export function moveProject(projectId: string, root: string, moveFiles: boolean): Project {
  const p = requireProject(projectId)
  const abs = absolutePath(root, 'the new folder')
  if (abs === p.root) return p

  const live = liveWork(p)
  if (live.length) throw new Error('stop these first — ' + live.join('; '))

  if (moveFiles) {
    if (!existsSync(p.root)) throw new Error('nothing at ' + p.root + ' to move')
    if (existsSync(abs)) throw new Error('already exists: ' + abs)
    mkdirSync(dirname(abs), { recursive: true })
    try {
      renameSync(p.root, abs)
    } catch (e) {
      // EXDEV: rename cannot cross a filesystem, and copying a repo tree behind
      // the user's back is worse than saying so.
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'EXDEV') {
        throw new Error(abs + ' is on another volume — move it yourself, then point Cockpit at it')
      }
      throw e
    }
  } else if (!existsSync(abs) || !statSync(abs).isDirectory()) {
    throw new Error('not a directory: ' + abs)
  }

  const name = configNameFor(p.root)
  updateConfig((c) => {
    c.projects = c.projects.filter((x) => x.root !== abs && x.root !== p.root)
    c.projects.push({ root: abs, addedAt: Date.now(), ...(name ? { name } : {}) })
  })

  dropProject(p)
  append({ type: 'project.moved', projectId, payload: { from: p.root, to: abs, moveFiles } })
  return buildProject(abs)
}

/**
 * To the system Trash, never `rm -rf`: this is the one action in the app that
 * touches somebody's source tree, and it has to stay recoverable.
 */
export async function trashProject(projectId: string): Promise<string> {
  const p = requireProject(projectId)

  const live = liveWork(p)
  if (live.length) throw new Error('stop these first — ' + live.join('; '))

  const unpushed = p.workspaceIds
    .map((id) => workspaces.get(id))
    .filter((w): w is Workspace => !!w && !!w.git?.hasUnpushedWork)
    .map((w) => w.name)
  if (unpushed.length) {
    throw new Error('unpushed commits in ' + unpushed.join(', ') + ' — push or drop them first')
  }

  const root = p.root
  if (existsSync(root)) {
    const r =
      process.platform === 'darwin'
        ? await run('osascript', [
            '-e',
            'tell application "Finder" to delete POSIX file "' + root.replace(/"/g, '\\"') + '"',
          ])
        : await run('gio', ['trash', root])
    if (!r.ok) throw new Error('could not move to Trash: ' + (r.stderr || r.stdout).trim())
  }

  updateConfig((c) => {
    c.projects = c.projects.filter((x) => x.root !== root)
  })
  dropProject(p)
  append({ type: 'project.trashed', projectId, payload: { root } })
  return root
}

export function forgetProject(projectId: string): void {
  const p = projects.get(projectId)
  if (!p) return
  updateConfig((c) => {
    c.projects = c.projects.filter((x) => x.root !== p.root)
  })
  for (const wid of p.workspaceIds) workspaces.delete(wid)
  for (const fid of p.topicIds) topics.delete(fid)
  projects.delete(projectId)
  append({ type: 'workspace.forgotten', projectId, payload: { root: p.root } })
}

/**
 * §7 — one repository leaves the project and nothing on disk moves. The
 * project-level Untrack, one level down.
 *
 * What makes it more than dropping a row is that worktrees are only ever
 * found *from* their repository (`discoverWorktrees`), so every branch of this
 * one leaves the list with it. A branch that belongs to a topic cannot: the
 * topic would go on to be merged, closed or deleted without the one checkout
 * it can no longer see, and that checkout would be left in the topic's folder
 * with whatever was in it. So this refuses rather than warns, the way a move
 * does (§16), and names the topics.
 */
export async function untrackRepo(projectId: string, workspaceId: string): Promise<Project> {
  const p = requireProject(projectId)
  const main = workspaces.get(workspaceId)
  if (!main || main.projectId !== p.id || main.kind !== 'main') {
    throw new Error('not a repository of ' + p.name)
  }
  // On another machine: it leaves the list, and nothing there is touched.
  if (main.remote) return removeRemote(projectId, main.remote.id)
  if (resolve(main.path) === resolve(p.root)) {
    throw new Error(main.name + ' is the project itself — untrack the project instead.')
  }

  // Probed now rather than read off `repoName`: two repositories can share a
  // folder name, and git is the one that knows whose worktree is whose.
  const linked = (await listWorktrees(main.path))
    .filter((e) => resolve(e.path) !== resolve(main.path))
    .map((e) => workspaces.get(stableId('ws', e.path)))
    .filter((w): w is Workspace => !!w)

  const held = new Set<string>()
  for (const w of linked) {
    const topic = w.topicId ? topics.get(w.topicId) : null
    if (topic && !topic.derived) held.add(withRecord(topic).name)
  }
  if (held.size) {
    throw new Error(
      main.name + ' still has a branch in ' + [...held].join(', ') + ' — close or delete ' +
        (held.size === 1 ? 'that topic' : 'those topics') + ' first',
    )
  }

  const live = [main, ...linked].flatMap((w) => [
    ...liveIn(w),
    ...(leaseCovering(w.path) ? [w.name + ': an agent holds it'] : []),
  ])
  if (live.length) throw new Error('stop these first — ' + live.join('; '))

  const rel = relative(p.root, main.path).split(sep).join('/')
  setProjectSettings(p.root, { untrackedRepos: [...projectSettings(p.root).untrackedRepos, rel] })
  // By hand: a reconcile only drops a workspace whose folder is gone, and
  // these are all still there.
  for (const w of [main, ...linked]) workspaces.delete(w.id)
  append({ type: 'project.repo_untracked', projectId, payload: { root: p.root, path: main.path } })
  return buildProject(p.root)
}

/** The way back. A path that is not on the list is not an error: it is tracked already. */
export function trackRepo(projectId: string, path: string): Project {
  const p = requireProject(projectId)
  const listed = projectSettings(p.root).untrackedRepos
  if (!listed.includes(path)) return p
  setProjectSettings(p.root, { untrackedRepos: listed.filter((r) => r !== path) })
  append({ type: 'project.repo_tracked', projectId, payload: { root: p.root, path: resolve(p.root, path) } })
  return buildProject(p.root)
}

/**
 * Reads the desired state (manifest, or nothing) and enumerates the real
 * workspaces on disk. Pure structure — no probing yet, that is a second pass.
 */
function buildProject(root: string): Project {
  const projectId = stableId('prj', root)
  const manifestPath = findManifest(root)
  const parsed = manifestPath ? readManifest(manifestPath) : { manifest: null, issues: [] }
  const manifest = parsed.manifest

  const name = configNameFor(root) ?? projectNameFor(root, manifest)
  const defaultSetup = (manifest?.setup ?? 'branch') as Setup
  const caps = detectCapabilities(root, manifest, '')
  // §5 — a tracker kept on this machine, for a project with no cockpit.yaml to
  // name it in. Beats detection (a GitHub remote is not a choice); a
  // manifest's `tickets:` beats it.
  const kept = projectSettings(root).tickets
  if (kept && !caps.some((c) => c.id === 'tickets' && c.source === 'manifest')) {
    const i = caps.findIndex((c) => c.id === 'tickets')
    if (i >= 0) caps.splice(i, 1)
    caps.push({ id: 'tickets', impl: kept.provider, source: 'settings', detail: { ...kept } })
  }

  // Which folders hold repos: declared, or discovered one level down, or the
  // root itself for the plain mono-repo case.
  let repoPaths: string[]
  if (manifest?.repos?.length) {
    repoPaths = manifest.repos.map((r) => resolve(root, r.path))
  } else if (isRepo(root)) {
    repoPaths = [root]
  } else {
    // §4 — and one level further, in the folders that group them.
    repoPaths = [...childRepos(root), ...groupedRepos(root)]
  }
  // §7 — what this machine was told to leave out, whoever listed it above.
  const untracked = new Set(projectSettings(root).untrackedRepos.map((r) => resolve(root, r)))
  repoPaths = repoPaths.filter((rp) => !untracked.has(resolve(rp)))

  // Before the settings are read: an older build kept one protected list for
  // the whole project, and it lands on each repository the project holds.
  migrateLegacyLocks(root, repoPaths.filter((rp) => existsSync(rp)).map((rp) => basename(rp)))

  const project: Project = {
    id: projectId,
    name,
    settings: projectSettings(root),
    root,
    manifestPath,
    capabilities: caps,
    defaultSetup,
    workspaceIds: [],
    topicIds: [],
  }

  const seen = new Set<string>()

  const addWorkspace = (path: string, kind: Workspace['kind'], displayName?: string, groupId: string | null = null) => {
    const id = stableId('ws', path)
    if (seen.has(id)) return id
    seen.add(id)
    // §8 — only a checkout of a repository has a repository's identity. The
    // project folder is not one, and letting it answer to a repo name is how
    // `Developpement/Schoolgen` (the project) claimed `repo: Schoolgen` (the
    // repo inside it) and allocated itself a second port for the same server.
    const repoName = kind === 'main' || kind === 'worktree' ? basename(path) : ''
    const wsCaps: Capability[] = detectCapabilities(path, manifest, repoName)
    const prev = workspaces.get(id)
    const ws: Workspace = {
      id,
      projectId,
      kind,
      name: displayName ?? basename(path),
      path,
      repoName,
      repo: isRepo(path) ? path : null,
      git: prev?.git ?? null,
      runtime: prev?.runtime ?? null,
      topicId: prev?.topicId ?? null,
      groupId,
      capabilities: wsCaps,
      agentSessions: [],
      lease: null,
      hasMemory: existsSync(join(path, '.cockpit', 'memory.md')),
      lastProbedAt: prev?.lastProbedAt ?? 0,
      diskBytes: prev?.diskBytes ?? null,
      off: featuresOff(project.settings, repoName),
    }
    if (ws.off!.includes('servers')) ws.runtime = null
    workspaces.set(id, ws)
    project.workspaceIds.push(id)
    if (!prev) append({ type: 'workspace.discovered', projectId, workspaceId: id, payload: { path, kind } })
    return id
  }

  // The root is a group when it holds several repos rather than being one.
  if (repoPaths.length > 1 || (!isRepo(root) && repoPaths.length > 0)) {
    addWorkspace(root, 'group', name)
  }

  for (const rp of repoPaths) {
    if (!existsSync(rp)) continue
    // §4 — exactly two levels down, the folder between is the group: the one
    // shape a group has. Deeper than that is a layout, not a group.
    const parent = dirname(resolve(rp))
    const grouped = dirname(parent) === resolve(root) && parent !== resolve(root)
    const groupId = grouped ? addWorkspace(parent, 'group', basename(parent)) : null
    addWorkspace(rp, 'main', undefined, groupId)
  }

  // Repositories on other machines (remote.ts): listed in this machine's
  // settings, since no folder here holds them. Each gets the folder the core
  // keeps for it as its path, and is a repository's main checkout like any
  // other, minus what only a local disk has (worktrees, a runtime).
  const far = project.settings.remoteRepos
  remote.keepOnly(projectId, new Set(far.map((r) => r.id)))
  for (const r of far) {
    const path = remote.mount(projectId, r)
    const id = stableId('ws', path)
    if (seen.has(id)) continue
    seen.add(id)
    const prev = workspaces.get(id)
    const ws: Workspace = {
      id,
      projectId,
      kind: 'main',
      name: r.name,
      path,
      repoName: r.name,
      repo: path,
      git: prev?.git ?? null,
      runtime: null,
      topicId: null,
      groupId: null,
      capabilities: [{ id: 'vcs', impl: 'git', source: 'detected' }],
      agentSessions: [],
      lease: null,
      hasMemory: existsSync(join(path, '.cockpit', 'memory.md')),
      lastProbedAt: prev?.lastProbedAt ?? 0,
      diskBytes: null,
      remote: { id: r.id, target: r.target, port: r.port, path: r.path, error: prev?.remote?.error ?? null },
      off: featuresOff(project.settings, r.name),
    }
    workspaces.set(id, ws)
    project.workspaceIds.push(id)
    if (!prev) append({ type: 'workspace.discovered', projectId, workspaceId: id, payload: { path, kind: 'main', remote: r.target + ':' + r.path } })
  }
  // One that left the list leaves the registry: its folder here stays, so
  // the reconcile's "is it still on disk" would never drop it.
  for (const w of [...workspaces.values()]) {
    if (w.projectId === projectId && w.remote && !seen.has(w.id)) workspaces.delete(w.id)
  }

  if (repoPaths.length === 0 && !isRepo(root) && !far.length) {
    // A folder with no repo at all is still a workspace (§7, dernier cas).
    addWorkspace(root, 'external', name)
  }

  // §4 — a group is its folder holding repositories. Emptied, it is a folder
  // again, and its row goes even though the folder is still on disk — which is
  // the one case the reconcile's "is it still there" never catches.
  for (const w of [...workspaces.values()]) {
    if (w.projectId === projectId && w.kind === 'group' && !w.topicId && !seen.has(w.id)) workspaces.delete(w.id)
  }

  projects.set(projectId, project)
  return project
}

/**
 * The branch `git worktree list` gave each worktree on the last pass, by
 * workspace id: what a worktree is on before it has been probed (the boot
 * enumeration runs before any probe), and while a probe has failed.
 */
const listedBranch = new Map<string, string | null>()

/** Second pass: worktrees have to be listed from a live repo. */
async function discoverWorktrees(project: Project): Promise<void> {
  // A remote repository's worktrees are folders of that machine: none of
  // them is a checkout this core can open.
  const mains = project.workspaceIds
    .map((id) => workspaces.get(id)!)
    .filter((w) => w && w.kind === 'main' && w.repo && !w.remote)

  for (const main of mains) {
    const entries = await listWorktrees(main.path)
    for (const entry of entries) {
      if (resolve(entry.path) === resolve(main.path)) continue
      if (!existsSync(entry.path)) continue
      const id = stableId('ws', entry.path)
      listedBranch.set(id, entry.branch)
      const known = workspaces.get(id)
      if (known) {
        project.workspaceIds.includes(id) || project.workspaceIds.push(id)
        // Its repository may have joined or left a group since.
        known.groupId = main.groupId ?? null
        known.off = featuresOff(project.settings, known.repoName)
        continue
      }
      const ws: Workspace = {
        id,
        projectId: project.id,
        kind: 'worktree',
        name: entry.branch ?? basename(entry.path),
        path: entry.path,
        // The one place the link to the main checkout exists: worktrees are
        // enumerated *from* it, and the path alone cannot say which repo this
        // is a checkout of (§8).
        repoName: basename(main.path),
        repo: entry.path,
        git: null,
        runtime: null,
        topicId: null,
        groupId: main.groupId ?? null,
        capabilities: detectCapabilities(entry.path, manifestOf(project), basename(main.path)),
        agentSessions: [],
        lease: null,
        hasMemory: existsSync(join(entry.path, '.cockpit', 'memory.md')),
        lastProbedAt: 0,
        diskBytes: null,
        off: featuresOff(project.settings, basename(main.path)),
      }
      workspaces.set(id, ws)
      project.workspaceIds.push(id)
      append({
        type: 'workspace.discovered',
        projectId: project.id,
        workspaceId: id,
        payload: { path: entry.path, kind: 'worktree', branch: entry.branch },
      })
    }
  }
}

/**
 * §4 — a topic is a decoration over workspaces, and it comes from two places.
 *
 * Persisted: the user opened it, so its identity, name and live/parked state
 * outlive the daemon (that is the whole point of the table). Its membership is
 * still probed, because a worktree deleted by hand must drop out of the topic
 * rather than linger in a list. A worktree inside the topic's own folder is
 * the topic's, whatever its HEAD says; one elsewhere is matched by branch.
 *
 * The folder comes first because the branch is not always there to read.
 * Mid-rebase HEAD is detached, and a pass that landed then (the boot
 * enumeration before any probe, a probe that failed, a rebase moving between
 * two reads) filed the repository under an inferred topic named after its
 * folder: one repository, a red "rebasing", in a topic nobody made.
 *
 * Inferred: worktrees on a branch no record owns. Only on a branch that was
 * read: a worktree whose branch is unknown is a loose repository row, never a
 * topic named after something that is not a branch. An inferred topic has no
 * root folder, so it can hold neither a memory nor a cross-repo context.
 */
function deriveTopics(project: Project): void {
  // Keyed on the project, not on the previous `topicIds`: buildProject hands
  // back a fresh Project whose list is already empty, so trusting it left every
  // stale topic — an archived one above all — in the map for good.
  for (const [fid, f] of [...topics]) {
    if (f.projectId === project.id) topics.delete(fid)
  }
  project.topicIds = []

  const records = topicStore.list(project.id)
  const inside = (path: string, root: string) => resolve(path).startsWith(resolve(root) + sep)
  // A worktree in a record's folder, closed records included: the leftovers
  // of a closed topic are that topic's, not material for an inferred one. An
  // open record first, since a topic reopened under its old name has the
  // closed one's folder.
  const homeOf = (w: Workspace) => {
    const at = records.filter((r) => r.rootPath && inside(w.path, r.rootPath))
    return at.find((r) => r.state !== 'closed') ?? at[0] ?? null
  }

  const claimed = new Set<string>()
  const home = new Map<string, TopicRecord>()
  const byBranch = new Map<string, Workspace[]>()
  for (const id of project.workspaceIds) {
    const w = workspaces.get(id)
    if (!w || w.kind !== 'worktree') continue
    w.topicId = null
    const h = homeOf(w)
    if (h) {
      home.set(w.id, h)
      continue
    }
    // Probed, or as listed while it has not been (or could not be).
    const branch = w.git ? w.git.branch : (listedBranch.get(w.id) ?? null)
    if (!branch) continue
    const arr = byBranch.get(branch) ?? []
    arr.push(w)
    byBranch.set(branch, arr)
  }
  const housed = (rec: TopicRecord) =>
    project.workspaceIds
      .map((id) => workspaces.get(id))
      .filter((w): w is Workspace => !!w && home.get(w.id) === rec)

  for (const rec of records) {
    if (rec.state === 'closed') continue

    // Membership is probed, never stored: the worktrees in its folder or on
    // its branch, plus the topic's own root folder when it has one.
    const group = [...housed(rec), ...(byBranch.get(rec.slug) ?? [])]
    const rootWs = rec.rootPath ? workspaces.get(stableId('ws', rec.rootPath)) : undefined

    const topic: Topic = {
      id: rec.id,
      projectId: project.id,
      name: rec.name,
      slug: rec.slug,
      rootPath: rec.rootPath,
      workspaceIds: [...(rootWs ? [rootWs.id] : []), ...group.map((w) => w.id)],
      state: rec.state,
      ticket: rec.ticket,
      review: rec.review,
      mark: rec.mark,
      setup: rec.setup,
      derived: false,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    }
    topics.set(topic.id, topic)
    project.topicIds.push(topic.id)
    for (const w of group) {
      w.topicId = topic.id
      // Inside a topic every worktree is on the same branch by construction,
      // so the branch name distinguishes nothing. The repository does.
      w.name = basename(w.path)
      claimed.add(w.id)
    }
    if (rootWs) {
      rootWs.topicId = topic.id
      claimed.add(rootWs.id)
    }
    if (rec.state === 'running' && !group.length) {
      // The worktrees are gone from under it; a live topic with nothing in it
      // is a lie, and parking it is the honest reading.
      topicStore.patch(rec.id, (x) => {
        x.state = 'stopped'
      })
      topic.state = 'stopped'
    }
  }

  // Branches a persisted record already owns — including a closed one, whose
  // worktrees may still be on disk. Without this the leftovers of a closed
  // topic are re-derived as an "inferred" topic under the same stable id,
  // which resurrects it under its branch name and hides the real record.
  const owned = new Set(records.map((r) => r.slug))

  for (const [branch, group] of byBranch) {
    if (owned.has(branch)) continue
    if (group.every((w) => claimed.has(w.id))) continue
    const rest = group.filter((w) => !claimed.has(w.id))
    const id = stableId('feat', project.id, branch)
    if (topics.has(id)) continue
    const existing = topics.get(id)
    const topic: Topic = {
      id,
      projectId: project.id,
      name: branch,
      slug: branch,
      rootPath: null,
      workspaceIds: rest.map((w) => w.id),
      state: 'stopped',
      ticket: existing?.ticket ?? null,
      review: existing?.review ?? null,
      mark: null,
      setup: 'isolated',
      derived: true,
      createdAt: existing?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
    }
    topics.set(id, topic)
    project.topicIds.push(id)
    for (const w of rest) w.topicId = id
  }
}

/**
 * §8 — the part of the manifest a topic's folder runs: the servers declared
 * for the project (no `repo:`), which run in the topic's own folder, and
 * nothing else. The rest of the file — `runtime:`, tickets, review — is about
 * the repositories, and a topic folder is not one. `guess:` travels too: a
 * guess deleted on the project's folder is deleted on a topic's.
 */
function projectLevelOf(manifest: ManifestV1 | null): ManifestV1 | null {
  if (!manifest?.servers && !manifest?.guess) return null
  const servers = Object.fromEntries(Object.entries(manifest.servers ?? {}).filter(([, d]) => !d.repo))
  return {
    version: 1,
    name: manifest.name,
    servers,
    ...(manifest.start ? { start: manifest.start } : {}),
    ...(manifest.guess ? { guess: manifest.guess } : {}),
  }
}

/**
 * A topic's folder sits in `worktrees/<slug>/`, outside the project root, so
 * no amount of scanning finds it. It is registered explicitly: it is the group
 * workspace that holds the memory and the cross-repo CONTEXT.md (§7), and an
 * agent can be scoped to it to reach every repository at once.
 */
function addTopicRoots(project: Project): void {
  const caps = (dir: string) => detectCapabilities(dir, projectLevelOf(manifestOf(project)), '')
  for (const rec of topicStore.list(project.id)) {
    if (rec.state === 'closed' || !rec.rootPath || !existsSync(rec.rootPath)) continue
    const id = stableId('ws', rec.rootPath)
    const known = workspaces.get(id)
    if (known) {
      // Re-read every time: the manifest is edited from the window, and a
      // project server declared after the topic was opened belongs here too.
      known.capabilities = caps(rec.rootPath)
      if (!project.workspaceIds.includes(id)) project.workspaceIds.push(id)
      continue
    }
    const ws: Workspace = {
      id,
      projectId: project.id,
      kind: 'group',
      name: rec.name,
      path: rec.rootPath,
      /** A topic folder is not a checkout of a repository (§8). */
      repoName: '',
      repo: null,
      git: null,
      runtime: null,
      topicId: rec.id,
      capabilities: caps(rec.rootPath),
      agentSessions: [],
      lease: null,
      hasMemory: existsSync(join(rec.rootPath, '.cockpit', 'memory.md')),
      lastProbedAt: 0,
      diskBytes: null,
    }
    workspaces.set(id, ws)
    project.workspaceIds.push(id)
    append({
      type: 'workspace.discovered',
      projectId: project.id,
      workspaceId: id,
      payload: { path: rec.rootPath, kind: 'group', topicId: rec.id },
    })
  }
}

export async function probeWorkspace(id: string): Promise<Workspace> {
  const ws = requireWorkspace(id)
  if (ws.remote) return probeRemote(ws)
  ws.git = ws.repo ? await probeGit(ws.path, baseOverride(ws.path)) : null
  if (ws.kind === 'main' && (await isWorktree(ws.path))) ws.kind = 'worktree'
  ws.off = featuresOff(projects.get(ws.projectId)?.settings, ws.repoName)
  ws.runtime = ws.off.includes('servers') ? null : await runtimeStateFor(ws)
  ws.leases = leasesCovering(ws.path)
  ws.lease = ws.leases[0] ?? null
  ws.agentSessions = sessionsTouching(ws.path).map((s) => s.id)
  // §6 — the memory this checkout's work reads, so this agrees with what
  // `memory.read` returns and what the agent is actually handed. Something
  // written in it, not the file: every topic has the file from the start.
  ws.hasMemory = memoryWritten(memoryFileOf(ws))
  ws.lastProbedAt = Date.now()
  workspaces.set(id, ws)
  return ws
}

/**
 * A repository on another machine: reached first, so a machine that does not
 * answer keeps the state it last had and says why, rather than turning into a
 * repository with no git at all. No runtime, no worktree check: neither is
 * something this core can run or open there.
 */
async function probeRemote(ws: Workspace): Promise<Workspace> {
  const r = ws.remote!
  const m = remote.hostOf({ target: r.target, port: r.port, keyId: remoteKeyOf(ws) })
  ws.off = featuresOff(projects.get(ws.projectId)?.settings, ws.repoName)
  r.error = await remote.reach(m)
  // Git switched off: not probed. Here every read is a trip over SSH (a large
  // checkout's status is megabytes), and no topic covers a repository on
  // another machine. Its branch is still read, in one small call: branch
  // protection is judged on it (`standingOn`), and git off must not lift it.
  if (!r.error) {
    const off = ws.off.includes('git')
    ws.git = off ? null : await probeGit(ws.path, baseOverride(ws.path))
    r.branch = off
      ? (await git(ws.path, ['rev-parse', '--abbrev-ref', 'HEAD'], 10_000)).stdout.trim() || null
      : (ws.git?.branch ?? null)
  }
  ws.leases = leasesCovering(ws.path)
  ws.lease = ws.leases[0] ?? null
  ws.agentSessions = sessionsTouching(ws.path).map((s) => s.id)
  ws.hasMemory = memoryWritten(memoryFileOf(ws))
  ws.lastProbedAt = Date.now()
  return ws
}

function remoteKeyOf(ws: Workspace): string | null {
  const p = projects.get(ws.projectId)
  return p?.settings.remoteRepos.find((x) => x.id === ws.remote?.id)?.keyId ?? null
}

/**
 * The pass currently running, so a second caller can wait for it rather than
 * be told there was nothing to do.
 *
 * A flag was enough while a pass was pure local probing and took milliseconds.
 * It now goes to the network first, and the window is long enough that Refresh
 * lands inside a timer tick often — where `if (reconciling) return 0` meant the
 * button did nothing at all and said "refreshed". A person pressing it is the
 * one caller that must not be swallowed.
 *
 * Nor is a pass asked for after something was just done. Those used to be
 * dropped too, and a topic opened inside a timer tick was pushed to the window
 * from a registry that had listed the worktrees before they existed: the row
 * only appeared on Refresh. Everyone waits their turn now; only the timer,
 * which has nothing of its own to report, steps aside.
 */
let inFlight: Promise<number> | null = null

/** The single entry point that brings the in-memory view back in line with
 *  reality. Idempotent and replayable, so it doubles as diagnostics (§13). */
export async function reconcile(
  projectId?: string,
  /**
   * Whether to go and ask origin before re-probing. `throttled` is the default
   * and is what the 60s timer and every post-apply reconcile want; `force` is
   * the Refresh button — a person asking on purpose, who should not be told
   * "nothing changed" because a 120-second window had not elapsed.
   */
  opts: { fetch?: 'throttled' | 'force' | 'never'; ifIdle?: boolean } = {},
): Promise<number> {
  if (inFlight && opts.ifIdle) return 0
  // The network first, and outside the pass: a fetch can take seconds, and
  // everyone waiting for a pass (every plan's re-probe after it ran) used to
  // wait for the fetches inside it. What is fetched here is what the registry
  // already knows of; a repository the pass itself discovers is fetched there.
  if (opts.fetch !== 'never') {
    await fetchRepos(projectId, opts.fetch === 'force')
    if (inFlight && opts.ifIdle) return 0
  }
  // A loop, not one await: several callers can be waiting on the same pass,
  // and each of them has to find the way clear for itself.
  while (inFlight) await inFlight.catch(() => 0)
  const pass = runReconcile(projectId, opts)
  inFlight = pass
  try {
    return await pass
  } finally {
    inFlight = null
  }
}

/**
 * One fetch per repository the registry knows of in these projects (all of
 * them when none is named). Several checkouts of one repository share its
 * remote-tracking refs, so one fetch speaks for all of them (git.ts
 * `fetchRemote`); the main checkout is the one asked, being the one a topic's
 * work happens least in.
 */
async function fetchRepos(projectId: string | undefined, force: boolean): Promise<void> {
  const ids = [...workspaces.values()].filter((w) => !projectId || w.projectId === projectId).map((w) => w.id)
  await fetchEach(ids, force)
}

async function fetchEach(workspaceIds: string[], force: boolean): Promise<void> {
  const byRepo = new Map<string, Workspace>()
  for (const id of workspaceIds) {
    const w = workspaces.get(id)
    if (!w?.repo || !existsSync(w.path)) continue
    // On another machine a fetch is a write there (FETCH_HEAD, the remote
    // refs) made from that machine's own network, on a server that may be
    // production, and Refresh would wait on it (an origin there that never
    // answers held it 30 seconds). Not on a pass: its Terminal fetches.
    if (w.remote) continue
    const key = commonDirOf(w.path) ?? w.path
    const had = byRepo.get(key)
    if (!had || (had.kind !== 'main' && w.kind === 'main')) byRepo.set(key, w)
  }
  // In parallel: network calls, and independent of each other.
  await Promise.all([...byRepo.values()].map((w) => fetchRemote(w.path, { force, background: true })))
}

/**
 * The structural half of a pass: which workspaces and topics exist, and where.
 * No probe, no network — one `git worktree list` per repository and a handful
 * of `existsSync`, so it finishes in milliseconds where a full pass takes
 * seconds because it goes to origin first.
 *
 * It exists so the service can be structurally complete *before* it starts
 * listening (§13 rule 3 is "probe at boot", not "serve a registry that is
 * still empty"). A window that connected inside the probe window was handed an
 * empty list and told "unknown workspace" about workspaces that were on disk
 * the whole time; the ids answer from the first `hello` now, and the probe
 * fills in `git` and `runtime` behind them.
 */
export async function hydrate(projectId?: string): Promise<void> {
  for (const root of rootsFor(projectId)) {
    if (!existsSync(root)) continue
    const project = buildProject(root)
    addTopicRoots(project)
    await discoverWorktrees(project)
    deriveTopics(project)
  }
}

function rootsFor(projectId?: string): string[] {
  if (projectId) return [projects.get(projectId)?.root].filter((x): x is string => !!x)
  return loadConfig().projects.map((p) => p.root)
}

async function runReconcile(
  projectId: string | undefined,
  opts: { fetch?: 'throttled' | 'force' | 'never' },
): Promise<number> {
  const roots = rootsFor(projectId)

  // Drop workspaces whose folder no longer exists — a manual `rm -rf` must
  // not leave the UI lying (§3.4).
  for (const [id, w] of [...workspaces]) {
    if (!existsSync(w.path)) {
      workspaces.delete(id)
      listedBranch.delete(id)
      // §11 — its ports go back to the range. Nothing else ever gave them back.
      releaseForWorkspace(w.projectId, id)
      append({ type: 'workspace.forgotten', projectId: w.projectId, workspaceId: id, payload: { path: w.path } })
    }
  }

  let changed = 0
  for (const root of roots) {
    if (!existsSync(root)) continue
    const project = buildProject(root)
    addTopicRoots(project)
    await discoverWorktrees(project)
    // Before the probe, not after: the probe reads the refs this moves. Done
    // already by `reconcile` for every repository it knew of, so this is
    // throttled: it only goes to origin for one this pass just discovered.
    if (opts.fetch !== 'never') await fetchEach(project.workspaceIds, false)
    // Side by side: each checkout is its own folder, and the readers they run
    // share one bounded pool (git.ts `readSlot`). One after another, a pass
    // over 28 checkouts held every waiting plan for seconds.
    await Promise.all(project.workspaceIds.map((wid) => probeWorkspace(wid)))
    changed += project.workspaceIds.length
    deriveTopics(project)
  }
  append({ type: 'core.reconciled', payload: { projects: roots.length, workspaces: changed } })
  return changed
}

/**
 * §3.4 — `lease` and `agentSessions` are the two fields on a workspace that a
 * conversation moves without anything on disk changing. Probing a repository
 * to learn that an agent started in it is absurd, and not refreshing them at
 * all is why the badges in the list only caught up on the next reconcile: the
 * push after `agent.start` carried the same stale array it had before.
 *
 * Both are read back from memory here, for every workspace at once, which is
 * one query rather than one per row.
 */
export function refreshAgentActivity(): void {
  const live = liveSessions()
  for (const ws of workspaces.values()) {
    ws.leases = leasesCovering(ws.path)
    ws.lease = ws.leases[0] ?? null
    ws.agentSessions = live.filter((s) => covers(s, ws.path)).map((s) => s.id)
  }
}

/**
 * After a plan that moved commits but no branch and no folder — a commit, an
 * amend, a push, a stash — only the repositories it ran in can have changed.
 *
 * Every checkout of those repositories is probed, not just the ones the plan
 * named: worktrees share their refs, so a commit on `main` moves the Catch up
 * count of every topic branched from it, and a push moves `origin/<branch>`
 * for all of them. Nothing outside those repositories is touched: what used to
 * run here was a full `reconcile()`, every repository of every project probed
 * one after the other plus a fetch of each, and the window waited for all of
 * it before learning its own commit had landed. The 60-second pass still
 * covers everything else.
 */
export async function refreshRepos(workspaceIds: string[]): Promise<void> {
  const touched = workspaceIds.map((id) => workspaces.get(id)).filter((w): w is Workspace => !!w && !!w.repo)
  const keys = new Set(touched.map((w) => w.projectId + '\0' + w.repoName))
  const ids = new Set(touched.map((w) => w.id))
  for (const w of workspaces.values()) {
    if (w.repo && w.repoName && keys.has(w.projectId + '\0' + w.repoName) && existsSync(w.path)) ids.add(w.id)
  }
  // Side by side: each repository's git queues on its own folder (§16), so
  // checkouts of different repositories never wait on each other.
  await Promise.all([...ids].map((id) => probeWorkspace(id).catch(() => null)))
}

/** Cheap refresh used by the watcher: git + lease only, no runtime probing. */
export async function refreshGit(id: string): Promise<Workspace | null> {
  const ws = workspaces.get(id)
  if (!ws || !ws.repo) return null
  ws.git = await probeGit(ws.path, baseOverride(ws.path))
  ws.leases = leasesCovering(ws.path)
  ws.lease = ws.leases[0] ?? null
  ws.lastProbedAt = Date.now()
  return ws
}


/**
 * §15 — the branch a workspace's project says it works against, or null.
 *
 * The probe is right nearly always and this is the escape hatch for when it is
 * not: `origin/HEAD` points at a `main` nobody has merged into for a year while
 * the work happens on `develop`. Answered by path because the callers that need
 * it — a plan, a topic being opened — hold a path and not a project.
 */
export function baseOverride(path: string): string | null {
  // A remote repository's folder is not under its project's root.
  const far = remoteAt(path)
  if (far) return projects.get(far.mount.projectId)?.settings.defaultBranch ?? null
  for (const p of projects.values()) {
    if (path === p.root || path.startsWith(p.root + '/')) return p.settings.defaultBranch
  }
  return null
}

/**
 * §16 — the branches this checkout's repository protects. Empty unless set.
 * A topic's branch of `api` answers to `api`'s list, the same as its main
 * checkout does: the setting is about the repository, not the folder.
 */
export function protectedBranches(w: Workspace): string[] {
  return protectedPatterns(projects.get(w.projectId)?.settings, w.repoName)
}
