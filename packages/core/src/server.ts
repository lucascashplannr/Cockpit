import { dirname, join, relative, resolve, sep } from 'node:path'
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { WebSocketServer, WebSocket } from 'ws'
import { hostname } from 'node:os'
import {
  CLOSE_TOKEN_REFUSED, featureOn, MEMORIZE_PROMPT, MEMORY_NEW, MEMORY_OFF, PROJECT_MEMORY, PROTOCOL_VERSION, contractText, documentPrompt, handoffPrompt, isHandoff,
  groupMemoryId, isMemorize, normalizeCommitRules, normalizeContextLimit, normalizeMarkStatuses, normalizePauseLimit, normalizePortRange, topicMemoryId,
} from '@cockpit/shared'
import type {
  AgentAnswers, AgentScope, AttachmentInput, BrowserInfo, CockpitEvent, CockpitSettings, ConfigView, CoreStatus, Declaration, DeployNote, RpcRequest, RpcResponse,
  Conversation, ConversationMarkKind, LoadoutChoice, PermissionMode, Project, ProjectSettings, RemoteRepo, ServerBoardRow, ServerPush, SkillWhere, TicketEvent, TicketMove, TicketRef, TrackerChoice, Workspace,
} from '@cockpit/shared'
import { BIND_ADDRESS, COCKPIT_HOME, DEFAULT_PORT, PROJECTS_ROOT, PREVIEWS, absolutePath, loadConfig, safeResolve, updateConfig } from './config.js'
import { append, bus, countEvents, forSession, tail, touchedBy } from './journal.js'
import * as commands from './commands.js'
import * as declare from './declare.js'
import * as registry from './registry.js'
import * as scaffold from './scaffold.js'
import * as groups from './groups.js'
import * as watcher from './watcher.js'
import * as skills from './skills.js'
import * as files from './files.js'
import * as search from './search.js'
import * as diff from './diff.js'
import * as history from './history.js'
import * as plans from './plans.js'
import * as memory from './memory.js'
import * as memoryTidy from './memoryTidy.js'
import * as docs from './docs.js'
import * as docsSignals from './docsSignals.js'
import * as leases from './leases.js'
import * as accounts from './accounts.js'
import * as planLimits from './planLimits.js'
import * as remote from './remote.js'
import * as move from './move/index.js'
import * as sshKeys from './ssh.js'
import * as agents from './agents.js'
import * as attachments from './attachments.js'
import * as summary from './summary.js'
import * as conflictFile from './conflictFile.js'
import * as review from './review.js'
import * as tickets from './tickets/index.js'
import * as topics from './topics/index.js'
import { forgetRepoMarks, setRepoMark } from './repoMarks.js'
import { dropKinds } from './mark.js'
import * as preparing from './topics/preparing.js'
import * as conflict from './conflict.js'
import * as seed from './seed.js'
import * as database from './database.js'
import * as commit from './commit.js'
import * as agentGit from './agentGit.js'
import * as stash from './stash.js'
import * as discard from './discard.js'
import * as terminals from './terminals.js'
import * as browser from './browser.js'
import * as terminalHistory from './terminalHistory.js'
import * as runtime from './runtime/index.js'
import * as supervisor from './supervisor.js'
import { portMap } from './ports.js'
import { agentRefusal, writeRefusal } from './protect.js'
import { defaultBranch } from './git.js'
import * as restore from './restore.js'
import * as checkpoints from './checkpoints.js'
import * as usage from './usage.js'
import * as scope from './scope.js'
import { readManifest } from './detect.js'
import { browse } from './browse.js'
import { LOG_PATH } from './logfile.js'
import { run } from './exec.js'
import { termBus } from './terminals.js'
import * as auth from './auth.js'

/**
 * §13 — "Transport : WebSocket local, schéma validé. Seule l'adresse change
 * en distant." Nothing below this line knows whether the client is the
 * Electron window, the CLI, or a machine across a network.
 */

/**
 * Plans that move commits, the index or a stash, and never a branch, a folder
 * or a topic. After one, `git.apply` re-probes only the repositories it ran in
 * instead of running the full pass over every project (registry.refreshRepos).
 * Anything not listed takes the full pass: a missing entry is only slower.
 */
const COMMITS_ONLY = new Set([
  'commit', 'amend', 'undo commit', 'stage', 'push', 'topic.push', 'topic.pull',
  'stash', 'stash pop', 'stash apply', 'stash drop',
])

const clients = new Set<WebSocket>()
const startedAt = Date.now()
let listeningOn = DEFAULT_PORT


function status(): CoreStatus {
  return {
    // Handed over by the app that launched this service. A service started
    // some other way (the CLI, a bare `tsx`) has no app to be the version of.
    version: process.env.COCKPIT_APP_VERSION || 'unknown',
    protocol: PROTOCOL_VERSION,
    pid: process.pid,
    startedAt,
    build: process.env.COCKPIT_BUILD === 'packaged' ? 'packaged' : 'source',
    port: listeningOn,
    bind: BIND_ADDRESS,
    projectsRoot: PROJECTS_ROOT,
    previews: PREVIEWS,
    home: COCKPIT_HOME,
    logPath: LOG_PATH,
    runtime: process.versions.node,
    path: process.env.PATH ?? '',
    journalEvents: countEvents(),
    projects: registry.allProjects().length,
    workspaces: registry.allWorkspaces().length,
    activeLeases: leases.list().length,
    activeProcesses: registry.allWorkspaces().reduce(
      (n, w) => n + (w.runtime?.processes.length ?? 0),
      0,
    ),
    deployed: deployNote(),
  }
}

/** What deploy/autodeploy.sh left: the commit it last took, or could not. */
function deployNote(): DeployNote | null {
  try {
    const d = JSON.parse(readFileSync(join(COCKPIT_HOME, 'deployed.json'), 'utf8')) as Record<string, unknown>
    if (typeof d.sha !== 'string' || !/^[0-9a-f]{7,40}$/.test(d.sha)) return null
    return {
      sha: d.sha,
      subject: typeof d.subject === 'string' ? d.subject.slice(0, 200) : '',
      at: typeof d.at === 'number' ? d.at * (d.at < 1e12 ? 1000 : 1) : 0,
      ok: d.ok !== false,
      ...(typeof d.error === 'string' && d.error ? { error: d.error.slice(0, 500) } : {}),
    }
  } catch {
    return null
  }
}

/** §15 — the machine-local settings, plus what the registry can suggest. */
function configView(): ConfigView {
  const c = loadConfig()
  const settings: CockpitSettings = {
    devRoot: c.devRoot ?? null,
    ide: c.ide,
    commitRules: normalizeCommitRules(c.commitRules),
    contextLimit: c.contextLimit,
    pauseLimit: c.pauseLimit,
    shell: c.shell ?? null,
    journalRetentionDays: c.journalRetentionDays,
    portRange: c.portRange,
    portBlocklist: c.portBlocklist,
    statuses: c.statuses,
  }
  return { settings, suggestedDevRoot: scaffold.suggestedDevRoot() }
}

/**
 * The last text of each whole-list push, so the same list is never sent twice
 * in a row. An agent at work pushes the session list on every tool call and
 * the workspace list along with it, and most of those workspace lists are the
 * one the window already has: each still cost a parse and a re-render there.
 * Forgotten when a window connects, so the first push after is always sent.
 */
const lastSnapshot = new Map<string, string>()
const SNAPSHOTS = new Set(['workspaces', 'agents', 'projects', 'topics'])

export function broadcast(msg: ServerPush): void {
  const text = JSON.stringify(msg)
  if (SNAPSHOTS.has(msg.t)) {
    if (lastSnapshot.get(msg.t) === text) return
    lastSnapshot.set(msg.t, text)
  }
  for (const c of clients) {
    if (c.readyState === WebSocket.OPEN) c.send(text)
  }
}

export function pushWorkspaces(): void {
  broadcast({ t: 'workspaces', workspaces: registry.allWorkspaces() })
}

/**
 * §3.3 — the UI is a view over what the core pushes, never a source of truth
 * of its own. Without this a window that adds a project sees its own rail go
 * stale, and every other window never learns at all.
 */
export function pushProjects(): void {
  broadcast({ t: 'projects', projects: registry.allProjects() })
}

/** How a remote repository is reached, as the window sends it. */
interface RemoteConn {
  target: string
  port?: number | null
  path: string
  keyId?: string | null
  key?: string | null
}

/**
 * The host to try. A key pasted but not yet saved is written for the length
 * of one call and removed after: testing a connection keeps nothing.
 */
function remoteHost(p: RemoteConn): { host: { target: string; port: number | null; keyId: string | null }; drop: () => void } {
  const target = (p.target ?? '').trim()
  if (!target || target.startsWith('-') || /\s/.test(target)) throw new Error('Name the machine as user@host, or a Host from ~/.ssh/config.')
  const temp = p.key ? sshKeys.saveKey(p.key) : null
  return {
    host: { target, port: p.port ?? null, keyId: temp ?? p.keyId ?? null },
    drop: () => sshKeys.removeKey(temp),
  }
}

export function pushTopics(): void {
  broadcast({ t: 'topics', topics: registry.allTopics() })
}

/** Everything derived from the registry, after a change that could move any of it. */
async function afterRegroup(projectId: string): Promise<Project> {
  await registry.reconcile(projectId, { fetch: 'never' })
  watcher.start(() => pushWorkspaces())
  pushAll()
  pushAgents()
  const project = registry.allProjects().find((x) => x.id === projectId)
  if (!project) throw new Error('the project went missing while its repositories moved')
  return project
}

function pushAll(): void {
  pushProjects()
  pushWorkspaces()
  pushTopics()
}

export function pushAgents(): void {
  broadcast({ t: 'agents', sessions: agents.list() })
}

/**
 * A conversation starting, speaking or ending changes two things at once: the
 * session list, and the `lease` / `agentSessions` the workspace rows draw their
 * badges from. Pushing only the first is what made the list say "no agent here"
 * while one was plainly running (§3.3 — the window shows the last push, so the
 * last push has to be complete).
 */

function pushAgentActivity(): void {
  if (activityTimer) {
    clearTimeout(activityTimer)
    activityTimer = null
  }
  registry.refreshAgentActivity()
  pushAgents()
  pushWorkspaces()
}

/**
 * The same push, for the engine's own events: at most one per beat however
 * many arrive in it. Building the list reads every conversation's turns, and
 * an agent at work emits a change on every tool call, every result and every
 * message, so pushing each one kept the core busy enough that a reply to
 * anything else (a send, a commit, a file listing) waited its turn behind
 * them. A handler that answers a request still pushes at once, before the
 * answer, and takes any beat that was waiting with it.
 */
let activityTimer: ReturnType<typeof setTimeout> | null = null
const ACTIVITY_BEAT_MS = 50

function pushAgentActivitySoon(): void {
  if (activityTimer) return
  activityTimer = setTimeout(() => {
    activityTimer = null
    pushAgentActivity()
  }, ACTIVITY_BEAT_MS)
}

/** Opens a path in the configured editor / Finder / browser (§2: the cockpit
 *  opens the IDE at the right place, it is not the IDE). */
/**
 * §11 — every checkout with a runtime, and what it is doing right now.
 *
 * Deliberately across *all* projects rather than the active one: the question
 * this answers is "which of the things I have running is on which port", and
 * that question does not stop at the project boundary — running two topics of
 * two different projects at once is the case the global allocator exists for.
 */
function serverBoard(): ServerBoardRow[] {
  const projects = new Map(registry.allProjects().map((pr) => [pr.id, pr.name]))
  const topics = new Map(registry.allTopics(undefined, true).map((t) => [t.id, t.name]))

  return registry
    .allWorkspaces()
    .filter((w) => w.runtime)
    .map((w) => ({
      workspaceId: w.id,
      workspace: w.name,
      projectId: w.projectId,
      project: projects.get(w.projectId) ?? w.projectId,
      topic: w.topicId ? (topics.get(w.topicId) ?? null) : null,
      branch: w.git?.branch ?? null,
      impl: w.runtime!.impl,
      status: w.runtime!.status,
      url: w.runtime!.preview?.kind === 'url' ? (w.runtime!.preview.value ?? null) : null,
      ports: w.runtime!.ports.map((x) => ({ name: x.name, port: x.port })),
      processes: w.runtime!.processes.length,
    }))
    // Up first, then starting, then the rest: the board is read top-down and
    // what is actually serving is what it is being read for.
    .sort((a, b) => rank(a.status) - rank(b.status) || a.project.localeCompare(b.project))
}

const STATUS_RANK: Record<string, number> = { up: 0, starting: 1, unhealthy: 2, down: 3, unknown: 4 }
const rank = (st: string) => STATUS_RANK[st] ?? 5

/**
 * Hands a folder or a URL to the OS: `open` on macOS, Explorer on Windows,
 * `xdg-open` elsewhere. Explorer wants backslashes (a forward-slash path lands
 * on Documents) and exits 1 even when it opened the window, so on Windows only
 * a failure to spawn it at all counts as failure. It also honours `run`'s
 * default `windowsHide` — the folder window opens, invisible — so that is off.
 */
async function openWithOs(target: string) {
  if (process.platform === 'win32') {
    const arg = /^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : target.replace(/\//g, '\\')
    const r = await run('explorer.exe', [arg], { timeoutMs: 10_000, windowsHide: false })
    return { ok: r.code !== 127, stderr: r.stderr }
  }
  const r = await run(process.platform === 'darwin' ? 'open' : 'xdg-open', [target], { timeoutMs: 10_000 })
  return { ok: r.ok, stderr: r.stderr }
}

/**
 * §16 — the window asks first; this is the wall behind the question. Of the
 * repository the file is in: reached from a folder above it, the folder
 * protects nothing.
 */
function wallFor(workspaceId: string, rel: string): void {
  const ws = registry.requireWorkspace(workspaceId)
  const own = files.repoOf(ws, safeResolve(ws.path, rel))
  const refusal = writeRefusal([own ?? ws], 'save')
  if (refusal) throw new Error(refusal)
}

/**
 * A file shown selected in its folder, where the system can; a folder is
 * opened. Opening the file itself would hand it to whatever app runs it.
 */
async function reveal(full: string): Promise<{ ok: boolean; stderr: string }> {
  if (!statSync(full, { throwIfNoEntry: false })?.isFile()) return openWithOs(full)
  if (process.platform === 'darwin') return run('open', ['-R', full], { timeoutMs: 10_000 })
  if (process.platform !== 'win32') return openWithOs(dirname(full))
  const r = await run('explorer.exe', ['/select,', full.replace(/\//g, '\\')], { timeoutMs: 10_000, windowsHide: false })
  return { ok: r.code !== 127, stderr: r.stderr }
}

/**
 * `locate`: a window on another machine opens it itself (an editor over
 * Remote-SSH, its own browser), so the core only says what it would have
 * opened. Nothing runs here: on a server there is no screen to open it on.
 */
async function openIn(workspaceId: string, target: string, path?: string, locate?: boolean) {
  const ws = registry.requireWorkspace(workspaceId)
  // Its folder here holds none of its files.
  if (ws.remote && target !== 'browser') return { ok: false, detail: ws.name + ' is on ' + ws.remote.target + ': open it from its Terminal', path: '' }
  const cfg = loadConfig()
  const full = path ? ws.path + '/' + path : ws.path

  if (locate) {
    if (target !== 'browser') return { ok: true, detail: '', path: full }
    const p = await runtime.preview(ws)
    if (p.kind !== 'url' || !p.value) return { ok: false, detail: 'no preview URL for this workspace' }
    return { ok: true, detail: '', url: p.value }
  }
  if (target === 'finder') {
    const r = await reveal(full)
    return { ok: r.ok, detail: r.stderr }
  }
  if (target === 'browser') {
    const p = await runtime.preview(ws)
    if (p.kind !== 'url' || !p.value) return { ok: false, detail: 'no preview URL for this workspace' }
    const r = await openWithOs(p.value)
    return { ok: r.ok, detail: p.value }
  }
  const r = await run(cfg.ide, [full], { timeoutMs: 10_000 })
  if (!r.ok && process.platform !== 'darwin') {
    return { ok: false, detail: 'editor "' + cfg.ide + '" not found on PATH' }
  }
  if (!r.ok) {
    const fallback = await run('open', ['-a', 'Visual Studio Code', full], { timeoutMs: 10_000 })
    return { ok: fallback.ok, detail: fallback.ok ? '' : 'editor "' + cfg.ide + '" not found on PATH' }
  }
  return { ok: true, detail: '' }
}

/**
 * §5 — `agents.allow` in the manifest, or the built-in set when it is absent.
 *
 * Read as the *tool set* the session is confined to, which is what it always
 * meant — it simply could not be enforced as one until the engine was given a
 * replacement list rather than an addition to its own (§16).
 */
function allowFor(projectId?: string): string[] | undefined {
  if (!projectId) return undefined
  const project = registry.allProjects().find((x) => x.id === projectId)
  if (!project?.manifestPath) return undefined
  const { manifest } = readManifest(project.manifestPath)
  const allow = manifest?.agents?.allow
  return allow?.length ? allow : undefined
}

/** §6 — conversations left alone, summarised before their cache expires. Run every minute. */
export function compactPaused(): void {
  void agents.compactPaused((c) => allowFor(registry.getWorkspace(c.workspaceIds[0] ?? '')?.projectId)).catch((e) => {
    process.stderr.write('[cockpit-core] a pause summary failed: ' + String(e) + '\n')
  })
}

type Handler = (params: never, ws: WebSocket) => unknown | Promise<unknown>

/**
 * What each window is watching in the agent's browser, so a closed socket
 * stops its screencast and a second watch of the same tab is not two.
 */
const browserWatches = new WeakMap<WebSocket, Map<string, BrowserWatch>>()
interface BrowserWatch {
  watcher: browser.Watcher
  stop: () => void
}

function watchesOf(ws: WebSocket): Map<string, BrowserWatch> {
  let m = browserWatches.get(ws)
  if (!m) browserWatches.set(ws, (m = new Map()))
  return m
}

/** A browser frame as one binary message: the header's length (4 bytes), the header as JSON, the image. */
function sendFrame(ws: WebSocket, head: Record<string, unknown>, image: Buffer): void {
  if (ws.readyState !== WebSocket.OPEN) return
  const json = Buffer.from(JSON.stringify(head))
  const size = Buffer.alloc(4)
  size.writeUInt32BE(json.length)
  ws.send(Buffer.concat([size, json, image]), { binary: true })
}

function browserKey(p: { key?: unknown }): string {
  const k = typeof p?.key === 'string' ? p.key : ''
  if (!/^[a-zA-Z0-9:_-]{1,120}$/.test(k)) throw new Error('not a browser tab: ' + k)
  return k
}

/** The checkouts a conversation was started on, those that still exist. */
function sessionWorkspaces(ids: string[]): Workspace[] {
  return ids.map((id) => registry.getWorkspace(id)).filter((w): w is Workspace => !!w)
}

/** The project a conversation belongs to: its first checkout's. */
function projectOfConversation(c: { workspaceIds: string[] }): string | null {
  for (const id of c.workspaceIds) {
    const w = registry.getWorkspace(id)
    if (w) return w.projectId
  }
  return null
}

/** A working copy of the docs for this conversation's project, when it has docs. */
function stageDocsFor(c: Conversation, only?: string[]): ReturnType<typeof docs.stage> | null {
  const projectId = projectOfConversation(c)
  if (!projectId || !docs.docsOf(projectId)) return null
  try {
    return docs.stage(projectId, c.id, c.title ?? c.prompt.slice(0, 60), memory.homeOf(c), only)
  } catch {
    return null
  }
}

/**
 * A turn the window asks for rather than one the person typed: into the live
 * process when there is one, through a resume when it has been let go.
 */
async function sendOnBehalf(sessionId: string, prompt: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const r = await sendOrResume({ sessionId, prompt })
  if (!r.ok) return r
  pushAgentActivity()
  return { ok: true }
}

/**
 * A turn for a conversation: into its process while that takes turns, else
 * through a resume. A process being let go (an account change, the idle
 * timer) is waited for first, so the turn starts a new one rather than going
 * into the one that was told to finish.
 */
async function sendOrResume(p: {
  sessionId: string
  prompt: string
  attachments?: AttachmentInput[]
  options?: agents.EngineOptions
}): Promise<{ ok: true; queued: boolean } | { ok: false; reason: string }> {
  // Said while it was still connecting, and Stopped meanwhile: Stop drops a
  // running conversation's queue, and this turn was that queue.
  if (await agents.booted(p.sessionId)) return { ok: false, reason: 'It was stopped before it started, so this was not sent.' }
  await agents.settled(p.sessionId)
  if (agents.takesTurns(p.sessionId)) return agents.send(p.sessionId, p.prompt, p.attachments, p.options)
  const r = (await (handlers['agent.resume'] as (q: typeof p) => Promise<unknown>)(p)) as
    | { denied: true; reason: string }
    | { sessionId: string }
  return 'denied' in r ? { ok: false, reason: r.reason } : { ok: true, queued: false }
}

/** The proposals, read off the copy once the turn that drafted them lands. */
function collectWhenSettled(sessionId: string, setId: string): void {
  void agents.whenSettled(sessionId, 20 * 60_000).then(() => {
    try {
      const said = forSession(sessionId, 400)
        .filter((e) => e.type === 'agent.output' && e.level === 'info')
        .at(-1)
      const engine = agents.get(sessionId)?.engine ?? 'claude'
      docs.collect(setId, String((said?.payload as { text?: string } | undefined)?.text ?? ''), {
        kind: 'agent',
        engine,
        sessionId,
      })
    } catch (e) {
      docs.fail(setId, (e as Error).message)
    }
  })
}

/**
 * §6 — a conversation that keeps no memory is given the one it would have
 * started on: its topic's, its group's, or a new one named after it.
 */
async function giveMemory(c: Conversation): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (c.memory !== MEMORY_OFF) return { ok: true }
  const group = c.scope ? scope.groupScopeId(c.scope) : null
  const id = c.topicId ? topicMemoryId(c.topicId) : group ? groupMemoryId(group) : MEMORY_NEW
  const r = await agents.giveMemory(c.id, id)
  if (r.ok) c.memory = id
  return r
}

/**
 * What a conversation opens with besides its memory: the cross-repository
 * map (§7) and, on a topic made from a ticket, the ticket (§5), unless the
 * person left it out of this conversation in the composer (`ticketOff`).
 */
async function opening(topicId: string | null, paths: string[], choice?: LoadoutChoice | null): Promise<string> {
  const ticket = choice?.ticketOff ? '' : await tickets.preambleBlock(topicId)
  return [topics.contextBlock(topicId, paths), ticket].filter(Boolean).join('\n\n')
}

const handlers: Record<string, Handler> = {
  'core.status': () => status(),
  /**
   * Refresh, and a person pressing it means "go and look now" — so this is the
   * one caller that fetches whatever the throttle says. Pressing it and being
   * told nothing changed, because origin had last been asked 90 seconds ago,
   * is the failure this button exists to not have.
   */
  'core.reconcile': async (p: { projectId?: string }) => {
    const changed = await registry.reconcile(p?.projectId, { fetch: 'force' })
    pushAll()
    return { changed }
  },
  /**
   * The last `bytes` of the log, cut at a line start. Read from the end rather
   * than whole: the file is kept up to 5 MB, and the sheet shows a screenful.
   */
  'core.logs': (p: { bytes?: number }) => {
    const want = Math.min(Math.max(p?.bytes ?? 64_000, 1_000), 1_000_000)
    if (!existsSync(LOG_PATH)) return { path: LOG_PATH, text: '', size: 0, missing: true }
    const size = statSync(LOG_PATH).size
    const from = Math.max(0, size - want)
    const buf = Buffer.alloc(size - from)
    const fd = openSync(LOG_PATH, 'r')
    try {
      readSync(fd, buf, 0, buf.length, from)
    } finally {
      closeSync(fd)
    }
    let text = buf.toString('utf8')
    if (from > 0) text = text.slice(text.indexOf('\n') + 1)
    return { path: LOG_PATH, text, size, missing: false }
  },
  'core.shutdown': () => {
    // Through the signal handler, not straight to process.exit: that is where
    // the terminals get closed and `core.stopping` reaches the journal. A
    // permanent service that vanishes without a trace is a debugging problem.
    setTimeout(() => process.kill(process.pid, 'SIGTERM'), 100)
    return { ok: true }
  },

  'move.plan': (p: { projectIds: string[] }) => move.plan(p.projectIds),
  'move.run': (p: { to: { url: string; token: string; name: string }; projectIds: string[] }) => move.start(p.to, p.projectIds, () => pushAll()),
  'move.status': () => move.status(),
  'move.moved': () => move.moved(),
  'move.bringBack': async (p: { root: string }) => {
    const project = move.bringBack(p.root)
    await registry.reconcile(project.id)
    pushAll()
    return registry.allProjects().find((x) => x.id === project.id) ?? project
  },
  'move.receive.begin': (p: { name: string; machine: string; bytes: number }) => move.receiveBegin(p),
  'move.receive.put': (p: { moveId: string; offset: number; data: string }) => move.receivePut(p),
  'move.receive.finish': (p: { moveId: string }) => move.receiveFinish(p, () => pushAll()),
  'move.receive.status': (p: { moveId: string }) => move.receiveStatus(p),
  'project.list': () => registry.allProjects(),
  'project.add': async (p: { root: string }) => {
    const project = registry.addProject(p.root)
    await registry.reconcile(project.id)
    pushAll()
    return registry.allProjects().find((x) => x.id === project.id) ?? project
  },
  'project.forget': (p: { projectId: string }) => {
    registry.forgetProject(p.projectId)
    pushAll()
    return { ok: true }
  },
  'project.rescan': async (p: { projectId: string }) => {
    await registry.reconcile(p.projectId)
    pushAll()
    return registry.allProjects().find((x) => x.id === p.projectId)
  },
  'project.settings': async (p: { projectId: string; patch: Partial<ProjectSettings> }) => {
    // Servers running where they are being switched off stop with it: left up,
    // they would run on with nothing in the window to show or stop them.
    const wasUp = registry.allWorkspaces(p.projectId).filter((w) => w.runtime && w.runtime.status !== 'down' && w.runtime.status !== 'unknown')
    const project = registry.setSettings(p.projectId, p.patch)
    for (const w of wasUp) {
      if (featureOn(project.settings, w.repoName, 'servers')) continue
      await runtime.down(w).catch(() => null)
    }
    // The base a workspace reports is probed, and a new override only reaches
    // it on the next probe — so a base changed here would have been true in the
    // config and stale on every badge until something else moved.
    await registry.reconcile(project.id)
    pushAll()
    return registry.allProjects().find((x) => x.id === project.id) ?? project
  },
  'project.defaultBranches': async (p: { projectId: string }) => {
    const mains = registry.allWorkspaces(p.projectId).filter((w) => w.kind === 'main' && w.repo)
    return Promise.all(
      mains.map(async (w) => ({
        repo: w.repoName,
        branch: registry.baseOverride(w.path) ?? (await defaultBranch(w.path)),
      })),
    )
  },
  'project.rename': async (p: { projectId: string; name: string | null }) => {
    const project = registry.renameProject(p.projectId, p.name)
    await registry.reconcile(project.id)
    pushAll()
    return registry.allProjects().find((x) => x.id === project.id) ?? project
  },
  'project.move': async (p: { projectId: string; root: string; moveFiles: boolean }) => {
    const project = registry.moveProject(p.projectId, p.root, p.moveFiles)
    await registry.reconcile(project.id)
    pushAll()
    return registry.allProjects().find((x) => x.id === project.id) ?? project
  },
  'project.trash': async (p: { projectId: string }) => {
    const trashed = await registry.trashProject(p.projectId)
    pushAll()
    return { ok: true, trashed }
  },
  /** §7 — creates the folder layout first, then registers what it created. */
  'project.create': async (p: scaffold.CreateProjectInput) => {
    const project = await scaffold.createProject(p)
    await registry.reconcile(project.id)
    pushAll()
    return registry.allProjects().find((x) => x.id === project.id) ?? project
  },

  /**
   * §7 — the second repository, and every one after it. The layout is kept
   * true after creation, not only at it.
   */
  'project.addRepo': async (p: scaffold.AddRepoInput) => {
    const added = await scaffold.addRepo(p)
    // A folder untracked earlier, removed, and made again under the same name
    // is a repository someone just asked for.
    const root = registry.getProject(p.projectId)?.root
    if (root) registry.trackRepo(p.projectId, relative(root, added.repoPath).split(sep).join('/'))
    await registry.reconcile(p.projectId)
    pushAll()
    const project = registry.allProjects().find((x) => x.id === p.projectId)
    if (!project) throw new Error('the project went missing while its repository was added')
    return { ...added, project }
  },

  'project.untrackRepo': async (p: { projectId: string; workspaceId: string }) => {
    const project = await registry.untrackRepo(p.projectId, p.workspaceId)
    await registry.reconcile(project.id, { fetch: 'never' })
    pushAll()
    return registry.allProjects().find((x) => x.id === project.id) ?? project
  },
  'project.trackRepo': async (p: { projectId: string; path: string }) => {
    const project = registry.trackRepo(p.projectId, p.path)
    await registry.reconcile(project.id)
    pushAll()
    return registry.allProjects().find((x) => x.id === project.id) ?? project
  },

  // §4 — groups. Folders move, so the reconcile after is what drops the rows
  // at the old paths and finds them at the new; the watcher was watching the
  // old ones.
  'project.group': async (p: { projectId: string; workspaceIds: string[]; group: string | null }) => {
    await groups.place(p.projectId, p.workspaceIds, p.group)
    return afterRegroup(p.projectId)
  },
  'project.renameGroup': async (p: { projectId: string; groupId: string; name: string }) => {
    await groups.rename(p.projectId, p.groupId, p.name)
    return afterRegroup(p.projectId)
  },
  'project.ungroup': async (p: { projectId: string; groupId: string }) => {
    await groups.ungroup(p.projectId, p.groupId)
    return afterRegroup(p.projectId)
  },

  'project.inspect': (p: { path: string }) => scaffold.inspectFolder(p.path),
  'host.browse': (p: { path?: string | null }) => browse(p?.path),

  'config.get': () => configView(),
  'config.set': (p: Partial<CockpitSettings>) => {
    // Checked before anything is written: the config is changed in place.
    const range = p.portRange ? normalizePortRange(p.portRange) : null
    if (p.portRange && !range) throw new Error('a port range is two ports between 1024 and 65535, at least 10 apart')
    const statuses = p.statuses ? normalizeMarkStatuses(p.statuses) : null
    const droppedKinds = statuses
      ? loadConfig().statuses.map((s) => s.id).filter((id) => !statuses.some((s) => s.id === id))
      : []
    updateConfig((c) => {
      if (statuses) c.statuses = statuses
      if ('devRoot' in p) c.devRoot = p.devRoot?.trim() ? absolutePath(p.devRoot, 'the Dev folder') : null
      if (p.ide?.trim()) c.ide = p.ide.trim()
      // Merged over what is stored, then normalized: a patch may carry one rule.
      if (p.commitRules) c.commitRules = normalizeCommitRules({ ...c.commitRules, ...p.commitRules })
      // Read by each launch: a conversation already running keeps its own until it is let go.
      if ('contextLimit' in p) c.contextLimit = normalizeContextLimit(p.contextLimit)
      if ('pauseLimit' in p) c.pauseLimit = normalizePauseLimit(p.pauseLimit)
      // Read by each terminal as it opens; one already open keeps its shell.
      if ('shell' in p) c.shell = p.shell?.trim() || null
      // At least a day: the next prune runs on it, and nothing lives shorter than a day here.
      if (typeof p.journalRetentionDays === 'number' && p.journalRetentionDays >= 1) {
        c.journalRetentionDays = Math.round(p.journalRetentionDays)
      }
      // Ports already handed out keep their number; only new claims read these.
      if (range) c.portRange = range
      if (p.portBlocklist) {
        c.portBlocklist = [...new Set(p.portBlocklist.map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < 65536))].sort((a, b) => a - b)
      }
    })
    if ('contextLimit' in p) agents.applyContextLimit(loadConfig().contextLimit)
    // A status taken out comes off everything that had it, then every list is sent again.
    if (droppedKinds.length) {
      dropKinds(droppedKinds)
      forgetRepoMarks()
      agents.forgetMarkKinds(droppedKinds)
    }
    if (statuses) {
      pushAll()
      pushAgents()
    }
    return configView()
  },

  'workspace.list': (p: { projectId?: string }) => registry.allWorkspaces(p?.projectId),
  'workspace.get': (p: { workspaceId: string }) => registry.getWorkspace(p.workspaceId),
  'workspace.probe': async (p: { workspaceId: string }) => {
    const w = await registry.probeWorkspace(p.workspaceId)
    pushWorkspaces()
    return w
  },
  'workspace.details': (p: { workspaceId: string }) => registry.workspaceDetails(p.workspaceId),
  'workspace.openIn': (p: { workspaceId: string; target: string; path?: string; locate?: boolean }) =>
    openIn(p.workspaceId, p.target, p.path, p.locate),

  'topic.list': (p: { projectId?: string; includeArchived?: boolean }) =>
    registry.allTopics(p?.projectId, p?.includeArchived ?? false),
  'topic.get': (p: { topicId: string }) => registry.getTopic(p.topicId),
  /** §3.7 — one plan across every repository, applied through `git.apply`. */
  'topic.open': (p: Parameters<typeof topics.openPlan>[0]) => topics.openPlan(p),
  'topic.start': async (p: { topicId: string; force?: boolean }) => {
    const res = await topics.start(p.topicId, p.force ?? false)
    pushWorkspaces()
    pushTopics()
    return res
  },
  'topic.setup': async (p: { topicId: string }) => {
    const res = await topics.rerunSetup(p.topicId)
    pushTopics()
    return res
  },
  'topic.stop': async (p: { topicId: string }) => {
    const res = await topics.stop(p.topicId)
    pushWorkspaces()
    pushTopics()
    return res
  },
  'topic.mark': (p: { topicId: string; mark: { kind: ConversationMarkKind | null; note: string } | null }) => {
    const r = topics.setMark(p.topicId, p.mark)
    if (r.ok) pushTopics()
    return r
  },
  'topic.ticket': (p: { topicId: string; ticket: TicketRef | null }) => {
    const r = topics.setTicket(p.topicId, p.ticket)
    if (r.ok) pushTopics()
    return r
  },
  'repo.mark': (p: { workspaceId: string; mark: { kind: ConversationMarkKind | null; note: string } | null }) => {
    const w = registry.getWorkspace(p.workspaceId)
    if (!w) return { ok: false as const, reason: 'That repository is gone.' }
    const r = setRepoMark(w, p.mark)
    if (r.ok) pushWorkspaces()
    return r
  },
  'topic.rename': async (p: { topicId: string; name: string }) => {
    topics.rename(p.topicId, p.name)
    const f = registry.getTopic(p.topicId)
    await registry.reconcile(f?.projectId)
    pushWorkspaces()
    return registry.getTopic(p.topicId)
  },
  /**
   * §4 — an inferred topic given the record it never had. It reconciles
   * itself, so all that is left here is to tell every window: the same row is
   * about to grow every verb it was missing.
   */
  'topic.adopt': async (p: { topicId: string }) => {
    const res = await topics.adopt(p.topicId)
    pushAll()
    return res
  },
  'topic.reopen': async (p: { topicId: string }) => {
    const res = topics.reopen(p.topicId)
    const f = registry.getTopic(p.topicId)
    await registry.reconcile(f?.projectId)
    pushAll()
    return res
  },
  'topic.addable': (p: { topicId: string }) =>
    topics.addableRepos(p.topicId).map((w) => ({ id: w.id, name: w.name })),
  'topic.addRepos': (p: Parameters<typeof topics.addReposPlan>[0]) => topics.addReposPlan(p),
  'topic.removeRepo': (p: Parameters<typeof topics.removeRepoPlan>[0]) => topics.removeRepoPlan(p),
  'topic.delete': async (p: Parameters<typeof topics.deletePlan>[0]) => {
    const res = await topics.deletePlan(p)
    if (!res.plan) pushAll()
    return res
  },
  /**
   * §7 — what `git worktree add` will not carry, shown before it is carried.
   * Cheap enough to call on every keystroke of the topic name: it stats a
   * handful of root-level files and asks git which of them it tracks.
   */
  'worktree.seedPreview': async (p: {
    projectId: string
    repoWorkspaceIds?: string[]
    slug: string
  }) => {
    const only = p.repoWorkspaceIds?.length ? new Set(p.repoWorkspaceIds) : null
    const repos = registry
      .allWorkspaces(p.projectId)
      .filter((w) => w.kind === 'main' && w.repo && (!only || only.has(w.id)))
    return Promise.all(
      repos.map((w) => seed.propose({ projectId: p.projectId, repoPath: w.path, slug: p.slug })),
    )
  },

  /**
   * §10 — "une base par workspace". Read out of each repository's own `.env`,
   * because that is where the connection already is (§3.5).
   */
  'database.preview': async (p: {
    projectId: string
    repoWorkspaceIds?: string[]
    slug: string
  }) => {
    const only = p.repoWorkspaceIds?.length ? new Set(p.repoWorkspaceIds) : null
    const repos = registry
      .allWorkspaces(p.projectId)
      .filter((w) => w.kind === 'main' && w.repo && (!only || only.has(w.id)))
    const out = []
    for (const w of repos) {
      // Not gated on a full connection: a checkout that names a database
      // without declaring an engine still has one, and `preview` reports it as
      // `unknown` rather than saying nothing at all.
      const baseDb = database.connectionOf(w.path)?.database ?? database.namedDatabase(w.path)
      if (!baseDb) continue
      const target = (
        await seed.contextFor({
          projectId: p.projectId,
          repoPath: w.path,
          slug: p.slug,
          tld: 'test',
          baseDb,
        })
      ).db
      const view = await database.preview(w.path, target)
      if (view) out.push(view)
    }
    return out
  },

  /** §4 — the topic is the unit of work, so catching up is one act. */
  'topic.rebase': (p: { topicId: string; base?: string; bases?: Record<string, string> }) =>
    topics.rebasePlan(p.topicId, p.base, p.bases),
  /** §4 — and landing it is the act that makes the work count. */
  'topic.merge': (p: { topicId: string; push?: boolean; base?: string; bases?: Record<string, string> }) =>
    topics.mergePlan(p.topicId, { push: p.push, base: p.base, bases: p.bases }),
  'topic.push': (p: { topicId: string }) => topics.pushPlan(p.topicId),
  'project.push': (p: { workspaceIds: string[] }) => topics.pushPlanForWorkspaces(p.workspaceIds),
  'project.pull': (p: { workspaceIds: string[] }) => topics.pullPlanForWorkspaces(p.workspaceIds),
  'topic.close': async (p: { topicId: string; removeWorktrees: boolean }) => {
    const res = await topics.closePlan(p.topicId, p.removeWorktrees)
    if (!res.plan) {
      const f = registry.getTopic(p.topicId)
      await registry.reconcile(f?.projectId)
      pushWorkspaces()
    }
    return res
  },

  'fs.list': (p: { workspaceId: string; rel: string }) => files.list(p.workspaceId, p.rel),
  'fs.read': (p: { workspaceId: string; rel: string }) => files.read(p.workspaceId, p.rel),
  'fs.readImage': (p: { workspaceId: string; rel: string }) => files.readImage(p.workspaceId, p.rel),
  'fs.write': (p: { workspaceId: string; rel: string; content: string; expectMtimeMs: number | null }) => {
    wallFor(p.workspaceId, p.rel)
    return files.write(p.workspaceId, p.rel, p.content, p.expectMtimeMs)
  },
  'fs.rename': (p: { workspaceId: string; rel: string; name: string }) => {
    wallFor(p.workspaceId, p.rel)
    return files.rename(p.workspaceId, p.rel, p.name)
  },
  'fs.create': (p: { workspaceId: string; dir: string; name: string; kind: 'file' | 'dir' }) => {
    wallFor(p.workspaceId, p.dir ? p.dir + '/' + p.name : p.name)
    return files.create(p.workspaceId, p.dir, p.name, p.kind)
  },
  'fs.trash': (p: { workspaceId: string; rel: string }) => {
    wallFor(p.workspaceId, p.rel)
    return files.trash(p.workspaceId, p.rel)
  },
  'fs.tracked': (p: { workspaceId: string }) => files.tracked(p.workspaceId),

  'search.text': (p: Parameters<typeof search.text>[0]) => search.text(p),

  'diff.files': (p: { workspaceId: string; base?: string }) => diff.files(p.workspaceId, p.base),
  'diff.file': (p: { workspaceId: string; path: string; base?: string }) =>
    diff.file(p.workspaceId, p.path, p.base),

  'git.commitPreview': (p: commit.CommitInput) => commit.preview(p),
  'git.commit': (p: commit.CommitInput) => commit.plan(p),
  /** §16 — the agent's proposal, as the person's plan. See `agentGit.ts`. */
  'agent.gitPlan': (p: { sessionId: string; toolUseId: string }) => {
    const c = agents.get(p.sessionId)
    if (!c) return { ok: false, detail: 'no such conversation', plan: null }
    return agentGit.plan(c, p.toolUseId, agents.transcript(p.sessionId))
  },
  'git.undoCommit': (p: { workspaceId: string; hash: string }) => commit.undoPlan(p),
  'git.lastMessage': (p: { workspaceId: string }) => commit.lastMessage(p.workspaceId),
  /** §16 — a draft for the box, never a commit. See `commit.draftMessage`. */
  'git.draftMessage': (p: commit.DraftInput) => commit.draftMessage(p),
  'git.cancelDraft': (p: { draftId: string }) => commit.cancelDraft(p.draftId),

  'git.stashList': (p: stash.StashScope) => stash.list(p),
  'git.stash': (p: stash.StashInput) => stash.plan(p),

  /**
   * §2 — every branch this checkout could be put on. Probed, never cached
   * (§3.4): a branch created in the terminal tab has to appear in the picker
   * the moment it is asked for.
   */
  'git.branches': async (p: { workspaceId: string }) => {
    const ws = registry.requireWorkspace(p.workspaceId)
    if (!ws.repo) return []
    const { listBranches } = await import('./git.js')
    return listBranches(ws.path)
  },
  'git.plan': (p: { workspaceId: string; operation: plans.Operation; args?: Record<string, string> }) =>
    plans.plan(p.workspaceId, p.operation, p.args ?? {}),
  'git.apply': async (p: { planId: string }) => {
    // Read first: `apply` forgets the plan as it starts.
    const scope = plans.scopeOf(p.planId)
    const res = await plans.apply(p.planId)
    if (scope && COMMITS_ONLY.has(scope.operation)) {
      // No branch, no folder, no topic changed: re-probing the repositories it
      // ran in is the whole of what there is to learn (registry.refreshRepos).
      await registry.refreshRepos(scope.workspaceIds)
    } else {
      // A worktree, a branch, a topic: the structure may have moved, and the
      // full pass is what rebuilds it. Only the plan's own project, though —
      // no plan reaches into another one. And without going to origin: a plan
      // that needed the remote fetched it as one of its own steps, and the
      // window should not wait on the network to hear that it ran. The 60s
      // pass fetches the rest.
      const projectIds = new Set(
        (scope?.workspaceIds ?? [])
          .map((id) => registry.getWorkspace(id)?.projectId)
          .filter((id): id is string => !!id),
      )
      if (projectIds.size) for (const id of projectIds) await registry.reconcile(id, { fetch: 'never' })
      else await registry.reconcile(undefined, { fetch: 'never' })
    }
    pushAll()
    return res
  },
  /** §3.7 — re-probed on every call, so a rebase advanced in the terminal tab
   *  and one advanced by the button are the same thing to the window. */
  'git.state': (p: { workspaceId: string }) => conflict.state(p.workspaceId),
  'git.resolve': async (p: { workspaceId: string; action: conflict.ResolveAction }) => {
    const res = await conflict.resolve(p.workspaceId, p.action)
    await registry.probeWorkspace(p.workspaceId)
    pushWorkspaces()
    return res
  },
  /** §16 — a discard is a stash entry first; see `discard.ts`. */
  'git.discard': async (p: discard.DiscardInput) => {
    const res = await discard.discard(p)
    await registry.probeWorkspace(p.workspaceId)
    pushWorkspaces()
    return res
  },
  'git.discardUndo': async (p: { workspaceId: string; entry: string }) => {
    const res = await discard.undo(p)
    await registry.probeWorkspace(p.workspaceId)
    pushWorkspaces()
    return res
  },
  'git.stage': async (p: { workspaceId: string; paths: string[] }) => {
    const res = await conflict.stage(p.workspaceId, p.paths)
    await registry.probeWorkspace(p.workspaceId)
    pushWorkspaces()
    return res
  },
  'review.status': (p: { workspaceIds: string[]; force?: boolean }) =>
    Promise.all(p.workspaceIds.map((id) => review.status(id, { force: p.force }))),
  'review.open': async (p: { workspaceId: string; title: string; body: string; target: string }) => {
    const res = await review.open(p.workspaceId, p)
    await registry.probeWorkspace(p.workspaceId)
    pushWorkspaces()
    return res
  },
  'review.merge': (p: { workspaceId: string }) => review.merge(p.workspaceId),
  'conflict.file': (p: { workspaceId: string; path: string }) => conflictFile.file(p.workspaceId, p.path),
  'conflict.propose': (p: { workspaceId: string; path: string }) => conflictFile.propose(p.workspaceId, p.path),
  'conflict.restart': async (p: { workspaceId: string; path: string }) => {
    const res = await conflictFile.restart(p.workspaceId, p.path)
    await registry.probeWorkspace(p.workspaceId)
    pushWorkspaces()
    return res
  },
  'conflict.take': async (p: { workspaceId: string; path: string; side: 'ours' | 'theirs' }) => {
    const res = await conflictFile.take(p.workspaceId, p.path, p.side)
    await registry.probeWorkspace(p.workspaceId)
    pushWorkspaces()
    return res
  },
  'conflict.save': async (p: { workspaceId: string; path: string; content: string; expectMtimeMs: number | null }) => {
    const res = await conflictFile.save(p.workspaceId, p.path, p.content, p.expectMtimeMs)
    await registry.probeWorkspace(p.workspaceId)
    pushWorkspaces()
    return res
  },
  'git.undo': async (p: { workspaceId: string }) => {
    const res = await plans.undo(p.workspaceId)
    await registry.probeWorkspace(p.workspaceId)
    pushWorkspaces()
    return res
  },
  'git.log': async (p: { workspaceId: string; limit?: number }) => {
    const ws = registry.requireWorkspace(p.workspaceId)
    if (!ws.repo) return []
    const { log } = await import('./git.js')
    return log(ws.path, p.limit ?? 40)
  },
  /** §2 — the Commits tool. Read-only, and probed on every call (§3.4). */
  'git.graph': (p: { workspaceId: string; scope: 'branch' | 'all'; limit?: number; path?: string | null }) =>
    history.graph(p.workspaceId, p.scope === 'all' ? 'all' : 'branch', p.limit, p.path),
  'git.blame': (p: { workspaceId: string; path: string }) => history.blame(p.workspaceId, p.path),
  'git.show': (p: { workspaceId: string; hash: string }) => history.show(p.workspaceId, p.hash),
  'git.showFile': (p: { workspaceId: string; hash: string; path: string; oldPath?: string | null }) =>
    history.showFile(p.workspaceId, p.hash, p.path, p.oldPath),

  'runtime.up': async (p: { workspaceId: string; names?: string[] }) => {
    const ws = registry.requireWorkspace(p.workspaceId)
    if (ws.remote) throw new Error(ws.name + ' is on another machine: start it from its Terminal')
    const res = await runtime.up(ws, p.names)
    await registry.probeWorkspace(p.workspaceId)
    pushWorkspaces()
    return res
  },
  'runtime.down': async (p: { workspaceId: string; names?: string[] }) => {
    const ws = registry.requireWorkspace(p.workspaceId)
    const res = await runtime.down(ws, p.names)
    await registry.probeWorkspace(p.workspaceId)
    pushWorkspaces()
    return res
  },
  'runtime.servers': (p: { workspaceId: string }) =>
    runtime.servers(registry.requireWorkspace(p.workspaceId)),
  'runtime.health': async (p: { workspaceId: string }) =>
    runtime.health(registry.requireWorkspace(p.workspaceId)),
  'runtime.preview': async (p: { workspaceId: string }) =>
    runtime.preview(registry.requireWorkspace(p.workspaceId)),
  'runtime.logs': (p: { workspaceId: string }) =>
    runtime.logs(registry.requireWorkspace(p.workspaceId)),
  'runtime.clearLogs': (p: { workspaceId: string }) =>
    runtime.clearLogs(registry.requireWorkspace(p.workspaceId)),

  'declare.list': (p: { projectId: string }) => declare.declarationsOf(p.projectId),
  'declare.save': async (p: { projectId: string; declaration: Declaration; previousName?: string }) => {
    const res = declare.saveDeclaration(p.projectId, p.declaration, p.previousName)
    // The manifest is not watched, so the capability set only learns about a
    // new server if something asks. This is that something.
    if (res.ok) {
      await registry.reconcile(p.projectId)
      pushAll()
    }
    return res
  },
  'declare.setStart': async (p: { projectId: string; name: string; inStart: boolean }) => {
    const res = declare.setStart(p.projectId, p.name, p.inStart)
    if (res.ok) {
      await registry.reconcile(p.projectId)
      pushAll()
    }
    return res
  },
  'declare.forgetGuess': async (p: { projectId: string; repo: string }) => {
    // Stopped first: once the guess is gone the checkout has no runtime, and
    // nothing would be left that knows how to stop what it started.
    const at = declare.scopesOf(p.projectId).find((s) => s.repo === p.repo)?.path
    const ws = registry.allWorkspaces(p.projectId).find((w) => w.path === at && w.runtime?.impl !== 'declared')
    if (ws?.runtime && ws.runtime.status !== 'down') await runtime.down(ws).catch(() => null)
    const res = declare.forgetGuess(p.projectId, p.repo)
    if (res.ok) {
      await registry.reconcile(p.projectId)
      pushAll()
    }
    return res
  },
  'declare.remove': async (p: { projectId: string; kind: 'server' | 'command'; name: string }) => {
    const res = declare.removeDeclaration(p.projectId, p.kind, p.name)
    if (res.ok) {
      await registry.reconcile(p.projectId)
      pushAll()
    }
    return res
  },

  'commands.list': (p: { workspaceId: string }) =>
    commands.listCommands(registry.requireWorkspace(p.workspaceId)),
  'commands.run': async (p: { workspaceId: string; name: string; answers?: Record<string, string> }) => {
    const res = await commands.runCommand(p.workspaceId, p.name, p.answers ?? {})
    // Whatever it started has to be re-probed, or the board keeps reporting
    // the state it recorded before the command ran (§8).
    for (const id of res.touched) await registry.probeWorkspace(id).catch(() => null)
    pushWorkspaces()
    return res
  },

  'ports.map': () => portMap(),
  'runtime.board': () => serverBoard(),

  'agent.engines': () => agents.engines(),
  'agent.updateEngine': () => agents.updateEngine(),
  'agent.preview': (p: { scope: AgentScope }) => scope.preview(p.scope),

  'skills.list': (p: { workspaceIds: string[] }) => skills.list(p.workspaceIds ?? []),
  'skills.catalog': (p: { workspaceIds: string[]; fresh?: boolean }) =>
    agents.probeLoadout(
      (p.workspaceIds ?? []).map((id) => registry.getWorkspace(id)?.path).filter((x): x is string => !!x),
      !!p.fresh,
    ),
  'skills.create': (p: { name: string; description: string; body: string; where: SkillWhere }) => {
    const made = skills.create(p)
    append({ type: 'skills.added', actor: { kind: 'human' }, payload: { names: [made.name], path: made.path } })
    return made
  },
  'skills.import': async (p: { from: string; where: SkillWhere }) => {
    const res = await skills.importFrom({ ...p, from: absolutePath(p.from, 'the folder or .zip to import from') })
    if (res.imported.length) append({ type: 'skills.added', actor: { kind: 'human' }, payload: { names: res.imported, from: p.from } })
    return res
  },
  'skills.all': () => skills.everything(),
  'skills.open': async (p: { path: string; target: 'ide' | 'finder' }) => {
    // Only a folder this machine lists as a skill: the window does not get to name a path.
    const skill = skills.known(p.path)
    if (!skill) return { ok: false, detail: 'Not a skill Cockpit knows' }
    const file = p.path + '/SKILL.md'
    if (p.target === 'finder') {
      const r = process.platform === 'darwin' ? await run('open', ['-R', file], { timeoutMs: 10_000 }) : await openWithOs(p.path)
      return { ok: r.ok, detail: 'stderr' in r ? r.stderr : '' }
    }
    const ide = loadConfig().ide
    const r = await run(ide, [p.path, file], { timeoutMs: 10_000 })
    if (r.ok) return { ok: true }
    if (process.platform === 'darwin') {
      const fallback = await run('open', ['-t', file], { timeoutMs: 10_000 })
      return { ok: fallback.ok, detail: fallback.ok ? '' : 'editor "' + ide + '" not found on PATH' }
    }
    return { ok: false, detail: 'editor "' + ide + '" not found on PATH' }
  },
  'skills.remove': (p: { path: string }) => {
    const res = skills.remove(p.path)
    append({ type: 'skills.removed', actor: { kind: 'human' }, payload: { name: res.name, path: p.path, trashedTo: res.trashedTo } })
    return res
  },
  'agent.start': async (p: {
    engine: string
    scope?: AgentScope
    workspaceIds?: string[]
    prompt: string
    topicId?: string
    options?: agents.EngineOptions
    attachments?: AttachmentInput[]
    memory?: string
    alongside?: boolean
    choice?: LoadoutChoice | null
    account?: string | null
  }) => {
    // §7 — the scope says what this is for. A caller that only knows where it
    // is standing may still pass workspaces, and that reads as a workspace
    // scope; more than one of them is a scope nothing can name, so it keeps
    // the first and the rest come along as paths under it.
    const requested: AgentScope =
      p.scope ??
      (p.topicId
        ? { kind: 'topic', topicId: p.topicId }
        : { kind: 'workspace', workspaceId: p.workspaceIds?.[0] ?? '' })
    const r = scope.resolveScope(requested)
    if (!r.paths.length) {
      return { denied: true as const, reason: 'this scope resolves to no path to run in' }
    }
    // §16 — before the restore point: a run that is not going to happen has
    // nothing to anchor.
    const refusal = agentRefusal(r.workspaces, agents.modeOf(p.options))
    if (refusal) return { denied: true as const, reason: refusal }

    // §4 — "un point de restauration est capturé avant toute écriture d'agent",
    // and C0 on the main checkout is where there is most to lose. One anchor
    // per repository in scope: a two-repo run that goes wrong needs two.
    // Side by side, and beside the opening: each is a git or ticket read, and
    // one after another they were the whole wait before the thread appeared.
    const [anchors, preamble] = await Promise.all([
      Promise.all(
        r.workspaces
          .filter((w) => w.repo)
          .map(async (w) => {
            const rp = await restore.capture(w.id, w.path, 'agent:' + requested.kind + ' — ' + r.label)
            return rp ? { workspaceId: w.id, head: rp.head } : null
          }),
      ),
      opening(r.topicId, r.paths, p.choice),
    ])
    const restorePoints = anchors.filter((a): a is { workspaceId: string; head: string } => !!a)

    const res = await agents.startAgent({
      engine: p.engine,
      // A project conversation keeps the set it resolved to, narrowed or not:
      // that is what it holds for as long as it lives.
      scope: requested.kind === 'project' ? { ...requested, only: r.workspaces.map((w) => w.id) } : requested,
      workspaceIds: r.workspaces.map((w) => w.id),
      paths: r.paths,
      prompt: p.prompt,
      topicId: r.topicId,
      // The memory is read by the launch itself (it has to know what it
      // handed over); what is passed here is the cross-repo map beside it.
      preamble,
      // §5 + §16 — the manifest already has a place to widen the allow-list;
      // absent, the built-in one applies.
      allow: allowFor(r.workspaces[0]?.projectId),
      options: p.options,
      attachments: p.attachments,
      // §6 — as chosen in the composer; a topic's own memory, or a new one,
      // when nothing was said.
      memory: p.memory ?? (r.topicId ? topicMemoryId(r.topicId) : scope.groupScopeId(requested) ? groupMemoryId(scope.groupScopeId(requested)!) : MEMORY_NEW),
      alongside: !!p.alongside,
      // §6 — instruction files, skills and docs, as chosen in the composer.
      choice: p.choice ?? null,
      // As picked in the composer, else the topic's, the project's, the default.
      account: accounts.resolve({
        engine: p.engine,
        asked: p.account,
        topicId: r.topicId,
        projectId: r.workspaces[0]?.projectId,
      }).account,
    })
    pushAgentActivity()
    return 'denied' in res ? res : { ...res, restorePoints }
  },
  'agent.resume': async (p: {
    sessionId: string
    prompt: string
    options?: agents.EngineOptions
    attachments?: AttachmentInput[]
    alongside?: boolean
  }) => {
    const prev = agents.get(p.sessionId)
    if (!prev) throw new Error('unknown session: ' + p.sessionId)
    const refusal = agentRefusal(sessionWorkspaces(prev.workspaceIds), agents.modeOf(p.options))
    if (refusal) return { denied: true as const, reason: refusal }
    const res = await agents.resumeAgent(
      p.sessionId,
      p.prompt,
      // The memory has moved on since; the conversation has not. Re-reading it
      // is what keeps a resumed session from acting on a stale understanding.
      await opening(prev.topicId, prev.paths, prev.choice),
      allowFor(registry.getWorkspace(prev.workspaceIds[0] ?? '')?.projectId),
      p.options,
      p.attachments,
      !!p.alongside,
    )
    pushAgentActivity()
    return 'denied' in res ? res : { ...res, restorePoints: [] }
  },
  'agent.attachment': (p: { path: string }) => attachments.readAttachment(p.path),
  'agent.list': () => agents.list(),
  'agent.summary': (p: { sessionId: string }) => summary.summarize(p.sessionId),
  'agent.handoff': async (p: { sessionId: string }) => {
    const c = agents.get(p.sessionId)
    if (!c) throw new Error('unknown session: ' + p.sessionId)
    // Only an engine holding the memory tools can do it, and a conversation
    // that has said nothing — or whose last turn already was this — has
    // nothing to hand over.
    const last = agents.turnsOf(p.sessionId).at(-1)
    if (c.engine !== 'claude' || !last || isHandoff(last.prompt)) {
      return { ok: true as const, skipped: true }
    }
    // One started with no memory gets the scope's own now: handing off is
    // asking for one, and the next conversation starts on it.
    const given = await giveMemory(c)
    if (!given.ok) return given
    // §9 — with pages that may be out of date, the same turn drafts them: one
    // turn, not two, on the one moment the whole conversation is still in
    // front of it. Only those pages — what this agent changed under a page's
    // `covers`, what it flagged, what its memory settled — and no docs step
    // at all when there are none.
    const touched = touchedBy(c.id).map((t) => docsSignals.projectPath(t.workspaceId, t.path))
    const offer = docsSignals.forHandoff(c, touched)
    // Just memorized and no pages to check: the turn would read the whole
    // conversation again to say what the memory already says.
    if (!offer && isMemorize(last.prompt)) return { ok: true as const, skipped: true }
    const info = offer ? docs.docsOf(offer.projectId) : null
    const set = offer && info ? stageDocsFor(c, docsSignals.pagesToCopy(offer)) : null
    const sent = await sendOnBehalf(
      p.sessionId,
      handoffPrompt(set ? docs.copyDir(set.id) : null, {
        memoryCopy: set?.memory ? docs.memoryCopy(set.id) : null,
        contract: info ? contractText(info.contract) : null,
        scope: offer && info ? docsSignals.scopeOf(offer, info.path) : null,
      }),
    )
    if (!sent.ok) {
      if (set) docs.fail(set.id, sent.reason)
      return sent
    }
    if (set && offer) {
      docsSignals.drafting(offer, set.id)
      collectWhenSettled(p.sessionId, set.id)
    }
    // §6 — the handoff brought the memory up to date with this conversation;
    // the tidy then reads it whole, every conversation's notes, not only these.
    void agents.whenSettled(p.sessionId).then(() => memoryTidy.soon(memory.homeOf(c), 'handoff', p.sessionId))
    return { ok: true as const, skipped: false, docsSetId: set?.id ?? null }
  },
  /**
   * `/memorize` — the handoff's turn without what follows it: the memory is
   * brought up to date and the conversation stays. Never the docs; those are
   * the Document step's, and a person's to accept.
   */
  'agent.memorize': async (p: { sessionId: string }) => {
    const c = agents.get(p.sessionId)
    if (!c) throw new Error('unknown session: ' + p.sessionId)
    // Said rather than skipped: unlike `/next`, nothing else happens here, so
    // a silent no-op would read as a command that did not take.
    if (c.engine !== 'claude') return { ok: false as const, reason: '/memorize needs a Claude conversation' }
    const last = agents.turnsOf(p.sessionId).at(-1)
    if (!last) return { ok: false as const, reason: 'there is nothing to memorize yet' }
    if (isMemorize(last.prompt)) return { ok: false as const, reason: 'the memory is already up to date' }
    // Asked of one started with no memory, it is given one first.
    const given = await giveMemory(c)
    if (!given.ok) return given
    return sendOnBehalf(p.sessionId, MEMORIZE_PROMPT)
  },
  /**
   * §9 — the Document step, on its own: this conversation drafts proposals to
   * the docs into a working copy, and they wait for a person in the Docs tool.
   * Answers once the turn is sent; the set fills in when it lands.
   */
  'docs.document': async (p: { sessionId: string }) => {
    const c = agents.get(p.sessionId)
    if (!c) throw new Error('unknown session: ' + p.sessionId)
    if (c.engine !== 'claude') return { ok: false as const, reason: 'the Document step needs a Claude conversation' }
    const projectId = projectOfConversation(c)
    if (!projectId || !docs.docsOf(projectId)) {
      return { ok: false as const, reason: 'this project has no documentation linked — set it in the project settings' }
    }
    const set = docs.stage(projectId, c.id, c.title ?? c.prompt.slice(0, 60), memory.homeOf(c))
    const sent = await sendOnBehalf(
      p.sessionId,
      documentPrompt(docs.copyDir(set.id), {
        memoryCopy: set.memory ? docs.memoryCopy(set.id) : null,
        contract: contractText(docs.docsOf(projectId)!.contract),
      }),
    )
    if (!sent.ok) {
      docs.fail(set.id, sent.reason)
      return sent
    }
    collectWhenSettled(p.sessionId, set.id)
    return { ok: true as const, setId: set.id }
  },
  'docs.signals': (p: { projectId: string }) => docsSignals.signals(p.projectId),
  /**
   * §9 — the one click on an offer: its pages drafted in the conversation that
   * did the work, from a copy of only those pages.
   */
  'docs.draft': async (p: { offerId: string }) => {
    const offer = docsSignals.getOffer(p.offerId)
    if (!offer || offer.state !== 'open') return { ok: false as const, reason: 'this offer was already drafted or let go' }
    const c = offer.sessionId ? agents.get(offer.sessionId) : null
    if (!c) return { ok: false as const, reason: 'the conversation that did this work is gone — use /document in another' }
    if (c.engine !== 'claude') return { ok: false as const, reason: 'drafting needs a Claude conversation' }
    if (agents.isBusy(c.id)) return { ok: false as const, reason: 'that conversation is busy — draft once its turn ends' }
    const info = docs.docsOf(offer.projectId)
    if (!info) return { ok: false as const, reason: 'this project has no documentation linked' }
    const set = docs.stage(offer.projectId, c.id, offer.label + ' — ' + (c.title ?? c.prompt.slice(0, 60)), memory.homeOf(c), docsSignals.pagesToCopy(offer))
    const sent = await sendOnBehalf(
      c.id,
      documentPrompt(docs.copyDir(set.id), {
        memoryCopy: set.memory ? docs.memoryCopy(set.id) : null,
        contract: contractText(info.contract),
        scope: docsSignals.scopeOf(offer, info.path),
      }),
    )
    if (!sent.ok) {
      docs.fail(set.id, sent.reason)
      return sent
    }
    docsSignals.drafting(offer, set.id)
    collectWhenSettled(c.id, set.id)
    append({ type: 'docs.offered', projectId: offer.projectId, payload: { offerId: offer.id, state: 'drafting', setId: set.id } })
    return { ok: true as const, setId: set.id }
  },
  'docs.dismissOffer': (p: { offerId: string }) => {
    const o = docsSignals.getOffer(p.offerId)
    docsSignals.dismiss(p.offerId)
    if (o) append({ type: 'docs.offered', projectId: o.projectId, payload: { offerId: o.id, state: 'dismissed' } })
    return { ok: true as const }
  },
  'docs.dropFlag': (p: { projectId: string; flagId: string }) => {
    docsSignals.dropFlag(p.projectId, p.flagId)
    append({ type: 'docs.flagged', projectId: p.projectId, payload: { flagId: p.flagId, dropped: true } })
    return { ok: true as const }
  },
  'accounts.list': (p: { refresh?: boolean } | undefined) => accounts.state(!!p?.refresh),
  'accounts.repos': (p: { refresh?: boolean } | undefined) => accounts.repos(!!p?.refresh),
  'accounts.limits': (p: { refresh?: boolean } | undefined) => planLimits.limits(!!p?.refresh),

  // Repositories on other machines (remote.ts). A pasted key is saved once,
  // as a file only ssh reads, and never sent back.
  'remote.publicKey': async () => ({ key: await sshKeys.cockpitPublicKey() }),
  'remote.test': async (p: RemoteConn) => {
    const h = remoteHost(p)
    try {
      const r = await remote.inspect(h.host, p.path)
      if (!r.ok) return r
      return { ok: true as const, repo: r.repo, branch: r.branch, home: r.home }
    } finally {
      h.drop()
    }
  },
  'remote.browse': async (p: RemoteConn) => {
    const h = remoteHost(p)
    try {
      const r = await remote.inspect(h.host, p.path)
      if (!r.ok) return r
      return { ok: true as const, path: r.path, parent: r.parent, dirs: r.dirs, repo: r.repo, home: r.home }
    } finally {
      h.drop()
    }
  },
  'remote.add': async (p: RemoteConn & { projectId: string; name: string }) => {
    const keyId = p.key ? sshKeys.saveKey(p.key) : (p.keyId ?? null)
    const host = { target: p.target.trim(), port: p.port ?? null, keyId }
    // Checked before it is listed: a repository that cannot be reached would
    // only be a row saying so.
    const r = await remote.inspect(host, p.path)
    if (!r.ok || !r.repo) {
      if (p.key) sshKeys.removeKey(keyId)
      throw new Error(!r.ok ? r.reason : 'There is no git repository at ' + r.path + '.')
    }
    const project = registry.addRemote(p.projectId, { name: p.name, target: host.target, port: host.port, path: r.path, keyId })
    await registry.reconcile(project.id, { fetch: 'never' })
    watcher.start(() => pushWorkspaces())
    pushAll()
    return registry.allProjects().find((x) => x.id === project.id) ?? project
  },
  'remote.update': async (p: { projectId: string; id: string; name?: string; target?: string; port?: number | null; path?: string }) => {
    const patch: Partial<RemoteRepo> = {}
    if (p.name !== undefined) patch.name = p.name
    if (p.target !== undefined) patch.target = p.target.trim()
    if (p.port !== undefined) patch.port = p.port
    if (p.path !== undefined) patch.path = p.path.trim()
    const project = registry.updateRemote(p.projectId, p.id, patch)
    await registry.reconcile(project.id, { fetch: 'never' })
    pushAll()
    return registry.allProjects().find((x) => x.id === project.id) ?? project
  },
  'remote.remove': async (p: { projectId: string; id: string }) => {
    const before = registry.getProject(p.projectId)?.settings.remoteRepos.find((x) => x.id === p.id)
    const wsId = registry.allWorkspaces().find((w) => w.remote?.id === p.id)?.id
    const project = registry.removeRemote(p.projectId, p.id)
    // Its Undo snapshots on that machine go with it (a copy of the whole
    // tree), before the key that reaches them does. Unreachable: left there.
    if (before && wsId) await remote.forgetStore(before, wsId)
    // A key saved for it alone goes with it.
    const stillUsed = registry.allProjects().some((x) => x.settings.remoteRepos.some((r) => r.keyId && r.keyId === before?.keyId))
    if (before?.keyId && !stillUsed) sshKeys.removeKey(before.keyId)
    await registry.reconcile(project.id, { fetch: 'never' })
    pushAll()
    return registry.allProjects().find((x) => x.id === project.id) ?? project
  },
  'accounts.signIn': (p: { kind: 'claude' | 'codex'; name?: string; accountId?: string; openHere?: boolean }) => accounts.signIn(p),
  'accounts.signInState': (p: { id: string }) => accounts.signInState(p.id),
  'accounts.signInCode': (p: { id: string; code: string }) => accounts.signInCode(p.id, p.code),
  'accounts.signInCancel': (p: { id: string }) => {
    accounts.cancel(p.id)
    return { ok: true as const }
  },
  'accounts.saveToken': async (p: Parameters<typeof accounts.saveToken>[0]) => {
    const r = await accounts.saveToken(p)
    return r.ok ? { ok: true as const, state: await accounts.state() } : r
  },
  'accounts.rename': async (p: { accountId: string; name: string }) => {
    accounts.rename(p.accountId, p.name)
    return accounts.state()
  },
  'accounts.remove': async (p: { accountId: string }) => {
    const r = await accounts.remove(p.accountId)
    return r.ok ? { ok: true as const, state: await accounts.state() } : r
  },
  'accounts.use': async (p: { scope: 'default' | 'project' | 'topic'; id?: string; accountId: string | null }) => {
    accounts.use(p.scope, p.id, p.accountId)
    return accounts.state()
  },
  'agent.setAccount': (p: { sessionId: string; accountId: string | null }) => agents.setAccount(p.sessionId, p.accountId),
  'tickets.status': (p: { projectId: string }) => tickets.status(p.projectId),
  'tickets.connect': (p: { projectId: string; email?: string; key?: string; token: string }) => tickets.connect(p.projectId, p),
  'tickets.disconnect': (p: { projectId: string }) => tickets.disconnect(p.projectId),
  'tickets.places': () => tickets.places(),
  'tickets.setTracker': async (p: { projectId: string; tracker: TrackerChoice | null }) => {
    tickets.setTracker(p.projectId, p.tracker)
    await registry.reconcile(p.projectId)
    pushAll()
    return registry.getProject(p.projectId)!
  },
  'tickets.search': (p: { projectId: string; q?: string }) => tickets.search(p.projectId, p.q ?? ''),
  'tickets.plan': (p: { projectId: string; key: string; event: TicketEvent }) => tickets.plan(p.projectId, p.key, p.event),
  'tickets.move': async (p: { projectId: string; move: TicketMove; topicId?: string }) => {
    const r = await tickets.move(p.projectId, p.move, p.topicId)
    if (r.ok && p.topicId) pushTopics()
    return r
  },
  'tickets.get': async (p: { projectId: string; key: string; topicId?: string }) => {
    const r = await tickets.get(p.projectId, p.key, p.topicId)
    if (r.changed) pushTopics()
    return { ticket: r.ticket, error: r.error, ...(r.ticket ? { text: tickets.full(r.ticket) } : {}), ...(r.problem ? { problem: r.problem } : {}) }
  },
  'docs.info': (p: { projectId: string }) => docs.docsOf(p.projectId),
  'docs.index': (p: { projectId: string }) => docs.indexOf(p.projectId),
  'docs.page': (p: { projectId: string; path: string }) => docs.pageText(p.projectId, p.path),
  'docs.setHome': async (p: { projectId: string; path: string | null }) => {
    const info = docs.setHome(p.projectId, p.path)
    await registry.reconcile(p.projectId)
    pushAll()
    return info
  },
  'docs.pending': (p: { projectId: string }) => docs.pending(p.projectId),
  'docs.resolve': (p: { setId: string; path: string; accept: boolean; content?: string }) =>
    docs.resolvePage(p.setId, p.path, p.accept, p.content),
  'docs.forget': (p: { setId: string; accept: boolean; keep?: string[] }) =>
    docs.resolveForget(p.setId, p.accept, p.keep),
  'docs.dismiss': (p: { setId: string }) => {
    docs.dismiss(p.setId)
    return { ok: true }
  },
  /**
   * Waits — up to a slice shorter than any request's timeout — for a turn sent
   * on the person's behalf to land. The window's own copy of "busy" arrives by
   * push and can lag the send it follows, so it is asked here, where it is known.
   */
  'agent.settled': async (p: { sessionId: string }) => {
    await agents.whenSettled(p.sessionId, 90_000)
    return { settled: !agents.isBusy(p.sessionId) }
  },
  'agent.stop': (p: { sessionId: string }) => {
    agents.stop(p.sessionId)
    pushAgentActivity()
    return { ok: true }
  },
  'agent.delete': async (p: { sessionId: string; letGo?: boolean; hide?: boolean }) => {
    const r = await agents.remove(p.sessionId, { letGo: p.letGo, hide: p.hide })
    if (r.ok) pushAgentActivity()
    return r
  },
  'agent.rename': (p: { sessionId: string; title: string }) => {
    const r = agents.rename(p.sessionId, p.title)
    if (r.ok) pushAgentActivity()
    return r
  },
  'agent.mark': (p: { sessionId: string; mark: { kind: ConversationMarkKind | null; note: string } | null }) => {
    const r = agents.setMark(p.sessionId, p.mark)
    if (r.ok) pushAgentActivity()
    return r
  },
  'agent.find': (p: { projectId: string; ref: string }) => agents.findByRef(p.projectId, p.ref),
  'agent.removed': () => agents.listHidden(),
  'agent.restore': (p: { sessionId: string }) => {
    agents.restore(p.sessionId)
    pushAgentActivity()
    return { ok: true as const }
  },
  'agent.send': async (p: {
    sessionId: string
    prompt: string
    attachments?: AttachmentInput[]
    options?: agents.EngineOptions
  }) => {
    const c = agents.get(p.sessionId)
    const refusal = c && agentRefusal(sessionWorkspaces(c.workspaceIds), agents.turnMode(p.sessionId, p.options))
    if (refusal) return { ok: false as const, reason: refusal }
    // The window says "send" when it last saw the process, which may be on its
    // way out (an account just picked) or gone (let go while idle).
    const r = await sendOrResume(p)
    if (r.ok) pushAgentActivity()
    return r
  },
  'agent.mode': (p: { sessionId: string; mode: PermissionMode }) => {
    const c = agents.get(p.sessionId)
    const refusal = c && agentRefusal(sessionWorkspaces(c.workspaceIds), p.mode)
    if (refusal) return { ok: false as const, reason: refusal }
    return agents.setMode(p.sessionId, p.mode)
  },
  'agent.permission': (p: { sessionId: string; requestId: string; allow: boolean; answers?: AgentAnswers }) => {
    const r = agents.answerPermission(p.sessionId, p.requestId, p.allow, p.answers)
    if (r.ok) pushAgentActivity()
    return r
  },
  'agent.taskLog': (p: { sessionId: string; taskId: string }) => agents.taskLog(p.sessionId, p.taskId),
  'agent.unqueue': (p: { sessionId: string; prompt: string }) => {
    const r = agents.unqueue(p.sessionId, p.prompt)
    if (r.ok) pushAgentActivity()
    return r
  },
  /**
   * §3.3 — the transcript, which is the journal filtered by conversation.
   *
   * A whole thread in one call rather than a page at a time: a conversation is
   * read from the top, and paging one would mean deciding what "the top" is
   * before the person has scrolled.
   */
  'agent.transcript': (p: { sessionId: string }) => agents.transcript(p.sessionId),
  'agent.context': (p: { sessionId: string }) => agents.contextBreakdown(p.sessionId),
  'agent.compactions': (p: { sessionId: string }) => agents.compactions(p.sessionId),
  /**
   * §3.7 — what reverting to a turn would throw away, before it is thrown.
   */
  'agent.revertPreview': async (p: { sessionId: string; turnId: string }) => {
    // A turn copied in by a Fork puts back only what the fork itself changed
    // since (`agents.filesTurn`), which may be nothing at all.
    const redo = p.turnId.startsWith('redo_')
    const own = agents.filesTurn(p.sessionId, redo ? p.turnId.slice(5) : p.turnId, redo)
    if (!own) return []
    return checkpoints.preview(
      p.sessionId,
      redo ? 'redo_' + own : own,
      (id) => registry.getWorkspace(id)?.name ?? id,
      agents.undoLimit(p.sessionId, own, false),
    )
  },
  /**
   * §16 — a turn undone, files and conversation, or brought back.
   *
   * Pushes both the workspaces and the conversation afterwards: the git counts
   * in the list are now wrong by exactly the size of what was undone, and the
   * thread has lost (or regained) the turns it took.
   */
  /** §16 — a new conversation, this one up to and including a turn. */
  'agent.fork': async (p: { sessionId: string; turnId: string }) => {
    const r = await agents.fork(p.sessionId, p.turnId)
    if (r.ok) pushAgentActivity()
    return r
  },
  'agent.undo': async (p: { sessionId: string; turnId: string; redo: boolean }) => {
    const r = await agents.undo(p.sessionId, p.turnId, !!p.redo)
    if (r.ok) {
      pushWorkspaces()
      pushAgentActivity()
    }
    return r
  },

  'memory.list': (p: { projectId: string }) => memory.list(p.projectId),
  'memory.read': (p: { workspaceId: string; memoryId?: string }) => {
    const doc = memory.read(p.workspaceId, p.memoryId)
    return { ...doc, sources: agents.sourcesFor(registry.requireWorkspace(p.workspaceId).projectId, doc.content) }
  },
  'memory.erase': async (p: { workspaceId: string; memoryId?: string }) => {
    // The conversations it was keeping out of sight stay in the removed list,
    // and stay there when it goes for good: only a person deletes those.
    return memory.erase(p.workspaceId, p.memoryId)
  },
  'memory.erased': async (p: { projectId: string }) => {
    await memory.expire(p.projectId)
    return memory.erased(p.projectId)
  },
  'memory.readErased': (p: { projectId: string; key: string }) => {
    const doc = memory.readErased(p.projectId, p.key)
    return doc && { ...doc, sources: agents.sourcesFor(p.projectId, doc.content) }
  },
  'memory.restore': async (p: { projectId: string; key: string }) => {
    const r = memory.restore(p.projectId, p.key)
    // A topic's checkouts say whether their memory has anything in it.
    await Promise.all(registry.allWorkspaces(p.projectId).map((w) => registry.probeWorkspace(w.id)))
    pushWorkspaces()
    return r
  },
  'memory.purge': async (p: { projectId: string; key: string }) => {
    await memory.purge(p.projectId, p.key)
    return { ok: true as const }
  },
  'memory.write': (p: { workspaceId: string; content: string; memoryId?: string }) => {
    memory.write(p.workspaceId, p.content, p.memoryId)
    pushWorkspaces()
    return { ok: true }
  },
  'memory.promote': (p: { workspaceId: string; section: string; text: string; memoryId?: string }) => {
    memory.promote(p.workspaceId, p.section, p.text, p.memoryId)
    pushWorkspaces()
    return { ok: true }
  },
  'memory.tidy': (p: { workspaceId: string; memoryId?: string; sessionId?: string }) => {
    const home = memory.homeAt(p.workspaceId, p.memoryId)
    void memoryTidy.tidy(home, 'asked', p.sessionId ?? null)
    return { ok: true as const, started: true }
  },
  'memory.untidy': (p: { tidyId: string }) => {
    const r = memoryTidy.undo(p.tidyId)
    if (r.ok) pushWorkspaces()
    return r
  },

  'usage.stats': (p: import('@cockpit/shared').UsageQuery) => usage.stats(p ?? {}),

  'journal.tail': (p: { workspaceId?: string; projectId?: string; limit?: number; types?: string[] }) =>
    tail(p ?? {}),

  'lease.list': () => leases.list(),
  'lease.release': (p: { leaseId: string }) => {
    leases.release(p.leaseId)
    pushWorkspaces()
    return { ok: true }
  },

  'terminal.open': (p: { workspaceId?: string; projectId?: string; cols: number; rows: number; shell?: string }) =>
    terminals.open({ workspaceId: p.workspaceId, projectId: p.projectId }, p.cols, p.rows, p.shell),
  'terminal.attach': (p: { termId: string; cols: number; rows: number }) => terminals.attach(p.termId, p.cols, p.rows),

  // The agent's browser (browser.ts). A window watches one tab at a time per
  // Browser tool; frames and state come to that socket only.
  'browser.info': (): BrowserInfo => ({ ...browser.info(), host: hostname() }),
  'browser.watch': (p: { key: string; lossless?: boolean; remote?: boolean }, ws: WebSocket) => {
    const key = browserKey(p)
    const mine = watchesOf(ws)
    if (mine.has(key)) return { ok: true }
    const watcher: browser.Watcher = {
      send: (msg) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
      },
      backlog: () => ws.bufferedAmount,
      lossless: p.lossless === true,
      ...(p.remote === true ? { link: browser.linkOf((head, image) => sendFrame(ws, head, image)) } : {}),
    }
    mine.set(key, { watcher, stop: browser.watch(key, watcher) })
    return { ok: true }
  },
  'browser.seen': (p: { key: string; n: number }, ws: WebSocket) => {
    const key = browserKey(p)
    const w = watchesOf(ws).get(key)
    if (w) browser.seen(key, w.watcher, Number(p.n))
  },
  'browser.unwatch': (p: { key: string }, ws: WebSocket) => {
    const key = browserKey(p)
    const mine = watchesOf(ws)
    mine.get(key)?.stop()
    mine.delete(key)
    return { ok: true }
  },
  'browser.navigate': (p: { key: string; url: string }) => browser.navigate(browserKey(p), String(p.url ?? '')),
  'browser.input': async (p: { key: string; input: browser.BrowserInput }) => {
    const key = browserKey(p)
    await browser.input(key, p.input)
    // A move answers with the cursor there, so a link shows its hand.
    if (p.input?.kind === 'move') {
      const cursor = await browser.cursorAt(key, Number(p.input.x) || 0, Number(p.input.y) || 0)
      if (cursor) return { cursor }
    }
  },
  'browser.copy': (p: { key: string; cut?: boolean }) => browser.copy(browserKey(p), p.cut === true),
  'browser.adopt': (p: { from: string; to: string }) => browser.adopt(browserKey({ key: p.from }), browserKey({ key: p.to })),
  'browser.resize': async (p: { key: string; width: number; height: number; fit?: boolean }) => {
    const t = browser.existing(browserKey(p))
    const w = Math.round(Number(p.width))
    const h = Math.round(Number(p.height))
    if (t && w >= 200 && h >= 200 && w <= 3840 && h <= 2400) await browser.resize(t, w, h, p.fit === true)
    return { ok: true }
  },
  'browser.close': (p: { key: string }) => browser.closeTab(browserKey(p)),
  'browser.shot': (p: { sessionId: string; id: string }) => browser.readShot(String(p.sessionId ?? ''), String(p.id ?? '')),
  // The Browser tool's devtools and pick: the person's, on the same page.
  'browser.devtools': (p: { key: string }) => browser.devtools(browserKey(p)),
  'browser.clearLog': (p: { key: string; what: string }) => {
    browser.clearLog(browserKey(p), p.what === 'network' ? 'network' : 'console')
    return { ok: true }
  },
  'browser.request': (p: { key: string; id: string }) => browser.requestDetail(browserKey(p), String(p.id ?? '')),
  'browser.storage': (p: { key: string }) => browser.storage(browserKey(p)),
  'browser.storageEdit': (p: { key: string; area: string; op: string; name?: string; value?: string }) => {
    const area = p.area === 'cookies' || p.area === 'session' ? p.area : 'local'
    const op = p.op === 'set' || p.op === 'clear' ? p.op : 'delete'
    return browser.storageEdit(browserKey(p), area, op, String(p.name ?? ''), String(p.value ?? ''))
  },
  'browser.evaluate': (p: { key: string; expression: string }) => browser.evaluate(browserKey(p), String(p.expression ?? '').slice(0, 20_000)),
  'browser.inspect': (p: { key: string; x: number; y: number }) => browser.inspect(browserKey(p), Number(p.x) || 0, Number(p.y) || 0),
  'browser.pick': (p: { key: string; x: number; y: number }) => browser.pick(browserKey(p), Number(p.x) || 0, Number(p.y) || 0),
  'terminal.write': (p: { termId: string; data: string }) => {
    terminals.write(p.termId, p.data)
    return { ok: true }
  },
  'terminal.resize': (p: { termId: string; cols: number; rows: number }) => {
    terminals.resize(p.termId, p.cols, p.rows)
    return { ok: true }
  },
  'terminal.close': (p: { termId: string }) => {
    terminals.close(p.termId)
    return { ok: true }
  },
  'terminal.history': (p: { projectId: string; q?: string; limit?: number }) =>
    terminalHistory.list(p.projectId, p.q, p.limit),
  'terminal.forget': (p: { projectId: string; command?: string }) => ({
    removed: terminalHistory.forget(p.projectId, p.command),
  }),
}

export function startServer(port = DEFAULT_PORT): WebSocketServer {
  listeningOn = port
  // Read before the socket opens: a token that cannot be read or made is a
  // core that should not start, not one that refuses every window.
  auth.coreToken()
  /** The windows let in only to be told no; see `auth.Verdict`. */
  const toRefuse = new WeakMap<object, string>()
  const wss = new WebSocketServer({
    host: BIND_ADDRESS,
    port,
    handleProtocols: auth.chooseProtocol,
    verifyClient: ({ req }, done) => {
      const v = auth.verify(req)
      if (v.kind === 'refuse') {
        process.stdout.write('[cockpit-core] refused a connection: ' + v.why + '\n')
        done(false, v.status)
        return
      }
      if (v.kind === 'close') toRefuse.set(req, v.why)
      done(true)
    },
  })

  wss.on('connection', (ws, req) => {
    const refused = toRefuse.get(req)
    if (refused) {
      process.stdout.write('[cockpit-core] refused a window: ' + refused + '\n')
      ws.close(CLOSE_TOKEN_REFUSED, refused)
      return
    }
    clients.add(ws)
    lastSnapshot.clear()
    // §13 — version handshake, first message, before anything else.
    const hello: ServerPush = { t: 'hello', protocol: PROTOCOL_VERSION, core: status() }
    ws.send(JSON.stringify(hello))
    ws.send(JSON.stringify({ t: 'projects', projects: registry.allProjects() } satisfies ServerPush))
    ws.send(JSON.stringify({ t: 'workspaces', workspaces: registry.allWorkspaces() } satisfies ServerPush))
    ws.send(JSON.stringify({ t: 'topics', topics: registry.allTopics() } satisfies ServerPush))

    ws.on('message', async (raw) => {
      let req: RpcRequest
      try {
        req = JSON.parse(String(raw)) as RpcRequest
      } catch {
        return
      }
      if (req.t !== 'req') return

      const handler = handlers[req.method]
      const respond = (res: RpcResponse) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(res))
      }

      if (!handler) {
        // The bare method name here read as a mystery error in the UI. It has
        // exactly one cause worth naming: a core older than the window.
        respond({
          t: 'res',
          id: req.id,
          ok: false,
          error: {
            code: 'unknown_method',
            message:
              'this core does not implement "' +
              req.method +
              '" — it is an older build than this window. Restart the core (pnpm daemon).',
          },
        })
        return
      }
      try {
        const result = await (handler as (p: unknown, ws: WebSocket) => unknown)(req.params, ws)
        respond({ t: 'res', id: req.id, ok: true, result })
      } catch (e) {
        respond({
          t: 'res',
          id: req.id,
          ok: false,
          error: { code: 'handler_error', message: e instanceof Error ? e.message : String(e) },
        })
      }
    })

    const unwatchAll = () => {
      for (const w of browserWatches.get(ws)?.values() ?? []) w.stop()
      browserWatches.delete(ws)
    }
    ws.on('close', () => {
      clients.delete(ws)
      unwatchAll()
    })
    ws.on('error', () => {
      clients.delete(ws)
      unwatchAll()
    })
  })

  // Every journal entry reaches every connected client. The UI is a view over
  // the log, never a separate source of truth (§3.3).
  bus.on('event', (event: CockpitEvent) => broadcast({ t: 'event', event }))
  // §3.3 — a session that ends on its own has to reach the window; nothing
  // else was going to call this until the user happened to click something.
  agents.agentBus.on('changed', () => pushAgentActivitySoon())
  /**
   * §3.3 — deltas are pushed, not journalled, and they are pushed *raw*: a
   * refresh of the whole session list per token would cost more than the text
   * it carries, and would still arrive after it.
   */
  agents.agentBus.on('delta', (sessionId, messageId, text) => {
    broadcast({ t: 'agent-delta', sessionId, messageId, text })
  })
  agents.agentBus.on('progress', (sessionId, outputTokens) => {
    broadcast({ t: 'agent-progress', sessionId, outputTokens })
  })
  /**
   * §8 — a dev server's output reaches the window as it is written, beside the
   * journal rather than through it. Without this the supervisor's ring buffer
   * was write-only and a server that failed to boot said nothing at all.
   */
  // §7 — a topic's setup starting, moving to its next line, failing or done.
  preparing.onChange(() => pushTopics())
  supervisor.onOutput(({ procId, workspaceId, label, chunk }) => {
    broadcast({ t: 'runtime-log', workspaceId, procId, label, chunk })
  })
  termBus.on('data', ({ termId, data }) => broadcast({ t: 'term', termId, data }))
  termBus.on('exit', ({ termId, code }) => broadcast({ t: 'term-exit', termId, code }))

  return wss
}

export function connectedClients(): number {
  return clients.size
}

export { supervisor }
