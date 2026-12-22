import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { COMMIT_RULES_DEFAULTS, CONTEXT_LIMIT_DEFAULT, normalizeCommitRules, normalizeContextLimit, normalizeMarkStatuses, normalizePauseLimit, PAUSE_LIMIT_DEFAULT, REPO_FEATURES } from '@cockpit/shared'
import type { CommitRules, FeatureSwitches, MarkStatus, ProjectSettings, RemoteRepo, TrackerChoice } from '@cockpit/shared'

/**
 * §15 — what lives on the machine, as opposed to in the repo: which workspaces
 * exist, allocated ports, tokens, UI state, the local journal.
 */
export const COCKPIT_HOME = process.env.COCKPIT_HOME ?? join(homedir(), '.cockpit')
export const DEFAULT_PORT = Number(process.env.COCKPIT_PORT ?? 7717)

/**
 * The address the socket listens on. Loopback unless whoever starts the core
 * says otherwise: a server deploy listens on its container's network
 * (`COCKPIT_BIND=0.0.0.0`) behind Caddy. The token and the Origin check
 * (auth.ts) are what guard it then, not the address.
 */
export const BIND_ADDRESS = process.env.COCKPIT_BIND?.trim() || '127.0.0.1'

/**
 * Where a new project goes when no Dev folder is set. A server has no Finder
 * to ask, so its deploy names one (`COCKPIT_PROJECTS=/srv/cockpit/projects`).
 * Only a full path counts: a relative one would be read against wherever the
 * core happened to start, which is how a spike project once landed inside the
 * core's own source folder.
 */
export const PROJECTS_ROOT: string | null = (() => {
  const p = process.env.COCKPIT_PROJECTS?.trim()
  return p && isAbsolute(p) ? resolve(p) : null
})()

/**
 * Where a browser reaches a dev server this core runs, with `{port}` for its
 * port: `https://{port}.dev.example.org` on a server whose proxy sends that
 * name to the port (deploy/Caddyfile). Unset, servers are at localhost, which
 * is only right while the window shares this machine.
 */
export const PREVIEWS: string | null = (() => {
  const p = process.env.COCKPIT_PREVIEWS?.trim()
  return p && /^https?:\/\//.test(p) && p.includes('{port}') ? p : null
})()

/**
 * A path a client sent, as the core will use it. Never resolved against the
 * core's working folder: the client does not know where that is, and on a
 * server it is the core's own install.
 */
export function absolutePath(path: string | null | undefined, what: string): string {
  const p = (path ?? '').trim()
  if (!p) throw new Error('name ' + what)
  if (p === '~' || p.startsWith('~/')) return resolve(homedir(), p.slice(2))
  if (!isAbsolute(p)) throw new Error(what + ' must be a full path, starting with /: ' + p)
  return resolve(p)
}

export const PROJECT_DEFAULTS: ProjectSettings = {
  // Nothing is protected until someone protects it. The rule that used to
  // refuse a commit on the default branch was a guess about how people work,
  // and a repository with one owner who commits to main directly is not a
  // mistake. A new project asks instead (see `project.defaultBranches`).
  defaultBranch: null,
  protectedBranches: {},
  docsPath: null,
  untrackedRepos: [],
  mark: null,
  logo: null,
  repoMarks: {},
  skillsOff: [],
  landsOn: {},
  remoteRepos: [],
  features: {},
  repoFeatures: {},
  tickets: null,
}

/**
 * What a config written by an older build may still hold: one list for the
 * whole project, from before protection moved to the repository. Read once by
 * `migrateLegacyLocks` and never written again.
 */
type StoredSettings = Partial<ProjectSettings> & { lockedBranches?: string[] }

export interface LocalConfig {
  /**
   * Roots the user has pointed the cockpit at. `name` is a machine-local
   * display override (§15 — UI state lives here, not in the repo): renaming a
   * project must not write a file into someone else's checkout. Absent means
   * the manifest's name, or the folder's.
   */
  projects: {
    root: string
    addedAt: number
    name?: string
    /** §15 — this machine's settings for the project. See `ProjectSettings`. */
    settings?: StoredSettings
  }[]
  /**
   * §7 — the folder holding one folder per project. New projects are created
   * inside it. Null until the user names one; nothing is ever created at a
   * guessed path.
   */
  devRoot: string | null
  /** §11 — port allocation is global across projects, so it lives here. */
  portAssignments: Record<string, number>
  portRange: [number, number]
  /** Reserved because something else on the machine already owns them. */
  portBlocklist: number[]
  ide: string
  /** §16 — the house style for commit messages, read by the drafter. */
  commitRules: CommitRules
  /** How far a conversation's context grows before the engine summarises it. See `CONTEXT_LIMITS`. */
  contextLimit: number | null
  /** Past this, a conversation left alone is summarised before its cache expires. See `PAUSE_LIMITS`. */
  pauseLimit: number | null
  shell: string | null
  journalRetentionDays: number
  /** The statuses on offer, in order. See `CockpitSettings.statuses`. */
  statuses: MarkStatus[]
  /**
   * §5 — the account each ticket tracker is reached as, by site. Only who: the
   * token is in the keychain (`tickets/credential.ts`), never in this file.
   * Trello's account is kept under `https://trello.com`, with `provider` set:
   * `email` is then the username, and `key` the API key (public by design,
   * Trello's own word; the token beside it is what is secret).
   */
  trackers?: Record<string, { email: string; provider?: 'trello'; key?: string }>
}

const DEFAULTS: LocalConfig = {
  projects: [],
  devRoot: null,
  portAssignments: {},
  portRange: [7800, 8799],
  portBlocklist: [8081],
  ide: process.env.COCKPIT_IDE ?? 'code',
  commitRules: COMMIT_RULES_DEFAULTS,
  contextLimit: CONTEXT_LIMIT_DEFAULT,
  pauseLimit: PAUSE_LIMIT_DEFAULT,
  shell: null,
  journalRetentionDays: 30,
  statuses: normalizeMarkStatuses(null),
}

export function ensureHome(): string {
  if (!existsSync(COCKPIT_HOME)) mkdirSync(COCKPIT_HOME, { recursive: true })
  return COCKPIT_HOME
}

const CONFIG_PATH = () => join(COCKPIT_HOME, 'config.json')

let cache: LocalConfig | null = null

export function loadConfig(): LocalConfig {
  if (cache) return cache
  ensureHome()
  const p = CONFIG_PATH()
  if (!existsSync(p)) {
    cache = { ...DEFAULTS }
    saveConfig(cache)
    return cache
  }
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as Partial<LocalConfig>
    cache = { ...DEFAULTS, ...parsed }
    // Read through the normalizer: a config from the free-text version holds a string.
    cache.commitRules = normalizeCommitRules(parsed.commitRules)
    // A config written before the limit existed gets the default, not the whole window.
    cache.contextLimit = 'contextLimit' in parsed ? normalizeContextLimit(parsed.contextLimit) : CONTEXT_LIMIT_DEFAULT
    cache.pauseLimit = normalizePauseLimit(parsed.pauseLimit)
    // A config written before the list existed gets the four that were built in.
    cache.statuses = normalizeMarkStatuses(parsed.statuses)
  } catch {
    cache = { ...DEFAULTS }
  }
  return cache
}

export function saveConfig(next: LocalConfig): void {
  ensureHome()
  cache = next
  writeFileSync(CONFIG_PATH(), JSON.stringify(next, null, 2), 'utf8')
}

export function updateConfig(fn: (c: LocalConfig) => void): LocalConfig {
  const c = loadConfig()
  fn(c)
  saveConfig(c)
  return c
}

/**
 * Whether `p` is `root` or somewhere under it.
 *
 * Through `relative` rather than a `startsWith(root + '/')`: on Windows
 * `resolve` hands back backslashes, so the prefix test refused every path
 * including the root's own children.
 */
export function isInside(root: string, p: string): boolean {
  const rel = relative(resolve(root), resolve(p))
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

/** Guards every path that arrives over the wire (§13 rule 1). */
export function safeResolve(root: string, rel: string): string {
  const full = resolve(root, rel)
  if (!isInside(root, full)) {
    throw new Error('path escapes workspace: ' + rel)
  }
  return full
}


/**
 * §15 — one project's settings, filled in with the defaults.
 *
 * Keyed by root rather than by id: ids are derived from the path and a project
 * that is forgotten and added back should not lose the branch someone protected.
 */
export function projectSettings(root: string): ProjectSettings {
  const row = loadConfig().projects.find((x) => x.root === root)
  // Field by field rather than spread wholesale: a config written by an older
  // build has neither field, and `undefined` would defeat the defaults.
  return {
    defaultBranch: row?.settings?.defaultBranch ?? PROJECT_DEFAULTS.defaultBranch,
    protectedBranches: row?.settings?.protectedBranches ?? PROJECT_DEFAULTS.protectedBranches,
    docsPath: row?.settings?.docsPath ?? PROJECT_DEFAULTS.docsPath,
    untrackedRepos: row?.settings?.untrackedRepos ?? PROJECT_DEFAULTS.untrackedRepos,
    mark: row?.settings?.mark ?? PROJECT_DEFAULTS.mark,
    logo: row?.settings?.logo ?? PROJECT_DEFAULTS.logo,
    repoMarks: row?.settings?.repoMarks ?? PROJECT_DEFAULTS.repoMarks,
    skillsOff: row?.settings?.skillsOff ?? PROJECT_DEFAULTS.skillsOff,
    landsOn: row?.settings?.landsOn ?? PROJECT_DEFAULTS.landsOn,
    remoteRepos: row?.settings?.remoteRepos ?? PROJECT_DEFAULTS.remoteRepos,
    features: row?.settings?.features ?? PROJECT_DEFAULTS.features,
    repoFeatures: row?.settings?.repoFeatures ?? PROJECT_DEFAULTS.repoFeatures,
    tickets: row?.settings?.tickets ?? PROJECT_DEFAULTS.tickets,
  }
}

/** Only known switches, only booleans: anything else is "follow the level above". */
function cleanSwitches(s: FeatureSwitches | undefined): FeatureSwitches {
  const out: FeatureSwitches = {}
  for (const f of REPO_FEATURES) if (typeof s?.[f] === 'boolean') out[f] = s[f]
  return out
}

/** Only what a remote repository needs, each field checked: the list is fed to `ssh`. */
function cleanRemoteRepos(list: RemoteRepo[] | undefined): RemoteRepo[] {
  const out: RemoteRepo[] = []
  const names = new Set<string>()
  for (const r of list ?? []) {
    if (!r || typeof r !== 'object') continue
    const name = String(r.name ?? '').trim()
    const target = String(r.target ?? '').trim()
    const path = String(r.path ?? '').trim()
    if (!r.id || !name || names.has(name) || !target || target.startsWith('-') || /\s/.test(target) || !path) continue
    names.add(name)
    const port = Number(r.port)
    out.push({
      id: String(r.id),
      name,
      target,
      port: Number.isInteger(port) && port > 0 && port < 65536 ? port : null,
      path,
      keyId: typeof r.keyId === 'string' && /^[\w-]+$/.test(r.keyId) ? r.keyId : null,
    })
  }
  return out
}

/** A tracker with what it needs, or none: a half-named one would read as a tracker nobody can reach. */
export function cleanTracker(t: TrackerChoice | null | undefined): TrackerChoice | null {
  if (!t || typeof t !== 'object') return null
  if (t.provider === 'trello') {
    const board = String(t.board ?? '').trim()
    return board ? { provider: 'trello', board } : null
  }
  if (t.provider === 'jira') {
    const baseUrl = String(t.baseUrl ?? '').trim().replace(/\/+$/, '')
    const project = String(t.project ?? '').trim().toUpperCase()
    return baseUrl ? { provider: 'jira', baseUrl, ...(project ? { project } : {}) } : null
  }
  return null
}

/** Up to three letters or digits, as typed — case is kept, so "v2" can stay "v2". */
function cleanMark(s: string | null | undefined): string | null {
  const m = (s ?? '').replace(/\s+/g, '').slice(0, 3)
  return m || null
}

export function setProjectSettings(root: string, patch: Partial<ProjectSettings>): ProjectSettings {
  let out = PROJECT_DEFAULTS
  updateConfig((c) => {
    const row = c.projects.find((x) => x.root === root)
    if (!row) return
    const next: ProjectSettings = { ...projectSettings(root), ...patch }
    // An empty list and an unset default are the defaults; storing them would
    // write noise into the config file for every project ever opened.
    const guarded: Record<string, string[]> = {}
    for (const [repo, list] of Object.entries(next.protectedBranches)) {
      const clean = [...new Set(list.map((b) => b.trim()).filter(Boolean))]
      if (clean.length) guarded[repo] = clean
    }
    next.protectedBranches = guarded
    next.untrackedRepos = [...new Set(next.untrackedRepos)]
    next.mark = cleanMark(next.mark)
    next.logo = next.logo?.startsWith('data:image/') ? next.logo : null
    const marks: Record<string, string> = {}
    for (const [repo, m] of Object.entries(next.repoMarks)) {
      const clean = cleanMark(m)
      if (clean) marks[repo] = clean
    }
    next.repoMarks = marks
    next.skillsOff = [...new Set(next.skillsOff.map((x) => x.trim()).filter(Boolean))].sort()
    const lands: Record<string, string> = {}
    for (const [repo, b] of Object.entries(next.landsOn)) if (b?.trim()) lands[repo] = b.trim()
    next.landsOn = lands
    next.remoteRepos = cleanRemoteRepos(next.remoteRepos)
    next.features = cleanSwitches(next.features)
    const perRepo: Record<string, FeatureSwitches> = {}
    for (const [repo, sw] of Object.entries(next.repoFeatures ?? {})) {
      const clean = cleanSwitches(sw)
      if (repo && Object.keys(clean).length) perRepo[repo] = clean
    }
    next.repoFeatures = perRepo
    next.tickets = cleanTracker(next.tickets)
    row.settings = {
      ...(next.defaultBranch ? { defaultBranch: next.defaultBranch } : {}),
      ...(Object.keys(guarded).length ? { protectedBranches: guarded } : {}),
      ...(next.docsPath ? { docsPath: next.docsPath } : {}),
      ...(next.untrackedRepos.length ? { untrackedRepos: next.untrackedRepos } : {}),
      ...(next.mark ? { mark: next.mark } : {}),
      ...(next.logo ? { logo: next.logo } : {}),
      ...(Object.keys(marks).length ? { repoMarks: marks } : {}),
      ...(next.skillsOff.length ? { skillsOff: next.skillsOff } : {}),
      ...(Object.keys(lands).length ? { landsOn: lands } : {}),
      ...(next.remoteRepos.length ? { remoteRepos: next.remoteRepos } : {}),
      ...(Object.keys(next.features).length ? { features: next.features } : {}),
      ...(Object.keys(perRepo).length ? { repoFeatures: perRepo } : {}),
      ...(next.tickets ? { tickets: next.tickets } : {}),
    }
    if (!Object.keys(row.settings!).length) delete row.settings
    out = next
  })
  return out
}

/**
 * The project-wide list an older build kept, handed to every repository the
 * project holds — the one reading of it that locks nothing it did not lock
 * before. Written once and the old field dropped, so it never runs twice.
 */
export function migrateLegacyLocks(root: string, repoNames: string[]): void {
  const row = loadConfig().projects.find((x) => x.root === root)
  const legacy = row?.settings?.lockedBranches
  if (!row?.settings || legacy === undefined) return
  updateConfig(() => {
    const settings = row.settings!
    delete settings.lockedBranches
    if (legacy.length && repoNames.length) {
      const map = { ...(settings.protectedBranches ?? {}) }
      for (const repo of repoNames) map[repo] = [...new Set([...(map[repo] ?? []), ...legacy])]
      settings.protectedBranches = map
    }
    if (!Object.keys(settings).length) delete row.settings
  })
}
