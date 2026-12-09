import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { COCKPIT_HOME, loadConfig, updateConfig } from '../config.js'
import { run } from '../exec.js'

/**
 * §15 — the way into a tracker, kept on this machine and nowhere else.
 *
 * Who you are (the email) is in config.json, beside the other machine
 * settings. The token is in the macOS keychain, as git's own credentials
 * usually are. It is handed to `security` on stdin (`security -i`), never as
 * an argument, so it is not in `ps` while the write runs. That is the same
 * care the database password gets in `topics.openPlan`.
 *
 * Off macOS there is no `security`, and the token goes in a file only this
 * user can read, under the Cockpit folder.
 */

/**
 * One keychain service per tracker, so each reads as what it is in Keychain
 * Access. Which one a site is comes from config.json (`provider`), and a
 * site never named there is Jira's, as every one was before Trello.
 */
const SERVICE = { jira: 'Cockpit Jira', trello: 'Cockpit Trello' } as const
type Kind = keyof typeof SERVICE

export interface TrackerCredential {
  /** Jira: the Atlassian email. Trello: the username. */
  email: string
  token: string
  /** Trello: the API key the token was made for. */
  key?: string
}

export function emailFor(site: string): string | null {
  return loadConfig().trackers?.[site]?.email ?? null
}

function kindOf(site: string, provider?: Kind): Kind {
  return provider ?? (loadConfig().trackers?.[site]?.provider === 'trello' ? 'trello' : 'jira')
}

export async function read(site: string, provider?: Kind): Promise<TrackerCredential | null> {
  const kept = loadConfig().trackers?.[site]
  if (!kept?.email) return null
  const kind = kindOf(site, provider)
  if (kind !== (kept.provider ?? 'jira')) return null
  const token = process.platform === 'darwin' ? await keychainRead(SERVICE[kind], site) : fileRead(kind, site)
  return token ? { email: kept.email, token, ...(kept.key ? { key: kept.key } : {}) } : null
}

export async function save(site: string, cred: TrackerCredential, provider: Kind = 'jira'): Promise<void> {
  if (process.platform === 'darwin') await keychainWrite(SERVICE[provider], site, cred.token)
  else fileWrite(provider, site, cred.token)
  updateConfig((c) => {
    const row = provider === 'trello' ? { email: cred.email, provider, key: cred.key ?? '' } : { email: cred.email }
    c.trackers = { ...(c.trackers ?? {}), [site]: row }
  })
}

export async function forget(site: string): Promise<void> {
  const kind = kindOf(site)
  if (process.platform === 'darwin') {
    await run('security', ['delete-generic-password', '-s', SERVICE[kind], '-a', site], { timeoutMs: 10_000 })
  } else {
    rmSync(filePath(kind, site), { force: true })
  }
  updateConfig((c) => {
    if (!c.trackers?.[site]) return
    const { [site]: _gone, ...rest } = c.trackers
    c.trackers = rest
  })
}

async function keychainRead(service: string, site: string): Promise<string | null> {
  const r = await run('security', ['find-generic-password', '-s', service, '-a', site, '-w'], { timeoutMs: 10_000 })
  const token = r.stdout.trim()
  return r.ok && token ? token : null
}

async function keychainWrite(service: string, site: string, token: string): Promise<void> {
  // `-U` replaces the entry a reconnect finds there instead of failing on it.
  const line = 'add-generic-password -U -s ' + quote(service) + ' -a ' + quote(site) + ' -w ' + quote(token) + '\n'
  const r = await run('security', ['-i'], { input: line, timeoutMs: 15_000 })
  // `security -i` exits 0 even when the command inside it failed; it says so on stderr.
  if (!r.ok || /error|could not/i.test(r.stderr)) {
    throw new Error('The keychain refused the token: ' + (r.stderr.trim() || 'exit ' + r.code))
  }
}

/** For `security -i`'s own parser: double quotes, with `"` and `\` escaped. */
function quote(s: string): string {
  return '"' + s.replace(/(["\\])/g, '\\$1') + '"'
}

function filePath(kind: Kind, site: string): string {
  return join(COCKPIT_HOME, 'secrets', kind + '-' + site.replace(/[^a-z0-9.-]/gi, '_'))
}

function fileRead(kind: Kind, site: string): string | null {
  const p = filePath(kind, site)
  return existsSync(p) ? readFileSync(p, 'utf8').trim() || null : null
}

function fileWrite(kind: Kind, site: string, token: string): void {
  const dir = join(COCKPIT_HOME, 'secrets')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(filePath(kind, site), token, { mode: 0o600 })
  chmodSync(filePath(kind, site), 0o600)
}
