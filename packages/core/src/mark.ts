import type { ConversationMark, ConversationMarkKind } from '@cockpit/shared'
import { loadConfig } from './config.js'
import { getDb } from './db.js'

/**
 * Where a person says something stands, and why: a conversation from its tab,
 * a topic from its header, a repository from its row. One shape, one reading,
 * one cleaning for all three. The statuses themselves are a list in Settings.
 */
function known(kind: unknown): kind is ConversationMarkKind {
  return typeof kind === 'string' && loadConfig().statuses.some((s) => s.id === kind)
}

/** A stored mark, or null for none, for a broken one, and for one that says nothing. */
export function readMark(raw: unknown): ConversationMark | null {
  if (typeof raw !== 'string' || !raw) return null
  try {
    const m = JSON.parse(raw) as Partial<ConversationMark>
    const kind = known(m.kind) ? m.kind : null
    const note = typeof m.note === 'string' ? m.note : ''
    if (!kind && !note) return null
    return { kind, note, at: Number(m.at) || 0 }
  } catch {
    return null
  }
}

/** What the window sent, made into a mark: neither a kind nor a note is no mark at all. */
export function cleanMark(input: { kind: ConversationMarkKind | null; note: string } | null): ConversationMark | null {
  const kind = input && known(input.kind) ? input.kind : null
  const note = (input?.note ?? '').replace(/[ \t]+\n/g, '\n').trim().slice(0, 500)
  return kind || note ? { kind, note, at: Date.now() } : null
}

/**
 * Statuses taken out of the list, taken off everything that had them: the
 * note beside one stays, a mark that was only the status goes. Written back
 * rather than only read past, so a status made later under the same id does
 * not bring the old ones back. Answers how many marks changed.
 */
export function dropKinds(ids: string[]): number {
  if (!ids.length) return 0
  const gone = new Set(ids)
  const d = getDb()
  let changed = 0
  for (const table of ['agent_sessions', 'topics', 'repo_marks']) {
    const rows = d.prepare(`SELECT rowid AS r, mark FROM ${table} WHERE mark IS NOT NULL`).all() as { r: number; mark: string }[]
    for (const row of rows) {
      let m: Partial<ConversationMark>
      try {
        m = JSON.parse(row.mark) as Partial<ConversationMark>
      } catch {
        continue
      }
      if (typeof m.kind !== 'string' || !gone.has(m.kind)) continue
      const note = typeof m.note === 'string' ? m.note : ''
      const next = note ? JSON.stringify({ kind: null, note, at: Number(m.at) || 0 }) : null
      if (next) d.prepare(`UPDATE ${table} SET mark = ? WHERE rowid = ?`).run(next, row.r)
      else if (table === 'repo_marks') d.prepare('DELETE FROM repo_marks WHERE rowid = ?').run(row.r)
      else d.prepare(`UPDATE ${table} SET mark = NULL WHERE rowid = ?`).run(row.r)
      changed++
    }
  }
  return changed
}
