import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ConversationCompaction } from '@cockpit/shared'

/**
 * Where the claude engine keeps its transcripts, and what core reads back out
 * of them: the running cost, and the summaries.
 */

export function engineProjectsDir(): string {
  return join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects')
}

/**
 * The engine files a transcript under its working directory, spelled with
 * every character that is not a letter or a digit as `-`. `--resume` looks
 * only there.
 */
export function engineDirFor(cwd: string): string {
  return join(engineProjectsDir(), resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-'))
}

/** Enough tail to hold the last few process exits of any transcript seen so far. */
const TAIL = 4 * 1024 * 1024

/**
 * §16 — the running cost a resumed process starts from.
 *
 * Each process writes a `cost-state` line into its transcript as it ends, and
 * `--resume` (forks too) puts the last one back: the first `total_cost_usd`
 * the new process reports is that total plus its own turn. Taken as the turn's
 * cost, every earlier turn was paid for again. 0 when there is no transcript
 * or no line, which is also what the engine restores then.
 */
export function restoredCost(cwd: string, engineSessionId: string): number {
  let fd: number
  try {
    fd = openSync(join(engineDirFor(cwd), engineSessionId + '.jsonl'), 'r')
  } catch {
    return 0
  }
  try {
    const size = fstatSync(fd).size
    // The line is written last, so the tail nearly always has it; a whole
    // read only when it does not.
    for (const span of size > TAIL ? [TAIL, size] : [size]) {
      const buf = Buffer.alloc(span)
      readSync(fd, buf, 0, span, size - span)
      const found = lastCostState(buf.toString('utf8'), engineSessionId)
      if (found !== null) return found
    }
    return 0
  } catch {
    return 0
  } finally {
    closeSync(fd)
  }
}

function lastCostState(text: string, sessionId: string): number | null {
  let end = text.length
  while (end > 0) {
    const at = text.lastIndexOf('"type":"cost-state"', end)
    if (at < 0) return null
    const start = text.lastIndexOf('\n', at) + 1
    const stop = text.indexOf('\n', at)
    try {
      const o = JSON.parse(text.slice(start, stop < 0 ? undefined : stop)) as { sessionId?: string; totalCostUSD?: unknown }
      if (o.sessionId === sessionId && typeof o.totalCostUSD === 'number' && Number.isFinite(o.totalCostUSD)) {
        return o.totalCostUSD
      }
    } catch {
      // A torn first line of the tail: keep looking further back.
    }
    end = start - 1
  }
  return null
}

/* ── summaries (§6) ──────────────────────────────────────────────────────
 *
 * When the engine compacts, it writes a boundary into the transcript, then the
 * summary as a message, and from then on reads only what follows, plus the few
 * last messages it kept word for word (`preserved`). The transcript is the one
 * place that holds every summary, those from before Cockpit showed them too.
 */

interface Line {
  type?: string
  subtype?: string
  uuid?: string
  parentUuid?: string | null
  isSidechain?: boolean
  isCompactSummary?: boolean
  timestamp?: string
  message?: { content?: unknown }
  compactMetadata?: {
    trigger?: string
    preTokens?: number
    preservedMessages?: { uuids?: string[]; allUuids?: string[] }
  }
}

const isBoundary = (o: Line | null): boolean => o?.type === 'system' && o.subtype === 'compact_boundary'

function preserved(o: Line): string[] {
  const p = o.compactMetadata?.preservedMessages
  return p?.allUuids ?? p?.uuids ?? []
}

function parsed(line: string): Line | null {
  try {
    return JSON.parse(line) as Line
  } catch {
    return null
  }
}

const transcriptFile = (cwd: string, id: string): string => join(engineDirFor(cwd), id + '.jsonl')

/** The summary itself, without what the engine wraps it in for the model. */
function summaryText(content: unknown): string {
  const raw =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((b) => (b as { text?: unknown }).text).filter((t) => typeof t === 'string').join('\n')
        : ''
  return raw
    .replace(/^This session is being continued from a previous conversation[^\n]*\n/, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/, '')
    .replace(/\n+If you need specific details from before compaction[\s\S]*$/, '')
    .replace(/^\s*Summary:\s*\n/m, '')
    .trim()
}

let lastRead: { key: string; value: ConversationCompaction[] } | null = null

/**
 * Every summary in a conversation's transcript, oldest first, with the one the
 * engine is working from marked `current`. `at` is where the next launch
 * resumes after an undo (`resumePoint`): a summary written after that point is
 * not one the engine will read.
 */
export async function compactionsIn(cwd: string, id: string, at?: string): Promise<ConversationCompaction[]> {
  const file = transcriptFile(cwd, id)
  const st = await stat(file).catch(() => null)
  if (!st) return []
  const key = [file, st.size, st.mtimeMs, at ?? ''].join('|')
  if (lastRead?.key === key) return lastRead.value
  const text = await readFile(file, 'utf8').catch(() => '')
  const value = text.includes('"isCompactSummary":true') ? readCompactions(text, at) : []
  lastRead = { key, value }
  return value
}

function readCompactions(text: string, at?: string): ConversationCompaction[] {
  const out: (ConversationCompaction & { uuid: string })[] = []
  const parent = new Map<string, string | null>()
  // A message kept word for word hangs, for the engine, under the summary it
  // was kept beside, though its line still names the message before it.
  const keptUnder = new Map<string, string>()
  let boundary: Line | null = null
  let tip: string | null = null
  for (const line of text.split('\n')) {
    const o = line ? parsed(line) : null
    if (!o?.uuid || o.isSidechain) continue
    parent.set(o.uuid, o.parentUuid ?? null)
    if (o.type === 'user' || o.type === 'assistant' || o.type === 'system') tip = o.uuid
    if (isBoundary(o)) boundary = o
    if (!o.isCompactSummary) continue
    for (const u of boundary ? preserved(boundary) : []) keptUnder.set(u, o.uuid)
    out.push({
      uuid: o.uuid,
      at: Date.parse(o.timestamp ?? '') || 0,
      text: summaryText(o.message?.content),
      before: Number(boundary?.compactMetadata?.preTokens ?? 0),
      current: false,
    })
    boundary = null
  }
  const byId = new Map(out.map((c) => [c.uuid, c]))
  const seen = new Set<string>()
  for (let u: string | null = at ?? tip; u && !seen.has(u); u = keptUnder.get(u) ?? parent.get(u) ?? null) {
    seen.add(u)
    const hit = byId.get(u)
    if (!hit) continue
    hit.current = true
    break
  }
  return out.map(({ uuid: _, ...c }) => c)
}

/**
 * §16 — a transcript the engine can be resumed in at `at`.
 *
 * Resuming, the engine reads only what follows the last summary, so a message
 * from before one is "not found" and the launch fails: an undo or a fork past
 * a summary had nowhere to go. Such a point gets a copy of the transcript that
 * stops before that summary, under a new id, which is the conversation as it
 * was then, whole. Null when the transcript can be used as it is.
 */
export async function rewound(cwd: string, id: string, at: string): Promise<string | null> {
  const text = await readFile(transcriptFile(cwd, id), 'utf8').catch(() => '')
  if (!text.includes('"compact_boundary"')) return null
  const lines = text.split('\n')
  let from = -1
  let after: { i: number; keeps: boolean }[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const names = line.includes(at)
    if (!names && !line.includes('"compact_boundary"')) continue
    const o = parsed(line)
    if (names && o?.uuid === at) {
      from = i
      after = []
    } else if (isBoundary(o)) after.push({ i, keeps: preserved(o!).includes(at) })
  }
  if (from < 0 || !after.length) return null
  // The latest summary that kept the message is still a place to resume; what
  // has to go is the one after it. None kept it: the first one goes.
  let k = after.length - 1
  while (k >= 0 && !after[k]!.keeps) k--
  if (k === after.length - 1) return null
  const cut = lines.slice(0, after[k + 1]!.i)
  const next = randomUUID()
  await writeFile(
    transcriptFile(cwd, next),
    cut.join('\n').replaceAll('"sessionId":"' + id + '"', '"sessionId":"' + next + '"') + '\n',
    { mode: 0o600 },
  )
  return next
}
