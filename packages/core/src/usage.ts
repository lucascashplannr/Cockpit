import { sep } from 'node:path'
import type { UsageConversation, UsageCount, UsageHour, UsageQuery, UsageSlice, UsageStats, UsageTotals } from '@cockpit/shared'
import { getDb } from './db.js'
import * as registry from './registry.js'

/**
 * The Usage sheet's numbers.
 *
 * Turns are read straight from `agent_turns`, which keeps every one. Tool
 * calls and acts live in the journal, which is pruned after a month (§13), so
 * `rollUp` folds them into `usage_hours` first; it runs before every prune and
 * before every read, and only ever reads what it has not read yet.
 */

const HOUR = 3_600_000

/** Too many to be worth a row each, and none of them is something done. */
const SKIPPED = ['runtime.log', 'core.reconciled', 'workspace.discovered']

/**
 * What counts as an act: something a person set off, one row per kind. Undo
 * is journalled under the agent and drafting under the system, but both are
 * a person's click.
 */
const ACTS = new Set([
  'git.applied',
  'git.message_drafted',
  'git.discarded',
  'git.conflict.resolved',
  'runtime.up',
  'command.run',
  'terminal.opened',
  'agent.reverted',
  'agent.forked',
  'agent.compacted',
  'agent.permission',
  // Not topic.opened / topic.deleted: git.applied names the same acts
  // (topic.open, topic.delete) and, unlike them, is never pruned.
  'topic.adopted',
  'topic.renamed',
  'docs.rejected',
  'project.repo_added',
])

/** A turn longer than this was left running, not worked on: it is not time spent. */
const TURN_CAP_MS = 4 * HOUR

interface SessionRow {
  id: string
  paths: string
  workspace_ids: string
  topic_id: string | null
  scope_kind: string | null
  scope_id: string | null
  title: string | null
  prompt: string | null
  hidden_at: number | null
  started_at: number
}

interface Session {
  id: string
  projectId: string
  topicId: string | null
  title: string
  removed: boolean
  startedAt: number
  firstPath: string
}

/** Who a session, a checkout or a folder belongs to, read once per call. */
function context() {
  const projects = registry.allProjects()
  const projectName = new Map(projects.map((p) => [p.id, p.name]))
  const roots = projects.map((p) => ({ id: p.id, root: p.root.replace(/[/\\]+$/, '') })).sort((a, b) => b.root.length - a.root.length)
  const projectOfPath = (path: string | null | undefined): string => {
    if (!path) return ''
    for (const r of roots) if (path === r.root || path.startsWith(r.root + sep)) return r.id
    return ''
  }

  const wsProject = new Map<string, string>()
  for (const w of registry.allWorkspaces()) wsProject.set(w.id, w.projectId)

  const rows = getDb()
    .prepare(
      `SELECT id, paths, workspace_ids, topic_id, scope_kind, scope_id, title, prompt, hidden_at, started_at
         FROM agent_sessions`,
    )
    .all() as SessionRow[]
  const sessions = new Map<string, Session>()
  for (const r of rows) {
    const paths = parseList(r.paths)
    const topicId = r.topic_id ?? (r.scope_kind === 'topic' ? r.scope_id : null)
    const topic = topicId ? registry.getTopic(topicId) : null
    const projectId =
      (r.scope_kind === 'project' && r.scope_id) || topic?.projectId || projectOfPath(paths[0]) || ''
    sessions.set(r.id, {
      id: r.id,
      projectId,
      topicId,
      title: (r.title || r.prompt || '').trim() || 'Untitled',
      removed: r.hidden_at != null,
      startedAt: Number(r.started_at),
      firstPath: paths[0] ?? '',
    })
    for (const ws of parseList(r.workspace_ids)) if (projectId && !wsProject.has(ws)) wsProject.set(ws, projectId)
  }

  return { projectName, projectOfPath, wsProject, sessions }
}

function parseList(json: string | null): string[] {
  try {
    const v = JSON.parse(json ?? '[]')
    return Array.isArray(v) ? v.map(String) : []
  } catch {
    return []
  }
}

/**
 * Fold whatever the journal holds past the mark into `usage_hours`. Cheap when
 * there is nothing new; the first run reads the whole journal once.
 */
export function rollUp(): number {
  const d = getDb()
  const mark = (d.prepare('SELECT seq FROM usage_mark WHERE id = 1').get() as { seq: number } | undefined)?.seq ?? 0
  const read = d.prepare(
    `SELECT seq, ts, type, project_id, workspace_id,
            json_extract(actor, '$.kind') AS ak,
            json_extract(actor, '$.sessionId') AS sid,
            CASE WHEN type IN ('agent.tool_use', 'agent.tool_result') THEN json_extract(payload, '$.tool') END AS tool,
            CASE WHEN type = 'agent.tool_result' THEN json_extract(payload, '$.isError') END AS iserr,
            CASE WHEN type = 'git.applied' THEN json_extract(payload, '$.operation') END AS op,
            CASE WHEN type = 'agent.permission' THEN json_extract(payload, '$.sessionId') END AS psid,
            CASE WHEN workspace_id IS NULL AND project_id IS NULL THEN json_extract(payload, '$.cwd') END AS cwd
       FROM events
      WHERE seq > ? AND type NOT IN (${SKIPPED.map(() => '?').join(',')})
      ORDER BY seq LIMIT 5000`,
  )
  const write = d.prepare(
    `INSERT INTO usage_hours (hour, owner, kind, name, actor, n, err) VALUES (?,?,?,?,?,?,?)
     ON CONFLICT (hour, owner, kind, name, actor) DO UPDATE SET n = n + excluded.n, err = err + excluded.err`,
  )
  const setMark = d.prepare('INSERT INTO usage_mark (id, seq) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET seq = excluded.seq')

  let at = mark
  let total = 0
  for (;;) {
    const batch = read.all(at, ...SKIPPED) as {
      seq: number; ts: number; type: string; project_id: string | null; workspace_id: string | null
      ak: string | null; sid: string | null; tool: string | null; iserr: number | null; op: string | null
      psid: string | null; cwd: string | null
    }[]
    if (!batch.length) break
    const acc = new Map<string, { k: [number, string, string, string, string]; n: number; err: number }>()
    for (const e of batch) {
      const sid = e.sid ?? e.psid
      const owner = sid
        ? 's:' + sid
        : e.workspace_id
          ? 'w:' + e.workspace_id
          : e.project_id
            ? 'p:' + e.project_id
            : e.cwd
              ? 'd:' + e.cwd
              : ''
      const hour = Math.floor(e.ts / HOUR) * HOUR
      const actor = e.ak ?? 'system'
      let kind = 'event'
      let name = e.type
      let n = 1
      let err = 0
      if (e.type === 'agent.tool_use') {
        kind = 'tool'
        name = e.tool ?? 'unknown'
      } else if (e.type === 'agent.tool_result') {
        // The call was counted when it was made; the result only says how it went.
        kind = 'tool'
        name = e.tool ?? 'unknown'
        n = 0
        err = e.iserr ? 1 : 0
        if (!err) continue
      } else if (e.type === 'git.applied' && e.op) {
        name = 'git:' + e.op
      }
      const key = [hour, owner, kind, name, actor].join('\u0000')
      const row = acc.get(key)
      if (row) {
        row.n += n
        row.err += err
      } else acc.set(key, { k: [hour, owner, kind, name, actor], n, err })
    }
    at = batch[batch.length - 1]!.seq
    total += batch.length
    d.transaction(() => {
      for (const r of acc.values()) write.run(...r.k, r.n, r.err)
      setMark.run(at)
    })()
  }
  return total
}

interface TurnRow {
  session_id: string
  started_at: number
  ended_at: number | null
  status: string
  output_tokens: number
  input_tokens: number
  cache_read: number
  cache_creation: number
  cost_usd: number
  model: string
  attachments: number
  undone: number
}

function topicNames(): Map<string, string> {
  // A deleted topic leaves the table; the journal remembers what it was called
  // for as long as it keeps the event.
  const names = new Map<string, string>()
  const rows = getDb()
    .prepare(
      `SELECT json_extract(payload, '$.topicId') AS id, json_extract(payload, '$.name') AS name
         FROM events WHERE type IN ('topic.opened', 'topic.adopted', 'topic.renamed', 'topic.deleted') ORDER BY seq`,
    )
    .all() as { id: string | null; name: string | null }[]
  for (const r of rows) if (r.id && r.name) names.set(r.id, r.name)
  return names
}

export function stats(q: UsageQuery = {}): UsageStats {
  rollUp()
  const d = getDb()
  const ctx = context()
  const to = q.to ?? Date.now()
  const first = d.prepare('SELECT MIN(started_at) AS t FROM agent_turns').get() as { t: number | null }
  const firstTurnAt = first.t == null ? null : Number(first.t)
  const from = q.from ?? firstTurnAt ?? to
  const only = q.projectId ?? null

  const turns = (
    d
      .prepare(
        `SELECT session_id, started_at, ended_at, status, output_tokens, input_tokens, cache_read, cache_creation,
                cost_usd, model, COALESCE(json_array_length(attachments), 0) AS attachments,
                (undone_by IS NOT NULL) AS undone
           FROM agent_turns WHERE started_at >= ? AND started_at < ?`,
      )
      .all(from, to) as TurnRow[]
  ).filter((t) => !only || ctx.sessions.get(t.session_id)?.projectId === only)

  const named = topicNames()
  const topicName = (s: Session): string => {
    const id = s.topicId!
    const live = registry.getTopic(id)
    if (live) return live.name
    if (named.has(id)) return named.get(id)!
    // Last resort: the folder it ran in, `<root>/worktrees/<slug>/…`.
    const m = /[/\\]worktrees[/\\]([^/\\]+)/.exec(s.firstPath)
    return m?.[1] ? m[1].replace(/-/g, ' ') : 'Removed topic'
  }

  const hours = new Map<number, UsageHour>()
  const hourAt = (t: number): UsageHour => {
    const h = Math.floor(t / HOUR) * HOUR
    let row = hours.get(h)
    if (!row) {
      row = { t: h, turns: 0, conversations: 0, output: 0, input: 0, costUsd: 0, agentMs: 0, tools: 0, acts: 0 }
      hours.set(h, row)
    }
    return row
  }

  const totals: UsageTotals = {
    conversations: 0, turns: 0, failedTurns: 0, undoneTurns: 0, output: 0, inputFresh: 0, cacheRead: 0,
    cacheCreation: 0, costUsd: 0, agentMs: 0, longestTurnMs: 0, attachments: 0, tools: 0, toolErrors: 0, acts: 0,
    activeDays: 0,
  }
  const bySlice = (m: Map<string, UsageSlice & { ids: Set<string> }>, id: string, name: string, project?: string) => {
    let s = m.get(id)
    if (!s) {
      s = { id, name, ...(project !== undefined ? { project } : {}), conversations: 0, turns: 0, output: 0, costUsd: 0, agentMs: 0, ids: new Set() }
      m.set(id, s)
    }
    return s
  }
  const projects = new Map<string, UsageSlice & { ids: Set<string> }>()
  const topics = new Map<string, UsageSlice & { ids: Set<string> }>()
  const models = new Map<string, UsageSlice & { ids: Set<string> }>()
  const convs = new Map<string, UsageConversation>()
  const days = new Set<string>()

  for (const t of turns) {
    const s = ctx.sessions.get(t.session_id)
    const started = Number(t.started_at)
    const ms = t.ended_at != null ? Math.min(TURN_CAP_MS, Math.max(0, Number(t.ended_at) - started)) : 0
    const input = Number(t.input_tokens) + Number(t.cache_read) + Number(t.cache_creation)
    const cost = Number(t.cost_usd) || 0
    const out = Number(t.output_tokens) || 0

    totals.turns++
    if (t.status === 'failed') totals.failedTurns++
    if (t.undone) totals.undoneTurns++
    totals.output += out
    totals.inputFresh += Number(t.input_tokens)
    totals.cacheRead += Number(t.cache_read)
    totals.cacheCreation += Number(t.cache_creation)
    totals.costUsd += cost
    totals.agentMs += ms
    totals.longestTurnMs = Math.max(totals.longestTurnMs, ms)
    totals.attachments += Number(t.attachments)
    // A day in the machine's own zone; the window buckets its charts the same way.
    const day = new Date(started)
    days.add(day.getFullYear() + '-' + day.getMonth() + '-' + day.getDate())

    const h = hourAt(started)
    h.turns++
    h.output += out
    h.input += input
    h.costUsd += cost
    h.agentMs += ms

    const add = (slice: UsageSlice & { ids: Set<string> }) => {
      slice.turns++
      slice.output += out
      slice.costUsd += cost
      slice.agentMs += ms
      if (!slice.ids.has(t.session_id)) {
        slice.ids.add(t.session_id)
        slice.conversations++
      }
    }
    const pid = s?.projectId ?? ''
    add(bySlice(projects, pid, ctx.projectName.get(pid) ?? (pid ? 'Removed project' : 'Elsewhere')))
    if (s?.topicId) add(bySlice(topics, s.topicId, topicName(s), ctx.projectName.get(pid) ?? ''))
    add(bySlice(models, t.model || '', t.model || 'Unknown'))

    let c = convs.get(t.session_id)
    if (!c) {
      c = {
        id: t.session_id,
        title: s?.title ?? 'Untitled',
        project: ctx.projectName.get(pid) ?? '',
        topic: s?.topicId ? topicName(s) : null,
        turns: 0, output: 0, costUsd: 0, agentMs: 0,
        startedAt: s?.startedAt ?? started,
        lastAt: started,
        removed: s?.removed ?? false,
      }
      convs.set(t.session_id, c)
    }
    c.turns++
    c.output += out
    c.costUsd += cost
    c.agentMs += ms
    c.lastAt = Math.max(c.lastAt, started)
  }
  totals.conversations = convs.size
  totals.activeDays = days.size

  // Conversations started, on the hour they started.
  for (const s of ctx.sessions.values()) {
    if (s.startedAt < from || s.startedAt >= to) continue
    if (only && s.projectId !== only) continue
    if (!convs.has(s.id)) continue
    hourAt(s.startedAt).conversations++
  }

  // The rolled-up journal.
  const rolled = d
    .prepare(
      `SELECT hour, owner, kind, name, actor, n, err FROM usage_hours WHERE hour >= ? AND hour < ?`,
    )
    .all(Math.floor(from / HOUR) * HOUR, to) as {
    hour: number; owner: string; kind: string; name: string; actor: string; n: number; err: number
  }[]
  const tools = new Map<string, UsageCount>()
  const acts = new Map<string, UsageCount>()
  const ownerProject = (owner: string): string => {
    const id = owner.slice(2)
    switch (owner[0]) {
      case 's': return ctx.sessions.get(id)?.projectId ?? ''
      case 'w': return ctx.wsProject.get(id) ?? ''
      case 'p': return id
      case 'd': return ctx.projectOfPath(id)
      default: return ''
    }
  }
  for (const r of rolled) {
    if (only && ownerProject(r.owner) !== only) continue
    if (r.kind === 'tool') {
      const c = tools.get(r.name) ?? { name: r.name, count: 0, errors: 0 }
      c.count += r.n
      c.errors = (c.errors ?? 0) + r.err
      tools.set(r.name, c)
      totals.tools += r.n
      totals.toolErrors += r.err
      hourAt(r.hour).tools += r.n
      continue
    }
    const base = r.name.startsWith('git:') ? 'git.applied' : r.name
    if (!ACTS.has(base)) continue
    // An answer to a question is not the same act as approving a command, but
    // the journal does not say which; both are a person unblocking the agent.
    const c = acts.get(r.name) ?? { name: r.name, count: 0 }
    c.count += r.n
    acts.set(r.name, c)
    totals.acts += r.n
    hourAt(r.hour).acts += r.n
  }
  const since = d.prepare('SELECT MIN(hour) AS h FROM usage_hours').get() as { h: number | null }

  const strip = (m: Map<string, UsageSlice & { ids: Set<string> }>): UsageSlice[] =>
    [...m.values()].map(({ ids: _ids, ...s }) => s).sort((a, b) => b.costUsd - a.costUsd || b.turns - a.turns)
  const desc = (a: UsageCount, b: UsageCount) => b.count - a.count

  return {
    from,
    to,
    firstTurnAt,
    countsSince: since.h == null ? null : Number(since.h),
    totals,
    hours: [...hours.values()].sort((a, b) => a.t - b.t),
    projects: strip(projects),
    topics: strip(topics).slice(0, 15),
    models: strip(models),
    tools: [...tools.values()].sort(desc),
    acts: [...acts.values()].sort(desc),
    conversations: [...convs.values()].sort((a, b) => b.costUsd - a.costUsd || b.turns - a.turns).slice(0, 20),
  }
}
