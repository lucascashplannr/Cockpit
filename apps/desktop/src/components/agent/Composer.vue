<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from 'vue'
import {
  CornerDownLeft, FileText, Loader, MessageSquare, Paperclip, Sparkles, Square, SquareSlash, SquareTerminal,
  Ticket, UnfoldVertical, X,
} from '@lucide/vue'
import FileIcon from '../FileIcon.vue'
import {
  accountFor, agentAccounts, chooseAccount, setConversationAccount, attachTicket, ticketDetails, toggleTicket, wantTicket,
  activeDraftKey, attachConversation, attachFiles, attachText, client, dataUrl, detachFile,
  draftKey, engineName, guard, isLive, isLongPaste, lastActivityAt, loadoutChoiceFor, modeFor, openDraftFiles, skillsKey,
  pickMode, placedHandles, projectOfConversation, saveComposer, state, switchMode,
} from '../../core/store.js'
import {
  AGENT_COMMANDS, ANCHOR_PAD, CLAUDE_MODELS, COMMAND_ENGINES, anchorOf, anchorWritten, commandOff, isTracker, parseTicketRef,
  splitPrompt, trackerName,
} from '@cockpit/shared'
import type { AgentCommand, AgentScope, Conversation, DiffFile, EngineModel, PermissionMode, QuoteSource, TicketSummary } from '@cockpit/shared'
import type { DraftFile } from '../../core/store.js'
import { fuzzyFilter } from '../../core/fuzzy.js'
import Picker from './Picker.vue'
import ContextMeter from './ContextMeter.vue'
import EffortSlider from './EffortSlider.vue'
import ModelPicker from './ModelPicker.vue'
import AgentContext from './AgentContext.vue'
import { useAgentContext } from './agentContext.js'
import type { Option } from './Picker.vue'

/**
 * Where the question is written, and everything that shapes the answer.
 *
 * It used to be a bare textarea and two engine buttons, so the three decisions
 * that most change what comes back — which model, how hard it thinks, and
 * whether it may write at all — could only be made by editing the core. They
 * are one row under the box now, because that is where they are decided: per
 * question, not per project.
 */
const props = defineProps<{
  /** The big centred one on an empty conversation, or the one in the footer. */
  big?: boolean
  disabled?: boolean
  /** Why it cannot be sent, when the reason is not simply an empty box. */
  why?: string
  /**
   * Every repository the conversation is scoped to, in the order the engine
   * receives them: the first is its working directory, the rest are handed
   * over explicitly. `@` completes across all of them — a topic spanning two
   * repositories used to complete files from the anchor only, so half of what
   * the conversation could touch could not be named in the box that points
   * it at things.
   */
  sources?: { workspaceId: string; name: string; path: string }[]
  engines?: { id: string; available: boolean; bin: string; models?: EngineModel[] }[]
  engine?: string
  /** `start` opens a conversation, `continue` adds a turn, `queue` waits. */
  mode: 'start' | 'continue' | 'queue'
  /**
   * The conversation this box is continuing, when it is continuing one.
   *
   * Only the meter at the end of the settings row wants it: how full the
   * window is and what the thread has cost are facts about a conversation that
   * exists, so on the invitation — which has no conversation yet — there is
   * nothing to say and the row simply ends one control earlier.
   */
  session?: Conversation | null
  placeholder: string
  /**
   * A turn is in flight.
   *
   * The way out of one belongs here and not only in the bar three hundred
   * pixels up: the box is where you are looking when you decide you have seen
   * enough, and hunting for the stop button is exactly the moment you should
   * not be hunting for anything.
   */
  busy?: boolean
  /** §6 — what the conversation is aimed at: its memory, its repositories. */
  scope?: AgentScope | null
  /**
   * §7 — whose draft this box shows. Side by side, each pane has a box of its
   * own; without it the box is the window's active one.
   */
  draftKey?: string
}>()

/* The draft and the files this box holds, by its own key. */
const boxKey = computed(() => props.draftKey ?? activeDraftKey.value)
const boxDraft = computed<string>({
  get: () => state.drafts[boxKey.value] ?? '',
  set: (v) => {
    state.drafts[boxKey.value] = v
  },
})
const boxFiles = computed<DraftFile[]>({
  get: () => state.attachments[boxKey.value] ?? [],
  set: (v) => {
    if (v.length) state.attachments[boxKey.value] = v
    else delete state.attachments[boxKey.value]
  },
})
const emit = defineEmits<{ send: []; stop: []; 'update:engine': [string] }>()

/** The project, for the `@` list of its other conversations. */
const projectId = computed(() => {
  const sc = props.scope
  if (!sc) return null
  if (sc.kind === 'project') return sc.projectId
  if (sc.kind === 'topic') return state.topics.find((t) => t.id === sc.topicId)?.projectId ?? null
  return state.workspaces.find((w) => w.id === sc.workspaceId)?.projectId ?? null
})

const box = ref<HTMLTextAreaElement | null>(null)

/* ── model and effort ─────────────────────────────────────────────────── */

/**
 * What the installed `claude` offers: the core reads its own picker out of the
 * CLI, so a new model needs nothing from Cockpit, and the one on PATH and the
 * one bundled with the desktop app (often a few versions apart) each offer
 * what they can launch. Nothing to read means `CLAUDE_MODELS`.
 */
const models = computed(() => props.engines?.find((e) => e.id === 'claude')?.models ?? CLAUDE_MODELS)
const EFFORTS = [
  { id: 'low', label: 'Low', hint: 'quick passes' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High', hint: 'the default' },
  { id: 'xhigh', label: 'X-high' },
  { id: 'max', label: 'Max', hint: 'when correctness beats cost' },
  // Not an engine flag: the core runs it at Max and says the word in each turn.
  { id: 'ultracode', label: 'Ultracode', hint: 'fans the work out across agents' },
]

function pickModel(id: string): void {
  state.engineOptions.model = id
  saveComposer()
}
function pickEffort(id: string): void {
  state.engineOptions.effort = id
  saveComposer()
}

/** Only the engines on PATH: one that is not installed is not a choice, and
 *  the Service sheet is where its absence is said. The engine a conversation
 *  already runs on stays listed even if it has since gone missing. */
const engineOptions = computed<Option[]>(() =>
  (props.engines ?? [])
    .filter((e) => e.available || e.id === props.engine)
    .map((e) => ({
      id: e.id,
      label: engineName(e.id),
      hint: e.available ? undefined : 'not installed',
      disabled: !e.available,
    })),
)

/**
 * Who it runs as: an account is an engine and a sign-in together, so this is
 * also how Codex is picked. A conversation under way offers its own engine's
 * accounts only, and a change takes effect from the next turn. Hidden while
 * there is only one account to be.
 */
const accountOptions = computed<Option[]>(() => {
  const all = agentAccounts().filter((a) => !props.session || a.kind === props.session.engine)
  const kinds = new Set(all.map((a) => a.kind))
  return all.map((a) => ({
    id: a.id,
    label: a.name + (kinds.size > 1 && a.kind === 'codex' ? ' · Codex' : ''),
    hint: a.signedIn ? (a.identity ?? a.plan ?? undefined) : 'signed out',
    disabled: !a.signedIn,
  }))
})
const accountValue = computed(() =>
  props.session ? (props.session.account ?? props.session.engine) : (props.scope ? accountFor(props.scope)?.id : undefined),
)
function pickAccount(id: string): void {
  if (props.session) {
    void setConversationAccount(props.session, id)
    return
  }
  if (!props.scope) return
  chooseAccount(props.scope, id)
  const kind = agentAccounts().find((a) => a.id === id)?.kind
  if (kind) emit('update:engine', kind)
}

/* ── @ mentions ───────────────────────────────────────────────────────────
 *
 * The tracked files of every repository in the scope, fetched once per scope
 * and kept: an agent is pointed at code under version control, and offering
 * `node_modules` would bury the three files anyone actually means.
 */
interface FileRef {
  /** The repository it lives in — shown whenever there is more than one. */
  repo: string
  /** Its path inside that repository, which is how anyone thinks of it. */
  rel: string
  /** What is written into the prompt. */
  insert: string
  /** What the fuzzy match runs over. */
  hay: string
  /** Where it is on disk. */
  abs: string
}

const files = ref<FileRef[]>([])
/** Whether the repository has to be named on every row, or is understood. */
const multi = computed(() => (props.sources?.length ?? 0) > 1)

/**
 * Round-robin rather than concatenated: with an empty query the list is the
 * first eight, and appended one repository after another that is eight files
 * from the first repository and none from the second.
 */
function interleave(lists: FileRef[][]): FileRef[] {
  const out: FileRef[] = []
  const longest = lists.reduce((n, l) => Math.max(n, l.length), 0)
  for (let i = 0; i < longest; i++) for (const l of lists) if (l[i]) out.push(l[i]!)
  return out
}

/** The scope this list was asked for, so a slow answer cannot land after a
 *  faster one taken on a different scope. */
let asked = 0

watch(
  () => (props.sources ?? []).map((s) => s.workspaceId).join(),
  async () => {
    const mine = ++asked
    const srcs = props.sources ?? []
    if (!srcs.length) {
      files.value = []
      return
    }
    const lists = await Promise.all(
      srcs.map((s) => guard(() => client.call('fs.tracked', { workspaceId: s.workspaceId }))),
    )
    if (mine !== asked) return
    const many = srcs.length > 1
    files.value = interleave(
      lists.map((list, i) => {
        const s = srcs[i]!
        // By the repository's name: in a topic every checkout carries the
        // topic's branch as its name, so two of them would read the same.
        const repo = state.workspaces.find((w) => w.id === s.workspaceId)?.repoName || s.name
        return (list ?? []).map((rel) => ({
          repo,
          rel,
          // The engine runs in the first path and is handed the rest as whole
          // directories, so a relative path only means anything in the first
          // one. Everywhere else it is named in full, which is the one form
          // that resolves wherever the process happens to be standing.
          insert: i === 0 ? rel : s.path + '/' + rel,
          // Typing the repository's name is a way of narrowing to it, so it
          // is part of what is matched — but only when there is a choice.
          hay: many ? repo + '/' + rel : rel,
          abs: s.path + '/' + rel,
        }))
      }),
    )
  },
  { immediate: true },
)

/**
 * The `@token` the caret is currently inside, if any. The caret position is
 * tracked rather than read on demand: a computed that reaches into the DOM
 * does not re-evaluate when only the selection moves.
 *
 * One door for everything a sentence can point at: files, tickets, other
 * conversations, what is attached to this message, skills (Lucas,
 * 2026-12-09). `#` used to open a second list, of the attachments and skills;
 * it no longer opens anything, so Trello's `#142` and prose stay prose. It is
 * still how a chip is written, which is what the core reads.
 */
const caret = ref(0)
const mention = computed(() => {
  const upto = boxDraft.value.slice(0, caret.value)
  const m = /(^|\s)@([^\s@]*)$/.exec(upto)
  if (!m) return null
  const q = m[2] ?? ''
  // A picked path is written with non-breaking hyphens (see `accept`); it is matched with plain ones.
  return { sigil: '@', query: q.replace(/\u2011/g, '-'), from: upto.length - q.length - 1 }
})

/** What a row of the `@` list is: the list is grouped by it, and ⇥ narrows to one. */
type Kind = 'att' | 'ticket' | 'conv' | 'file' | 'skill'
const KINDS: { kind: Kind; name: string }[] = [
  { kind: 'att', name: 'Attached' },
  { kind: 'ticket', name: 'Tickets' },
  { kind: 'conv', name: 'Conversations' },
  { kind: 'file', name: 'Files' },
  { kind: 'skill', name: 'Skills' },
]

/** One row of whichever list is open. */
interface Row {
  key: string
  /** Which group of the `@` list it is in. */
  kind?: Kind
  /** The last row: the paperclip, for a file that is not attached yet. */
  add?: boolean
  /** What it is called. */
  label: string
  /** Where it is, or what it answers to — the right-hand column. */
  hint?: string
  /** What goes into the prompt after the sigil. */
  insert: string
  /** An attached picture shows itself; everything else shows an icon. */
  pic?: string
  /** A `/` row: accepting it can run it rather than only write it. */
  command?: AgentCommand
  /** Listed but not runnable here, and why — said in the row's tooltip. */
  off?: string
  /** An `@` row that is a conversation rather than a file: accepting it tags it. */
  conversation?: Conversation
  /** A `#` row that is a skill: accepting it makes the turn use that skill. */
  skill?: string
  /** An `@` row that is a ticket, by key: accepting it attaches the ticket as read now. */
  ticket?: string
  /** A ticket's title, beside its key. */
  title?: string
  /** A file changed on this branch: those lead the Files group. */
  changed?: boolean
  /** What an attached row stands for, when it is not a picture or a file: its glyph. */
  glyph?: 'ticket' | 'conv' | 'term'
}

/**
 * The instruction files the engine reads on its own — at a repository's root,
 * or in its `.claude` folder — for the Context popover. Tracked files only,
 * which is what the list holds; a `CLAUDE.local.md` is ignored by git on purpose
 * and so is not seen here.
 */
const GUIDE_FILES = new Set(['CLAUDE.md', 'AGENTS.md', '.claude/CLAUDE.md'])
const guides = computed(() => files.value.filter((f) => GUIDE_FILES.has(f.rel)).map((f) => ({ repo: f.repo, rel: f.rel, path: f.abs })))
/** The repositories' own `docs/` folders: what a conversation may read instead of the project's Docs home. */
const docsFolders = computed(() => {
  const out: { path: string; label: string }[] = []
  for (const s of props.sources ?? []) {
    const repo = state.workspaces.find((w) => w.id === s.workspaceId)?.repoName || s.name
    if (files.value.some((f) => f.abs.startsWith(s.path + '/docs/'))) out.push({ path: s.path + '/docs', label: repo + '/docs' })
  }
  return out
})

/* ── # skills ─────────────────────────────────────────────────────────────
 *
 * `#` already points at what is on this message; a skill is the other thing a
 * message can be given, so it is offered in the same list. Written into the
 * box as a chip like an attachment's, and read by the core, which tells the
 * engine to use that skill on this turn.
 */
const ctx = useAgentContext({
  get session() { return props.session },
  get scope() { return props.scope },
  get sources() { return props.sources },
  get started() { return !!props.session && props.mode !== 'start' },
})
const skillsHere = computed(() => {
  const disk = state.skillsOnDisk[skillsKey((props.sources ?? []).map((s) => s.workspaceId))] ?? []
  const off = new Set(
    props.session && props.mode !== 'start'
      ? (props.session.choice?.skillsOff ?? [])
      : props.scope ? loadoutChoiceFor(props.scope).skillsOff : [],
  )
  const names = [...new Set([...(ctx.loadout.value?.skills ?? []), ...disk.map((x) => x.name)])].filter((n) => !off.has(n))
  /** `anthropic-skills:pdf` is written `#pdf` when no other skill ends that way. */
  const tail = (n: string) => n.slice(n.indexOf(':') + 1)
  return names
    .map((full) => {
      const short = tail(full)
      const token = full.includes(':') && names.filter((x) => tail(x) === short).length === 1 ? short : full
      return { full, token, description: disk.find((x) => x.name === full)?.description }
    })
    .sort((a, b) => a.token.localeCompare(b.token))
})
const skillRows = computed<Row[]>(() =>
  skillsHere.value.map((k) => ({
    key: 'skill:' + k.full,
    kind: 'skill' as const,
    label: k.token,
    hint: k.full.includes(':') ? k.full.slice(0, k.full.indexOf(':')) : 'skill',
    insert: k.token,
    skill: k.full,
    off: undefined,
  })),
)
/** What the box draws as a chip: the attachments' handles, and the skills' tokens. */
const chipHandles = computed(() => [...boxFiles.value.map((f) => f.handle), ...skillsHere.value.map((k) => k.token)])

/* ── tickets ──────────────────────────────────────────────────────────────
 *
 * §5 — on a topic made from a ticket the conversation opens with it, and the
 * box says so: a tile over the words, like anything else that goes with the
 * first message, which leaves it out when removed. Said for this conversation
 * only, like every other choice made here before it starts.
 *
 * And any ticket can be pointed at with `@`, beside files and conversations:
 * the topic's own, its sub-tickets and linked tickets, the tracker's open
 * tickets (yours first), a word found in a title, or a key typed out. So a
 * conversation on the repository itself can start on a ticket without a
 * topic made for it (Lucas, 2026-12-08).
 */
const ticketTopic = computed(() => {
  const sc = props.scope
  const id = sc?.kind === 'topic' ? sc.topicId : sc?.kind === 'workspace' ? state.workspaces.find((w) => w.id === sc.workspaceId)?.topicId : null
  return id ? (state.topics.find((t) => t.id === id) ?? null) : null
})
/** The ticket the first message goes with, while there is a first message to send. */
const openingTicket = computed(() => {
  const t = ticketTopic.value?.ticket
  return props.mode === 'start' && props.scope && isTracker(t?.provider) ? t : null
})
const ticketOff = computed(() => !!props.scope && !!loadoutChoiceFor(props.scope).ticketOff)
/** The project's tracker, as cockpit.yaml names it: `jira`, `trello`, or null. */
const tracker = computed(() => {
  const impl = state.projects.find((p) => p.id === projectId.value)?.capabilities.find((c) => c.id === 'tickets')?.impl
  return isTracker(impl) ? impl : null
})
const ticketsHere = computed(() => !!tracker.value)
/** What a key looks like as it is typed: `CP-12`, or a Trello card's `142` / `#142`. */
const keyShape = computed(() => (tracker.value === 'trello' ? /^#?\d+$/ : /^[a-z][a-z0-9]*-\d*$/i))
const ticketRows = computed<Row[]>(() => {
  if (!ticketsHere.value) return []
  const own = ticketTopic.value?.ticket
  if (!own) return []
  const out: Row[] = []
  const add = (key: string, title: string, hint: string) => {
    if (!out.some((r) => r.ticket === key)) out.push({ key: 'ticket:' + key, kind: 'ticket', label: key, title, hint, insert: '', ticket: key })
  }
  const d = ticketDetails[own.key]?.ticket
  add(own.key, d?.title ?? own.title, 'this topic')
  for (const t of d?.subtasks ?? []) add(t.key, t.title, 'sub-ticket · ' + t.status)
  for (const c of d?.checklists ?? []) for (const i of c.items) if (i.ticket) add(i.ticket.key, i.ticket.title, 'checklist · ' + i.ticket.status)
  for (const t of d?.links ?? []) add(t.key, t.title, t.relation === 'attached' ? 'attached · ' + t.status : 'linked · ' + t.status)
  if (d?.parent) add(d.parent.key, d.parent.title, 'parent · ' + d.parent.status)
  return out
})
/**
 * What the tracker answers for the word after `@`: its open tickets for none.
 * Asked a moment after typing stops, and kept per word for the list's life,
 * so going back a letter asks nothing.
 */
const found = ref<{ q: string; tickets: TicketSummary[] } | null>(null)
// Reactive: the open tickets, once they answer, are what a word is matched against at once.
const ticketAnswers = reactive(new Map<string, TicketSummary[]>())
let askTimer: ReturnType<typeof setTimeout> | null = null
watch(
  () => (mention.value?.sigil === '@' && ticketsHere.value && projectId.value ? projectId.value + '\n' + mention.value.query.trim() : null),
  (k) => {
    if (askTimer) clearTimeout(askTimer)
    if (k === null) return
    const [pid, q] = k.split('\n') as [string, string]
    const hit = ticketAnswers.get(k)
    if (hit) {
      found.value = { q, tickets: hit }
      return
    }
    askTimer = setTimeout(async () => {
      const r = await client.call('tickets.search', { projectId: pid, q }).catch(() => null)
      if (!r || r.error) return
      ticketAnswers.set(k, r.tickets)
      // Only if it is still the word in the box: an answer that comes back late
      // is for a word already typed past.
      if (mention.value?.query.trim() === q) found.value = { q, tickets: r.tickets }
    }, q ? 250 : 0)
  },
)
// A tracker changes under a list that stays open for a while: asked again next time.
watch(mention, (m) => {
  if (m === null) ticketAnswers.clear()
})
/**
 * The tracker's answer for the word typed now, less what the topic's rows
 * already are. While it is on its way, and for what it leaves out, the open
 * tickets already read are matched on the word here: a title that holds it.
 */
const foundRows = computed<Row[]>(() => {
  const m = mention.value
  if (!m || !projectId.value) return []
  const q = m.query.trim()
  const asked = found.value?.q === q ? found.value.tickets : []
  const t = q.toLowerCase()
  // A title with a word that starts with it before one that only holds it: `Ma` is "Make…" before "…main".
  const starts = (x: TicketSummary) => (x.title.toLowerCase().split(/[^\p{L}\p{N}]+/u).some((w) => w.startsWith(t)) ? 1 : 0)
  const near = q
    ? (ticketAnswers.get(projectId.value + '\n') ?? [])
        .filter((x) => (x.key + ' ' + x.title).toLowerCase().includes(t))
        .sort((x, y) => starts(y) - starts(x))
    : []
  return [...near, ...asked.filter((a) => !near.some((n) => n.key === a.key))]
    .filter((t) => !ticketRows.value.some((r) => r.ticket === t.key))
    .map((t) => ({ key: 'ticket:' + t.key, kind: 'ticket' as const, label: t.key, title: t.title, hint: t.status, insert: '', ticket: t.key }))
})

/** A key typed out in full that none of the rows is: read from the tracker when picked. */
function typedTicket(q: string): Row | null {
  if (!tracker.value) return null
  const key = parseTicketRef(q, tracker.value)
  if (!key) return null
  if (ticketRows.value.some((r) => r.ticket === key) || foundRows.value.some((r) => r.ticket === key)) return null
  return { key: 'ticket:' + key, kind: 'ticket', label: key, title: '', hint: 'from ' + trackerName(tracker.value), insert: '', ticket: key }
}

/**
 * The files changed on this branch, read when the `@` list opens: the file
 * meant is most often the one being worked on, so those lead the Files group.
 * A new file git does not track yet is listed from here too.
 */
const changed = ref<{ abs: string; ref: FileRef }[]>([])
watch(
  () => mention.value !== null,
  async (open) => {
    if (!open) return
    const srcs = props.sources ?? []
    const lists = await Promise.all(
      srcs.map((s) => client.call('diff.files', { workspaceId: s.workspaceId }).catch(() => [] as DiffFile[])),
    )
    const many = srcs.length > 1
    changed.value = lists.flatMap((list, i) => {
      const s = srcs[i]!
      const repo = state.workspaces.find((w) => w.id === s.workspaceId)?.repoName || s.name
      return list
        .filter((d) => d.status !== 'D')
        .map((d) => {
          const abs = s.path + '/' + d.path
          const known = files.value.find((f) => f.abs === abs)
          return { abs, ref: known ?? { repo, rel: d.path, insert: i === 0 ? d.path : abs, hay: many ? repo + '/' + d.path : d.path, abs } }
        })
    })
  },
)

/** The files changed lately are in the list whether git tracks them yet or not. */
const fileRows = computed<Row[]>(() => {
  const lately = new Set(changed.value.map((c) => c.abs))
  const extra = changed.value.filter((c) => !files.value.some((f) => f.abs === c.abs)).map((c) => c.ref)
  return [...files.value, ...extra].map((f) => ({
    key: 'file:' + f.abs,
    kind: 'file' as const,
    label: f.rel,
    hint: [multi.value ? f.repo : '', lately.has(f.abs) ? 'changed' : ''].filter(Boolean).join(' · ') || undefined,
    insert: f.insert,
    changed: lately.has(f.abs),
  }))
})
/** What a picked file writes: `@path`, as it always has, so a pill can be drawn under it. */
const fileInserts = computed(() => new Set(fileRows.value.map((r) => r.insert)))

/**
 * The attachments, as things the sentence can point at.
 *
 * Every one of them, placed or not: pointing at the same screenshot twice is a
 * perfectly ordinary thing to write, and a list that hid what was already used
 * would refuse it for no reason.
 */
const attachRows = computed<Row[]>(() =>
  boxFiles.value.map((f) => ({
    key: f.id,
    kind: 'att' as const,
    label: f.name,
    hint: anchorOf(f.handle),
    insert: f.handle,
    pic: f.mediaType.startsWith('image/') ? dataUrl(f) : undefined,
    glyph: f.quoted === 'ticket' ? 'ticket' as const : f.quoted === 'conversation' ? 'conv' as const : f.quoted === 'terminal' ? 'term' as const : undefined,
  })),
)

/**
 * The other conversations of this project, as things `@` can point at.
 *
 * The same sigil as a file, because it is the same sentence — "look at this"
 * — and the list says which kind each row is. Any scope of the project, not
 * only this one: the conversation worth tagging is usually the one that
 * happened somewhere else, on the topic or the repository next door. Latest
 * first, since the one meant is nearly always the one just left.
 */
const conversationRows = computed<Row[]>(() => {
  const pid = projectId.value
  if (!pid) return []
  return state.agents
    .filter((c) => c.id !== props.session?.id && c.history.length > 0 && projectOfConversation(c) === pid)
    .sort((a, b) => lastActivityAt(b) - lastActivityAt(a))
    .map((c) => ({
      key: 'conv:' + c.id,
      kind: 'conv' as const,
      label: c.title || 'untitled',
      hint: ago(lastActivityAt(c)),
      insert: '',
      conversation: c,
    }))
})

function ago(ts: number): string {
  const m = Math.max(0, Math.round((Date.now() - ts) / 60_000))
  if (m < 1) return 'now'
  if (m < 60) return m + 'm ago'
  if (m < 60 * 24) return Math.round(m / 60) + 'h ago'
  return Math.round(m / (60 * 24)) + 'd ago'
}

/* ── / commands ──────────────────────────────────────────────────────────
 *
 * Offered while the box holds nothing but a `/` and the start of a name, with
 * the caret still in it: a command is the whole turn, so a `/` anywhere later
 * is a path or a fraction and is left alone.
 */
const slash = computed(() => {
  const m = /^\/([a-z-]*)$/.exec(boxDraft.value.slice(0, caret.value))
  return m && !boxDraft.value.slice(caret.value).trim() ? m[1]! : null
})

/**
 * Only what can actually run here. An engine command goes to the engine as
 * typed, so an engine that does not know the word is not offered it; one that
 * needs a conversation behind it is not offered on the invitation.
 */
const commandRows = computed<Row[]>(() => {
  const engine = props.session?.engine ?? props.engine ?? 'claude'
  return AGENT_COMMANDS.filter(
    (c) =>
      (c.run !== 'engine' || COMMAND_ENGINES.includes(engine)) && (!c.thread || props.mode !== 'start'),
  ).map((c) => ({
    key: '/' + c.name,
    label: '/' + c.name,
    hint: c.hint,
    insert: c.name,
    command: c,
    off: commandOff(c.name, props.mode === 'start', props.session?.memory ?? null) ?? undefined,
  }))
})

/* ── the one `@` list ─────────────────────────────────────────────────────
 *
 * Grouped by kind, each under a small header with how many it holds. A word
 * filters every kind at once and the kind with the best match comes first; a
 * word shaped like a ticket key puts Tickets first. ⇥ narrows to one kind and
 * shows all of it, ⇧⇥ steps back towards all (Lucas chose this, 2026-12-09).
 */
interface Group {
  kind: Kind
  name: string
  /** How many of this kind match, before the list is cut short. */
  total: number
  rows: Row[]
}
/** The kind ⇥ narrowed the list to, or null for all of them. */
const narrow = ref<Kind | null>(null)
// A new `@` starts from all of them.
watch(
  () => mention.value?.from ?? null,
  () => {
    narrow.value = null
  },
)

/** Every kind's rows for the word typed, best first, nothing cut yet. */
const ranked = computed<(Group & { best: number })[]>(() => {
  const m = mention.value
  if (!m) return []
  const q = m.query
  const lead = (rows: Row[]) => [...rows.filter((r) => r.changed), ...rows.filter((r) => !r.changed)]
  const fuzzy = (rows: Row[], key: (r: Row) => string) => {
    const hits = fuzzyFilter(rows, q, key, Infinity)
    return { rows: hits.map((h) => h.item), best: hits[0]?.score ?? -Infinity }
  }
  const out: Record<Kind, { rows: Row[]; best: number }> = {
    att: { rows: attachRows.value, best: 0 },
    ticket: { rows: [...ticketRows.value, ...foundRows.value], best: 0 },
    conv: { rows: conversationRows.value, best: 0 },
    file: { rows: lead(fileRows.value), best: 0 },
    skill: { rows: skillRows.value, best: 0 },
  }
  if (q) {
    out.att = fuzzy(attachRows.value, (r) => (r.hint ?? '') + '/' + r.label)
    out.conv = fuzzy(conversationRows.value, (r) => r.label)
    out.file = fuzzy(fileRows.value, (r) => (r.hint ?? '') + '/' + r.label)
    out.skill = fuzzy(skillRows.value, (r) => r.label)
    const typed = typedTicket(q)
    if (keyShape.value.test(q)) {
      // A typed key that is none of them comes after: `CP-49` is a key too, and
      // more often the start of `CP-490` than the ticket meant.
      const named = fuzzy([...ticketRows.value, ...foundRows.value], (r) => r.label)
      out.ticket = { rows: [...named.rows, ...(typed ? [typed] : [])], best: Infinity }
    } else {
      // The tracker already matched its answer on the word: its rows are taken as they come.
      const own = fuzzy(ticketRows.value, (r) => r.label + ' ' + r.title)
      const theirs = fuzzy(foundRows.value, (r) => r.label + ' ' + r.title)
      out.ticket = {
        rows: [...own.rows, ...foundRows.value, ...(typed ? [typed] : [])],
        best: Math.max(own.best, theirs.best, foundRows.value.length ? 0 : -Infinity),
      }
    }
  }
  const groups = KINDS.map((k, i) => ({ ...k, total: out[k.kind].rows.length, rows: out[k.kind].rows, best: out[k.kind].best, i }))
    .filter((g) => g.rows.length)
  // No word: the order of the kinds. A word: the kind that matches it best,
  // except that what is on this message leads whenever it matches at all: it
  // is a handful of things, and the one most likely meant.
  if (q) groups.sort((a, b) => Number(b.kind === 'att') - Number(a.kind === 'att') || b.best - a.best || a.i - b.i)
  return groups
})

/** How many of each kind show while the list holds all of them. */
const CAP: Record<Kind, number> = { att: 12, ticket: 3, conv: 3, file: 5, skill: 3 }

const groups = computed<Group[]>(() => {
  const all = ranked.value
  if (narrow.value) return all.filter((g) => g.kind === narrow.value).map((g) => ({ ...g, rows: g.rows.slice(0, 60) }))
  return all.map((g) => ({ ...g, rows: g.rows.slice(0, CAP[g.kind]) }))
})

/** The paperclip, last, while nothing has been typed: the one way in that is not a list. */
const addRow = computed<Row | null>(() =>
  mention.value && !mention.value.query && (narrow.value === null || narrow.value === 'att')
    ? { key: 'add', label: 'Attach a file…', insert: '', add: true }
    : null,
)

const matches = computed<Row[]>(() => {
  const q = slash.value
  if (q !== null) return commandRows.value.filter((r) => r.insert.startsWith(q))
  if (mention.value === null) return []
  const rows = groups.value.flatMap((g) => g.rows)
  return addRow.value && rows.length ? [...rows, addRow.value] : rows
})

/** What the list draws: a header before each kind's rows, and each row's place among `matches`. */
const listed = computed(() => {
  const out: ({ head: Group } | { row: Row; i: number })[] = []
  if (slash.value !== null) {
    matches.value.forEach((row, i) => out.push({ row, i }))
    return out
  }
  let i = 0
  for (const g of groups.value) {
    out.push({ head: g })
    for (const row of g.rows) out.push({ row, i: i++ })
  }
  if (addRow.value && i) out.push({ row: addRow.value, i })
  return out
})

/** ⇥ to the next kind, ⇧⇥ back; all of them sits at both ends. */
function narrowBy(by: 1 | -1): void {
  const ring: (Kind | null)[] = [null, ...ranked.value.map((g) => g.kind)]
  const at = Math.max(0, ring.indexOf(narrow.value))
  narrow.value = ring[(at + by + ring.length) % ring.length] ?? null
}

// The topic's sub-tickets and linked tickets are only in the whole ticket:
// read when the `@` list first opens, not every time the box is shown.
watch(
  () => (mention.value?.sigil === '@' && ticketsHere.value ? ticketTopic.value?.ticket?.key : null),
  (key) => {
    if (key && projectId.value) wantTicket(projectId.value, key)
  },
)

const cursor = ref(0)
watch(matches, (rows) => {
  cursor.value = Math.max(0, rows.findIndex((r) => !r.off))
})
// The list scrolls past eight rows: the row the arrows land on is brought into it.
const mentionList = ref<HTMLElement | null>(null)
watch(cursor, () => {
  void nextTick(() => mentionList.value?.querySelector('li.on')?.scrollIntoView({ block: 'nearest' }))
})

/** The next row that can be taken, `by` one way or the other — past the ones that cannot. */
function step(by: 1 | -1): void {
  const n = matches.value.length
  for (let i = 1; i <= n; i++) {
    const at = (cursor.value + by * i + n * n) % n
    if (!matches.value[at]!.off) {
      cursor.value = at
      return
    }
  }
}
const picking = computed(() => matches.value.length > 0 && (mention.value !== null || slash.value !== null))

function track(): void {
  caret.value = box.value?.selectionStart ?? 0
}

/**
 * A command written out in full. ⏎ runs it there and then — the name is the
 * whole of most of them — and Tab only completes it, for the one that takes
 * words after it.
 */
function acceptCommand(r: Row, run: boolean): void {
  const c = r.command!
  const text = '/' + c.name + (run ? '' : ' ')
  boxDraft.value = text
  if (run) {
    submit()
    return
  }
  nextTick(() => {
    box.value?.focus()
    box.value?.setSelectionRange(text.length, text.length)
    caret.value = text.length
  })
}

function accept(r: Row | undefined, run = false): void {
  if (r?.off) return
  if (r?.command) return acceptCommand(r, run)
  const m = mention.value
  if (!m || !r) return
  const after = boxDraft.value.slice(caret.value)
  // The paperclip: the `@` gives way, and what is picked is named where it stood.
  if (r.add) {
    boxDraft.value = boxDraft.value.slice(0, m.from) + after
    caret.value = m.from
    pick()
    return
  }
  // A conversation is tagged, not named: the `@word` typed to find it gives way
  // to the chip of what was attached, as a pasted screenshot's does.
  if (r.conversation) {
    boxDraft.value = boxDraft.value.slice(0, m.from) + after
    caret.value = m.from
    const f = attachConversation(r.conversation)
    if (f) insertAtCaret(anchorWritten(f.handle))
    return
  }
  // A ticket too: the `@CP-12` typed to find it gives way to its chip.
  if (r.ticket && projectId.value) {
    boxDraft.value = boxDraft.value.slice(0, m.from) + after
    caret.value = m.from
    const f = attachTicket(projectId.value, r.ticket)
    if (f) insertAtCaret(anchorWritten(f.handle))
    return
  }
  // A chip is written with the blank it is drawn on around it: an attachment's
  // or a skill's as `#handle`, which is what the core reads; a file's as the
  // `@path` it always was, its room taken out again when it is sent.
  // Its dashes are non-breaking, as an anchor's are, so the chip is never cut
  // in two at the end of a line; the plain ones go back when it is sent.
  const token = r.kind === 'file' ? ANCHOR_PAD + '@' + r.insert.replace(/-/g, '\u2011') + ANCHOR_PAD : anchorWritten(r.insert)
  boxDraft.value = boxDraft.value.slice(0, m.from) + token + ' ' + after
  nextTick(() => {
    const pos = m.from + token.length + 1
    box.value?.focus()
    box.value?.setSelectionRange(pos, pos)
    caret.value = pos
  })
}

/**
 * Text into the box where the caret was, and the caret after it.
 *
 * This is what makes a paste mean something: the anchor for the screenshot
 * lands at the point in the sentence the person had reached, which is exactly
 * the point they were talking about when they pressed ⌘V.
 */
function insertAtCaret(text: string): void {
  const at = Math.min(caret.value, boxDraft.value.length)
  const before = boxDraft.value.slice(0, at)
  const after = boxDraft.value.slice(at)
  // A token needs air around it or it fuses with the word before it and stops
  // being a token at all.
  const lead = before && !/\s$/.test(before) ? ' ' : ''
  // Always a space after, and the caret goes beyond it: the anchor is finished
  // the moment it is inserted, so it should look finished — a pill — rather
  // than sitting open under the cursor waiting for a keystroke that says so.
  const tail = /^\s/.test(after) ? '' : ' '
  boxDraft.value = before + lead + text + tail + after
  const pos = at + lead.length + text.length + tail.length
  nextTick(() => {
    box.value?.focus()
    box.value?.setSelectionRange(pos, pos)
    caret.value = pos
  })
}

/* ── prompt history ───────────────────────────────────────────────────── */

const histAt = ref(-1)

/**
 * `↑` only walks history from an empty box, or from a prompt already recalled.
 * Anywhere else it stays the caret key it has always been — stealing it would
 * make editing a long prompt impossible.
 */
function walkHistory(step: number, ev: KeyboardEvent): void {
  const recalled = histAt.value >= 0
  if (!recalled && (boxDraft.value !== '' || step < 0)) return
  const next = histAt.value + step
  if (next < -1 || next >= state.promptHistory.length) return
  ev.preventDefault()
  histAt.value = next
  boxDraft.value = next === -1 ? '' : (state.promptHistory[next] ?? '')
}

/**
 * Backspace at the edge of a finished chip takes the whole chip.
 *
 * A chip is read as one thing, so it has to delete as one thing. Character by
 * character it came apart in a way nothing on screen explained: the first press
 * cropped the chip's right side — that was its padding going, but the padding
 * is invisible, so the chip simply got narrower for no reason — the next made
 * the chip vanish and the syntax underneath appear, and only then did the
 * letters start to go, five presses later than expected.
 *
 * What is left behind is the `@`, not nothing. Deleting a chip is nearly
 * always the beginning of naming something else, and the `@` is both the thing
 * that says so and the thing that opens the list — so the gesture ends where
 * choosing starts. Deleting *that* is one more press.
 *
 * Only a chip that is actually drawn. With the caret inside the token it is
 * open as text, and then Backspace is Backspace: what you see is what goes.
 */
function eatAnchor(ev: KeyboardEvent): boolean {
  const el = box.value
  if (!el || el.selectionStart !== el.selectionEnd) return false
  const at = el.selectionStart
  const draft = boxDraft.value
  let i = 0
  for (const part of chipParts(draft)) {
    const start = i
    const end = start + part.text.length
    i = end
    if (part.kind !== 'anchor') continue
    // Inside it, or at the end of it: it is being written, not read.
    if (at > start && at <= end) return false
    // Past its right edge, with nothing in between but the chip's own room.
    if (at <= end || at > end + ANCHOR_PAD.length) continue
    if (/[^\u00a0]/.test(draft.slice(end, at))) continue
    const lead = /\u00a0*$/.exec(draft.slice(0, start))![0].length
    const from = start - Math.min(lead, ANCHOR_PAD.length)
    ev.preventDefault()
    boxDraft.value = draft.slice(0, from) + '@' + draft.slice(at)
    nextTick(() => {
      el.setSelectionRange(from + 1, from + 1)
      caret.value = from + 1
    })
    return true
  }
  return false
}

/**
 * The draft cut into words and chips, every character kept: an attachment's or
 * a skill's `#handle`, and a picked file's `@path`. A path is a chip only when
 * it names a file of the scope; `@someone` in a sentence is a word.
 */
function chipParts(draft: string): { kind: 'text' | 'anchor'; text: string }[] {
  const out: { kind: 'text' | 'anchor'; text: string }[] = []
  let i = 0
  for (const part of splitPrompt(draft, chipHandles.value)) {
    // Cut from the draft rather than written out from the handle: a token may
    // be spelled with either dash, and the layers hold the characters typed.
    const len = part.kind === 'text' ? part.text.length : anchorOf(part.handle).length
    const text = draft.slice(i, i + len)
    i += len
    if (part.kind === 'anchor') {
      out.push({ kind: 'anchor', text })
      continue
    }
    let at = 0
    for (const m of text.matchAll(/(^|\s)@(\S+)/g)) {
      if (!fileInserts.value.has(m[2]!.replace(/\u2011/g, '-'))) continue
      const from = m.index! + m[1]!.length
      if (from > at) out.push({ kind: 'text', text: text.slice(at, from) })
      out.push({ kind: 'anchor', text: text.slice(from, from + 1 + m[2]!.length) })
      at = from + 1 + m[2]!.length
    }
    if (at < text.length) out.push({ kind: 'text', text: text.slice(at) })
  }
  return out
}

function onKey(ev: KeyboardEvent): void {
  if (ev.key === 'Backspace' && !ev.metaKey && !ev.altKey && eatAnchor(ev)) return
  if (picking.value) {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault()
      step(1)
      return
    }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault()
      step(-1)
      return
    }
    // In the `@` list ⇥ narrows to one kind; in the `/` list it completes.
    if (ev.key === 'Tab' && slash.value === null) {
      ev.preventDefault()
      narrowBy(ev.shiftKey ? -1 : 1)
      return
    }
    if (ev.key === 'Enter' || ev.key === 'Tab') {
      ev.preventDefault()
      accept(matches.value[cursor.value], ev.key === 'Enter')
      return
    }
    if (ev.key === 'Escape') {
      ev.preventDefault()
      // Closes the list without losing the `@`: it is being typed, not undone.
      boxDraft.value += ' '
      caret.value = boxDraft.value.length
      return
    }
  }
  // Enter sends, as it does in every chat. ⌘⏎ (or ⇧⏎) is the line break, for
  // the prompt that needs paragraphs. Not while an input method is still
  // composing: that Enter picks the character, it does not end the message.
  if (ev.key === 'Enter' && !ev.isComposing && ev.keyCode !== 229) {
    if (ev.metaKey || ev.ctrlKey) {
      ev.preventDefault()
      newline(ev.target as HTMLTextAreaElement)
      return
    }
    if (!ev.shiftKey && !ev.altKey) {
      ev.preventDefault()
      submit()
      return
    }
  }
  if (ev.key === 'ArrowUp') walkHistory(1, ev)
  else if (ev.key === 'ArrowDown') walkHistory(-1, ev)
}

/** A line break where the caret is, replacing any selection. */
function newline(el: HTMLTextAreaElement): void {
  const from = el.selectionStart ?? boxDraft.value.length
  const to = el.selectionEnd ?? from
  boxDraft.value = boxDraft.value.slice(0, from) + '\n' + boxDraft.value.slice(to)
  nextTick(() => {
    el.setSelectionRange(from + 1, from + 1)
    caret.value = from + 1
  })
}

function submit(): void {
  histAt.value = -1
  emit('send')
}

const sendLabel = computed(() =>
  props.mode === 'queue' ? 'Queue' : props.mode === 'continue' ? 'Continue' : 'Start',
)
/**
 * Who approves a tool call. What the mode does not approve by itself is asked
 * above the box, with the call spelled out, and waits for a yes or a no.
 */
const PERMISSIONS: Option[] = [
  { id: 'auto', label: 'Auto', hint: 'Claude handles permission decisions' },
  { id: 'manual', label: 'Manual', hint: 'Always ask before making changes' },
  { id: 'acceptEdits', label: 'Accept edits', hint: 'Automatically accept all file edits' },
  { id: 'plan', label: 'Plan', hint: 'Create a plan before making changes' },
  { id: 'dontAsk', label: 'Don’t ask', hint: 'Refuse anything that would need asking' },
  { id: 'bypassPermissions', label: 'Bypass', hint: 'Run everything without asking' },
]
/** The mode is this conversation's own, like its draft. */
const modeKey = computed(() => draftKey(props.scope ?? null, props.session?.id ?? null))
const permission = computed(() => modeFor(modeKey.value))
const plan = computed(() => permission.value === 'plan')
/**
 * Applies to the open conversation straight away, turn in flight included —
 * not with the next question.
 */
function pickPermission(id: string): void {
  const was = permission.value
  const mode = id as PermissionMode
  pickMode(modeKey.value, mode)
  if (props.session && isLive(props.session) && mode !== was) void switchMode(props.session.id, mode, was)
}

/* ── what comes in with the question ──────────────────────────────────────
 *
 * Three doors onto one function, because a person moving a screenshot into a
 * conversation does not think of them as three things: ⌘V, a drag from the
 * desktop, and the clip for when the file is somewhere they have to go and
 * find. Only the last one was ever conceivable here, and it did not exist
 * either — so a bug that a picture explains in a second had to be typed out.
 */

const picker = ref<HTMLInputElement | null>(null)

function pick(): void {
  picker.value?.click()
}

/**
 * Attached, and named at the caret.
 *
 * The anchor is inserted rather than merely offered, because the moment of
 * attaching *is* the moment of meaning it: you paste the screenshot after the
 * sentence it illustrates. Deleting the token is how you say "no, this one is
 * about the whole message" — the file stays attached either way, which is the
 * property that makes the token safe to delete.
 */
async function take(list: Iterable<File>): Promise<void> {
  const added = await attachFiles(list)
  if (added.length) insertAtCaret(added.map((f) => anchorWritten(f.handle)).join(' '))
}

function picked(ev: Event): void {
  const el = ev.target as HTMLInputElement
  void take(el.files ?? [])
  // Cleared, or picking the same file twice in a row fires no event at all.
  el.value = ''
}

/**
 * A paste carrying files is an attachment; a short paste of text is a paste.
 *
 * A *long* one is folded: two hundred lines of a component dropped into the
 * box buried the question under a scroll region, and the textarea re-wrapped
 * every indented line it could not fit. It becomes a `#paste` chip at the
 * caret and a tile over the box, the way a screenshot does, and the core
 * writes it back in at the chip when the turn is sent. A path, a word, a
 * couple of lines are not intercepted — they read as part of the sentence.
 */
function onPaste(ev: ClipboardEvent): void {
  track()
  const files = [...(ev.clipboardData?.files ?? [])]
  if (files.length) {
    ev.preventDefault()
    void take(files)
    return
  }
  const text = ev.clipboardData?.getData('text/plain') ?? ''
  if (!isLongPaste(text)) return
  ev.preventDefault()
  // A paste replaces what is selected, folded or not.
  const el = box.value
  if (el && el.selectionStart !== el.selectionEnd) {
    const [from, to] = [el.selectionStart, el.selectionEnd]
    boxDraft.value = boxDraft.value.slice(0, from) + boxDraft.value.slice(to)
    caret.value = from
  }
  const f = attachText(text.replace(/\r\n?/g, '\n'))
  if (f) insertAtCaret(anchorWritten(f.handle))
}

/**
 * A passage selected in the thread, referred to at the caret.
 *
 * The fourth door, and the same room behind it: a tile over the box and a
 * `#ref` chip where the sentence had got to — because "this part" is said
 * about a place in the answer the way "this screenshot" is said about a
 * picture, and retyping the passage to point at it is the thing a chip is for.
 * Never folded by length like a paste: two words picked out are a reference.
 */
function quote(text: string, from: QuoteSource): void {
  const f = attachText(text.replace(/\r\n?/g, '\n'), from)
  if (f) insertAtCaret(anchorWritten(f.handle))
}

/**
 * The folded text, back into the box as text — where its chip stood, or at
 * the caret if nothing pointed at it.
 *
 * For the paste that was meant to be edited: folding is the right default for
 * a log, and the wrong one for the ten lines you wanted to trim first.
 */
function unfold(f: DraftFile): void {
  if (f.text === undefined) return
  // A reference unfolds as a quotation, so that it still reads as someone
  // else's words once the tag that said so is gone.
  const body = f.quoted ? '\n' + f.text.replace(/^/gm, '> ') + '\n' : f.text
  const draft = boxDraft.value
  let i = 0
  let out = ''
  let done = false
  let trim = false
  for (const part of splitPrompt(draft, boxFiles.value.map((x) => x.handle))) {
    const len = part.kind === 'text' ? part.text.length : anchorOf(part.handle).length
    let raw = draft.slice(i, i + len)
    i += len
    if (trim) {
      raw = raw.replace(/^\u00a0+/, '')
      trim = false
    }
    if (!done && part.kind === 'anchor' && part.handle === f.handle) {
      // The chip's own room goes with it; the text brings its own spacing.
      out = out.replace(/\u00a0+$/, '') + body
      done = true
      trim = true
      continue
    }
    out += raw
  }
  boxFiles.value = boxFiles.value.filter((x) => x.id !== f.id)
  if (done) {
    boxDraft.value = out
    nextTick(() => box.value?.focus())
  } else {
    insertAtCaret(body)
  }
}

/** The opening of a folded paste — as much as a tile can show, and no more. */
function head(text = ''): string {
  return text.replace(/^\s*\n/, '').split('\n', 14).join('\n')
}
/** How much summary there is, the way a file says its size. */
function words(text = ''): string {
  const n = text.split(/\s+/).filter(Boolean).length
  return n + (n === 1 ? ' word' : ' words')
}
function lineCount(text = ''): number {
  return text.replace(/\n$/, '').split('\n').length
}

/**
 * A thumbnail clicked, before it has been sent anywhere.
 *
 * The same viewer the thread uses: a screenshot is worth checking *before* the
 * question goes in, and having to send it to find out you pasted the wrong one
 * is the reason to look.
 */
function open(f: DraftFile): void {
  openDraftFiles(f)
}

/* ── the anchors, drawn as what they are ──────────────────────────────────
 *
 * `#shot` is the truth of the prompt and it stays the truth: the value behind
 * the box is always plain text, so history, undo, selection, ⌘Z and every
 * other thing a textarea does for free keep working. What changes is how a
 * *finished* anchor is drawn — as a pill rather than as syntax.
 *
 * Two layers: a mirror holding the same string, invisible, whose sole output
 * is the rounded ground under a token — and the textarea itself, above it,
 * still holding the real text and the real caret. Nothing is intercepted;
 * clicking a pill places the caret the way clicking any word does.
 *
 * An anchor the caret is inside — or sitting at the end of — is *not* drawn as
 * a pill. That is what makes it editable again without a mode: Backspace over
 * the space after a pill lands the caret at the end of the token, the pill
 * becomes text under the cursor, and the next keystroke edits the handle. No
 * key had to be intercepted for that; it falls out of where the caret is.
 */

const mirror = ref<HTMLDivElement | null>(null)
const focused = ref(false)

interface Written {
  kind: 'text' | 'anchor'
  text: string
  /** The caret is in it, so it is being written rather than read. */
  live: boolean
}

const written = computed<Written[]>(() => {
  const draft = boxDraft.value
  const at = caret.value
  const out: Written[] = []
  let i = 0
  for (const part of chipParts(draft)) {
    const start = i
    const text = part.text
    i = start + text.length
    out.push({
      kind: part.kind,
      text,
      // Being at the very start of a token is still being before it; being at
      // its end is being in it, which is what makes Backspace open it up.
      live: focused.value && at > start && at <= i,
    })
  }
  // The chip is drawn over the blank beside the token as well as over the
  // token itself. That blank is real text — `ANCHOR_PAD`, written in when the
  // anchor was — so it is already in both layers and already accounted for at
  // every wrap: taking it into the chip's span moves no glyph and costs no
  // alignment, and it is the only side padding a chip on this layer can have.
  for (let k = 0; k < out.length; k++) {
    const w = out[k]!
    if (w.kind !== 'anchor' || w.live) continue
    const before = out[k - 1]
    const after = out[k + 1]
    if (before?.kind === 'text') {
      const room = /\u00a0*$/.exec(before.text)![0].length
      const n = Math.min(room, ANCHOR_PAD.length)
      before.text = before.text.slice(0, before.text.length - n)
      w.text = '\u00a0'.repeat(n) + w.text
    }
    if (after?.kind === 'text') {
      const room = /^\u00a0*/.exec(after.text)![0].length
      const n = Math.min(room, ANCHOR_PAD.length)
      after.text = after.text.slice(n)
      w.text = w.text + '\u00a0'.repeat(n)
    }
  }
  // A trailing newline collapses in a div but not in a textarea, so the mirror
  // would come up one line short and every pill below it would sit high.
  out.push({ kind: 'text', text: '\u200b', live: false })
  return out
})

/** The mirror is not scrolled by the browser; it is scrolled by its textarea. */
function syncScroll(): void {
  if (mirror.value && box.value) mirror.value.scrollTop = box.value.scrollTop
}

/** Rounded the way a person reads a file size, not the way a disk reports one. */
function size(n: number): string {
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB'
  return (n / (1024 * 1024)).toFixed(1) + ' MB'
}

defineExpose({ focus: () => box.value?.focus(), take, quote })
</script>

<template>
  <div
    class="composer"
    :class="{ big, planning: plan }"
  >
    <div class="well">
      <!-- The files, over the box: the list is what the word being typed could
           mean, so it belongs against the word rather than below the row. -->
      <ul v-if="picking" ref="mentionList" class="mentions">
        <template v-for="x in listed" :key="'head' in x ? 'head:' + x.head.kind : x.row.key">
          <!-- One header per kind, with how many there are: ⇥ narrows to it. -->
          <li
            v-if="'head' in x"
            class="head"
            :title="narrow ? '⇧⇥ for every kind' : '⇥ for only ' + x.head.name.toLowerCase()"
          >
            {{ x.head.name }}<span class="n">{{ x.head.total }}</span>
          </li>
          <li
            v-else
            :class="{ on: x.i === cursor, off: x.row.off, add: x.row.add }"
            :title="x.row.off"
            @mousedown.prevent="accept(x.row, true)"
          >
            <!-- An attached picture shows itself: it is answered by looking. -->
            <img v-if="x.row.pic" class="tiny" :src="x.row.pic" alt="" />
            <SquareSlash v-else-if="x.row.command" class="xs" />
            <Paperclip v-else-if="x.row.add" class="xs" />
            <Sparkles v-else-if="x.row.skill" class="xs" />
            <MessageSquare v-else-if="x.row.conversation || x.row.glyph === 'conv'" class="xs" />
            <Ticket v-else-if="x.row.ticket || x.row.glyph === 'ticket'" class="xs" />
            <SquareTerminal v-else-if="x.row.glyph === 'term'" class="xs" />
            <FileIcon v-else-if="x.row.kind === 'file'" :name="x.row.label" :plain="x.i === cursor" />
            <FileText v-else class="xs" />
            <span class="path" :class="{ cmd: x.row.command || x.row.ticket, key: x.row.ticket }">{{ x.row.label }}</span>
            <span v-if="x.row.title" class="path">{{ x.row.title }}</span>
            <span v-if="x.row.command?.args" class="args">{{ x.row.command.args }}</span>
            <!-- Which repository the file is in, or what the row answers to.
                 Only when there is something to say. -->
            <span v-if="x.row.hint" class="from">{{ x.row.hint }}</span>
          </li>
        </template>
      </ul>

      <!-- What is attached, over the box and under the mentions: it is part of
           the question being written, so it reads before the words rather than
           under the row of settings that shape the answer. -->
      <ul v-if="boxFiles.length || openingTicket" class="files">
        <!-- §5 — the topic's ticket, which the conversation opens with. -->
        <li
          v-if="openingTicket"
          class="opening"
          :class="{ off: ticketOff }"
          :title="
            ticketOff
              ? 'Left out of this conversation. Click to put it back.'
              : openingTicket.key + ': ' + openingTicket.title + '\nThe conversation opens with it. Remove it to leave it out; the agent can still read it.'
          "
          @click="ticketOff && toggleTicket(scope!)"
        >
          <Ticket class="glyph" />
          <span class="fname cmd">{{ openingTicket.key }}</span>
          <span class="fsize">{{ ticketOff ? 'left out' : 'ticket' }}</span>
          <button v-if="!ticketOff" class="drop" :title="'Leave ' + openingTicket.key + ' out'" @click.stop="toggleTicket(scope!)">
            <X class="xs" />
          </button>
        </li>
        <li
          v-for="f in boxFiles"
          :key="f.id"
          :class="{
            pic: f.mediaType.startsWith('image/'),
            text: f.pasted && f.quoted !== 'conversation' && f.quoted !== 'terminal' && f.quoted !== 'ticket',
            quote: f.quoted && f.quoted !== 'conversation' && f.quoted !== 'terminal' && f.quoted !== 'ticket',
            conv: f.quoted === 'conversation',
            pending: f.pending,
            loose: !placedHandles.has(f.handle),
          }"
          :title="
            f.pending && f.quoted === 'ticket'
              ? 'Reading ' + f.name
              : f.pending
              ? 'Summarising “' + f.name + '” — it goes with the message as a summary, not the whole conversation'
              : f.pasted
              ? (f.text ?? '').slice(0, 600) + ((f.text ?? '').length > 600 ? '\n…' : '')
              : placedHandles.has(f.handle)
              ? f.name + ', placed at ' + anchorOf(f.handle) + ' in the message'
              : f.name + ': about the whole message. Pick it from @ to place it.'
          "
          @click="f.pending || open(f)"
        >
          <!-- The picture itself, not an icon labelled with its name: the whole
               reason for pasting one is that looking is faster than reading. -->
          <img v-if="f.mediaType.startsWith('image/')" :src="dataUrl(f)" :alt="f.name" />
          <!-- Folded text says what it starts with and how much of it there is:
               `paste.txt` would tell two pastes apart by number and nothing else. -->
          <!-- A tagged conversation is drawn as the file it stands in for: what
               it is, what it is called, and how much of it there is. While the
               summary is being written the glyph turns and the last line says
               so — and the tile opens nothing, there being nothing to read. -->
          <template v-else-if="f.quoted === 'conversation'">
            <Loader v-if="f.pending" class="glyph spin" />
            <MessageSquare v-else class="glyph" />
            <span class="fname title">{{ f.name }}</span>
            <span class="fsize">{{ f.pending ? 'Summarising…' : words(f.text) }}</span>
          </template>
          <!-- A ticket pointed at with `@`: its key, read when picked. -->
          <template v-else-if="f.quoted === 'ticket'">
            <Loader v-if="f.pending" class="glyph spin" />
            <Ticket v-else class="glyph" />
            <span class="fname cmd">{{ f.name }}</span>
            <span class="fsize">{{ f.pending ? 'Reading…' : 'ticket' }}</span>
          </template>
          <!-- A command's run, brought back: which command, and how it ended.
               What it printed is one click away, in the viewer. -->
          <template v-else-if="f.quoted === 'terminal'">
            <SquareTerminal class="glyph" />
            <span class="fname cmd">{{ f.name }}</span>
            <span class="fsize" :class="{ failed: f.exit }">exit {{ f.exit }}</span>
          </template>
          <template v-else-if="f.pasted">
            <pre class="snip">{{ head(f.text) }}</pre>
            <span class="fsize">{{ lineCount(f.text) }} {{ lineCount(f.text) === 1 ? 'line' : 'lines' }}</span>
            <button class="drop unfold" title="Unfold back into the message as text" @click.stop="unfold(f)">
              <UnfoldVertical class="xs" />
            </button>
          </template>
          <template v-else>
            <FileText class="glyph" />
            <span class="fname">{{ f.name }}</span>
            <span class="fsize">{{ size(f.bytes) }}</span>
          </template>
          <button class="drop" :title="'Remove ' + f.name" @click.stop="detachFile(f.id)">
            <X class="xs" />
          </button>
          <!-- Only when there is something to say.
               A tile is 48px across, so the handle written on it truncates to
               `#shot…` and answers nothing — and it does not need to, because
               the tokens are legible in the box two lines below, in the same
               order as these. What is *not* visible anywhere else is that a file
               belongs to no point in particular, so that is what gets a badge. -->
          <span v-if="!placedHandles.has(f.handle)" class="tok">all</span>
        </li>
      </ul>

      <div class="box">
        <!-- Under the text, and drawing nothing but the rounded ground beneath a
             finished anchor. Invisible characters, identical to the ones above
             them: that is the only way the pill can be exactly as wide as the
             word it is behind, at every wrap and every window width. -->
        <div ref="mirror" class="mirror" aria-hidden="true">
          <span
            v-for="(w, i) in written"
            :key="i"
            :class="{ pill: w.kind === 'anchor' && !w.live }"
          >{{ w.text }}</span>
        </div>

        <textarea
          ref="box"
          v-model="boxDraft"
          class="input prompt selectable"
          rows="1"
          :placeholder="placeholder"
          :title="boxDraft ? undefined : placeholder"
          @keydown="onKey"
          @keyup="track"
          @click="track"
          @input="track"
          @paste="onPaste"
          @scroll="syncScroll"
          @focus="focused = true"
          @blur="focused = false"
        />

      </div>

      <!-- In the well, beside the words: sending is an act on what was typed.
           The settings under the well only shape the answer. -->
      <div class="send">
        <!-- Beside the send button rather than instead of it: this app lets you
             say the next thing while it is still on the last one, so both acts
             are available at once and neither may hide the other. -->
        <button v-if="busy" class="btn stop" title="Stop what it is doing" aria-label="Stop" @click="emit('stop')">
          <Square class="sq" />
        </button>
        <!-- An icon, with the verb kept in the tooltip: Start, Continue and Queue
             are one act from here, and which one it is shows on hover. -->
        <button
          class="btn primary go"
          :disabled="disabled"
          :title="disabled && why ? why : sendLabel + ' (⏎)'"
          :aria-label="sendLabel"
          @click="submit"
        >
          <CornerDownLeft class="ic" />
        </button>
      </div>
    </div>

    <div class="row">
      <!-- What the agent gets, first: the clip (one click to the file picker)
           and, in the same group, where it runs and which memory — which opens
           the menu of everything it is given. -->
      <input ref="picker" class="hidden" type="file" multiple @change="picked" />
      <AgentContext
        :session="session"
        :scope="scope"
        :sources="sources"
        :guides="guides"
        :docs-folders="docsFolders"
        :started="!!session && mode !== 'start'"
        @attach="pick"
      />

      <!-- The account first: it decides the engine, and so what every control
           after it means. With one account there is nothing to pick. An older
           service has no accounts, and the engine picker stands in. -->
      <Picker
        v-if="accountOptions.length > 1"
        :options="accountOptions"
        :model-value="accountValue"
        @update:model-value="pickAccount"
      />
      <Picker
        v-else-if="!session && !accountOptions.length && engineOptions.length > 1"
        :options="engineOptions"
        :model-value="engine"
        @update:model-value="emit('update:engine', $event)"
      />
      <ModelPicker :models="models" :model-value="state.engineOptions.model" @update:model-value="pickModel" />
      <EffortSlider
        :options="EFFORTS"
        :model-value="state.engineOptions.effort"
        @update:model-value="pickEffort"
      />

      <!-- Who approves a tool call. Plan is one of the four — §3.7, the plan
           before the change, applied to the agent itself — and still lights
           the whole box, because it changes what pressing Start does. -->
      <Picker :options="PERMISSIONS" :model-value="permission" @update:model-value="pickPermission" />


      <!-- §6 + §16 — how full the window is and what this has cost, at the far
           end of the row. It was in the conversation's bar at the top of the
           column, as far from the box as this panel can put a number; the
           moment anyone asks how much room is left is the moment they are
           deciding how much to type, and that happens here. -->
      <ContextMeter v-if="session" class="meter" :session="session" />
    </div>
  </div>
</template>

<style scoped>
/* Two parts: the well, which holds what is being said and the act of sending
   it, and the row of settings under it, which only shape the answer. The
   settings used to sit inside the box, where they read as part of the message. */
.composer { position: relative; }

/* A well, not a card. On the white conversation a raised white is no step at
   all, so the box takes a fill of its own and a soft edge. What sits inside it
   (the pills, the file tokens, Stop) shows the conversation's colour through
   it; `--inset` hands that down to the attachments, which are drawn on `--bg`
   everywhere else. */
.well {
  --inset: var(--surface-work);
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: end;
  column-gap: 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  background: var(--surface-input);
  padding: 6px 6px 6px 8px;
}
.well > .files { grid-column: 1 / -1; }
.send { display: flex; align-items: center; gap: 6px; padding-bottom: 1px; }
.send .go { width: 30px; height: 30px; padding: 0; }
.send .ic { width: 15px; height: 15px; }
/* Plan mode changes what pressing Start *does*, so it is worth a whole-box
   signal rather than one lit chip among eleven. */
.composer.planning .well { border-color: var(--accent); border-style: dashed; }

/* ── the box, and the two layers that share its geometry ────────────────
 *
 * Every rule that decides where a character lands is stated once, on both, or
 * the pill drifts off the word it belongs to — by a pixel at first, and by a
 * whole line the moment something wraps. */
.box { position: relative; }

.prompt,
.mirror {
  width: 100%;
  /* Even above and below, so a single line sits on the middle of the well and
     level with the send button beside it. */
  padding: 4px;
  border: none;
  font: inherit;
  font-size: var(--fs-sm);
  /* Looser than the 1.55 everything else uses, and the chips are the reason.
     A chip is its glyphs plus its vertical padding, and that padding does not
     enter the line box — so at 1.55 a chip stands 2.85px proud of its line and
     two of them on consecutive lines run into each other. This is the room
     that lets the padding stand without them touching. On the pair, like
     every other rule here: a line-height the two layers disagreed about would
     put every line after the first in a different place in each. */
  line-height: 1.85;
  letter-spacing: inherit;
  white-space: pre-wrap;
  overflow-wrap: break-word;
  word-break: normal;
  tab-size: 4;
  /* The box grows to ten rows and scrolls past that, and the moment it does
     the textarea grows a scrollbar that takes `--sbw` out of its line length.
     The mirror never scrolls on its own, so it kept the full width, broke its
     lines a word later, and every pill after the first wrap slid off its word —
     then drifted further on scroll, because the mirror's shorter content ran
     out of scroll range before the textarea's did. Reserving the gutter on both,
     always, gives them one line length whether there is anything to scroll or
     not; the track is transparent, so the reserved room paints nothing. */
  scrollbar-gutter: stable;
}

.prompt {
  position: relative;
  z-index: 1;
  background: transparent;
  resize: none;
  /* As tall as what is written: one line empty, a line more for each line
     typed, and a scroll from the eleventh on. `lh` is the 1.85 above, so the
     bounds stay whole lines whatever the font size; the 8px is the padding. */
  field-sizing: content;
  min-height: calc(1lh + 8px);
  max-height: calc(10lh + 8px);
  /* A textarea is inline-level, so it sits on a text baseline and the block
     around it keeps 6px of descender space underneath. The mirror is sized to
     that block, so it was six pixels taller than the thing it mirrors — which
     never showed as a misplaced pill, but did give the two layers different
     scroll ranges. */
  display: block;
}
/* `field-sizing: content` measures the placeholder too, so in a narrow pane a
   long one wrapped and the empty box stood two lines tall. Empty, it is held
   to one line and what does not fit is cut at a word; the whole of it is in
   the tooltip. No ellipsis: Chromium pins a textarea's placeholder to
   `pre-wrap` in its own sheet, and `text-overflow` and a line clamp were both
   tried on `::placeholder` and ignored. Only while empty, so the box still
   grows with what is typed. */
.prompt:placeholder-shown { overflow: hidden; max-height: calc(1lh + 8px); }
/* `background` too, and that is not belt-and-braces.
   `.input:focus` in base.css sets an opaque `--panel-raised`, and it has the
   same specificity as this component's `.prompt` — so which one wins comes
   down to the order the two stylesheets happen to be injected in. It went one
   way in a page that mounts this component alone and the other way in the
   app, where the textarea painted solid white over the mirror the moment it
   took focus. The chips were there the whole time, underneath it. */
.prompt:focus { box-shadow: none; border-color: transparent; background: transparent; }

.mirror {
  position: absolute;
  inset: 0;
  z-index: 0;
  overflow: hidden;
  /* The characters are only here to be measured against. */
  color: transparent;
  user-select: none;
}

/* A finished anchor, wearing the same clothes as the chips in the row below —
   `.opt`, the Plan and Model buttons — a shade smaller, because this one sits
   inside a sentence rather than beside it.

   There is no side padding here, and there cannot be: this layer lines up
   character-for-character with the textarea above it, so anything that moves a
   glyph is forbidden. Padding was tried as width handed straight back in
   negative margin — it moves nothing and still paints — but what it paints
   over is the single space beside the token, 3.26px of it, and five pixels of
   padding overran that by 2.7px a side and welded the chip to the words.

   (Widening every space with `word-spacing` would afford it. Tried and taken
   out again: it loosens the gaps in ordinary prose too, and a sentence that
   reads double-spaced is a worse price than a snug chip.)

   So the room is written into the prompt instead — `ANCHOR_PAD`, two
   non-breaking spaces a side, put there with the anchor and taken into this
   span by `written`. Real characters, identical in both layers, so the chip
   gets 6.5px of side padding for nothing and still keeps the ordinary space
   outside it as the gap to the next word.

   Height is the other half, and it is paid for in `line-height` above rather
   than here — see that rule. */
.mirror .pill {
  padding: 3px 0;
  /* The border, and only the border, handed back — it paints over the plain
     space outside the chip, which has 3.26px to spare. */
  margin: 0 -1px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--inset, var(--bg));
}

/* Under the well, on the conversation's own ground, so nothing here needs a
   box of its own: the controls are ghosts until the pointer is on one. The
   pickers are other components, hence `:deep`. */
/* One line at every width. Wrapping sent the permission and the meter down to
   a second row of their own, which read as a broken bar; a narrow pane sheds
   detail instead (below). No `overflow: hidden` here — the pickers' menus open
   out of this row and would be cut off. */
.row {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-wrap: nowrap;
  min-width: 0;
  padding: 6px 2px 0;
  container-type: inline-size;
}
.row > * { flex: none; }
/* The one control that gives way when nothing else is left to shed: the
   memory's name in the context group, which ellipsizes. */
.row :deep(.ctx) { flex: 0 1 auto; min-width: 110px; }

/* The steps are set by measure: the full row is ~520px, the first step brings
   it to ~430, the second to ~315, the third to ~290. */

/* Narrow: what repeats the value goes first — the chevrons (the hover already
   says it opens) and the "Effort" prefix (the tooltip keeps it). */
@container (max-width: 530px) {
  .row :deep(.trigger .chev),
  .row :deep(.trigger .lbl) { display: none; }
  .row :deep(.trigger) { padding: 0 7px; }
}
/* Narrower: the meter keeps its ring and percentage; the cost stays in its
   tooltip. */
@container (max-width: 440px) {
  .row :deep(.trigger .cost) { display: none; }
}
/* Narrowest: the meter is its ring alone. */
@container (max-width: 320px) {
  .row :deep(.meter .trigger .num) { display: none; }
}
/* The far end of the row, and the only thing there: everything to its left is
   a decision about the next turn, and this is the one report. */
.row .meter { margin-left: auto; }
.row .opt,
.row :deep(.trigger) { border-color: transparent; background: transparent; }
.row .opt:hover:not(:disabled),
.row :deep(.trigger:hover),
.row :deep(.trigger.open) { border-color: transparent; background: var(--hover); }
.row .opt.on { border-color: transparent; background: var(--accent-soft); }

.opt {
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  font-size: 11px;
  color: var(--text-muted);
  background: var(--inset, var(--bg));
  white-space: nowrap;
}
.opt:hover:not(:disabled) { color: var(--text); background: var(--hover); }
.opt.on { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }
.xs { width: 11px; height: 11px; }
.hidden { display: none; }

/* ── what is attached ──────────────────────────────────────────────────── */

.files {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0 0 8px;
  padding: 0 4px;
  list-style: none;
}
.files li {
  position: relative;
  /* One square, whatever is in it — the thread's tiles made the same call.
     Files and pastes used to be 220px pills beside 48px pictures, so a turn
     carrying both read as two lists pushed together. */
  width: var(--tile, 72px);
  height: var(--tile, 72px);
  flex: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  padding: 6px 5px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--inset, var(--bg));
  color: var(--text-muted);
  overflow: hidden;
  /* Every tile opens: a picture into the viewer, a paste or a file into a
     sheet to read — and a paste to edit. */
  cursor: pointer;
}
.files li:hover { border-color: var(--line-strong); }
/* An image is shown, so it gets no chrome of its own: the thumbnail is the
   tile. */
.files li.pic {
  padding: 0;
}

/* "This one is not about any particular point."
   A note, at the weight of a note: it is the quieter of the two states and
   the one that is true by default, so it says so without arguing. */
.tok {
  position: absolute;
  left: 3px;
  bottom: 3px;
  padding: 0 4px;
  border-radius: 4px;
  background: var(--panel-raised);
  color: var(--text-dim);
  font-size: 9px;
  font-weight: 620;
  line-height: 13px;
  white-space: nowrap;
}
/* On a file or a paste the bottom edge carries its size, so the note moves
   to the top, where only the hover buttons on the right compete for room. */
.files li:not(.pic) .tok { top: 3px; bottom: auto; background: var(--hover); }
.files li.pic img { width: 100%; height: 100%; object-fit: cover; display: block; }

/* A file: the mark says "a file", the name says which, the size says how much. */
.files .glyph { width: 14px; height: 14px; flex: none; color: var(--text-dim); }
.files .fname {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  max-width: 100%;
  overflow: hidden;
  text-align: center;
  font-size: 9.5px;
  line-height: 1.25;
  word-break: break-all;
}
.files .fsize { flex: none; font-size: 9px; line-height: 1.2; color: var(--text-dim); white-space: nowrap; }

/* A paste reads from the top-left like the page it came from — unwrapped, so
   its indentation is still its indentation — and runs out into a fade. */
.files li.text { align-items: stretch; justify-content: flex-start; padding: 5px 5px 4px; }
.files .snip {
  flex: 1;
  min-height: 0;
  margin: 0;
  overflow: hidden;
  /* A preview, not text to select: base.css gives every `pre` the I-beam,
     which made this the one tile that did not point like the others. */
  cursor: inherit;
  user-select: none;
  font-family: var(--mono);
  font-size: 6.5px;
  line-height: 1.35;
  white-space: pre;
  color: var(--text-muted);
  -webkit-mask-image: linear-gradient(to bottom, #000 55%, transparent);
  mask-image: linear-gradient(to bottom, #000 55%, transparent);
}
.files li.text .fsize { text-align: right; }
/* A reference is prose out of the thread, not a page of code: it wraps, in the
   face it was read in, where a paste keeps its lines and its indentation. */
.files li.quote .snip { font-family: inherit; font-size: 7.5px; white-space: pre-wrap; overflow-wrap: anywhere; }

/* A tagged conversation wears the file tile. Its name is a sentence, not a
   path, so it breaks between words; and while its summary is being written it
   is not yet a thing to open. */
.files .fname.title { word-break: normal; overflow-wrap: anywhere; }
.files li.pending { cursor: progress; border-style: dashed; }
/* A command is code: its own face, and a failed run says so in the one colour
   that means it. */
.files .fname.cmd { font-family: var(--mono); font-size: 8.5px; }
.files .fsize.failed { color: var(--danger); }
.files li.pending .fname { color: var(--text-dim); }
.files li.pending .fsize { color: var(--accent); }

/* Present on every tile, and only legible on the one under the cursor: a strip
   of five ✕ is a row of buttons where a list of files should be. */
.drop {
  position: absolute;
  top: 3px;
  right: 3px;
  display: grid;
  place-items: center;
  width: 16px;
  height: 16px;
  border: 1px solid var(--line);
  border-radius: 50%;
  background: var(--panel-raised);
  color: var(--text-dim);
  opacity: 0;
  transition: opacity 90ms ease;
}
.drop.unfold { right: 22px; }
.files li:hover .drop, .drop:focus-visible { opacity: 1; }
.drop:hover { color: var(--danger); }
/* Unfolding loses nothing, so it does not warn like removing does. */
.drop.unfold:hover { color: var(--text); }

/* An escape hatch, not a call to action: it is offered at the weight of the
   controls around it, and only turns red under the cursor — the moment it is
   about to be used. */
/* The send button's twin: the same 30px square, one glyph, the verb in the
   tooltip. A filled square is the stop sign every player has taught. */
.btn.stop {
  width: 30px;
  height: 30px;
  padding: 0;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--inset, var(--bg));
  color: var(--text-muted);
}
.btn.stop .sq { width: 11px; height: 11px; fill: currentColor; stroke-width: 0; border-radius: 2px; }
.btn.stop:hover {
  color: var(--danger);
  border-color: var(--danger);
  background: var(--danger-soft);
}

.mentions {
  position: absolute;
  left: 10px;
  right: 10px;
  /* Above the box, never over it: tucked into its top edge, it sat on the
     send button wherever the box is one line tall. */
  bottom: calc(100% + 6px);
  z-index: 5;
  margin: 0;
  padding: 4px;
  list-style: none;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--panel-raised);
  box-shadow: var(--shadow-sm);
  /* About eleven rows and three kinds' headers; past that it scrolls, and the
     row the arrows land on is brought into view. */
  max-height: 340px;
  overflow-y: auto;
}
.mentions li {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 8px;
  border-radius: 5px;
  font-size: var(--fs-xs);
  color: var(--text-muted);
  cursor: pointer;
}
.mentions li.on { background: var(--selected); color: var(--text); }
/* Listed so the command is still where it is looked for; the tooltip says why it cannot run. */
.mentions li.off { opacity: 0.4; cursor: default; }
.mentions .from {
  margin-left: auto;
  padding-left: 10px;
  flex: none;
  font-size: 10px;
  color: var(--text-dim);
}
.mentions .lucide { flex: none; color: var(--text-dim); }
.mentions .path { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mentions .path.cmd { flex: none; font-family: var(--mono); color: var(--text); }
/* A ticket's title, after its key: the part that gives way when the row is short. */
.mentions .path.key + .path { flex: 1 1 auto; }
/* A kind's header: small and dim, the count at the far end. Not a row the
   arrows stop on. */
.mentions li.head {
  padding: 7px 8px 2px;
  font-size: 10.5px;
  font-weight: 560;
  color: var(--text-dim);
  cursor: default;
}
.mentions li.head:first-child { padding-top: 3px; }
.mentions li.head .n { margin-left: auto; font-weight: 400; }
.mentions li.add { color: var(--text-dim); }
.mentions li.add.on { color: var(--text); }
.mentions :deep(svg.sm) { flex: none; width: 12px; height: 12px; }

/* §5 — the ticket the conversation opens with. Left out, it stays, dimmed,
   until the first message: the way back is where it was. */
.files li.opening.off { opacity: 0.5; border-style: dashed; }
.files li.opening.off:hover { opacity: 0.8; }
.mentions .args { flex: none; font-family: var(--mono); color: var(--text-dim); }
.mentions .args::before { content: '['; }
.mentions .args::after { content: ']'; }
.mentions .tiny {
  flex: none;
  width: 16px;
  height: 16px;
  border-radius: 3px;
  object-fit: cover;
  display: block;
}
</style>
