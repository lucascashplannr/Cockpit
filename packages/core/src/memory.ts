import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  CALLS_SECTION, MEMORY_NEW, MEMORY_OFF, MEMORY_SECTIONS, OPEN_QUESTIONS_SECTION, PAST_SECTION, PROJECT_MEMORY, RULED_OUT_SECTION, STATE_SECTION, canonicalSection,
  conversationRef, englishMemory, hasMemoryEntries, memorySignature, memoryTemplate, shapedMemory, signatureAlone,
  slugify, splitSignature, topicMemoryId,
} from '@cockpit/shared'
import type { MemoryKind } from '@cockpit/shared'
import type { Actor, Conversation, ErasedMemory, MemoryDoc, MemorySummary } from '@cockpit/shared'
import { allTopics, allWorkspaces, getProject, getTopic, getWorkspace, requireWorkspace, topicMemoryFile } from './registry.js'
import { append } from './journal.js'
import { getDb } from './db.js'
import { moveToTrash } from './files.js'
import { COCKPIT_HOME } from './config.js'

/**
 * §6 — three distinct layers, and conflating them is the mistake to avoid:
 *   memory.md       durable, hand-editable, read by agents
 *   journal         automatic, append-only (lives in SQLite, see journal.ts)
 *   conversations   disposable, resumable (agent_sessions in SQLite, agents.ts)
 *
 * The point of the separation: clearing a session becomes free.
 * §15 — memory is versioned, so a colleague can pick up a topic and
 * understand the decisions already made.
 */

export const SECTIONS = MEMORY_SECTIONS

/**
 * §6 — where the memories live, and which one a conversation uses.
 *
 * A project has as many memories as the work in it: one per piece of work,
 * named after the conversation that started writing it, kept until a person
 * erases it or it empties into the docs. A conversation is pointed at one of
 * them when it starts — a new one, an existing one, or none — and a `/next`
 * hands the next conversation the same one. A topic keeps its own, as ever.
 *
 * Ids, as stored on the conversation:
 *   `topic:<id>`  the topic's memory (registry.topicMemoryFile)
 *   `project`     the project's single memory from before there were several
 *   anything else a named memory: `<project>/.cockpit/memories/<id>.md`
 *   `new` / `off` no file — yet, or at all
 */
export interface MemoryHome {
  id: string
  file: string
  /** Its name: the topic's, the project's, or the one it was given. */
  label: string
  kind: MemoryKind
  /** The checkout whose id the journal files the writes under. */
  workspaceId: string | null
}

function memoriesDir(projectRoot: string): string {
  return join(projectRoot, '.cockpit', 'memories')
}

export function homeFor(projectId: string, memoryId: string, workspaceId: string | null = null): MemoryHome | null {
  if (memoryId === MEMORY_OFF || memoryId === MEMORY_NEW) return null
  const project = getProject(projectId)
  if (memoryId.startsWith('topic:')) {
    const topic = getTopic(memoryId.slice(6))
    if (!topic) return null
    return { id: memoryId, file: topicMemoryFile(topic), label: topic.name, kind: 'topic', workspaceId }
  }
  if (memoryId.startsWith('group:')) {
    // §4 — kept as a topic keeps its own: in the group's folder, always there,
    // with a goal. The topic's kind, because it behaves as one in every way.
    const group = getWorkspace(memoryId.slice(6))
    if (!group || group.kind !== 'group' || group.topicId) return null
    return { id: memoryId, file: join(group.path, '.cockpit', 'memory.md'), label: group.name, kind: 'topic', workspaceId }
  }
  if (!project) return null
  if (memoryId === PROJECT_MEMORY) {
    return { id: memoryId, file: join(project.root, '.cockpit', 'memory.md'), label: project.name, kind: 'project', workspaceId }
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(memoryId)) return null
  const file = join(memoriesDir(project.root), memoryId + '.md')
  return { id: memoryId, file, label: nameIn(file) ?? memoryId, kind: 'named', workspaceId }
}

/** A conversation's memory, or null when it has none — off, or not yet written. */
export function homeOf(c: Pick<Conversation, 'memory' | 'workspaceIds'>): MemoryHome | null {
  const ws = c.workspaceIds.map((id) => getWorkspace(id)).find((w) => !!w) ?? null
  if (!ws) return null
  return homeFor(ws.projectId, c.memory, ws.id)
}

/** The first `# ` line: a named memory is called what its file says. */
function nameIn(file: string): string | null {
  try {
    const first = readFileSync(file, 'utf8').split('\n').find((l) => /^#\s+/.test(l))
    return first ? first.replace(/^#\s+/, '').trim() || null : null
  } catch {
    return null
  }
}

/**
 * A new memory, named after the work it is for — the conversation's title —
 * and created the moment something is first written into it: until then there
 * is nothing to keep.
 */
export function createNamed(projectId: string, name: string): string {
  const project = getProject(projectId)
  if (!project) throw new Error('unknown project: ' + projectId)
  const dir = memoriesDir(project.root)
  mkdirSync(dir, { recursive: true })
  const base = slugify(name).slice(0, 48).replace(/-+$/, '') || 'memory'
  let id = base
  for (let n = 2; existsSync(join(dir, id + '.md')); n++) id = base + '-' + n
  writeFileSync(join(dir, id + '.md'), memoryTemplate('named', name.trim().slice(0, 80) || id), 'utf8')
  append({ type: 'memory.written', projectId, payload: { created: id, name } })
  return id
}

/**
 * A named memory's heading swapped, only while it still reads `from` — the
 * name it was given when it had nothing better. A name a person typed stays.
 */
export function retitle(projectId: string, memoryId: string, from: string, to: string): void {
  const home = homeFor(projectId, memoryId)
  if (!home || home.kind !== 'named' || !existsSync(home.file)) return
  const was = from.trim().slice(0, 80)
  const content = readFileSync(home.file, 'utf8')
  const lines = content.split('\n')
  const i = lines.findIndex((l) => /^#\s+/.test(l))
  if (i === -1 || lines[i]!.replace(/^#\s+/, '').trim() !== was) return
  lines[i] = '# ' + to.trim()
  writeFileSync(home.file, lines.join('\n'), 'utf8')
  append({ type: 'memory.written', projectId, payload: { renamed: memoryId, name: to } })
}

/**
 * Every memory a conversation in this project can be pointed at, most recently
 * written first: the named ones, the project's old single one while it has
 * anything in it, and the topics' — a topic's memory is where its work was
 * written down, and continuing it from the main checkout is ordinary.
 */
export function list(projectId: string): MemorySummary[] {
  const project = getProject(projectId)
  if (!project) return []
  const out: MemorySummary[] = []
  const add = (home: MemoryHome | null) => {
    if (!home || !existsSync(home.file)) return
    const content = contentAt(home.file, home.kind) ?? ''
    const entries = content.split('\n').filter((l) => /^\s*[-*+]\s+/.test(l)).length
    if (home.kind !== 'named' && !entries) return
    out.push({ id: home.id, name: home.label, kind: home.kind, entries, updatedAt: statSync(home.file).mtimeMs })
  }
  try {
    for (const f of readdirSync(memoriesDir(project.root))) {
      if (f.endsWith('.md')) add(homeFor(projectId, f.slice(0, -3)))
    }
  } catch {
    /* no named memory yet */
  }
  add(homeFor(projectId, PROJECT_MEMORY))
  for (const t of allTopics(projectId)) add(homeFor(projectId, topicMemoryId(t.id)))
  for (const g of allWorkspaces(projectId)) {
    if (g.kind === 'group' && !g.topicId && g.path !== project.root) add(homeFor(projectId, 'group:' + g.id))
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * The memory as the engine reads it, at the opening of a conversation's first
 * turn — and again on a relaunch whose context is not known to hold it already
 * (see `handedOver` in agents.ts; a known one is told only what was added).
 */
export function preamble(home: MemoryHome | null): string {
  if (!home) return ''
  const content = forEngine(contentAt(home.file, home.kind) ?? '')
  // Nothing but Past is nothing to hand over.
  if (!content || !hasMemoryEntries(content)) return ''
  return [
    '# Memory — ' + home.label,
    'Shared with every conversation pointed at this memory, in any repository, and with the one that',
    'picks up after this one is cleared. "' + CALLS_HEADING + '" are rules: keep to them, and ask before',
    'going against one. "' + RULED_OUT_SECTION + '" lists approaches already rejected for a reason: do not',
    're-propose them. "Contracts" is what other code relies on. "Open questions" are waiting on the person:',
    'ask them rather than guessing.',
    '',
    content,
  ].join('\n')
}

/**
 * The memory as an agent is handed it: what is written, without what is only
 * there for a person. A signature is who and when — the Memory tool shows it,
 * and the journal keeps it — and on every line of every preamble it cost more
 * than some entries (~550 tokens in one memory). The template's guidance says
 * what goes in a section, which the rules at launch already say; a section with
 * nothing else in it is left out whole, and so is Past — the history, there
 * for a person and for `memory_read`. The file is not touched.
 */
/**
 * "Your calls" is the window speaking to the person. Handed to the engine
 * under that name it reads as the agent's own; there it is the person's.
 */
export const CALLS_HEADING = "The person's calls"

/** The person's calls, as plain lines: what an edit is checked against (agents.ts). */
export function callsOf(content: string | null): string[] {
  if (!content) return []
  const out: string[] = []
  let section = ''
  for (const line of content.split('\n')) {
    const h = /^##\s+(.+?)\s*$/.exec(line)
    if (h) section = h[1]!
    else if (section === CALLS_SECTION && /^\s*[-*+]\s+\S/.test(line)) {
      out.push(splitSignature(line.replace(/^\s*[-*+]\s+/, '')).text.trim())
    }
  }
  return out
}

export function forEngine(content: string, past = false): string {
  const out: string[] = []
  let heading: string | null = null
  let skip = false
  for (const line of content.split('\n')) {
    const h = /^##\s+(.+?)\s*$/.exec(line)
    if (h) {
      heading = h[1] === CALLS_SECTION ? '## ' + CALLS_HEADING : line
      skip = !past && h[1] === PAST_SECTION
      continue
    }
    const t = line.trim()
    if (skip || /^_\(.*\)_$/.test(t)) continue
    if (heading !== null) {
      if (!t) continue
      if (out.length && out[out.length - 1]!.trim()) out.push('')
      out.push(heading, '')
      heading = null
    }
    out.push(splitSignature(line).text.trimEnd())
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** Anything written beyond the template — the shared test, under the core's name. */
export const hasEntries = hasMemoryEntries

/**
 * The file as it stands, or null — for the preamble and the live update.
 * Always in the current shape: a memory written by an earlier build, in French
 * or in the old order, reads as if it had been written today. Only headings
 * move; what is under them is untouched. The file itself catches up on the
 * next write.
 */
export function contentAt(file: string, kind: MemoryKind): string | null {
  try {
    return existsSync(file) ? shapedMemory(englishMemory(readFileSync(file, 'utf8')), kind) : null
  } catch {
    return null
  }
}

function parseSections(content: string): { title: string; body: string }[] {
  const out: { title: string; body: string }[] = []
  let current: { title: string; body: string } | null = null
  for (const line of content.split('\n')) {
    const m = /^##\s+(.+?)\s*$/.exec(line)
    if (m) {
      if (current) out.push(current)
      current = { title: m[1]!, body: '' }
    } else if (current) {
      current.body += (current.body ? '\n' : '') + line
    }
  }
  if (current) out.push(current)
  return out.map((s) => ({ title: s.title, body: s.body.trim() }))
}

/**
 * Which memory a request from the window means: the one it names, or, for a
 * checkout, the one it had before there were several — its topic's, else the
 * project's.
 */
export function homeAt(workspaceId: string, memoryId?: string): MemoryHome {
  const ws = requireWorkspace(workspaceId)
  const id = memoryId ?? (ws.topicId ? topicMemoryId(ws.topicId) : PROJECT_MEMORY)
  const home = homeFor(ws.projectId, id, ws.id)
  if (!home) throw new Error('no such memory: ' + id)
  return home
}

/**
 * The memory, as the Memory tool shows it. Never blank: one with nothing
 * written yet shows the empty form, which is also what says where things go.
 * The file itself is only written when something is.
 */
export function read(workspaceId: string, memoryId?: string): Omit<MemoryDoc, 'sources'> {
  const home = homeAt(workspaceId, memoryId)
  backfillRefs(home)
  const content =
    contentAt(home.file, home.kind) ?? memoryTemplate(home.kind, home.kind === 'project' ? undefined : home.label)
  return {
    id: home.id,
    name: home.label,
    kind: home.kind,
    path: home.file,
    content,
    sections: parseSections(content),
    updatedAt: existsSync(home.file) ? statSync(home.file).mtimeMs : null,
  }
}

/**
 * Notes signed before a signature named its conversation — `_(front, 30 Sep)_`
 * — given the name back, from the journal, which has always recorded which
 * conversation wrote each one. Written into the file, once: the reference
 * belongs in the memory, not in a lookup beside it. A note the journal cannot
 * place (written by hand, edited since, rotated out) is left as it is.
 *
 * The file keeps its modified time: nothing anyone wrote has changed.
 */
function backfillRefs(home: MemoryHome): void {
  let raw: string
  try {
    raw = readFileSync(home.file, 'utf8')
  } catch {
    return
  }
  const lines = raw.split('\n')
  const bare = (l: string): boolean => {
    const s = splitSignature(l).signed ?? signatureAlone(l)
    return !!s && !s.ref
  }
  if (!lines.some(bare)) return

  const rows = getDb()
    .prepare(
      `SELECT ts, actor, payload FROM events
        WHERE type IN ('memory.promoted', 'memory.written') AND actor LIKE '%"kind":"agent"%'
        ORDER BY ts DESC LIMIT 5000`,
    )
    .all() as { ts: number; actor: string; payload: string }[]
  const events = rows.flatMap((r) => {
    try {
      const actor = JSON.parse(r.actor) as { sessionId?: string }
      const p = JSON.parse(r.payload) as { text?: string; section?: string; by?: string }
      return actor.sessionId ? [{ ts: r.ts, sessionId: actor.sessionId, ...p }] : []
    } catch {
      return []
    }
  })
  const key = (t: string): string => unsigned(oneLine(t)).toLowerCase().replace(/\s+/g, ' ').trim()
  const day = (ts: number): string => {
    const d = new Date(ts)
    return d.getDate() + ' ' + MONTHS[d.getMonth()]
  }

  let changed = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const alone = signatureAlone(line)
    if (alone && !alone.ref) {
      // The state is signed on a line of its own: the last state its signer set that day.
      const e = events.find((x) => x.section === STATE_SECTION && !x.text && x.by === alone.by && day(x.ts) === alone.date)
      if (e) {
        lines[i] = memorySignature(alone.by, alone.date, conversationRef(e.sessionId))
        changed = true
      }
      continue
    }
    const bullet = /^(\s*[-*+]\s+)(.*)$/.exec(line)
    if (!bullet) continue
    const { text, signed } = splitSignature(bullet[2]!)
    if (!signed || signed.ref) continue
    const want = key(text)
    // The journal keeps the first 500 characters of what was noted.
    const e = events.find((x) => {
      if (!x.text) return false
      const k = key(x.text)
      return k === want || (x.text.length >= 500 && want.startsWith(k))
    })
    if (!e) continue
    lines[i] = bullet[1] + text.trimEnd() + ' ' + memorySignature(signed.by, signed.date, conversationRef(e.sessionId))
    changed = true
  }
  if (!changed) return
  const { atime, mtime } = statSync(home.file)
  writeFileSync(home.file, lines.join('\n'), 'utf8')
  utimesSync(home.file, atime, mtime)
}

/* ── §16 — erased, and kept for a while ────────────────────────────────
 *
 * An erased memory leaves the project and waits in Cockpit's own folder, where
 * the Memory tool can list it and put it back. The system Trash could do
 * neither: nothing there says which file was a memory, or of which project.
 * Outside the project's tree on purpose — memories are versioned (§15), and a
 * bin beside them would be committed with them.
 *
 * `<home>/erased-memories/<project>/<when>.<id>.md`, the `:` of a topic's id
 * written `~`. After `ERASED_DAYS` one goes on to the Trash by itself.
 */
const ERASED_DAYS = 30

function erasedDir(projectId: string): string {
  return join(COCKPIT_HOME, 'erased-memories', projectId)
}

/** A rename where it can be one; the project may be on another volume than the home. */
function move(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true })
  try {
    renameSync(from, to)
  } catch {
    copyFileSync(from, to)
    unlinkSync(from)
  }
}

export function erased(projectId: string): ErasedMemory[] {
  let files: string[]
  try {
    files = readdirSync(erasedDir(projectId))
  } catch {
    return []
  }
  const out: ErasedMemory[] = []
  for (const f of files) {
    const m = /^(\d+)\.(.+)\.md$/.exec(f)
    if (!m) continue
    const id = m[2]!.replace('~', ':')
    const file = join(erasedDir(projectId), f)
    const kind: MemoryKind = id.startsWith('topic:') || id.startsWith('group:') ? 'topic' : id === PROJECT_MEMORY ? 'project' : 'named'
    const entries = (contentAt(file, kind) ?? '').split('\n').filter((l) => /^\s*[-*+]\s+/.test(l)).length
    const name =
      kind === 'project'
        ? (getProject(projectId)?.name ?? id)
        : ((id.startsWith('topic:') ? getTopic(id.slice(6))?.name : id.startsWith('group:') ? getWorkspace(id.slice(6))?.name : null) ??
          nameIn(file) ??
          id)
    out.push({ key: f.slice(0, -3), id, name, kind, entries, erasedAt: Number(m[1]) })
  }
  return out.sort((a, b) => b.erasedAt - a.erasedAt)
}

/** An erased one as it was, to be read — never written: it is not in the project any more. */
export function readErased(projectId: string, key: string): Omit<MemoryDoc, 'sources'> | null {
  const item = erased(projectId).find((e) => e.key === key)
  if (!item) return null
  const path = join(erasedDir(projectId), key + '.md')
  const content = contentAt(path, item.kind) ?? ''
  return { id: item.id, name: item.name, kind: item.kind, path, content, sections: parseSections(content), updatedAt: item.erasedAt }
}

/** Whether anything still goes by this id — there to be read, or erased and kept. */
export function known(projectId: string, memoryId: string): boolean {
  const home = homeFor(projectId, memoryId)
  return (!!home && existsSync(home.file)) || erased(projectId).some((e) => e.id === memoryId)
}

/**
 * Back where it was. A named one whose name was taken meanwhile comes back
 * beside it; a topic's or the project's has only the one place, and is not
 * put over notes written since.
 */
export function restore(projectId: string, key: string): { ok: true; memoryId: string } {
  const item = erased(projectId).find((e) => e.key === key)
  if (!item) throw new Error('that memory is no longer kept')
  let home = homeFor(projectId, item.id)
  if (!home) {
    throw new Error(item.id.startsWith('group:') ? 'its group is gone' : item.kind === 'topic' ? 'its topic is gone' : 'it has nowhere to go back to')
  }
  if (existsSync(home.file)) {
    if (item.kind === 'named') {
      for (let n = 2; existsSync(home.file); n++) home = homeFor(projectId, item.id + '-' + n)!
    } else if (hasMemoryEntries(readFileSync(home.file, 'utf8'))) {
      throw new Error('"' + home.label + '" has notes again — erase those first')
    }
  }
  move(join(erasedDir(projectId), key + '.md'), home.file)
  // Restored now, so it leads the list — where the eye is after asking for it.
  const now = new Date()
  utimesSync(home.file, now, now)
  append({ type: 'memory.written', projectId, payload: { restored: home.id } })
  return { ok: true, memoryId: home.id }
}

/** An erased one gone for good — to the Trash, as everything that leaves does (§16). Answers which memory it was. */
export async function purge(projectId: string, key: string): Promise<string | null> {
  const item = erased(projectId).find((e) => e.key === key)
  if (!item) return null
  await moveToTrash(join(erasedDir(projectId), key + '.md'))
  append({ type: 'memory.written', projectId, payload: { purged: item.id } })
  return item.id
}

/** The ones kept past their time, let go. Answers which memories they were. */
export async function expire(projectId: string): Promise<string[]> {
  const before = Date.now() - ERASED_DAYS * 86_400_000
  const out: string[] = []
  for (const e of erased(projectId)) {
    if (e.erasedAt >= before) continue
    const id = await purge(projectId, e.key).catch(() => null)
    if (id) out.push(id)
  }
  return out
}

/**
 * Erased by hand: out of the project and kept (see above), so it can be put
 * back. A topic's is re-created empty at once, so every topic keeps a memory;
 * a named one is simply gone, and a conversation still pointed at it starts
 * it again with its next note.
 */
export async function erase(workspaceId: string, memoryId?: string): Promise<{ ok: true; erased: boolean }> {
  const home = homeAt(workspaceId, memoryId)
  if (!existsSync(home.file)) return { ok: true, erased: false }
  const ws = requireWorkspace(workspaceId)
  move(home.file, join(erasedDir(ws.projectId), Date.now() + '.' + home.id.replace(':', '~') + '.md'))
  if (home.kind === 'topic') writeFileSync(home.file, memoryTemplate('topic', home.label), 'utf8')
  if (ws.topicId && home.kind === 'topic') ws.hasMemory = false
  append({ type: 'memory.written', workspaceId, payload: { erased: true, memory: home.id } })
  return { ok: true, erased: true }
}

export function write(workspaceId: string, content: string, memoryId?: string): void {
  const home = homeAt(workspaceId, memoryId)
  mkdirSync(dirname(home.file), { recursive: true })
  writeFileSync(home.file, content, 'utf8')
  append({ type: 'memory.written', workspaceId, payload: { bytes: content.length, memory: home.id } })
}

/**
 * §6 — "Promotion." Selecting a passage in a session and pushing it into the
 * memory. If writing the memory is a separate effort, it never gets written.
 */
export function promote(workspaceId: string, section: string, text: string, memoryId?: string): void {
  const doc = read(workspaceId, memoryId)
  write(workspaceId, withEntry(doc.content, canonicalSection(section), '- ' + oneLine(text)), memoryId)
  append({ type: 'memory.promoted', workspaceId, payload: { section, text: text.slice(0, 500) } })
}

/**
 * An agent's note, as it works. Filed under the section it names, signed with
 * where it came from — "the frontend" is what makes a note about an endpoint
 * readable to the agent on the backend — and journalled as the agent's, so the
 * memory keeps the same human/agent line the diff does (§12).
 *
 * Answers the line it wrote, so the conversation that wrote it can be told
 * apart from the others when their notes are passed on (see `newSince`).
 */
export function note(
  home: MemoryHome,
  section: string,
  text: string,
  by: string,
  actor: Actor,
  /** The conversation it came from, as `conversationRef` spells it — so the note can lead back. */
  ref: string | undefined,
  /**
   * An entry this one supersedes — an open question now answered, a contract
   * that changed. Matched on its words, signature aside; it goes, this comes.
   * Without it a memory only ever grows, and says two things about one fact.
   */
  replaces?: string,
): { entry: string; replaced: string | null; past: string | null } {
  let content = ensureAt(home)
  let replaced: string | null = null
  let past: string | null = null
  const words = unsigned(oneLine(text))
  if (replaces?.trim()) {
    const r = withoutEntry(content, replaces)
    content = r.content
    replaced = r.removed
    if (replaced) {
      past = pastLine(replaced, 'superseded ' + shortDate() + ' by: ' + clip(words, 120))
      content = withEntry(content, PAST_SECTION, past)
    }
  }
  const entry = '- ' + words + ' ' + memorySignature(by, shortDate(), ref)
  writeAt(home, withEntry(content, canonicalSection(section), entry))
  append({
    type: 'memory.promoted',
    actor,
    workspaceId: home.workspaceId,
    payload: { section: canonicalSection(section), text: text.slice(0, 500), by, ...(replaced ? { replaced } : {}) },
  })
  return { entry, replaced, past }
}

/**
 * Entries gone from the memory — the Document step's pruning, once a person
 * has accepted it: what the docs now say, the memory no longer has to. Exact
 * lines only; an entry rewritten since the proposal is left where it is.
 */
export function forget(home: MemoryHome, lines: string[], actor: Actor): number {
  const content = contentAt(home.file, home.kind)
  if (!content) return 0
  const drop = new Set(lines)
  const kept = content.split('\n').filter((l) => !drop.has(l))
  const removed = content.split('\n').length - kept.length
  if (!removed) return 0
  writeAt(home, kept.join('\n'))
  append({ type: 'memory.written', actor, workspaceId: home.workspaceId, payload: { forgot: removed } })
  return removed
}

/**
 * An entry an agent says is no longer true — superseded, done with, or now in
 * the code — moved to Past with why, never deleted: what was tried and why the
 * work switched is worth keeping, only not in every preamble. Matched the way
 * `replaces` is, on its words, signature aside. Answers the line as it now
 * reads in Past, or null when nothing matched.
 */
export function outdateEntry(home: MemoryHome, words: string, why: string, actor: Actor): string | null {
  const content = contentAt(home.file, home.kind)
  if (!content) return null
  const r = withoutEntry(content, words)
  if (!r.removed) return null
  const past = pastLine(r.removed, 'outdated ' + shortDate() + ': ' + unsigned(oneLine(why)))
  writeAt(home, withEntry(r.content, PAST_SECTION, past))
  append({
    type: 'memory.written',
    actor,
    workspaceId: home.workspaceId,
    payload: { section: PAST_SECTION, text: r.removed.slice(0, 500), why: why.slice(0, 500) },
  })
  return past
}

/**
 * An entry as Past keeps it: its words, what happened to it and when, and the
 * signature it had — who wrote it and in which conversation, which is the
 * part of the history the journal alone would not show at a glance.
 */
function pastLine(entry: string, what: string): string {
  const { text, signed } = splitSignature(entry.replace(/^\s*[-*+]\s+/, ''))
  const sig = signed ? ' ' + memorySignature(signed.by, signed.date, signed.ref ?? undefined) : ''
  return '- ' + text.trimEnd().replace(/[.;]$/, '') + ' — ' + what + sig
}

function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s
}

/**
 * The first `- ` entry whose words contain `words`, taken out. Never one from
 * Past: what is there is already history, and matching it would only move it
 * to the end of itself.
 */
export function withoutEntry(content: string, words: string): { content: string; removed: string | null } {
  const key = (s: string) => unsigned(s.replace(/^\s*[-*+]\s+/, '')).toLowerCase().replace(/\s+/g, ' ').trim()
  const want = key(words)
  const lines = content.split('\n')
  let section = ''
  const i = lines.findIndex((l) => {
    const h = /^##\s+(.+?)\s*$/.exec(l)
    if (h) section = h[1]!
    return section !== PAST_SECTION && /^\s*[-*+]\s+/.test(l) && (key(l) === want || key(l).includes(want))
  })
  if (i === -1 || !want) return { content, removed: null }
  const [removed] = lines.splice(i, 1)
  return { content: lines.join('\n'), removed: removed ?? null }
}

/**
 * "Où on en est" is the one section that is replaced rather than added to:
 * a state is true once, and a list of every state it has been in is a log —
 * which is the journal's job, and would grow the preamble without end.
 */
export function setState(home: MemoryHome, text: string, by: string, actor: Actor, ref?: string): string[] {
  const content = ensureAt(home)
  const body = unsigned(text.trim()) + '\n\n' + memorySignature(by, shortDate(), ref)
  writeAt(home, withSection(content, STATE_SECTION, body))
  append({ type: 'memory.written', actor, workspaceId: home.workspaceId, payload: { section: STATE_SECTION, by } })
  return body.split('\n').filter((l) => l.trim())
}

function ensureAt(home: MemoryHome): string {
  return contentAt(home.file, home.kind) ?? memoryTemplate(home.kind, home.kind === 'topic' ? home.label : undefined)
}

function writeAt(home: MemoryHome, content: string): void {
  mkdirSync(dirname(home.file), { recursive: true })
  writeFileSync(home.file, content, 'utf8')
  const ws = home.workspaceId ? getWorkspace(home.workspaceId) : null
  if (ws) ws.hasMemory = true
}

/**
 * The lines of `now` that were not in `then` and were not written by `own` —
 * what another conversation added since this one last looked. Line-wise on
 * purpose: entries are one line each, and a replaced state shows up as its
 * new lines, which is what the reader needs.
 */
export function newSince(then: string | null, now: string | null, own: Set<string>): string[] {
  if (!now) return []
  const seen = new Set((then ?? '').split('\n'))
  let section = ''
  const out: string[] = []
  for (const line of now.split('\n')) {
    const h = /^##\s+(.+?)\s*$/.exec(line)
    if (h) {
      section = h[1]!
      continue
    }
    if (!line.trim() || seen.has(line) || own.has(line) || /^_\(.*\)_$/.test(line.trim())) continue
    // Passed on bare, as the preamble is (see `forEngine`).
    const label = section === CALLS_SECTION ? CALLS_HEADING : section
    out.push((label ? '[' + label + '] ' : '') + splitSignature(line).text.trimEnd().replace(/^-\s+/, ''))
  }
  return out
}

/**
 * The text without a signature of its own. An agent reads signed entries and,
 * reasonably, signs its next one the same way — which is the core's job, and
 * two of them on one line is noise in every preamble after.
 */
function unsigned(text: string): string {
  const sig =
    /\s*_?\(\s*[^()]{1,60},\s*\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?(?:,\s*[0-9a-z]{8})?\s*\)_?\s*$/i
  let t = text
  while (sig.test(t)) t = t.replace(sig, '')
  return t.trimEnd()
}

function oneLine(text: string): string {
  return text.trim().replace(/\s*\n+\s*/g, ' ')
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "30 Sep" — spelled out by hand: a locale's idea of it ("30 Sept") drifts. */
function shortDate(): string {
  const d = new Date()
  return d.getDate() + ' ' + MONTHS[d.getMonth()]
}

/** `entry` at the end of `section`, which is created at the end if absent. */
function withEntry(content: string, section: string, entry: string): string {
  const lines = content.split('\n')
  const idx = lines.findIndex((l) => new RegExp('^##\\s+' + escapeRe(section) + '\\s*$').test(l))
  if (idx === -1) {
    lines.push('', '## ' + section, '', entry)
    return lines.join('\n')
  }
  let insertAt = lines.length
  for (let i = idx + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i]!)) {
      insertAt = i
      break
    }
  }
  while (insertAt > idx + 1 && !lines[insertAt - 1]!.trim()) insertAt--
  lines.splice(insertAt, 0, entry)
  return lines.join('\n')
}

/** `section`'s body replaced by `body`, the heading kept where it was. */
function withSection(content: string, section: string, body: string): string {
  const lines = content.split('\n')
  const idx = lines.findIndex((l) => new RegExp('^##\\s+' + escapeRe(section) + '\\s*$').test(l))
  if (idx === -1) return content.replace(/\s*$/, '') + '\n\n## ' + section + '\n\n' + body + '\n'
  let end = lines.length
  for (let i = idx + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i]!)) {
      end = i
      break
    }
  }
  const tail = end < lines.length ? [''] : []
  lines.splice(idx + 1, end - idx - 1, '', ...body.split('\n'), ...tail)
  return lines.join('\n').replace(/\s*$/, '') + '\n'
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * §6 — the tidy (memoryTidy.ts): a memory read back by a model and made
 * shorter, applied here, where the lines are known.
 *
 * Every live entry gets an id the model answers with, in file order. Goal and
 * State are not entries: one is the work's, the other is replaced whole by the
 * agent that finishes a piece of it. Past is already out of what is handed.
 */
export interface TidyEntry {
  id: string
  section: string
  line: string
}

export type TidyOp =
  | { op: 'outdate'; id: string; why: string }
  | { op: 'merge'; ids: string[]; section?: string; text: string }
  /** `section`: where it belongs instead, e.g. a decision of the person's that sits in Decisions. */
  | { op: 'rewrite'; id: string; text: string; section?: string }

/** What a tidy changed, line for line: enough to undo it over notes written since. */
export interface TidyChange {
  removed: { section: string; line: string }[]
  added: { section: string; line: string }[]
  /** How many of each op took. */
  outdated: number
  merged: number
  rewritten: number
  /** Moved to another section (a call of the person's out of Decisions), reworded or not. */
  moved: number
}

const UNTIDIED = new Set<string>(['Goal', STATE_SECTION, PAST_SECTION])
/** Where a rewrite may move an entry: any section an entry lives in. */
const MOVABLE_TO = new Set<string>(MEMORY_SECTIONS.filter((x) => !UNTIDIED.has(x)))
/**
 * Merged or reworded, never retired by a model: a question waits on the
 * person, and a rejected approach is what stops the next agent proposing it.
 */
const KEPT_BY_TIDY = new Set<string>([CALLS_SECTION, OPEN_QUESTIONS_SECTION, RULED_OUT_SECTION])

export function tidyEntries(content: string): TidyEntry[] {
  const out: TidyEntry[] = []
  let section = ''
  for (const line of content.split('\n')) {
    const h = /^##\s+(.+?)\s*$/.exec(line)
    if (h) {
      section = h[1]!
      continue
    }
    if (!section || UNTIDIED.has(section) || !/^\s*[-*+]\s+\S/.test(line)) continue
    // From the line, not its position: a model asked to answer "E8" counts
    // its way there and lands on E9. An id it has to copy, it copies.
    let id = tidyId(line)
    while (out.some((e) => e.id === id)) id = tidyId(id + line)
    out.push({ id, section, line })
  }
  return out
}

function tidyId(s: string): string {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return 'm' + (h >>> 0).toString(36).slice(0, 4)
}

/** An entry's words: no bullet, no signature. */
export function unsignedEntry(line: string): string {
  return splitSignature(line.replace(/^\s*[-*+]\s+/, '')).text.trim()
}

/** The length of what a conversation is handed: the measure a tidy is judged by. */
export function handedLength(content: string | null): number {
  return content ? forEngine(content).length : 0
}

/**
 * The model's answer, applied to the file as it is *now*. An op whose entry
 * has changed or gone since it was read is skipped, so a note written while
 * the model was thinking is never lost, and an entry is used by one op at most.
 * Null when nothing applied.
 */
export function applyTidy(home: MemoryHome, entries: TidyEntry[], ops: TidyOp[], max: number): TidyChange | null {
  const at0 = contentAt(home.file, home.kind)
  if (!at0) return null
  let content: string = at0
  const byId = new Map(entries.map((e) => [e.id, e]))
  const used = new Set<string>()
  const change: TidyChange = { removed: [], added: [], outdated: 0, merged: 0, rewritten: 0, moved: 0 }
  const text = (t: unknown): string => (typeof t === 'string' ? unsigned(oneLine(t)).replace(/^[-*+]\s+/, '') : '')

  for (const op of ops) {
    const ids = op.op === 'merge' ? (Array.isArray(op.ids) ? op.ids : []) : [op.id]
    if (op.op === 'merge' && ids.length < 2) continue
    if (!ids.length || ids.some((id) => !byId.has(id) || used.has(id))) continue
    const es = ids.map((id) => byId.get(id)!)
    const lines = content.split('\n')
    if (es.some((e) => !lines.includes(e.line))) continue

    if (op.op === 'outdate') {
      const e = es[0]!
      const why = text(op.why)
      if (KEPT_BY_TIDY.has(e.section) || !why) continue
      lines.splice(lines.indexOf(e.line), 1)
      const past = pastLine(e.line, 'tidied ' + shortDate() + ': ' + clip(why, 160))
      content = withEntry(lines.join('\n'), PAST_SECTION, past)
      change.removed.push({ section: e.section, line: e.line })
      change.added.push({ section: PAST_SECTION, line: past })
      change.outdated++
    } else if (op.op === 'rewrite') {
      const e = es[0]!
      const words = text(op.text)
      if (!words || words.length > max) continue
      const signed = splitSignature(e.line.replace(/^\s*[-*+]\s+/, '')).signed
      const line = '- ' + words + (signed ? ' ' + memorySignature(signed.by, signed.date, signed.ref ?? undefined) : '')
      const wanted = op.section ? canonicalSection(op.section) : e.section
      const to = MOVABLE_TO.has(wanted) ? wanted : e.section
      if (line === e.line && to === e.section) continue
      if (to === e.section) {
        lines[lines.indexOf(e.line)] = line
        content = lines.join('\n')
      } else {
        lines.splice(lines.indexOf(e.line), 1)
        content = withEntry(lines.join('\n'), to, line)
      }
      change.removed.push({ section: e.section, line: e.line })
      change.added.push({ section: to, line })
      if (to !== e.section) change.moved++
      else change.rewritten++
    } else if (op.op === 'merge') {
      const words = text(op.text)
      // Several facts said once may take more than one says alone.
      if (!words || words.length > Math.round(max * 1.5)) continue
      const wanted = canonicalSection(op.section ?? '')
      const section = MOVABLE_TO.has(wanted) ? wanted : es[0]!.section
      const line = '- ' + words + ' ' + mergedSignature(es.map((e) => e.line))
      // In the place of the first of them that is in the section it lands in,
      // or at the end of that section when none of them was.
      const at = es.find((e) => e.section === section)
      if (at) lines[lines.indexOf(at.line)] = line
      for (const e of es) {
        const i = e === at ? -1 : lines.indexOf(e.line)
        if (i !== -1) lines.splice(i, 1)
      }
      content = at ? lines.join('\n') : withEntry(lines.join('\n'), section, line)
      for (const e of es) change.removed.push({ section: e.section, line: e.line })
      change.added.push({ section, line })
      change.merged++
    } else continue
    for (const id of ids) used.add(id)
  }
  if (!change.removed.length) return null
  writeAt(home, content)
  return change
}

/**
 * A tidy taken back: what it wrote that is still there goes, what it took that
 * is not there comes back. Line for line, so notes written since stay.
 */
export function undoTidy(home: MemoryHome, change: TidyChange): number {
  const at0 = contentAt(home.file, home.kind)
  if (!at0) return 0
  let content: string = at0
  let n = 0
  for (const a of change.added) {
    const lines = content.split('\n')
    const i = lines.indexOf(a.line)
    if (i === -1) continue
    lines.splice(i, 1)
    content = lines.join('\n')
    n++
  }
  for (const r of change.removed) {
    if (content.split('\n').includes(r.line)) continue
    content = withEntry(content, r.section, r.line)
    n++
  }
  if (n) writeAt(home, content)
  return n
}

/**
 * Who a merged entry is from: every repository its parts came from, and the
 * day and conversation of the last of them — the one most likely still to be
 * asked about it.
 */
function mergedSignature(lines: string[]): string {
  const signed = lines.map((l) => splitSignature(l.replace(/^\s*[-*+]\s+/, '')).signed).filter((s) => !!s)
  const names = [...new Set(signed.flatMap((s) => s!.by.split(/\s*\+\s*/)).filter(Boolean))]
  const by = !names.length ? 'tidy' : names.length > 2 ? names.length + ' repositories' : names.join(' + ')
  const last = signed.at(-1)
  return memorySignature(by, last?.date ?? shortDate(), last?.ref ?? undefined)
}
