import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isAgentKind, newId } from '@cockpit/shared'
import type { Account, AccountKind, AccountSignIn, AccountsState, AccountUses, HostedRepo } from '@cockpit/shared'
import { COCKPIT_HOME, loadConfig } from './config.js'
import { run, which } from './exec.js'
import { allProjects, getProject } from './registry.js'
import * as secrets from './secrets.js'
import * as trackerCredential from './tickets/credential.js'
import { whoAmI } from './tickets/jira.js'
import * as trello from './tickets/trello.js'

/**
 * Every account Cockpit works as, in one place.
 *
 * **Agents** (Claude, Codex). The engine's own login on the core's machine is
 * an account Cockpit did not make (`machine`), and its id is the engine's
 * name. Every other one is a folder of its own under `<home>/accounts/<id>`,
 * handed to the engine as `CLAUDE_CONFIG_DIR` or `CODEX_HOME`: the engine
 * keeps its sign-in there and Cockpit never sees it. What is not about who is
 * signed in — transcripts above all — is linked from the machine's folder, so
 * a conversation can go on as another account: `--resume` finds it wherever
 * it started.
 *
 * **Code hosts** (GitHub, Bitbucket). A token, kept in the keychain, matched
 * to a repository by its remote: `bitbucket.org/cashplannr` answers for that
 * workspace only, `github.com` for every owner there.
 *
 * **Jira, Trello**. The tracker's account as `tickets/credential.ts` already
 * keeps it; listed here, not moved. Trello's is one account for all boards,
 * kept under `https://trello.com`.
 *
 * Which agent account a conversation starts with: the one picked in the
 * composer, else the topic's, else the project's, else the default.
 */

/* ── what is kept ────────────────────────────────────────────────────── */

interface Stored {
  id: string
  kind: AccountKind
  name: string
  /** Code hosts: `github.com` or `bitbucket.org/<workspace>`. */
  host?: string
  /** Code hosts: the username or Atlassian email the token answers to. */
  user?: string
  /** Who the service said it is, when it was saved. */
  identity?: string
  createdAt: number
}

interface File {
  accounts: Stored[]
  /** Names for the accounts this file does not hold: the machine's logins, Jira sites. */
  names: Record<string, string>
  uses: {
    default: string | null
    /** By project root: an id moves with a project, a root does not. */
    projects: Record<string, string>
    topics: Record<string, string>
  }
}

const FILE = () => join(COCKPIT_HOME, 'accounts.json')
export const ACCOUNTS_DIR = () => join(COCKPIT_HOME, 'accounts')

let cache: File | null = null

function load(): File {
  if (cache) return cache
  const empty: File = { accounts: [], names: {}, uses: { default: null, projects: {}, topics: {} } }
  try {
    const raw = JSON.parse(readFileSync(FILE(), 'utf8')) as Partial<File>
    cache = {
      accounts: Array.isArray(raw.accounts) ? raw.accounts : [],
      names: raw.names ?? {},
      uses: { ...empty.uses, ...(raw.uses ?? {}) },
    }
  } catch {
    cache = empty
  }
  return cache
}

function save(f: File): void {
  mkdirSync(COCKPIT_HOME, { recursive: true })
  cache = f
  const tmp = FILE() + '.tmp'
  writeFileSync(tmp, JSON.stringify(f, null, 2), { mode: 0o600 })
  renameSync(tmp, FILE())
}

function update(fn: (f: File) => void): File {
  const f = load()
  fn(f)
  save(f)
  return f
}

/* ── agents: where each one's folder is ──────────────────────────────── */

const ENGINE_BIN: Record<'claude' | 'codex', string> = { claude: 'claude', codex: 'codex' }
const ENGINE_LABEL: Record<'claude' | 'codex', string> = { claude: 'Claude', codex: 'Codex' }

/** The machine's own folder for an engine: what an unset variable means. */
function machineDir(kind: 'claude' | 'codex'): string {
  return kind === 'claude'
    ? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
    : process.env.CODEX_HOME ?? join(homedir(), '.codex')
}

function dirOf(id: string): string {
  return join(ACCOUNTS_DIR(), id)
}

/**
 * What every account of an engine shares with the machine's folder: the
 * conversations and what the engine keeps beside them, and the person's own
 * settings, skills and instructions. Not the sign-in, and not `.claude.json`,
 * which holds who is signed in.
 */
const SHARED: Record<'claude' | 'codex', { dirs: string[]; files: string[] }> = {
  claude: {
    dirs: ['projects', 'file-history', 'todos', 'plans', 'session-env', 'shell-snapshots', 'skills', 'agents', 'commands', 'plugins'],
    files: ['settings.json', 'CLAUDE.md', 'keybindings.json'],
  },
  codex: { dirs: ['sessions', 'prompts'], files: ['config.toml', 'AGENTS.md'] },
}

/** Made or mended: a link that is missing is added, one that is there is left alone. */
function prepareDir(kind: 'claude' | 'codex', id: string): string {
  const dir = dirOf(id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const base = machineDir(kind)
  mkdirSync(base, { recursive: true })
  for (const d of SHARED[kind].dirs) {
    const target = join(base, d)
    // The conversations are made if missing: without the link, a resume as
    // another account would not find them. The rest only if they exist, so
    // nothing is added to the machine's folder that it did not have.
    if (d === SHARED[kind].dirs[0]) mkdirSync(target, { recursive: true })
    if (existsSync(target)) linkIfAbsent(target, join(dir, d))
  }
  for (const f of SHARED[kind].files) {
    const target = join(base, f)
    if (existsSync(target)) linkIfAbsent(target, join(dir, f))
  }
  return dir
}

function linkIfAbsent(target: string, at: string): void {
  try {
    lstatSync(at)
    return
  } catch {
    /* absent: link it */
  }
  try {
    symlinkSync(target, at)
  } catch {
    /* a folder the engine made first stays its own */
  }
}

/**
 * The environment an engine runs with as this account. `undefined` is "the
 * default account"; null is the machine's own login. Agents, the naming
 * call, drafts and the memory tidy all go through here.
 */
export function envFor(kind: string, accountId: string | null | undefined): Record<string, string> {
  if (kind !== 'claude' && kind !== 'codex') return {}
  const id = accountId === undefined ? defaultFor(kind) : accountId
  const a = id ? load().accounts.find((x) => x.id === id && x.kind === kind) : null
  if (!a) return {}
  const dir = prepareDir(kind, a.id)
  return kind === 'claude' ? { CLAUDE_CONFIG_DIR: dir } : { CODEX_HOME: dir }
}

/** The default account's id if it is of this engine, else null (the machine's login). */
function defaultFor(kind: 'claude' | 'codex'): string | null {
  const d = load().uses.default
  const a = d ? load().accounts.find((x) => x.id === d) : null
  return a?.kind === kind ? a.id : null
}

/**
 * The account a new conversation runs as, and so the engine: the one asked
 * for, else the topic's, else the project's, else the default. Null is the
 * machine's own login of `engine`.
 */
export function resolve(input: {
  /** Only accounts of this engine count, when it is named. */
  engine?: string
  asked?: string | null
  topicId?: string | null
  projectId?: string | null
}): { account: string | null; engine: string | null } {
  const f = load()
  const root = input.projectId ? getProject(input.projectId)?.root : undefined
  const chain = [
    input.asked,
    input.topicId ? f.uses.topics[input.topicId] : undefined,
    root ? f.uses.projects[root] : undefined,
    f.uses.default,
  ]
  for (const id of chain) {
    if (id === undefined || id === null) continue
    const a = agentById(id)
    if (a && (!input.engine || a.engine === input.engine)) return a
  }
  return { account: null, engine: null }
}

/** `claude` / `codex` are the machine's logins; anything else must be a kept agent account. */
function agentById(id: string): { account: string | null; engine: string } | null {
  if (id === 'claude' || id === 'codex') return { account: null, engine: id }
  const a = load().accounts.find((x) => x.id === id)
  return a && isAgentKind(a.kind) ? { account: a.id, engine: a.kind } : null
}

/** The account id a conversation's `account` reads as in the window: null is the engine's own. */
export function validAgentAccount(engine: string, id: string | null): string | null | false {
  if (id === null || id === engine) return null
  const a = load().accounts.find((x) => x.id === id)
  return a && a.kind === engine ? a.id : false
}

/* ── the list ────────────────────────────────────────────────────────── */

const checked = new Map<string, { at: number; account: Account }>()
const CHECK_TTL = 5 * 60_000

export async function state(refresh = false): Promise<AccountsState> {
  const f = load()
  const out: Account[] = []
  for (const kind of ['claude', 'codex'] as const) {
    const bin = await which(ENGINE_BIN[kind])
    const mine = f.accounts.filter((a) => a.kind === kind)
    // The machine's login is listed when the engine is there to use it, or
    // when it is the only way the person has used that engine so far.
    if (bin || kind === 'claude') {
      out.push(await agentAccount(kind, kind, f.names[kind] ?? 'This machine', true, bin, refresh))
    }
    for (const a of mine) out.push(await agentAccount(kind, a.id, a.name, false, bin, refresh))
  }
  for (const a of f.accounts.filter((x) => x.kind === 'github' || x.kind === 'bitbucket')) {
    const has = !!(await secrets.read(tokenKey(a.id)))
    out.push({
      id: a.id,
      kind: a.kind,
      name: a.name,
      identity: a.identity ?? a.user ?? null,
      plan: null,
      host: a.host ?? null,
      signedIn: has,
      problem: has ? null : 'Its token is gone from the keychain.',
      machine: false,
    })
  }
  for (const [site, t] of Object.entries(loadConfig().trackers ?? {})) {
    const kind = t.provider === 'trello' ? 'trello' : 'jira'
    const id = kind + ':' + site
    out.push({
      id,
      kind,
      name: f.names[id] ?? (kind === 'trello' ? 'Trello' : site.replace(/^https?:\/\//, '').replace(/\.atlassian\.net$/, '')),
      identity: t.email,
      plan: null,
      host: site,
      signedIn: true,
      problem: null,
      machine: false,
    })
  }
  return { accounts: out, uses: uses() }
}

async function agentAccount(
  kind: 'claude' | 'codex',
  id: string,
  name: string,
  machine: boolean,
  bin: string | null,
  refresh: boolean,
): Promise<Account> {
  const base: Account = { id, kind, name, identity: null, plan: null, host: null, signedIn: false, problem: null, machine }
  if (!bin) return { ...base, missing: true, problem: ENGINE_LABEL[kind] + ' is not installed where the service runs.' }
  const hit = checked.get(id)
  if (!refresh && hit && Date.now() - hit.at < CHECK_TTL) return { ...hit.account, name }
  const env = machine ? {} : envFor(kind, id)
  const account = kind === 'claude' ? await claudeStatus(bin, base, env) : await codexStatus(bin, base, env)
  checked.set(id, { at: Date.now(), account })
  return account
}

async function claudeStatus(bin: string, base: Account, env: Record<string, string>): Promise<Account> {
  const r = await run(bin, ['auth', 'status', '--json'], { env, timeoutMs: 20_000 })
  let s: Record<string, unknown> | null = null
  try {
    s = JSON.parse(r.stdout) as Record<string, unknown>
  } catch {
    s = null
  }
  if (!s) return { ...base, problem: 'Claude did not say who is signed in.' }
  if (!s.loggedIn) return base
  const sub = typeof s.subscriptionType === 'string' ? s.subscriptionType : null
  const method = typeof s.authMethod === 'string' ? s.authMethod : ''
  const plan = sub ? sub.charAt(0).toUpperCase() + sub.slice(1) : /api|console/i.test(method) ? 'API' : null
  const org = typeof s.orgName === 'string' && s.orgName && !/'s Organization$/.test(s.orgName) ? s.orgName : null
  return {
    ...base,
    signedIn: true,
    identity: typeof s.email === 'string' ? s.email : null,
    plan: [plan, org].filter(Boolean).join(' · ') || null,
  }
}

async function codexStatus(bin: string, base: Account, env: Record<string, string>): Promise<Account> {
  const r = await run(bin, ['login', 'status'], { env, timeoutMs: 20_000 })
  const text = (r.stdout + '\n' + r.stderr).trim()
  if (!r.ok || /not logged in/i.test(text)) return base
  const how = /chatgpt/i.test(text) ? 'ChatGPT' : /api key/i.test(text) ? 'API' : null
  return { ...base, signedIn: true, plan: how }
}

function uses(): AccountUses {
  const f = load()
  const projects: Record<string, string> = {}
  for (const p of allProjects()) {
    const id = f.uses.projects[p.root]
    if (id) projects[p.id] = id
  }
  return { default: f.uses.default, projects, topics: { ...f.uses.topics } }
}

/* ── changing it ─────────────────────────────────────────────────────── */

export function rename(id: string, name: string): void {
  const n = name.trim().slice(0, 60)
  if (!n) return
  update((f) => {
    const a = f.accounts.find((x) => x.id === id)
    if (a) a.name = n
    else f.names[id] = n
  })
  const hit = checked.get(id)
  if (hit) hit.account = { ...hit.account, name: n }
}

export async function remove(id: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (id === 'claude' || id === 'codex') return { ok: false, reason: "This machine's own login stays; sign it out with the engine itself." }
  if (id.startsWith('jira:') || id.startsWith('trello:')) {
    await trackerCredential.forget(id.slice(id.indexOf(':') + 1))
  } else {
    const a = load().accounts.find((x) => x.id === id)
    if (!a) return { ok: true }
    if (isAgentKind(a.kind)) {
      // Signed out first, so a keychain entry the engine made goes with it.
      const bin = await which(ENGINE_BIN[a.kind])
      if (bin) await run(bin, a.kind === 'claude' ? ['auth', 'logout'] : ['logout'], { env: envFor(a.kind, a.id), timeoutMs: 20_000 })
      // Only this account's own files: the links into the machine's folder
      // are removed as links, never followed.
      rmSync(dirOf(a.id), { recursive: true, force: true })
    } else {
      await secrets.remove(tokenKey(a.id))
    }
  }
  checked.delete(id)
  reposCache = null
  update((f) => {
    f.accounts = f.accounts.filter((x) => x.id !== id)
    delete f.names[id]
    if (f.uses.default === id) f.uses.default = null
    for (const m of [f.uses.projects, f.uses.topics]) for (const k of Object.keys(m)) if (m[k] === id) delete m[k]
  })
  return { ok: true }
}

export function use(scope: 'default' | 'project' | 'topic', target: string | undefined, accountId: string | null): void {
  if (accountId !== null && !agentById(accountId)) throw new Error('No such agent account: ' + accountId)
  update((f) => {
    if (scope === 'default') {
      f.uses.default = accountId
      return
    }
    if (!target) throw new Error('Name the ' + scope)
    const key = scope === 'project' ? getProject(target)?.root : target
    if (!key) throw new Error('No such project: ' + target)
    const m = scope === 'project' ? f.uses.projects : f.uses.topics
    if (accountId === null) delete m[key]
    else m[key] = accountId
  })
}

/* ── code hosts and Jira: a token, checked before it is kept ─────────── */

const tokenKey = (id: string) => 'account:' + id

export async function saveToken(p: {
  kind: 'github' | 'bitbucket' | 'jira' | 'trello'
  accountId?: string
  name?: string
  host: string
  user?: string
  token: string
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (p.kind === 'trello') {
    // One account for every board: the API key (in `user`) and a token made for it.
    const site = trello.TRELLO
    const kept = await trackerCredential.read(site, 'trello')
    const key = (p.user ?? '').trim() || kept?.key || ''
    if (!key) return { ok: false, reason: 'Trello wants the API key the token was made for.' }
    const tToken = p.token.trim() || kept?.token || ''
    if (!tToken) return { ok: false, reason: 'Paste a token.' }
    try {
      const me = await trello.whoAmI({ site, api: 'https://api.trello.com', board: '' }, { email: '', key, token: tToken })
      await trackerCredential.save(site, { email: me.email, key, token: tToken }, 'trello')
    } catch (e) {
      return { ok: false, reason: (e as Error).message }
    }
    if (p.name?.trim()) rename('trello:' + site, p.name)
    return { ok: true }
  }
  if (p.kind === 'jira') {
    const site = jiraSite(p.host)
    if (!site) return { ok: false, reason: 'Name the Jira site, like yourteam.atlassian.net.' }
    const email = (p.user ?? '').trim() || trackerCredential.emailFor(site) || ''
    if (!email) return { ok: false, reason: 'Jira wants the Atlassian email with the token.' }
    const jToken = p.token.trim() || (await trackerCredential.read(site))?.token || ''
    if (!jToken) return { ok: false, reason: 'Paste a token.' }
    try {
      const me = await whoAmI({ site, project: null }, { email, token: jToken })
      await trackerCredential.save(site, { email: me.email || email, token: jToken })
    } catch (e) {
      return { ok: false, reason: (e as Error).message }
    }
    if (p.name?.trim()) rename('jira:' + site, p.name)
    return { ok: true }
  }

  const prev = p.accountId ? load().accounts.find((x) => x.id === p.accountId) : undefined
  const token = p.token.trim() || (prev ? (await secrets.read(tokenKey(prev.id))) ?? '' : '')
  if (!token) return { ok: false, reason: 'Paste a token.' }

  const host = cleanHost(p.kind, p.host)
  if (!host) return { ok: false, reason: p.kind === 'github' ? 'Use github.com, or github.com/<owner>.' : 'Use bitbucket.org, or bitbucket.org/<workspace>.' }
  const user = (p.user ?? '').trim()
  if (p.kind === 'bitbucket' && !user) return { ok: false, reason: 'Bitbucket wants the Atlassian email with the token.' }
  let identity: string
  try {
    identity = await whoOnHost(p.kind, user, token)
  } catch (e) {
    return { ok: false, reason: (e as Error).message }
  }
  const id = prev?.id ?? newId('acc_')
  await secrets.write(tokenKey(id), token)
  reposCache = null
  update((f) => {
    const name = p.name?.trim() || prev?.name || (p.kind === 'github' ? 'GitHub' : 'Bitbucket')
    const row: Stored = { id, kind: p.kind, name, host, ...(user ? { user } : {}), identity, createdAt: prev?.createdAt ?? Date.now() }
    f.accounts = prev ? f.accounts.map((x) => (x.id === id ? row : x)) : [...f.accounts, row]
  })
  return { ok: true }
}

function jiraSite(host: string): string | null {
  const h = host.trim()
  if (!h) return null
  try {
    return new URL(/^https?:\/\//i.test(h) ? h : 'https://' + h).origin
  } catch {
    return null
  }
}

/** `https://github.com/acme/` → `github.com/acme`; the host must be the kind's. */
function cleanHost(kind: 'github' | 'bitbucket', host: string): string | null {
  const h = host.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase()
  const domain = kind === 'github' ? 'github.com' : 'bitbucket.org'
  if (h === domain || h === '') return domain
  const m = new RegExp('^' + domain.replace('.', '\\.') + '/([a-z0-9._-]+)$').exec(h)
  return m ? domain + '/' + m[1] : null
}

async function whoOnHost(kind: 'github' | 'bitbucket', user: string, token: string): Promise<string> {
  const res = await fetch(kind === 'github' ? 'https://api.github.com/user' : 'https://api.bitbucket.org/2.0/user', {
    headers: {
      Authorization: kind === 'github' ? 'Bearer ' + token : 'Basic ' + Buffer.from(user + ':' + token).toString('base64'),
      Accept: kind === 'github' ? 'application/vnd.github+json' : 'application/json',
      'User-Agent': 'cockpit',
    },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null)
  const label = kind === 'github' ? 'GitHub' : 'Bitbucket'
  if (!res) throw new Error(label + ' did not answer.')
  if (res.status === 401 || res.status === 403) {
    throw new Error(label + ' refused that token (' + res.status + ').' + (kind === 'bitbucket' ? ' Use your Atlassian email with an API token.' : ''))
  }
  if (!res.ok) throw new Error(label + ' answered ' + res.status + '.')
  const me = (await res.json().catch(() => null)) as Record<string, unknown> | null
  return String(me?.login ?? me?.username ?? me?.nickname ?? me?.display_name ?? user)
}

/**
 * The token for a repository on a code host: an account for its owner first,
 * then one for the whole host. Null when Cockpit holds none, and the caller
 * falls back to git's own credential.
 */
export async function codeHostCredential(
  kind: 'github' | 'bitbucket',
  owner: string,
): Promise<{ user: string; secret: string } | null> {
  const domain = kind === 'github' ? 'github.com' : 'bitbucket.org'
  const all = load().accounts.filter((a) => a.kind === kind)
  const ranked = [
    ...all.filter((a) => a.host?.toLowerCase() === domain + '/' + owner.toLowerCase()),
    ...all.filter((a) => !a.host || a.host === domain),
  ]
  for (const a of ranked) {
    const secret = await secrets.read(tokenKey(a.id))
    if (secret) return { user: a.user ?? a.identity ?? '', secret }
  }
  return null
}

/* ── code hosts: what there is to clone ─────────────────────────────── */

let reposCache: { at: number; value: { repos: HostedRepo[]; errors: string[] } } | null = null

/**
 * Every repository the code-host accounts can see, most recently pushed
 * first, for the clone field to offer. An account for one owner or workspace
 * lists only that one. Kept two minutes: the list is asked for on every
 * keystroke's worth of opening the dialog, and it changes far more slowly.
 */
export async function repos(refresh = false): Promise<{ repos: HostedRepo[]; errors: string[] }> {
  if (!refresh && reposCache && Date.now() - reposCache.at < 2 * 60_000) return reposCache.value
  const all = load().accounts.filter((a) => a.kind === 'github' || a.kind === 'bitbucket')
  const errors: string[] = []
  const lists = await Promise.all(
    all.map(async (a) => {
      const secret = await secrets.read(tokenKey(a.id))
      if (!secret) {
        errors.push(a.name + ': its token is gone from the keychain.')
        return []
      }
      try {
        return a.kind === 'github' ? await githubRepos(a, secret) : await bitbucketRepos(a, secret)
      } catch (e) {
        errors.push(a.name + ': ' + (e as Error).message)
        return []
      }
    }),
  )
  const seen = new Set<string>()
  const out: HostedRepo[] = []
  for (const r of lists.flat().sort((x, y) => y.updatedAt - x.updatedAt)) {
    const key = r.host + ':' + r.fullName.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(r)
  }
  const value = { repos: out, errors }
  reposCache = { at: Date.now(), value }
  return value
}

const ownerOf = (a: Stored) => a.host?.split('/')[1] ?? null

async function hostGet(url: string, auth: string): Promise<any> {
  const res = await fetch(url, {
    headers: { Authorization: auth, Accept: 'application/json', 'User-Agent': 'cockpit' },
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) throw new Error('answered ' + res.status + (res.status === 401 || res.status === 403 ? ', the token may lack read access to repositories.' : '.'))
  return res.json()
}

async function githubRepos(a: Stored, token: string): Promise<HostedRepo[]> {
  const owner = ownerOf(a)
  const out: HostedRepo[] = []
  for (let page = 1; page <= 5; page++) {
    const list = (await hostGet(
      'https://api.github.com/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member&page=' + page,
      'Bearer ' + token,
    )) as any[]
    for (const r of list) {
      if (owner && String(r.owner?.login ?? '').toLowerCase() !== owner) continue
      out.push({
        accountId: a.id,
        host: 'github',
        fullName: String(r.full_name),
        https: String(r.clone_url),
        ssh: String(r.ssh_url),
        private: !!r.private,
        updatedAt: Date.parse(r.pushed_at ?? r.updated_at ?? '') || 0,
        description: r.description ? String(r.description) : null,
      })
    }
    if (list.length < 100) break
  }
  return out
}

async function bitbucketRepos(a: Stored, token: string): Promise<HostedRepo[]> {
  const ws = ownerOf(a)
  const auth = 'Basic ' + Buffer.from((a.user ?? '') + ':' + token).toString('base64')
  let url: string | null = ws
    ? 'https://api.bitbucket.org/2.0/repositories/' + encodeURIComponent(ws) + '?pagelen=100&sort=-updated_on'
    : 'https://api.bitbucket.org/2.0/repositories?role=member&pagelen=100&sort=-updated_on'
  const out: HostedRepo[] = []
  for (let page = 0; url && page < 5; page++) {
    const body = (await hostGet(url, auth)) as { values?: any[]; next?: string }
    for (const r of body.values ?? []) {
      const links = (r.links?.clone ?? []) as { name: string; href: string }[]
      const https = links.find((l) => l.name === 'https')?.href ?? ''
      out.push({
        accountId: a.id,
        host: 'bitbucket',
        fullName: String(r.full_name),
        // Bitbucket puts the account's name in the address; git asks its own helper instead.
        https: https.replace(/^https:\/\/[^@/]+@/, 'https://'),
        ssh: links.find((l) => l.name === 'ssh')?.href ?? '',
        private: !!r.is_private,
        updatedAt: Date.parse(r.updated_on ?? '') || 0,
        description: r.description ? String(r.description) : null,
      })
    }
    url = body.next ?? null
  }
  return out
}

/* ── agents: signing in ──────────────────────────────────────────────── */

interface Flow {
  info: AccountSignIn
  child: ChildProcess
  /** A folder made for this sign-in, removed if it never completes. */
  fresh: boolean
  kind: 'claude' | 'codex'
  out: string
  timer: NodeJS.Timeout
}

const flows = new Map<string, Flow>()

/**
 * Runs the engine's own sign-in in the account's folder. Claude prints an
 * address and then waits for the code the page shows (`signInCode`); on the
 * core's own machine it may also open the browser and catch the answer
 * itself. Codex signs in by device: an address and a code to type there.
 */
export async function signIn(p: {
  kind: 'claude' | 'codex'
  name?: string
  accountId?: string
  openHere?: boolean
}): Promise<{ ok: true; signIn: AccountSignIn } | { ok: false; reason: string }> {
  const bin = await which(ENGINE_BIN[p.kind])
  if (!bin) return { ok: false, reason: ENGINE_LABEL[p.kind] + ' is not installed where the service runs.' }

  let id = p.accountId
  let fresh = false
  if (id && id !== p.kind) {
    const a = load().accounts.find((x) => x.id === id)
    if (!a || a.kind !== p.kind) return { ok: false, reason: 'No such account.' }
  } else if (!id) {
    id = newId('acc_')
    fresh = true
    const name = p.name?.trim() || ENGINE_LABEL[p.kind]
    update((f) => {
      f.accounts.push({ id: id!, kind: p.kind, name, createdAt: Date.now() })
    })
  }
  for (const other of flows.values()) {
    if (other.info.accountId !== id) continue
    other.fresh = false
    cancel(other.info.id)
  }

  const env: Record<string, string> = { ...(process.env as Record<string, string>), ...(id === p.kind ? {} : envFor(p.kind, id)) }
  for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID']) delete env[k]
  // Nothing to open on a server, and on the window's own machine the window
  // opens the address itself: one tab, not two.
  if (!p.openHere) env.BROWSER = process.platform === 'win32' ? 'echo' : 'true'
  const args = p.kind === 'claude' ? ['auth', 'login'] : ['login', '--device-auth']
  const child = spawn(bin, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })

  const info: AccountSignIn = { id: newId('signin_'), accountId: id!, url: null, userCode: null, state: 'starting', error: null }
  const flow: Flow = {
    info,
    child,
    fresh,
    kind: p.kind,
    out: '',
    timer: setTimeout(() => {
      info.error = 'The sign-in waited ten minutes and was stopped.'
      child.kill('SIGTERM')
    }, 10 * 60_000),
  }
  flows.set(info.id, flow)
  const read = (b: Buffer) => {
    flow.out = (flow.out + stripAnsi(b.toString('utf8'))).slice(-20_000)
    const url = /https:\/\/[^\s"'<>]+/.exec(flow.out)?.[0] ?? null
    if (url && !info.url) {
      info.url = url
      info.state = 'waiting'
    }
    if (p.kind === 'codex' && !info.userCode) {
      const code = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/.exec(flow.out)?.[1]
      if (code) info.userCode = code
    }
  }
  child.stdout?.on('data', read)
  child.stderr?.on('data', read)
  child.on('error', (e) => {
    info.state = 'failed'
    info.error = e.message
  })
  child.on('close', (code) => {
    clearTimeout(flow.timer)
    if (info.state === 'failed') {
      /* said already */
    } else if (code === 0) {
      info.state = 'done'
      checked.delete(id!)
    } else {
      info.state = 'failed'
      info.error ??= lastLine(flow.out) || 'The sign-in stopped (exit ' + code + ').'
    }
    if (info.state !== 'done' && flow.fresh) dropFresh(id!)
    // Kept a while for the window to read the outcome, then let go.
    setTimeout(() => flows.delete(info.id), 5 * 60_000)
  })
  // The address is printed within a second or two; answered once it is, so
  // the window can open it straight away.
  for (let i = 0; i < 50 && info.state === 'starting'; i++) await new Promise((r) => setTimeout(r, 100))
  return { ok: true, signIn: { ...info } }
}

export function signInState(id: string): AccountSignIn | null {
  const f = flows.get(id)
  return f ? { ...f.info } : null
}

export function signInCode(id: string, code: string): { ok: true } | { ok: false; reason: string } {
  const f = flows.get(id)
  if (!f || f.info.state !== 'waiting') return { ok: false, reason: 'That sign-in is over. Start it again.' }
  const c = code.trim()
  if (!c) return { ok: false, reason: 'Paste the code the page showed.' }
  f.child.stdin?.write(c + '\n')
  return { ok: true }
}

export function cancel(id: string): void {
  const f = flows.get(id)
  if (!f) return
  if (f.info.state === 'starting' || f.info.state === 'waiting') {
    f.info.state = 'failed'
    f.info.error = 'Cancelled.'
    f.child.kill('SIGTERM')
  }
}

/** A new account whose sign-in never finished: nothing of it is kept. */
function dropFresh(id: string): void {
  rmSync(dirOf(id), { recursive: true, force: true })
  update((f) => {
    f.accounts = f.accounts.filter((x) => x.id !== id)
  })
}

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, '')
}

function lastLine(s: string): string {
  return s.split('\n').map((l) => l.trim()).filter((l) => l && !/^https?:/.test(l)).pop()?.slice(0, 300) ?? ''
}
