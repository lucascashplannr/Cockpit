import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { FAMILY_ORDER, modelLabel } from '@cockpit/shared'
import type { EngineModel, EngineUpdate } from '@cockpit/shared'
import { envFor } from './accounts.js'
import { INHERITED_SESSION_VARS } from './agents.js'
import { COCKPIT_HOME } from './config.js'
import { run, which } from './exec.js'

/**
 * The installed `claude` as a program: which version it is, which models it
 * offers, and bringing it up to date.
 */

export interface CliFacts {
  version?: string
  models?: EngineModel[]
}

/** The list can change under one version (it depends on the plan too), so it is asked again now and then. */
const FACTS_TTL = 60 * 60_000
const facts = new Map<string, { at: number; value: CliFacts }>()
const asking = new Map<string, Promise<CliFacts>>()

/** The default account's environment, without a parent session's markers. */
function cliEnv(): Record<string, string> {
  const scrub = Object.fromEntries(INHERITED_SESSION_VARS.map((k) => [k, undefined]))
  // `spawn` leaves out a variable set to undefined, which is how one is removed.
  return { ...envFor('claude', undefined), ...scrub } as Record<string, string>
}

/**
 * What this `claude` says of itself, asked over the control channel every
 * conversation opens with: `initialize` answers with its version and the
 * models of its own picker, before any turn, so nothing is spent. A model is
 * there the day the CLI that runs it is installed.
 *
 * (It used to be read out of the binary's source text. The CLI now ships
 * compiled, with no text to read.)
 *
 * Keyed by the file behind the command, so an update asks again. A CLI that
 * does not answer gives nothing, and is asked again next time.
 */
export async function cliFacts(path: string): Promise<CliFacts> {
  let key: string
  try {
    const file = await realpath(path)
    const { mtimeMs, size } = await stat(file)
    key = file + ':' + mtimeMs + ':' + size
  } catch {
    return {}
  }
  const hit = facts.get(key)
  if (hit && Date.now() - hit.at < FACTS_TTL) return hit.value
  let p = asking.get(key)
  if (!p) {
    p = ask(path)
      .then((value) => {
        if (!value.models) return hit?.value ?? value
        facts.set(key, { at: Date.now(), value })
        return value
      })
      .finally(() => asking.delete(key))
    asking.set(key, p)
  }
  return p
}

async function ask(path: string): Promise<CliFacts> {
  const r = await run(
    path,
    [
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--no-session-persistence',
      // Nothing of the person's or a project's: no hooks, no MCP servers.
      '--strict-mcp-config', '--setting-sources', '',
    ],
    {
      cwd: COCKPIT_HOME,
      env: cliEnv(),
      timeoutMs: 20_000,
      input: JSON.stringify({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } }) + '\n',
    },
  )
  for (const line of r.stdout.split('\n')) {
    if (!line.includes('"control_response"')) continue
    try {
      const said = (JSON.parse(line) as { response?: { response?: Record<string, unknown> } }).response?.response
      if (!said) continue
      const version = said.claude_code_version
      const models = Array.isArray(said.models) ? offered(said.models) : []
      return {
        ...(typeof version === 'string' ? { version } : {}),
        ...(models.length ? { models } : {}),
      }
    } catch {
      /* not a whole line of JSON: not the answer */
    }
  }
  return {}
}

/**
 * The picker's rows as the window lists them: main rows in `FAMILY_ORDER`,
 * then the overflow grouped the same way, each family newest first as given.
 *
 * Each row carries an alias (`opus`) and the model it stands for; the full id
 * is kept, so a choice stays on that version. "Default" and any `[1m]` variant
 * name a model that has its own row, and a date suffix is dropped, so an id
 * chosen before is still the same one.
 */
export function offered(rows: unknown[]): EngineModel[] {
  const seen = new Map<string, EngineModel>()
  for (const raw of rows) {
    const r = (raw ?? {}) as { value?: unknown; resolvedModel?: unknown; displayName?: unknown; overflow?: unknown }
    if (r.value === 'default') continue
    const full = typeof r.resolvedModel === 'string' ? r.resolvedModel : r.value
    if (typeof full !== 'string' || typeof r.displayName !== 'string') continue
    const id = full.replace(/\[.*\]$/, '').replace(/-\d{8}$/, '')
    const family = /^claude-([a-z]+)-/.exec(id)?.[1]
    if (!family || seen.has(id)) continue
    // An older CLI says only "Opus" for its main rows: the version is in the id.
    const label = /\d/.test(r.displayName) ? r.displayName : modelLabel(id)
    seen.set(id, { id, family, label, ...(r.overflow === true ? { more: true } : {}) })
  }
  const rank = (m: EngineModel): number => {
    const i = FAMILY_ORDER.indexOf(m.family)
    return i < 0 ? FAMILY_ORDER.length : i
  }
  // Stable, so each family keeps the CLI's newest-first order.
  const all = [...seen.values()].sort((a, z) => rank(a) - rank(z))
  return [...all.filter((m) => !m.more), ...all.filter((m) => m.more)]
}

/**
 * Whether this service could replace the CLI: it can write where it is
 * installed. On a server the CLI is part of the image, and it cannot.
 */
export async function canUpdate(path: string): Promise<boolean> {
  try {
    await access(dirname(await realpath(path)), constants.W_OK)
    return true
  } catch {
    return false
  }
}

/* ── the update ───────────────────────────────────────────────────────── */

/** Shorter than the window's own limit on a call; it asks again meanwhile. */
const ANSWER_WITHIN_MS = 60_000
/** A few hundred megabytes, over a slow line. */
const UPDATE_TIMEOUT_MS = 20 * 60_000

let updating: Promise<EngineUpdate> | null = null

/**
 * `claude update`, the CLI's own updater, which knows how it was installed.
 *
 * One at a time: asked again while it runs, it is the same update. A download
 * can outlast a call, so past a minute the answer is "not done yet" and the
 * window asks again.
 */
export async function update(): Promise<EngineUpdate> {
  updating ??= doUpdate().finally(() => {
    updating = null
  })
  let timer: NodeJS.Timeout | undefined
  const notYet = new Promise<EngineUpdate>((done) => {
    timer = setTimeout(() => done({ state: 'running' }), ANSWER_WITHIN_MS)
  })
  return Promise.race([updating, notYet]).finally(() => clearTimeout(timer))
}

async function doUpdate(): Promise<EngineUpdate> {
  const path = await which('claude')
  if (!path) return { state: 'failed', lines: ['Claude Code is not on the search path.'] }
  const from = await versionOf(path)
  const r = await run(path, ['update'], { cwd: COCKPIT_HOME, env: cliEnv(), timeoutMs: UPDATE_TIMEOUT_MS })
  // Looked up again: an update may have moved the command.
  const to = await versionOf((await which('claude')) ?? path)
  if (r.ok && to && to !== from) return { state: 'updated', from, to }
  const said = r.stdout + '\n' + r.stderr
  if (r.ok && /up to date/i.test(said)) return { state: 'current', version: to }
  return { state: 'failed', lines: reason(said) }
}

async function versionOf(path: string): Promise<string | null> {
  const r = await run(path, ['--version'], { cwd: COCKPIT_HOME, env: cliEnv(), timeoutMs: 20_000 })
  return /\d+\.\d+\.\d+\S*/.exec(r.stdout)?.[0] ?? null
}

/** What it said went wrong, without the steps it announces on the way. */
function reason(said: string): string[] {
  const lines = said
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^(Current version|Checking for updates)/.test(l))
  const at = lines.findIndex((l) => /^error/i.test(l))
  const kept = (at >= 0 ? lines.slice(at) : lines.slice(-3)).slice(0, 3)
  return kept.length ? kept : ['It gave no reason.']
}
