import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AccountLimits, PlanLimit } from '@cockpit/shared'
import { ACCOUNTS_DIR, envFor, state as accountsState } from './accounts.js'
import { INHERITED_SESSION_VARS } from './agents.js'
import { COCKPIT_HOME } from './config.js'
import { which } from './exec.js'

/**
 * Each Claude account's plan limits: the 5-hour window and the weekly ones,
 * as the engine's own `/usage` reports them.
 *
 * `claude -p /usage` is a local command: no model turn, nothing spent. It
 * signs in with the folder it is given (`CLAUDE_CONFIG_DIR`), refreshes its
 * own token, calls the plan's usage endpoint and hands the numbers back on the
 * stream as `usage_report.rate_limits`. So Cockpit never touches a token.
 *
 * The endpoint is throttled: on a 429 the engine remembers the refusal for
 * that token for about an hour and answers without numbers. The last good
 * reading is therefore kept, on disk too, and shown with when it was read.
 */

const FRESH_MS = 90_000
/** A refresh asked for this soon after a read gets that read. */
const AGAIN_MS = 15_000
const READ_TIMEOUT_MS = 30_000

interface Kept {
  limits: PlanLimit[]
  readAt: number
}

/** The last read of each account, good or not. */
const last = new Map<string, { at: number; value: AccountLimits }>()
const reading = new Map<string, Promise<AccountLimits>>()

const FILE = () => join(COCKPIT_HOME, 'plan-limits.json')
let good: Record<string, Kept> | null = null

function goodReads(): Record<string, Kept> {
  if (good) return good
  try {
    good = JSON.parse(readFileSync(FILE(), 'utf8')) as Record<string, Kept>
  } catch {
    good = {}
  }
  return good
}

function keep(id: string, k: Kept): void {
  const all = goodReads()
  all[id] = k
  try {
    mkdirSync(COCKPIT_HOME, { recursive: true })
    writeFileSync(FILE() + '.tmp', JSON.stringify(all), { mode: 0o600 })
    renameSync(FILE() + '.tmp', FILE())
  } catch {
    /* the memory copy still serves */
  }
}

export async function limits(refresh = false): Promise<{ accounts: AccountLimits[] }> {
  const bin = await which('claude')
  const list = (await accountsState()).accounts.filter((a) => a.kind === 'claude' && a.signedIn && !a.missing)
  const out = await Promise.all(
    list.map((a) => {
      const base = { accountId: a.id, name: a.name, plan: a.plan }
      const hit = last.get(a.id)
      const age = hit ? Date.now() - hit.at : Infinity
      if (hit && age < (refresh ? AGAIN_MS : FRESH_MS)) return { ...hit.value, ...base }
      if (!bin) return { ...base, limits: [], readAt: null, problem: 'Claude is not installed where the service runs.' }
      let p = reading.get(a.id)
      if (!p) {
        p = read(bin, a.machine ? null : a.id, base).finally(() => reading.delete(a.id))
        reading.set(a.id, p)
      }
      return p
    }),
  )
  return { accounts: out }
}

async function read(bin: string, accountId: string | null, base: Pick<AccountLimits, 'accountId' | 'name' | 'plan'>): Promise<AccountLimits> {
  const report = await usageReport(bin, accountId)
  const now = Date.now()
  let value: AccountLimits
  if (report.limits) {
    keep(base.accountId, { limits: report.limits, readAt: now })
    value = { ...base, limits: report.limits, readAt: now, problem: null }
  } else {
    const prev = goodReads()[base.accountId]
    value = {
      ...base,
      limits: prev?.limits ?? [],
      readAt: prev?.readAt ?? null,
      problem: report.answered ? 'Claude did not give the numbers just now.' : 'Claude did not answer.',
    }
  }
  last.set(base.accountId, { at: now, value })
  return value
}

/** Runs `/usage` as that account; only the numbers come back, never the stream. */
function usageReport(bin: string, accountId: string | null): Promise<{ answered: boolean; limits: PlanLimit[] | null }> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...envFor('claude', accountId) }
  for (const k of INHERITED_SESSION_VARS) delete env[k]
  const args = [
    '-p', '/usage',
    '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence',
    // Nothing of the person's or a project's: no hooks, no MCP servers.
    '--strict-mcp-config',
    '--setting-sources', '',
  ]
  return new Promise((resolve) => {
    let buf = ''
    let answered = false
    let found: PlanLimit[] | null = null
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ answered, limits: found })
    }
    let child: ReturnType<typeof spawn>
    try {
      mkdirSync(ACCOUNTS_DIR(), { recursive: true })
      child = spawn(bin, args, { cwd: ACCOUNTS_DIR(), env, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch {
      done()
      return
    }
    timer = setTimeout(() => {
      child.kill('SIGTERM')
      done()
    }, READ_TIMEOUT_MS)
    const line = (l: string) => {
      if (!l.trim()) return
      let o: Record<string, unknown>
      try {
        o = JSON.parse(l) as Record<string, unknown>
      } catch {
        return
      }
      if (o.type === 'result') answered = true
      const report = o.usage_report as { rate_limits?: { limits?: unknown[] } | null } | undefined
      if (o.type === 'assistant' && report) {
        answered = true
        const raw = report.rate_limits?.limits
        if (Array.isArray(raw)) found = raw.map(toLimit).filter((x): x is PlanLimit => !!x)
      }
    }
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (d: string) => {
      buf += d
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        line(buf.slice(0, i))
        buf = buf.slice(i + 1)
      }
    })
    child.on('error', done)
    child.on('close', () => {
      line(buf)
      done()
    })
  })
}

function toLimit(raw: unknown): PlanLimit | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as { kind?: unknown; percent?: unknown; resets_at?: unknown; scope?: { model?: { display_name?: unknown }; surface?: { display_name?: unknown } } | null }
  const kind = typeof r.kind === 'string' ? r.kind : ''
  const percent = typeof r.percent === 'number' ? Math.max(0, Math.min(100, r.percent)) : null
  if (!kind || percent === null) return null
  const at = typeof r.resets_at === 'string' ? Date.parse(r.resets_at) : typeof r.resets_at === 'number' ? r.resets_at : NaN
  return { kind, label: labelOf(kind, r.scope), percent, resetsAt: Number.isFinite(at) ? at : null }
}

function labelOf(kind: string, scope: { model?: { display_name?: unknown }; surface?: { display_name?: unknown } } | null | undefined): string {
  if (kind === 'session') return '5-hour limit'
  if (kind === 'weekly_all') return 'Weekly · all models'
  const named = scope?.model?.display_name ?? scope?.surface?.display_name
  if (kind.startsWith('weekly') && typeof named === 'string') return 'Weekly · ' + named
  const words = kind.replace(/_/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}
