<script setup lang="ts">
import { asLocal, toolTitle } from '../agent/remoteTool.js'
import { computed, nextTick, onBeforeUnmount, onMounted, onUnmounted, ref, watch } from 'vue'
import type {
  // Aliased: the component that draws one is `Attachment` too, and the file
  // needs both in the same scope.
  Attachment as AttachedFile,
  AgentAnswers, AgentGitDone, AgentQuestion, AgentScope, EngineInfo, AgentWrap, BackgroundTask, AgentScopePreview, Conversation, AgentTurn, PeerMessage, PermissionMode, QueuedAsk, QuoteSource, Workspace,
} from '@cockpit/shared'
import {
  ArrowDown, Asterisk, BellRing, ChevronRight, BookMarked, BookOpen, Check, Clock, Copy, EyeOff, FoldVertical, GitFork, Hand, Hourglass, MessageSquareText,
  Paperclip, Redo2, Send, Undo2, X,
} from '@lucide/vue'
import { useContextLevel } from '../agent/contextLevel.js'
import AgentMarkdown from '../agent/AgentMarkdown.vue'
import ToolCall from '../agent/ToolCall.vue'
import ToolGroup from '../agent/ToolGroup.vue'
import BrowserShots from '../agent/BrowserShots.vue'
import BrowserOptions from '../agent/BrowserOptions.vue'
import Attachment from '../agent/Attachment.vue'
import Composer from '../agent/Composer.vue'
import SelectionActions from '../agent/SelectionActions.vue'
import PermissionAsk from '../agent/PermissionAsk.vue'
import QuestionAsk from '../agent/QuestionAsk.vue'
import DocsOfferLine from '../docs/DocsOfferLine.vue'
import TaskLogDialog from '../agent/TaskLogDialog.vue'
import QuestionRecord from '../agent/QuestionRecord.vue'
import WrapCard from '../agent/WrapCard.vue'
import Wordmark from '../brand/Wordmark.vue'
import { markIcon } from '../agent/mark.js'
import {
  activeAgentScope, activeDraftKey, alongsideChosen, draftKey, type DraftFile, chooseAlongside, filesPending, attachmentSrc, attachmentText, client, guard, isBusy, isLive, openSentFiles,
  askUndo, forkConversation, goTo, loadTranscript, markThreadRead, openThreadFor, previewScope, scopeLabel,
  saveThreadScroll, sendTurn, sessionsForScope, startAgentIn, startFresh, state, stopConversation, documentConversation,
  chooseMemory, deleteConversation, forgetMemoryChoice, memoryLabel, renameConversation, restoreConversation,
  threadScrollOf, toast, transcriptOf, pickThread, type ThreadScroll, answerPeers, openConversation, peerTitle,
  markClass, markWord, openMarkMenu, runAgentGit, gitOff, copyMessage, type CopiedMessage, onReferral, engineUpdates,
} from '../../core/store.js'
import {
  AGENT_GIT_EVENT, COMMAND_ENGINES, QUESTION_TOOL, anchorOf, anchorsIn, canonicalSection, commandIn, commandOff, conversationRef, isDocument, isHandoff, isMemorize,
  isWake, questionsIn, readPrompt, wakeLines, WRAP_TOOL, wrapIn,
} from '@cockpit/shared'
import { usePaced } from '../../core/reveal.js'

/**
 * Layer 2 — the agent, and nothing else.
 *
 * It used to open with a row of scope buttons: Project / Topic / This repo /
 * Folder. That was navigating twice — once to the workspace in the list, then
 * again inside the agent to say what you meant. A conversation is opened
 * *on* something now (a topic row, a workspace row, the project), and this
 * surface only says what it is on.
 *
 * The conversation list and the memory are both instruments of the agent rather
 * than neighbours of it: they open over it and close back to it.
 */

const props = defineProps<{
  workspace: Workspace
  /**
   * §7 — side by side: the thread this pane shows, rather than whichever is
   * open on the scope. Absent, it is the one open thread, as it always was.
   */
  threadId?: string
  /**
   * The other half of a pair. It shows its thread and can answer a question
   * the agent asked, but the composer belongs to the active half: a click
   * anywhere in here makes this one active.
   */
  passive?: boolean
  /**
   * The tab bar above names this thread, says its state and renames it: the
   * thread's own bar would say all of it a second time.
   */
  bare?: boolean
}>()

const engines = ref<EngineInfo[]>([])
const engine = ref('claude')
const busy = ref(false)
const scrollEl = ref<HTMLElement | null>(null)

const scope = computed(() => activeAgentScope.value)
const label = computed(() => scopeLabel(scope.value))
const preview = ref<AgentScopePreview | null>(null)

/**
 * Re-read whenever the scope changes — or whenever a conversation on it starts
 * or ends. It used to be fetched once per scope, so a lock taken after you
 * arrived was invisible and a lock released while you watched stayed on screen
 * until you navigated away and back.
 */
watch(
  [scope, () => sessionsForScope(scope.value).map((c) => c.id + c.status).join()],
  async ([s]) => {
    if (!s) {
      preview.value = null
      return
    }
    preview.value = await previewScope(s)
  },
  { immediate: true },
)

/**
 * §7 — every repository this conversation covers, in the order the engine gets
 * them: the first is its working directory, the rest are handed over whole.
 * The composer completes `@` across all of them.
 *
 * Before the preview lands there is one thing we can name, and it is the
 * workspace the column is standing on.
 */
const sources = computed(() =>
  preview.value?.paths.length
    ? preview.value.paths.map((p) => ({ workspaceId: p.workspaceId, name: p.name, path: p.path }))
    : [
        {
          workspaceId: props.workspace.id,
          name: props.workspace.name,
          path: props.workspace.path,
        },
      ],
)
/**
 * §7 — what is in the way, minus the thing you are looking at.
 *
 * A conversation holds a lease over its own scope for as long as it runs, so
 * the thread on screen was reporting itself as "another conversation working
 * here" — the one holder that is never in the way, announced in the one place
 * it makes no sense. It is told apart by the session the lease belongs to.
 */
const inTheWay = computed(() =>
  (preview.value?.blocked ?? [])
    .filter((b) => b.sessionId !== selected.value?.id)
    // §7 — already sharing: this thread works alongside, its lock overlaps.
    .filter((b) => !(b.shareable && !!selected.value?.alongside)),
)
/**
 * §7 — what stops Send: a lock with no running conversation behind it, or one
 * that is not a conversation's. A running conversation's lock does not stop
 * it — Send asks first whether to work alongside it (`send`).
 */
const blocked = computed(() => inTheWay.value.filter((b) => !b.shareable))
const sharing = computed(() => inTheWay.value.filter((b) => b.shareable))
const paths = computed(() => preview.value?.paths ?? [])
/** Said on the send button, which is otherwise disabled without a word. */
const lockedWhy = computed(() =>
  blocked.value.length ? 'Locked — the lock in the bar above says by what' : undefined,
)

/**
 * §7 — Send, into a folder another running conversation holds: asked once,
 * in the app's own dialog, then sent alongside it.
 */
function askAlongside(): boolean {
  const s = scope.value
  if (!sharing.value.length || !s || alongsideChosen(s)) return false
  const others = sharing.value.map((b) => state.agents.find((c) => c.id === b.sessionId)?.title || b.reason || 'another conversation')
  const where = [...new Set(sharing.value.flatMap((b) => b.names))].join(', ')
  state.pendingConfirm = {
    title: 'Work alongside ' + (others.length === 1 ? 'another conversation' : others.length + ' conversations') + '?',
    body: [
      (others.length === 1 ? '“' + others[0] + '” is' : others.map((t) => '“' + t + '”').join(' and ') + ' are') +
        ' working in ' + where + '. Both agents will edit the same files: each is told about the other, and Undo only puts back its own.',
    ],
    verb: 'Send anyway',
    done: 'working alongside',
    danger: false,
    run: async () => {
      chooseAlongside(s, true)
      await send()
      return true
    },
  }
  return true
}

/**
 * Which thread is open is the scope's business, not this component's: it used
 * to be a local ref, so walking over to another project and back reset the
 * panel to its empty composer while the work was still running. It lives in
 * the store now, and it is remembered.
 */
const selected = computed(() =>
  props.threadId
    ? (sessionsForScope(scope.value).find((c) => c.id === props.threadId) ?? openThreadFor(scope.value))
    : openThreadFor(scope.value),
)
/**
 * §7 — this pane's own box. Side by side each half keeps its draft, its files
 * and its settings; alone, it is the window's active box.
 */
const myKey = computed(() => (props.threadId ? draftKey(null, props.threadId) : activeDraftKey.value))
const agentDraft = computed<string>({
  get: () => state.drafts[myKey.value] ?? '',
  set: (v) => {
    state.drafts[myKey.value] = v
  },
})
const agentFiles = computed<DraftFile[]>({
  get: () => state.attachments[myKey.value] ?? [],
  set: (v) => {
    if (v.length) state.attachments[myKey.value] = v
    else delete state.attachments[myKey.value]
  },
})
function activate(): void {
  if (props.passive && scope.value && selected.value) pickThread(scope.value, selected.value.id)
}

/* ── the name, typed over ────────────────────────────────────────────────
 *
 * Where it is read is where it is changed: a double-click on the title turns
 * it into a field. ⏎ or clicking away keeps what was typed, Esc does not, and
 * an empty field is a change of mind rather than a name.
 */
const renaming = ref(false)
const renameDraft = ref('')
const renameEl = ref<HTMLInputElement | null>(null)
function startRename(): void {
  if (!selected.value) return
  renameDraft.value = selected.value.title
  renaming.value = true
}
// Not on the next tick: the title leaves before the field arrives (`out-in`).
watch(renameEl, (el) => {
  el?.focus()
  el?.select()
})
function commitRename(): void {
  // Esc and ⏎ both take the field away, and it blurs on the way out.
  if (!renaming.value) return
  renaming.value = false
  const c = selected.value
  const name = renameDraft.value.replace(/\s+/g, ' ').trim()
  if (c && name && name !== c.title) void renameConversation(c.id, name)
}
watch(() => selected.value?.id, () => { renaming.value = false })

/**
 * Having a finished thread on screen is having read it — that is what clears
 * the "waiting for you" marks in the rail and the list.
 *
 * This carried a `homeOpen` guard while a start page covered the whole window
 * on launch: without it the last thread was marked read behind a page nobody
 * could see through. The panel is the window now, so mounted and on screen are
 * the same thing and the guard has nothing left to guard.
 */
watch(
  () => [selected.value?.id, selected.value?.status, selected.value?.endedAt],
  () => {
    const c = selected.value
    if (c) markThreadRead(c)
  },
  { immediate: true },
)

/**
 * §3.3 — the transcript is the journal filtered, never a second copy. Split by
 * turn so the thread reads as the exchange it was: each question, then what
 * the engine did before the next one.
 *
 * A call and its outcome arrive as two events separated by however long the
 * command took, and are shown as one thing: a transcript listing only the
 * calls reads as though every one of them succeeded.
 */
type Item =
  | { kind: 'text'; id: string; text: string }
  | {
      kind: 'tool'
      id: string
      tool: string
      input: Record<string, unknown>
      result: { stdout: string; stderr: string; isError: boolean; interrupted: boolean } | null
      denied: boolean
      /** The mode that let it run without the question Manual would have asked. */
      unasked: PermissionMode | null
      /** §7 — Cockpit held it: another running conversation had changed the file. Why, in full. */
      held?: string
    }
  /** §16 — a turn's work put back. It happened to the code, so it is in the
   *  thread rather than only in a toast that has since gone. */
  | { kind: 'revert'; id: string; files: number; workspaces: number; redo: boolean }
  /** `/compact` — the window before and after the engine summarised it. */
  | { kind: 'compact'; id: string; at: number; before: number; after: number; why?: 'asked' | 'limit' | 'pause' }
  /** §6 — the memory made shorter after this turn, and whether it was taken back. */
  | { kind: 'tidy'; id: string; tidyId: string; before: number; after: number; entries: number; retired: number; undone: boolean }
  /** §6 — a line the agent put in the shared memory, or the state it set. §9 — or a docs flag. */
  | { kind: 'memory'; id: string; section: string; text: string; flag?: boolean; replaces?: string }
  /** §9 — pages offered for an update, once the work was final. */
  | { kind: 'docsOffer'; id: string; offerId: string }
  /** Something the agent asked a person, and what it was told. */
  | Asked
  | Peer
  /** The turn's own recap (`wrap_up`): drawn under the answer, never among the rows. */
  | { kind: 'wrap'; id: string; wrap: AgentWrap }

interface Asked {
  kind: 'question'
  id: string
  questions: AgentQuestion[]
  answers: AgentAnswers | null
  /** Its outcome reached the journal — answered, or skipped. */
  closed: boolean
}

/**
 * What a turn is actually drawn as.
 *
 * `items` is what happened; this is what is worth a card. A run of calls with
 * nothing said between them is one line that can be unfolded — twenty full
 * cards in a row is a transcript nobody reads to the end of.
 */
type Row =
  | { kind: 'text'; id: string; text: string }
  | { kind: 'call'; id: string; call: Extract<Item, { kind: 'tool' }> }
  | { kind: 'group'; id: string; calls: Extract<Item, { kind: 'tool' }>[] }
  | { kind: 'revert'; id: string; files: number; workspaces: number; redo: boolean }
  | { kind: 'compact'; id: string; at: number; before: number; after: number; why?: 'asked' | 'limit' | 'pause' }
  | { kind: 'tidy'; id: string; tidyId: string; before: number; after: number; entries: number; retired: number; undone: boolean }
  /** `cont`: under a note of the same section just above, so the label is not said twice. */
  | { kind: 'memory'; id: string; section: string; text: string; flag?: boolean; replaces?: string; cont?: boolean }
  | { kind: 'docsOffer'; id: string; offerId: string }
  | Asked
  | Peer
  | { kind: 'held'; id: string; text: string; why: string }
  /** A visual choice left to the person (`browser_options`). */
  | { kind: 'options'; id: string; question: string; options: { label: string; shot: string; note: string }[]; recommend: string }

const SHOT_TOOLS = new Set(['mcp__cockpit__browser_screenshot', 'mcp__cockpit__browser_responsive'])
const OPTIONS_TOOL = 'mcp__cockpit__browser_options'

/**
 * `Screenshot shot:<id> of the viewport, "Title" http://… (1280×800). …`, one
 * line per picture: browser_responsive takes several in one call.
 */
function shotsOf(it: Extract<Item, { kind: 'tool' }>): { id: string; caption: string }[] {
  if (!SHOT_TOOLS.has(it.tool) || !it.result || it.result.isError) return []
  return [...it.result.stdout.matchAll(/shot:([A-Za-z0-9_-]+) of (.*?)\. The person/g)].map((m) => ({ id: m[1]!, caption: m[2]! }))
}

/** The options as the tool answered them: `- <label> — shot:<id>[ — <note>]` per line. */
function optionsOf(it: Extract<Item, { kind: 'tool' }>): Extract<Row, { kind: 'options' }> | null {
  if (it.tool !== OPTIONS_TOOL || !it.result || it.result.isError) return null
  const options = [...it.result.stdout.matchAll(/^- (.+?) — shot:([A-Za-z0-9_-]+)(?: — (.*))?$/gm)].map((m) => ({
    label: m[1]!,
    shot: m[2]!,
    note: m[3] ?? '',
  }))
  if (options.length < 2) return null
  const s = (k: string) => (typeof it.input[k] === 'string' ? (it.input[k] as string).trim() : '')
  return { kind: 'options', id: it.id + ':options', question: s('question'), options, recommend: s('recommend') }
}

/**
 * §7 — a message between two conversations: one it received (`in`, its own
 * journal entry) or one it sent (`out`, its `tell` call). `msgId` is what the
 * inbox names, so an unread one can say so.
 */
interface Peer {
  kind: 'peer'
  id: string
  dir: 'in' | 'out'
  whoId: string | null
  who: string
  text: string
  msgId?: string
  /** `out` only: the tool refused it, and why. */
  failed?: string
}

/**
 * Every run of calls folds, down to a run of one.
 *
 * This was 2, on the reasoning that folding a single call charges a click for
 * nothing. What it actually bought was one full card — icon, command, a
 * preview of stdout — for every lone `cat` in a conversation, which is most of
 * them. The line is not a saving of space; it is the altitude the transcript
 * is read at, and a turn should read the same whether it ran one command or
 * nine. What the agent *said* is never folded.
 */
const GROUP_AT = 1

/** The screenshots a run of calls took, drawn on its folded line. */
function shotsIn(calls: Extract<Item, { kind: 'tool' }>[]): { id: string; caption: string }[] {
  return calls.flatMap(shotsOf)
}

function rowsOf(items: Item[]): Row[] {
  const rows: Row[] = []
  let run: Extract<Item, { kind: 'tool' }>[] = []

  const flush = (): void => {
    if (!run.length) return
    if (run.length < GROUP_AT) rows.push({ kind: 'call', id: run[0]!.id, call: run[0]! })
    else rows.push({ kind: 'group', id: run[0]!.id, calls: run })
    run = []
  }

  for (const it of items) {
    // §7 — nothing ran, and it is not a failure: a line, not a card.
    if (it.kind === 'tool' && it.held) {
      flush()
      rows.push({ kind: 'held', id: it.id, text: heldLine(it.held), why: it.held })
      continue
    }
    if (it.kind === 'tool') {
      // A choice put to the person is said, not done: a card of its own.
      const opts = optionsOf(it)
      if (opts) {
        flush()
        rows.push(opts)
        continue
      }
      run.push(it)
      continue
    }
    // A sentence between two calls ends the run: it is the agent saying why
    // what follows is different from what came before. So does an undo, which
    // is the loudest possible break in what a turn did.
    if (it.kind === 'wrap') continue
    flush()
    if (it.kind === 'memory') {
      // A note that replaces one written earlier in the same turn: only the
      // one that stands is drawn, not both of them a line apart.
      const old = it.replaces && rows.findLastIndex((r) => r.kind === 'memory' && sameNote(r.text, it.replaces!))
      if (typeof old === 'number' && old >= 0) rows.splice(old, 1)
      const prev = rows[rows.length - 1]
      rows.push({ ...it, cont: prev?.kind === 'memory' && prev.section === it.section })
      continue
    }
    if (it.kind === 'revert' || it.kind === 'compact' || it.kind === 'tidy' || it.kind === 'docsOffer' || it.kind === 'question' || it.kind === 'peer') rows.push({ ...it })
    else rows.push({ kind: 'text', id: it.id, text: it.text })
  }
  flush()
  return rows
}

interface Exchange {
  turn: AgentTurn
  items: Item[]
  rows: Row[]
  /** The last `wrap_up` it called, if any. */
  wrap: AgentWrap | null
}

/**
 * §16 — a refusal, told apart from a failure.
 *
 * The engine says so in the result itself, which is better than matching the
 * conversation's `denials` back onto a call: the same command can be run twice
 * in one turn, and only one of the two refused.
 */
const DENIED = /has been denied/i

/**
 * Every event of the conversation, dealt out to the turn it happened in.
 *
 * One pass, not one per turn: this was a scan of the whole transcript for each
 * turn in it, re-run whenever anything arrived — quadratic in the length of a
 * conversation, on the hot path of a streaming answer.
 *
 * `byCall` spans the whole conversation rather than one turn, which also fixes
 * the case that made a finished call look like it never returned: a command
 * whose result landed after the next question had already been asked.
 */
function bucketize(sessionId: string, turns: AgentTurn[]): Item[][] {
  const buckets: Item[][] = turns.map(() => [])
  if (!turns.length) return buckets
  const byCall = new Map<string, Extract<Item, { kind: 'tool' }>>()
  const byQuestion = new Map<string, Asked>()
  const byTell = new Map<string, Peer>()
  const byWrap = new Map<string, AgentWrap>()
  const byTidy = new Map<string, Extract<Item, { kind: 'tidy' }>>()
  let ti = 0

  for (const e of transcriptOf(sessionId)) {
    if (e.actor.kind !== 'agent' || e.actor.sessionId !== sessionId) continue
    // Events are stored in the order they happened, so the turn only ever
    // moves forward.
    while (ti + 1 < turns.length && e.ts >= turns[ti + 1]!.startedAt) ti++
    if (e.ts < turns[0]!.startedAt) continue
    const into = buckets[ti]!

    if (e.type === 'agent.output') {
      const text = (e.payload as { text?: string })?.text ?? ''
      if (text.trim()) into.push({ kind: 'text', id: e.id, text })
      continue
    }
    if (e.type === 'agent.reverted') {
      const p = e.payload as { files?: number; workspaces?: number; redo?: boolean; conversation?: boolean }
      // An undo that took turns away is drawn by their being folded away; a
      // line saying so under the last answer would be a second, louder copy.
      if (p?.conversation) continue
      into.push({
        kind: 'revert',
        id: e.id,
        files: Number(p?.files ?? 0),
        workspaces: Number(p?.workspaces ?? 0),
        redo: !!p?.redo,
      })
      continue
    }
    if (e.type === 'agent.peer_message') {
      const m = e.payload as PeerMessage
      into.push({ kind: 'peer', id: e.id, dir: 'in', whoId: m.fromId, who: peerTitle(m.fromId, m.fromTitle), text: m.text, msgId: m.id })
      continue
    }
    if (e.type === 'docs.offered') {
      const offerId = (e.payload as { offerId?: string })?.offerId
      if (offerId) into.push({ kind: 'docsOffer', id: e.id, offerId })
      continue
    }
    // What came of a recap's git button: drawn on that card, never as a line.
    if (e.type === AGENT_GIT_EVENT) {
      const d = e.payload as AgentGitDone | null
      const w = d?.toolUseId ? byWrap.get(d.toolUseId) : undefined
      if (w && d) w.done = d
      continue
    }
    if (e.type === 'memory.tidied') {
      const p = e.payload as {
        tidyId?: string; before?: { entries?: number; chars?: number }; after?: { entries?: number; chars?: number }; outdated?: number
      } | null
      if (!p?.tidyId) continue
      const t: Extract<Item, { kind: 'tidy' }> = {
        kind: 'tidy',
        id: e.id,
        tidyId: p.tidyId,
        before: Number(p.before?.chars ?? 0),
        after: Number(p.after?.chars ?? 0),
        entries: Number(p.before?.entries ?? 0) - Number(p.after?.entries ?? 0),
        retired: Number(p.outdated ?? 0),
        undone: false,
      }
      byTidy.set(p.tidyId, t)
      into.push(t)
      continue
    }
    // Drawn on the tidy's own line, never as one of its own.
    if (e.type === 'memory.untidied') {
      const t = byTidy.get((e.payload as { tidyId?: string } | null)?.tidyId ?? '')
      if (t) t.undone = true
      continue
    }
    if (e.type === 'agent.compacted') {
      const p = e.payload as { before?: number; after?: number; why?: 'asked' | 'limit' | 'pause' }
      into.push({ kind: 'compact', id: e.id, at: e.ts, before: Number(p?.before ?? 0), after: Number(p?.after ?? 0), why: p?.why })
      continue
    }
    if (e.type === 'agent.tool_use') {
      const p = e.payload as { toolUseId?: string; tool?: string; input?: Record<string, unknown> }
      // The turn's recap is said under the answer, not done among the calls.
      // Its result is dropped with the other unmatched ones below.
      if (p?.tool === WRAP_TOOL) {
        const wrap = wrapIn(p.input ?? {})
        if (wrap) {
          if (p.toolUseId) {
            wrap.toolUseId = p.toolUseId
            byWrap.set(p.toolUseId, wrap)
          }
          into.push({ kind: 'wrap', id: e.id, wrap })
        }
        continue
      }
      // §6 — the memory tools are not work on the code, and a card for each
      // would bury the note in chrome. The note *is* the event: one quiet
      // line saying what the next agent will now know. Reading it is nothing.
      const memo = memoryLine(p?.tool, p?.input)
      if (memo) {
        if (memo !== 'read') into.push({ kind: 'memory', id: e.id, ...memo })
        continue
      }
      // §7 — a message to another conversation is something said, too.
      if (p?.tool === TELL_TOOL) {
        const to = String(p.input?.to ?? '').trim()
        const x = peerByRef(to)
        const said: Peer = {
          kind: 'peer', id: e.id, dir: 'out', whoId: x?.id ?? null, who: x?.title || to, text: String(p.input?.message ?? ''),
        }
        if (p.toolUseId) byTell.set(p.toolUseId, said)
        into.push(said)
        continue
      }
      // A question is something said, not something done: it is shown as
      // the exchange it was, and never folded into a run of calls.
      const questions = p?.tool === QUESTION_TOOL ? questionsIn(p.input ?? {}) : []
      if (questions.length) {
        const asked: Asked = { kind: 'question', id: e.id, questions, answers: null, closed: false }
        if (p?.toolUseId) byQuestion.set(p.toolUseId, asked)
        into.push(asked)
        continue
      }
      const item: Extract<Item, { kind: 'tool' }> = {
        kind: 'tool',
        id: e.id,
        tool: p?.tool ?? 'tool',
        input: p?.input ?? {},
        result: null,
        denied: false,
        unasked: null,
      }
      if (p?.toolUseId) byCall.set(p.toolUseId, item)
      into.push(item)
      continue
    }
    if (e.type === 'agent.tool_result') {
      const p = e.payload as {
        toolUseId?: string
        stdout?: string
        stderr?: string
        isError?: boolean
        interrupted?: boolean
        unasked?: PermissionMode
        answers?: AgentAnswers
      }
      const told = p?.toolUseId ? byTell.get(p.toolUseId) : undefined
      if (told) {
        if (p?.isError) told.failed = p.stdout || 'not sent'
        continue
      }
      const asked = p?.toolUseId ? byQuestion.get(p.toolUseId) : undefined
      if (asked) {
        asked.answers = p?.answers ?? null
        asked.closed = true
        continue
      }
      const call = p?.toolUseId ? byCall.get(p.toolUseId) : undefined
      // A result whose call fell off the end of the kept journal is dropped
      // rather than shown alone: an outcome with nothing to be the outcome of
      // is noise.
      if (!call) continue
      const stdout = p?.stdout ?? ''
      call.result = {
        stdout,
        stderr: p?.stderr ?? '',
        isError: !!p?.isError,
        interrupted: !!p?.interrupted,
      }
      call.denied = !!p?.isError && DENIED.test(stdout)
      const held = p?.isError ? HELD.exec(stdout) : null
      if (held) call.held = held[1]!.trim()
      call.unasked = p?.unasked ?? null
    }
  }
  return buckets
}

const MEMORY_TOOL = /^mcp__cockpit__memory_(note|state|read|outdate)$/
const TELL_TOOL = 'mcp__cockpit__tell'

/** §7 — the core's reason for holding an edit (agents.ts `HELD`). */
const HELD = /Held by Cockpit: ([\s\S]*)/
/** Its first sentence, without the ref: who changed the file, and when. */
function heldLine(why: string): string {
  return (why.split(/\.\s/)[0] ?? why).replace(/\s*\([A-Z0-9]{6,}\)/, '')
}

/** The conversation a `tell` named: by its ref, as `peers` gave it, or by its title. */
function peerByRef(to: string): Conversation | undefined {
  const want = to.toLowerCase()
  return (
    state.agents.find((a) => conversationRef(a.id).toLowerCase() === want) ??
    state.agents.find((a) => a.title.toLowerCase() === want)
  )
}

/** §7 — the last message it has not read: where "Let it answer" goes. */
const lastUnread = computed(() => selected.value?.inbox?.at(-1)?.id ?? null)
function unread(r: Peer): boolean {
  return r.dir === 'in' && !!selected.value?.inbox?.some((m) => m.id === r.msgId)
}
/**
 * §16 — where a fork's own conversation begins: under the last turn it
 * copied, one quiet line naming the conversation it came from.
 */
const forkedAt = computed(() => {
  const s = selected.value
  if (!s?.forkedFrom) return -1
  let at = -1
  exchanges.value.forEach((x, i) => {
    if (x.turn.branched) at = i
  })
  return at
})
function openForkedFrom(): void {
  const id = selected.value?.forkedFrom?.sessionId
  const c = id ? (state.agents.find((a) => a.id === id) ?? state.keptAgents.find((a) => a.id === id)) : undefined
  if (c) openConversation(c)
  else toast('info', 'that conversation has been removed')
}

function openPeer(id: string | null): void {
  const c = id ? state.agents.find((a) => a.id === id) : undefined
  if (c) openConversation(c)
}
async function letAnswer(): Promise<void> {
  if (selected.value) await answerPeers(selected.value)
}

/**
 * §6 — what a tidy did, in what a conversation pays for it: tokens handed at
 * the opening (characters / 3.6, the estimate the memory budget is set in).
 */
function tidyLine(r: { before: number; after: number; entries: number; undone: boolean }): string {
  if (r.undone) return 'taken back'
  const fewer = r.entries > 0 ? r.entries + ' entr' + (r.entries === 1 ? 'y' : 'ies') + ' fewer, ' : ''
  return fewer + k(Math.round(r.before / 3.6)) + ' → ' + k(Math.round(r.after / 3.6)) + ' tokens'
}

async function untidy(tidyId: string): Promise<void> {
  const r = await guard(() => client.call('memory.untidy', { tidyId }))
  if (r && !r.ok) toast('warn', 'Memory tidy not undone', { lines: [r.reason] })
}

/** `replaces` names "enough of the words to pick out one entry". */
function sameNote(text: string, words: string): boolean {
  const n = (x: string): string => x.toLowerCase().replace(/\s+/g, ' ').trim()
  const a = n(text)
  const b = n(words)
  return !!b && (a.includes(b) || b.includes(a))
}

function memoryLine(
  tool: string | undefined,
  input: Record<string, unknown> | undefined,
): { section: string; text: string; flag?: boolean; replaces?: string } | 'read' | null {
  // §9 — a docs flag is the same kind of thing: a note for later, not work.
  if (tool === 'mcp__cockpit__docs_flag') {
    const page = typeof input?.page === 'string' ? input.page.trim() : ''
    const what = typeof input?.what === 'string' ? input.what.trim() : ''
    return { section: 'Docs', text: page + (what ? ': ' + what : ''), flag: true }
  }
  const m = MEMORY_TOOL.exec(tool ?? '')
  if (!m) return null
  if (m[1] === 'read') return 'read'
  const text = typeof input?.text === 'string' ? input.text.trim() : ''
  if (m[1] === 'outdate') return { section: 'Past', text: typeof input?.entry === 'string' ? input.entry.trim() : '' }
  if (m[1] === 'state') return { section: 'State', text: text.split('\n').filter(Boolean).length + ' lines on where the work stands' }
  // Through the shared spelling: a conversation from before the headings were
  // English still says "Décisions" in its journal.
  const replaces = typeof input?.replaces === 'string' ? input.replaces.trim() : ''
  return {
    section: canonicalSection(typeof input?.section === 'string' ? input.section : 'Decisions'),
    text,
    ...(replaces ? { replaces } : {}),
  }
}

/**
 * The thread on screen is fetched whole, once. Everything after that arrives as
 * events and is appended, so this fires on identity rather than on content.
 */
watch(
  () => selected.value?.id,
  (id) => {
    if (id) void loadTranscript(id)
  },
  { immediate: true },
)

const exchanges = computed<Exchange[]>(() => {
  const s = selected.value
  if (!s) return []
  const buckets = bucketize(s.id, s.history)
  return s.history.map((turn, i) => {
    const all = buckets[i] ?? []
    const items = all.filter((it) => it.kind !== 'wrap')
    const wrap = all.findLast((it): it is Extract<Item, { kind: 'wrap' }> => it.kind === 'wrap')?.wrap ?? null
    return { turn, items, rows: rowsOf(items), wrap }
  })
})

/**
 * §16 — the turns an undo took out of the conversation, folded to one line.
 *
 * One line per run of hidden turns, whichever undo hid each of them: two
 * undos in a row leave adjacent runs, and three lines stacked on top of each
 * other read as three events when there is one gap in the thread. The agent
 * no longer remembers any of it, so neither does the thread by default; Show
 * is for reading what it said.
 */
interface Fold {
  /** The run's first turn, which is what Show remembers it by. */
  key: string
  turns: number
  /** The way forward again — only the latest undo's, and only until something new is said. */
  redo: AgentTurn | null
}

const folds = computed<(Fold | null)[]>(() => {
  const xs = exchanges.value
  return xs.map((x, i) => {
    if (!x.turn.undoneBy || xs[i - 1]?.turn.undoneBy) return null
    let n = 0
    while (xs[i + n]?.turn.undoneBy) n++
    const run = xs.slice(i, i + n)
    return { key: x.turn.id, turns: n, redo: run.find((y) => y.turn.redoable)?.turn ?? null }
  })
})

/** The fold a hidden exchange sits under, for whether it is showing. */
const foldOf = computed<(string | null)[]>(() => {
  let key: string | null = null
  return exchanges.value.map((x, i) => {
    if (!x.turn.undoneBy) return (key = null)
    return (key = folds.value[i]?.key ?? key)
  })
})

/** Which folds are open for reading. Per view: nobody asked for this to stick. */
const unfolded = ref(new Set<string>())
function toggleFold(key: string): void {
  const next = new Set(unfolded.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  unfolded.value = next
}

/**
 * §3.3 — the sentence being written right now, which is not in the journal and
 * must not be: it is a draft of the `agent.output` event that will replace it.
 * Painted under the last exchange, where the finished message will appear.
 */
const streaming = computed(() => {
  const s = selected.value
  if (!s) return ''
  return state.deltas[s.id]?.text ?? ''
})

/**
 * The same sentence, at reading speed.
 *
 * The deltas arrive in whatever bursts the engine sends them — often a whole
 * clause at once — and painting each burst the moment it lands made the answer
 * appear in slabs. `usePaced` keeps what is on screen a prefix of what has
 * arrived and walks it forward a few characters a frame, so the message is
 * written rather than stamped. It never falls more than a tenth of a second
 * behind, which is why the durable `agent.output` can still replace the draft
 * without anything visibly snapping into place.
 */
const typed = usePaced(() => streaming.value)

/**
 * §3.4 — a thread whose journal has been rotated out says so.
 *
 * The turns live in their own table and outlive the events by design, so an
 * old conversation still lists everything it was asked and can show none of
 * what it answered. Rendering that as a column of unanswered questions would
 * be the window inventing a story; naming the reason is the whole difference.
 */
const rotated = computed(() => {
  const s = selected.value
  if (!s || !s.history.length) return false
  if (transcriptOf(s.id).length) return false
  return !isLive(s)
})

/* ── the composer ──────────────────────────────────────────────────────── */

const composer = ref<InstanceType<typeof Composer> | null>(null)

/**
 * A file dropped anywhere on the conversation is attached to it.
 *
 * The box alone used to be the target, so a screenshot let go over the thread
 * — the larger thing, and the one you are looking at — did nothing. While a
 * file is over the column nothing inside it takes pointer events, so
 * `dragenter`/`dragleave` come from the column alone; the counter covers the
 * one child the pointer was already on when that switched.
 */
const over = ref(false)
let depth = 0
function onDragEnter(ev: DragEvent): void {
  if (!ev.dataTransfer?.types.includes('Files')) return
  depth++
  over.value = true
}
function onDragLeave(): void {
  depth = Math.max(0, depth - 1)
  if (!depth) over.value = false
}
function onDrop(ev: DragEvent): void {
  const files = [...(ev.dataTransfer?.files ?? [])]
  depth = 0
  over.value = false
  if (files.length) void composer.value?.take(files)
}

/**
 * A passage selected in the thread goes into the box as a reference.
 *
 * Through the composer, like a dropped file: the chip that names it has to
 * land at the caret, and the caret is the box's to know.
 */
function refer(text: string, from: QuoteSource): void {
  composer.value?.quote(text, from)
}

// What the Browser tool points at (an element, a console line, a request) lands here too.
const stopReferral = onReferral((r) => {
  composer.value?.quote(r.text, r.from, r.extra)
  composer.value?.focus()
})
onBeforeUnmount(stopReferral)

/** With a thread open it adds a turn; with none it opens one. The label says. */
const continuing = computed(() => {
  const s = selected.value
  return !!s && (isLive(s) || s.resumable)
})

/**
 * §6 — a running conversation is no longer a closed door.
 *
 * The composer used to grey itself out for the whole of a turn, so the thought
 * you had while reading the answer had to be held until the engine finished.
 * A turn said now is queued and goes in when this one lands; the only thing
 * that still refuses is a scope another session holds.
 */
const canSend = computed(() => {
  // A pasted screenshot on its own is a question. What is refused is an empty
  // turn — no words and nothing attached.
  if (!agentDraft.value.trim() && !agentFiles.value.length) return false
  // A tagged conversation whose summary has not landed would go as an empty one.
  if (filesPending.value) return false
  if (busy.value) return false
  if (blocked.value.length) return false
  return continuing.value || !!scope.value
})

/**
 * Said, but not started yet: it goes in when the engine finishes this turn.
 *
 * Only while a turn is actually in flight. This used to ask whether the
 * *process* was up, so a conversation that had answered and was sitting idle
 * offered to Queue — a word that means "behind something", with nothing in
 * front of it. Pressing it sent the turn immediately, which is what Continue
 * had always said it would do.
 */
const queueing = computed(() => !!selected.value && isBusy(selected.value))

/**
 * `/new` — an empty thread on the same scope and memory, in a tab beside this
 * one, which stays as it is: the "New conversation" button, typed. Nothing is
 * asked of the agent and nothing is removed.
 */
function newBeside(): void {
  const s = selected.value
  const on = scope.value
  if (!on) return
  agentDraft.value = ''
  agentFiles.value = []
  if (s) chooseMemory(on, s.memory)
  startFresh(on)
}

/**
 * `/clear`, `/next` and `/erase` — the same scope, an empty thread, and this one
 * removed.
 *
 * `/clear` asks nothing of the agent and starts on the memory as it is.
 * `/next` has the agent bring the memory up to date first, and the new
 * conversation starts on that memory. `/erase` asks nothing of the agent and
 * erases the memory too, always after asking: the next conversation knows
 * nothing of this one.
 *
 * Removed the way the drawer's Remove removes it; its journal never goes. Its
 * engine is let go first, if it is sitting open: an open conversation holds
 * the lock on the scope, and the new one would be refused by the old.
 */
async function clearThread(mode: 'erase' | 'keep' | 'handoff', confirmed = false): Promise<boolean> {
  const s = selected.value
  const handoff = mode === 'handoff'
  if (handoff && (!s || !continuing.value)) {
    toast('info', 'Nothing to hand off — this conversation has not started yet')
    return false
  }
  const on = scope.value
  // Either one during the handoff is "skip it": the person has decided
  // the memory is good enough, and waiting on the agent to agree is friction.
  if (s && isBusy(s) && handingOff.value === s.id) {
    handingOff.value = null
    agentDraft.value = ''
    await guard(() => client.call('agent.stop', { sessionId: s.id }))
    if (await leave(s.id, on, true)) {
      toast('ok', 'Cleared ' + named(s) + ', handoff stopped', {
        lines: ['Memory ' + memoryNamed(s) + ' keeps what the handoff had written so far'],
      })
    }
    return false
  }
  if (s && isBusy(s)) {
    toast('info', named(s) + ' is still answering', { lines: ['Stop it, or let it finish, before ' + COMMAND_OF[mode]] })
    return false
  }
  // Erasing a memory is always asked: it is what every later conversation on
  // this scope would have started from. Said louder when others use it too.
  const erasing = !!s && mode === 'erase' && hasFile(s.memory)
  const others = erasing ? state.agents.filter((c) => c.id !== s!.id && c.memory === s!.memory) : []
  if (erasing && !confirmed) {
    state.pendingConfirm = {
      title: 'Erase "' + memoryLabel(props.workspace.projectId, s!.memory) + '"?',
      body: [
        others.length
          ? (others.length === 1 ? 'Another conversation uses' : others.length + ' other conversations use') +
            ' this memory, and every note in it goes.'
          : 'Every note in it goes. This conversation moves to the removed list.',
        'It can be restored from the Memory tab for 30 days.',
      ],
      verb: 'Erase',
      done: 'Erased memory ' + memoryNamed(s!),
      doneLines: [
        'Restorable from the Memory tab for 30 days',
        named(s!) + ' is in the removed conversations',
        others.length
          ? (others.length === 1 ? 'The other conversation on it keeps running' : 'The other conversations on it keep running') +
            ', without its notes'
          : 'The next conversation here starts with no memory',
      ],
      danger: true,
      // Refused, the dialog stays open beside the reason rather than saying "Erased".
      run: () => clearThread('erase', true),
    }
    return false
  }
  agentDraft.value = ''
  agentFiles.value = []
  // What the toast says once the conversation is gone, decided along the way.
  let done: { kind: 'ok' | 'info'; text: string; lines: string[] } | null = null
  // §6 — "vider devient gratuit" only if what the conversation understood is
  // somewhere the next one reads. One turn, in this thread, before it goes —
  // and with docs linked, the same turn drafts proposals to them (§9).
  if (s && handoff) {
    handingOff.value = s.id
    const r = await guard(() => client.call('agent.handoff', { sessionId: s.id }))
    // Answered once the turn is sent, not once it lands: a long conversation's
    // handoff outlasts any request. Its landing is the conversation going idle.
    if (r?.ok && !r.skipped) {
      for (let settled = false; !settled && handingOff.value === s.id; ) {
        const w = await guard(() => client.call('agent.settled', { sessionId: s.id }))
        settled = !w || w.settled
      }
    }
    const skipped = handingOff.value !== s.id
    handingOff.value = null
    if (skipped) return false
    // As it is now: one that kept no memory was given one by the handoff.
    const after = state.agents.find((c) => c.id === s.id) ?? s
    done = !r
      ? null
      : !r.ok
        ? {
            kind: 'info',
            text: 'Cleared ' + named(s) + ' without a handoff',
            lines: [hasFile(after.memory) ? 'Memory ' + memoryNamed(after) + ' was not brought up to date' : 'No memory was written', r.reason],
          }
        : {
            kind: 'ok',
            text: 'Handed off ' + named(s),
            lines: [
              hasFile(after.memory)
                ? 'Memory ' + memoryNamed(after) + (r.skipped ? ' was already up to date' : ' brought up to date')
                : 'Nothing was worth keeping, so no memory was made',
              ...(r.docsSetId ? ['Documentation proposals are waiting in the Docs tool'] : []),
              'The new conversation starts from it',
            ],
          }
  } else if (s && mode === 'keep') {
    done = {
      kind: 'ok',
      text: 'Cleared ' + named(s),
      lines: [
        'In the removed conversations, from the conversation list',
        hasFile(s.memory) ? 'Memory ' + memoryNamed(s) + ' kept as it is' : 'It had no memory to keep',
      ],
    }
  }
  // /erase says it through the confirm dialog's `done`, which ran this.
  const gone = await leave(s?.id, on, mode !== 'erase')
  if (gone && done) toast(done.kind, done.text, { lines: done.lines })
  return gone
}

/** A memory with a file behind it, rather than "new" or "off". */
const hasFile = (memory: string): boolean => memory !== 'new' && memory !== 'off'

const COMMAND_OF = { keep: '/clear', handoff: '/next', erase: '/erase' } as const

/** A conversation as a toast names it: its title, quoted and kept short. */
function named(c: Conversation): string {
  const t = (c.title || c.prompt || 'untitled').replace(/\s+/g, ' ').trim()
  return '“' + (t.length > 48 ? t.slice(0, 47) + '…' : t) + '”'
}

/** Its memory as a toast names it. */
function memoryNamed(c: Conversation): string {
  return '“' + memoryLabel(props.workspace.projectId, c.memory) + '”'
}

/**
 * The conversation goes and an empty thread takes its place — on the same
 * memory (`keep`), or with that memory erased and the scope's default back.
 * True when the conversation went.
 */
async function leave(id: string | undefined, on: AgentScope | null, keep: boolean): Promise<boolean> {
  // Asked of the store as it is now: a conversation let go meanwhile has
  // nothing to stop.
  const now = state.agents.find((c) => c.id === id)
  if (on && now && keep) chooseMemory(on, now.memory)
  // Let go and removed in one call: the service waits for the process to go
  // before it takes the row, so the new conversation is not refused by the old.
  // Every one of them puts it in the removed list, whatever its memory.
  const removed = !!now && (await deleteConversation(now.id, { letGo: true, hide: true }))
  if (now && removed && !keep) {
    // After the conversation, which stays in the removed list.
    if (hasFile(now.memory)) {
      await guard(() => client.call('memory.erase', { workspaceId: props.workspace.id, memoryId: now.memory }))
    }
    if (on) forgetMemoryChoice(on)
  }
  // What was on screen is gone: whichever thread the scope falls back to was
  // never open, and gets no tab. Refused, it is still there and keeps its own.
  if (on) startFresh(on, !!now && !removed)
  return removed
}

/**
 * `/document` — §9. This conversation drafts proposals to the project's docs,
 * into a working copy; they wait in the Docs tool for a decision on each.
 */
async function documentThread(): Promise<void> {
  const s = selected.value
  if (!s || !continuing.value) {
    toast('info', 'there is no conversation to document yet')
    return
  }
  if (isBusy(s)) {
    toast('info', 'it is still on a turn — let it finish first')
    return
  }
  agentDraft.value = ''
  await documentConversation(s.id)
}

/**
 * `/memorize` — what `/next` asks of the agent first, and nothing after it:
 * the memory is brought up to date, in this thread, and the thread stays.
 */
async function memorizeThread(): Promise<void> {
  const s = selected.value
  if (!s || !continuing.value) {
    toast('info', 'there is no conversation to memorize yet')
    return
  }
  if (isBusy(s)) {
    toast('info', 'it is still on a turn — let it finish first')
    return
  }
  agentDraft.value = ''
  const r = await guard(() => client.call('agent.memorize', { sessionId: s.id }))
  if (r && !r.ok) toast('info', r.reason)
}

/** The conversation `/next` is waiting on, while it writes its handoff. */
const handingOff = ref<string | null>(null)

/**
 * What a command needs before it can go. Answers the reason it cannot, or
 * nothing when it can — a command is sent like any other turn from there.
 */
function refuseCommand(name: string, run: 'window' | 'engine' | 'prompt', thread: boolean): string | null {
  if (run === 'window') return null
  // An ordinary turn in the end, so any engine, and attachments are welcome.
  if (run === 'prompt') return thread && !continuing.value ? 'there is no conversation to ' + name + ' yet' : null
  const on = selected.value && continuing.value ? selected.value.engine : engine.value
  if (!COMMAND_ENGINES.includes(on)) return '/' + name + ' is a Claude command'
  if (thread && !continuing.value) return 'there is no conversation to ' + name + ' yet'
  if (agentFiles.value.length) return '/' + name + ' takes no attachments'
  return null
}

async function send(): Promise<void> {
  if (!canSend.value) return
  if (askAlongside()) return
  const text = agentDraft.value.trim()
  const files = agentFiles.value
  const cmd = commandIn(text)
  if (cmd) {
    const off = commandOff(cmd.command.name, !continuing.value, continuing.value ? (selected.value?.memory ?? null) : null, cmd.args)
    if (off) {
      toast('info', off)
      return
    }
    if (cmd.command.name === 'clear') return void (await clearThread('keep'))
    if (cmd.command.name === 'next') return void (await clearThread('handoff'))
    if (cmd.command.name === 'erase') return void (await clearThread('erase'))
    if (cmd.command.name === 'new') return newBeside()
    if (cmd.command.name === 'document') return documentThread()
    if (cmd.command.name === 'memorize') return memorizeThread()
    const no = refuseCommand(cmd.command.name, cmd.command.run, !!cmd.command.thread)
    if (no) {
      toast('info', no)
      return
    }
  }
  busy.value = true
  if (continuing.value && selected.value) {
    // Emptied at once, as a sent message is, rather than on the core's answer:
    // waiting for it left the words sitting there as though Return had missed.
    // A refused turn puts them back (screenshot and all, or the way to retry
    // is to go and find it again), unless something new was typed meanwhile.
    const key = myKey.value
    agentDraft.value = ''
    agentFiles.value = []
    const ok = await sendTurn(selected.value.id, text, files)
    // Into the box it came from, which may no longer be the one on screen.
    if (!ok && !(state.drafts[key] ?? '').trim() && !state.attachments[key]?.length) {
      state.drafts[key] = text
      if (files.length) state.attachments[key] = files
    }
  } else if (scope.value) {
    // `startAgentIn` opens the new thread on this scope; nothing to do here.
    // "Connecting" is the thread's to say, in its own place, once it is open.
    await startAgentIn(engine.value, scope.value, text, files, activeDraftKey.value)
  }
  busy.value = false
}

/**
 * A thumbnail clicked, opened at a size the screenshot can be read at.
 *
 * Handed the whole turn's pictures rather than the one: two screenshots in a
 * turn are nearly always the before and the after, and flicking between them
 * is the comparison. Files that are not images, and images whose bytes have
 * not arrived, are not in the list and do not open.
 */
/** What a bubble is drawn from: a turn that went in, or one still queued. */
type Said = Pick<AgentTurn, 'prompt' | 'attachments'>

/**
 * The turn as it was written: words, with each attachment sitting at the point
 * its `#handle` put it.
 *
 * A turn from before anchors existed has no handles, so this returns one text
 * part and the strip above carries its files — which is what those turns
 * always looked like.
 */
function bubble(turn: Said): ({ text: string } | { file: AttachedFile })[] {
  // `/memorize` and `/next` are turns the person asked for by name: the
  // bubble says what they typed, not what the window sent for it.
  if (isMemorize(turn.prompt)) return [{ text: '/memorize' }]
  if (isHandoff(turn.prompt)) return [{ text: '/next' }]
  const files = turn.attachments ?? []
  const byHandle = new Map(files.filter((f) => f.handle).map((f) => [f.handle, f]))
  // `readPrompt` rather than `splitPrompt`: the chip here is an element with
  // padding of its own, so the room the composer had to write into the text
  // for its own chip would arrive as a second space either side of this one.
  return readPrompt(turn.prompt, byHandle.keys()).map((p) =>
    p.kind === 'text' ? { text: p.text } : { file: byHandle.get(p.handle)! },
  )
}

/* ── taking a turn out of the window ─────────────────────────────────────
 *
 * Both halves of an exchange are selectable text and always have been, which
 * is not the same as being copyable: a question is a bubble with chips in it
 * and an answer is rendered Markdown with tool cards between its paragraphs,
 * so dragging across either takes a sample of the layout rather than the
 * thing that was said. One button per half takes exactly the half it belongs
 * to — the words, as words.
 */

/** The last thing copied, so the button can say so where it was pressed. */
const copied = ref<string | null>(null)

async function copy(id: string, text: string, message?: CopiedMessage): Promise<void> {
  if (!text) return
  try {
    // A question goes with what it went with: pasted into a composer, its
    // pictures, files and chips come back as well as the words.
    if (!(message && copyMessage(text, message))) await navigator.clipboard.writeText(text)
    copied.value = id
    window.setTimeout(() => {
      if (copied.value === id) copied.value = null
    }, 1400)
  } catch {
    // The one failure worth a toast: nothing visibly happened, and the reason
    // is a permission the window cannot show.
    toast('error', 'could not copy')
  }
}

/**
 * The question as it reads on screen: the words, with each attachment back to
 * the `#handle` the person typed.
 *
 * Through `bubble` rather than off `turn.prompt`, because the raw prompt still
 * carries the invisible room the composer wrote around each chip (`ANCHOR_PAD`)
 * — two non-breaking spaces a side, which would arrive in the paste as
 * characters nobody typed and nothing renders.
 */
function asked(turn: AgentTurn): string {
  return bubble(turn)
    .map((p) => ('text' in p ? p.text : anchorOf(p.file.handle)))
    .join('')
    .trim()
}

/**
 * What it said, without what it did.
 *
 * The cards are left out on purpose. A turn's prose is the answer; its tool
 * calls are the working, and forty lines of `git diff` pasted into a message
 * to a colleague is not what anyone reaching for this button meant. The
 * paragraphs are rejoined with a blank line, which is the gap the cards
 * between them stood in.
 */
function answered(x: Exchange): string {
  return x.rows
    .flatMap((r) => (r.kind === 'text' ? [r.text] : []))
    .join('\n\n')
    .trim()
}

/**
 * What each attachment is called in the sentence above it, or `all`.
 *
 * Empty when the turn anchors nothing — which is most turns, and every turn
 * taken before anchors existed. A row of tiles each labelled `all` draws no
 * distinction; it just says so five times.
 */
function labels(turn: Said): Record<string, string> {
  const files = turn.attachments ?? []
  const placed = new Set(anchorsIn(turn.prompt, files.map((f) => f.handle)))
  if (!placed.size) return {}
  return Object.fromEntries(
    files.map((f) => [f.id, placed.has(f.handle) ? anchorOf(f.handle) : 'all']),
  )
}

/**
 * What resting on a tag says: the opening of the passage or the paste it
 * stands for, once the tile above has fetched it — and its name until then.
 */
function tagTip(file: AttachedFile): string {
  const text = file.pasted ? attachmentText(file.path) : ''
  return text ? text.slice(0, 600) + (text.length > 600 ? '\n…' : '') : file.name
}

function showImage(turn: Said, file: AttachedFile): void {
  openSentFiles(turn.attachments, file)
}

/* ── what has been said and not yet asked (§6) ───────────────────────────
 *
 * A queued turn used to be a toast and then nothing: the box emptied, the
 * words were gone from the screen, and whether they had been kept was a matter
 * of faith until the engine got to them. They are shown where they will land,
 * greyed, and can be taken back while they are still only waiting.
 */
const queued = computed<QueuedAsk[]>(() => selected.value?.queued ?? [])
const pending = computed(() => selected.value?.pending ?? [])
/** The call at the front is a question to answer rather than a call to allow. */
const asking = computed(() => pending.value[0]?.tool === QUESTION_TOOL && questionsIn(pending.value[0].input).length > 0)

async function unqueue(prompt: string): Promise<void> {
  const s = selected.value
  if (!s) return
  const r = await guard(() => client.call('agent.unqueue', { sessionId: s.id, prompt }))
  if (r && !r.ok) toast('error', r.reason ?? 'it has already gone in')
}

/* ── what it is doing right now ──────────────────────────────────────────
 *
 * A turn in flight used to be one italic word — "working…" — and only until
 * the first tool call landed, after which the thread went silent for however
 * long the work took. Silence and a hang look identical, so the question the
 * window left unanswered was the only one anyone actually has: is it still
 * going?
 *
 * Three facts answer it, and all three are things we already know: what it is
 * doing, how long it has been at it, and how much of the answer is written.
 * The last one is the one that cannot be faked — it comes from the engine's
 * own token count, and a hung turn's stops climbing.
 */

/**
 * One clock for everything on this panel that ages: the elapsed counter on the
 * turn in flight, and "2h ago" over every question that was ever asked.
 *
 * Fast while a turn is running, because a second-hand that only moves every
 * half minute is worse than none. Slow otherwise — the only reader then is a
 * relative timestamp that nobody watches tick, and a re-render a second for it
 * would be the panel's most expensive idle habit.
 */
const now = ref(Date.now())
let clock: number | null = null

watch(
  () => !!selected.value && (isBusy(selected.value) || !!selected.value.background?.length),
  (busy) => {
    if (clock !== null) clearInterval(clock)
    now.value = Date.now()
    clock = window.setInterval(() => {
      now.value = Date.now()
    }, busy ? 1000 : 30_000)
  },
  { immediate: true },
)
onUnmounted(() => {
  if (clock !== null) clearInterval(clock)
  if (dwell !== null) clearTimeout(dwell)
})

/** Seconds, then minutes. No milliseconds: this one is read while it moves. */
function since(from: number): string {
  const s = Math.max(0, Math.floor((now.value - from) / 1000))
  if (s < 60) return s + 's'
  return Math.floor(s / 60) + 'm ' + (s % 60) + 's'
}

/**
 * Between turns, what it left running — the difference between an answer that
 * is final and one that says "I'll report back". Without it a conversation
 * waiting on a twenty-minute test run reads exactly like one that has stopped.
 */
const waiting = computed(() => {
  const s = selected.value
  const tasks = s && !isBusy(s) ? (s.background ?? []) : []
  if (!tasks.length) return null
  const first = tasks[0]!
  return {
    what: tasks.length === 1 ? first.description || 'a background ' + first.kind : tasks.length + ' background tasks',
    since: Math.min(...tasks.map((t) => t.startedAt)),
    tasks,
  }
})

/**
 * The latest turn's recap (`wrap_up`), while it is still where things stand:
 * not during a turn, not on an undone one, not while it waits on what it left
 * running, and not once put away. Put away is per turn and per window.
 */
const hiddenWraps = ref(new Set<string>())
const shownWrap = computed<AgentWrap | null>(() => {
  const x = exchanges.value.at(-1)
  if (!x?.wrap || x.turn.status === 'running' || x.turn.undoneBy || waiting.value) return null
  return hiddenWraps.value.has(x.turn.id) ? null : x.wrap
})
function hideWrap(): void {
  const id = exchanges.value.at(-1)?.turn.id
  if (id) hiddenWraps.value = new Set(hiddenWraps.value).add(id)
}
const canReply = computed(() => !!selected.value && !isBusy(selected.value) && !busy.value && !blocked.value.length)

/**
 * Where the recap's git proposal lands, for the card to say: the repository
 * and its branch, and how many files a commit of everything would take. Read
 * off the window's own copy of the checkout; the core re-checks all of it.
 */
const gitTarget = computed(() => {
  const g = shownWrap.value?.git
  const s = selected.value
  if (!g || !s) return null
  const ws = state.workspaces.filter((w) => s.workspaceIds.includes(w.id) && w.repo && !gitOff(w) && w.kind !== 'group')
  // Named however the agent wrote it: the folder name, the checkout's name, or
  // its whole path (which is what it sees). The core matches the same ways.
  const base = (p: string) => p.replace(/\/+$/, '').split('/').pop() ?? p
  const w = g.repo
    ? ws.find((x) => x.repoName === g.repo || x.name === g.repo || x.path === g.repo || base(x.path) === g.repo)
    : ws.length === 1 ? ws[0] : undefined
  return {
    repo: w?.repoName ?? base(g.repo),
    branch: w?.git?.branch ?? null,
    changes: w?.git ? w.git.staged + w.git.unstaged + w.git.untracked : null,
    several: ws.length > 1,
  }
})
const gitRunning = ref(false)
/** The card's git button: Cockpit runs what the agent proposed, as the person's act. */
async function runGit(said: { verb: string; done: string; lines: string[] }): Promise<void> {
  const x = shownWrap.value
  const s = selected.value
  if (!x?.toolUseId || !s || gitRunning.value) return
  gitRunning.value = true
  try {
    await runAgentGit(s.id, x.toolUseId, said)
  } finally {
    gitRunning.value = false
  }
}

/** A reply button: the words on it go in as the person's turn. The draft in the box is left alone. */
async function replyWith(text: string): Promise<void> {
  if (!canReply.value || !selected.value) return
  busy.value = true
  await sendTurn(selected.value.id, text)
  busy.value = false
}


/*
 * Unfolded, the waiting line lists what is running; a task opens its output
 * in a dialog of its own. With one task there is no list to go through: the
 * line opens it straight away. The dialog keeps the task it was opened on, so
 * it stays readable on the last output once the task has ended.
 */
const waitOpen = ref(false)
const logTask = ref<BackgroundTask | null>(null)
const logRunning = computed(() => !!logTask.value && !!selected.value?.background?.some((t) => t.id === logTask.value!.id))

// Another conversation's tasks are not this one's.
watch(
  () => selected.value?.id,
  () => {
    logTask.value = null
    waitOpen.value = false
  },
)

function pressWaiting(): void {
  const w = waiting.value
  if (w && w.tasks.length === 1) logTask.value = w.tasks[0]!
  else waitOpen.value = !waitOpen.value
}

/** Why a turn nobody asked began: the engine's own line about what ended. */
function wakeLine(prompt: string): string {
  const lines = wakeLines(prompt)
  if (!lines.length) return 'Picked up again on its own'
  return lines.join(' · ')
}

/** What has been written of the answer so far, in the engine's own count. */
const liveTokens = computed(() => (selected.value ? (state.progress[selected.value.id] ?? 0) : 0))

/**
 * The verb, in the terms of the thing being done.
 *
 * A tool call with no outcome yet *is* what it is doing — there is never more
 * than one in flight — so the last unfinished call is the answer whenever
 * there is one.
 */
const VERBS: Record<string, string> = {
  Bash: 'Running',
  Read: 'Reading',
  Write: 'Writing',
  Edit: 'Editing',
  NotebookEdit: 'Editing',
  Glob: 'Searching',
  Grep: 'Searching',
  Task: 'Delegating',
  TodoWrite: 'Planning',
  Skill: 'Using',
  WebFetch: 'Fetching',
  WebSearch: 'Searching',
  [WRAP_TOOL]: 'Summing up',
}

function verbFor(far: string, input: Record<string, unknown>): string {
  const tool = asLocal(far)
  const s = (key: string): string => (typeof input[key] === 'string' ? (input[key] as string) : '')
  const verb = VERBS[tool] ?? tool
  // A command is read whole; everything else is known by its last path segment,
  // which is how anyone says it out loud.
  const subject =
    tool === 'Bash'
      ? s('command')
      : (s('file_path') || s('path') || s('pattern') || s('description') || s('url') || s('skill'))
          .split('/')
          .slice(-1)[0] ?? ''
  // Cut without a mark of its own — the line's own trailing ellipsis is the
  // one that says "still going", and two in a row read as a rendering bug.
  const short = subject.length > 44 ? subject.slice(0, 44).trimEnd() : subject
  return short ? verb + ' ' + short : verb
}

const doing = computed(() => {
  // Asked, and the engine has said nothing yet: the core is taking the
  // snapshot and reading what goes in front of the question, then the engine
  // loads. "Thinking" there was a claim about a model that had not been
  // reached, and a long one read as a window that had hung.
  if (selected.value?.status === 'starting') return 'Connecting'
  const last = exchanges.value[exchanges.value.length - 1]
  // No calls and no words: without this a two-minute summary reads "Thinking".
  if (last && commandIn(last.turn.prompt)?.command.name === 'compact') return 'Compacting the conversation'
  if (last && isHandoff(last.turn.prompt)) return 'Handing off to memory'
  if (last && isMemorize(last.turn.prompt)) return 'Bringing the memory up to date'
  if (last && isDocument(last.turn.prompt)) return 'Drafting documentation proposals'
  if (last && isWake(last.turn.prompt) && !last.items.length) return 'Reading what came back'
  for (let i = (last?.items.length ?? 0) - 1; i >= 0; i--) {
    const it = last!.items[i]!
    if (it.kind === 'tool' && !it.result) return verbFor(it.tool, it.input)
  }
  // Nothing outstanding and words arriving: it is writing the answer. Nothing
  // outstanding and nothing arriving: it is deciding what to do next.
  return typed.value ? 'Writing' : 'Thinking'
})

/**
 * The same thing, at a speed a person can read.
 *
 * `doing` is exact and therefore useless on its own: a `Read` that returns in
 * 40ms would put a long file name on the line for two frames and take it away
 * again, so a turn full of quick calls reads as a stutter between "Thinking…"
 * and something nobody had time to see. Lucas: *"it gives an ultra glitch."*
 *
 * So the line holds whatever it is showing for `DWELL`, and when the hold ends
 * it takes the **current** value rather than the one that asked for the change.
 * A phase shorter than the hold is therefore skipped entirely rather than
 * flashed — which is the right trade: the name of a command that has already
 * finished is not news, and the point of naming the long ones is that they are
 * long.
 */
const DWELL = 700
const shownDoing = ref('')
let dwell: number | null = null
let dwelledAt = 0

watch(
  doing,
  (next) => {
    // A change is already scheduled; it will pick up whatever is true then.
    if (dwell !== null) return
    const t = performance.now()
    const wait = DWELL - (t - dwelledAt)
    if (wait <= 0) {
      shownDoing.value = next
      dwelledAt = t
      return
    }
    dwell = window.setTimeout(() => {
      dwell = null
      shownDoing.value = doing.value
      dwelledAt = performance.now()
    }, wait)
  },
  { immediate: true },
)

/* ── scrolling ───────────────────────────────────────────────────────────
 *
 * New output should not have to be scrolled to — but it must not drag the
 * reader off what they went back to look at either. This followed the bottom
 * unconditionally, so scrolling up to re-read a command's output during a long
 * turn threw you back down on the next token, every token.
 *
 * So: it follows only while you are already at the bottom, and otherwise says
 * there is more below and offers to go there.
 */
const stuck = ref(true)

/** How close to the end still counts as at it. */
const SLACK = 48

function atEnd(el: HTMLElement): boolean {
  // A hair of slack: a fractional scrollHeight is normal and would otherwise
  // read as "scrolled up" for the whole of a turn.
  return el.scrollHeight - el.scrollTop - el.clientHeight < SLACK
}

/* ── coming back to where you were ───────────────────────────────────────
 *
 * Each conversation remembers the line you had it scrolled to (see
 * `threadScrollOf`), so stepping to another repository and back lands on it
 * rather than at the end. The row at the top of the view is the landmark:
 * every exchange and every row of an answer carries `data-anchor`.
 */

/** The deepest row the top of the view is inside, and how far into it. */
function whereAt(el: HTMLElement): ThreadScroll {
  if (atEnd(el)) return { bottom: true }
  const top = el.getBoundingClientRect().top
  let hit: HTMLElement | null = null
  // Document order is top-to-bottom, parents before their rows: the last one
  // that starts above the line and ends below it is the most exact.
  for (const a of el.querySelectorAll<HTMLElement>('[data-anchor]')) {
    const r = a.getBoundingClientRect()
    if (r.top > top) break
    if (r.bottom > top) hit = a
  }
  if (!hit) return { anchor: '', offset: el.scrollTop }
  return { anchor: hit.dataset.anchor!, offset: top - hit.getBoundingClientRect().top }
}

/** False while the row it is looking for has not been drawn yet. */
function land(el: HTMLElement, at: ThreadScroll): boolean {
  if ('bottom' in at) {
    el.scrollTop = el.scrollHeight
  } else if (!at.anchor) {
    el.scrollTop = at.offset
  } else {
    const a = el.querySelector<HTMLElement>(`[data-anchor="${CSS.escape(at.anchor)}"]`)
    if (!a) return false
    el.scrollTop += a.getBoundingClientRect().top - el.getBoundingClientRect().top + at.offset
  }
  stuck.value = atEnd(el)
  return true
}

/**
 * A landing still owed: the thread is on screen but the row it was left at
 * may not be — the transcript is fetched on first open. Until it is paid,
 * nothing is saved, or the empty thread would be remembered as "at the end".
 */
let owed: { id: string; at: ThreadScroll } | null = null
let saveTimer: number | null = null

function settle(): void {
  if (!owed) return
  const el = scrollEl.value
  if (!el) return
  if (land(el, owed.at)) {
    owed = null
    return
  }
  // Loaded, drawn, and the row is not there — undone and folded away, or the
  // journal rotated. The end is the honest place to open it.
  if (state.transcripts[owed.id]) {
    land(el, { bottom: true })
    owed = null
  }
}

function remember(id: string | undefined): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  const el = scrollEl.value
  if (!id || !el || owed) return
  saveThreadScroll(id, whereAt(el))
}

function onScroll(): void {
  const el = scrollEl.value
  if (!el) return
  stuck.value = atEnd(el)
  if (owed) return
  if (saveTimer !== null) clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => {
    saveTimer = null
    remember(selected.value?.id)
  }, 150)
}

async function toBottom(): Promise<void> {
  stuck.value = true
  await nextTick()
  const el = scrollEl.value
  if (el) el.scrollTop = el.scrollHeight
}

watch(
  [exchanges, typed, queued],
  async () => {
    await nextTick()
    if (owed) return settle()
    if (!stuck.value) return
    const el = scrollEl.value
    if (el) el.scrollTop = el.scrollHeight
  },
  { deep: true },
)

// Another thread opens where it was left — at its end if it never was. The
// default `pre` flush runs this before the new thread is drawn, so the one
// being left is still on screen to be measured.
watch(
  () => selected.value?.id,
  (id, was) => {
    if (was) remember(was)
    owed = id ? { id, at: threadScrollOf(id) } : null
    stuck.value = !owed || 'bottom' in owed.at
    void nextTick(settle)
  },
  { immediate: true },
)

onMounted(() => void nextTick(settle))
onBeforeUnmount(() => remember(selected.value?.id))

/**
 * Which engines, and the models the installed `claude` offers. Asked again
 * whenever the core comes back (a call made while it was down returns nothing,
 * which left the fallback list up until the tab was reopened) and whenever the
 * window comes back to the front, which is how a `claude update` run in a
 * terminal reaches the picker; one run from Settings says so itself. The core
 * caches by the binary's mtime, so asking again costs a stat.
 */
async function loadEngines(): Promise<void> {
  const r = await guard(() => client.call('agent.engines', undefined))
  if (!r) return
  const first = !engines.value.length
  engines.value = r
  const firstAvailable = r.find((e) => e.available)
  if (first && firstAvailable) engine.value = firstAvailable.id
}
onMounted(() => {
  void loadEngines()
  window.addEventListener('focus', loadEngines)
})
onBeforeUnmount(() => window.removeEventListener('focus', loadEngines))
watch(engineUpdates, () => void loadEngines())
watch(
  () => state.connection,
  (s) => {
    if (s === 'connected' || s === 'outdated') void loadEngines()
  },
)

/* ── §16, what it cost; §6, how full it is ───────────────────────────────
 *
 * The numbers were on the floor: the engine reports usage and cost on every
 * result event and the parser dropped both. §16 asks for cost outright, and
 * §6's whole argument is that a conversation whose window is filling up is one
 * about to drift — which nobody can act on if nothing says it.
 */

/**
 * 15535 → "15.5k", 228_400 → "228k".
 *
 * The decimal is kept to 100k because that is the range a context meter lives
 * in: rounding 15.5k to "16k" throws away precision exactly where the number
 * is being watched change.
 */
function k(n: number): string {
  if (n < 1000) return String(n)
  const t = n / 1000
  return (t < 100 ? t.toFixed(1) : Math.round(t)) + 'k'
}


/** Where the conversation stands against its window and its compaction point. */
const ctx = useContextLevel(selected)

/**
 * §6 — "vider devient gratuit : la conversation part, la mémoire reste."
 *
 * The threshold is where a window stops being a curiosity and starts being the
 * reason answers are getting worse. Said once, with the two things that
 * actually help beside it, rather than as a colour nobody has been taught.
 */
const crowded = computed(() => ctx.value?.warn ?? false)

/** Either answer is a turn of its own, so neither goes while one is running. */
const crowdBusy = computed(() => !!selected.value && isBusy(selected.value))

/** Who asked for a compaction, for the tooltip on its line. */
function compactWhy(why?: 'asked' | 'limit' | 'pause'): string {
  if (why === 'pause') return 'Left for almost an hour: summarised while it was still cheap to read (Settings, Agents)'
  if (why === 'limit') return 'It reached the context limit (Settings, Agents)'
  return 'The agent carries on from a summary of the conversation'
}

/** `/compact`, sent the way the typed command is. */
function compactNow(): void {
  const s = selected.value
  if (s && !isBusy(s)) void sendTurn(s.id, '/compact', [])
}

/* ── presentation ──────────────────────────────────────────────────────── */

/**
 * The whole of when, in the reader's own locale — for the tooltip only.
 *
 * It used to stand in the row beside the relative time: "11h ago · 20 sep,
 * 21:41", which is the same fact twice, one of them in a form nobody reads
 * until they have a reason to. "11h ago" is what anyone actually wants; the
 * clock is what they check when the answer is "no, the other one", and a
 * pointer resting on the words is exactly that moment. So it is said in full
 * there — weekday, date, year, to the second — rather than abbreviated to fit
 * a line it no longer has to fit in.
 */
function stamp(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

function ago(ts: number): string {
  const m = Math.floor((now.value - ts) / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return m + 'm ago'
  const h = Math.floor(m / 60)
  return h < 24 ? h + 'h ago' : Math.floor(h / 24) + 'd ago'
}
</script>

<template>
  <div
    class="agent"
    :class="{ over, passive }"
    @mousedown.capture="activate"
    @focusin="activate"
    @dragenter="onDragEnter"
    @dragover.prevent
    @dragleave="onDragLeave"
    @drop.prevent="onDrop"
  >
    <!-- Where a file will go, said over the whole column: everything in it,
         the box included, goes under one veil, so the only thing that reads
         is the sentence on it. Nothing moves but the fade. -->
    <Transition name="veil">
      <div v-if="over" class="dropzone" aria-hidden="true">
        <div class="droplabel">
          <Paperclip class="dropic" />
          <span class="dropword">Drop to attach</span>
          <span class="drophint">{{ selected ? 'to the next turn' : 'to the new conversation' }}</span>
        </div>
      </div>
    </Transition>
    <!-- The scope and the two instruments moved up into the column's own bar
         (ContextPanel): they said "this is what you are on", which is what
         that line already said, one row higher. What is left here is what only
         a conversation can say — the scope's own warnings. -->
    <!-- How many repositories the scope covers moved into the scope line above
         (ContextPanel): it is a fact about what you are standing on, and it was
         costing a whole row of the conversation to say a number. -->

    <!-- §7 — a lock in the way used to be a banner here too. It is the lock
         on the bar now (LockChip), which says the same thing on the line that
         names what is locked, and the send button says why it will not go. -->
    <!-- Standing on a default branch used to be a full-width banner here,
         over every conversation, saying an unchanging sentence nobody had
         asked twice. It is a fact about where you are standing rather than
         about the conversation, and it is one glyph on the line that says
         where you are standing now (ContextPanel). -->

    <!-- The memory was an overlay here, over the conversation, on the rule
         that the chat gets the width. It is a document you read *while*
         writing a prompt, which is the one thing an overlay cannot let you
         do — so it is a tool in the review column now (ReviewTools), beside
         the thread rather than on top of it. -->

    <!-- Every conversation on this scope used to be a third full-height panel
         here, opened *instead of* the thread. It is a drawer at the top of
         this column now (ContextPanel), so the thread it is a way back into
         stays on screen while you look for it. -->

    <!-- The conversation. Nothing yet: the composer is the page, the way a new one is
         a question and a box under it. -->
    <div v-if="!selected" class="hero">
      <div class="heroinner">
        <!-- The one screen in the app that is nothing but an invitation, so
             it is the one that gets to say the app's name in full. The
             question stays under it rather than instead of it: the wordmark
             says where you are, and only the line says what it will act on. -->
        <Wordmark :height="48" class="wm" />
        <p class="invite">
          What should
          <span class="target">{{ label.name }}</span>
          do?
        </p>

        <Composer
          ref="composer"
          big
          mode="start"
          :disabled="!canSend"
          :why="lockedWhy"
          :sources="sources"
          :engines="engines"
          :engine="engine"
          :scope="scope"
          placeholder="Describe the change. @ for files, tickets and more, ⏎ to start, ⌘⏎ for a new line."
          @update:engine="engine = $event"
          @send="send"
        />
      </div>
    </div>

    <!-- A thread. The exchange, then the box to continue it. -->
    <template v-else>
      <!-- Out of the scroller rather than sticky inside it: the conversation
           below is a centred column with air on both sides now, and a bar that
           lives in that column would either be as narrow as the text or have
           to fight its way back out with negative margins. -->
      <div v-if="!bare" class="tbar">
        <!-- No dot here: the word beside the title says the state, and the
             dot said it again. The dot stays where there are many rows and no
             room for words — the history list. -->
        <Transition name="name-in" mode="out-in">
          <span v-if="selected.naming" key="naming" class="naming" title="Naming this conversation" />
          <!-- Sized by a ghost of what is typed, so the field is as wide as
               the name and the state word stays beside it. -->
          <span v-else-if="renaming" key="rename" class="trename">
            <span class="ghost" aria-hidden="true">{{ renameDraft || ' ' }}</span>
            <input
              ref="renameEl"
              v-model="renameDraft"
              class="tinput"
              aria-label="Conversation name"
              maxlength="80"
              spellcheck="false"
              @keydown.enter.prevent="commitRename"
              @keydown.esc.stop.prevent="renaming = false"
              @blur="commitRename"
            />
          </span>
          <span v-else key="title" class="ttitle" title="Double-click to rename" @dblclick="startRename">{{ selected.title || 'untitled' }}</span>
        </Transition>
        <!-- Three states, and the difference between the first two is the
             whole of §6's promise about what a session is. Working: a turn
             is in flight. Open: the engine is still here between turns, so
             the next thing said goes straight in — and it is holding this
             scope until it is let go. Neither: it is a thread you can read
             and resume. This said WORKING for the middle one, which is how
             a finished answer came to sit under a word claiming otherwise. -->
        <span v-if="selected.pending.length" class="needs approval chip warn" :title="(asking ? 'The agent asked you something' : 'A tool call is waiting on your answer') + ', above the box'">
          <Hand class="sm" /> needs you
        </span>
        <span v-else-if="isBusy(selected)" class="busytag">
          <Asterisk class="star" />working
        </span>
        <span
          v-else-if="waiting"
          class="busytag idlewait"
          :title="'Still running in the background — it picks the conversation up again when this ends. What you say now goes straight in.\n' + waiting.tasks.map((t) => '• ' + (t.description || t.kind)).join('\n')"
        >
          <Hourglass class="sm" />waiting
        </span>
        <span
          v-else-if="isLive(selected)"
          class="alive"
          title="The engine is still here between turns: the next thing you say goes straight in, and it holds this scope until it is let go"
        >open</span>
        <!-- §6 — only ever on screen because a memory note led here. -->
        <span
          v-else-if="selected.hiddenAt !== null"
          class="alive"
          title="Removed from the list, and kept because its memory's notes name it — it goes when that memory is erased"
        >removed</span>

        <!-- How full the window is and what the thread has cost went down to
             the end of the settings row under the box (ContextMeter): both are
             questions asked while deciding what to type next, and this line is
             three hundred pixels from where that happens. What was left here
             when they went is the thing this bar is for — that a turn ended
             without permission to finish, which used to be hidden behind them
             for the whole of any conversation that had reported usage. -->
        <span v-if="selected.denials.length" class="needs blocked chip warn" :title="'refused: ' + selected.denials.join(', ')">
          <Hand class="sm" /> needs you
        </span>
        <span class="grow" />
      </div>

      <!-- The scroller and the one thing that floats over it. Wrapped, so
           "Latest" is placed against the bottom of the conversation rather
           than measured up from the bottom of the panel: it was a hardcoded
           104px, and the composer stopped being 104px tall the moment its
           background came off. -->
      <div class="scroller" :class="{ gone: selected.hiddenAt !== null }">
        <div ref="scrollEl" class="thread" @scroll.passive="onScroll">

          <!-- §3.4 — what is missing, and why, rather than a thread that looks
               like it was never answered. -->
          <p v-if="rotated" class="rot">
            <Clock class="sm" />
            The journal for this conversation has been rotated out — its turns are
            listed, what was said in them is gone.
          </p>

          <template v-for="(x, i) in exchanges" :key="x.turn.id">
          <!-- §16 — what an undo took away, as one quiet line where it was. -->
          <div v-if="folds[i]" class="fold">
            <Undo2 class="sm" />
            <span>{{ folds[i]!.turns }} turn{{ folds[i]!.turns === 1 ? '' : 's' }} undone</span>
            <button class="lnk" @click="toggleFold(folds[i]!.key)">
              {{ unfolded.has(folds[i]!.key) ? 'Hide' : 'Show' }}
            </button>
            <template v-if="folds[i]!.redo && !queueing && selected.hiddenAt === null">
              <button
                class="lnk"
                title="Bring these turns back, with their files — the agent remembers them again"
                @click="askUndo(selected.id, folds[i]!.redo!, true)"
              >
                Redo
              </button>
            </template>
          </div>
          <div
            v-if="!x.turn.undoneBy || unfolded.has(foldOf[i]!)"
            class="ex"
            :class="{ gone: x.turn.undoneBy }"
            :data-anchor="x.turn.id"
          >
            <!-- The half a person wrote, and its own footer.
                 
                 Only as wide as what is in it, and hovered on its own: the two
                 halves of an exchange carry different controls, and a single
                 hover over the whole turn lit both — so reaching for the copy
                 under an answer also offered an Undo belonging to the question
                 three lines up. -->
            <p v-if="isDocument(x.turn.prompt)" class="undone compacted handoff">
              <BookOpen class="sm" />
              Documentation step — drafting proposals to the docs, for you to accept in the Docs tool
            </p>
            <!-- Nobody asked this one: something it left running ended, and
                 it picked the conversation up on its own. -->
            <p v-else-if="isWake(x.turn.prompt)" class="undone compacted handoff" :title="stamp(x.turn.startedAt)">
              <BellRing class="sm" />
              {{ wakeLine(x.turn.prompt) }}
            </p>
            <div v-else class="ask" data-said="user">
              <!-- What was attached, above the words: the screenshot is the
                   question and the sentence is the caption, not the other way
                   round. Turns from before attachments existed carry none. -->
              <!-- Every picture, once, above the words — and each one labelled
                   with what the sentence calls it. The sentence itself carries
                   the tag rather than the picture: a screenshot dropped into the
                   middle of a paragraph makes the paragraph unreadable, and the
                   thing being said is still a sentence. -->
              <ul v-if="x.turn.attachments?.length" class="sent">
                <Attachment
                  v-for="a in x.turn.attachments"
                  :key="a.id"
                  :file="a"
                  :label="labels(x.turn)[a.id]"
                  @click="showImage(x.turn, a)"
                />
              </ul>
              <div v-if="x.turn.prompt" class="said selectable">
                <template v-for="(part, i) in bubble(x.turn)" :key="i">
                  <span v-if="'text' in part">{{ part.text }}</span>
                  <!-- The tag, as it was written, wearing the chip it wore in
                       the box it was written in — and still the way through to
                       the picture, which is what it replaced. -->
                  <span
                    v-else
                    class="tag"
                    :class="{ pic: part.file.image }"
                    :title="tagTip(part.file)"
                    @click="showImage(x.turn, part.file)"
                  >{{ anchorOf(part.file.handle) }}</span>
                </template>
              </div>

              <!-- §16 — when it was asked, the question itself, the tree as it
                   stood before it, and the way forward again once an undo has
                   happened here. Under the bubble rather than over it: a row of
                   controls above a message is a heading, and this is a footer —
                   the same place the answer keeps its own.

                   The row is always rendered and always this tall, so the feed
                   under it does not move as the pointer crosses a turn: what
                   changes on hover is only whether it is inked. -->
              <div class="exbar">
                <span class="when" :title="stamp(x.turn.startedAt)">{{ ago(x.turn.startedAt) }}</span>
                <button
                  v-if="x.turn.prompt"
                  class="act"
                  :class="{ done: copied === 'q' + x.turn.id }"
                  title="Copy what you asked"
                  aria-label="Copy what you asked"
                  @click="copy('q' + x.turn.id, asked(x.turn), { prompt: x.turn.prompt, attachments: x.turn.attachments ?? [] })"
                >
                  <Check v-if="copied === 'q' + x.turn.id" class="sm" />
                  <Copy v-else class="sm cp" />
                </button>
                <!-- Marks, not sentences. "Undo from here" was the only worded
                     button in a thread, and a row that says one thing in words
                     and two in glyphs reads as a row with a heading on it. The
                     words are in the tooltip, where the other two keep theirs,
                     and the phrasing is unchanged: neither of these does
                     anything on its own — both open the confirmation, and that
                     dialog is where a destructive step gets named in full. -->
                <!-- Neither of these while the turn is running: the agent is
                     writing into those files as the row is drawn, and putting
                     the tree back to before a turn that has not finished
                     restores it under a process that is still editing. The
                     way to stop a turn is the Stop under the box; once it
                     lands, both come back. Copy of what *you* wrote stays —
                     nothing it does touches the tree. Nor on a removed
                     conversation, which is only there to be read. -->
                <!-- A Redo that brings turns back lives on their fold, where
                     they are; this one is for an undo that moved files only. -->
                <button
                  v-if="x.turn.redoable && !x.turn.forgettable && !x.turn.undoneBy && !queueing && selected.hiddenAt === null"
                  class="act"
                  title="Redo — bring back what the undo discarded"
                  aria-label="Redo this turn"
                  @click="askUndo(selected.id, x.turn, true)"
                >
                  <Redo2 class="sm" />
                </button>
                <!-- Offered for every turn the conversation can be taken back
                     to, whether or not it touched a file: taking back a
                     question is most of what undo means here. -->
                <button
                  v-if="(x.turn.restorable || x.turn.forgettable) && !x.turn.undoneBy && !queueing && selected.hiddenAt === null"
                  class="act"
                  :title="
                    x.turn.branched
                      ? 'Undo from here — the conversation goes back to before this turn; files from before the fork stay'
                      : x.turn.forgettable
                        ? 'Undo from here — the conversation and the files go back to before this turn'
                        : 'Undo from here — put the files back to how they were before this turn'
                  "
                  aria-label="Undo from here"
                  @click="askUndo(selected.id, x.turn, false)"
                >
                  <Undo2 class="sm" />
                </button>
                <!-- §16 — a new conversation with everything up to this
                     answer, in a tab of its own; this one stays as it is.
                     Nothing to confirm: nothing is changed or lost. -->
                <button
                  v-if="x.turn.forkable && selected.hiddenAt === null"
                  class="act"
                  title="Fork from here — a new conversation with everything up to this answer"
                  aria-label="Fork from here"
                  @click="forkConversation(selected.id, x.turn.id)"
                >
                  <GitFork class="sm" />
                </button>
              </div>
            </div>

            <!-- The half it answered, with its own footer and its own hover. -->
            <div class="reply" data-said="agent">
            <template v-for="r in x.rows" :key="r.id">
              <!-- No avatar, no badge: what a person wrote is a bubble on the
                   right, so everything at the left margin is the agent by
                   elimination. A glyph per paragraph was a column of purple down
                   a page whose whole job is to be read. -->
              <div v-if="r.kind === 'text'" class="ln" :data-anchor="r.id">
                <AgentMarkdown class="txt" :text="r.text" />
              </div>
              <!-- A card is a thing the agent did, not a thing it said. -->
              <ToolCall
                v-else-if="r.kind === 'call'"
                :data-anchor="r.id"
                class="call"
                :tool="r.call.tool"
                :input="r.call.input"
                :result="r.call.result"
                :denied="r.call.denied"
                :unasked="r.call.unasked"
                :live="x.turn.status === 'running'"
              />
              <ToolGroup
                v-else-if="r.kind === 'group'"
                :data-anchor="r.id"
                class="call"
                :calls="r.calls"
                :live="x.turn.status === 'running'"
                :shots-on-line="shotsIn(r.calls).length > 0"
              >
                <!-- What the agent looked at stays in sight when its calls fold. -->
                <template v-if="selected && shotsIn(r.calls).length" #tail>
                  <BrowserShots :session-id="selected.id" :shots="shotsIn(r.calls)" />
                </template>
              </ToolGroup>
              <BrowserOptions
                v-else-if="r.kind === 'options' && selected"
                :data-anchor="r.id"
                :session-id="selected.id"
                :question="r.question"
                :options="r.options"
                :recommend="r.recommend"
                :can-reply="canReply"
                :answered="i !== exchanges.length - 1"
                @reply="replyWith"
              />
              <QuestionRecord
                v-else-if="r.kind === 'question'"
                :data-anchor="r.id"
                :questions="r.questions"
                :answers="r.answers"
                :state="r.answers ? 'answered' : r.closed ? 'skipped' : x.turn.status === 'running' ? 'waiting' : 'lost'"
              />
              <!-- Where the window stands now, beside where it stood: the
                   whole of what a compaction did, and why it was worth it. -->
              <!-- §6 — what the next agent will know that it would not have. -->
              <p
                v-else-if="r.kind === 'memory'"
                class="undone compacted memo"
                :class="{ cont: r.cont }"
                :data-anchor="r.id"
                :title="r.flag ? 'Flagged, offered for an update when this work is sent or handed off' : 'Written into the shared memory, under ' + r.section"
              >
                <BookMarked class="sm" />
                <span class="memo-sec">{{ r.section }}</span>
                <span class="memo-tx">{{ r.text }}</span>
              </p>
              <!-- §7 — an edit held because another conversation changed the file. -->
              <p v-else-if="r.kind === 'held'" class="undone compacted memo held" :data-anchor="r.id" :title="r.why">
                <Hand class="sm" />
                <span class="memo-sec">Held</span>
                <span class="memo-tx">{{ r.text }}</span>
              </p>
              <!-- §7 — said between two conversations: to one, or from one. -->
              <div v-else-if="r.kind === 'peer'" class="peer" :class="[r.dir, { failed: !!r.failed }]" :data-anchor="r.id">
                <div class="peer-h">
                  <component :is="r.dir === 'in' ? MessageSquareText : Send" class="sm" />
                  <span>{{ r.dir === 'in' ? 'From' : 'To' }}</span>
                  <button class="peer-who" :disabled="!r.whoId" :title="r.whoId ? 'Open it' : undefined" @click="openPeer(r.whoId)">{{ r.who }}</button>
                  <span v-if="r.failed" class="peer-st" :title="r.failed">not sent</span>
                  <span v-else-if="unread(r)" class="peer-st">unread</span>
                  <span class="grow" />
                  <button
                    v-if="r.msgId && r.msgId === lastUnread && selected && !isBusy(selected)"
                    class="peer-go"
                    title="Start a turn here with the message at its top"
                    @click="letAnswer"
                  >
                    Let it answer
                  </button>
                </div>
                <p class="peer-tx">{{ r.text }}</p>
              </div>
              <DocsOfferLine v-else-if="r.kind === 'docsOffer'" :data-anchor="r.id" :offer-id="r.offerId" />
              <p
                v-else-if="r.kind === 'compact'"
                class="undone compacted memo squeeze"
                :data-anchor="r.id"
                :title="compactWhy(r.why)"
              >
                <FoldVertical class="sm" />
                <span class="memo-sec">Compacted</span>
                <span class="memo-tx">{{ r.why === 'pause' ? 'after a pause, ' : '' }}{{ k(r.before) }} → {{ k(r.after) }} tokens</span>
                <button v-if="selected" class="lnk" title="What the agent carried on from" @click="state.summaryOf = { sessionId: selected.id, at: r.at }">Summary</button>
              </p>
              <p
                v-else-if="r.kind === 'tidy'"
                class="undone compacted memo"
                :class="{ gone: r.undone }"
                :data-anchor="r.id"
                :title="'Handed to each conversation: ' + k(Math.round(r.before / 3.6)) + ' → ' + k(Math.round(r.after / 3.6)) + ' tokens. What was retired is under Past.'"
              >
                <BookMarked class="sm" />
                <span class="memo-sec">Memory tidied</span>
                <span class="memo-tx">{{ tidyLine(r) }}</span>
                <button v-if="!r.undone" class="lnk" @click="untidy(r.tidyId)">Undo</button>
              </p>
              <!-- It happened to the code, so it is a line in the thread rather
                   than a toast that has since gone. -->
              <p v-else-if="r.kind === 'revert'" class="undone" :data-anchor="r.id">
                <component :is="r.redo ? Redo2 : Undo2" class="sm" />
                {{ r.files }} file{{ r.files === 1 ? '' : 's' }}
                {{ r.redo ? 'brought back to after this turn' : 'put back to before this turn' }}<template
                  v-if="r.workspaces > 1"
                >, across {{ r.workspaces }} repositories</template>
              </p>
            </template>

            <!-- The sentence as it is being written. Same shape as a finished
                 message on purpose: it *is* that message, a moment early, and the
                 durable event replaces it in place without anything moving. -->
            <div v-if="typed && i === exchanges.length - 1" class="ln">
              <AgentMarkdown class="txt" :text="typed" live />
            </div>

            <!-- The turn, while it is still happening: what it is doing, how
                 long it has been at it, and how much is written. At the bottom of
                 the turn because that is where the next thing will appear — it is
                 the line the answer is being written onto.

                 It says nothing about how to stop: the way out is under the box,
                 where the hand already is, and a third Stop on this screen would
                 make all three easier to miss. -->
            <p v-if="x.turn.status === 'running' && pending.length" class="pulse asking">
              <Hand class="star" />
              <span class="verb">{{ asking ? 'Waiting for your answer' : 'Waiting for you to allow ' + toolTitle(pending[0]!.tool, pending[0]!.input) }}</span>
              <span class="sep">•</span>
              <span class="num">{{ since(pending[0]!.askedAt) }}</span>
            </p>
            <!-- The verb is the phase it is in *now*; the two numbers are the
                 whole turn, from the moment the question went in. They read as
                 one claim — "thinking for 19 minutes" — and they are three, so
                 each one says what it counts on hover. The token figure in
                 particular is everything the engine has written this turn:
                 reasoning and the arguments of every tool call, not the
                 paragraphs on screen, which is why it runs to five figures on
                 a long turn while the answer above it is four lines. -->
            <p v-else-if="x.turn.status === 'running'" class="pulse">
              <Asterisk class="star" />
              <span class="verb">{{ shownDoing }}…</span>
              <span class="sep">•</span>
              <span class="num" :title="'Since the question went in, ' + stamp(x.turn.startedAt) + ' — the whole turn, not this step'">{{ since(x.turn.startedAt) }}</span>
              <template v-if="liveTokens">
                <span class="sep">•</span>
                <span class="num" title="Everything the engine has written this turn — its reasoning and the arguments of every tool call, not only the words on screen">{{ k(liveTokens) }} tokens</span>
              </template>
            </p>
            <!-- The turn is over and something it started is not. Still, not
                 turning: nothing is being written, it is waiting to be called
                 back — and the clock beside it is what says it is alive. -->
            <div v-else-if="waiting && i === exchanges.length - 1" class="bgwait">
              <button
                class="pulse idlewait"
                :aria-expanded="waitOpen"
                :title="waiting.tasks.length === 1 ? 'Show its output' : waitOpen ? 'Fold' : 'Show what is running'"
                @click="pressWaiting"
              >
                <Hourglass class="star" />
                <span class="verb">Waiting on {{ waiting.what }}</span>
                <span class="sep">•</span>
                <span class="num">{{ since(waiting.since) }}</span>
                <ChevronRight class="xs wchev" :class="{ turned: waitOpen && waiting.tasks.length > 1 }" />
              </button>
              <div v-if="waitOpen && waiting.tasks.length > 1" class="bgtasks">
                <button v-for="t in waiting.tasks" :key="t.id" class="bgrow" title="Show its output" @click="logTask = t">
                  <ChevronRight class="xs wchev" />
                  <span class="bgname">{{ t.description || 'A background ' + t.kind }}</span>
                  <span class="num">{{ since(t.startedAt) }}</span>
                </button>
              </div>
            </div>

            <WrapCard
              v-if="i === exchanges.length - 1 && shownWrap"
              :wrap="shownWrap"
              :can-reply="canReply"
              :target="gitTarget"
              :running="gitRunning"
              @reply="replyWith"
              @git="runGit"
              @dismiss="hideWrap"
            />

            <!-- The answer's own footer, and only what can be done to it.
                 
                 It used to be a receipt — context, output, elapsed, cost, four
                 numbers under every answer in the thread. They were quiet and
                 they were still a column of arithmetic down a page whose whole
                 job is to be read, and they are said better in one place than
                 in twenty: the meter under the box carries the conversation's
                 cost and the last turn's figures, which is where anyone asking
                 the question is already looking.

                 Nothing at all while the turn is running. It appeared the
                 moment the first paragraph landed, so an answer still being
                 written — with the live line under it saying so — offered a
                 Copy that would hand over half of it, silently. A footer is
                 what goes *under* a finished answer; the turn above still has
                 its own line, and every earlier answer keeps its button. -->
            <!-- Nor while it is waiting on something it left running: the
                 answer above is not its last word yet. -->
            <div
              v-if="x.turn.status !== 'running' && !(waiting && i === exchanges.length - 1) && (answered(x) || x.turn.endedAt)"
              class="rbar"
            >
              <!-- When the answer landed, which is not when the question was
                   asked: a turn that took four minutes has two times, and the
                   one that matters at this end of it is this one. Absent while
                   the turn is still running — the line above is already saying
                   how long it has been at it, live. -->
              <span v-if="x.turn.endedAt" class="when" :title="stamp(x.turn.endedAt)">
                {{ ago(x.turn.endedAt) }}
              </span>
              <button
                v-if="answered(x)"
                class="act"
                :class="{ done: copied === 'a' + x.turn.id }"
                title="Copy the answer — the words, without the tool calls"
                aria-label="Copy the answer"
                @click="copy('a' + x.turn.id, answered(x))"
              >
                <Check v-if="copied === 'a' + x.turn.id" class="sm" />
                <Copy v-else class="sm cp" />
              </button>
            </div>
            </div>
          </div>
          <!-- §16 — the fork's own conversation starts under this line. -->
          <div v-if="i === forkedAt" class="fold forked">
            <GitFork class="sm" />
            <span>Forked from</span>
            <button class="lnk" title="Open it" @click="openForkedFrom">
              {{ selected.forkedFrom?.title || 'another conversation' }}
            </button>
          </div>
          </template>

          <!-- Said, and not yet asked. In the shape of a question because that
               is what it is, and dimmed because the engine has not seen it. -->
          <!-- Drawn the way it will be once it goes in: the pictures above,
               the `#tags` as chips, so nothing changes shape when it lands. -->
          <div v-for="(q, i) in queued" :key="'q' + i" class="ex">
            <div class="ask queued" data-said="user">
              <ul v-if="q.attachments.length" class="sent">
                <Attachment
                  v-for="a in q.attachments"
                  :key="a.id"
                  :file="a"
                  :label="labels(q)[a.id]"
                  @click="showImage(q, a)"
                />
              </ul>
              <div v-if="q.prompt" class="said pending selectable">
                <template v-for="(part, j) in bubble(q)" :key="j">
                  <span v-if="'text' in part">{{ part.text }}</span>
                  <span
                    v-else
                    class="tag"
                    :class="{ pic: part.file.image }"
                    :title="tagTip(part.file)"
                    @click="showImage(q, part.file)"
                  >{{ anchorOf(part.file.handle) }}</span>
                </template>
              </div>
              <!-- Where a sent turn keeps its time: what this one is, and the
                   one thing that can be done to it. -->
              <div class="exbar queued">
                <span class="when" title="Goes in when this turn ends"><Clock class="cl" /> Queued</span>
                <button class="act" title="Take this back before it goes in" aria-label="Take this back" @click="unqueue(q.key)">
                  <X class="sm" />
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- Only when it would otherwise be a surprise: while you are at the
             bottom the thread follows on its own and this says nothing. -->
        <button v-if="!stuck" class="jump" @click="toBottom">
          <ArrowDown class="sm" /> Latest
        </button>

        <!-- Over whatever is selected in the thread: the passage goes into the
             box below as a `#ref` chip, the way a screenshot goes in as one. -->
        <SelectionActions :root="scrollEl" @reference="refer" />

        <!-- §6 — opened from a memory note: removed, and kept only because
             the note names it. Nothing is said into it from here, so there is
             no box: the thread fades out into the one thing left to do. -->
        <div v-if="selected.hiddenAt !== null" class="removed">
          <EyeOff class="sm" />
          <span title="Kept because its memory's notes name it — it goes when that memory is erased">Conversation removed</span>
          <button class="lnk" @click="restoreConversation(selected.id)">Restore</button>
        </div>
      </div>

      <footer v-if="selected.hiddenAt === null" class="foot">
        <!-- Your note from its tab, kept where you pick it back up. A status
             with no note is already on the tab: nothing more to say here. -->
        <button
          v-if="selected.mark?.note"
          class="markline"
          :class="markClass(selected.mark.kind)"
          :title="'The next turn you send clears it'"
          @click="openMarkMenu($event, selected.id)"
        >
          <span class="mpill">
            <component :is="markIcon(selected.mark.kind)" />
            {{ markWord(selected.mark.kind) }}
          </span>
          <span class="mnote">{{ selected.mark.note }}</span>
        </button>

        <QuestionAsk
          v-if="selected && asking"
          :session-id="selected.id"
          :request="pending[0]!"
          :more="pending.length - 1"
        />
        <PermissionAsk v-else-if="selected && pending.length" :session-id="selected.id" :requests="pending" />

        <!-- §6 — "vider devient gratuit : la conversation part, la mémoire
             reste". Docked on the box, because the answer is typed there:
             Hand off is /next (the memory first, then a new conversation
             from it), Compact is /compact now rather than mid-turn. -->
        <div v-if="crowded && ctx" class="crowd">
          <svg class="cring" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="6" />
            <circle class="fill" cx="8" cy="8" r="6" pathLength="100" :stroke-dasharray="(ctx.nearCompact ? ctx.ofLimit : ctx.pct) + ' 100'" />
          </svg>
          <span v-if="ctx.nearCompact" class="say"><b>{{ k(ctx.toCompact ?? 0) }}</b> left before it compacts</span>
          <span v-else class="say">The window is <b>{{ ctx.pct }}%</b> full</span>
          <button
            class="btn ghost"
            :disabled="crowdBusy"
            title="Summarise the conversation now, between turns (/compact). A summary loses detail."
            @click="compactNow"
          >Compact</button>
          <button
            class="btn primary"
            :disabled="crowdBusy"
            title="Write what matters to the memory, then start a new conversation from it (/next)"
            @click="clearThread('handoff')"
          >{{ handingOff === selected.id ? 'Handing off' : 'Hand off' }}</button>
        </div>

        <Composer
          ref="composer"
          :draft-key="myKey"
          :mode="queueing ? 'queue' : continuing ? 'continue' : 'start'"
          :disabled="!canSend"
          :why="lockedWhy"
          :busy="queueing"
          :sources="sources"
          :session="selected"
          :scope="scope"
          :engines="engines"
          @stop="stopConversation(selected.id)"
          :placeholder="
            queueing
              ? 'Queue your next message'
              : continuing
                ? 'Reply, or @ for files, tickets and more'
                : 'This conversation cannot be resumed; ⏎ opens a new one'
          "
          @send="send"
        />
      </footer>
    </template>
    <TaskLogDialog
      v-if="logTask && selected"
      :session-id="selected.id"
      :task="logTask"
      :running="logRunning"
      @close="logTask = null"
    />
  </div>
</template>

<style scoped>
.agent { position: relative; display: flex; flex-direction: column; height: 100%; min-height: 0; }
/* A file is over the conversation: the whole column is the target, so the
   whole column says so — a still outline, nothing that moves. The composer
   lights inside it, where the file will land. */
.agent.over * { pointer-events: none; }
.dropzone {
  position: absolute;
  inset: 10px;
  z-index: 20;
  display: grid;
  place-items: center;
  border: 2px dashed var(--accent);
  border-radius: var(--radius-lg);
  background: color-mix(in srgb, var(--accent) 9%, transparent);
  /* The dialogs' own veil, so a drop reads as the same kind of moment. */
  backdrop-filter: blur(6px) saturate(1.1);
}
/* Straight on the veil, no card: the blur is what makes it legible. */
.droplabel { display: flex; flex-direction: column; align-items: center; gap: 6px; }
.dropic { width: 22px; height: 22px; color: var(--accent); }
.dropword { font-size: 15px; font-weight: 600; color: var(--text); }
.drophint { font-size: 12px; color: var(--text-muted); }
.veil-enter-active, .veil-leave-active { transition: opacity var(--dur-1) var(--ease-soft); }
.veil-enter-from, .veil-leave-to { opacity: 0; }
.grow { flex: 1; }

/* ── memory / history, over the conversation ─────────────────────────── */
.obody.convos { overflow-y: auto; padding: 10px 12px 20px; display: flex; flex-direction: column; gap: 4px; }
.none { margin: 8px 6px; color: var(--text-dim); font-size: var(--fs-xs); }

.conv {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  text-align: left;
}
.conv:hover { background: var(--hover); }
.conv.on { background: var(--selected); border-color: var(--accent-soft); }
.crow { display: flex; align-items: center; gap: 8px; font-size: 10px; color: var(--text-dim); }

/* One glyph, three tints: the agent's own colour when it simply answered, and
   the warning ramp when it stopped on something only a person can settle. */
.needs { display: inline-flex; align-items: center; }
.needs .lucide { width: 12px; height: 12px; stroke-width: 2.4; }
.needs.reply { color: var(--agent); }
.needs.blocked { color: var(--warn); }
.needs.approval { color: var(--warn); }
.needs.failed { color: var(--danger); }
.ceng { font-weight: 600; color: var(--text); font-size: 11px; }
.ctitle {
  font-size: var(--fs-xs);
  color: var(--text-muted);
  line-height: 1.45;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* ── the empty conversation: the question is the page ────────────────── */
.hero {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}
.heroinner { width: 100%; max-width: 620px; }
.wm {
  /* The gap tracks the mark: at 48 the wordmark is its own block rather than a
     heading, and 10px under it read as the line being a subtitle glued to the
     logo instead of the question it is. */
  margin: 0 auto 24px;
  color: var(--brand-ink);
  --wm-lead: var(--accent);
}
/* Demoted from the 26px headline it was when it *was* the hero: above it now
   stands a mark cut on a 12-row grid, and a line of type at display size
   beside pixel letterforms makes both look like a mistake. Quiet, and one
   step up from the guard line under the composer. */
/* `invite`, not `ask`: the asked half of an exchange four hundred lines below
   is also `.ask`, it is declared later, and it won — so the one line on the
   empty screen was being laid out as a chat bubble: a column, right-aligned,
   capped at 76% of the panel, three words on three lines against the far
   edge. Two different things never share a class name in one sheet. */
.invite {
  display: flex;
  align-items: baseline;
  justify-content: center;
  gap: 5px;
  flex-wrap: wrap;
  margin: 0 0 28px;
  font-size: var(--fs-md);
  font-weight: 450;
  color: var(--text-muted);
}
.invite .target { color: var(--accent); font-weight: 550; }


/* ── a thread ────────────────────────────────────────────────────────────
 *
 * The conversation is a column of a fixed measure, centred, with the panel's
 * width falling away on both sides. It used to run the full width of whatever
 * the splitter gave it, which on a wide window is a 1400px line of prose —
 * about twice what anyone reads comfortably, and the reason a long answer felt
 * like a wall. The number is a measure, not a look: ~90 characters at this
 * size, which is the top of the range typography has agreed on for a century.
 *
 * Applied to the children rather than to a wrapper so the scrollbar stays at
 * the panel's edge, where the eye expects it, instead of at the column's.
 */
.thread {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 20px var(--pad) 26px;
  /* Both edges, so the column stays centred on the *panel* rather than on
     whatever is left of it once the scrollbar has taken its side. Without this
     the conversation sat half a scrollbar to the left of the box it is typed
     into — close enough to look like a mistake and not close enough to be one. */
  scrollbar-gutter: stable both-edges;
  /* A pasted URL or hash has no break in it, and without this it set the
     width of its bubble — past the 76%, past the column, into a sideways
     scrollbar for the whole thread. `anywhere` rather than `break-word`
     because only `anywhere` lowers the min-content width that `fit-content`
     sizes the bubble from. Code blocks keep `white-space: pre` and scroll in
     their own box, so they are untouched. */
  overflow-wrap: anywhere;
}
.thread > * {
  width: 100%;
  max-width: var(--measure);
  margin-left: auto;
  margin-right: auto;
}
.agent { --measure: 780px; --pad: 20px; }
/* §7 — side by side: the half you are not typing in. Its box is a real one;
   clicking into it makes it the half you are typing in. */
.agent.passive .thread { opacity: 0.86; }

.tbar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 9px;
  /* A stated height, not one that falls out of what happens to be in it.
     Padding around the tallest child made the bar 49px while a conversation was
     live — the stop button is 28 — and 41px the moment that button went away,
     with the pair floating over it (ContextPanel) still measured from the top
     at 10. So the ✕ sat two pixels off the bottom edge of a bar it was supposed
     to be centred in, and only on the threads that had finished. `--band-h` is
     that tall case made permanent, and the tab strip beside this one is held to
     the same figure so the two rules fall on one line (tokens.css).
     Drawn only in a side-by-side pane; a single pane has the tab bar. */
  height: var(--band-h);
  padding: 0 20px;
  background: var(--surface-work);
  border-bottom: 1px solid var(--line-soft);
}
.ttitle {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* The name, being typed over: a field, and unmistakably one — the sunken
   ground and accent ring every other input has (base.css `.input:focus`). The
   letters do not move: the negative margin is the field's own padding and
   border. The ghost holds the width; the input lies over it. */
.trename {
  position: relative;
  min-width: 120px;
  max-width: 100%;
  margin-left: -9px;
  padding: 3px 8px;
  overflow: hidden;
  border: 1px solid var(--accent);
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
  box-shadow: 0 0 0 3px var(--accent-soft);
  font-size: var(--fs-sm);
  font-weight: 600;
}
.trename .ghost {
  display: block;
  visibility: hidden;
  white-space: pre;
  padding-right: 2px;
}
.tinput {
  position: absolute;
  inset: 0;
  width: 100%;
  padding: 0 8px;
  border: 0;
  border-radius: 0;
  outline: 0;
  background: none;
  box-shadow: none;
  font: inherit;
  color: var(--text);
}
/* `busytag`, not `live` — for the same reason the one below is not `open`.
   A scoped style also lands on a child component's *root* element, and
   `AgentMarkdown` puts `live` on its root while a message is streaming: this
   rule was setting the answer being written in UPPERCASE PURPLE and letting it
   snap back to prose the moment the durable event replaced the draft.

   Two collisions in this one file is a pattern, not bad luck. Before naming a
   class here, check it against the root classes of everything this template
   renders: AgentMarkdown (md / live), ToolCall (tc / failed / pending),
   ToolGroup (tg / bad), Composer (composer / big / planning). */
.busytag {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  font-weight: 600;
  color: var(--agent);
}
.busytag.idlewait { cursor: default; }
.busytag.idlewait .sm { width: 12px; height: 12px; }
/* Alive between turns: a fact, in a word, at the weight of a fact. No
   pulse — nothing is happening, and an animation is a claim that something
   is.

   Named `alive` and not `open`, which is what it says: a scoped style also
   lands on a child component's *root* element, and `ToolGroup`'s root carries
   `open` when it is unfolded — so `.open { text-transform: uppercase }` here
   was silently shouting every expanded tool's output three levels down. Any
   class in this file that could also be a child's root class is a collision
   waiting to happen. */
.alive {
  flex: none;
  font-size: 10px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-dim);
  cursor: default;
}

/* The one moving thing in the window, and it moves only while a turn does.
   Turning rather than blinking: a blink is a warning light, and this is the
   opposite — it is the window saying it is still with you. */
.star {
  width: 13px;
  height: 13px;
  stroke-width: 2.4;
  animation: turn 2.6s linear infinite;
}
@keyframes turn {
  to { transform: rotate(360deg); }
}
/* Someone who has asked for less motion gets a steady mark, not a missing one. */
@media (prefers-reduced-motion: reduce) {
  .star { animation: none; }
}
.tbar .needs.chip { flex: none; height: 20px; padding: 0 8px; font-size: 10px; }

/* One clear gap between exchanges, and none of the smaller ones inside a turn
   pretending to be it. */
.ex + .ex { margin-top: 26px; }

/* ── the two halves of an exchange ───────────────────────────────────────
 *
 * Each is its own box, and each is hovered on its own. It was one region over
 * the whole turn, which meant the pointer anywhere in an answer also lit an
 * Undo belonging to the question above it — two different things to do, one
 * of them destructive, offered by the same gesture.
 *
 * The asked half is sized to what is in it rather than to the column, so the
 * region that lights is the bubble and its footer, not the empty half of the
 * line beside them. `fit-content` takes the wider of the bubble and the row
 * under it; the 76% it is capped at is the bubble's own old maximum. */
.ask {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  width: fit-content;
  max-width: 76%;
  /* The gap between the halves, paid once here rather than by the bubble:
     the bubble is no longer the last thing in this half. */
  margin: 0 0 14px auto;
}
/* Inside the column the two of them are already at the right edge and already
   bounded by it, so their own margin-auto and 76% would be a second, smaller
   measure inside the first. */
.ask .sent, .ask .said { margin-left: 0; margin-right: 0; max-width: 100%; }
.ask .sent, .ask .said, .ask .sent:last-child { margin-bottom: 3px; }
/* What was asked reads as said, not as logged: it is the only thing on the
   page a person wrote. */
/* Beside the bubble and on its side of the column: what was attached is part
   of what was said, so it hangs off the same margin rather than starting a
   second conversation down the left. */
.sent {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
  margin: 0 0 6px auto;
  padding: 0;
  max-width: 76%;
  list-style: none;
}
/* Nothing was typed with them, so the files *are* the turn and carry the gap
   the bubble would have paid. */
.sent:last-child { margin-bottom: 14px; }

/* The same chip the composer draws over the token, now that it can be a real
   element rather than a background painted under a textarea. */
.tag {
  display: inline-block;
  padding: 0 5px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg);
  font-size: 0.92em;
  line-height: 1.35;
  white-space: nowrap;
}
/* Every tag opens — a picture into the viewer, a paste or a file as text —
   so every one points the way a button does. */
.tag { cursor: pointer; }
.tag.pic:hover { border-color: var(--line-strong); background: var(--hover); }

.said {
  margin: 0 0 14px auto;
  max-width: 76%;
  width: fit-content;
  padding: 7px 12px;
  border-radius: var(--radius);
  background: var(--accent-soft);
  color: var(--text);
  font-size: var(--fs-sm);
  line-height: 1.55;
  white-space: pre-wrap;
}
/* ── the turn in flight ─────────────────────────────────────────────────
 *
 * The one line on the page that is about *now*: what it is doing, how long it
 * has been at it, how much is written. It is the only arithmetic left in a
 * thread — the receipt that used to follow it under every landed turn is in
 * the meter under the box, where the same question is asked once instead of
 * once per answer. The numbers sit on tabular figures so a count climbing does
 * not shuffle the words after it. */
.pulse {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 10px 0 2px;
  font-size: var(--fs-sm);
  color: var(--text-muted);
}
.pulse .star { flex: none; width: 15px; height: 15px; color: var(--agent); }.pulse .verb { color: var(--text); font-weight: 550; }
.pulse .sep { color: var(--text-dim); opacity: 0.6; font-size: 0.8em; line-height: 1; }
.pulse .num { color: var(--text-dim); font-variant-numeric: tabular-nums; }
/* Stopped on a question for you: the hand holds still — nothing is being done
   until you answer, and a spinning mark would say otherwise. */
.pulse.asking .star { color: var(--warn); animation: none; stroke-width: 1.75; }
/* Waiting on something it left running: a still mark, the verb allowed to
   ellipsise — a command's description can run to a sentence. */
.pulse.idlewait .star { width: 13px; height: 13px; animation: none; stroke-width: 1.75; }
.pulse.idlewait .verb { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pulse.idlewait .sep,
.pulse.idlewait .num { flex: none; }
/* A button that reads as the line it was. */
button.pulse.idlewait {
  max-width: 100%;
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  font-size: var(--fs-sm);
  text-align: left;
  cursor: pointer;
}
.wchev { flex: none; color: var(--text-dim); transition: transform var(--dur-1) var(--ease-soft); }
.wchev.turned { transform: rotate(90deg); }
button.pulse.idlewait .wchev { opacity: 0; }
button.pulse.idlewait:hover .wchev,
button.pulse.idlewait[aria-expanded='true'] .wchev { opacity: 1; }
.bgtasks { margin: 6px 0 0 23px; }
.bgrow {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 3px 0;
  border: 0;
  background: none;
  font: inherit;
  font-size: var(--fs-sm);
  color: var(--text-muted);
  text-align: left;
  cursor: pointer;
}
.bgrow:hover { color: var(--text); }
.bgname { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bgrow .num { flex: none; margin-left: auto; color: var(--text-dim); font-variant-numeric: tabular-nums; }

/* ── §16, the receipt ─────────────────────────────────────────────────────
 *
 * Under the turn, at the weight of a footnote: worth being able to find, never
 * worth reading before the answer it belongs to.
 */
/* The mirror of `.exbar` on the other side of the exchange: a stated height
   that is always there, and ink only while this half is under the pointer. */
.rbar {
  display: flex;
  align-items: center;
  min-height: 20px;
  margin-top: 2px;
  opacity: 0;
  transition: opacity var(--dur-1) var(--ease-soft);
}
.reply:hover .rbar, .reply:focus-within .rbar { opacity: 1; }
.rbar .act { padding: 3px 6px; }

/* ── what you can do to an exchange ──────────────────────────────────────
 *
 * Four buttons, one shape: copy the question, redo, undo from here, copy the
 * answer. A mark alone, at the weight of everything else on its row, lighting
 * only under the pointer — a labelled button anywhere in a thread is the
 * loudest thing in it, and the row each of these sits in already says which
 * half of the exchange it belongs to. What each one is stays in its tooltip. */
.act {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 3px;
  border-radius: var(--radius-sm);
  color: var(--text-dim);
  transition: color var(--dur-1) var(--ease-soft), background var(--dur-1) var(--ease-soft);
}
.act:hover { color: var(--text); background: var(--hover); }
.act .lucide { width: 12px; height: 12px; }
/* Copy is the one mark here made only of straight edges, and at 12px every one
   of them falls exactly on a pixel boundary (lucide draws it on even units of
   24, halved). On a 1x display a 0.95px stroke centred on a boundary is two
   half-grey pixels — twice as heavy as the arrows beside it. Half a pixel over
   puts each edge on one pixel, but then it is a hard hairline at full ink next
   to curves that antialias soft and a little wide: thinner and darker than its
   row. So it also gets 1.25px of stroke — one full pixel and a faint halo
   either side, which is what a curve looks like. Only at 1x: on a 2x display
   the boundary is already a device pixel and the mark was never wrong. */
@media (max-resolution: 1.5dppx) {
  .act .lucide.cp { transform: translate(0.5px, 0.5px); stroke-width: 2.5; }
}
/* Taken. The app's yes, for the second and a bit the tick is up — and stated
   on the button rather than read off which icon is inside it, because the
   icon set's own class names are not ours to depend on. */
.act.done, .act.done:hover { color: var(--ok); }

/* In the exchange's bar: the same quiet as the timestamp and the undo beside
   it, appearing with them rather than on its own. */
/* The bar inks as one thing, so the marks in it carry no opacity of their
   own — only the room they need to be pressed. */
.exbar .act { padding: 3px 6px; }

/* ── §6, the window ─────────────────────────────────────────────────────── */
/* A tab on the composer's top edge, in the box's own fill: it is about what
   to type next, so it sits on the box rather than over it as a warning. Only
   the number and the ring are amber. */
.foot > .crowd {
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: calc(var(--measure) - 20px);
  padding: 7px 8px 7px 14px;
  border: 1px solid var(--line);
  border-bottom: none;
  border-radius: var(--radius-lg) var(--radius-lg) 0 0;
  background: var(--surface-input);
  font-size: var(--fs-xs);
  color: var(--text-muted);
}
.crowd .say { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.crowd .say b { color: var(--warn); font-weight: 600; font-variant-numeric: tabular-nums; }
.crowd .btn { flex: none; height: 26px; padding: 0 11px; font-size: var(--fs-xs); }
.cring { flex: none; width: 14px; height: 14px; transform: rotate(-90deg); }
.cring circle { fill: none; stroke: var(--line-strong); stroke-width: 2.4; }
.cring .fill { stroke: var(--warn); stroke-linecap: round; }

/* Your own status, as a pill in its colour, and your note beside it. */
.markline {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  margin-bottom: 8px;
  padding: 0 2px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-muted);
  text-align: left;
  --k: var(--text-muted);
}
.markline.tint { --k: var(--st); }
.mpill {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 9px 0 7px;
  border-radius: 999px;
  font-weight: 600;
  color: var(--k);
  background: color-mix(in srgb, var(--k) 13%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--k) 30%, transparent);
  transition: box-shadow var(--dur-1) var(--ease-soft);
}
.mpill .lucide { width: 12px; height: 12px; }
.markline:hover .mpill { box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--k) 60%, transparent); }
.markline:hover .mnote { color: var(--text); }
.markline .mnote { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* ── when it was asked, and the way back before it ───────────────────────
 *
 * Right-aligned over the prompt bubble, and invisible until the exchange is
 * under the cursor: both belong to that turn, and a column of them lit at once
 * would read as a toolbar rather than as an escape hatch.
 */
/* Two things, not four: when it was asked, and what can be done about it.
   The marks are one set and sit at one gap; the room that used to be between
   every pair is kept once, in front of them, as the space that separates the
   fact from the acts.

   The height is stated and unconditional — that is what keeps the thread still
   as the pointer crosses it. Only the ink changes on hover; the row is there,
   and this tall, whether or not anything in it can be seen. */
.exbar {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 2px;
  min-height: 20px;
  opacity: 0;
  transition: opacity var(--dur-1) var(--ease-soft);
}
.ask:hover .exbar, .ask:focus-within .exbar { opacity: 1; }
/* Both footers carry one: when it was asked, when it landed. Roughly, in the
   row; exactly, in the tooltip resting on it — which is why the cursor stays
   an arrow over a word that is not a link and does not select like prose. */
.when {
  margin-right: 8px;
  font-size: 10px;
  color: var(--text-dim);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: default;
}
/* Keyboard reach as well as pointer: an escape hatch you cannot tab to is an
   escape hatch for one kind of person. */

/* ── §16, what an undo took away ─────────────────────────────────────────
 *
 * One line where the turns were, at the weight of the timestamp: neutral ink,
 * because nothing here needs anyone — amber is for that, and a fold is a fact.
 * The rules either side make it read as a seam in the thread rather than as
 * one more thing the agent said. */
.fold {
  display: flex;
  align-items: center;
  gap: 6px;
  /* Auto on both sides, like every other child of the thread: a bare \`0\`
     here overrode the column's centring and ran the rules out to the left
     edge of the panel. */
  margin: 22px auto;
  font-size: 11px;
  color: var(--text-dim);
}
.fold::before, .fold::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--line);
}
.fold::before { margin-right: 8px; }
.fold::after { margin-left: 8px; }
.fold .lucide { flex: none; width: 12px; height: 12px; }
/* The fact, then the two things to do about it, told apart by room and ink
   rather than by a dot between them. The first link keeps its distance from
   the sentence; the second sits beside it as one of a pair. */
.fold span { margin-right: 6px; }
.fold .lnk {
  padding: 2px 7px;
  border-radius: var(--radius-sm);
  font-size: inherit;
  color: var(--text-muted);
  transition: color var(--dur-1) var(--ease-soft), background var(--dur-1) var(--ease-soft);
}
.fold .lnk:hover { color: var(--text); background: var(--hover); }
/* A conversation's name can be a sentence long; the rules keep their room. */
.fold.forked .lnk {
  max-width: 40%;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
/* Unfolded to be read, not to be worked on: dimmed, and nothing under it can
   be pressed except the copy buttons, which take nothing from anyone. */
.ex.gone { opacity: 0.5; }

/* What an undo left behind, in the thread, at the weight of a fact. */
.undone {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 10px 0;
  padding: 5px 9px;
  border-left: 2px solid var(--warn);
  font-size: 11px;
  color: var(--text-muted);
  background: var(--warn-soft);
}
.undone .lucide { flex: none; color: var(--warn); }
/* Nothing to watch out for: amber is for "something needs you". */
.undone.compacted { border-left-color: var(--line-strong); }
.undone.compacted .lucide { color: var(--text-dim); }
/* A tidy taken back: still said, at half the weight. */
.undone.gone { opacity: 0.55; }
.undone .lnk { margin-left: auto; flex: none; }
/* A memory note: the section as a quiet label, the line itself one row that
   ellipsises — the whole of it is in the Memory tool, a click away. */
.undone.memo { min-width: 0; }
/* Nothing here needs you, and nothing here opens: the tool fold's row —
   its measure, its size, its muted ink — with the book where its chevron is,
   and none of the box a warning line wears. */
.undone.memo,
.undone.handoff {
  gap: 7px;
  margin: 8px 0;
  padding: 5px 8px 5px 4px;
  border-left: none;
  border-radius: var(--radius-sm);
  background: none;
  font-size: var(--fs-xs);
  color: var(--text-muted);
}
.undone.memo .lucide,
.undone.handoff .lucide { width: 11px; height: 11px; color: var(--text-dim); }
.memo-sec { flex: none; color: var(--text-dim); font-weight: 600; }
/* A second note under the same heading: the book and the label stay in
   place, unseen, so its words start where the first one's did. */
.undone.memo.cont { margin-top: -6px; }
/* The one line that changes what the agent remembers of the whole
   conversation: the book's quiet row, with its mark and word in the accent. */
.undone.memo.squeeze .lucide,
.undone.memo.squeeze .memo-sec { color: var(--accent); }
.undone.memo.cont .lucide,
.undone.memo.cont .memo-sec { visibility: hidden; }
.memo-tx { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* §7 — a message between two conversations: something said, so it is a
   quote with its sender, not a tool card. Unread ones keep the accent. */
.peer {
  margin: 10px 0;
  padding: 7px 10px 8px;
  border-left: 2px solid var(--line-strong);
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  background: var(--panel-raised);
  font-size: var(--fs-sm);
}
.peer.in { border-left-color: var(--accent); }
.peer.failed { opacity: 0.6; }
.peer-h {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 22px;
  font-size: var(--fs-xs);
  color: var(--text-dim);
}
.peer-h .lucide { flex: none; width: 12px; height: 12px; }
.peer-who {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-muted);
  font-weight: 600;
}
.peer-who:not(:disabled):hover { color: var(--text); text-decoration: underline; }
.peer-st { flex: none; color: var(--accent); }
.peer.failed .peer-st { color: var(--warn); }
.peer-go {
  flex: none;
  height: 22px;
  padding: 0 9px;
  border-radius: var(--radius-sm);
  font-size: var(--fs-xs);
  color: var(--accent);
  background: var(--accent-soft);
  transition: background var(--dur-1) var(--ease-soft);
}
.peer-go:hover { background: var(--accent-soft-strong, var(--accent-soft)); filter: brightness(1.15); }
.peer-tx { margin: 4px 0 0; white-space: pre-wrap; color: var(--text); line-height: 1.5; }

/* Queued: the same turn, at the weight of something that has not happened.
   Its footer says so where a sent turn says when, and stays inked: it is the
   turn's state, not an action waiting for the pointer. */
.ask.queued .sent { opacity: 0.6; }
.said.pending {
  background: var(--panel-raised);
  border: 1px dashed var(--line-strong);
  color: var(--text-muted);
}
.exbar.queued { opacity: 1; }
.exbar.queued .when { display: inline-flex; align-items: center; gap: 4px; margin-right: 2px; }
.exbar.queued .cl { width: 11px; height: 11px; }
.exbar.queued .act:hover { color: var(--danger); }

/* §3.4 — the reason a thread is empty, where the thread would be. */
.rot {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0 0 16px;
  padding: 8px 11px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-dim);
  background: var(--panel-raised);
}
.rot .lucide { flex: none; }

/* The scroller and its floating button share a box, so the button is placed
   against the end of the conversation rather than against the bottom of the
   panel. */
.scroller { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }

/* Over the conversation, just clear of the composer: it is about the thread,
   and it must not push the box it sits over. */
.jump {
  position: absolute;
  left: 50%;
  bottom: 14px;
  z-index: 2;
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 11px;
  border-radius: 999px;
  border: 1px solid var(--line-strong);
  background: var(--panel-raised);
  box-shadow: var(--shadow-sm);
  font-size: 11px;
  color: var(--text-muted);
}
.jump:hover { color: var(--text); border-color: var(--accent); }

/* Where the box would be, for a conversation that takes no more turns: the
   thread runs out under a fade to the panel's own surface, and the line sits
   on the part that is already opaque. The fade lets clicks through; only the
   line itself is there to be pressed. */
.removed {
  position: absolute;
  inset: auto 0 0;
  z-index: 1;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  gap: 6px;
  height: 120px;
  padding-bottom: 26px;
  background: linear-gradient(to bottom, transparent, var(--surface-work) 62%);
  font-size: var(--fs-xs);
  color: var(--text-dim);
  pointer-events: none;
}
.removed > * { pointer-events: auto; }
.removed .lucide { flex: none; width: 12px; height: 12px; margin-bottom: 3px; }
.removed .lnk {
  margin: 0 0 -2px 4px;
  padding: 2px 7px;
  border-radius: var(--radius-sm);
  font-size: inherit;
  color: var(--text-muted);
  transition: color var(--dur-1) var(--ease-soft), background var(--dur-1) var(--ease-soft);
}
.removed .lnk:hover { color: var(--text); background: var(--hover); }
/* Room for the last answer to scroll clear of the fade, and "Latest" above it. */
.scroller.gone .thread { padding-bottom: 120px; }
.scroller.gone .jump { bottom: 64px; }

/* What the agent said: plain text at the left margin, no gutter and no glyph.
   The badge that used to sit here is gone — see the template. */
.ln { font-size: var(--fs-sm); line-height: 1.6; margin-bottom: 10px; }
.txt { min-width: 0; }

/* What it *did* is a peer of what it said, on the same margin. */
.call { margin: 0 0 10px; }

/* One surface, top to bottom. The sunken band under the composer drew a second
   panel across the bottom of the window — the box already has a border, and a
   filled tray behind it is the same statement made twice. What is left is a
   hairline, which is only there so a long answer does not run into the box it
   is answered in. */
.foot {
  flex: none;
  /* The scroller above reserves a gutter on each side; this has no scrollbar,
     so it pays for the same inset out of its own padding. That is what puts
     the box on the same axis as the conversation. */
  padding: 12px calc(var(--pad) + var(--sbw)) 14px;
}
/* The same column as the conversation above it: a box that ran wider than the
   text it is about read as a different surface rather than the end of one. */
.foot > * { max-width: var(--measure); margin-left: auto; margin-right: auto; }
/* The docked tab already stands taller than the box: less gap over it, so it
   takes less of the conversation. */
.foot:has(> .crowd:first-child) { padding-top: 10px; }
</style>
