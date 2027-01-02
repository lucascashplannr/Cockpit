import { computed, nextTick, reactive, ref, shallowRef, toRaw, watch } from 'vue'
import type { Component, Raw } from 'vue'
import type {
  Account, AccountLimits, AccountsState,
  AddRepoSource, AgentAnswers, AgentLoadout, AgentScope, AgentScopePreview, AgentTurn, Attachment, AttachmentInput,
  BranchRef, Conversation, ConversationMarkKind, CockpitEvent, CockpitSettings, MarkStatus, ServerPush,
  CommitPreview, ConflictProposal, CoreStatus, MovedProject, MoveJob, MovePlan, ReviewStatus, Declaration, Declarations, DeclaredCommand, DeclaredServer, EngineOptions, GuessedServer, PermissionMode,
  DatabasePlan, DocsInfo, DocsOffer, DocsPage, DocsProposalSet, DocsSignals, ErasedMemory, MemorySummary, Topic,
  ApplyResult, FolderListing, NewProjectSource, PlanPreview, ProcessLog, Project, RevertPreviewEntry, SeedProposal,
  GitState, LoadoutChoice, ProjectSettings, RepoFeature, QuoteSource, RpcResult, SkillInfo, SkillWhere, RuntimeUpResult, ServerBoardRow, StashEntry, TicketDetail, TicketMove, TicketPlaces, TicketRef, TrackerChoice, Workspace,
} from '@cockpit/shared'
import { anchorsIn, handleFor, isTracker, MARK_STATUSES_DEFAULT, matchesBranch, newId, protectedPatterns, slugify, splitPrompt, standingOn, trackerName } from '@cockpit/shared'
import { CoreClient, CoreError } from './client.js'
import { bake, inkDirty, inkMarks, inkOf, type Ink, type Mark } from './markup.js'
import type { ConnectionState } from './client.js'
import type { DictationEvent, DictationStatus } from './dictation.js'

/**
 * A thin reactive mirror of what the core pushes. It deliberately holds no
 * derived truth of its own: §3.4 applies to the UI too — if it is not in the
 * last push, it is not displayed.
 */

/** A row of the list someone can right-click or open the details of. */
export type ListTarget = { kind: 'workspace'; id: string } | { kind: 'topic'; id: string }
/** What a right-click menu can be about: a row of the list, a conversation (its tab, its History row), or a project's rail tile. */
export type MenuTarget = ListTarget | { kind: 'conversation'; id: string } | { kind: 'project'; id: string } | ItemsTarget
/**
 * A menu whose verbs belong to the tool that opened it (a file of the Code
 * tree: only the tree can rename in place). `id` is what it is about; the
 * groups are parted by a hairline. They hold components, hence `markRaw`.
 */
export interface ItemsTarget {
  kind: 'items'
  id: string
  /** Facts about it, said above the verbs under its `id`. */
  about?: string[]
  groups: Raw<MenuItem[][]>
}
export interface MenuItem {
  icon: Component
  label: string
  /** Absent on a row that only opens its `sub`. */
  run?: () => unknown
  warn?: boolean
  /** Kinds of the same verb, in a menu that opens beside the row. */
  sub?: { label: string; title?: string; run: () => unknown }[]
}

/** What the folder picker is being opened for — it is not always a project. */
export interface PickFolderOptions {
  title?: string
  message?: string
  buttonLabel?: string
  defaultPath?: string
  /** A .zip (or .skill) may be picked as well as a folder: a skill as claude.ai hands it out. */
  zip?: boolean
}

/** What the app knows about itself, as opposed to what the service reports. */
export interface HostInfo {
  version: string
  build: 'packaged' | 'source'
  port: number
  /** The address of a core on another machine, or null for this one's. */
  remote?: string | null
  home: string
  appLog: string
  coreLog: string
  electron: string
  platform: string
  /** The Intel build running under Rosetta on Apple Silicon. */
  intelOnArm?: boolean
}

/** The end of a log file. `missing` when nothing has written it yet. */
export interface LogTail {
  path: string
  text: string
  size: number
  missing: boolean
}

/** Which core this window talks to. */
export interface CoreTarget {
  url: string
  /** On another machine: nothing of its disk is this window's disk. */
  remote: boolean
  /** For Open in IDE over Remote-SSH: a name from ~/.ssh/config, or user@host. */
  sshHost: string | null
  /** Set by `COCKPIT_URL` for this launch, not by Settings. */
  fromEnv: boolean
  /** The server's name in the list, or its host; null on this machine. */
  name?: string | null
  /** Which saved server is in use, or null for this machine (or `COCKPIT_URL`). */
  active?: string | null
  /** Every saved server. Absent before the list. */
  servers?: SavedServer[]
}

/** A core on another machine, as Settings › Service lists it. Its token stays in the app's main process. */
export interface SavedServer {
  id: string
  name: string
  url: string
  sshHost: string | null
}

/** What adding or changing a saved server sends: an empty token keeps the saved one. */
export interface ServerInput {
  id?: string
  name: string
  url: string
  token: string
  sshHost: string
  use?: boolean
}

type HostResult = Promise<{ ok: boolean; error?: string; id?: string }>

/** §13 rule 1 — the whole of what the renderer may ask of its host. */
interface CockpitHost {
  corePort: number
  /** The token the core's socket asks for, or null when there is none to read. */
  coreToken?: () => string | null
  /** Where the core is, read once per page load. Absent before stage 3. */
  coreTarget?: () => CoreTarget
  /** Adds or changes a saved server; `use` switches to it and reloads the window. */
  saveServer?: (opts: ServerInput) => HostResult
  serverAccess?: (id: string) => Promise<{ url: string; token: string; name: string } | null>
  /** Switches to a saved server, or null for this machine's core; reloads the window. */
  useServer?: (id: string | null) => HostResult
  /** Forgets a saved server; the one in use gives way to this machine. */
  forgetServer?: (id: string) => HostResult
  /** `process.platform`, so the window can draw what only macOS needs. */
  platform?: string
  /** Absolute path, or null when the user cancels. Absent outside Electron. */
  pickFolder?: (opts?: PickFolderOptions) => Promise<string | null>
  /** Brings a core back after one was stopped. Absent outside Electron. */
  restartCore?: () => Promise<boolean>
  /** This app's version, build and paths. Absent outside Electron. */
  info?: () => Promise<HostInfo>
  /** The end of this app's own log file. */
  appLog?: (bytes?: number) => Promise<LogTail>
  /** Opens the logs folder in the file manager. */
  revealLogs?: () => Promise<string>
  /** The window's own three verbs, drawn by TrafficLights. Absent in a browser. */
  window?: { close: () => void; minimize: () => void; zoom: (alt: boolean) => void }
  /** The microphone to words, through the host, which holds the key. Absent in a browser. */
  dictation?: {
    status: () => Promise<DictationStatus>
    save: (patch: { languages?: string[]; words?: string }) => Promise<DictationStatus>
    /** An empty key forgets the saved one. */
    setKey: (key: string) => Promise<{ ok: boolean; error?: string }>
    start: (opts: { id: string; keywords: string[] }) => Promise<{ ok: boolean; needsKey?: boolean; error?: string }>
    audio: (id: string, pcm: ArrayBuffer) => void
    stop: (id: string) => void
    cancel: (id: string) => void
    onEvent: (fn: (e: DictationEvent) => void) => () => void
  }
  /** A native notification; a newer one with the same id replaces the older. */
  notify?: (opts: { id: string; title: string; subtitle?: string; body: string }) => void
  /** The id of a notification that was clicked. Returns the unsubscribe. */
  onNotifyClick?: (fn: (id: string) => void) => () => void
}

const host = (window as unknown as { cockpitHost?: CockpitHost }).cockpitHost

/** Dictation, where there is a host to hold its key (core/dictation.ts). */
export const hostDictation = host?.dictation ?? null

/** Native notifications, where there is a host to show them. */
export const hostNotify =
  host?.notify && host.onNotifyClick ? { show: host.notify, onClick: host.onNotifyClick } : null

/**
 * The window chrome the app draws itself, and only where there is a window to
 * draw it for: absent in the browser dev server, and absent off macOS, where
 * the native frame is still there and still has its own buttons.
 */
export const hostWindow = host?.platform === 'darwin' ? (host.window ?? null) : null

/** What "show this folder" is called where the window is running. */
export const revealLabel =
  host?.platform === 'win32'
    ? 'Show in Explorer'
    : host?.platform === 'darwin' || !host?.platform
      ? 'Reveal in Finder'
      : 'Open containing folder'
const PORT = host?.corePort ?? 7717

/**
 * The core this window talks to: this machine's on its port, or one on a
 * server (Settings › Service). Read once: switching reloads the window, since
 * every piece of state here belongs to one core.
 */
export const coreTarget: CoreTarget = host?.coreTarget?.() ?? {
  url: 'ws://127.0.0.1:' + PORT,
  remote: false,
  sshHost: null,
  fromEnv: false,
}
/** The core is on another machine: its paths are not this machine's paths. */
export const remoteCore = coreTarget.remote
const CORE_URL = coreTarget.url

export type TabId = 'code' | 'diff' | 'agent' | 'memory' | 'docs' | 'output' | 'terminal' | 'browser' | 'ticket'

/**
 * The four roles, in the order they are used.
 *
 *   1. navigate  — projects, repos, worktrees, branches: what you aim at
 *   2. agent     — the act, working on (1), with the memory as its tool
 *   3. review    — Diff, Code, Output: reading what came out of (2)
 *   4. run       — the runtime and the terminal: seeing it work
 *
 * The Agent owns the panel permanently; these are what open beside it.
 */
export type ReviewTool = 'diff' | 'code' | 'output' | 'terminal' | 'browser' | 'memory' | 'docs'

/**
 * §12 — how the window is divided between the two things it can show on the
 * right: the Agent, and the review column.
 *
 * Three named states rather than one boolean, because the boolean could only
 * ever say "beside" or "not at all". Reading a long diff, or a file, wants the
 * whole width and does not want the conversation next to it, and the only way
 * to get that was to drag the divider across the window and drag it back.
 *
 * They are an ordered ladder, left to right — how much of the window the
 * review has: none, some, all. That order is what the two keystrokes walk and
 * what the control draws.
 */
export type ShellView = 'agent' | 'split' | 'review'

/** The ladder, in order. The one place that says what "next" means. */
export const SHELL_VIEWS: ShellView[] = ['agent', 'split', 'review']


/**
 * What the ladder sits at until somebody moves it.
 *
 * It sat at `high`, which is a whole rung above what `claude` runs at when
 * nothing asks — and the rung is paid in wall clock, not in quality. Measured
 * on one question against this repository, same flags, same tool set: `high`
 * took 92s and `medium` 63s, for the same answer, the same number of calls and
 * the same money. That 30s was most of why a question asked here came back
 * later than the same question asked in the CLI, and nobody had chosen it.
 *
 * The rungs above are still one click away in the composer, where choosing to
 * spend another half-minute is a decision somebody is making rather than a
 * default they inherited.
 */
const DEFAULT_EFFORT = 'medium'

export const state = reactive({
  connection: 'connecting' as ConnectionState,
  connectionDetail: '' as string,
  /** The first bootstrap has answered, or failed trying. Lets the splash go. */
  booted: false,
  projects: [] as Project[],
  workspaces: [] as Workspace[],
  topics: [] as Topic[],
  agents: [] as Conversation[],
  /**
   * §6 — removed conversations opened from a memory note that names them.
   * Never in `agents`, which is the list: only here, so the thread can show.
   */
  keptAgents: [] as Conversation[],
  events: [] as CockpitEvent[],

  /**
   * §3.3 — the sentence being written right now, per conversation.
   *
   * Deliberately *not* in `events`: the journal is what the transcript derives
   * from, and a token is not something that happened. This is painted while it
   * arrives and thrown away the instant the durable `agent.output` lands with
   * the finished message, so the transcript never shows the same words twice.
   */
  deltas: {} as Record<string, { messageId: string; text: string }>,

  /**
   * How far into the answer the turn in flight is, per conversation, in the
   * engine's own output tokens.
   *
   * Beside the journal for the same reason the deltas are, and for one more:
   * it is the only thing on screen that moves while an agent is thinking with
   * nothing to show for it yet. A spinner says "something is happening"; a
   * count that climbs says the same thing and can be trusted, because a hung
   * turn's count stops.
   */
  progress: {} as Record<string, number>,

  /**
   * §3.3 — one conversation's transcript, fetched whole and then kept current
   * by the same events that update everything else.
   *
   * This used to be read straight out of `events`, which is a rolling buffer
   * of the last few hundred events across every project. So yesterday's thread
   * opened as a column of questions with no answers under them, and a busy
   * conversation lost its own opening while it was still running — the journal
   * had all of it, and nothing was asking for it by conversation.
   */
  transcripts: {} as Record<string, CockpitEvent[]>,

  /**
   * §8 — what each process is writing, live, keyed by process.
   *
   * Beside the journal rather than in it, for the same reason agent deltas are
   * (§3.3): a dev server writes thousands of lines an hour and none of them
   * are history. Bounded per process, and the oldest go first — a log view is
   * read from the bottom.
   *
   * Per process, not one string per workspace: the output pane shows each run
   * under its own name, and a workspace string had no seams to cut it at. It
   * also only holds what arrived *since the pane last read the history* —
   * `loadRuntimeLogs` drops it — because keeping everything since the window
   * opened printed every line twice, once from each.
   */
  procOutput: {} as Record<string, { workspaceId: string; label: string; text: string; at: number }>,
  /**
   * How each process ended, as the journal reports it. Nothing else tells the
   * window, and without it a `build` that finished a minute ago still read
   * *running* under its own output.
   */
  procExits: {} as Record<string, number | null>,

  /** §11 — every checkout with a runtime, across every project. */
  board: [] as ServerBoardRow[],

  status: null as CoreStatus | null,
  /** This window's own version and paths, read once from the host. */
  hostInfo: null as HostInfo | null,
  /** The sheet that counts what was done here: conversations, tools, acts. */
  usageOpen: false,
  /** A restart of the service is under way: the banner says so instead of offering one. */
  restarting: false,

  activeProjectId: null as string | null,
  activeWorkspaceId: null as string | null,
  /**
   * §12 had six peer tabs, which flattened four different roles into one row:
   * the Agent is the act, Memory is its tool, Diff/Code/Journal are review
   * after the fact, and the runtime is how you see it run. So there is no
   * `activeTab` any more — there is what the agent is doing, and what you have
   * opened beside it.
   */
  /**
   * Layer 3, as a fourth column. `agent` by default: the chat gets the width
   * until there is something to read.
   */
  view: 'agent' as ShellView,
  reviewTool: 'diff' as ReviewTool,
  /** A command on its way to the Terminal, typed and run there once its shell is up — see `runInTerminal`. */
  terminalSend: null as TerminalSend | null,
  /** Each place's open terminals, in tab order, and the one in front — see `terminalsAt`. */
  terminals: loadTerminals(),
  /**
   * §2 — the Diff is two readings of one repository: what is not committed
   * yet, and what was committed and pushed. The second is reached from the
   * last commit at the foot of the first, not from a tab of its own — it is
   * the history *behind* the commit box, and that is where you look for it.
   */
  diffMode: 'changes' as 'changes' | 'commits',
  /** The commit Commits opens on, once, then forgets. */
  commitsFocus: null as string | null,
  /** Commits narrowed to one file — opened from the Code tab, `null` for the whole repository. */
  commitsFile: null as string | null,
  /** The bar's Commit was pressed: the commit box takes the caret, once, then forgets. */
  commitAsked: false,
  /** §6 — each project's memories, and which one the next conversation on a scope uses. */
  memories: {} as Record<string, MemorySummary[]>,
  /** §6 — the erased ones the service still keeps, per project. */
  erasedMemories: {} as Record<string, ErasedMemory[]>,
  memoryChoice: {} as Record<string, string>,
  /** §6 — instruction files, skills and docs for the next conversation, per scope. */
  loadoutChoice: {} as Record<string, Partial<LoadoutChoice>>,
  /** Every account the service holds, and which one each project and topic uses. Null until asked. */
  accounts: null as AccountsState | null,
  /** Each Claude account's plan limits, as last read. Null until asked. */
  accountLimits: null as AccountLimits[] | null,
  /** The agent account picked for the next conversation on a scope, by scope key. */
  accountChoice: {} as Record<string, string>,
  /** §6 — the skills on disk for a set of checkouts, keyed by their ids joined. */
  skillsOnDisk: {} as Record<string, SkillInfo[]>,
  /** §6 — every skill on this machine, for Settings › Skills; null until that section first opens. */
  allSkills: null as SkillInfo[] | null,
  /** §6 — what Claude would load in a set of checkouts, asked without a conversation. */
  engineCatalog: {} as Record<string, AgentLoadout | null>,
  /**
   * §7 — scopes where the person chose to work Alongside the conversation
   * already running there, by scope key. Said once, for the next start or
   * resume on that scope; the conversation itself remembers it after that.
   */
  alongside: {} as Record<string, boolean>,
  /** §9 — each project's linked docs, and the proposals still waiting on someone. */
  docsInfo: {} as Record<string, DocsInfo | null>,
  docsPending: {} as Record<string, DocsProposalSet[]>,
  /** Every page, as the core indexes them (`docs.index`). */
  docsIndex: {} as Record<string, DocsPage[]>,
  /** Agents' flags and the offers made at Send and `/next` (`docs.signals`). */
  docsSignals: {} as Record<string, DocsSignals>,
  /** The page the Docs reader shows, per project — null is the index. */
  docsOpen: {} as Record<string, { path: string; anchor: string | null } | null>,
  /** Every conversation on this scope, over the chat rather than beside it. */
  historyOpen: false,

  /**
   * §7 — the scope the composer is aimed at, and the prompt being written for
   * it. Held here rather than in the tab so that going to the Diff to check
   * what changed does not throw away a half-written prompt.
   */
  agentScope: null as AgentScope | null,
  /**
   * §7 — the project narrowed to some of its repositories, by project id: what
   * the next conversation opened on it will be started on. Absent means all of
   * them. Held for the session only, as the view of a place is — a narrowing
   * remembered from last week is a project that quietly is not one.
   */
  projectOnly: {} as Record<string, string[]>,
  /**
   * §7 — standing on more than one repository (the project, a topic across
   * several), the Diff, the Code and the Terminal are still about one at a
   * time: which one, by `reviewSpan`'s key. Absent means the first with changes.
   */
  spanRepo: {} as Record<string, string>,
  /**
   * Same key: the span's Terminal is at its folder (`spanFolder`) — in every
   * repository at once — rather than in the one picked. The Diff has no such
   * reading (its "All" is `spanDiffAll`), so it keeps the pick.
   */
  spanAtFolder: {} as Record<string, boolean>,
  /**
   * Same key, for the Code: its tree is the span's folder, every repository
   * side by side under it — the topic's root, the group's, the project's.
   * Apart from the Terminal's: a shell standing there is not a tree asked for.
   */
  spanCodeAtFolder: {} as Record<string, boolean>,
  /**
   * Same key: the span's Diff lists every repository's changes at once
   * (`spanDiffAll`). The one picked is still where the commit box, the stash
   * and the discard act — the repository of the file being read.
   */
  spanDiffAll: {} as Record<string, boolean>,
  /**
   * What is being written, per conversation.
   *
   * One draft for the whole window meant a half-typed question followed you
   * into whatever thread you opened next, and was gone from the one you left
   * it in. A draft belongs to the thing it is being said to.
   */
  drafts: {} as Record<string, string>,

  /**
   * The screenshots and files put into that same box, keyed the same way.
   *
   * Beside `drafts` rather than inside it, so a half-written question and the
   * mockup it is about travel together: leaving a thread and coming back has
   * to give you both or neither.
   *
   * In memory only, like the drafts. The bytes go to the core when the turn is
   * sent, and until then they are worth exactly what an unsent sentence is.
   */
  attachments: {} as Record<string, DraftFile[]>,

  /**
   * How the engine is asked to run. Remembered here rather than on the
   * conversation: the window is where the choice is made, and passing it again
   * on resume keeps a thread on the model it was started with without adding a
   * column to a schema whose bump costs the user their history.
   */
  engineOptions: { model: 'opus', effort: DEFAULT_EFFORT, permissionMode: 'acceptEdits' } as EngineOptions & {
    permissionMode: PermissionMode
  },

  /**
   * Who approves a tool call, per conversation and keyed like `drafts`.
   *
   * One mode for the whole window meant Plan picked in one conversation was
   * Plan in every other one opened after it. `engineOptions.permissionMode`
   * is only what a conversation with no choice of its own starts from.
   */
  modes: {} as Record<string, PermissionMode>,

  /**
   * §6 — what has been asked here before, newest first. `↑` in an empty
   * composer walks it, which is the cheapest possible way to re-run a prompt
   * with one word changed.
   */
  promptHistory: [] as string[],

  /**
   * §16 + §3.7 — the undo being asked about, and what it would cost.
   *
   * At app level rather than inside the thread: it is a decision that discards
   * work, and those are confirmed in a dialog in this app, never in a strip of
   * text that a stray click can dismiss.
   */

  /**
   * The attachment being looked at properly — a picture, a paste or a file —
   * and the ones it sits among.
   *
   * At app level like the dialogs, and for the same reason: it covers the
   * window, so it cannot belong to the panel that happened to open it — a
   * conversation switched underneath it would take the picture away with it.
   */
  pendingView: null as AttachmentView | null,
  /** A Mermaid diagram from a markdown preview, open full-window (its SVG markup). */
  diagramView: null as string | null,

  paletteOpen: false,
  /** What the palette opens with: `/` lands on files, `#` on text search. */
  paletteSeed: '',
  /**
   * A file something asked the Code tool to open, and the line to put the
   * cursor on. Consumed by the tool once it is showing that workspace — the
   * palette closes before the tool has even mounted, so it cannot call it.
   */
  codeRequest: null as { workspaceId: string; path: string; line: number | null } | null,
  /**
   * The folder picker drawn by the window (FolderBrowser) for a core on
   * another machine: its folders, not this machine's. `done` settles the
   * promise `pickFolder` returned.
   */
  folderPick: null as {
    opts: PickFolderOptions
    done: (path: string | null) => void
    /** Another lister than the core's own folders: a machine reached over SSH. */
    list?: (path: string | null) => Promise<FolderListing>
    /** Whose folders, said beside the title. */
    on?: string
  } | null,
  /** §7 — the sheet that creates a project rather than finding one. */
  newProjectOpen: false,
  /** Which of the three sources the sheet opens on. */
  newProjectMode: 'scratch' as NewProjectSource['kind'],
  /** §7 — the sheet that adds a repository to a project that already exists. */
  addRepoProjectId: null as string | null,
  /** The saved server the Move sheet sends projects to; null while it is closed. */
  moveServerId: null as string | null,
  /** §15 — machine-local settings: the Dev folder, the editor, commit rules. */
  settingsOpen: false,
  /** The section the sheet shows; set before opening it to land somewhere. */
  settingsSection: 'general' as 'general' | 'agents' | 'accounts' | 'skills' | 'projects' | 'statuses' | 'commits' | 'dictation' | 'service',
  /** A tracker's form to open in Settings › Accounts: the Tickets picker's Connect row. */
  accountsAdd: null as 'trello' | 'jira' | null,
  settings: null as CockpitSettings | null,
  /** Where projects already live, offered when no Dev folder is set. */
  suggestedDevRoot: null as string | null,
  /** The project whose settings sheet is open, by id. */
  editingProjectId: null as string | null,
  /** The right-click menu on a list row, where it was opened and on what. */
  contextMenu: null as { x: number; y: number; target: MenuTarget } | null,
  /** The details sheet of one row of the list. */
  /** `ticket`: opened to link one, so a topic's sheet opens its list. */
  detailsFor: null as (ListTarget & { ticket?: boolean }) | null,
  /** §4 — the sheet that opens a topic across N repositories. */
  topicDialogOpen: false,
  /**
   * §4 — the sheet that makes a group (`groupId` null, with `pick` ticked) or
   * renames one. A group is a folder of repositories, so both move folders.
   */
  groupDialog: null as { projectId: string; groupId: string | null; pick: string[] } | null,
  /** The sheet that sets a conversation's or a topic's status and note. */
  markDialog: null as { on: MarkOn; id: string } | null,
  /** §6 — the summary being read: the one in use, or the one written at `at`. */
  summaryOf: null as { sessionId: string; at?: number } | null,
  pendingPlan: null as PlanPreview | null,
  /**
   * §4 — what produced the plan on screen, and against which base.
   *
   * Only Catch up needs it, and it is the whole of "catch up from another
   * branch this time": the base is not a setting you go and change, it is a
   * word in the plan you are already reading. `workspaceId` is the checkout
   * whose branch list gets offered — for a topic, the first repository it
   * spans. `base` is the name the question uses; `chosen` is what was picked
   * for all of it ('' when nothing was), and `bases` what was picked for one
   * repository of a topic, by workspace id.
   */
  pendingPlanFrom: null as
    | { scope: { kind: 'workspace'; id: string } | { kind: 'topic'; id: string }
        workspaceId: string
        base: string
        chosen: string
        bases: Record<string, string> }
    | null,
  pendingConfirm: null as PendingConfirm | null,

  /**
   * §8 — the declared one-shots for wherever you are standing, and the one
   * being asked about.
   *
   * Per workspace rather than per project because that is what decides where
   * they run: the same `build` is a different act in a topic and on main, and
   * a list that did not follow the selection would be quietly lying about
   * which folder is about to be built.
   */
  commands: [] as DeclaredCommand[],
  /** §8 — the declared servers of the selected checkout, for the Start menu. */
  servers: [] as DeclaredServer[],
  /**
   * The checkout `commands` and `servers` were read for, or null before the
   * first answer. The bar draws its Start and Run from these two lists, and a
   * list that belongs to nobody yet — or to the repository you just left —
   * draws the wrong shape: a bare Start on a repository that has named
   * servers. So it draws them only once this matches the selection.
   */
  declaredFor: null as string | null,
  pendingCommand: null as { command: DeclaredCommand; answers: Record<string, string> } | null,

  /** §8 — the editor for what this project declares. Project-scoped (§8). */
  declareOpen: false,
  /**
   * The scope it opens on and cannot leave: `''` the project, a repository
   * folder name, or null for "you choose".
   *
   * Opened from somewhere that already means a scope — the bar, which is about
   * a checkout; project settings, which are about the project — the chooser is
   * noise: it offers to answer a question that was answered by the click that
   * got you here. Only the palette, which stands nowhere in particular, leaves
   * it open.
   */
  declareLock: null as string | null,
  /**
   * The half it opens on: servers, commands, or null for both.
   *
   * Same argument as `declareLock`, one level down. Reached from the Start
   * menu the sheet is about servers and reached from the Run menu it is about
   * commands — the click already said which, and showing the other half is
   * two lists to read where one was asked for. The general ways in (the ⋯
   * menu, the palette, project settings) still open on both, because from
   * there the question really is open.
   */
  declareSection: null as 'server' | 'command' | null,
  /**
   * The project the sheet is about, which is not always the one you are in:
   * a project's settings open from the rail for any project, and the sheet
   * reached from them has to be that project's — not the active one's.
   */
  declareProjectId: null as string | null,
  /**
   * Reached from that project's settings, which stay open beneath it: the
   * sheet is a step into them, so it leads with a way back instead of an icon.
   */
  declareFromProject: false,
  /** Start all's own sheet, over the one of servers. */
  declareStart: false,
  declarations: null as Declarations | null,
  /** The project `declarations` were read for — two sheets can ask for two. */
  declarationsFor: null as string | null,
  planBusy: false,
  /**
   * §4 — a topic whose plan is running and which has no row yet. The list
   * draws it where it will land, folded, with a spinner for a lid.
   */
  openingTopic: null as { projectId: string; name: string } | null,
  toasts: [] as ToastItem[],
  theme: (localStorage.getItem('cockpit.theme') ?? 'system') as 'system' | 'dark' | 'light',
  /** What earns a system notification while the window is in the background. */
  notifications: readNotifyPref(),
})

export const termOutput = shallowRef(new Map<string, string[]>())
const termListeners = new Map<string, ((d: string) => void)[]>()
const termExitListeners = new Map<string, (() => void)[]>()

/*
 * The window's one connection and its one state, so never hot-swapped: a new
 * copy of this module opens a second socket beside the old one, which stays
 * open, and every push arrives twice — a terminal draws each keystroke twice.
 * A change here reloads the page instead.
 */
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload())

export const client = new CoreClient(CORE_URL, {
  onState(s, detail) {
    state.connection = s
    state.connectionDetail = detail ?? ''
    // 'outdated' is a working connection, just an incomplete one: everything
    // that does exist should still load, and the banner explains the rest.
    if (s === 'connected' || s === 'outdated') void bootstrap()
  },
  onProjects(p) {
    state.projects = p
    ensureSelection()
    // §8 — the manifest is not watched, so a rescan is the moment a newly
    // declared command can appear. Projects are pushed far less often than
    // workspaces, which is why the refresh hangs off this one and not that.
    void refreshCommands()
  },
  onTopics(f) {
    state.topics = f
  },
  onWorkspaces(w) {
    const next = sameWhereSame(state.workspaces, calm(w))
    if (next === null) return
    state.workspaces = next
    ensureSelection()
  },
  onAgents(incoming) {
    const s = sameWhereSame(state.agents, incoming)
    if (s === null) return
    state.agents = s
    // One picked back up is in the list again, and the list is the live copy.
    if (state.keptAgents.length) state.keptAgents = state.keptAgents.filter((k) => !s.some((c) => c.id === k.id))
  },
  onAgentProgress(sessionId, outputTokens) {
    state.progress[sessionId] = outputTokens
  },
  onAgentDelta(sessionId, messageId, text) {
    const cur = state.deltas[sessionId]
    // A new message replaces the last one rather than appending to it: two
    // messages in one turn is ordinary, and concatenating them would read as
    // one long garbled paragraph.
    if (!cur || cur.messageId !== messageId) state.deltas[sessionId] = { messageId, text }
    else cur.text += text
  },
  onEvent(e) {
    state.events.push(e)
    if (e.type.startsWith('docs.') && e.projectId) void refreshDocs(e.projectId)
    if (e.type.startsWith('memory.')) {
      const pid = e.projectId ?? state.workspaces.find((w) => w.id === e.workspaceId)?.projectId
      if (pid) refreshMemoriesSoon(pid)
    }
    if (state.events.length > 800) state.events.splice(0, state.events.length - 800)
    if (e.type === 'process.exited') {
      const p = e.payload as { id?: string; code?: number | null }
      if (p?.id) state.procExits[p.id] = p.code ?? null
    }
    // A transcript already on screen is kept current by the same event that
    // updated the journal, rather than by re-fetching the thread. Only the
    // ones that have been opened: holding every conversation's would make this
    // buffer the thing it was supposed to replace.
    if (e.actor.kind === 'agent') {
      const t = state.transcripts[e.actor.sessionId]
      if (t) t.push(e)
    }
    // The finished message has landed, so the draft of it goes. Matching on
    // the id rather than clearing blindly: the next message may already be
    // streaming by the time this one is journalled.
    if (e.actor.kind === 'agent') {
      const sid = e.actor.sessionId
      // A process that is gone is not part way through anything. Cleared here
      // rather than left to the last `progress` push, which a session killed
      // mid-turn never sends.
      if (e.type === 'agent.session_ended') delete state.progress[sid]
      const cur = state.deltas[sid]
      if (!cur) return
      if (e.type === 'agent.session_ended') delete state.deltas[sid]
      else if (e.type === 'agent.output') {
        const id = (e.payload as { messageId?: string | null })?.messageId
        if (!id || id === cur.messageId) delete state.deltas[sid]
      }
    }
  },
  onTerm(termId, data) {
    for (const fn of termListeners.get(termId) ?? []) fn(data)
  },
  onBrowser(msg) {
    const key = msg.t === 'browser-state' ? msg.state.key : msg.key
    for (const fn of browserListeners.get(key) ?? []) fn(msg)
  },
  onTermExit(termId) {
    for (const fn of termExitListeners.get(termId) ?? []) fn()
  },
  onRuntimeLog(workspaceId, procId, _label, chunk) {
    for (const fn of procListeners.get(procId) ?? []) fn(chunk)
    if (!workspaceId) return
    const cur = state.procOutput[procId]
    const next = (cur?.text ?? '') + chunk
    // A dev server left running all day would grow this without bound, and
    // nobody scrolls back through a megabyte of HMR notices.
    const text = next.length > LOG_MAX ? next.slice(-LOG_MAX) : next
    if (cur) cur.text = text
    else {
      state.procOutput[procId] = { workspaceId, label: _label, text, at: Date.now() }
      // Only the workspace in view is ever read back and dropped, so a
      // machine running servers in six branches all day needs its own floor.
      const ids = Object.keys(state.procOutput)
      if (ids.length > PROC_MAX) {
        ids.sort((x, y) => state.procOutput[x]!.at - state.procOutput[y]!.at)
        for (const id of ids.slice(0, ids.length - PROC_MAX)) delete state.procOutput[id]
      }
    }
    for (const fn of logListeners.get(workspaceId) ?? []) fn(chunk)
  },
}, () => host?.coreToken?.() ?? null)

/**
 * A pushed list, keeping every item that did not change as the very object the
 * window already holds. The core pushes whole lists, so each push used to hand
 * every row, tab and watcher a new object for each workspace or conversation,
 * and everything keyed on one (a commit preview on `workspace.git`, a thread on
 * its history) ran again for a change somewhere else entirely. `null` when
 * nothing changed at all, and nothing need be assigned.
 *
 * Compared with what the held object says now, not with what was pushed: a
 * rename sets its title in place, and the list must not keep that over a
 * push that says otherwise.
 */
/**
 * §3.7 — a repository mid-operation, drawn as what it is: one thing to finish.
 *
 * While a merge or a rebase is stopped, status reads true and misleading
 * numbers. Every file that merged cleanly is staged for the commit Continue
 * makes, so the row said "40 uncommitted" about work nobody did and that
 * vanished into a commit on its own; ahead and behind are measured from a
 * HEAD that is halfway somewhere. None of them is a thing to act on until the
 * operation ends, and every verb that would act on them is refused by git.
 *
 * So the window stops counting for that time. The core's probe is untouched,
 * and so is every check it makes before a plan (§3.4): this only changes what
 * the rows, the strip, the rail and the bar draw. What the counts meant is
 * kept on the operation itself — `merged`, `held` — for the one place that
 * should say it.
 */
function calm(list: Workspace[]): Workspace[] {
  return list.map((w) => {
    // Git switched off for it (features.ts): drawn as a folder with no git,
    // which every control already knows how to be. The core still has it, and
    // still checks it before anything that could lose work.
    if (w.git && w.off?.includes('git')) return { ...w, git: null }
    const g = w.git
    if (!g?.operation) return w
    return {
      ...w,
      git: {
        ...g,
        ahead: 0,
        behind: 0,
        incoming: 0,
        aheadOfBase: 0,
        behindBase: 0,
        staged: 0,
        unstaged: 0,
        untracked: 0,
      },
    }
  })
}

/**
 * §4 — what a push sends that is yours.
 *
 * After a Catch up the branch was replayed onto the base, and `ahead` against
 * its own remote counts every base commit it picked up along with yours:
 * three commits of work read as "Push 33". The push does send all of those
 * refs, but the 30 are already on origin under the base's name; the number a
 * person reads off the button is the work, and the work is `aheadOfBase`.
 */
export function pushCount(g: GitState | null | undefined): number {
  if (!g) return 0
  const own = !!g.branch && g.upstream === 'origin/' + g.branch
  const rewritten = own && g.behind > 0 && g.incoming === 0
  return rewritten && g.aheadOfBase != null && g.aheadOfBase > 0 ? Math.min(g.ahead, g.aheadOfBase) : g.ahead
}

function sameWhereSame<T extends { id: string }>(current: T[], incoming: T[]): T[] | null {
  const raw = toRaw(current)
  const before = new Map(raw.map((x) => [x.id, toRaw(x)]))
  let changed = incoming.length !== raw.length
  const out = incoming.map((x, i) => {
    const had = before.get(x.id)
    if (had && JSON.stringify(had) === JSON.stringify(x)) {
      if (toRaw(raw[i]) !== had) changed = true
      return had
    }
    changed = true
    return x
  })
  return changed ? out : null
}

/** Roughly a screenful of scrollback per process, which is what it is for. */
const LOG_MAX = 120_000
const PROC_MAX = 48
const logListeners = new Map<string, ((d: string) => void)[]>()

/** Lets a log view follow one workspace's output without re-rendering on each chunk. */
export function onRuntimeLogData(workspaceId: string, fn: (d: string) => void): () => void {
  const arr = logListeners.get(workspaceId) ?? []
  arr.push(fn)
  logListeners.set(workspaceId, arr)
  return () => {
    const cur = logListeners.get(workspaceId) ?? []
    logListeners.set(workspaceId, cur.filter((f) => f !== fn))
  }
}

/**
 * §8 — one process's output, for the toast that is reporting on it.
 *
 * Beside `onRuntimeLogData` rather than filtered out of it: a workspace with
 * three servers up writes continuously, and a toast about `build` must show
 * what `build` wrote, not what the dev server happened to say meanwhile.
 */
const procListeners = new Map<string, ((d: string) => void)[]>()

export function onProcOutput(procId: string, fn: (d: string) => void): () => void {
  const arr = procListeners.get(procId) ?? []
  arr.push(fn)
  procListeners.set(procId, arr)
  return () => {
    const cur = procListeners.get(procId) ?? []
    const left = cur.filter((f) => f !== fn)
    if (left.length) procListeners.set(procId, left)
    else procListeners.delete(procId)
  }
}

/* ── the agent's browser ─────────────────────────────────────────────────── */

export type BrowserPush = Extract<ServerPush, { t: 'browser-state' | 'browser-frame' | 'browser-devtools' }>
const browserListeners = new Map<string, Set<(m: BrowserPush) => void>>()

/** Frames and state for one browser tab, while this window watches it. */
export function onBrowserPush(key: string, fn: (m: BrowserPush) => void): () => void {
  const set = browserListeners.get(key) ?? new Set()
  set.add(fn)
  browserListeners.set(key, set)
  return () => {
    set.delete(fn)
    if (!set.size) browserListeners.delete(key)
  }
}

/**
 * Which browser tab the Browser tool shows: the open conversation's, which is
 * the one its agent drives, or with none open the person's own for the place.
 */
/**
 * Something from the Browser tool (a picked element, a console line, a
 * request), into the reply box as a chip at its caret. The box belongs to the
 * conversation's column, so the tool only hands it over; the column is
 * brought back on screen if the review had taken the whole window.
 */
type Referral = { text: string; from: QuoteSource; extra: ReferExtra }
const referralListeners = new Set<(r: Referral) => void>()
export function onReferral(fn: (r: Referral) => void): () => void {
  referralListeners.add(fn)
  return () => referralListeners.delete(fn)
}
export function referToAgent(text: string, from: QuoteSource, extra: ReferExtra = {}): void {
  if (state.view === 'review') setView('split')
  void nextTick(() => {
    if (!referralListeners.size) {
      toast('warn', 'Nowhere to add it', { lines: ['Open a conversation, then add it again.'] })
      return
    }
    for (const fn of referralListeners) fn({ text, from, extra })
  })
}

export const browserKey = computed<string | null>(() => {
  const c = openThreadFor(activeAgentScope.value)
  if (c) return c.id
  return activeWorkspace.value ? 'place:' + activeWorkspace.value.id : null
})


/**
 * A dev server's page, in the Browser tool: it runs where the servers run
 * (core `browser.ts`), so `localhost` is theirs even on a server-hosted core,
 * and it is the page the conversation's agent drives. The system browser is
 * `openLink`, on the button beside it (ServerLinks).
 */
export async function previewUrl(url: string): Promise<void> {
  goTo('browser')
  await nextTick()
  const key = browserKey.value
  if (!key) return openLink(url)
  await client.call('browser.navigate', { key, url }).catch((e: unknown) => {
    toast('error', 'Could not open the preview', { lines: [url, e instanceof Error ? e.message : String(e)] })
  })
}

export function onTermData(termId: string, fn: (d: string) => void): () => void {
  const arr = termListeners.get(termId) ?? []
  arr.push(fn)
  termListeners.set(termId, arr)
  return () => {
    const cur = termListeners.get(termId) ?? []
    termListeners.set(
      termId,
      cur.filter((f) => f !== fn),
    )
  }
}

/** The shell behind a terminal ended — `exit`, a crash, or the core letting it go. */
export function onTermExit(termId: string, fn: () => void): () => void {
  const arr = termExitListeners.get(termId) ?? []
  arr.push(fn)
  termExitListeners.set(termId, arr)
  return () => {
    const left = (termExitListeners.get(termId) ?? []).filter((f) => f !== fn)
    if (left.length) termExitListeners.set(termId, left)
    else termExitListeners.delete(termId)
  }
}

async function bootstrap(): Promise<void> {
  try {
    await load()
  } finally {
    state.booted = true
  }
}

async function load(): Promise<void> {
  const [projects, workspaces, topics, agents, events, status, config] = await Promise.all([
    client.call('project.list', undefined),
    client.call('workspace.list', {}),
    client.call('topic.list', { includeArchived: true }),
    client.call('agent.list', undefined),
    client.call('journal.tail', { limit: 300 }),
    client.call('core.status', undefined),
    // Tolerated on its own: a core older than this window answers
    // `unknown_method`, and losing the whole bootstrap over the Dev folder
    // would take the projects down with it.
    client.call('config.get', undefined).catch(() => null),
  ])
  state.projects = projects
  state.workspaces = calm(workspaces)
  state.topics = topics
  state.agents = agents
  state.events = events
  state.status = status
  noticeDeploy(status)
  if (config) {
    state.settings = config.settings
    state.suggestedDevRoot = config.suggestedDevRoot
  }
  ensureSelection()
  // Not awaited: the engines are asked who is signed in, which takes a moment
  // the window should not wait for. Each plan's limits likewise (the rail's gauge).
  void loadAccounts()
  void loadLimits()
}

function ensureSelection(): void {
  if (!state.projects.length) return
  if (!state.activeProjectId || !state.projects.some((p) => p.id === state.activeProjectId)) {
    state.activeProjectId = state.projects[0]!.id
  }
  const inProject = state.workspaces.filter((w) => w.projectId === state.activeProjectId)
  if (!state.activeWorkspaceId || !inProject.some((w) => w.id === state.activeWorkspaceId)) {
    // Where you last stood there, as the rail would take you — not its first
    // row, which on a fresh window would also be recorded as the place.
    if (inProject.length) selectProject(state.activeProjectId)
    else state.activeWorkspaceId = null
  }
}

export const activeProject = computed(() => state.projects.find((p) => p.id === state.activeProjectId) ?? null)

export const activeWorkspace = computed(
  () => state.workspaces.find((w) => w.id === state.activeWorkspaceId) ?? null,
)

export const projectWorkspaces = computed(() =>
  state.workspaces.filter((w) => w.projectId === state.activeProjectId),
)

/**
 * The review tools this workspace has, in order — §3.9 drops the Diff on a
 * folder with no repository, and the strip must not draw a tool that would
 * open on nothing.
 */
/** §5 — the ticket the topic a checkout belongs to was made from, if it was. */
export function ticketOf(w: Workspace | null): { topicId: string; ticket: TicketRef } | null {
  if (!w?.topicId) return null
  const t = state.topics.find((x) => x.id === w.topicId)
  return t?.ticket && isTracker(t.ticket.provider) ? { topicId: t.id, ticket: t.ticket } : null
}

export function reviewToolsFor(w: Workspace | null, wholeProject = false): ReviewTool[] {
  if (!w) return []
  // §7 — standing on the project there is no one checkout to read. The Diff
  // and the Code are each about a single repository, so here they name which
  // one they are on and let it be changed (`spanRepo`) — never the anchor,
  // the first one, which nobody chose. The rest widen instead: the Output is
  // every repository's, and the Terminal opens at
  // the project's root folder.
  if (wholeProject) {
    const ids: ReviewTool[] = []
    if (projectScopeWorkspaces.value.some((x) => x.git)) ids.push('diff')
    if (projectScopeWorkspaces.value.length) ids.push('code')
    ids.push('output', 'terminal', 'browser', 'memory')
    if (state.docsInfo[w.projectId]) ids.push('docs')
    return ids
  }
  const ids: ReviewTool[] = []
  if (w.git) ids.push('diff')
  ids.push('code')
  // Always, even with nothing declared: it is also where the rest of the
  // project's running servers are listed, and where the first one is set up.
  // A tool that comes and goes with the declarations is a tool nobody finds
  // on the one repository that needs it.
  ids.push('output')
  ids.push('terminal')
  // The page the agent checks its work in, live: the dev servers' tool.
  ids.push('browser')
  // §6 — the memory, last.
  //
  // It was an overlay *over* the conversation, on the rule that the chat gets
  // the width; it is a document you read while writing a prompt, and an
  // overlay is the one shape that cannot be. Here it is beside the thread
  // rather than on top of it — and it is the same kind of thing as the four
  // above it: something written down that you go and read.
  //
  // Appended rather than led with so that ⌘2 is still the Diff. Its place in
  // the strip is one line, here, if that turns out to be wrong.
  ids.push('memory')
  // §9 — only once docs are linked: absent is invisible (§5).
  if (state.docsInfo[w.projectId]) ids.push('docs')
  return ids
}

export const reviewTools = computed(() => reviewToolsFor(activeWorkspace.value, onProject.value))

/**
 * The tool on screen. `state.reviewTool` is what was last asked for, and the
 * place you are standing on may not have it — the Diff, on a project or on a
 * folder with no repository — so the strip and the body read this instead and
 * fall to the first tool there is. The request itself is left alone: back on a
 * checkout, it is the Diff again.
 */
export const shownReviewTool = computed<ReviewTool | null>(() =>
  reviewTools.value.includes(state.reviewTool) ? state.reviewTool : (reviewTools.value[0] ?? null),
)

/**
 * What ⌘1..⌘n land on, and the only list they read — so a number can never
 * point at a tool this workspace does not have. ⌘1 is the Agent because the
 * Agent is what the window is for; the review tools follow it.
 */
export const keyTargets = computed<TabId[]>(() =>
  activeWorkspace.value ? ['agent', ...reviewTools.value] : [],
)

/**
 * The one way to say "show me X", from the palette, a keystroke or a badge.
 * Every layout's rule lives here rather than in three components: `agent` is
 * the ground state and gives the window back to the conversation, and
 * everything else is a review tool, opened beside it.
 */
export function goTo(id: TabId): void {
  if (id === 'agent') {
    state.view = 'agent'
    return
  }
  if (id === 'ticket') return
  state.reviewTool = id
  // ⌘2 is the Diff, and the Diff is the changes: the graph behind it is
  // reached on purpose, from its last commit, and left by asking again.
  if (id === 'diff') state.diffMode = 'changes'
  // Beside the conversation, never instead of it: asking for the Diff is
  // asking to *see* the diff, and if it is already filling the window that is
  // the view you meant to stay in. Only the control and the two keystrokes
  // take the conversation off the screen, because only they are about the
  // window rather than about a tool.
  if (state.view === 'agent') state.view = 'split'
}

export interface TerminalSend {
  command: string
  /** The draft of the conversation it came from: where what it prints goes back to. */
  replyTo: string
}

/**
 * A command from the conversation, run in this checkout's Terminal — in the
 * shell you would have typed it into, so its output, its history and whatever
 * it leaves running are where every other command's are. The Terminal takes
 * it off `terminalSend` once its shell is listening, and hands what it printed
 * back to `terminalRan`.
 */
export function runInTerminal(command: string): void {
  if (!activeWorkspace.value) return
  state.terminalSend = { command, replyTo: activeDraftKey.value }
  goTo('terminal')
}

/**
 * The terminals open in one place — a checkout, or a span's folder — as tabs.
 * Each names the shell it drew last (`termId`): the shell lives in the core
 * and outlives the panel, the window and the app, so the Terminal closing is
 * the window looking away, and coming back to it attaches again. Only closing
 * the tab, or Restart, ends a shell.
 *
 * `n` is the number in its name, kept for as long as the tab is open: the
 * lowest one free when it was made, so closing Terminal 2 of three does not
 * rename the third.
 */
export interface TermTab {
  id: string
  n: number
  termId: string | null
}
export interface TermPlace {
  tabs: TermTab[]
  active: string
}

// A literal, not a const: `state` reads this before the module gets this far.
function terminalsKey(): string {
  return 'cockpit.terminals'
}

function loadTerminals(): Record<string, TermPlace> {
  try {
    const raw = JSON.parse(localStorage.getItem(terminalsKey()) ?? '{}') as Record<string, TermPlace>
    const out: Record<string, TermPlace> = {}
    for (const [k, v] of Object.entries(raw)) {
      const tabs = (v?.tabs ?? []).filter((t) => t && typeof t.id === 'string' && typeof t.n === 'number')
      if (!tabs.length) continue
      out[k] = { tabs, active: tabs.some((t) => t.id === v.active) ? v.active : tabs[0]!.id }
    }
    return out
  } catch {
    return {}
  }
}

/** Where a Terminal's shells are kept: its checkout, or the project's root. */
export function termPlaceKey(w: Workspace, wholeProject = false): string {
  return wholeProject ? 'project:' + w.projectId : w.id
}

/** A place's terminals, with one made the first time it is asked for. */
export function terminalsAt(key: string): TermPlace {
  let p = state.terminals[key]
  if (!p) {
    p = { tabs: [{ id: 't1', n: 1, termId: null }], active: 't1' }
    state.terminals[key] = p
    p = state.terminals[key]!
  }
  return p
}

/** Another shell in this place, in front. */
export function newTerminal(key: string): void {
  const p = terminalsAt(key)
  const used = new Set(p.tabs.map((t) => t.n))
  let n = 1
  while (used.has(n)) n++
  let i = n
  while (p.tabs.some((t) => t.id === 't' + i)) i++
  const tab: TermTab = { id: 't' + i, n, termId: null }
  const at = p.tabs.findIndex((t) => t.id === p.active)
  p.tabs.splice(at < 0 ? p.tabs.length : at + 1, 0, tab)
  p.active = tab.id
}

export function showTerminal(key: string, id: string): void {
  const p = terminalsAt(key)
  if (p.tabs.some((t) => t.id === id)) p.active = id
}

/** The tab and its shell. The last one is never closed: Restart is how that one starts over. */
export function closeTerminal(key: string, id: string): void {
  const p = terminalsAt(key)
  const at = p.tabs.findIndex((t) => t.id === id)
  if (at < 0 || p.tabs.length < 2) return
  const [gone] = p.tabs.splice(at, 1)
  if (gone?.termId) void client.call('terminal.close', { termId: gone.termId }).catch(() => undefined)
  if (p.active === id) p.active = (p.tabs[at] ?? p.tabs[at - 1])!.id
}

export function moveTerminal(key: string, id: string, to: number): void {
  const p = terminalsAt(key)
  const at = p.tabs.findIndex((t) => t.id === id)
  if (at < 0) return
  const [tab] = p.tabs.splice(at, 1)
  p.tabs.splice(Math.max(0, Math.min(to, p.tabs.length)), 0, tab!)
}

/** The shell a tab draws, as it opens one or loses it. */
export function setTerminalShell(key: string, id: string, termId: string | null): void {
  const tab = state.terminals[key]?.tabs.find((t) => t.id === id)
  if (tab) tab.termId = termId
}

watch(
  () => state.terminals,
  (v) => localStorage.setItem(terminalsKey(), JSON.stringify(v)),
  { deep: true },
)

/** Kept from the end of a long output: the end is where a command says how it went. */
const OUTPUT_MAX_LINES = 400
const OUTPUT_MAX_CHARS = 40_000

/**
 * What a command sent from the conversation printed, back on that
 * conversation's box: a tile over it, about the whole message, so the next
 * thing said is said with the result in hand — and it can be removed first.
 * By draft key rather than through `agentFiles`: the window may be on another
 * conversation by the time a long command ends.
 */
export function terminalRan(r: { command: string; output: string; code: number; replyTo: string }): void {
  const files = state.attachments[r.replyTo] ?? []
  if (files.length >= MAX_FILES) {
    toast('error', MAX_FILES + ' files is the limit for one turn — the output was not attached')
    return
  }
  let lines = r.output.split('\n')
  let cut = 0
  if (lines.length > OUTPUT_MAX_LINES) {
    cut = lines.length - OUTPUT_MAX_LINES
    lines = lines.slice(cut)
  }
  let output = lines.join('\n')
  if (output.length > OUTPUT_MAX_CHARS) output = output.slice(-OUTPUT_MAX_CHARS)
  const text =
    '$ ' + r.command + '\n' +
    (cut ? '[the first ' + cut + ' lines are left out]\n' : '') +
    (output ? output + '\n' : '') +
    '[exit ' + r.code + ']'
  const handle = handleFor('output', files.map((f) => f.handle))
  const bytes = new TextEncoder().encode(text)
  state.attachments[r.replyTo] = [
    ...files,
    {
      id: 'df_' + Math.random().toString(36).slice(2, 10),
      name: r.command.replace(/\s*\n\s*/g, ' ⏎ ').slice(0, 120),
      handle,
      mediaType: 'text/plain',
      bytes: bytes.length,
      data: base64(bytes.buffer),
      pasted: true,
      text,
      quoted: 'terminal',
      exit: r.code,
    },
  ]
}

/** The changes, with the caret in the commit message — the review and the commit are one place (§16). */
export function openCommit(): void {
  goTo('diff')
  state.commitAsked = true
}

/** The commit graph, in the Diff's place — open on `focus` when given, narrowed to `file` when given. */
export function openCommits(focus: string | null = null, file: string | null = null): void {
  goTo('diff')
  state.diffMode = 'commits'
  state.commitsFocus = focus
  state.commitsFile = file
}

/** Which of the two right-hand columns is on screen, for the shell to draw. */
export const showsAgent = computed(() => state.view !== 'review')
export const showsReview = computed(() => state.view !== 'agent' && !!activeWorkspace.value)

/**
 * One step along the ladder — `+1` hands width to the review, `-1` to the
 * Agent. It wraps: past the last rung is the first, so either arrow reaches
 * any view and three views are never more than one press from each other in
 * the direction you happen to be leaning. Key repeat is the price — holding
 * the key cycles — and a held key is not how anyone picks a layout.
 */
export function stepView(by: 1 | -1): void {
  const n = SHELL_VIEWS.length
  const at = SHELL_VIEWS.indexOf(state.view)
  setView(SHELL_VIEWS[(at + by + n) % n]!)
}

/**
 * The keystroke that reaches `to` from the view you are in: Escape for the
 * Agent, which is home from anywhere, and otherwise the arrow that gets there
 * in one step. The ladder wraps, so with three views there always is one.
 */
export function viewKey(to: ShellView): string | undefined {
  if (to === 'agent') return 'Esc'
  const n = SHELL_VIEWS.length
  const by = (SHELL_VIEWS.indexOf(to) - SHELL_VIEWS.indexOf(state.view) + n) % n
  return by === 1 ? '⌘⌥→' : by === n - 1 ? '⌘⌥←' : undefined
}

export function setView(view: ShellView): void {
  // §3.9 — there is no review of nothing. With no checkout selected the
  // review column has nothing to mount, so the ladder is one rung long.
  if (view !== 'agent' && !activeWorkspace.value) return
  state.view = view
  // The drawer hangs off the conversation's own bar; taking the conversation
  // off the screen has to take it with it, or it comes back later attached to
  // a bar that is no longer there.
  if (view === 'review') state.historyOpen = false
}



/** §12's "where am I" for the Agent: the sessions still running. */
export const liveSessions = computed(() =>
  state.agents.filter((s) => s.status !== 'ended' && s.status !== 'failed'),
)

/* ── agents (§7) ────────────────────────────────────────────────────────
 * The scope is the whole idea: a session says what it is *for* — a topic,
 * a project, one checkout, one folder — and the core turns that into the paths
 * the lease is taken on. What the window has to do is offer those four and
 * never the checkbox soup that came before, where "an agent on this topic"
 * and "an agent on this repo" were the same control with different boxes
 * ticked, and nothing afterwards could tell you which you had run.
 */

export function scopeKey(scope: AgentScope): string {
  switch (scope.kind) {
    case 'topic':
      return 'topic:' + scope.topicId
    case 'project':
      return 'project:' + scope.projectId
    case 'folder':
      return 'folder:' + scope.workspaceId + ':' + scope.subpath
    default:
      return 'workspace:' + scope.workspaceId
  }
}

export function sameScope(a: AgentScope | null, b: AgentScope | null): boolean {
  return !!a && !!b && scopeKey(a) === scopeKey(b)
}

/**
 * §7 — a chat is opened *on* something: a topic row, a workspace row, the
 * project. The scope is where you clicked, never a menu inside the agent —
 * picking it there meant navigating twice, once to the workspace and once
 * again to say which workspace you meant.
 */
export function openAgentOn(scope: AgentScope, opts: { reveal?: boolean } = {}): void {
  // The panel still renders against a workspace, so the scope has to bring one
  // with it: the first it resolves to is the one you were pointing at.
  const w = anchorFor(scope)
  if (w) {
    state.activeWorkspaceId = w.id
    state.activeProjectId = w.projectId
  }
  // Which of its repositories is not part of where you are standing: it is
  // read off the open conversation, or off `projectOnly` (activeAgentScope).
  state.agentScope = scope.kind === 'project' ? { kind: 'project', projectId: scope.projectId } : scope
  // And put the thread where it can be seen. Asking the agent something from
  // a row while the review had the whole window used to change the scope of a
  // conversation that was not on screen — the click did exactly what it said
  // and nothing visible happened.
  //
  // Only for an ask, though. Selecting a topic header is navigation, the same
  // as selecting a row, and a row leaves the view alone: reading diffs across
  // the window while walking the list must not bring the conversation back
  // the moment the walk reaches a topic.
  if (opts.reveal !== false && state.view === 'review') state.view = 'split'
  state.historyOpen = false
  state.paletteOpen = false
}

/**
 * The palette, opened on what is typed into it — re-opened rather than
 * toggled, so a seed sent while it is already up replaces what was there.
 */
export function openPalette(seed = ''): void {
  state.paletteSeed = seed
  state.paletteOpen = false
  void nextTick(() => {
    state.paletteOpen = true
  })
}

/**
 * Selected words looked for in the code: the palette on its text mode, scoped
 * like ⇧⇧ to where you are standing. The input is one line, so a passage over
 * several gives its first — a search for a whole paragraph finds nothing.
 */
export function searchFor(text: string): void {
  const line = text.split('\n').map((l) => l.trim()).find(Boolean) ?? ''
  openPalette('#' + line.replace(/\s+/g, ' ').slice(0, 200))
}

function anchorFor(scope: AgentScope): Workspace | null {
  const real = (w: Workspace) => w.kind !== 'group'
  switch (scope.kind) {
    case 'topic':
      return state.workspaces.find((w) => w.topicId === scope.topicId && real(w)) ?? null
    case 'project':
      return (
        state.workspaces.find((w) => w.projectId === scope.projectId && w.kind === 'main') ??
        state.workspaces.find((w) => w.projectId === scope.projectId && real(w)) ??
        null
      )
    default: {
      // §4 — a group anchors the panel on its first repository, as a topic
      // does on its first branch: the folder around them has nothing to diff.
      const members = groupMembers(scope.workspaceId)
      if (members.length) return members[0]!
      return state.workspaces.find((w) => w.id === scope.workspaceId) ?? null
    }
  }
}

/**
 * §4 — a group's repositories, at their main checkouts, by name; empty when
 * `id` is not a group. The core's `groupMembers`, mirrored.
 */
export function groupMembers(id: string): Workspace[] {
  const g = state.workspaces.find((w) => w.id === id)
  if (!g || !isRepoGroup(g)) return []
  return state.workspaces
    .filter((w) => w.kind === 'main' && w.groupId === id)
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** A group of repositories (§4) — not the project's own folder, not a topic's. */
export function isRepoGroup(w: Workspace): boolean {
  if (w.kind !== 'group' || w.topicId) return false
  return state.projects.find((p) => p.id === w.projectId)?.root !== w.path
}

/** What to call the current scope in the agent's one line of chrome. */
export function scopeLabel(scope: AgentScope | null): { kind: string; name: string } {
  if (!scope) return { kind: '', name: '' }
  switch (scope.kind) {
    case 'topic':
      return {
        kind: 'Topic',
        name: state.topics.find((f) => f.id === scope.topicId)?.name ?? 'topic',
      }
    case 'project':
      return {
        kind: 'Project',
        name: state.projects.find((p) => p.id === scope.projectId)?.name ?? 'project',
      }
    case 'folder': {
      const w = state.workspaces.find((x) => x.id === scope.workspaceId)
      return { kind: 'Subfolder', name: (w?.name ?? '') + '/' + scope.subpath }
    }
    default: {
      const w = state.workspaces.find((x) => x.id === scope.workspaceId)
      if (w && isRepoGroup(w)) return { kind: 'Group', name: w.name }
      // A repository is a repository wherever it is checked out. The kicker
      // labels the *name* beside it, and that name is the repository's in both
      // cases — so "BRANCH Init" put a category on a word that was never in it,
      // while the branch it meant was the chip to its right saying something
      // else entirely. Anything with no git in it is just a folder. "Repo"
      // rather than the full word: the kicker is small caps ahead of the name,
      // and at that size the long word took the room the name needed.
      return { kind: w?.repo ? 'Repo' : 'Folder', name: w?.name ?? '' }
    }
  }
}

/**
 * What the chat is aimed at: whatever was last opened on, and otherwise the
 * workspace that is selected — clicking a row in the list is itself a way of
 * saying "here", so the chat follows the selection when nothing narrower has
 * been asked for.
 */
export const activeAgentScope = computed<AgentScope | null>(() => {
  const chosen = state.agentScope
  const w = activeWorkspace.value
  if (chosen) {
    // A scope whose anchor is gone (topic closed, repo forgotten) would leave
    // the chat pointing at nothing; fall back to where we are standing.
    const stillThere =
      chosen.kind === 'topic'
        ? state.topics.some((f) => f.id === chosen.topicId)
        : chosen.kind === 'project'
          ? state.projects.some((p) => p.id === chosen.projectId)
          : state.workspaces.some((x) => x.id === chosen.workspaceId)
    if (stillThere) return chosen.kind === 'project' ? projectScopeOf(chosen.projectId) : chosen
  }
  return w ? { kind: 'workspace', workspaceId: w.id } : null
})

/**
 * §12 — the view belongs to the place, not to the window. Put a repository in
 * Review, go and talk to the agent about another topic, come back, and the
 * repository is in Review again: the width you gave something is part of how
 * you were working on it, and a switch elsewhere is not a decision about it.
 *
 * A place is the scope you are standing on — a project, a topic, a repository.
 * One you have not been to yet keeps whatever the window already shows, so
 * nothing changes until you have made a choice there.
 *
 * Restoring is `sync`, and that is the point of it. Every way of moving — a
 * row, a topic header, `openFileAt`, an ask from the list — assigns the
 * selection first and then says what it wants shown (`goTo('code')`, the
 * reveal in `openAgentOn`). Restoring on the next tick would undo that second
 * half; restoring as the selection lands puts it underneath instead.
 *
 * Recording is the opposite, on the tick, so it only ever sees where you came
 * to rest. A move lands in two assignments — the workspace, then the scope —
 * and the place passed through between them is not somewhere you stood; it
 * must not come away with a memory. Held for the session only: a remembered
 * Review is a surprise to open the app on.
 */
const viewByPlace = new Map<string, { view: ShellView; tool: ReviewTool }>()
const placeKey = computed(() => (activeAgentScope.value ? scopeKey(activeAgentScope.value) : null))
let settledPlace: string | null = null

watch(
  placeKey,
  (key) => {
    // Somewhere new, or passed through, gets the view of the place you left —
    // which is what the window was showing before this move began.
    const kept = (key && viewByPlace.get(key)) || (settledPlace && viewByPlace.get(settledPlace))
    if (!kept) return
    if (reviewTools.value.includes(kept.tool)) state.reviewTool = kept.tool
    setView(kept.view)
  },
  { flush: 'sync' },
)

watch(
  () => [placeKey.value, state.view, state.reviewTool] as const,
  ([key, view, tool]) => {
    settledPlace = key
    if (key) viewByPlace.set(key, { view, tool })
  },
  { immediate: true },
)

/**
 * §4 — the topic is a thing you can stand on, not only a header above its
 * rows. Selecting it *is* selecting its scope: the chat aims at the whole
 * topic, and the verbs that act on every worktree it spans move up into the
 * title band, where the workspace verbs already live.
 *
 * Read from `state.agentScope` rather than `activeAgentScope`: the fallback
 * there resolves to a workspace, and the list has to know that nothing narrower
 * than the topic is selected.
 */
export const selectedTopicId = computed(() =>
  state.agentScope?.kind === 'topic' ? state.agentScope.topicId : null,
)

/** §4 — the group standing selected, the way a topic does: its header lit, no row. */
export const selectedGroupId = computed(() => {
  const sc = state.agentScope
  if (sc?.kind !== 'workspace') return null
  const w = state.workspaces.find((x) => x.id === sc.workspaceId)
  return w && isRepoGroup(w) ? w.id : null
})

/**
 * §7 — the project itself is what is selected: the widest scope, opened from
 * the list's foot. Like a topic, it anchors the panel on one of its rows
 * without that row being what you are on — so no row is lit, and nothing that
 * speaks for a single checkout (its branch, its verbs, its diff) is drawn.
 */
export const onProject = computed(
  () => state.agentScope?.kind === 'project' && state.agentScope.projectId === state.activeProjectId,
)

/** The checkouts a project-wide agent can run in — `resolveScope` in the core, mirrored. */
function projectCheckouts(projectId: string): Workspace[] {
  const all = state.workspaces.filter((w) => w.projectId === projectId && w.kind !== 'group')
  const mains = all.filter((w) => w.kind === 'main')
  return mains.length ? mains : all
}

/**
 * §7 — which of a project's repositories a conversation on it is on.
 *
 * Two answers, and which one applies is not a choice. With a conversation on
 * screen it is that conversation's own set: what the engine was handed at
 * launch, and what it will be handed again on every resume, so it is a fact
 * and is drawn as one (`frozen`). On an empty composer it is whatever has been
 * picked for the next one.
 *
 * `only` is absent when that comes to every repository there is — the whole
 * project is the project, not a narrowing that happens to list all of it.
 */
function projectOnlyFor(projectId: string): { only: string[] | undefined; frozen: boolean } {
  const every = projectCheckouts(projectId).map((w) => w.id)
  const thread = openThreadFor({ kind: 'project', projectId })
  const raw = thread ? thread.workspaceIds : state.projectOnly[projectId]
  const kept = raw ? every.filter((id) => raw.includes(id)) : every
  return { only: kept.length && kept.length < every.length ? kept : undefined, frozen: !!thread }
}

/**
 * The project's scope as it stands, narrowing included. The same object for as
 * long as it says the same thing: it is watched (the preview is re-read when
 * it changes), and one rebuilt on every keystroke of a streaming answer would
 * be a round trip to the core per token.
 */
let heldProjectScope: Extract<AgentScope, { kind: 'project' }> | null = null
function projectScopeOf(projectId: string): AgentScope {
  const { only } = projectOnlyFor(projectId)
  const held = heldProjectScope
  if (held && held.projectId === projectId && (held.only ?? []).join() === (only ?? []).join()) return held
  return (heldProjectScope = only ? { kind: 'project', projectId, only } : { kind: 'project', projectId })
}

/**
 * What the list and the composer draw: every repository of the project you are standing on,
 * which of them are in, and whether that can still be changed.
 */
export const projectNarrowing = computed(() => {
  if (!onProject.value || !state.activeProjectId) return null
  const every = projectCheckouts(state.activeProjectId)
  const { only, frozen } = projectOnlyFor(state.activeProjectId)
  return { projectId: state.activeProjectId, every, picked: only ?? every.map((w) => w.id), narrowed: !!only, frozen }
})

/** The checkouts a conversation on the project runs in, here and now. */
export const projectScopeWorkspaces = computed<Workspace[]>(() => {
  const n = projectNarrowing.value
  if (n) return n.every.filter((w) => n.picked.includes(w.id))
  return state.activeProjectId ? projectCheckouts(state.activeProjectId) : []
})

/** Uncommitted changes in a checkout: what the Diff's badge counts. */
export function changeCount(w: Workspace): number {
  const g = w.git
  return g ? g.staged + g.unstaged + g.untracked : 0
}

/**
 * §7 — standing on more than one repository at once: the project, or a topic
 * that spans several. The Diff, the Code and the Terminal are each about one
 * repository, so there they name which and let it be changed in place — going
 * to that repository's row to commit it or run something in it would step off
 * the scope you were standing on, and the conversation with it.
 *
 * `key` is what the pick is remembered by; a topic with a single repository is
 * just that repository, and spans nothing.
 */
export const reviewSpan = computed<
  { key: string; repos: Workspace[]; topicId: string | null; groupId?: string | null } | null
>(() => {
  if (onProject.value && state.activeProjectId) {
    return { key: state.activeProjectId, repos: projectScopeWorkspaces.value, topicId: null }
  }
  const g = selectedGroupId.value
  if (g) {
    const repos = groupMembers(g)
    return repos.length > 1 ? { key: 'group:' + g, repos, topicId: null, groupId: g } : null
  }
  const t = selectedTopicId.value
  if (!t) return null
  const repos = state.workspaces.filter((w) => w.topicId === t && w.kind !== 'group')
  return repos.length > 1 ? { key: 'topic:' + t, repos, topicId: t } : null
})

/**
 * The folder the span's repositories sit in, side by side: the topic's
 * (`worktrees/<slug>/`, registered as its group workspace) or the project's
 * root. A shell there is in all of them. Null for a topic only inferred from
 * branch names, which has no folder of its own.
 */
export const spanFolder = computed<Workspace | null>(() => {
  const span = reviewSpan.value
  if (!span) return null
  if (span.groupId) return state.workspaces.find((w) => w.id === span.groupId) ?? null
  const root = state.projects.find((p) => p.id === state.activeProjectId)?.root
  return (
    state.workspaces.find(
      (w) =>
        w.kind === 'group' &&
        w.projectId === state.activeProjectId &&
        (span.topicId ? w.topicId === span.topicId : !w.topicId && w.path === root),
    ) ?? null
  )
})

/** Where the span's Terminal is: its folder, when that was picked, else the picked repository. */
export const spanTerminal = computed<Workspace | null>(() => {
  const span = reviewSpan.value
  if (span && state.spanAtFolder[span.key] && spanFolder.value) return spanFolder.value
  return spanRepo.value
})

/** Where the span's Code is: its folder, when that was picked, else the picked repository. */
export const spanCode = computed<Workspace | null>(() => {
  const span = reviewSpan.value
  if (span && state.spanCodeAtFolder[span.key] && spanFolder.value) return spanFolder.value
  return spanRepo.value
})

/**
 * The repository a file seen from a folder belongs to, and its path in there:
 * the deepest checkout holding it. From a repository it is that repository.
 * Null for a file in the folder itself, outside every one of them.
 */
export function repoOfFile(w: Workspace, path: string): { ws: Workspace; path: string } | null {
  if (w.repo) return gitOff(w) ? null : { ws: w, path }
  const full = w.path + '/' + path
  let best: Workspace | null = null
  for (const x of state.workspaces) {
    if (!x.repo || x.kind === 'group' || !full.startsWith(x.path + '/')) continue
    if (!best || x.path.length > best.path.length) best = x
  }
  return best && !gitOff(best) ? { ws: best, path: full.slice(best.path.length + 1) } : null
}

/** Of those, the one the Code and the Terminal are on: the one picked, else the first with something to read. */
export const spanRepo = computed<Workspace | null>(() => {
  const span = reviewSpan.value
  if (!span) return null
  const picked = span.repos.find((w) => w.id === state.spanRepo[span.key])
  return picked ?? span.repos.find((w) => changeCount(w) > 0) ?? span.repos[0] ?? null
})

/**
 * Turn the span's Diff, Code and Terminal to one of its repositories — or the
 * Terminal or the Code to its folder. Either standing at the folder stays there
 * until a repository is picked from that tool itself (`from`): picking one for
 * the Diff is not asking the shell to move, nor the tree. The Diff showing
 * every repository is the same: only a pick from the Diff's own menu narrows it.
 */
export function pickSpanRepo(workspaceId: string, from: 'terminal' | 'diff' | 'code' | null = null): void {
  const span = reviewSpan.value
  if (!span) return
  if (workspaceId === spanFolder.value?.id) {
    if (from === 'code') state.spanCodeAtFolder[span.key] = true
    else state.spanAtFolder[span.key] = true
  } else if (span.repos.some((w) => w.id === workspaceId)) {
    state.spanRepo[span.key] = workspaceId
    if (from === 'terminal') delete state.spanAtFolder[span.key]
    if (from === 'diff') delete state.spanDiffAll[span.key]
    if (from === 'code') delete state.spanCodeAtFolder[span.key]
  }
}

/** The span's Diff on every repository at once — see `spanDiffAll`. */
export function pickSpanDiffAll(): void {
  const span = reviewSpan.value
  if (span) state.spanDiffAll[span.key] = true
}

/**
 * The repositories the span's Diff offers: every one, like the Code does. A
 * clean one still has something to show — "Clean", and its history behind the
 * last-commit line — and a menu that changed its rows as work was committed
 * was one you could not find your way around.
 */
export const spanDiffRepos = computed<Workspace[]>(() => (reviewSpan.value?.repos ?? []).filter((w) => w.git))

/**
 * Which of them the Diff is on: the one picked, clean or not — committing it
 * clean does not move you. Nothing picked, the first with changes.
 */
export const spanDiffRepo = computed<Workspace | null>(() => {
  const span = reviewSpan.value
  if (!span) return null
  const ws = spanDiffRepos.value
  return ws.find((w) => w.id === state.spanRepo[span.key]) ?? ws.find((w) => changeCount(w) > 0) ?? ws[0] ?? null
})

/**
 * The Diff listing every repository at once, grouped — when asked for. Clean
 * ones are in it too; the list leaves out a group with nothing in it, and the
 * commit skips a repository with nothing to commit.
 */
export const spanDiffAll = computed<Workspace[] | null>(() => {
  const span = reviewSpan.value
  if (!span || !state.spanDiffAll[span.key]) return null
  const ws = spanDiffRepos.value
  return ws.length > 1 ? ws : null
})

function setProjectOnly(projectId: string, ids: string[]): void {
  const every = projectCheckouts(projectId).map((w) => w.id)
  const next = every.filter((id) => ids.includes(id))
  if (!next.length || next.length === every.length) delete state.projectOnly[projectId]
  else state.projectOnly[projectId] = next
}

/**
 * One repository in or out of the next conversation on its project.
 *
 * Never the last one out: a project conversation on no repository is not a
 * smaller scope, it is no scope. And never under a conversation that exists —
 * its paths were fixed when it launched, so that one is drawn as a fact
 * and this declines it.
 */
export function toggleProjectRepo(workspaceId: string): void {
  const w = state.workspaces.find((x) => x.id === workspaceId)
  if (!w) return
  const every = projectCheckouts(w.projectId).map((x) => x.id)
  if (!every.includes(workspaceId)) return
  const now = projectOnlyFor(w.projectId)
  if (now.frozen) return
  const picked = new Set(now.only ?? every)
  if (!picked.delete(workspaceId)) picked.add(workspaceId)
  if (!picked.size) return
  setProjectOnly(w.projectId, [...picked])
}

/** Back to every repository — the way out of a narrowing. */
export function widenProject(projectId: string): void {
  delete state.projectOnly[projectId]
}

/**
 * ⌘-click on a row: this one too.
 *
 * From a row, it is that row and this one — the two you pointed at, on the
 * project they share. On the project already, it adds or drops the one. And
 * with a conversation on screen it opens an empty composer on this one alone:
 * that conversation's set cannot move, so pointing somewhere else is asking
 * for another conversation, beside it.
 */
export function pickRepo(workspaceId: string): void {
  const w = state.workspaces.find((x) => x.id === workspaceId)
  if (!w) return
  const every = projectCheckouts(w.projectId).map((x) => x.id)
  if (!every.includes(workspaceId)) {
    selectWorkspace(workspaceId)
    return
  }
  const scope: AgentScope = { kind: 'project', projectId: w.projectId }
  if (state.agentScope?.kind === 'project' && state.agentScope.projectId === w.projectId) {
    if (!openThreadFor(scope)) {
      toggleProjectRepo(workspaceId)
      return
    }
    startFresh(scope)
    setProjectOnly(w.projectId, [workspaceId])
    return
  }
  const from = state.agentScope ? null : activeWorkspace.value
  const ids = from && from.id !== workspaceId && every.includes(from.id) ? [from.id, workspaceId] : [workspaceId]
  if (openThreadFor(scope)) startFresh(scope)
  setProjectOnly(w.projectId, ids)
  openAgentOn(scope, { reveal: false })
}

/** §7 — what a scope would do, before it is asked to do it. */
export async function previewScope(scope: AgentScope): Promise<AgentScopePreview | null> {
  try {
    return await client.call('agent.preview', { scope })
  } catch {
    // A core that does not speak this yet is not an error worth a toast: the
    // composer simply shows no preview and the start call still answers.
    return null
  }
}

/** Every conversation ever run against this exact scope, newest first. */
export function sessionsForScope(scope: AgentScope | null): Conversation[] {
  if (!scope) return []
  const key = scopeKey(scope)
  return state.agents.filter((s) => scopeKey(s.scope) === key)
}

/**
 * §7 — the person chose to share this scope's folders with the conversation
 * already running there: the next start, or the next resume of a thread on
 * it, goes Alongside. Pressed again, the choice is taken back.
 */
export function chooseAlongside(scope: AgentScope, on: boolean): void {
  if (on) state.alongside[scopeKey(scope)] = true
  else delete state.alongside[scopeKey(scope)]
}

export function alongsideChosen(scope: AgentScope | null): boolean {
  return !!scope && !!state.alongside[scopeKey(scope)]
}

/**
 * Each box's way of turning a file chip's name back into the path it stands
 * for, set by the composer showing that box: only it knows the scope's files.
 */
export const fileChipResolvers = new Map<string, (token: string) => string | null>()

/**
 * The chips as the agent has always read them. A file picked from `@` is
 * written by its name (`@CategoriesTest.php`), with a chip's room around it
 * and non-breaking dashes; the agent is sent the `@path` it always was: the
 * path, plain dashes, and a plain space where no space was typed. An anchor
 * loses the two blanks the composer adds in front of it for its icon.
 */
export function plainFileChips(prompt: string, key?: string): string {
  const resolve = key ? fileChipResolvers.get(key) : undefined
  return prompt
    .replace(/\u00a0{3,4}(?=#)/g, '\u00a0\u00a0')
    // The word joiners that keep a chip on one line: nothing the agent reads.
    .replace(/#\u2060/g, '#')
    .replace(/:\u2060/g, ':')
    .replace(/(^|\s)@(\S+)/g, (_m, sp: string, t: string) => {
      const plain = t.replace(/\u2011/g, '-').replace(/\u2060/g, '')
      return sp + '@' + (resolve?.(plain) ?? plain)
    })
    .replace(/( ?)\u00a0{2,4}(@\S+)\u00a0\u00a0( ?)/g, (_m, a: string, path: string, b: string, at: number) =>
      (a || (at === 0 ? '' : ' ')) + path + (b || ' '),
    )
}

export async function startAgentIn(
  engine: string,
  scope: AgentScope,
  prompt: string,
  files: DraftFile[] = [],
  /** The box it was asked in — a thread's own, when that thread cannot go on. */
  key = draftKey(scope, null),
): Promise<boolean> {
  prompt = plainFileChips(prompt, key)
  if (stopAgentOnProtected(scopeCheckouts(scope), key)) return false
  const res = await guard(() =>
    client.call('agent.start', {
      engine: accountFor(scope)?.kind ?? engine,
      account: accountWire(accountFor(scope)),
      scope,
      prompt,
      options: engineOptions(key),
      attachments: wire(files),
      memory: memoryChoiceFor(scope),
      alongside: !!state.alongside[scopeKey(scope)],
      choice: loadoutChoiceFor(scope),
    }),
  )
  if (!res) return false
  // Said once, for the conversation it was said for: the next one on this
  // scope starts from the default again, unless a `/next` says otherwise.
  delete state.memoryChoice[scopeKey(scope)]
  if (!('denied' in res)) delete state.loadoutChoice[scopeKey(scope)]
  if (!('denied' in res)) delete state.accountChoice[scopeKey(scope)]
  if (!('denied' in res)) delete state.alongside[scopeKey(scope)]
  if ('denied' in res) {
    // §7 — a refusal explains itself; a silent no is worse than a blocked run.
    toast('error', res.reason)
    return false
  }
  rememberPrompt(prompt)
  // The box that was typed into, named before the pin moves the active one on.
  // Its files go with it: they are on their way to the core, and leaving them
  // in the composer is how the next question sends them a second time.
  delete state.drafts[draftKey(scope, null)]
  delete state.attachments[draftKey(scope, null)]
  // The mode goes with the conversation it started; the next one on this
  // scope starts from the default again.
  state.modes[draftKey(scope, res.sessionId)] = modeFor(key)
  delete state.modes[draftKey(scope, null)]
  saveComposer()
  // The thread that was just opened is the one to land in, and the panel must
  // still be on it after a detour through three other projects (§6).
  // §7 — the "New conversation" tab it was asked in has become its tab.
  delete threads.newTab[scopeKey(scope)]
  pinThread(scope, res.sessionId)
  // §4 — say that the anchor exists, or capturing it was pointless.
  toast(
    'info',
    res.restorePoints.length
      ? 'session started · restore point ' + res.restorePoints[0]!.head.slice(0, 8)
      : 'session started',
    { icon: 'play' },
  )
  return true
}

/* ── which conversation is open, and which are waiting (§6) ─────────────
 *
 * A conversation used to be selected in a local ref inside the panel, so
 * looking at another project and coming back destroyed the selection: the work
 * was still running, and the panel was back on its empty composer as though
 * nothing had ever been asked. Leaving a scope is not closing a thread. Which
 * one is open is a property of the scope, it survives the detour, and it
 * survives the window being closed.
 *
 * Three facts, and only the first is a preference:
 *   pinned — the thread chosen by hand, out of the history
 *   fresh  — an empty composer here, chosen over any of them
 *   read   — how far into a finished thread the person has actually got
 *
 * There was a fourth, `closed`: a bin of threads put away with the ✕, which
 * `openThreadFor` skipped when it picked. It made the ✕ a per-conversation act
 * — close this one, and the one before it comes up — so three open threads took
 * three ✕s to get back to an empty box, each one surfacing a conversation
 * nobody had asked for. But there is only ever one thread showing, and the ✕ is
 * how you stop showing it: `fresh` says that in one fact for the scope instead
 * of a growing set of ids. Nothing was ever killed by it and nothing is now —
 * a conversation mid-turn carries on, and the history has all of them.
 */
const THREADS_KEY = 'cockpit.threads'

interface ThreadMemory {
  /** scopeKey → session id, chosen by hand and kept until something replaces it. */
  pinned: Record<string, string>
  /** session id → the `endedAt` that has been read. */
  read: Record<string, number>
  /**
   * session id → put back to unread by hand. A fact of its own rather than a
   * `read` entry taken away: a conversation older than `since` has no entry to
   * take, and it is as fair a thing to want to come back to as any other.
   */
  unread: Record<string, true>
  /** scopeKey → showing an empty composer here rather than any thread. */
  fresh: Record<string, true>
  /**
   * §7 — scopeKey → the pairs of threads shown side by side, each left then
   * right. A pair is one tab in the bar; showing either half shows both, and
   * the one that is `pinned` has the composer.
   */
  pairs: Record<string, [string, string][]>
  /**
   * §7 — `left+right` → how much of the width the left half takes, 0–1.
   * A share rather than pixels, so a wider window widens both. No entry is
   * the even split.
   */
  pairShare: Record<string, number>
  /**
   * §7 — the tab bar. session id → when it was opened as a tab (its place in
   * the bar), and → when its tab was closed. A running conversation, or one
   * that needs you, has a tab without being opened; closing it hides it until
   * it has something new to say.
   */
  tabAt: Record<string, number>
  closedAt: Record<string, number>
  /** scopeKey → a "New conversation" tab is open here, used or not yet. */
  newTab: Record<string, true>
  /**
   * When this window first learned to track any of the above. Every
   * conversation that ended before it counts as read — otherwise switching to
   * a build that has this would light up every project in the rail at once
   * over work finished weeks ago.
   */
  since: number
}

export const threads = reactive<ThreadMemory>(readThreads())

function readThreads(): ThreadMemory {
  const empty: ThreadMemory = { pinned: {}, read: {}, unread: {}, fresh: {}, pairs: {}, pairShare: {}, tabAt: {}, closedAt: {}, newTab: {}, since: Date.now() }
  try {
    const raw = JSON.parse(localStorage.getItem(THREADS_KEY) ?? 'null') as Partial<ThreadMemory> | null
    if (!raw || typeof raw !== 'object') return empty
    return {
      pinned: raw.pinned ?? {},
      read: raw.read ?? {},
      unread: raw.unread ?? {},
      fresh: raw.fresh ?? {},
      // One pair per place, before a bar could hold several.
      pairs:
        raw.pairs ??
        Object.fromEntries(
          Object.entries((raw as { pair?: Record<string, [string, string]> }).pair ?? {}).map(([k, v]) => [k, [v]]),
        ),
      pairShare: raw.pairShare ?? {},
      tabAt: raw.tabAt ?? {},
      closedAt: raw.closedAt ?? {},
      newTab: raw.newTab ?? {},
      since: typeof raw.since === 'number' ? raw.since : empty.since,
    }
  } catch {
    return empty
  }
}

function saveThreads(): void {
  localStorage.setItem(THREADS_KEY, JSON.stringify(threads))
}

/* ── how wide the columns are ─────────────────────────────────────────── */

const LAYOUT_KEY = 'cockpit.layout'

/**
 * §12's three columns, with their widths handed back to the user.
 *
 * They were constants in `tokens.css` — the right default, the wrong final
 * answer: how much room the list needs against the conversation is a property
 * of the work rather than of the app. A project of twenty branches wants a
 * wide list; reading a long diff wants a wide review; neither wants the other.
 *
 * The rail is not in here. It holds one column of icons and has one correct
 * width, so a handle on it would offer a choice with no good answers.
 */
export const LAYOUT_LIMITS = {
  /** Below 200 the branch names ellipsis away and the list stops being one. */
  list: { min: 200, max: 620 },
  /**
   * 360 is the shipped default, and it was 440 — the least a side-by-side
   * diff hunk fits in without wrapping. That bought the hunk its width at the
   * conversation's expense on every screen, for a column that under 620 is
   * stacked anyway (list above viewer, a container query in ReviewTools): the
   * default is a glance beside the conversation, and a hunk that wants the
   * room is one drag, or ⌘⌥→, away.
   *
   * The floor is 240, the width App.vue already squeezes the column to when a
   * narrow window cannot pay the conversation its 360 — the Diff is a one-
   * column list there and reads fine. It was 320, set against the old 440,
   * and left a default of 360 with nowhere to go below it.
   *
   * No ceiling of its own: the window sets it (App.vue keeps the conversation
   * its 360), and a fixed 900 is what stopped the divider short of half-way on
   * any screen wide enough to want it. The number here only guards a bad save.
   */
  review: { min: 240, max: 4000 },
  /**
   * The file list against the diff, inside the Diff tab. Long paths want the
   * list; a long hunk wants the viewer. The floor keeps a file name and its
   * counts on one row. No ceiling of its own, for the reason the review has
   * none: the tab sets it, keeping the viewer its 320 (see DiffTab).
   */
  files: { min: 220, max: 4000 },
  /**
   * The file tree against the editor, inside the Code tab — the same boundary
   * as `files` in the Diff, and kept apart from it: a tree wants its depth, a
   * change list wants its paths, and one width would be wrong for both. The
   * tab sets the ceiling, keeping the editor its 320.
   */
  tree: { min: 160, max: 4000 },
  /**
   * The same tree when the panel is too narrow to lay it beside the editor and
   * stacks it above instead. A height, so a number of its own: the width a
   * tree was dragged to says nothing about how many rows it should show. The
   * floor is a few rows; the tab keeps the editor its 140.
   */
  treeHeight: { min: 84, max: 4000 },
  /**
   * The Memory tool's side — where you add to the memory by hand —
   * against the memory itself: its width beside it, its height under it when
   * the column is too narrow for two. The tab sets the ceilings, keeping the
   * memory 320 wide or 140 tall.
   */
  memorySide: { min: 240, max: 4000 },
  memorySideHeight: { min: 120, max: 4000 },
  /**
   * The list of what is running in the project, under the Output. Content-sized
   * until dragged; the floor is the heading and one row.
   */
  running: { min: 72, max: 600 },
}

/** What a fresh install starts from, and what a double-click goes back to. */
export const LAYOUT_DEFAULTS = {
  list: 340, review: 360, files: 300, tree: 272, treeHeight: 240, memorySide: 310,
}

export const layout = reactive(readLayout())

/**
 * The running list has no default height: left alone it is as tall as what is
 * in it. Null is therefore a real value and not a missing one, and it is what
 * a double-click on the handle goes back to.
 */
function readLayout(): {
  list: number
  listOpen: boolean
  review: number
  files: number
  tree: number
  treeHeight: number
  memorySide: number
  memorySideHeight: number | null
  running: number | null
} {
  const fallback = {
    ...LAYOUT_DEFAULTS,
    listOpen: true,
    running: null as number | null,
    memorySideHeight: null as number | null,
  }
  try {
    const raw = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? 'null') as Partial<typeof fallback> | null
    if (!raw) return fallback
    return {
      list: clampTo(raw.list ?? fallback.list, LAYOUT_LIMITS.list),
      // Anything but a stated `false` is open: a save from before the list
      // could be put away has no opinion, and must not come back as one.
      listOpen: raw.listOpen !== false,
      review: clampTo(raw.review ?? fallback.review, LAYOUT_LIMITS.review),
      files: clampTo(raw.files ?? fallback.files, LAYOUT_LIMITS.files),
      tree: clampTo(raw.tree ?? fallback.tree, LAYOUT_LIMITS.tree),
      treeHeight: clampTo(raw.treeHeight ?? fallback.treeHeight, LAYOUT_LIMITS.treeHeight),
      memorySide: clampTo(raw.memorySide ?? fallback.memorySide, LAYOUT_LIMITS.memorySide),
      memorySideHeight:
        typeof raw.memorySideHeight === 'number' ? clampTo(raw.memorySideHeight, LAYOUT_LIMITS.memorySideHeight) : null,
      running:
        typeof raw.running === 'number' ? clampTo(raw.running, LAYOUT_LIMITS.running) : null,
    }
  } catch {
    return fallback
  }
}

function clampTo(n: number, l: { min: number; max: number }): number {
  return Number.isFinite(n) ? Math.min(l.max, Math.max(l.min, Math.round(n))) : l.min
}

/** Live during a drag; only written to disk when the pointer is let go. */
export function setColumnWidth(which: keyof typeof LAYOUT_DEFAULTS, px: number): void {
  layout[which] = clampTo(px, LAYOUT_LIMITS[which])
}

export function setRunningHeight(px: number): void {
  layout.running = clampTo(px, LAYOUT_LIMITS.running)
}

/**
 * The Memory tool's side, stacked under the memory. Like the running list it
 * has no default height: left alone it is as tall as the form in it, and null is
 * what a double-click goes back to.
 */
export function setMemorySideHeight(px: number): void {
  layout.memorySideHeight = clampTo(px, LAYOUT_LIMITS.memorySideHeight)
}

export function resetMemorySideHeight(): void {
  layout.memorySideHeight = null
  saveLayout()
}

export function resetRunningHeight(): void {
  layout.running = null
  saveLayout()
}

export function saveLayout(): void {
  localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout))
}

/**
 * §12 — the list, narrowed and widened again.
 *
 * Its width was already yours; this is the same question asked harder. The
 * list is how you aim, and once you have aimed it is 340px of a narrow window
 * saying where you already are. So it folds down to a strip, not to nothing:
 * the first pass hid it outright, and a window with no list is one where
 * moving to the repository next door means bringing the list back first. The
 * strip keeps every row as a tile you can still press (WorkspaceRow), and
 * gives the rest of the width away.
 *
 * Kept in `layout` and so across launches: a column you narrowed is
 * configuration, like one you dragged. Its dragged width is untouched, so it
 * widens back to what it was.
 */
export function toggleList(): void {
  layout.listOpen = !layout.listOpen
  saveLayout()
}

/** The strip: a glyph over a short name, with air either side of the name and no more. */
export const LIST_NARROW = 68

/**
 * Whether the list is drawn at its full width — which is `layout.listOpen`,
 * except with no project at all: the column is then one sentence saying how
 * to add the first one, and a sentence does not fit in 68px.
 *
 * It used to stand wide whenever no checkout was selected, because the button
 * that widened it was on a bar that is not there then. The button is in the
 * list's own header now, and the strip is as good a place to pick a row from
 * as the list is.
 */
export const listWide = computed(() => layout.listOpen || !activeProject.value)

/** Double-clicking a divider: back to the width the app shipped with. */
export function resetColumnWidth(which: keyof typeof LAYOUT_DEFAULTS): void {
  layout[which] = LAYOUT_DEFAULTS[which]
  saveLayout()
}

/**
 * §12 — the widths you drag belong to the place, like the view does (see
 * `viewByPlace`): the review against the conversation, inside the Diff the
 * file list against the diff, and inside the Code tab the tree against the
 * editor — beside it or, stacked, above it. How much room a repository's changes deserve is
 * a fact about that repository, so dragging a line here must not move it
 * anywhere else, and a place you have never sized opens at the width the app
 * ships with — not at whatever the last place was left at.
 *
 * Unlike the view they are kept across launches: a width you dragged is
 * configuration, the same as the rest of `layout`.
 */
export type PlaceWidth = 'review' | 'files' | 'tree' | 'treeHeight'
const PLACE_WIDTHS: PlaceWidth[] = ['review', 'files', 'tree', 'treeHeight']
const PLACE_WIDTHS_KEY = 'cockpit.placeWidths'
const placeWidths: Record<PlaceWidth, Record<string, number>> = (() => {
  const out: Record<PlaceWidth, Record<string, number>> = { review: {}, files: {}, tree: {}, treeHeight: {} }
  try {
    const raw = JSON.parse(localStorage.getItem(PLACE_WIDTHS_KEY) ?? '{}') as Record<string, unknown>
    // The review's widths were kept on their own before the file list joined
    // them; read once, then they live here.
    const earlier = localStorage.getItem('cockpit.reviewWidths')
    if (earlier) raw.review = { ...(JSON.parse(earlier) as object), ...(raw.review as object | undefined) }
    for (const which of PLACE_WIDTHS) {
      const saved = raw[which]
      if (!saved || typeof saved !== 'object') continue
      for (const [k, v] of Object.entries(saved)) {
        if (typeof v === 'number') out[which][k] = clampTo(v, LAYOUT_LIMITS[which])
      }
    }
    if (earlier) {
      localStorage.setItem(PLACE_WIDTHS_KEY, JSON.stringify(out))
      localStorage.removeItem('cockpit.reviewWidths')
    }
  } catch {
    // A bad save costs the widths, not the window: every place opens at the default.
  }
  return out
})()

// `sync` for the same reason the view's restore is: the widths have to be in
// place before anything the move goes on to draw. Every landing sets them, the
// ones passed through included — the last assignment is where you arrive.
watch(
  placeKey,
  (key) => {
    for (const which of PLACE_WIDTHS) {
      layout[which] = (key && placeWidths[which][key]) || LAYOUT_DEFAULTS[which]
    }
  },
  { flush: 'sync', immediate: true },
)

function writePlaceWidths(): void {
  localStorage.setItem(PLACE_WIDTHS_KEY, JSON.stringify(placeWidths))
}

/** The drag let go: this place keeps the width it was left at. */
export function savePlaceWidth(which: PlaceWidth): void {
  const key = placeKey.value
  if (!key) return
  placeWidths[which][key] = layout[which]
  writePlaceWidths()
}

/** Double-click: this place forgets the width and takes the default again. */
export function resetPlaceWidth(which: PlaceWidth): void {
  const key = placeKey.value
  layout[which] = LAYOUT_DEFAULTS[which]
  if (key && key in placeWidths[which]) {
    delete placeWidths[which][key]
    writePlaceWidths()
  }
}

/* ── where you were in a conversation ─────────────────────────────────── */

const THREAD_SCROLL_KEY = 'cockpit.threadScroll'

/** Enough for every conversation anyone goes back to; the oldest fall off. */
const THREAD_SCROLL_CAP = 300

/**
 * The place you had read a conversation to, kept per conversation — the same
 * way the widths are kept per place (`placeWidths`). Stepping to another
 * repository and back used to open the thread at its end, whatever you had
 * scrolled up to re-read.
 *
 * Not a pixel offset: a folded group opens again closed, a picture above loads
 * a moment late, and a scrollTop that was exact becomes a few hundred pixels
 * off. So it is the row at the top of the view, by id, and how far down into
 * it the view was — which lands on the same line however the rows above it
 * came out this time. `bottom` is the one other answer: at the end, and
 * following it, which is what a thread you have never scrolled does anyway.
 *
 * Kept across launches like the widths, and for the same reason: it is where
 * you left something, not a preference you would expect to have to repeat.
 */
export type ThreadScroll = { bottom: true } | { anchor: string; offset: number }

const threadScroll: Record<string, ThreadScroll> = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem(THREAD_SCROLL_KEY) ?? '{}') as Record<string, unknown>
    const out: Record<string, ThreadScroll> = {}
    for (const [id, v] of Object.entries(raw ?? {})) {
      const s = v as Partial<{ bottom: boolean; anchor: string; offset: number }>
      if (s?.bottom === true) out[id] = { bottom: true }
      else if (typeof s?.anchor === 'string' && typeof s.offset === 'number') {
        out[id] = { anchor: s.anchor, offset: s.offset }
      }
    }
    return out
  } catch {
    // A bad save costs the positions, not the window: every thread opens at its end.
    return {}
  }
})()

let threadScrollWrite: number | null = null

/**
 * Written on a short delay: this is called from a scroll handler, and a
 * localStorage write per scroll event is a write per frame.
 */
function writeThreadScroll(): void {
  if (threadScrollWrite !== null) return
  threadScrollWrite = window.setTimeout(() => {
    threadScrollWrite = null
    localStorage.setItem(THREAD_SCROLL_KEY, JSON.stringify(threadScroll))
  }, 500)
}

/** Where this conversation was left, if it was ever left anywhere but its end. */
export function threadScrollOf(sessionId: string): ThreadScroll {
  return threadScroll[sessionId] ?? { bottom: true }
}

export function saveThreadScroll(sessionId: string, at: ThreadScroll): void {
  // Re-inserted, so the object's own order is the order they were last read in
  // and the cap drops the ones nobody has opened for longest.
  delete threadScroll[sessionId]
  if (!('bottom' in at)) threadScroll[sessionId] = at
  const ids = Object.keys(threadScroll)
  for (let i = 0; i < ids.length - THREAD_SCROLL_CAP; i++) delete threadScroll[ids[i]!]
  writeThreadScroll()
}

window.addEventListener('beforeunload', () => {
  if (threadScrollWrite === null) return
  clearTimeout(threadScrollWrite)
  localStorage.setItem(THREAD_SCROLL_KEY, JSON.stringify(threadScroll))
})

/* ── which topics are folded away ─────────────────────────────────────── */

const COLLAPSED_KEY = 'cockpit.collapsed'

/**
 * §4 — a topic groups the branches of one piece of work, and a project with
 * four of them in flight is four headers and a dozen rows before the one being
 * looked for. Folding a topic away is how the list stays a list.
 *
 * Persisted, because a fold is a statement about what you are not working on
 * today, and having to repeat it every launch would make it not worth making.
 */
export const collapsedTopics = reactive<Record<string, true>>(readCollapsed())

function readCollapsed(): Record<string, true> {
  try {
    const raw = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '{}') as Record<string, true>
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

export function toggleTopicCollapsed(topicId: string): void {
  if (collapsedTopics[topicId]) delete collapsedTopics[topicId]
  else collapsedTopics[topicId] = true
  localStorage.setItem(COLLAPSED_KEY, JSON.stringify(collapsedTopics))
}

const TOPIC_FILTER_KEY = 'cockpit.topicFilter'

/** What a topic's status is, for the list's filter: one of the three, or none at all (a note alone is none). */
export type TopicFilterKind = ConversationMarkKind | 'none'
/** No status first, then the statuses in Settings, in their order. */
export const TOPIC_FILTER_KINDS = computed<TopicFilterKind[]>(() => ['none', ...markStatuses.value.map((s) => s.id)])

/**
 * The statuses the list leaves out. Holding the hidden ones rather than the
 * shown ones means a status added later shows until someone hides it.
 * One setting for every project, persisted: "hide what is done" is a habit,
 * not a thing to say again per project and per launch.
 */
export const hiddenTopicKinds = reactive<Partial<Record<TopicFilterKind, true>>>(readTopicFilter())

function readTopicFilter(): Partial<Record<TopicFilterKind, true>> {
  try {
    const raw = JSON.parse(localStorage.getItem(TOPIC_FILTER_KEY) ?? '{}') as Record<string, unknown>
    const out: Partial<Record<TopicFilterKind, true>> = {}
    // Any key: the statuses are not known yet when this runs, and one hidden stays hidden.
    for (const [k, v] of Object.entries(raw ?? {})) if (v === true && typeof k === 'string') out[k] = true
    return out
  } catch {
    return {}
  }
}
function saveTopicFilter(): void {
  localStorage.setItem(TOPIC_FILTER_KEY, JSON.stringify(hiddenTopicKinds))
}

export function topicFilterKind(t: Topic | null): TopicFilterKind {
  return statusOf(t?.mark?.kind)?.id ?? 'none'
}

export function toggleTopicKind(k: TopicFilterKind): void {
  if (hiddenTopicKinds[k]) delete hiddenTopicKinds[k]
  else hiddenTopicKinds[k] = true
  saveTopicFilter()
}

/** Only this one shown; asked again of the one already alone, everything comes back. */
export function soloTopicKind(k: TopicFilterKind): void {
  const alone = TOPIC_FILTER_KINDS.value.every((x) => (x === k ? !hiddenTopicKinds[x] : hiddenTopicKinds[x]))
  for (const x of TOPIC_FILTER_KINDS.value) {
    if (alone || x === k) delete hiddenTopicKinds[x]
    else hiddenTopicKinds[x] = true
  }
  saveTopicFilter()
}

export function showAllTopicKinds(): void {
  for (const x of Object.keys(hiddenTopicKinds)) delete hiddenTopicKinds[x]
  saveTopicFilter()
}

/* ── the composer's own memory ────────────────────────────────────────── */

const COMPOSER_KEY = 'cockpit.composer'
const HISTORY_MAX = 60

/**
 * The model, the effort, the permission mode and the last few things asked.
 * Restored before the first paint so the composer never flashes a default the
 * user replaced weeks ago. Plan mode is deliberately *not* restored: it is a
 * posture for one piece of work, and inheriting it silently is how a session
 * that was meant to write quietly does nothing.
 */
function kept(m: unknown): m is PermissionMode {
  return m === 'auto' || m === 'manual' || m === 'acceptEdits' || m === 'dontAsk'
}

function loadComposer(): void {
  try {
    const raw = JSON.parse(localStorage.getItem(COMPOSER_KEY) ?? 'null') as {
      model?: string
      effort?: string
      permissionMode?: string
      modes?: Record<string, string>
      history?: string[]
      defaults?: number
    } | null
    if (!raw) return
    // 'auto' was a choice here for a while: no engine has a model of that name.
    if (raw.model && raw.model !== 'auto') state.engineOptions.model = raw.model
    // A composer saved before `DEFAULT_EFFORT` existed cannot say whether its
    // `high` was chosen or merely inherited, and every one of them holds the
    // old default. Read as inherited, so the fix reaches the people who have
    // been paying for it; anything else they picked is theirs and is restored.
    if (raw.effort && !(raw.defaults === undefined && raw.effort === 'high'))
      state.engineOptions.effort = raw.effort
    // Plan is a decision about one question and bypassPermissions one about
    // one sitting; neither is restored into a window opened tomorrow.
    if (kept(raw.permissionMode)) state.engineOptions.permissionMode = raw.permissionMode
    for (const [k, m] of Object.entries(raw.modes ?? {})) if (kept(m)) state.modes[k] = m
    if (Array.isArray(raw.history)) state.promptHistory = raw.history.filter((x) => typeof x === 'string')
  } catch {
    /* a corrupt entry is a default, not a crash */
  }
}

export function saveComposer(): void {
  // Threads only: a mode picked for a question not yet asked is not worth a
  // restart, and a conversation that is gone has no mode to remember.
  const known = new Set(state.agents.map((c) => 'thread:' + c.id))
  const modes = Object.fromEntries(
    Object.entries(state.modes).filter(
      ([k, m]) => k.startsWith('thread:') && kept(m) && (!known.size || known.has(k)),
    ),
  )
  localStorage.setItem(
    COMPOSER_KEY,
    JSON.stringify({
      model: state.engineOptions.model,
      effort: state.engineOptions.effort,
      permissionMode: state.engineOptions.permissionMode,
      modes,
      history: state.promptHistory.slice(0, HISTORY_MAX),
      // Marks a blob written since the effort default moved, so the migration
      // above runs once and never second-guesses a later choice of `high`.
      defaults: 1,
    }),
  )
}

/** Newest first, and never the same prompt twice in a row. */
export function rememberPrompt(text: string): void {
  const t = text.trim()
  if (!t) return
  state.promptHistory = [t, ...state.promptHistory.filter((x) => x !== t)].slice(0, HISTORY_MAX)
  saveComposer()
}

loadComposer()

/**
 * The engine's process is up.
 *
 * Which is *not* the same as it working, and conflating the two was the window
 * telling a lie every day: a conversation that had answered and was sitting
 * there with its stdin open said WORKING in the bar, pulsed its dot, and
 * offered to Queue a turn that nothing was ahead of. "The process is alive"
 * is a fact about a lease and about how the next turn gets sent — it is never
 * a thing to report as activity.
 *
 * The two are told apart by `status`, which the core has always distinguished:
 * `thinking` while a turn is in flight, `idle` between them.
 */
export function isLive(c: Conversation): boolean {
  return c.status !== 'ended' && c.status !== 'failed'
}

/** A turn is in flight. This, and only this, is what "working" means. */
export function isBusy(c: Conversation): boolean {
  return c.status === 'starting' || c.status === 'thinking'
}

/**
 * When it last had something to say.
 *
 * `endedAt` is null for as long as the process is up, so a conversation that
 * answered an hour ago and is still open has to be dated by its last turn —
 * otherwise "answered, waiting for you" is measured against when the whole
 * thread was opened, and a long conversation never looks new.
 */
export function lastActivityAt(c: Conversation): number {
  const last = c.history[c.history.length - 1]
  return c.endedAt ?? last?.endedAt ?? last?.startedAt ?? c.startedAt
}

/**
 * Why a conversation is asking for a person.
 *
 *   approval — a tool call is waiting on a yes or a no; the turn cannot move
 *   blocked — the allow-list refused a tool, so it stopped short of the job
 *   failed  — the engine died
 *   reply   — it answered, and the answer has not been read
 *
 * Apart from `approval`, a working conversation is never in any of these: it
 * is working, not waiting. `approval` is the exception because the turn is in
 * flight *and* stopped, and until someone answers it stays stopped.
 * Being *alive* is not being busy — an answer sitting unread on a session
 * whose process is still up is exactly the thing this is for, and it used to
 * be invisible for as long as that process lived.
 */
export type Attention = 'none' | 'reply' | 'blocked' | 'failed' | 'approval'

export function attentionOf(c: Conversation): Attention {
  if (c.pending?.length) return 'approval'
  if (isBusy(c)) return 'none'
  const at = lastActivityAt(c)
  // Marked by hand outranks both ways of having been read.
  if (!threads.unread[c.id]) {
    if (at < threads.since) return 'none'
    if ((threads.read[c.id] ?? 0) >= at) return 'none'
  }
  if (c.status === 'failed') return 'failed'
  if (c.denials.length) return 'blocked'
  return 'reply'
}

const ATTENTION_RANK: Record<Attention, number> = { none: 0, reply: 1, blocked: 2, failed: 3, approval: 4 }

/** What a badge somewhere in the shell has to say about one thing. */
export interface AgentActivity {
  running: number
  /**
   * Of those, the ones started on this very thing rather than reaching it
   * from a wider or a narrower scope. The mark turns only where the agent was
   * set to work; everywhere else it lights, it holds still.
   */
  own: number
  waiting: number
  /**
   * Of the waiting ones, those stopped on you: a question to answer or a tool
   * to allow. They are not news to read later, so a badge draws them as the
   * hand where the working star goes, and counts only the rest.
   */
  asking: number
  /**
   * Between turns, with a command or agent it left running in the background:
   * not working, not done, it will pick up on its own. The tab's hourglass.
   */
  background: number
  /** The loudest of the waiting ones, which is the colour the badge takes. */
  attention: Attention
}

const NO_ACTIVITY: AgentActivity = { running: 0, own: 0, waiting: 0, asking: 0, background: 0, attention: 'none' }

/**
 * §12's "where am I", answered for everything the shell draws at once: the
 * project tiles in the rail, the topic headers and the rows in the list.
 *
 * Built from `state.agents` rather than from `Workspace.agentSessions`, for
 * two reasons: that array only covers running sessions, and a conversation
 * waiting to be read is exactly the thing this is for; and it says nothing
 * about the scope, so a topic-wide conversation could never light its own
 * header.
 */
export const agentActivity = computed(() => {
  const map = new Map<string, AgentActivity>()
  const bump = (key: string, running: boolean, own: boolean, att: Attention, bg: boolean) => {
    const a = map.get(key) ?? { running: 0, own: 0, waiting: 0, asking: 0, background: 0, attention: 'none' as Attention }
    if (running) a.running++
    if (bg) a.background++
    if (running && own) a.own++
    if (att !== 'none') {
      a.waiting++
      if (att === 'approval') a.asking++
      if (ATTENTION_RANK[att] > ATTENTION_RANK[a.attention]) a.attention = att
    }
    map.set(key, a)
  }

  for (const c of state.agents) {
    const running = isBusy(c)
    const att = attentionOf(c)
    const bg = !running && !!c.background?.length
    if (!running && !bg && att === 'none') continue

    // A conversation lights every level it belongs to: the checkouts it can
    // write in, the topic those sit under, and the project holding them.
    const keys = new Set<string>()
    if (c.scope.kind === 'topic') keys.add('topic:' + c.scope.topicId)
    if (c.scope.kind === 'project') keys.add('project:' + c.scope.projectId)
    if (c.topicId) keys.add('topic:' + c.topicId)
    for (const id of c.workspaceIds) {
      keys.add('workspace:' + id)
      const w = state.workspaces.find((x) => x.id === id)
      if (!w) continue
      keys.add('project:' + w.projectId)
      if (w.topicId) keys.add('topic:' + w.topicId)
      else if (w.groupId) keys.add('workspace:' + w.groupId)
    }
    if (c.scope.kind === 'workspace') keys.add('workspace:' + c.scope.workspaceId)
    const own = c.scope.kind + ':' + (
      c.scope.kind === 'topic' ? c.scope.topicId : c.scope.kind === 'project' ? c.scope.projectId : c.scope.workspaceId
    )
    for (const k of keys) bump(k, running, k === own, att, bg)
  }
  return map
})

export function activityFor(kind: 'workspace' | 'topic' | 'project', id: string): AgentActivity {
  return agentActivity.value.get(kind + ':' + id) ?? NO_ACTIVITY
}

/**
 * The conversation the panel should be showing on this scope.
 *
 * Nothing here is a guess about what the person wants next: it is what they
 * left showing. One thread at a time — opening another does not close this one,
 * it stops being the one on screen — and the empty composer is a state of the
 * scope, not the absence of anything to show.
 */
export function openThreadFor(scope: AgentScope | null): Conversation | null {
  if (!scope) return null
  // The ✕, and §6's "start fresh": an empty box here, whatever is pinned.
  if (threads.fresh[scopeKey(scope)]) return null
  const all = [...sessionsForScope(scope)].sort((a, b) => b.startedAt - a.startedAt)
  const pin = threads.pinned[scopeKey(scope)]
  // A removed one is only ever on screen because a memory note led to it.
  const pinned = all.find((c) => c.id === pin) ?? state.keptAgents.find((c) => c.id === pin)
  if (pinned) return pinned
  // Never chosen on this scope: the busy one first — that is the one there is
  // news about — then any whose process is still up, which is the one a turn
  // goes straight into.
  return all.find(isBusy) ?? all.find(isLive) ?? all[0] ?? null
}

/** Showing one out of the history. Whatever was showing simply stops being. */
export function pinThread(scope: AgentScope, sessionId: string): void {
  // §7 — whatever is opened gets a tab, in the place it already had if it was
  // showing there by itself.
  if (!(sessionId in threads.tabAt)) {
    const c = state.agents.find((x) => x.id === sessionId)
    threads.tabAt[sessionId] = c && inPlay(c) && !tabClosed(c) ? c.startedAt : Date.now()
  }
  delete threads.closedAt[sessionId]
  threads.pinned[scopeKey(scope)] = sessionId
  // Opening a conversation is the opposite of composing a new one.
  delete threads.fresh[scopeKey(scope)]
  saveThreads()
}

/**
 * §6 — "vider devient gratuit : la conversation part, la mémoire reste."
 *
 * An empty composer on this scope, with every existing thread left exactly
 * where it is: nothing is ended, nothing is lost, and the history still has all
 * of it. The next question starts a conversation that reads the memory on the
 * way in, which is the whole of what makes clearing free.
 *
 * This is also what the ✕ on a thread does. A conversation still answering
 * carries on answering — the window stops showing it, the rail and the count
 * still say it is there, and one click of the ✕ gets to the empty box however
 * many threads have been opened on the way.
 *
 * `keepShown: false` when what was on screen has just gone — removed, or its
 * tab closed. Whatever `openThreadFor` falls back to then is a thread nobody
 * had open, and giving it a tab put an old conversation beside the new one.
 */
export function startFresh(scope: AgentScope, keepShown = true): void {
  // §7 — a new tab goes next to the ones already open, never instead of them.
  // What was on screen keeps its tab even when it only had one for being on
  // screen (shown because nothing was ever pinned here, and finished).
  if (keepShown && !threads.fresh[scopeKey(scope)]) {
    const open = openThreadFor(scope)
    if (open && !(open.id in threads.tabAt) && !tabClosed(open)) threads.tabAt[open.id] = open.startedAt
  }
  threads.fresh[scopeKey(scope)] = true
  threads.newTab[scopeKey(scope)] = true
  saveThreads()
}

/* ── several conversations on one place (§7, Alongside) ──────────────────
 *
 * With conversations working alongside each other, "the one on screen and
 * the rest behind History" hides exactly the one that needs you. So every
 * place has a tab bar over its thread — browser tabs, a pair of them side by
 * side shown as one. Chosen on a bench, 2026-10-26; the list's own rows for
 * running conversations were tried and dropped the same day.
 */

/** Worth a place outside History: running, asking for you, or on screen. */
function inPlay(c: Conversation): boolean {
  return c.hiddenAt === null && (isLive(c) || attentionOf(c) !== 'none' || !!c.inbox?.length)
}

/** Its tab was closed, and nothing has happened in it since — a message left for it counts. */
function tabClosed(c: Conversation): boolean {
  const at = threads.closedAt[c.id]
  const mail = c.inbox?.at(-1)?.sentAt ?? 0
  return at !== undefined && at >= Math.max(lastActivityAt(c), mail)
}

/**
 * §7 — another conversation left it a message it has not read, and it is not
 * working, so nothing will read it until someone starts a turn.
 */
export function hasMail(c: Conversation): boolean {
  return !!c.inbox?.length && !isBusy(c)
}

/** §7 — the turn a message waits for, started on purpose: the message is at its top. */
export async function answerPeers(c: Conversation): Promise<boolean> {
  const from = [...new Set((c.inbox ?? []).map((m) => peerTitle(m.fromId, m.fromTitle)))]
  if (!from.length) return false
  return sendTurn(c.id, 'Read the message' + (from.length === 1 ? ' from “' + from[0] + '”' : 's from ' + from.map((t) => '“' + t + '”').join(' and ')) + ' and act on it.')
}

/** A conversation's title now — it is named after its first turn, which can be after it wrote. */
export function peerTitle(id: string, fallback: string): string {
  return state.agents.find((a) => a.id === id)?.title || fallback
}

/** `“Fix the login”`, or `the conversation` for one not named yet — for a toast. */
function quoted(sessionId: string): string {
  const t = peerTitle(sessionId, '')
  return t ? '“' + t + '”' : 'the conversation'
}

/**
 * §7 — the tab bar: the conversations opened here, every one running or
 * waiting for you that was not closed since, and whatever is on screen. In the
 * order of their tabs, so a tab keeps its place as others come and go.
 */
export function stripFor(scope: AgentScope | null): Conversation[] {
  if (!scope) return []
  const open = threads.fresh[scopeKey(scope)] ? null : openThreadFor(scope)
  const paired = new Set((threads.pairs[scopeKey(scope)] ?? []).flat())
  return sessionsForScope(scope)
    .filter(
      (c) =>
        c.hiddenAt === null &&
        (c.id in threads.tabAt || (inPlay(c) && !tabClosed(c)) || c.id === open?.id || paired.has(c.id)),
    )
    .sort((a, b) => tabOrder(a) - tabOrder(b))
}

function tabOrder(c: Conversation): number {
  return threads.tabAt[c.id] ?? c.startedAt
}

/** One item of the tab bar: a conversation, or two side by side shown as one tab. */
export type TabEntry =
  | { kind: 'one'; key: string; conv: Conversation }
  | { kind: 'pair'; key: string; convs: [Conversation, Conversation] }

/** The bar as drawn: each pair once, where its first half stands. */
export function tabEntriesFor(scope: AgentScope | null): TabEntry[] {
  if (!scope) return []
  const list = stripFor(scope)
  const byId = new Map(list.map((c) => [c.id, c]))
  const seen = new Set<string>()
  const out: TabEntry[] = []
  for (const c of list) {
    if (seen.has(c.id)) continue
    const p = pairOf(scope, c.id)
    const a = p && byId.get(p[0])
    const b = p && byId.get(p[1])
    if (p && a && b) {
      seen.add(a.id).add(b.id)
      out.push({ kind: 'pair', key: a.id + '+' + b.id, convs: [a, b] })
    } else {
      seen.add(c.id)
      out.push({ kind: 'one', key: c.id, conv: c })
    }
  }
  return out
}

/** The pair a conversation is half of, on this scope, if any. */
function pairOf(scope: AgentScope, id: string): [string, string] | null {
  return (threads.pairs[scopeKey(scope)] ?? []).find((p) => p.includes(id)) ?? null
}

/** Out of any pair it was in; its partner stays a tab of its own, right after it. */
function unpair(scope: AgentScope, id: string): void {
  const key = scopeKey(scope)
  const p = pairOf(scope, id)
  if (!p) return
  threads.pairs[key] = (threads.pairs[key] ?? []).filter((x) => x !== p)
  if (!threads.pairs[key]!.length) delete threads.pairs[key]
  delete threads.pairShare[p.join('+')]
}

/** How much of the width the left half of this pair takes, 0–1. */
export function pairShareOf(left: string, right: string): number {
  return threads.pairShare[left + '+' + right] ?? 0.5
}

/** The divider between the pair, dragged. Saved on `savePairShare`, when the drag ends. */
export function setPairShare(left: string, right: string, share: number | null): void {
  const key = left + '+' + right
  if (share === null) delete threads.pairShare[key]
  else threads.pairShare[key] = share
}

export function savePairShare(): void {
  saveThreads()
}

/**
 * The bar in a new order, after a drag. Each item's place is written down —
 * a pair's two halves together — so the order survives a reload.
 */
export function reorderTabs(scope: AgentScope, keys: string[]): void {
  const entries = new Map(tabEntriesFor(scope).map((e) => [e.key, e]))
  keys.forEach((k, i) => {
    const e = entries.get(k)
    if (!e) return
    for (const c of e.kind === 'one' ? [e.conv] : e.convs) threads.tabAt[c.id] = i
  })
  saveThreads()
}

/**
 * Two tabs made one: `right` dropped on `left`. They open side by side, the
 * dropped one on the right and with the composer, in the place `left` had.
 * Either half's earlier pair comes apart.
 */
export function pairTabs(scope: AgentScope, left: string, right: string): void {
  if (left === right) return
  const key = scopeKey(scope)
  unpair(scope, left)
  unpair(scope, right)
  threads.pairs[key] = [...(threads.pairs[key] ?? []), [left, right]]
  const at = threads.tabAt[left] ?? state.agents.find((c) => c.id === left)?.startedAt ?? Date.now()
  threads.tabAt[left] = at
  threads.tabAt[right] = at
  pinThread(scope, right)
}

/** The pair on screen back to two tabs, side by side in the bar. */
export function closeSplit(scope: AgentScope): void {
  const open = openThreadFor(scope)
  const p = open && pairOf(scope, open.id)
  if (!p) return
  unpair(scope, p[0])
  const at = threads.tabAt[p[0]] ?? Date.now()
  threads.tabAt[p[0]] = at
  threads.tabAt[p[1]] = at + 0.5
  saveThreads()
}

/**
 * One half dragged out of its pair: two tabs again, in the order `keys` gives
 * (tab keys as they will be once apart), the dragged one on screen.
 */
export function splitOff(scope: AgentScope, id: string, keys: string[]): void {
  unpair(scope, id)
  pinThread(scope, id)
  reorderTabs(scope, keys)
}

/**
 * A tab closed. The conversation stays in History, and keeps running if it
 * was; its partner, when it was half of a pair, stays on screen alone; else
 * the tab beside it takes the screen, or an empty composer when it was the last.
 */
export function closeTab(scope: AgentScope, id: string): void {
  const key = scopeKey(scope)
  const list = stripFor(scope)
  const at = list.findIndex((c) => c.id === id)
  const wasOpen = !threads.fresh[key] && openThreadFor(scope)?.id === id
  const p = pairOf(scope, id)
  unpair(scope, id)
  delete threads.tabAt[id]
  threads.closedAt[id] = Date.now()
  if (wasOpen) {
    const rest = list.filter((c) => c.id !== id)
    const next = p ? p.find((x) => x !== id) : (list[at + 1] ?? list[at - 1])?.id
    if (next) pinThread(scope, next)
    else if (!rest.length) startFresh(scope, false)
  }
  saveThreads()
}

/** The "New conversation" tab is open on this scope — on screen or not. */
export function hasNewTab(scope: AgentScope | null): boolean {
  return !!scope && (!!threads.newTab[scopeKey(scope)] || !!threads.fresh[scopeKey(scope)])
}

/** The "New conversation" tab, closed: back to the last tab if it was on screen. */
export function closeFresh(scope: AgentScope): void {
  const key = scopeKey(scope)
  delete threads.newTab[key]
  if (threads.fresh[key]) {
    const list = stripFor(scope)
    const last = list[list.length - 1]
    if (last) pinThread(scope, last.id)
  }
  saveThreads()
}

/** The two threads side by side on screen, left then right — or none. */
export function splitFor(scope: AgentScope | null): [Conversation, Conversation] | null {
  if (!scope || threads.fresh[scopeKey(scope)]) return null
  const open = openThreadFor(scope)
  const p = open && pairOf(scope, open.id)
  if (!p) return null
  const all = sessionsForScope(scope)
  const a = all.find((c) => c.id === p[0])
  const b = all.find((c) => c.id === p[1])
  return a && b ? [a, b] : null
}

/**
 * A tab pressed. A plain click shows that conversation — half of a pair, it
 * shows the pair with the composer on that side. A ⌘-click pairs it with the
 * one on screen, on the right; pressed on the half already beside it, the
 * pair comes apart.
 */
export function pickThread(scope: AgentScope, id: string, beside = false): void {
  const open = threads.fresh[scopeKey(scope)] ? null : openThreadFor(scope)
  if (beside && open && open.id !== id) {
    const p = pairOf(scope, open.id)
    if (p?.includes(id)) closeSplit(scope)
    else pairTabs(scope, open.id, id)
    return
  }
  pinThread(scope, id)
}

/** ⌘⇧[ and ⌘⇧] — the next conversation along the strip, round the end. */
export function stepThread(by: 1 | -1): void {
  const scope = activeAgentScope.value
  if (!scope) return
  const list = stripFor(scope)
  if (list.length < 2) return
  const at = list.findIndex((c) => c.id === openThreadFor(scope)?.id)
  const next = list[(at + by + list.length) % list.length]
  if (next) pickThread(scope, next.id)
}

/** Aimed at the scope *and* on an empty composer — the menu's "New conversation". */
export function newConversationOn(scope: AgentScope): void {
  openAgentOn(scope)
  startFresh(scope)
}

export function openContextMenu(e: MouseEvent, target: MenuTarget): void {
  state.contextMenu = { x: e.clientX, y: e.clientY, target }
}

/**
 * §4 — repositories into a group (made if new), or out to the project root
 * when `name` is null. The folders move; the core carries their conversations
 * with them. Ids are paths, so whatever was selected is found again by name.
 */
export async function groupRepos(projectId: string, workspaceIds: string[], name: string | null): Promise<boolean> {
  const names = workspaceIds.map((id) => state.workspaces.find((w) => w.id === id)?.name).filter((n): n is string => !!n)
  const res = await guard(() => client.call('project.group', { projectId, workspaceIds, group: name }))
  if (!res) return false
  await refreshProjects()
  if (name) {
    standOnGroup(projectId, name)
    toast('ok', 'Moved into ' + name, { lines: names })
  } else {
    const first = state.workspaces.find((w) => w.projectId === projectId && w.kind === 'main' && w.name === names[0])
    if (first) selectWorkspace(first.id)
    toast('ok', 'Moved out to ' + (state.projects.find((p) => p.id === projectId)?.name ?? 'the project'), { lines: names })
  }
  return true
}

export async function renameGroup(groupId: string, name: string): Promise<boolean> {
  const g = state.workspaces.find((w) => w.id === groupId)
  if (!g) return false
  const res = await guard(() => client.call('project.renameGroup', { projectId: g.projectId, groupId, name }))
  if (!res) return false
  await refreshProjects()
  standOnGroup(g.projectId, name)
  toast('ok', 'Group renamed to “' + name + '”', g.name !== name ? { lines: ['was “' + g.name + '”'] } : undefined)
  return true
}

/** The group named `name` in this project, stood on as its header is clicked. */
function standOnGroup(projectId: string, name: string): void {
  const g = state.workspaces.find((w) => w.projectId === projectId && isRepoGroup(w) && w.name === name)
  if (g) openAgentOn({ kind: 'workspace', workspaceId: g.id }, { reveal: false })
}

/** §4 — every repository back to the project root; the folder goes if nothing else is in it. */
export function askUngroup(groupId: string): void {
  const g = state.workspaces.find((w) => w.id === groupId)
  const p = g && state.projects.find((x) => x.id === g.projectId)
  if (!g || !p) return
  const members = groupMembers(groupId)
  state.pendingConfirm = {
    title: 'Ungroup ' + g.name + '?',
    body: [
      (members.length === 1 ? members[0]!.name + ' moves' : members.map((w) => w.name).join(', ') + ' move') +
        ' back to ' + p.name + '/. Their conversations and branches come along.',
    ],
    verb: 'Ungroup',
    done: g.name + ' ungrouped',
    doneLines: members.map((w) => w.name),
    danger: false,
    run: async () => {
      const res = await guard(() => client.call('project.ungroup', { projectId: g.projectId, groupId }))
      if (!res) return false
      await refreshProjects()
      return true
    },
  }
}

export async function renameTopic(topicId: string, name: string): Promise<boolean> {
  const was = state.topics.find((t) => t.id === topicId)?.name
  const res = await guard(() => client.call('topic.rename', { topicId, name }))
  if (!res) return false
  toast('ok', 'Topic renamed to “' + name + '”', was && was !== name ? { lines: ['was “' + was + '”'] } : undefined)
  await refreshTopics()
  return true
}

/**
 * §6 — the conversation removed, here and in the service.
 *
 * The service draws the line (`agents.remove`): the conversation and its turns
 * go, the journal and the per-path attribution stay. What is left to do here
 * is the window's own bookkeeping, all of it keyed by session id — a pin, a
 * read mark and a cached transcript. A pin left pointing at a
 * conversation that no longer exists is the one that actually bites:
 * `openThreadFor` finds nothing for it and falls silently through to whatever
 * ran before, so the panel answers a question nobody asked.
 *
 * Answers whether it happened, so the caller can keep its confirmation open
 * on a refusal ("it is still running") instead of closing on a lie.
 */
/**
 * §6 — the engine let go. The conversation itself stays: its turns, its journal
 * and the fact it can be resumed.
 *
 * Here rather than in a component because three of them ask for it — the
 * instruments over the thread, the composer while a turn is in flight, and the
 * history list — and three copies of one RPC call is three places for the toast
 * to disagree with itself.
 */
/** Yes or no to a tool call the agent is waiting on — or, to a question it asked, the answers. */
export async function answerPermission(
  sessionId: string,
  requestId: string,
  allow: boolean,
  answers?: AgentAnswers,
): Promise<void> {
  const r = await guard(() => client.call('agent.permission', { sessionId, requestId, allow, ...(answers ? { answers } : {}) }))
  if (r && !r.ok) toast('error', r.reason ?? 'that question is no longer open')
}

export async function stopConversation(sessionId: string): Promise<void> {
  const what = quoted(sessionId)
  const r = await guard(() => client.call('agent.stop', { sessionId }))
  if (r) toast('info', 'Stopped ' + what, { icon: 'stop' })
}

export async function deleteConversation(sessionId: string, opts: { letGo?: boolean; hide?: boolean } = {}): Promise<boolean> {
  const r = await guard(() => client.call('agent.delete', { sessionId, letGo: opts.letGo, hide: opts.hide }))
  if (!r) return false
  if (!r.ok) {
    toast('error', r.reason)
    return false
  }
  for (const key of Object.keys(threads.pinned)) {
    if (threads.pinned[key] === sessionId) delete threads.pinned[key]
  }
  delete threads.tabAt[sessionId]
  delete threads.closedAt[sessionId]
  delete threads.read[sessionId]
  delete threads.unread[sessionId]
  saveThreads()
  delete state.transcripts[sessionId]
  delete state.deltas[sessionId]
  // The list is pushed by the service, but not before this returns — dropping
  // it here is what keeps the row from staying under the cursor for a beat
  // after the click that removed it. A kept one leaves the list all the same.
  state.agents = state.agents.filter((c) => c.id !== sessionId)
  state.keptAgents = state.keptAgents.filter((c) => c.id !== sessionId)
  return true
}

/**
 * §6 — whether removing this conversation only hides it: it uses a memory
 * that is there, whose notes may name it. The service decides the same way.
 */
export function keptOnRemove(c: Conversation): boolean {
  const projectId =
    c.workspaceIds.map((id) => state.workspaces.find((w) => w.id === id)?.projectId).find(Boolean) ??
    (c.scope.kind === 'project' ? c.scope.projectId : null)
  return !!projectId && !!state.memories[projectId]?.some((m) => m.id === c.memory)
}

/**
 * §6 — the conversation a memory note came from, on screen: the note is
 * signed with it (`conversationRef`), and following it back is how a note is
 * checked. A removed one is still there to open while its memory is.
 */
export async function openConversationByRef(projectId: string, ref: string): Promise<void> {
  let c: Conversation | null
  try {
    c = await client.call('agent.find', { projectId, ref })
  } catch (e) {
    toast('error', e instanceof Error ? e.message : String(e))
    return
  }
  if (!c) {
    toast('info', 'that conversation is no longer there')
    return
  }
  openConversation(c)
}

/** Any conversation on screen — a removed one included, which is never in the list. */
export function openConversation(c: Conversation): void {
  if (c.hiddenAt !== null && !state.agents.some((a) => a.id === c.id)) {
    state.keptAgents = [...state.keptAgents.filter((k) => k.id !== c.id), c]
  }
  openAgentOn(c.scope)
  pinThread(c.scope, c.id)
}

/** Removed but kept, on this scope, most recently removed first. */
export async function removedOn(scope: AgentScope | null): Promise<Conversation[]> {
  if (!scope) return []
  const all = await client.call('agent.removed', undefined).catch(() => [] as Conversation[])
  const key = scopeKey(scope)
  return all.filter((c) => scopeKey(c.scope) === key)
}

/** A removed conversation back in the list. */
/**
 * Where a person says a conversation stands, and why — from its tab. The list
 * is pushed; this sets it at once. Null, or neither a kind nor a note, clears it.
 */
export async function markConversation(
  sessionId: string,
  mark: { kind: ConversationMarkKind | null; note: string } | null,
): Promise<boolean> {
  const r = await guard(() => client.call('agent.mark', { sessionId, mark }))
  if (!r) return false
  if (!r.ok) {
    toast('error', r.reason)
    return false
  }
  for (const c of [...state.agents, ...state.keptAgents]) if (c.id === sessionId) c.mark = r.mark
  return true
}

/** The statuses on offer, in order: Settings' list, or the built-in four until it is read. */
export const markStatuses = computed<readonly MarkStatus[]>(() => state.settings?.statuses ?? MARK_STATUSES_DEFAULT)

/** The status a mark's kind names, or null for none and for one no longer in the list. */
export function statusOf(kind: ConversationMarkKind | null | undefined): MarkStatus | null {
  return kind ? (markStatuses.value.find((s) => s.id === kind) ?? null) : null
}

/** The words for a mark's kind, the same on the tab, its menu and the line in the thread. */
export function markWord(kind: ConversationMarkKind | null | undefined): string {
  return statusOf(kind)?.label ?? 'Note'
}

/**
 * The classes that ink a mark: `tint` and `st-<colour>`, which sets `--st`
 * (base.css). A status in the dim ink, and a note alone, get none: they keep
 * the quiet colour of whatever wears them.
 */
export function markClass(kind: ConversationMarkKind | null | undefined): string {
  const s = statusOf(kind)
  return s && s.color !== 'dim' ? 'tint st-' + s.color : ''
}

/** Settings' list, changed: a status taken out comes off everything that had it. */
export async function saveMarkStatuses(next: MarkStatus[]): Promise<boolean> {
  return saveSettings({ statuses: next })
}

/**
 * Where a person says a topic stands, and why — from its header. Kept until
 * changed: no turn on the topic clears it. The list is pushed; this sets it at once.
 */
export async function markTopic(
  topicId: string,
  mark: { kind: ConversationMarkKind | null; note: string } | null,
): Promise<boolean> {
  const r = await guard(() => client.call('topic.mark', { topicId, mark }))
  if (!r) return false
  if (!r.ok) {
    toast('error', r.reason)
    return false
  }
  for (const t of state.topics) if (t.id === topicId) t.mark = r.mark
  return true
}

/** §5 — the topic's ticket, linked after it was made, or null to unlink it. */
export async function linkTicket(topicId: string, ticket: TicketRef | null): Promise<boolean> {
  const topic = state.topics.find((t) => t.id === topicId)
  const was = topic?.ticket?.key
  const r = await guard(() => client.call('topic.ticket', { topicId, ticket }))
  if (!r) return false
  if (!r.ok) {
    toast('error', r.reason)
    return false
  }
  if (topic) {
    topic.ticket = ticket
    toast('ok', ticket ? ticket.key + ' linked to “' + topic.name + '”' : was + ' unlinked from “' + topic.name + '”')
  }
  return true
}

/**
 * The same for a repository, from its own row: kept until changed, like a
 * topic's. The workspace list is pushed; this sets it at once.
 */
export async function markRepo(
  workspaceId: string,
  mark: { kind: ConversationMarkKind | null; note: string } | null,
): Promise<boolean> {
  const r = await guard(() => client.call('repo.mark', { workspaceId, mark }))
  if (!r) return false
  if (!r.ok) {
    toast('error', r.reason)
    return false
  }
  for (const w of state.workspaces) if (w.id === workspaceId) w.mark = r.mark
  return true
}

/** What a status can be set on. */
export type MarkOn = 'conversation' | 'topic' | 'repo'

/**
 * The popover that sets it, opened at the pointer: on a conversation from a
 * tab or the line in the thread, on a topic from its header's menu.
 */
export const markMenu = reactive({
  id: null as string | null,
  on: 'conversation' as MarkOn,
  x: 0,
  y: 0,
  /** Opened by hovering: it goes again when the pointer leaves it and what opened it. */
  hover: false,
})
export function openMarkMenu(e: MouseEvent, sessionId: string): void {
  markMenu.hover = false
  markMenu.on = 'conversation'
  markMenu.id = sessionId
  markMenu.x = e.clientX
  markMenu.y = e.clientY
}
/**
 * The status and note to read, at the pointer, with a pencil to change them
 * in the sheet below. Shown from where they are displayed: the badge on the
 * bar, the topic's header, the line over the composer.
 */
export function openTopicMarkMenu(at: { x: number; y: number }, topicId: string, on: MarkOn = 'topic'): void {
  clearTimeout(markHoverTimer)
  markMenu.hover = false
  markMenu.on = on
  markMenu.id = topicId
  markMenu.x = at.x
  markMenu.y = at.y
}
/**
 * The same popup on a hover, after a beat so a pointer passing over does not
 * flash it, and gone again a beat after it leaves both the thing and the
 * popup. A click on the thing keeps it (above).
 */
let markHoverTimer: ReturnType<typeof setTimeout> | undefined
export function hoverTopicMarkMenu(at: { x: number; y: number }, topicId: string, on: MarkOn = 'topic'): void {
  if (markMenu.id && !markMenu.hover) return
  clearTimeout(markHoverTimer)
  markHoverTimer = setTimeout(() => {
    openTopicMarkMenu(at, topicId, on)
    markMenu.hover = true
  }, markMenu.id ? 0 : 350)
}
export function keepMarkMenu(): void {
  if (markMenu.hover) clearTimeout(markHoverTimer)
}
export function leaveMarkMenu(): void {
  clearTimeout(markHoverTimer)
  if (!markMenu.hover) return
  markHoverTimer = setTimeout(() => {
    if (markMenu.hover) markMenu.id = null
  }, 200)
}
/** The sheet that sets a status and note: from a right-click, or the popup's pencil. */
export function openMarkDialog(on: MarkOn, id: string): void {
  markMenu.id = null
  state.markDialog = { on, id }
}

/** A name typed over a conversation's own. The list is pushed; this sets it at once. */
export async function renameConversation(sessionId: string, title: string): Promise<boolean> {
  const name = title.replace(/\s+/g, ' ').trim()
  if (!name) return false
  const r = await guard(() => client.call('agent.rename', { sessionId, title: name }))
  if (!r) return false
  if (!r.ok) {
    toast('error', r.reason)
    return false
  }
  for (const c of [...state.agents, ...state.keptAgents]) {
    if (c.id === sessionId) {
      c.title = name.slice(0, 80).trimEnd()
      c.naming = false
    }
  }
  return true
}

export async function restoreConversation(sessionId: string): Promise<void> {
  const r = await guard(() => client.call('agent.restore', { sessionId }))
  if (r) toast('ok', quoted(sessionId) + ' is back in the list')
}

/* ── the transcript, and what is being written into it ─────────────────── */

/** Fetched once per conversation; live events keep it current after that. */
const transcriptLoading = new Set<string>()

/**
 * §3.3 — the thread as the journal has it, whole.
 *
 * Idempotent and cheap to call from a watcher: a conversation already loaded
 * is left alone, because the events arriving since are already being appended.
 */
export async function loadTranscript(sessionId: string): Promise<void> {
  if (state.transcripts[sessionId] || transcriptLoading.has(sessionId)) return
  transcriptLoading.add(sessionId)
  try {
    const events = await guard(() => client.call('agent.transcript', { sessionId }))
    // Only if nothing arrived while the call was in flight — an event pushed
    // in the meantime went into `state.events` and would be lost by an
    // assignment that overwrote it. Merging by id keeps both.
    if (events) {
      const seen = new Set(events.map((e) => e.id))
      const live = state.events.filter(
        (e) => e.actor.kind === 'agent' && e.actor.sessionId === sessionId && !seen.has(e.id),
      )
      state.transcripts[sessionId] = [...events, ...live]
    }
  } finally {
    transcriptLoading.delete(sessionId)
  }
}

/** What the transcript is derived from, for a thread that may not be loaded. */
export function transcriptOf(sessionId: string): CockpitEvent[] {
  return state.transcripts[sessionId] ?? []
}

/**
 * Which draft the composer is currently showing.
 *
 * A thread has its own; a scope with no thread open has one for the question
 * that will start one. They are different boxes and always were — the window
 * simply had a single string behind both.
 */
export function draftKey(scope: AgentScope | null, sessionId?: string | null): string {
  if (sessionId) return 'thread:' + sessionId
  return scope ? 'new:' + scopeKey(scope) : 'new:none'
}

export const activeDraftKey = computed(() =>
  draftKey(activeAgentScope.value, openThreadFor(activeAgentScope.value)?.id ?? null),
)

/** The box itself, wherever the window happens to be pointing. */
export const agentDraft = computed<string>({
  get: () => state.drafts[activeDraftKey.value] ?? '',
  set: (v) => {
    state.drafts[activeDraftKey.value] = v
  },
})

/* ── looking at an attachment properly ───────────────────────────────────
 *
 * A 72-pixel tile says *that* a screenshot or 155 lines are attached; it does
 * not let anyone read the error message in either. The tile is an index, the
 * viewer is where it is actually looked at — and one viewer for every kind,
 * so ← and → walk the whole message rather than stopping at the first thing
 * that is not a picture.
 */

export type ViewItem =
  | {
      kind: 'image'
      name: string
      src: string
      /** Set when this picture is still in the composer, which makes it one to draw on. */
      ink?: Ink
    }
  | {
      kind: 'text'
      name: string
      /** `155 lines`, `113.8 MB` — what the tile already said, said again. */
      meta: string
      /** `undefined` while the bytes are on their way, `null` when they are
       *  not text at all — a disk image is worth a tile, not a page of mojibake. */
      text: string | null | undefined
      /** Set when this is a paste still in the composer, which makes it editable. */
      draftId?: string
    }

export interface AttachmentView {
  /** Everything attached beside it, in the order of the tiles. */
  items: ViewItem[]
  at: number
}

/* ── the agent's screenshots ──────────────────────────────────────────── */

/**
 * Screenshots an agent took, by id, as data URLs: `undefined` while asked for,
 * `null` once the core has said it no longer has it. Kept for the window's
 * life; a turn's pictures are read again every time its thread is opened.
 */
const shots = reactive(new Map<string, string | null | undefined>())

export function shotSrc(sessionId: string, id: string): string | null | undefined {
  if (!shots.has(id)) {
    shots.set(id, undefined)
    client
      .call('browser.shot', { sessionId, id })
      // Kept as JPEG or PNG (core browser.ts); the bytes say which.
      .then((b) => shots.set(id, b ? 'data:image/' + (b.startsWith('/9j/') ? 'jpeg' : 'png') + ';base64,' + b : null))
      .catch(() => shots.delete(id))
  }
  return shots.get(id)
}

/** Screenshots in the one viewer, ← and → between them. */
export function viewImages(items: { name: string; src: string }[], at: number): void {
  viewAttachments(items.map((i) => ({ kind: 'image' as const, ...i })), at)
}

function viewAttachments(items: ViewItem[], at: number): void {
  if (!items.length || at < 0) return
  state.pendingView = { items, at }
}

/** Wraps, because two attachments are a thing you flick between. */
export function stepAttachment(by: number): void {
  const v = state.pendingView
  if (!v || v.items.length < 2) return
  v.at = (v.at + by + v.items.length) % v.items.length
}

/** Past this, a text file is a thing to open in an editor, not in a sheet. */
const MAX_PREVIEW = 2 * 1024 * 1024

/** Rounded the way a person reads a file size. */
function sizeOf(n: number): string {
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB'
  return (n / (1024 * 1024)).toFixed(1) + ' MB'
}

function linesOf(text: string): string {
  const n = text.replace(/\n$/, '').split('\n').length
  return n + (n === 1 ? ' line' : ' lines')
}

/**
 * The bytes as text, or `null` if they are not.
 *
 * Judged on the bytes rather than the media type: Chromium reports a `.ts` or
 * a `.log` dropped from Finder as nothing at all, and a NUL or an invalid
 * UTF-8 sequence says "binary" far more reliably than an extension does.
 */
export function asText(b64: string, bytes: number): string | null {
  if (bytes > MAX_PREVIEW) return null
  try {
    const raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    if (raw.subarray(0, 8192).includes(0)) return null
    return new TextDecoder('utf-8', { fatal: true }).decode(raw)
  } catch {
    return null
  }
}

/** A tile in the composer, opened among the others beside it. */
export function openDraftFiles(at: DraftFile): void {
  const files = agentFiles.value
  viewAttachments(
    files.map((f): ViewItem => {
      if (f.mediaType.startsWith('image/')) {
        // The picture as it was attached, under the marks it carries: what was
        // drawn last time is still marks, not pixels.
        const from = f.drawn?.from ?? f
        return {
          kind: 'image',
          name: f.name,
          src: 'data:' + from.mediaType + ';base64,' + from.data,
          ink: inkOf(f.id, from.mediaType, f.drawn?.marks ?? []),
        }
      }
      if (f.pasted) {
        return {
          kind: 'text',
          name: f.name,
          meta: linesOf(f.text ?? ''),
          text: f.text ?? '',
          // A paste can be trimmed before it goes; a reference cannot. It is
          // sent as "what you said", and an edited one would say so falsely.
          ...(f.quoted ? {} : { draftId: f.id }),
        }
      }
      const text = asText(f.data, f.bytes)
      return {
        kind: 'text',
        name: f.name,
        meta: text === null ? sizeOf(f.bytes) : linesOf(text) + ' · ' + sizeOf(f.bytes),
        text,
      }
    }),
    files.findIndex((f) => f.id === at.id),
  )
}

/**
 * A paste edited in the viewer, before it has been sent.
 *
 * The tile and the bytes the core will be handed change together, so what is
 * read in the sheet is exactly what the engine will read at the tag.
 */
export function editDraftText(id: string, text: string): void {
  const bytes = new TextEncoder().encode(text)
  agentFiles.value = agentFiles.value.map((f) =>
    f.id === id ? { ...f, text, bytes: bytes.length, data: base64(bytes.buffer) } : f,
  )
  // The sheet's text too, not only its caption: the caption changing re-renders
  // the sheet, and a sheet still bound to the old text puts it back mid-typing.
  const item = state.pendingView?.items.find((i) => i.kind === 'text' && i.draftId === id)
  if (item?.kind === 'text') {
    item.text = text
    item.meta = linesOf(text)
  }
}

/**
 * Every way out of the viewer, and what was drawn is kept: like a paste
 * trimmed in it, a drawing is part of the message as soon as it is made. All
 * of them, since ← and → may have led through several pictures.
 */
export function closeView(): void {
  const view = state.pendingView
  state.pendingView = null
  for (const item of view?.items ?? []) {
    if (item.kind === 'image' && item.ink && inkDirty(item.ink)) void keepDrawing(item.src, item.ink)
  }
}

/**
 * A drawing, put into the picture the composer will send.
 *
 * The original is kept beside it, so opening it again finds marks that can
 * still be undone, and one with every mark taken off is the original itself
 * rather than a copy of it.
 *
 * The marks are the file's at once and its bytes a moment later; sending waits
 * for them, see `filesPending`.
 */
async function keepDrawing(src: string, ink: Ink): Promise<void> {
  // Found again by id, in the box it was opened from: the window may be
  // pointing at another thread by the time the bytes are there.
  const key = activeDraftKey.value
  const mine = (): DraftFile | undefined => state.attachments[key]?.find((f) => f.id === ink.draftId)
  const file = mine()
  if (!file) return
  const from = toRaw(file.drawn?.from) ?? { name: file.name, mediaType: file.mediaType, bytes: file.bytes, data: file.data }
  const marks = toRaw(inkMarks(ink))
  // Which save this is: one still being written must not land over a later one.
  const mark = (file.baking = Symbol())
  const settle = (to: Partial<DraftFile>): void => {
    const f = mine()
    if (f?.baking === mark) Object.assign(f, to, { baking: undefined })
  }
  if (!marks.length) return settle({ ...from, drawn: undefined })
  const before = file.drawn
  file.drawn = { from, marks }
  try {
    const { blob, mediaType } = await bake(src, ink.mediaType, marks)
    settle({
      // A GIF drawn on comes back as a PNG, and its name says so.
      name: mediaType === from.mediaType ? from.name : from.name.replace(/\.[^.]+$/, '') + '.png',
      mediaType,
      bytes: blob.size,
      data: base64(await blob.arrayBuffer()),
    })
  } catch (e) {
    settle({ drawn: before })
    toast('error', 'Could not draw on ' + from.name, { lines: [e instanceof Error ? e.message : String(e)] })
  }
}

/** Which open this is, so a slow fetch cannot land in a later viewer. */
let opened = 0

/**
 * A tile in the thread, opened among the rest of its turn.
 *
 * The viewer opens at once and each item fills in as its bytes arrive: they
 * are fetched on the click, not with the tile, because nobody reads most of
 * what they ever attached a second time.
 */
export function openSentFiles(files: Attachment[], at: Attachment): void {
  const mine = ++opened
  viewAttachments(
    files.map((f): ViewItem =>
      f.image
        ? { kind: 'image', name: f.name, src: attachmentSrc(f.path) }
        : { kind: 'text', name: f.name, meta: sizeOf(f.bytes), text: undefined },
    ),
    files.findIndex((f) => f.id === at.id),
  )
  files.forEach((f, i) => void fill(f, i))

  async function fill(f: Attachment, i: number): Promise<void> {
    if (f.image) {
      await loadAttachment(f)
      const item = mine === opened ? state.pendingView?.items[i] : undefined
      if (item?.kind === 'image') item.src = attachmentSrc(f.path)
      return
    }
    let text: string | null = f.pasted ? fetchedText[f.path] || null : null
    if (text === null && f.bytes <= MAX_PREVIEW) {
      try {
        const b64 = await client.call('agent.attachment', { path: f.path })
        text = b64 ? asText(b64, f.bytes) : null
      } catch {
        text = null
      }
    }
    // Closed, or replaced by another, while the bytes were on their way.
    const item = mine === opened ? state.pendingView?.items[i] : undefined
    if (item?.kind !== 'text') return
    item.text = text
    if (text !== null) item.meta = linesOf(text) + ' · ' + sizeOf(f.bytes)
  }
}

/* ── what is attached to the turn being written ────────────────────────────
 *
 * A screenshot of the bug is the shortest way to describe the bug, and until
 * now the only way to get one into a conversation was to save it somewhere and
 * type the path. Three of the four ways a person actually moves an image —
 * ⌘V out of the clipboard, a drag from the desktop, the `+` — ended in
 * nothing happening at all.
 */

/** One file held in the composer, before any of it has left the window. */
export interface DraftFile {
  id: string
  name: string
  /**
   * What the prompt calls it: `#sidebar-reference`.
   *
   * Assigned here, at the moment it is attached, because this is where the
   * token that names it gets typed into the box. See [[anchors]] in shared for
   * why a turn needs one at all.
   */
  handle: string
  mediaType: string
  bytes: number
  /** Base64, no `data:` prefix — the form the core is handed. */
  data: string
  /** Text folded out of the box on paste; see `attachText`. */
  pasted?: boolean
  /** The pasted text itself, kept decoded so the tile can quote it. */
  text?: string
  /** A passage of the thread, referred to; see `attachText`. Beside `pasted`. */
  quoted?: QuoteSource
  /** A tagged conversation whose summary is still being written; see `attachConversation`. */
  pending?: boolean
  /** How a command's run ended, for a `terminal` one; see `terminalRan`. */
  exit?: number
  /** A picked element's screenshot id in the browser (`quoted: 'element'`). */
  shot?: string
  /** A picked element's picture as a data URL, for its chip and tile. */
  preview?: string
  /** Drawn on in the viewer: the picture as it was, and the marks now in `data`. */
  drawn?: { from: Pick<DraftFile, 'name' | 'mediaType' | 'bytes' | 'data'>; marks: Mark[] }
  /** Set while `data` is being redrawn with those marks; see `keepDrawing`. */
  baking?: symbol
}

/** What a reference from outside the thread brings besides its text: its name, its chip's word, a picture. */
export interface ReferExtra {
  name?: string
  handle?: string
  shot?: string
  preview?: string
}

/** What the thumbnail's `src` is. Built here so nothing has to be revoked. */
export function dataUrl(f: DraftFile): string {
  return 'data:' + f.mediaType + ';base64,' + f.data
}

/* ── attachments already sent, fetched back for the window ─────────────────
 *
 * Kept here rather than inside the component that draws one, for two reasons:
 * the same file shown in two places is fetched once, and the viewer can be
 * handed a whole turn's pictures without every tile having to hand its own
 * bytes upward.
 */
const fetched = reactive<Record<string, string>>({})
/** Pasted text that has already been sent, decoded, by path. */
const fetchedText = reactive<Record<string, string>>({})

/** The text of a sent paste, or '' while it is not here yet. */
export function attachmentText(path: string): string {
  return fetchedText[path] ?? ''
}

/** The data URL for a sent attachment, or '' while it is not here yet. */
export function attachmentSrc(path: string): string {
  return fetched[path] ?? ''
}

export async function loadAttachment(file: Attachment): Promise<void> {
  if (file.pasted) {
    if (fetchedText[file.path]) return
  } else if (!file.image || fetched[file.path]) return
  // `client.call` refuses outright while the socket is down, so this is asked
  // again on every reconnect rather than once on mount.
  if (state.connection !== 'connected' && state.connection !== 'outdated') return
  try {
    const b64 = await client.call('agent.attachment', { path: file.path })
    // An attachment whose bytes are gone stays absent, and the tile falls back
    // to its name: a broken image icon is worse than a filename. Quietly — a
    // toast per thumbnail would turn one dropped socket into eight banners.
    if (b64 && file.pasted) fetchedText[file.path] = fromBase64(b64)
    else if (b64) fetched[file.path] = 'data:' + file.mediaType + ';base64,' + b64
  } catch {
    /* the next connection will ask again */
  }
}

export const agentFiles = computed<DraftFile[]>({
  get: () => state.attachments[activeDraftKey.value] ?? [],
  set: (v) => {
    if (v.length) state.attachments[activeDraftKey.value] = v
    else delete state.attachments[activeDraftKey.value]
  },
})

/** The four the engine can be shown; everything else it is told where to find. */
const INLINE_IMAGE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

/**
 * What the model actually looks at.
 *
 * Anything wider or taller than this is resampled by the API on the way in, so
 * sending a 5120-pixel Retina screenshot buys no detail whatsoever — it buys a
 * four-megabyte round trip through the socket and the disk. Downscaling here
 * is the one place it costs nothing.
 */
const MAX_EDGE = 1568
/** Below this, resampling is a re-encode that can only lose. */
const SKIP_UNDER = 512 * 1024

async function shrink(file: File): Promise<Blob> {
  if (file.size < SKIP_UNDER || file.type === 'image/gif') return file
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    await new Promise<void>((ok, no) => {
      img.onload = () => ok()
      img.onerror = () => no(new Error('not readable as an image'))
      img.src = url
    })
    const edge = Math.max(img.naturalWidth, img.naturalHeight)
    if (!edge || edge <= MAX_EDGE) return file
    const k = MAX_EDGE / edge
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(img.naturalWidth * k)
    canvas.height = Math.round(img.naturalHeight * k)
    const ctx = canvas.getContext('2d')
    if (!ctx) return file
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    const out = await new Promise<Blob | null>((r) =>
      canvas.toBlob(r, file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png', 0.92),
    )
    // Only if it actually helped: a flat PNG screenshot can re-encode larger
    // than it started, and sending the bigger of the two would be absurd.
    return out && out.size < file.size ? out : file
  } catch {
    // Unreadable as an image is not a reason to drop the file — it goes as a
    // file, and the engine reads it off disk.
    return file
  } finally {
    URL.revokeObjectURL(url)
  }
}

function base64(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf)
  let s = ''
  // In chunks: `apply` on a 24-megabyte array overflows the argument stack,
  // which fails as a RangeError halfway through a paste rather than as
  // anything a person could act on.
  for (let i = 0; i < b.length; i += 0x8000) {
    s += String.fromCharCode(...b.subarray(i, i + 0x8000))
  }
  return btoa(s)
}

/** One file per call, so one unreadable file cannot lose the rest of a drop. */
async function readFile(file: File, taken: Set<string>): Promise<DraftFile | null> {
  try {
    const type = file.type || 'application/octet-stream'
    const blob = INLINE_IMAGE.has(type) ? await shrink(file) : file
    // A pasted screenshot arrives as `image.png`, every time, so it is named
    // after the handle instead — `shot`, `shot-2`, `shot-3`. Short, because
    // the name is the word you write in the middle of a sentence.
    const pasted = !file.name
    const handle = handleFor(pasted ? 'shot' : file.name, taken)
    taken.add(handle)
    return {
      id: 'df_' + Math.random().toString(36).slice(2, 10),
      name: pasted ? handle + '.png' : file.name,
      handle,
      mediaType: type,
      bytes: blob.size,
      data: base64(await blob.arrayBuffer()),
    }
  } catch {
    return null
  }
}

function fromBase64(b64: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)))
}

/**
 * When a paste stops being words in a sentence and becomes a thing the
 * sentence points at.
 *
 * A stack trace, a component, a log: past a dozen lines the box turns into a
 * scroll region with the actual question lost somewhere above or below it,
 * and the indentation the textarea wraps is not the indentation that was
 * copied. A couple of lines stay inline — they read as part of the sentence.
 */
export function isLongPaste(text: string): boolean {
  return text.length >= 1000 || text.split('\n').length > 12
}

/**
 * Text, folded into an attachment that is written back where its tag stands.
 *
 * The same door as a screenshot: a handle (`paste`, `paste-2`), a tile over
 * the box, a chip at the caret. Only the delivery differs — the core expands
 * it into the message rather than inlining an image or naming a path.
 *
 * With `quoted` it is a reference instead: a passage selected in the thread,
 * however short — three words picked out of an answer are still "this, here",
 * and the chip is what lets the sentence point at them. It answers to `ref`,
 * and the engine is told whose words they were rather than handed them as new.
 */
export function attachText(text: string, quoted?: QuoteSource, extra: ReferExtra = {}): DraftFile | null {
  if (agentFiles.value.length >= MAX_FILES) {
    toast('error', MAX_FILES + ' files is the limit for one turn')
    return null
  }
  const handle = handleFor(extra.handle || (quoted ? 'ref' : 'paste'), agentFiles.value.map((f) => f.handle))
  const bytes = new TextEncoder().encode(text)
  const f: DraftFile = {
    id: 'df_' + Math.random().toString(36).slice(2, 10),
    name: extra.name || handle + '.txt',
    handle,
    mediaType: 'text/plain',
    bytes: bytes.length,
    data: base64(bytes.buffer),
    pasted: true,
    text,
    ...(quoted ? { quoted } : {}),
    ...(extra.shot ? { shot: extra.shot } : {}),
    ...(extra.preview ? { preview: extra.preview } : {}),
  }
  agentFiles.value = [...agentFiles.value, f]
  return f
}

/** The project a conversation belongs to, from where it ran or what it was aimed at. */
export function projectOfConversation(c: Conversation): string | null {
  for (const id of c.workspaceIds) {
    const w = state.workspaces.find((x) => x.id === id)
    if (w) return w.projectId
  }
  if (c.scope.kind === 'project') return c.scope.projectId
  if (c.scope.kind === 'topic') {
    const topicId = c.scope.topicId
    return state.topics.find((t) => t.id === topicId)?.projectId ?? null
  }
  return null
}

/**
 * Another conversation of the project, tagged into this message.
 *
 * On the reference's rails — a tile over the box, a chip in the sentence, read
 * only — because it is the same act aimed further away: "this, here" about
 * something already said, only said in another thread. What travels is a
 * summary the core writes, never the transcript.
 *
 * The tile and its chip are there at once and the summary lands in them a few
 * seconds later: the chip has to go in where the sentence is *now*, not where
 * the caret has wandered to by the time a model has finished reading. Sending
 * waits for it — see `filesPending`.
 */
export function attachConversation(c: Conversation): DraftFile | null {
  if (agentFiles.value.length >= MAX_FILES) {
    toast('error', MAX_FILES + ' files is the limit for one turn')
    return null
  }
  const key = activeDraftKey.value
  const title = c.title || 'untitled'
  // Its first three words: the chip is read inside a sentence, and the tile says the whole title.
  const handle = handleFor(title.split(/\s+/).slice(0, 3).join(' '), agentFiles.value.map((f) => f.handle))
  const id = 'df_' + Math.random().toString(36).slice(2, 10)
  agentFiles.value = [
    ...agentFiles.value,
    { id, name: title, handle, mediaType: 'text/plain', bytes: 0, data: '', pasted: true, text: '', quoted: 'conversation', pending: true },
  ]
  // Found again by id, in the box it was put in: the window may be pointing at
  // another thread by the time this lands, and the tile may have been removed.
  const mine = (): DraftFile | undefined => state.attachments[key]?.find((f) => f.id === id)
  const drop = (): void => {
    const rest = (state.attachments[key] ?? []).filter((f) => f.id !== id)
    if (rest.length) state.attachments[key] = rest
    else delete state.attachments[key]
  }
  void client
    .call('agent.summary', { sessionId: c.id })
    .then((r) => {
      const f = mine()
      if (!f) return
      if (!r) {
        drop()
        toast('error', 'Nothing to summarise in “' + title + '” yet')
        return
      }
      const bytes = new TextEncoder().encode(r.summary)
      f.text = r.summary
      f.bytes = bytes.length
      f.data = base64(bytes.buffer)
      f.pending = false
    })
    .catch((e: unknown) => {
      if (!mine()) return
      drop()
      toast('error', 'Could not summarise “' + title + '” — ' + (e instanceof Error ? e.message : String(e)))
    })
  return agentFiles.value.find((f) => f.id === id) ?? null
}

/**
 * A ticket of the project's tracker, pointed at with `@`.
 *
 * On a tagged conversation's rails: the tile and its chip go in at once, and
 * the ticket, as the agent's `ticket_read` would read it, lands a moment
 * later. Read now rather than at send: the tile's tooltip is what was read.
 */
export function attachTicket(projectId: string, key: string): DraftFile | null {
  if (agentFiles.value.length >= MAX_FILES) {
    toast('error', MAX_FILES + ' files is the limit for one turn')
    return null
  }
  const box = activeDraftKey.value
  const handle = handleFor(key, agentFiles.value.map((f) => f.handle))
  const id = 'df_' + Math.random().toString(36).slice(2, 10)
  agentFiles.value = [
    ...agentFiles.value,
    { id, name: key, handle, mediaType: 'text/plain', bytes: 0, data: '', pasted: true, text: '', quoted: 'ticket', pending: true },
  ]
  const mine = (): DraftFile | undefined => state.attachments[box]?.find((f) => f.id === id)
  const drop = (why: string): void => {
    if (!mine()) return
    const rest = (state.attachments[box] ?? []).filter((f) => f.id !== id)
    if (rest.length) state.attachments[box] = rest
    else delete state.attachments[box]
    toast('error', 'Could not read ' + key, { lines: [why] })
  }
  void client
    .call('tickets.get', { projectId, key })
    .then((r) => {
      const f = mine()
      if (!f) return
      if (!r.ticket || !r.text) return drop(r.error ?? 'This service is older than the window.')
      ticketDetails[r.ticket.key] = { at: Date.now(), ticket: r.ticket }
      const bytes = new TextEncoder().encode(r.text)
      f.text = r.text
      f.bytes = bytes.length
      f.data = base64(bytes.buffer)
      f.pending = false
    })
    .catch((e: unknown) => drop(e instanceof Error ? e.message : String(e)))
  return agentFiles.value.find((f) => f.id === id) ?? null
}

/**
 * Tickets read lately, for the `@` list: a topic's sub-tickets and linked
 * tickets are only in the whole ticket. Read once when the list first wants
 * them and again after a few minutes, never on every keystroke.
 */
export const ticketDetails = reactive<Record<string, { at: number; ticket: TicketDetail }>>({})
const ticketAsked = new Map<string, number>()
export function wantTicket(projectId: string, key: string): void {
  const now = Date.now()
  const had = ticketDetails[key]
  if (had && now - had.at < 3 * 60_000) return
  if (now - (ticketAsked.get(key) ?? 0) < 30_000) return
  ticketAsked.set(key, now)
  void client
    .call('tickets.get', { projectId, key })
    .then((r) => {
      if (r.ticket) ticketDetails[key] = { at: Date.now(), ticket: r.ticket }
    })
    .catch(() => {})
}

/** Something attached is not ready to go: a tagged conversation still being summarised, a drawing being written. */
export const filesPending = computed(() => agentFiles.value.some((f) => f.pending || f.baking))

/** Twelve is the core's ceiling; refusing here says so before the socket does. */
const MAX_FILES = 12

/**
 * Pasted, dropped or picked — one door, so all three behave identically.
 *
 * Returns what it actually attached, because the caller is the box the caret
 * is in and the token naming each file has to go in at that caret.
 */
export async function attachFiles(list: Iterable<File>): Promise<DraftFile[]> {
  const incoming = [...list]
  if (!incoming.length) return []
  // Sequential rather than `Promise.all`: each handle has to see the ones
  // chosen before it, or pasting two screenshots at once names them both
  // `shot` and the prompt can only point at one of them.
  const taken = new Set(agentFiles.value.map((f) => f.handle))
  const out: DraftFile[] = []
  const kept: DraftFile[] = []
  let failed = 0
  let over = 0
  for (const file of incoming) {
    const f = await readFile(file, taken)
    if (!f) {
      failed++
      continue
    }
    // The same picture or file again, byte for byte, is the one already
    // attached, pointed at once more: one attachment, as many chips as the
    // sentence wants. It leaves only when the last of its chips does.
    const same = [...agentFiles.value, ...kept].find((x) => x.mediaType === f.mediaType && x.data === f.data && !x.pasted)
    if (same) {
      taken.delete(f.handle)
      out.push(same)
      continue
    }
    if (agentFiles.value.length + kept.length >= MAX_FILES) {
      over++
      continue
    }
    kept.push(f)
    out.push(f)
  }
  if (failed) toast('warn', 'some of those could not be read')
  if (over) toast(kept.length ? 'warn' : 'error', MAX_FILES + ' files is the limit for one turn')
  if (kept.length) agentFiles.value = [...agentFiles.value, ...kept]
  return out
}

/**
 * The file goes, and so does every `#handle` that pointed at it.
 *
 * Leaving them would be harmless — an anchor naming nothing is just text
 * again — but it would also be litter in a sentence the person is still
 * writing, and they did not type it.
 */
export function detachFile(id: string): void {
  const gone = agentFiles.value.find((f) => f.id === id)
  agentFiles.value = agentFiles.value.filter((f) => f.id !== id)
  if (!gone) return
  const draft = agentDraft.value
  const next = splitPrompt(draft, [gone.handle])
    .map((p) => (p.kind === 'text' ? p.text : ''))
    .join('')
    // The blank the chip was drawn on goes with it — four non-breaking spaces
    // left in the middle of a sentence are litter the person did not type.
    .replace(/[ \t\u00a0]{2,}/g, ' ')
  if (next !== draft) agentDraft.value = next
}

/** Which of the attached files the prompt actually points at, by handle. */
export const placedHandles = computed<Set<string>>(
  () => new Set(anchorsIn(agentDraft.value, agentFiles.value.map((f) => f.handle))),
)

/** What crosses the socket: the same files, without the window's own id. */
function wire(files: DraftFile[]): AttachmentInput[] {
  return files.map((f) => ({
    name: f.name,
    handle: f.handle,
    mediaType: f.mediaType,
    data: f.data,
    ...(f.pasted ? { pasted: true } : {}),
    ...(f.pasted && f.quoted ? { quoted: f.quoted } : {}),
    ...(f.pasted && f.quoted === 'element' && f.shot ? { shot: f.shot } : {}),
  }))
}

/** Having it on screen is having read it; there is no second "mark as read". */
export function markThreadRead(c: Conversation): void {
  if (isBusy(c)) return
  const at = lastActivityAt(c)
  if (!threads.unread[c.id] && (threads.read[c.id] ?? 0) >= at) return
  threads.read[c.id] = at
  delete threads.unread[c.id]
  saveThreads()
}

/**
 * The thread a row could be put back to unread on: the one opening the row
 * brings up, once it has answered and been read. That one and no other — the
 * mark is cleared by showing the thread, so it has to sit on the thread the
 * row shows, or the row would stay lit with nothing on it left to read.
 */
export function readThreadOn(scope: AgentScope): Conversation | null {
  const c = openThreadFor(scope)
  if (!c || c.hiddenAt !== null || isBusy(c) || attentionOf(c) !== 'none') return null
  return c
}

/**
 * The way back from "having it on screen is having read it": the answer was
 * seen, and is not dealt with. It lights everything an unread answer lights,
 * and goes out the same way — the next time the thread is brought up.
 */
export function markThreadUnread(c: Conversation): void {
  threads.unread[c.id] = true
  saveThreads()
}


/**
 * §12 — "La liste centrale liste des workspaces, groupés par topic quand une
 * topic existe." A bare workspace and a group of three sit side by side; the
 * grouping is never forced.
 */
export interface ListGroup {
  topicId: string | null
  /** §4 — a group of repositories: its own workspace's id. Never set beside `topicId`. */
  groupId: string | null
  title: string | null
  topic: Topic | null
  workspaces: Workspace[]
}

export const workspaceGroups = computed<ListGroup[]>(() => {
  const groups: ListGroup[] = []
  const loose: Workspace[] = []
  const byTopic = new Map<string, Workspace[]>()

  for (const w of projectWorkspaces.value) {
    if (w.kind === 'group') continue
    if (w.topicId) {
      const arr = byTopic.get(w.topicId) ?? []
      arr.push(w)
      byTopic.set(w.topicId, arr)
    } else {
      loose.push(w)
    }
  }

  for (const [fid, ws] of byTopic) {
    const topic = state.topics.find((f) => f.id === fid) ?? null
    groups.push({ topicId: fid, groupId: null, title: topic?.name ?? ws[0]?.name ?? '', topic, workspaces: ws })
  }
  groups.sort((a, b) => (a.title ?? '').localeCompare(b.title ?? ''))

  // §4 — under the topics, the repositories themselves: in their groups, by
  // name, then the ones in no group. Topics come and go; these stay.
  const byGroup = new Map<string, Workspace[]>()
  const ungrouped: Workspace[] = []
  for (const w of loose) {
    const g = w.groupId ? state.workspaces.find((x) => x.id === w.groupId) : null
    if (g && isRepoGroup(g)) byGroup.set(g.id, [...(byGroup.get(g.id) ?? []), w])
    else ungrouped.push(w)
  }
  const named = [...byGroup].map(([gid, ws]) => ({
    topicId: null,
    groupId: gid,
    title: state.workspaces.find((x) => x.id === gid)?.name ?? '',
    topic: null,
    workspaces: ws,
  }))
  named.sort((a, b) => a.title.localeCompare(b.title))
  groups.push(...named)

  if (ungrouped.length) groups.push({ topicId: null, groupId: null, title: null, topic: null, workspaces: ungrouped })
  return groups
})

/**
 * A row's name with the project's own name taken off the front: in a project
 * called Cashplannr, `cashplannr-frontend` is `frontend`. For the places with
 * room for one word (the list's strip), where the shared prefix is exactly the
 * part that says nothing.
 *
 * Only a whole leading word goes, and only when something is left: `vault`
 * stays `vault`, and a repository named for its project keeps its name.
 */
export function shortName(name: string, projectName: string | undefined): string {
  const prefix = (projectName ?? '').trim().toLowerCase().replace(/\s+/g, '-')
  if (!prefix) return name
  const rest = name.slice(prefix.length)
  if (name.toLowerCase().startsWith(prefix) && /^[-_. ]+./.test(rest)) return rest.replace(/^[-_. ]+/, '')
  return name
}

/** Two letters for a name: its first two words' initials, or its first two letters. */
export function monogram(name: string): string {
  const parts = name.split(/[\s\-_.]+/).filter(Boolean)
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase()
  return name.replace(/[\s\-_.]+/g, '').slice(0, 2).toUpperCase()
}

/** A project's tile, where its name has no room: the letters it was given, else two from its name. */
export function projectMark(p: Project): string {
  return p.settings.mark ?? monogram(p.name)
}

/**
 * A repository where its name has no room — the repository menu at the tool
 * strip's narrowest: the letters it was given in the project's settings, else
 * two of its own, taken after the project's prefix — every repository of
 * Cashplannr starts "cashplannr-", and "CA" on all of them would say nothing.
 * Three letters when two of `among` would otherwise read the same.
 */
export function repoMark(w: Workspace, among: Workspace[] = []): string {
  const given = state.projects.find((p) => p.id === w.projectId)?.settings.repoMarks?.[w.repoName]
  // Repository initials are always lowercase, whatever was typed or saved.
  return given?.toLowerCase() || derivedRepoMark(w, among)
}

/** The letters `repoMark` falls back to — what the settings show as the placeholder. */
export function derivedRepoMark(w: Workspace, among: Workspace[] = []): string {
  const proj = state.projects.find((p) => p.id === w.projectId)
  const rest = (x: Workspace) => shortName(x.repoName, proj?.name)
  const two = monogram(rest(w))
  const clash = among.some((x) => x.id !== w.id && x.repoName !== w.repoName && monogram(rest(x)) === two)
  return (clash ? rest(w).replace(/[\s\-_.]+/g, '').slice(0, 3) : two).toLowerCase()
}

/** The topic standing selected, with the rows it spans — null unless one is. */
export const selectedTopicGroup = computed<ListGroup | null>(() => {
  const id = selectedTopicId.value
  return id ? (workspaceGroups.value.find((g) => g.topicId === id) ?? null) : null
})

/** Switched off for this repository, or by its project (features.ts). */
export function isOff(w: Workspace | null | undefined, f: RepoFeature): boolean {
  return !!w?.off?.includes(f)
}

/** A repository whose git is not shown: what `w.repo` alone used to answer. */
export function gitOff(w: Workspace | null | undefined): boolean {
  return isOff(w, 'git')
}

/** §5 — asking whether a capability exists is how the UI decides to render
 *  anything at all. Absent means the control is not drawn (§3.9). */
export function has(w: Workspace | null, cap: string): boolean {
  return !!w?.capabilities.some((c) => c.id === cap)
}

/* ── Toasts ────────────────────────────────────────────────────────────── */

/** One verb beside the message — Undo, for something that can be. */
export type ToastAction = { label: string; run: () => void }

/**
 * Severity, and nothing else — it picks the colour and how long the message
 * lives. `ok` is not "it finished", it is "it finished and that is good news":
 * a copy, a stop, a queue are all successes and none of them is a green tick.
 * What those get instead is an `icon`.
 */
export type ToastKind = 'ok' | 'info' | 'warn' | 'error'

/**
 * The glyph, when the severity's own is not the honest one. It says what the
 * message is *about* while the kind goes on saying how it went, so a stopped
 * conversation reads as a stop rather than as an achievement.
 */
export type ToastIcon =
  | 'copy' | 'stop' | 'play' | 'clock' | 'restart' | 'server' | 'undo' | 'save' | 'discard'
  | 'reply' | 'approval' | 'fork'

export type ToastItem = {
  id: number
  kind: ToastKind
  /**
   * §8 — this card is watching a process, so its body is output rather than a
   * reason. It opens without being asked and it is given more room, because
   * what it holds is the thing you pressed the button to see.
   */
  stream?: boolean
  /** One line, and it should read as one: the whole of a routine message. */
  text: string
  /**
   * The long half — a log tail, an exit reason, the path that was not there.
   * Shown open under an error and folded away under anything else, because an
   * error is the one message worth making someone read.
   */
  detail?: string
  /**
   * §8 — short facts under the headline, always shown: one per server that
   * came up or went down, with where it listens. Unlike `detail` these are
   * the answer to "what just happened", not a reason to dig into.
   */
  lines?: string[]
  action?: ToastAction
  icon?: ToastIcon
  /**
   * `Date.now()` past which it leaves, or null for one that waits: an error,
   * or any toast the pointer is currently resting on.
   */
  expiresAt: number | null
  /** The span it was given, so hovering can hand back the whole of it. */
  life: number | null
}

/**
 * "conversation stopped" is read in the time it takes to appear, and every
 * second past that it is only in the way. Something offering a verb has to
 * outlast the moment you notice it and decide. An error is not on a clock at
 * all — see `lifeOf`.
 */
const TOAST_LIFE = { plain: 2500, withLines: 5000, warn: 6000, withAction: 8000 }

/** Four is already past what anyone reads at a glance. */
const MAX_TOASTS = 4

let toastSeq = 0

/**
 * A toast is a sentence, so it starts like one — but a great many of them
 * start with a name instead, and `api did not start` must never be rendered
 * `Api did not start`. So the first word is capitalised only once it is clear
 * it is a word: not a name this window knows, not a path or an identifier,
 * not already capital, not a number.
 *
 * Doing it here rather than at the sixty-odd call sites is what keeps the two
 * halves honest — the same strings are printed by the CLI, where lower case is
 * the house style, and they should not have to be written twice.
 */
function asSentence(text: string): string {
  const first = text.slice(0, 1)
  if (first !== first.toLowerCase() || first === first.toUpperCase()) return text
  // Not split on a dot: `cockpit.db` has to survive whole to be recognised
  // below as a name rather than a word.
  const word = text.split(/[\s,;:]/, 1)[0] ?? ''
  // A path, a package, a flag, an address — anything wearing punctuation in
  // the middle of it is a token being quoted, not a sentence beginning.
  if (/[./\\_@-]/.test(word)) return text
  const names = [
    ...state.projects.map((p) => p.name),
    ...state.workspaces.map((w) => w.name),
    ...state.topics.map((t) => t.name),
  ]
  if (names.some((n) => n.toLowerCase() === word.toLowerCase())) return text
  return first.toUpperCase() + text.slice(1)
}

function lifeOf(kind: ToastKind, action: ToastAction | undefined, lines = 0): number | null {
  // Everything else on screen is a note that something went as expected, and
  // is gone before you finish the sentence you were on. A failure is the one
  // thing that gets to interrupt, so it is also the one thing that stays put
  // until it has been looked at.
  if (kind === 'error') return null
  if (action) return TOAST_LIFE.withAction
  // It did happen, but not wholly, and the difference is worth a second look:
  // long enough to read twice, still short enough to leave by itself.
  if (kind === 'warn') return TOAST_LIFE.warn
  // A list takes longer to read than a sentence.
  return lines ? TOAST_LIFE.withLines : TOAST_LIFE.plain
}

export function toast(
  kind: ToastKind,
  text: string,
  extra?: ToastAction | {
    detail?: string
    lines?: string[]
    action?: ToastAction
    icon?: ToastIcon
    stream?: boolean
  },
): number {
  // Never an empty toast: an icon and a close button say only that something
  // went wrong somewhere.
  if (!text.trim()) text = kind === 'error' ? 'Something went wrong, with no message to show.' : text
  text = asSentence(text)
  // The third argument was an action long before it could carry detail, and
  // both spellings are worth keeping: `label` is what tells them apart.
  const opts = extra && 'label' in extra ? { action: extra } : (extra ?? {})
  let detail = opts.detail?.trim() || undefined
  const action = opts.action

  // A reason that arrived with its own line breaks already has a headline and
  // a body; it just needs to be read as two things rather than as one
  // paragraph crammed into a pill.
  if (!detail && text.includes('\n')) {
    const [first, ...rest] = text.split('\n')
    const body = rest.join('\n').trim()
    if (body && first!.trim()) {
      text = first!.trim()
      detail = body
    }
  }
  const lines = 'lines' in opts && opts.lines?.length ? opts.lines : undefined
  const life = lifeOf(kind, action, lines?.length)

  // The same failure twice over is one failure that happened twice. Stacking a
  // second copy underneath the first says nothing the first did not, so the
  // one already on screen is given its time back instead.
  const twin = opts.stream
    ? undefined
    : state.toasts.find(
        (t) => t.kind === kind && t.text === text && t.detail === detail &&
          (t.lines ?? []).join('\n') === (lines ?? []).join('\n'),
      )
  if (twin) {
    twin.action = action
    twin.life = life
    if (life !== null) twin.expiresAt = Date.now() + life
    return twin.id
  }

  const t: ToastItem = {
    id: ++toastSeq,
    kind,
    text,
    ...(detail ? { detail } : {}),
    ...(lines ? { lines } : {}),
    ...(action ? { action } : {}),
    ...(opts.icon ? { icon: opts.icon } : {}),
    ...(opts.stream ? { stream: true } : {}),
    life,
    expiresAt: life === null ? null : Date.now() + life,
  }
  state.toasts.push(t)
  // When the stack is full what goes is the least it can afford to lose: the
  // oldest routine note first, a warning only once there is nothing else, and
  // an error never — an error is the reason the stack exists.
  while (state.toasts.length > MAX_TOASTS) {
    let i = state.toasts.findIndex((x) => x.life !== null && x.kind !== 'warn')
    if (i === -1) i = state.toasts.findIndex((x) => x.life !== null)
    state.toasts.splice(i === -1 ? 0 : i, 1)
  }
  return t.id
}

export function dismissToast(id: number): void {
  const i = state.toasts.findIndex((t) => t.id === id)
  if (i !== -1) state.toasts.splice(i, 1)
}

export function dismissToasts(): void {
  state.toasts.length = 0
}

/**
 * Hovering holds a toast still. Leaving gives it its whole span back rather
 * than the remainder, so a message you started reading is not gone a quarter
 * of a second after the pointer slides off it.
 */
export function holdToast(id: number, held: boolean): void {
  const t = state.toasts.find((x) => x.id === id)
  if (!t || t.life === null) return
  t.expiresAt = held ? null : Date.now() + t.life
}

/**
 * Deadlines are read off the clock rather than handed to one `setTimeout` per
 * toast. A window that is not on screen has its timers slowed — which is how a
 * two-second message used to still be there a minute later — and the sweep on
 * `visibilitychange` clears whatever expired while nobody was looking.
 */
function sweepToasts(): void {
  const now = Date.now()
  for (let i = state.toasts.length - 1; i >= 0; i--) {
    const at = state.toasts[i]!.expiresAt
    if (at !== null && at <= now) state.toasts.splice(i, 1)
  }
}

window.setInterval(sweepToasts, 200)
document.addEventListener('visibilitychange', sweepToasts)
window.addEventListener('focus', sweepToasts)

export async function guard<T>(fn: () => Promise<T>, okMessage?: string): Promise<T | null> {
  try {
    const r = await fn()
    if (okMessage) toast('ok', okMessage)
    return r
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    // A call that left while the socket was down, or was cut off when it went
    // down, is the disconnection and nothing else. The banner is already
    // saying so, in a place that clears itself when the core comes back — a
    // toast on top of it names the same fact a second time and outlives it.
    if (message === 'core is not connected' || message === 'core disconnected') return null
    // The stack is the only part that ever says where, and it is exactly the
    // part a one-line toast used to throw away.
    // … except on a refusal from the core, where it only says who relayed it.
    const stack = e instanceof Error && !(e instanceof CoreError) ? e.stack : undefined
    const detail = stack && stack.trim() !== message.trim() ? stack : undefined
    toast('error', message, detail ? { detail } : undefined)
    return null
  }
}

/**
 * §13 rule 1 — the renderer never resolves a path itself: the host opens the
 * dialog, the core decides what the folder turns out to be. Electron has no
 * `window.prompt`, so the fallback exists only for the browser dev server.
 */
export async function pickFolder(opts: PickFolderOptions = {}): Promise<string | null> {
  // A core elsewhere: the native dialog would show this machine's disk, and
  // its paths mean nothing there. The core lists its own (FolderBrowser).
  if (remoteCore || !host?.pickFolder) {
    return new Promise((done) => {
      state.folderPick?.done(null)
      state.folderPick = { opts, done: (p) => ((state.folderPick = null), done(p)) }
    })
  }
  return host.pickFolder(opts)
}

/** How a repository on another machine is reached, as the Add sheet holds it. */
export interface RemoteConnInput {
  target: string
  port: number | null
  keyId?: string | null
  key?: string | null
}

/**
 * A folder of a machine reached over SSH, picked in the same browser as a
 * server core's folders: the core lists them over the connection.
 */
export function pickRemoteFolder(conn: RemoteConnInput, opts: PickFolderOptions = {}): Promise<string | null> {
  return new Promise((done) => {
    state.folderPick?.done(null)
    state.folderPick = {
      opts,
      on: conn.target,
      list: async (path) => {
        const r = await client.call('remote.browse', { ...conn, path: path ?? opts.defaultPath ?? '~' })
        if (!r.ok) return { path: path ?? '', asked: null, parent: null, dirs: [], places: [], error: r.reason }
        return { path: r.path, asked: null, parent: r.parent, dirs: r.dirs, places: [{ label: 'Home', path: r.home }], error: null }
      },
      done: (p) => ((state.folderPick = null), done(p)),
    }
  })
}

/** Adds a repository on another machine to a project, reached over SSH. */
export async function addRemoteRepo(input: RemoteConnInput & { projectId: string; name: string; path: string }): Promise<boolean> {
  const p = await guard(() => client.call('remote.add', input))
  if (!p) return false
  state.addRepoProjectId = null
  toast('ok', 'Added repository ' + input.name, { lines: [input.target + ':' + input.path] })
  await refreshProjects()
  const added = state.workspaces.find((w) => w.projectId === input.projectId && w.remote && w.name === input.name)
  if (added) selectWorkspace(added.id)
  return true
}

/** Its name, from the repository's menu. */
export async function updateRemoteRepo(projectId: string, id: string, patch: { name?: string }): Promise<boolean> {
  const p = await guard(() => client.call('remote.update', { projectId, id, ...patch }))
  if (!p) return false
  await refreshProjects()
  return true
}

/**
 * Open in IDE, in the file manager, in the browser. The core does it on its
 * own machine, which is this one unless the core is on a server: then the
 * core only says what (`locate`) and this window opens it here. The editor
 * goes over Remote-SSH to the server's copy; a file manager has nothing to
 * show, so that one is refused.
 */
export async function openIn(
  workspaceId: string,
  target: 'ide' | 'finder' | 'browser',
  path?: string,
): Promise<{ ok: boolean; detail?: string } | null> {
  if (!remoteCore) return guard(() => client.call('workspace.openIn', { workspaceId, target, ...(path ? { path } : {}) }))
  if (target === 'finder') {
    toast('info', 'The folder is on the server', { lines: ['Open in IDE reaches it over SSH.'] })
    return null
  }
  if (target === 'ide' && !coreTarget.sshHost) {
    toast('warn', 'No SSH host to open the editor on', {
      lines: ['Settings › Service › SSH host'],
      action: { label: 'Settings', run: openService },
    })
    return null
  }
  const r = await guard(() =>
    client.call('workspace.openIn', { workspaceId, target, ...(path ? { path } : {}), locate: true }),
  )
  if (!r) return null
  if (!r.ok) {
    toast('error', r.detail || 'Nothing to open')
    return r
  }
  const where = target === 'browser' ? r.url : r.path ? remoteEditorUrl(r.path) : null
  if (!where) return { ok: false }
  openLink(where)
  return { ok: true, detail: where }
}

/**
 * VS Code's Remote-SSH address for a path on the server. The editor setting
 * picks the scheme for the forks that keep it (Cursor, Windsurf, VSCodium);
 * anything else is VS Code.
 */
function remoteEditorUrl(path: string): string {
  const ide = (state.settings?.ide ?? 'code').split(/[\\/]/).pop()!.toLowerCase()
  const scheme = ide.startsWith('cursor')
    ? 'cursor'
    : ide.startsWith('windsurf')
      ? 'windsurf'
      : ide.startsWith('codium')
        ? 'vscodium'
        : 'vscode'
  return scheme + '://vscode-remote/ssh-remote+' + encodeURIComponent(coreTarget.sshHost!) + encodeURI(path)
}

/** Every server saved in Settings › Service, in the order they were added. Read again after a change. */
export function savedServers(): SavedServer[] {
  return host?.coreTarget?.().servers ?? coreTarget.servers ?? []
}

/**
 * Settings › Service, where the servers live. Switching reloads the window onto
 * the other core; an error comes back as the sentence to show.
 */
export async function saveServer(opts: ServerInput): Promise<string | null> {
  if (!host?.saveServer) return 'This window cannot change its service'
  const r = await host.saveServer(opts)
  return r.ok ? null : (r.error ?? 'Not saved')
}

/* ── moving projects to a server ────────────────────────────────────────── */

/** Settings › Service opens the Move sheet for one saved server. */
export function openMove(serverId: string): void {
  state.moveServerId = serverId
}

export function movePlan(projectIds: string[]): Promise<MovePlan[]> {
  return client.call('move.plan', { projectIds })
}

/** Starts the move; the sheet follows it with `moveStatus`. A sentence instead when it cannot start. */
export async function moveRun(serverId: string, projectIds: string[]): Promise<MoveJob | string> {
  const to = host?.serverAccess ? await host.serverAccess(serverId) : null
  if (!to) return 'This window cannot reach that server’s token'
  try {
    return await client.call('move.run', { to, projectIds })
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

export function moveStatus(): Promise<MoveJob | null> {
  return client.call('move.status', undefined)
}

export function movedProjects(): Promise<MovedProject[]> {
  return client.call('move.moved', undefined).catch(() => [])
}

/** A project moved away, back in the list here. */
export async function bringBack(m: MovedProject): Promise<boolean> {
  const p = await guard(() => client.call('move.bringBack', { root: m.root }))
  if (!p) return false
  await refreshProjects()
  toast('ok', 'Brought back ' + m.name, { lines: [m.root] })
  return true
}

/** To a saved server, or with null to this machine's own core. */
export async function useServer(id: string | null): Promise<string | null> {
  if (!host?.useServer) return 'This window cannot change its service'
  const r = await host.useServer(id)
  return r.ok ? null : (r.error ?? 'Not switched')
}

export async function forgetServer(id: string): Promise<string | null> {
  if (!host?.forgetServer) return 'This window cannot change its service'
  const r = await host.forgetServer(id)
  return r.ok ? null : (r.error ?? 'Not removed')
}

/**
 * §7 — creating a project is a sheet, not a folder picker (see
 * NewProjectDialog). Which of the three sources it opens on is chosen before
 * the sheet, so the first click already says something.
 */
export function newProject(mode: NewProjectSource['kind'] = 'scratch'): void {
  state.newProjectMode = mode
  state.newProjectOpen = true
}

/** Selects what was just created; the rail itself arrives by broadcast. */
async function selectCreatedProject(id: string): Promise<void> {
  await refreshProjects()
  state.activeProjectId = id
  state.activeWorkspaceId = null
  state.agentScope = null
  ensureSelection()
}

/**
 * §12 — switching project switches what the window is about, and the selected
 * workspace is half of that.
 *
 * Assigning the id on its own is the bug it exists to prevent: the previous
 * project's workspace stays selected, so the title bar reads
 * `<new project> / <old repository>` and the panel under it shows the old
 * repository's files — until the next push from the core happens to run
 * `ensureSelection` and snap the selection somewhere else, which makes it look
 * intermittent rather than wrong.
 *
 * Where it lands: the place you last stood in that project — a repository, a
 * topic, or the project itself — so coming back to one resumes it rather than
 * restarting it. A project you have not stood anywhere in yet opens on itself:
 * no row is yours yet, so none is lit.
 */
export function selectProject(id: string): void {
  state.activeProjectId = id
  // Cleared first: a project with no checkout at all must not go on showing
  // the previous project's under its own name.
  state.activeWorkspaceId = null
  const inProject = state.workspaces.filter((w) => w.projectId === id)
  const place = lastPlace.value[id]
  if (place?.startsWith('topic:')) {
    const topicId = place.slice('topic:'.length)
    if (anchorFor({ kind: 'topic', topicId })) return openAgentOn({ kind: 'topic', topicId }, { reveal: false })
  }
  if (place === 'project') return openAgentOn({ kind: 'project', projectId: id }, { reveal: false })
  const wid = place?.startsWith('workspace:') ? place.slice('workspace:'.length) : null
  // Before places were kept, the recent list was all there was: it still
  // answers for a project last visited then.
  const last = [wid, ...(place ? [] : recentIds.value)].find((rid) => rid && inProject.some((w) => w.id === rid))
  if (last) return selectWorkspace(last)
  openAgentOn({ kind: 'project', projectId: id }, { reveal: false })
}

/**
 * The tile of the project you are already in: from a repository or a topic of
 * it, back up to the project itself; on the project already, nothing — the
 * list is sized from its own header (⌘B), never from a tile pressed twice.
 */
export function pressProject(id: string): void {
  if (id !== state.activeProjectId) selectProject(id)
  else if (!onProject.value) openAgentOn({ kind: 'project', projectId: id }, { reveal: false })
}

/** The scope reaches this checkout: it is the checkout, or holds it. */
function scopeCovers(scope: AgentScope, w: Workspace): boolean {
  if (scope.kind === 'topic') return w.topicId === scope.topicId
  if (scope.kind === 'project') return w.projectId === scope.projectId
  return scope.workspaceId === w.id || (!!w.groupId && !w.topicId && scope.workspaceId === w.groupId)
}

export async function createProject(input: {
  name: string
  parent: string
  source: NewProjectSource
}): Promise<boolean> {
  const created = await guard(() => client.call('project.create', input))
  if (!created) return false
  toast('ok', 'Created project “' + created.name + '”', { lines: [created.root] })
  state.newProjectOpen = false
  await selectCreatedProject(created.id)
  // The Dev folder is set the first time one is used, so the second project
  // never asks the question again.
  if (input.source.kind !== 'folder' && !state.settings?.devRoot) {
    await saveSettings({ devRoot: input.parent })
  }
  void askProtectDefaults(created.id)
  return true
}

/**
 * §7 — a repository joining a project that already exists, which is the half
 * of the layout that keeps being true after the project is created. Addressed
 * by project id rather than a boolean: the palette and the project sheet both
 * open it, and each of them already knows which project it means.
 */
export function addRepoTo(projectId: string | null = state.activeProjectId): void {
  if (projectId) state.addRepoProjectId = projectId
}

export const addingRepoTo = computed(
  () => state.projects.find((p) => p.id === state.addRepoProjectId) ?? null,
)

export async function addRepo(input: {
  projectId: string
  source: AddRepoSource
  wrapRootAs?: string | null
}): Promise<boolean> {
  const r = await guard(() => client.call('project.addRepo', input))
  if (!r) return false
  state.addRepoProjectId = null
  toast('ok', 'Added repository ' + (r.repoPath.split('/').pop() || r.repoPath), {
    lines: [r.repoPath, ...(r.wrapped ? ['the first one moved into ' + r.wrapped + '/'] : [])],
  })
  // The commit is the one failure worth surviving: the repository is real
  // either way, and a missing user.email is not this sheet's problem to solve.
  if (r.note) toast('warn', 'the first commit failed — ' + r.note)
  await refreshProjects()
  const added = state.workspaces.find((w) => w.path === r.repoPath)
  if (added) selectWorkspace(added.id)
  // Wrapping moved the first repository into a folder of its own name, which
  // is a new name for it — so every repository is asked about, not just the
  // one that joined. Already-protected ones drop out of the question.
  void askProtectDefaults(input.projectId, r.wrapped || !added ? undefined : [added.repoName])
  return true
}

/* ── settings ──────────────────────────────────────────────────────────
 * §15 — machine-local, and small on purpose: what lives here is what the
 * repository has no business knowing.
 */

export async function loadSettings(): Promise<void> {
  const view = await guard(() => client.call('config.get', undefined))
  if (!view) return
  state.settings = view.settings
  state.suggestedDevRoot = view.suggestedDevRoot
}

export async function saveSettings(patch: Partial<CockpitSettings>): Promise<boolean> {
  const view = await guard(() => client.call('config.set', patch))
  if (!view) return false
  state.settings = view.settings
  state.suggestedDevRoot = view.suggestedDevRoot
  return true
}

/** Where a new project would go: the Dev folder, or what the projects suggest. */
export const devRoot = computed(() => state.settings?.devRoot ?? state.suggestedDevRoot ?? '')

export const editingProject = computed(
  () => state.projects.find((p) => p.id === state.editingProjectId) ?? null,
)

/**
 * A project's id is derived from its path, so moving one replaces it rather
 * than mutating it: the old id stops existing and everything selected under it
 * has to follow to the new one.
 */
export async function moveProject(
  projectId: string,
  root: string,
  moveFiles: boolean,
): Promise<boolean> {
  const next = await guard(
    () => client.call('project.move', { projectId, root, moveFiles }),
    moveFiles ? 'project moved' : 'project re-pointed',
  )
  if (!next) return false
  state.activeProjectId = next.id
  state.activeWorkspaceId = null
  state.editingProjectId = next.id
  await refreshProjects()
  return true
}

export async function renameProject(projectId: string, name: string | null): Promise<boolean> {
  const was = state.projects.find((p) => p.id === projectId)?.name
  const next = await guard(() => client.call('project.rename', { projectId, name }))
  if (!next) return false
  toast('ok', 'Project renamed to “' + next.name + '”', was && was !== next.name ? { lines: ['was “' + was + '”'] } : undefined)
  await refreshProjects()
  return true
}

/** Untrack: Cockpit forgets it, the folder stays exactly where it is. */
export async function forgetProject(projectId: string): Promise<boolean> {
  const ok = await guard(() => client.call('project.forget', { projectId }))
  if (!ok) return false
  dropSelection(projectId)
  await refreshProjects()
  return true
}

/**
 * §15 — this machine's settings for one project.
 *
 * Merged in the core, so the window sends the field it changed and nothing
 * else. Nothing here is written into the repository: protecting a branch is a
 * handrail one person put up on one machine, not a team convention — those
 * belong in `cockpit.yaml`, which is versioned and reviewed.
 */
export async function setProjectSettings(
  projectId: string,
  patch: Partial<ProjectSettings>,
): Promise<boolean> {
  const res = await guard(() => client.call('project.settings', { projectId, patch }))
  if (!res) return false
  const project = state.projects.find((p) => p.id === projectId)?.name
  toast('ok', project ? 'Saved the settings of “' + project + '”' : 'Settings saved', { icon: 'save' })
  await refreshProjects()
  return true
}

/* ── §16 — protected branches ─────────────────────────────────────────
 *
 * Per repository, keyed by `repoName`, so a topic's branch of `api` and `api`
 * itself answer to one list. The core refuses on the same matcher
 * (`protect.ts`); what is here only draws it and edits it.
 */

/** The patterns the repository of `w` protects. */
export function protectedFor(w: Workspace | null | undefined): string[] {
  if (!w) return []
  return protectedPatterns(state.projects.find((p) => p.id === w.projectId)?.settings, w.repoName)
}

export function isBranchProtected(w: Workspace | null | undefined, branch: string | null): boolean {
  return matchesBranch(branch, protectedFor(w))
}

async function writeProtected(projectId: string, next: Record<string, string[]>): Promise<boolean> {
  const res = await guard(() =>
    client.call('project.settings', { projectId, patch: { protectedBranches: next } }),
  )
  if (!res) return false
  await refreshProjects()
  return true
}

/**
 * Protect or unprotect exactly `branch` in the repository of this checkout.
 * A branch covered by a pattern (`release/*`) is not unprotected by this —
 * the pattern is edited in project settings, where it is written out.
 */
export async function setBranchProtected(
  workspaceId: string,
  branch: string,
  on: boolean,
  say = true,
): Promise<boolean> {
  const w = state.workspaces.find((x) => x.id === workspaceId)
  const proj = w && state.projects.find((p) => p.id === w.projectId)
  if (!w || !proj) return false
  const map = proj.settings.protectedBranches ?? {}
  const list = map[w.repoName] ?? []
  const nextList = on ? [...new Set([...list, branch])] : list.filter((b) => b !== branch)
  if (!(await writeProtected(proj.id, { ...map, [w.repoName]: nextList }))) return false
  if (say) toast('ok', branch + (on ? ' protected in ' : ' unprotected in ') + w.repoName)
  return true
}

/**
 * §16 — the checkouts among these that stand on a protected branch.
 *
 * The core refuses on the same answer (`protect.ts`, `writeRefusal`); asking
 * here first is what lets the refusal be a question with a way on, arriving
 * before the prompt is spent or the edit is lost, rather than a red toast after.
 */
function onProtected(ws: Workspace[]): Workspace[] {
  return ws.filter((w) => w.repo && isBranchProtected(w, standingOn(w)))
}

/** What a scope writes into, as far as the window can tell — the core resolves the rest. */
function scopeCheckouts(scope: AgentScope): Workspace[] {
  if (scope.kind === 'topic') return state.workspaces.filter((w) => w.topicId === scope.topicId && w.kind !== 'group')
  if (scope.kind === 'project') {
    const every = projectCheckouts(scope.projectId)
    return scope.only ? every.filter((w) => scope.only!.includes(w.id)) : every
  }
  const members = groupMembers(scope.workspaceId)
  if (members.length) return members
  const w = state.workspaces.find((x) => x.id === scope.workspaceId)
  return w ? [w] : []
}

/** "main in api", or a list of them. The branch always leads: it is the fact. */
const whereOf = (hits: Workspace[]) => hits.map((w) => standingOn(w) + ' in ' + w.repoName).join(', ')
const titleOf = (hits: Workspace[]) =>
  hits.length === 1 ? standingOn(hits[0]!) + ' is protected' : 'These branches are protected'

/**
 * An agent about to run on a protected branch: stopped, with the one way on
 * that protection allows — Plan mode, which only reads. True when it stopped.
 */
function stopAgentOnProtected(ws: Workspace[], key: string): boolean {
  if (modeFor(key) === 'plan') return false
  const hits = onProtected(ws)
  if (!hits.length) return false
  state.pendingConfirm = {
    title: titleOf(hits),
    body: [
      'An agent can’t make changes on ' + whereOf(hits) + '.',
      'Do the work on another branch or in a topic, then Send it. Plan mode only reads, so it still works here — your prompt is kept.',
    ],
    verb: 'Switch to Plan mode',
    cancel: 'Close',
    done: 'Plan mode — the agent only reads',
    danger: false,
    run: async () => {
      state.modes[key] = 'plan'
      return true
    },
  }
  return true
}

/**
 * A file about to be saved on a protected branch: stopped, and the edit left
 * in the editor. True when it stopped.
 */
export function stopSaveOnProtected(w: Workspace): boolean {
  const hits = onProtected([w])
  if (!hits.length) return false
  const branch = standingOn(w)!
  state.pendingConfirm = {
    title: titleOf(hits),
    body: [
      'Cockpit doesn’t save files on ' + whereOf(hits) + '.',
      'Your edit stays in the editor. Make it on another branch or in a topic, or unprotect ' + branch + ' to save here.',
    ],
    verb: 'Unprotect ' + branch,
    cancel: 'Close',
    done: branch + ' unprotected — save again to write the file',
    danger: false,
    run: () => setBranchProtected(w.id, branch, false, false),
  }
  return true
}

/** The same stop for a file about to be renamed, created or trashed there. */
export function stopFilesOnProtected(w: Workspace): boolean {
  const hits = onProtected([w])
  if (!hits.length) return false
  const branch = standingOn(w)!
  state.pendingConfirm = {
    title: titleOf(hits),
    body: [
      'Cockpit doesn’t change files on ' + whereOf(hits) + '.',
      'Do it on another branch or in a topic, or unprotect ' + branch + ' to do it here.',
    ],
    verb: 'Unprotect ' + branch,
    cancel: 'Close',
    done: branch + ' unprotected, try again',
    danger: false,
    run: () => setBranchProtected(w.id, branch, false, false),
  }
  return true
}

/**
 * §16 — asked once, when a project is made or a repository joins one: protect
 * the default branch? Asked rather than done, because a repository with one
 * owner committing to main on purpose is not a mistake; asked at all, because
 * that is the moment nobody has yet committed to main by accident.
 *
 * Silent when every repository in question already protects its default.
 */
export async function askProtectDefaults(projectId: string, onlyRepos?: string[]): Promise<void> {
  const found = await guard(() => client.call('project.defaultBranches', { projectId }))
  const proj = state.projects.find((p) => p.id === projectId)
  if (!found || !proj) return
  const todo = found.filter(
    (r) =>
      (!onlyRepos || onlyRepos.includes(r.repo)) &&
      !matchesBranch(r.branch, protectedPatterns(proj.settings, r.repo)),
  )
  if (!todo.length) return
  const branches = [...new Set(todo.map((r) => r.branch))]
  const one = branches.length === 1 ? branches[0]! : null
  const body = [
    one
      ? 'Cockpit won’t commit on ' + one + ', and only pushes to it what arrives through Send to ' + one + '.'
      : 'Cockpit won’t commit on them, and only pushes to them what arrives through Send to.',
  ]
  // Which repository, when the answer is not already in the title.
  if (todo.length > 1 || !one) body.push(todo.map((r) => r.repo + ' — ' + r.branch).join(' · '))
  else body.push('In ' + todo[0]!.repo + '. Change it any time from the branch menu.')
  state.pendingConfirm = {
    title: one ? 'Protect ' + one + '?' : 'Protect the default branches?',
    body,
    verb: one ? 'Protect ' + one : 'Protect them',
    cancel: 'Not now',
    done: one ? one + ' protected' : 'default branches protected',
    danger: false,
    run: async () => {
      // Re-read: the project may have been saved since the question was put.
      const now = state.projects.find((p) => p.id === projectId)
      if (!now) return false
      const map = { ...(now.settings.protectedBranches ?? {}) }
      for (const r of todo) map[r.repo] = [...new Set([...(map[r.repo] ?? []), r.branch])]
      return writeProtected(projectId, map)
    },
  }
}

/** The only action in the app that touches the source tree — and it goes to Trash. */
export async function trashProject(projectId: string): Promise<boolean> {
  const res = await guard(() => client.call('project.trash', { projectId }))
  if (!res) return false
  dropSelection(projectId)
  await refreshProjects()
  return true
}

/**
 * Both asked in the one confirmation dialog, not inline in the project's own
 * sheet: a question drawn inside a form reads as another field of it.
 */
export function askUntrackProject(projectId: string): void {
  const proj = state.projects.find((p) => p.id === projectId)
  if (!proj) return
  state.pendingConfirm = {
    title: 'Remove ' + proj.name + ' from Cockpit?',
    body: ['Cockpit forgets this project. Every file stays where it is, and you can add it back any time.'],
    verb: 'Remove',
    done: proj.name + ' removed from Cockpit',
    danger: false,
    run: () => forgetProject(projectId),
  }
}

/**
 * §7 — one repository out of a project, files untouched. The core refuses
 * while a topic still holds a branch of it or something runs in it; what would
 * get it refused is said here first, as Move to Trash does.
 */
export function askUntrackRepo(projectId: string, workspaceId: string): void {
  const repo = state.workspaces.find((w) => w.id === workspaceId)
  if (!repo) return
  const branches = state.workspaces.filter(
    (w) => w.projectId === projectId && w.kind === 'worktree' && w.repoName === repo.repoName,
  )
  const topics = state.topics
    .filter((t) => !t.derived && t.state !== 'closed' && branches.some((w) => t.workspaceIds.includes(w.id)))
    .map((t) => t.name)
  const running = [repo, ...branches].filter((w) => w.runtime?.status === 'up').length
  const loose = branches.length
  const why: string[] = []
  if (topics.length) {
    why.push(
      'It still has a branch in ' + topics.join(', ') + '. Close or delete ' +
        (topics.length === 1 ? 'that topic' : 'those topics') + ' first.',
    )
  }
  if (running) why.push((running === 1 ? 'A server is' : running + ' servers are') + ' still up. Stop ' + (running === 1 ? 'it' : 'them') + ' first.')
  if (why.length) {
    state.pendingConfirm = {
      title: repo.repoName + ' can’t be removed yet',
      body: why,
      verb: 'Remove',
      cancel: 'Close',
      done: '',
      danger: false,
      blocked: true,
      run: async () => false,
    }
    return
  }
  const body = [
    'Cockpit forgets this repository' +
      (loose ? ' and its ' + (loose === 1 ? 'other branch' : loose + ' other branches') : '') +
      '. Every file stays where it is, and you can add it back any time.',
  ]
  state.pendingConfirm = {
    title: 'Remove ' + repo.repoName + ' from Cockpit?',
    body,
    verb: 'Remove',
    done: repo.repoName + ' removed from Cockpit',
    danger: false,
    run: async () => {
      const ok = await guard(() => client.call('project.untrackRepo', { projectId, workspaceId }))
      if (!ok) return false
      await refreshProjects()
      // Standing in it, or in a branch of it: there is nothing there to stand in now.
      if (state.activeWorkspaceId && !state.workspaces.some((w) => w.id === state.activeWorkspaceId)) {
        state.activeWorkspaceId = null
      }
      return true
    },
  }
}

export async function trackRepo(projectId: string, path: string): Promise<boolean> {
  const ok = await guard(() => client.call('project.trackRepo', { projectId, path }), path + ' added back')
  if (!ok) return false
  await refreshProjects()
  return true
}

/** The one act in the app that touches a source tree, so the name is typed back. */
export function askTrashProject(projectId: string): void {
  const proj = state.projects.find((p) => p.id === projectId)
  if (!proj) return
  const mine = state.workspaces.filter((w) => w.projectId === projectId && w.kind !== 'group')
  const unpushed = [...new Set(mine.filter((w) => w.git?.hasUnpushedWork).map((w) => w.name))]
  const running = mine.filter((w) => w.runtime?.status === 'up').length
  // What will get it refused leads, so the red lands on that rather than the path.
  const body: string[] = []
  if (unpushed.length) body.push('Unpushed commits in ' + unpushed.join(', ') + ' — push or drop them first, or this is refused.')
  if (running) body.push((running === 1 ? 'A server is' : running + ' servers are') + ' still up — stop them first, or this is refused.')
  body.push(proj.root + ' goes to the system Trash, recoverable from there.')
  state.pendingConfirm = {
    title: 'Move ' + proj.name + ' to the Trash?',
    body,
    verb: 'Move to Trash',
    done: proj.name + ' moved to the Trash',
    danger: true,
    typeToConfirm: proj.name,
    run: () => trashProject(projectId),
  }
}

function dropSelection(projectId: string): void {
  state.editingProjectId = null
  if (state.activeProjectId === projectId) {
    state.activeProjectId = null
    state.activeWorkspaceId = null
  }
}

export async function refreshProjects(): Promise<void> {
  const [projects, workspaces] = await Promise.all([
    client.call('project.list', undefined),
    client.call('workspace.list', {}),
  ])
  state.projects = projects
  state.workspaces = calm(workspaces)
  ensureSelection()
  // A settings change is how docs get linked, and a reconnect is how a fresh
  // window first learns of them: both come through here.
  if (state.activeProjectId) {
    void refreshDocs(state.activeProjectId)
    void refreshMemories(state.activeProjectId)
  }
}

export function selectWorkspace(id: string): void {
  state.activeWorkspaceId = id
  // Clicking a row is saying "this one", so a scope wider than the row — the
  // topic it sits under, the project — stops being the answer, and so does
  // one on another row altogether. Dropping it lets activeAgentScope fall
  // back to this workspace; a folder scope inside it is narrower than the
  // click, and survives.
  const scope = state.agentScope
  if (scope && (scope.kind === 'topic' || scope.kind === 'project' || scope.workspaceId !== id)) {
    state.agentScope = null
  }
  const w = state.workspaces.find((x) => x.id === id)
  if (w && w.projectId !== state.activeProjectId) state.activeProjectId = w.projectId
  remember(id)
}

/**
 * §12 — open a file in the Code tool, at a line if one is known.
 *
 * Not `selectWorkspace`: that drops a topic standing selected, and opening a
 * file in one of the topic's own repositories is still working on the topic.
 * A scope the file falls outside of is dropped, as a click on the row would.
 * On the project, or a topic across repositories, a file in one of the
 * repositories it stands on opens in its own Code, turned to that repository.
 */
export function openFileAt(workspaceId: string, path: string, line: number | null = null): void {
  const w = state.workspaces.find((x) => x.id === workspaceId)
  if (!w) return
  if (reviewSpan.value?.repos.some((x) => x.id === w.id)) {
    // The Code at the span's folder keeps its tree: the file opens in it, by
    // its path from there. A repository outside the folder turns it to that one.
    const folder = spanFolder.value && spanCode.value?.id === spanFolder.value.id ? spanFolder.value : null
    if (folder && w.path.startsWith(folder.path + '/')) {
      pickSpanRepo(w.id)
      state.codeRequest = { workspaceId: folder.id, path: w.path.slice(folder.path.length + 1) + '/' + path, line }
    } else {
      pickSpanRepo(w.id, 'code')
      state.codeRequest = { workspaceId, path, line }
    }
    goTo('code')
    return
  }
  if (state.agentScope && (state.agentScope.kind === 'project' || !scopeCovers(state.agentScope, w))) state.agentScope = null
  if (w.projectId !== state.activeProjectId) state.activeProjectId = w.projectId
  if (state.activeWorkspaceId !== w.id) {
    state.activeWorkspaceId = w.id
    remember(w.id)
  }
  state.codeRequest = { workspaceId, path, line }
  goTo('code')
}

/**
 * §8 — put what a command is writing inside the toast announcing it.
 *
 * Seeded from what the process has already written rather than only from what
 * arrives next: a command that finishes in 40ms is done before anything could
 * subscribe, and a toast that says "Running build" over an empty box is worse
 * than one that says nothing.
 *
 * The toast is held open while the process is alive and let go when it ends,
 * so a build keeps its card until it has something to report.
 */
const STREAM_MAX = 8_000

async function followProcess(toastId: number, procId: string, workspaceId: string): Promise<void> {
  const at = () => state.toasts.find((t) => t.id === toastId)
  const alive = at()
  if (!alive) return
  alive.expiresAt = null

  let text = ''
  const paint = () => {
    const t = at()
    if (!t) return false
    t.detail = text.trimEnd() || undefined
    return true
  }

  const logs = await client.call('runtime.logs', { workspaceId }).catch(() => [])
  const seen = logs.find((l) => l.procId === procId)
  text = seen?.text ?? ''
  if (text) paint()

  if (seen && seen.status !== 'running') {
    release(toastId)
    return
  }

  const off = onProcOutput(procId, (chunk) => {
    text = (text + chunk).slice(-STREAM_MAX)
    if (!paint()) off()
  })
  // Nothing tells the window a process ended, so the toast stops following it
  // on its own rather than holding a card open for the rest of the session.
  window.setTimeout(() => {
    off()
    release(toastId)
  }, 120_000)
}

/** Hands the toast back its clock, so it fades like any other. */
function release(toastId: number): void {
  const t = state.toasts.find((x) => x.id === toastId)
  if (t && t.life !== null) t.expiresAt = Date.now() + t.life
}

/* ── editing what a project declares (§8) ───────────────────────────── */

export function openDeclarations(
  scope?: string,
  section?: 'server' | 'command',
  projectId: string | null = state.activeProjectId,
): void {
  state.declareLock = scope ?? null
  state.declareSection = section ?? null
  state.declareProjectId = projectId
  state.declareFromProject = false
  state.declareStart = false
  state.declareOpen = true
  void loadDeclarations()
}

/** From a project's settings: that project, whole, with a way back to them. */
export function openProjectDeclarations(projectId: string): void {
  openDeclarations('', undefined, projectId)
  state.declareFromProject = true
}

/**
 * `back` returns to the settings the sheet was opened from; otherwise the
 * whole stack goes, settings included — the close button closes, it does not
 * step.
 */
export function closeDeclarations(back = false): void {
  if (state.declareFromProject && !back) state.editingProjectId = null
  state.declareOpen = false
  state.declareStart = false
  state.declareSection = null
  state.declareProjectId = null
  state.declareFromProject = false
}

/** The project the sheet is about, or the one you are in when none is open. */
const declaringFor = (): string | null => state.declareProjectId ?? state.activeProjectId

let declareSeq = 0
export async function loadDeclarations(projectId: string | null = declaringFor()): Promise<void> {
  if (!projectId) return
  // Last asked wins: project settings and the sheet can ask for different
  // projects, and an older answer landing late would put one under the other.
  const seq = ++declareSeq
  const got = await client.call('declare.list', { projectId }).catch(() => null)
  if (!got || seq !== declareSeq) return
  state.declarations = got
  state.declarationsFor = projectId
}

/**
 * Writes one entry back into `cockpit.yaml`.
 *
 * `previousName` is what makes a rename a rename rather than a copy — without
 * it the old key stays behind and the project quietly has two servers where
 * the user believes it has one.
 */
export async function saveDeclaration(
  declaration: Declaration,
  previousName?: string,
): Promise<boolean> {
  const projectId = declaringFor()
  if (!projectId) return false
  const res = await guard(() =>
    client.call('declare.save', {
      projectId,
      declaration,
      ...(previousName ? { previousName } : {}),
    }),
  )
  if (!res) return false
  if (!res.ok) {
    toast('error', res.detail)
    return false
  }
  await Promise.all([loadDeclarations(projectId), refreshCommands()])
  toast('ok', res.detail, { detail: res.manifestPath ?? undefined })
  return true
}

/**
 * §8 — dropping a declaration, asked the way everything else here is asked.
 *
 * It used to arm the trash and wait for a second click on the same 20px
 * target: no sentence, no undo, and nothing to say what else it would take
 * with it. That is the third voice `ConfirmDialog` exists to prevent, and it
 * was the one voice used for the only act in this sheet that destroys
 * anything.
 *
 * The body is what the core will actually do beyond deleting the key — it
 * rewrites `runs:` lists that name it and `start:` if it was a server — so
 * the question can say it before rather than the file showing it after.
 */
/**
 * §6 — starting a memory over. Asked, because it is everything every
 * conversation here has written down; kept for a while rather than gone.
 */
export function askEraseMemory(workspaceId: string, doc: { id: string; name: string; kind: string }): void {
  state.pendingConfirm = {
    title: 'Erase "' + doc.name + '"?',
    body: [
      doc.kind === 'topic'
        ? "Every note in it goes — the topic's agents start from nothing next time."
        : 'Every note in it goes, and it leaves the list of memories.',
      'It can be restored from the Memory tab for 30 days.',
    ],
    verb: 'Erase',
    done: 'Erased “' + doc.name + '”',
    doneLines: ['restorable from the Memory tab for 30 days'],
    danger: true,
    run: async () => {
      if (!(await guard(() => client.call('memory.erase', { workspaceId, memoryId: doc.id })))) return false
      // A composer still set to it would offer a memory that is not there.
      if (doc.kind === 'named') {
        for (const k of Object.keys(state.memoryChoice)) if (state.memoryChoice[k] === doc.id) delete state.memoryChoice[k]
      }
      const projectId = state.workspaces.find((w) => w.id === workspaceId)?.projectId
      if (projectId) await refreshMemories(projectId)
      return true
    },
  }
}

export function askDeleteDeclaration(decl: Declaration): void {
  // Taken now: the answer comes after a question, and the sheet it was asked
  // from is the project it means.
  const projectId = declaringFor()
  const all = state.declarations?.declarations ?? []
  const usedBy = all.filter((x) => x.kind === 'command' && x.runs.includes(decl.name))
  const file = state.declarations?.manifestPath?.split('/').pop() ?? 'the manifest'

  // The first line is the one the dialog draws in red, so it is the cost and
  // nothing else. The reassurance goes after it, where reassurance belongs.
  const body = ['Its line is removed from ' + file + '.']
  if (usedBy.length) {
    body.push(
      usedBy.map((x) => '“' + x.name + '”').join(', ') +
        (usedBy.length > 1 ? ' run it, and lose that step.' : ' runs it, and loses that step.'),
    )
  }
  body.push(
    decl.kind === 'server'
      ? 'Anything already running under that name keeps running until you stop it.'
      : 'Nothing that has already run is undone.',
  )

  state.pendingConfirm = {
    title: 'Delete "' + decl.name + '"?',
    body,
    verb: 'Delete',
    done: 'removed ' + decl.name,
    danger: true,
    run: () => removeDeclaration(decl.kind, decl.name, projectId),
  }
}

/**
 * §5 — deleting a guessed server: `guess: { <repo>: false }` in the manifest.
 *
 * Asked, like deleting a declaration: it takes the Start away from that
 * repository, and stops it first if it is running.
 */
export function askForgetGuess(g: GuessedServer): void {
  const projectId = declaringFor()
  const where = g.repo || 'the project folder'
  const file = state.declarations?.manifestPath?.split('/').pop() ?? 'cockpit.yaml'
  const running = state.workspaces.some(
    (w) => w.projectId === projectId && w.kind === 'main' && w.repoName === g.repo &&
      w.runtime?.impl === g.impl && (w.runtime.status === 'up' || w.runtime.status === 'starting'),
  )
  state.pendingConfirm = {
    title: 'Delete the guessed server?',
    body: [
      where + ' loses its Start' + (running ? ', and what it started is stopped now.' : '.'),
      'Cockpit stops guessing there: ' + file + ' gets a line saying so. Delete that line to bring the guess back.',
    ],
    verb: 'Delete',
    done: 'no more guessing in ' + where,
    danger: true,
    run: () => forgetGuess(g.repo, projectId),
  }
}

export async function forgetGuess(repo: string, projectId: string | null = declaringFor()): Promise<boolean> {
  if (!projectId) return false
  const res = await guard(() => client.call('declare.forgetGuess', { projectId, repo }))
  if (!res?.ok) {
    if (res) toast('error', res.detail)
    return false
  }
  await Promise.all([loadDeclarations(projectId), refreshCommands()])
  return true
}

export async function removeDeclaration(
  kind: Declaration['kind'],
  name: string,
  projectId: string | null = declaringFor(),
): Promise<boolean> {
  if (!projectId) return false
  const res = await guard(() => client.call('declare.remove', { projectId, kind, name }))
  if (!res?.ok) {
    if (res) toast('error', res.detail)
    return false
  }
  await Promise.all([loadDeclarations(projectId), refreshCommands()])
  toast('info', res.detail, { icon: 'discard' })
  return true
}

/* ── declared commands (§8) ─────────────────────────────────────────── */

/** Reads the list for the current selection; absent manifest means none. */
export async function refreshCommands(): Promise<void> {
  const id = state.activeWorkspaceId
  if (!id) {
    state.commands = []
    state.servers = []
    state.declaredFor = null
    return
  }
  // The servers are fetched beside the commands because they change on the
  // same occasion: the manifest being written. Nothing here says whether a
  // server is *running* — that rides on the workspace push, which arrives far
  // more often than this does.
  const [commands, servers] = await Promise.all([
    client.call('commands.list', { workspaceId: id }).catch(() => []),
    client.call('runtime.servers', { workspaceId: id }).catch(() => []),
  ])
  // A slow answer for a workspace nobody is looking at any more is not an
  // answer to anything: dropping it is what keeps the palette honest. Both
  // lists land in one tick, so the bar never draws one checkout's commands
  // beside another's servers.
  if (state.activeWorkspaceId !== id) return
  state.commands = commands
  state.servers = servers
  state.declaredFor = id
}

/**
 * §8 — whatever moves the selection, the lists follow it.
 *
 * They used to be refreshed by hand at each place that assigned the id, and
 * `selectProject` — the rail, which is how the window is entered after a
 * launch — was one that did not: the bar kept the lists it had (none, on a
 * fresh launch) and drew a bare Start on a repository with named servers
 * until you went elsewhere and came back through `selectWorkspace`, which did.
 * One watcher cannot be forgotten by the next place that selects something.
 */
watch(() => state.activeWorkspaceId, () => void refreshCommands())

/* ── §9 — the docs ────────────────────────────────────────────────────
 *
 * Where a project's docs are, and what the Document step has proposed to
 * them. Per project, fetched when the project comes into view and whenever a
 * `docs.*` event says a set was drafted or a page decided.
 */
export async function refreshDocs(projectId: string): Promise<void> {
  const [info, pending, index, signals] = await Promise.all([
    client.call('docs.info', { projectId }).catch(() => null),
    client.call('docs.pending', { projectId }).catch(() => [] as DocsProposalSet[]),
    client.call('docs.index', { projectId }).catch(() => [] as DocsPage[]),
    client.call('docs.signals', { projectId }).catch(() => ({ flags: [], offers: [] }) as DocsSignals),
  ])
  state.docsInfo[projectId] = info
  state.docsPending[projectId] = pending
  state.docsIndex[projectId] = index
  state.docsSignals[projectId] = signals
}

/**
 * §9 — the one click: an offer's pages drafted in the conversation that did
 * the work. The proposals arrive in the Docs tool once its turn lands.
 */
export async function draftDocsOffer(offer: DocsOffer): Promise<boolean> {
  const r = await guard(() => client.call('docs.draft', { offerId: offer.id }))
  if (!r) return false
  if (!r.ok) {
    toast('error', r.reason)
    return false
  }
  await refreshDocs(offer.projectId)
  return true
}

/** "Not now": the offer goes, and the flags it carried. */
export async function dismissDocsOffer(offer: DocsOffer): Promise<void> {
  if (await guard(() => client.call('docs.dismissOffer', { offerId: offer.id }))) await refreshDocs(offer.projectId)
}

export async function dropDocsFlag(projectId: string, flagId: string): Promise<void> {
  if (await guard(() => client.call('docs.dropFlag', { projectId, flagId }))) await refreshDocs(projectId)
}

/** One page's text, read when it is opened: the docs are files anyone edits. */
export async function docsPageText(projectId: string, path: string): Promise<string | null> {
  return client.call('docs.page', { projectId, path }).catch(() => null)
}

/** Show a page in the Docs reader — from a link, a reference, a search. */
export function openDocsPage(projectId: string, path: string | null, anchor: string | null = null): void {
  state.docsOpen[projectId] = path ? { path, anchor } : null
  if (path) goTo('docs')
}

/**
 * Point the project at its docs. The core writes `cockpit.yaml` when it can —
 * a folder of one of its repositories — and this machine's setting otherwise.
 */
/** §5 — the Trello boards and Jira projects the accounts here reach: the Tickets picker's rows. */
export async function loadTicketPlaces(): Promise<TicketPlaces | null> {
  return guard(() => client.call('tickets.places', {}))
}

/** §5 — the project's tracker: `tickets:` in its cockpit.yaml, or this machine's settings. */
export async function setProjectTracker(projectId: string, tracker: TrackerChoice | null): Promise<boolean> {
  return !!(await guard(async () => {
    await client.call('tickets.setTracker', { projectId, tracker })
    return true
  }))
}

/** Settings › Accounts with a tracker's form open, from the Tickets picker. */
export function connectTrackerAccount(kind: 'trello' | 'jira'): void {
  state.editingProjectId = null
  state.accountsAdd = kind
  state.settingsSection = 'accounts'
  state.settingsOpen = true
}

export async function setDocsHome(projectId: string, path: string | null): Promise<boolean> {
  // The answer is null when the docs are unlinked, so it cannot be the success.
  const ok = await guard(async () => {
    await client.call('docs.setHome', { projectId, path })
    return true
  })
  if (!ok) return false
  state.docsOpen[projectId] = null
  await refreshDocs(projectId)
  return true
}

watch(() => state.activeProjectId, (id) => {
  if (id) {
    void refreshDocs(id)
    void refreshMemories(id)
  }
}, { immediate: true })

/* ── §6 — the memories ────────────────────────────────────────────────
 *
 * A project has one memory per piece of work. A conversation is pointed at
 * one when it starts — a new one (created with its first note), an existing
 * one, or none — and the composer's Memory chip is where that is said. A topic
 * defaults to its own; anywhere else defaults to a new one; after a `/next`
 * the next conversation defaults to the one the last was using.
 */
export async function refreshMemories(projectId: string): Promise<void> {
  const [list, erased] = await Promise.all([
    client.call('memory.list', { projectId }).catch(() => null),
    client.call('memory.erased', { projectId }).catch(() => null),
  ])
  if (list) state.memories[projectId] = list
  if (erased) state.erasedMemories[projectId] = erased
}

/** An erased memory back in the list. Answers which memory it is now. */
export async function restoreMemory(projectId: string, key: string): Promise<string | null> {
  const name = state.erasedMemories[projectId]?.find((m) => m.key === key)?.name
  const r = await guard(() => client.call('memory.restore', { projectId, key }))
  if (!r) return null
  toast('ok', name ? 'Restored “' + name + '”' : 'Memory restored', { icon: 'undo' })
  await refreshMemories(projectId)
  return r.memoryId
}

/** An erased memory gone for good — asked, because this one is not undone from here. */
export function askPurgeMemory(projectId: string, m: ErasedMemory): void {
  state.pendingConfirm = {
    title: 'Delete "' + m.name + '" for good?',
    body: [
      'It can no longer be restored from here.',
      'Conversations removed with it stay in the removed list.',
    ],
    verb: 'Delete',
    done: 'Deleted “' + m.name + '” for good',
    danger: true,
    run: async () => {
      if (!(await guard(() => client.call('memory.purge', { projectId, key: m.key })))) return false
      await refreshMemories(projectId)
      return true
    },
  }
}

let memoriesTimer: ReturnType<typeof setTimeout> | null = null
/** An agent writes several notes in a row; the list is asked for once. */
function refreshMemoriesSoon(projectId: string): void {
  if (memoriesTimer) clearTimeout(memoriesTimer)
  memoriesTimer = setTimeout(() => void refreshMemories(projectId), 300)
}

export function memoryChoiceFor(scope: AgentScope): string {
  return (
    state.memoryChoice[scopeKey(scope)] ??
    (scope.kind === 'topic' ? 'topic:' + scope.topicId : 'new')
  )
}

export function chooseMemory(scope: AgentScope, memoryId: string): void {
  state.memoryChoice[scopeKey(scope)] = memoryId
}

/* ── §6 — instruction files, skills and docs, before the conversation starts ── */

function projectOfScope(scope: AgentScope): string | null {
  if (scope.kind === 'project') return scope.projectId
  if (scope.kind === 'topic') return state.topics.find((t) => t.id === scope.topicId)?.projectId ?? null
  return state.workspaces.find((w) => w.id === scope.workspaceId)?.projectId ?? null
}

/** The skills a project's new conversations start with switched off. */
export function projectSkillsOff(projectId: string | null): string[] {
  return state.projects.find((p) => p.id === projectId)?.settings.skillsOff ?? []
}

/**
 * What the next conversation on this scope is given: nothing left out, the
 * project's own skills default, the project's docs — unless changed here.
 */
export function loadoutChoiceFor(scope: AgentScope): LoadoutChoice {
  const c = state.loadoutChoice[scopeKey(scope)] ?? {}
  const out: LoadoutChoice = {
    instructionsOff: c.instructionsOff ?? [],
    skillsOff: c.skillsOff ?? projectSkillsOff(projectOfScope(scope)),
  }
  if ('docs' in c) out.docs = c.docs
  if (c.ticketOff) out.ticketOff = true
  return out
}

/** §5 — the topic's ticket in or out of the next conversation's opening. */
export function toggleTicket(scope: AgentScope): void {
  patchChoice(scope, { ticketOff: !loadoutChoiceFor(scope).ticketOff })
}

function patchChoice(scope: AgentScope, patch: Partial<LoadoutChoice>): void {
  const key = scopeKey(scope)
  state.loadoutChoice[key] = { ...(state.loadoutChoice[key] ?? {}), ...patch }
}

/** An instruction file in or out of the next conversation, by its absolute path. */
export function toggleInstruction(scope: AgentScope, path: string): void {
  const off = loadoutChoiceFor(scope).instructionsOff
  patchChoice(scope, { instructionsOff: off.includes(path) ? off.filter((x) => x !== path) : [...off, path] })
}

/** A skill on or off for the next conversation, by the name the engine lists it under. */
export function toggleSkill(scope: AgentScope, name: string): void {
  const off = loadoutChoiceFor(scope).skillsOff
  patchChoice(scope, { skillsOff: off.includes(name) ? off.filter((x) => x !== name) : [...off, name] })
}

/** Every skill on or off at once, among those listed. */
export function setSkills(scope: AgentScope, names: string[], on: boolean): void {
  const off = new Set(loadoutChoiceFor(scope).skillsOff)
  for (const n of names) {
    if (on) off.delete(n)
    else off.add(n)
  }
  patchChoice(scope, { skillsOff: [...off] })
}

/** The docs the next conversation reads: a folder, none (null), or the project's (undefined). */
export function chooseDocs(scope: AgentScope, path: string | null | undefined): void {
  const key = scopeKey(scope)
  const next = { ...(state.loadoutChoice[key] ?? {}) }
  if (path === undefined) delete next.docs
  else next.docs = path
  state.loadoutChoice[key] = next
}

/** This scope's skills, saved as the project's default for every new conversation. */
export async function saveSkillsForProject(scope: AgentScope): Promise<boolean> {
  const projectId = projectOfScope(scope)
  if (!projectId) return false
  const skillsOff = [...loadoutChoiceFor(scope).skillsOff].sort()
  const res = await guard(() => client.call('project.settings', { projectId, patch: { skillsOff } }))
  if (!res) return false
  await refreshProjects()
  const key = scopeKey(scope)
  if (state.loadoutChoice[key]) delete state.loadoutChoice[key].skillsOff
  const name = state.projects.find((p) => p.id === projectId)?.name
  toast('ok', 'Saved the skills of “' + (name ?? 'this project') + '”', {
    icon: 'save',
    lines: [skillsOff.length ? skillsOff.length + ' off for new conversations' : 'Every skill on for new conversations'],
  })
  return true
}

/* ── §6 — skills on disk: listed, written, imported ─────────────────────── */

export const skillsKey = (workspaceIds: string[]): string => workspaceIds.join(',')

/** The person's own skills and each repository's, for these checkouts. */
export async function refreshSkills(workspaceIds: string[]): Promise<void> {
  const list = await guard(() => client.call('skills.list', { workspaceIds }))
  if (list) state.skillsOnDisk[skillsKey(workspaceIds)] = list
}

/** Skills, plugins and sub-agents as Claude itself would load them here. */
export async function refreshCatalog(workspaceIds: string[], fresh = false): Promise<void> {
  const l = await guard(() => client.call('skills.catalog', { workspaceIds, fresh }))
  if (l !== undefined) state.engineCatalog[skillsKey(workspaceIds)] = l
}

/** Every skill on this machine: yours, the claude.ai library, each repository's. */
export async function refreshEverySkill(): Promise<void> {
  const l = await guard(() => client.call('skills.all', undefined))
  if (l) state.allSkills = l
}

/** A skill's folder in the editor, or its SKILL.md shown in Finder. */
export async function openSkill(skill: SkillInfo, target: 'ide' | 'finder'): Promise<void> {
  const r = await guard(() => client.call('skills.open', { path: skill.path, target }))
  if (r && !r.ok) toast('error', 'Couldn’t open “' + skill.name + '”', { lines: [r.detail || skill.path.replace(/^\/Users\/[^/]+/, '~')] })
}

/** One of yours or a repository's, to the Trash, once asked. */
export function removeSkill(skill: SkillInfo): void {
  state.pendingConfirm = {
    title: 'Remove “' + skill.name + '”?',
    body: [
      'It goes to the Trash. New conversations' + (skill.where === 'repo' && skill.repo ? ' in ' + skill.repo : '') + ' won’t have it.',
      ...(skill.where === 'repo' ? ['The repository shows it as deleted until you commit.'] : []),
    ],
    verb: 'Move to Trash',
    done: 'Removed “' + skill.name + '”',
    doneLines: [skill.path.replace(/^\/Users\/[^/]+/, '~')],
    danger: true,
    run: async () => {
      const r = await guard(() => client.call('skills.remove', { path: skill.path }))
      if (!r) return false
      refreshAllSkills()
      return true
    },
  }
}

function refreshAllSkills(): void {
  if (state.allSkills) void refreshEverySkill()
  for (const key of Object.keys(state.skillsOnDisk)) void refreshSkills(key ? key.split(',') : [])
  // A skill written a second ago is one the engine has not been asked about.
  for (const key of Object.keys(state.engineCatalog)) void refreshCatalog(key ? key.split(',') : [], true)
}

/** A new skill, written where it was asked for. */
export async function createSkill(input: { name: string; description: string; body: string; where: SkillWhere }): Promise<SkillInfo | null> {
  const made = await guard(() => client.call('skills.create', input))
  if (!made) return null
  refreshAllSkills()
  toast('ok', 'Added the skill “' + made.name + '”', {
    icon: 'save',
    lines: [made.path.replace(/^\/Users\/[^/]+/, '~'), 'Type #' + made.name + ' in a message to use it'],
  })
  return made
}

/** Skills copied in from a folder: one skill, or a folder of them. */
export async function importSkills(from: string, where: SkillWhere): Promise<boolean> {
  const res = await guard(() => client.call('skills.import', { from, where }))
  if (!res) return false
  refreshAllSkills()
  const lines = [
    ...(res.imported.length ? [res.imported.map((n) => '#' + n).join(', ')] : []),
    ...res.skipped.map((x) => x.name + ' — ' + x.reason),
  ]
  if (res.imported.length) {
    toast('ok', 'Imported ' + res.imported.length + (res.imported.length === 1 ? ' skill' : ' skills'), { icon: 'save', lines })
  } else {
    toast('error', 'Nothing imported', { lines })
  }
  return res.imported.length > 0
}

/** Back to the scope's default — what `/erase` leaves behind. */
export function forgetMemoryChoice(scope: AgentScope): void {
  delete state.memoryChoice[scopeKey(scope)]
}

/** What to call a memory choice anywhere it is shown. */
export function memoryLabel(projectId: string | null, memoryId: string): string {
  if (memoryId === 'new') return 'New memory'
  if (memoryId === 'off') return 'No memory'
  const known = projectId ? state.memories[projectId]?.find((m) => m.id === memoryId) : undefined
  if (known) return known.name
  if (memoryId.startsWith('topic:')) return state.topics.find((t) => t.id === memoryId.slice(6))?.name ?? 'Topic memory'
  return memoryId
}

/**
 * `/document` — this conversation drafts proposals to the docs. The Docs tool
 * opens beside the thread at once: the set is there as "drafting" while the
 * turn runs, and fills in when it lands.
 */
export async function documentConversation(sessionId: string): Promise<boolean> {
  const r = await guard(() => client.call('docs.document', { sessionId }))
  if (!r) return false
  if (!r.ok) {
    toast('info', r.reason)
    return false
  }
  const pid = state.agents.find((c) => c.id === sessionId)?.workspaceIds
    .map((id) => state.workspaces.find((w) => w.id === id)?.projectId)
    .find(Boolean)
  if (pid) await refreshDocs(pid)
  goTo('docs')
  return true
}

export async function resolveDocsPage(
  set: DocsProposalSet,
  path: string,
  accept: boolean,
  content?: string,
): Promise<void> {
  const r = await guard(() => client.call('docs.resolve', { setId: set.id, path, accept, content }))
  if (r) await refreshDocs(set.projectId)
}

/** The memory's pruning, after the pages: all removed but `keep`, or all kept. */
export async function resolveDocsForget(set: DocsProposalSet, accept: boolean, keep: string[] = []): Promise<void> {
  const r = await guard(
    () => client.call('docs.forget', { setId: set.id, accept, keep }),
    accept ? 'removed from the memory' : undefined,
  )
  if (r) await refreshDocs(set.projectId)
}

export async function dismissDocsSet(set: DocsProposalSet): Promise<void> {
  const r = await guard(() => client.call('docs.dismiss', { setId: set.id }))
  if (r) await refreshDocs(set.projectId)
}

/* ── which command the Run button presses ────────────────────────────
 *
 * A repository has four or five commands and one of them is the one you press
 * all afternoon. A menu makes every press cost two clicks and a read; a button
 * that always pressed the first declaration makes the other four cost the same
 * two clicks forever. So the button presses the last one run here, and the
 * chevron beside it is how that changes — picking from the menu runs it *and*
 * makes it the button's, until the next pick.
 *
 * Keyed by project and repository, which is the same pair a declaration is
 * scoped to (`listCommands`): the choice follows the commands it is choosing
 * between, so it survives moving to a topic's worktree of the same repository
 * and does not leak into the repository next door. A habit of this machine,
 * like `recentIds` below, so the core does not store it — and a name that is
 * no longer declared simply falls back to the first one.
 */
const RUN_KEY = 'cockpit.run'

const runChoice = ref<Record<string, string>>(readChoice(RUN_KEY))

/** One stored habit: a map of scope → name, and nothing else it might be. */
function readChoice(key: string): Record<string, string> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key) ?? '{}')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    return Object.fromEntries(
      Object.entries(raw as Record<string, unknown>).filter(
        (e): e is [string, string] => typeof e[1] === 'string',
      ),
    )
  } catch {
    return {}
  }
}

function runKeyFor(w: Workspace): string {
  return w.projectId + '/' + w.repoName
}

/** The one the button itself presses: the last chosen here, else the first. */
export const chosenCommand = computed<DeclaredCommand | null>(() =>
  commandChoiceFor(activeWorkspace.value, state.commands),
)

/**
 * The same choice for any checkout and its own list — a topic's folder keeps
 * one for the project's commands, beside the ones its repositories keep.
 */
export function commandChoiceFor(w: Workspace | null, commands: DeclaredCommand[]): DeclaredCommand | null {
  if (!w || !commands.length) return null
  const want = runChoice.value[runKeyFor(w)]
  return commands.find((c) => c.name === want) ?? commands[0]!
}

/** Run it, and leave it on the button. */
export function chooseCommand(command: DeclaredCommand, on: Workspace | null = activeWorkspace.value): void {
  const w = on
  if (w) {
    runChoice.value = { ...runChoice.value, [runKeyFor(w)]: command.name }
    try {
      localStorage.setItem(RUN_KEY, JSON.stringify(runChoice.value))
    } catch {
      // A machine with no storage keeps the choice for the session; the button
      // still works, which is the part that matters.
    }
  }
  askCommand(command)
}

/**
 * Press it. Anything it needs to ask is asked first, in one box.
 *
 * The line is shown with its placeholders still in it while the questions are
 * open, and resolved only when the core runs it — §3.7's rule, applied to the
 * one surface that never had it: you see what is about to run before it runs.
 */
export function askCommand(command: DeclaredCommand): void {
  if (!command.inputs.length && !command.confirm) {
    void runCommandNow(command, {})
    return
  }
  const answers: Record<string, string> = {}
  for (const i of command.inputs) answers[i.key] = ''
  state.pendingCommand = { command, answers }
}

export async function runCommandNow(
  command: DeclaredCommand,
  answers: Record<string, string>,
): Promise<void> {
  const res = await guard(() =>
    client.call('commands.run', { workspaceId: command.workspaceId, name: command.name, answers }),
  )
  if (!res) return
  if (!res.ok) {
    toast('error', command.name + ': ' + res.detail)
    return
  }
  // The line goes in the detail, not in the sentence: `asSentence` would
  // capitalise it, and `Node -e …` is a command nobody can paste.
  const id = toast('ok', 'Running ' + command.name, { detail: res.cmd, icon: 'play', stream: true })
  if (res.procId) void followProcess(id, res.procId, command.workspaceId)
  // Its output goes where every other process's output goes (§8) — the toast
  // is the glance, the log pane is the record.
  state.reviewTool = 'output'
  // A `runs:` list may have started servers, and the board is fetched rather
  // than pushed — without this it reports `down` for something answering on
  // its port, which is the one thing the board exists not to do.
  void refreshBoard()
}

/* ── recency ───────────────────────────────────────────────────────────
 * Which workspace you were last in, per project, so `selectProject` resumes
 * one rather than restarting it. A property of this machine's habits, not of
 * the projects, so the core does not store it. Ids only, so a workspace that
 * disappears simply drops out of the list.
 */
const RECENT_KEY = 'cockpit.recent'
const RECENT_MAX = 8

export const recentIds = ref<string[]>(readRecent())

function readRecent(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function remember(id: string): void {
  const next = [id, ...recentIds.value.filter((x) => x !== id)].slice(0, RECENT_MAX)
  recentIds.value = next
  localStorage.setItem(RECENT_KEY, JSON.stringify(next))
}

/**
 * And where you stood in it, per project: `project`, `topic:<id>` or
 * `workspace:<id>`. The recent list above only knows rows, and a topic or the
 * project itself is as much a place to come back to as a row is.
 *
 * Recorded on the tick, like the view of a place: a move lands in two
 * assignments, and the place passed through between them is not one you stood.
 */
const PLACE_KEY = 'cockpit.place'

export const lastPlace = ref<Record<string, string>>(readPlaces())

function readPlaces(): Record<string, string> {
  try {
    const raw = JSON.parse(localStorage.getItem(PLACE_KEY) ?? '{}')
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

watch(activeAgentScope, (scope) => {
  const projectId = state.activeProjectId
  if (!scope || !projectId) return
  const place =
    scope.kind === 'project'
      ? scope.projectId === projectId ? 'project' : null
      : scope.kind === 'topic'
        ? 'topic:' + scope.topicId
        : 'workspace:' + scope.workspaceId
  if (!place || lastPlace.value[projectId] === place) return
  lastPlace.value = { ...lastPlace.value, [projectId]: place }
  try {
    localStorage.setItem(PLACE_KEY, JSON.stringify(lastPlace.value))
  } catch {
    // A place not kept is a project that opens on itself next time; no more.
  }
})

export function applyTheme(): void {
  const el = document.documentElement
  if (state.theme === 'system') el.removeAttribute('data-theme')
  else el.setAttribute('data-theme', state.theme)
  localStorage.setItem('cockpit.theme', state.theme)
}

export type NotifyPref = 'all' | 'approval' | 'off'

function readNotifyPref(): NotifyPref {
  const v = localStorage.getItem('cockpit.notifications')
  return v === 'approval' || v === 'off' ? v : 'all'
}

/** Like the theme: a choice about this machine, taken as it is clicked. */
export function setNotifyPref(pref: NotifyPref): void {
  state.notifications = pref
  localStorage.setItem('cockpit.notifications', pref)
}

/**
 * The theme lives in Settings rather than on a button of its own: it is chosen
 * once and then forgotten, which is what that dialog is for. Named rather than
 * cycled — a three-state toggle makes you click twice to read the third state.
 */
export function setTheme(theme: 'system' | 'dark' | 'light'): void {
  state.theme = theme
  applyTheme()
}

/** §3.7 — no git operation runs without its plan being shown first. */
/**
 * A plan with nothing to warn about and nothing destructive in it.
 *
 * The confirmation exists because a rebase rewrites history and a push leaves
 * this machine — reading the steps first is the whole point of §12's "2 clicks:
 * bouton → confirmation du plan". A `git switch` onto a branch with a clean
 * tree has neither property: git either moves you or refuses, and nothing is
 * lost either way. A modal in front of that is a modal in front of nothing,
 * and modals in front of nothing are how people learn to click through the
 * ones that matter.
 *
 * Steps are required as well as warnings being absent: a plan that would do
 * nothing has something to say about why, and that something is a warning the
 * dialog is the only place to read.
 */
function isTrivial(plan: PlanPreview): boolean {
  return (
    plan.steps.length > 0 &&
    plan.warnings.length === 0 &&
    !plan.steps.some((s) => s.destructive)
  )
}

/**
 * Workspaces with a git plan in flight, and which verb it is.
 *
 * It exists because of the plan dialog's own absence: while every plan was read
 * in a modal, the modal *was* the busy state — it covered the window, it said
 * what was running, and nothing behind it could be clicked. A switch applied
 * without one leaves a bar that looks idle for as long as git takes, so the
 * controls that must not be pressed during it have to say so themselves.
 *
 * A record rather than one id: nothing stops a second repository being asked
 * for something while this one works.
 */
export const gitBusy = reactive<Record<string, string>>({})

/**
 * Topics whose delete is running: from the click on "Delete" until the list
 * no longer has them. The row stays where it was, with a spinner for a lid.
 */
export const deletingTopics = reactive<Record<string, true>>({})

/** The topic a `topic.delete` plan removes, by plan id. */
const deletePlans = new Map<string, string>()

/** What a busy control says, in the words of the verb running — keyed by the plan's operation. */
const BUSY_WORDS: Record<string, string> = {
  commit: 'Committing',
  amend: 'Amending',
  push: 'Pushing',
  pull: 'Pulling',
  rebase: 'Catching up',
  merge: 'Merging',
  switch: 'Switching branch',
  branch: 'Creating the branch',
  worktree: 'Creating the worktree',
  sync: 'Syncing',
  stash: 'Setting aside',
  'stash pop': 'Putting back',
  'stash apply': 'Putting back',
  'stash drop': 'Dropping',
  'undo commit': 'Undoing the commit',
  open: 'Creating the topic',
  close: 'Closing the topic',
  delete: 'Deleting the topic',
  add: 'Adding the repository',
  remove: 'Removing the repository',
}
/** A topic's plans are named `topic.<verb>`; the verb is the same act. */
export function busyVerb(op: string | undefined): string | undefined {
  return op?.replace(/^topic\./, '')
}
export function busyWord(op: string | undefined): string {
  const v = busyVerb(op)
  return (v && BUSY_WORDS[v]) || 'Working'
}

/** The verb in flight on any of these checkouts, or null. */
export function busyAmong(ids: string[]): string | null {
  for (const id of ids) if (gitBusy[id]) return gitBusy[id]!
  return null
}

/**
 * Refused rather than queued. A second plan built against a checkout that is
 * mid-commit reads a tree half-way through changing, and its steps were
 * written for a state that will not be there when they run. The controls
 * already say so by being off; this is for the ways in that are not a button
 * on the bar — a key, the palette, the commit box of another tab.
 */
export function stillBusy(ids: string[]): boolean {
  const op = busyAmong(ids)
  if (!op) return false
  toast('info', 'Still ' + busyWord(op).toLowerCase() + ' — try again when it is done')
  return true
}

function topicWorkspaceIds(topicId: string): string[] {
  return state.workspaces.filter((w) => w.topicId === topicId).map((w) => w.id)
}

/** The checkouts a plan runs in, read off the folders its steps run from. */
function planWorkspaces(plan: PlanPreview): string[] {
  const cwds = new Set(plan.steps.map((s) => s.cwd))
  return state.workspaces.filter((w) => cwds.has(w.path)).map((w) => w.id)
}

/**
 * An answered plan, run behind the window rather than in front of it.
 *
 * The dialog used to stay up until git came back, its button reading
 * "Working…" — so a commit with a slow hook, or a push to a slow remote, held
 * the whole window for as long as it took. The question is answered the
 * moment the button is pressed; what is left is waiting, and waiting belongs
 * on the controls it affects, not in front of everything else. So the dialog
 * goes, and every checkout the plan touches is marked in `gitBusy` — which the
 * bar, the branch chip and the commit box already read as "not now".
 *
 * A plan that touches no checkout on screen — a topic being opened has none
 * yet — has nowhere to show that it is running, so it keeps the dialog as its
 * busy state, as every plan used to.
 *
 * `undefined` when it never ran: something else is already in flight there,
 * and the question stays open on screen to be answered again.
 */
async function applyAside(plan: PlanPreview, close: () => void): Promise<ApplyResult | null | undefined> {
  const ids = planWorkspaces(plan)
  if (stillBusy(ids)) return undefined
  const opening = openingNames.get(plan.planId)
  if (opening) {
    openingNames.delete(plan.planId)
    // Cleared once git.apply answers: the core pushes the new topic before
    // it does, so the real row is already there to take its place.
    state.openingTopic = opening
    try {
      return await applyAsideNow(plan, ids, close)
    } finally {
      state.openingTopic = null
    }
  }
  return applyAsideNow(plan, ids, close)
}

/** The name a `topic.open` plan is opening, by plan id, for the list's placeholder. */
const openingNames = new Map<string, { projectId: string; name: string }>()

async function applyAsideNow(
  plan: PlanPreview,
  ids: string[],
  close: () => void,
): Promise<ApplyResult | null | undefined> {
  if (!ids.length) {
    state.planBusy = true
    const res = await guard(() => client.call('git.apply', { planId: plan.planId }))
    state.planBusy = false
    close()
    return res
  }
  close()
  for (const id of ids) gitBusy[id] = plan.operation
  try {
    return await guard(() => client.call('git.apply', { planId: plan.planId }))
  } finally {
    for (const id of ids) delete gitBusy[id]
  }
}

export async function requestPlan(
  workspaceId: string,
  operation: 'rebase' | 'merge' | 'branch' | 'switch' | 'worktree' | 'push' | 'pull' | 'sync',
  args: Record<string, string> = {},
  /**
   * `always` is the default and stays the default: every verb that reaches
   * outside this checkout keeps its confirmation. `whenItMatters` hands the
   * decision to the plan itself — see `isTrivial` — and is for the two verbs
   * that cannot lose anything, switching branch and creating one.
   */
  confirm: 'always' | 'whenItMatters' = 'always',
): Promise<void> {
  // From asking for the plan, not from applying it: building one shells out to
  // git too, and the gap between the click and the dialog is exactly as long
  // as the gap between the click and the switch.
  if (stillBusy([workspaceId])) return
  gitBusy[workspaceId] = operation
  // Push is asked at once and filled in, like Commit (`askWhilePlanning`).
  const branch = state.workspaces.find((x) => x.id === workspaceId)?.git?.branch ?? 'this branch'
  const asking = operation === 'push' ? askPushWhilePlanning([workspaceId], () => branch + ' to origin') : null
  try {
    const plan = await guard(() => client.call('git.plan', { workspaceId, operation, args }))
    if (asking && (!plan || !stillAsking(asking))) {
      dropWhilePlanning(asking)
      return
    }
    if (!plan) return
    if (confirm === 'whenItMatters' && isTrivial(plan)) {
      // Never through `state.pendingPlan`: the dialog is rendered off it, and
      // setting it around an awaited call flashes the modal for a frame — which
      // is worse than showing it properly.
      await settlePlan(plan, await guard(() => client.call('git.apply', { planId: plan.planId })))
      return
    }
    const w = state.workspaces.find((x) => x.id === workspaceId)
    if (operation === 'push') {
      askPush(plan, (w?.git?.branch ?? 'this branch') + ' to origin')
      return
    }
    if (operation === 'pull') {
      askPull(plan, w?.git?.branch ?? 'this branch')
      return
    }
    if (operation === 'rebase') {
      const base = args.base ?? w?.git?.base ?? ''
      state.pendingPlanFrom = {
        scope: { kind: 'workspace', id: workspaceId },
        workspaceId,
        base,
        chosen: args.base ?? '',
        bases: {},
      }
      askCatchUp(plan, [base])
      return
    }
    state.pendingPlanFrom = null
    state.pendingPlan = plan
  } finally {
    delete gitBusy[workspaceId]
  }
}

/** What an apply came to, wherever it was applied from. */
async function settlePlan(
  plan: PlanPreview,
  res: ApplyResult | null,
  /** What to say when it worked, for a caller whose button had its own word
   *  for it — "put back" beats "stash pop applied". */
  okMessage?: string,
  okLines: string[] = [],
): Promise<boolean> {
  if (!res) return false
  // The topic row is written by the plan's own apply hook, so the list is
  // only true again once that has run.
  await refreshTopics()

  // §3.7 — a conflict is where the plan stopped, not how it failed. Selecting
  // the repository that stopped is the whole handover: the conflict panel is
  // attached to the workspace, so the next thing on screen is what to do.
  if (res.conflict) {
    if (res.conflict.workspaceId) state.activeWorkspaceId = res.conflict.workspaceId
    toast('warn', res.conflict.repo + ': ' + res.conflict.kind + ' stopped on a conflict — resolve it below')
    return false
  }
  if (!res.ok) {
    // The core writes a sentence into the output when it knows what happened —
    // "N file(s) came back with conflict markers", say. Repeating "see the
    // journal" over the top of an explanation the plan already produced is how
    // a stash that half-applied looked like an unexplained failure.
    // The first of them, not the last: the core writes what went wrong and
    // then what it did about it ("1 step(s) not run"), and the second sentence
    // without the first is a consequence with no cause.
    const said = res.output.split('\n').find((l) => l.startsWith('[cockpit] '))
    toast(
      'error',
      said
        ? said.slice('[cockpit] '.length)
        : plan.onFailure === 'halt'
          ? 'stopped — what already succeeded was kept; see the journal'
          : 'stopped — nothing was left behind; see the journal',
    )
    return false
  }
  // §5 — the ticket, once the branches are where the plan said: Jira refusing
  // is its own warning, never a reason to call the plan failed.
  const moved = plan.tracker ? await moveTicket(plan.tracker.projectId, plan.tracker, plan.tracker.topicId) : null
  toast('ok', okMessage ?? plan.operation + ' applied', { lines: [...okLines, ...planLines(plan), ...(moved ? [moved] : [])] })
  return true
}

/* ── §5 — what an act does to its ticket ─────────────────────────────── */

/** The move, said the way the question says everything else. */
export function trackerSentence(m: TicketMove, linking = false): string {
  const where = trackerName(m.provider ?? 'jira')
  if (!m.to) return 'The pull request is linked on ' + m.key + ' in ' + where + '.'
  return 'In ' + where + ', ' + m.key + ' goes from ' + m.from + ' to ' + m.to + (linking ? ', and the pull request is linked there.' : '.')
}

/** Makes it, and answers the line for the toast, or null after warning on its own. */
async function moveTicket(projectId: string, move: TicketMove, topicId?: string): Promise<string | null> {
  const r = await client
    .call('tickets.move', { projectId, move, ...(topicId ? { topicId } : {}) })
    .catch((e: Error) => ({ ok: false, detail: e.message }))
  if (r.ok) return r.detail
  toast('warn', trackerName(move.provider ?? 'jira') + ' not updated: ' + move.key, { lines: [r.detail] })
  return null
}

/**
 * The move an event would make to the ticket of the topic these checkouts are
 * in, asked while the question is already on screen (`waiting`) so asking Jira
 * costs the question nothing.
 */
async function planTicket(ws: Workspace[], event: 'pr' | 'merge'): Promise<{ move: TicketMove; projectId: string; topicId: string } | null> {
  const own = ws.map((w) => ticketOf(w)).find(Boolean)
  const projectId = ws[0]?.projectId
  if (!own || !projectId) return null
  const move = await client.call('tickets.plan', { projectId, key: own.ticket.key, event }).catch(() => null)
  return move ? { move, projectId, topicId: own.topicId } : null
}

/**
 * Where a plan reached, for the toast after it: each repository and what it
 * caught up onto, or just the repositories by name.
 */
function planLines(plan: PlanPreview): string[] {
  if (plan.targets?.length)
    return plan.targets.map((t) =>
      t.name + ' · ' + (t.behind ? t.behind + ' commit' + (t.behind === 1 ? '' : 's') + ' from ' : 'onto ') + t.onto,
    )
  return plan.repos?.length ? [plan.repos.join(' · ')] : []
}

/* ── a plan you do not need to read ──────────────────────────────────
 *
 * §3.7 says every operation shows its plan. It does not say the plan has to be
 * the thing you read first, and for the small reversible ones it should not be:
 * two lines of `git stash push` under a numbered-step heading is a wall of
 * machinery in front of a question with a one-word answer.
 *
 * So this asks the question in words — what will happen, and what it is called
 * — and keeps the commands one disclosure away, where anyone who wants to know
 * exactly what runs still finds them before pressing the button. Nothing about
 * the plan itself changes: it is the same object, applied through the same
 * `git.apply`, journaled the same way.
 *
 * The heavy dialog stays for the operations that rewrite history.
 */
/**
 * §4 — where an act lands, chosen in the question: one row per repository,
 * each on its own base unless picked otherwise. Send to and Open PR.
 */
export interface ConfirmInto {
  rows: { id: string; name: string; value: string; fallback: string; note?: string }[]
  /** The branches each repository can land on, by row id. */
  options: Record<string, string[]>
  loading: boolean
  title: string
  pick: (id: string, name: string) => void | Promise<void>
}

interface ConfirmBase {
  /** The question, asked as one. */
  title: string
  into?: ConfirmInto
  /** What it does, in sentences — the plan's own warnings, usually. */
  body: string[]
  /** The button that says yes, in the words of the thing it does. */
  verb: string
  /** What the toast says afterwards. */
  done: string
  /** Facts under it — what it was about, beyond the headline (see `ToastItem.lines`). */
  doneLines?: string[]
  /**
   * The user's own words, shown back to them.
   *
   * A commit message is the one input in the app that becomes permanent the
   * moment the button is pressed, and the dialog that confirms it is the last
   * place a typo can be caught. It is quoted rather than folded into `body`
   * because it is not the app talking.
   */
  quote?: string
  /**
   * The one decision inside the question, when there is one.
   *
   * A Catch up puts the branch there; a delete puts the branch's fate there.
   * Both are the same shape of thing: not a second question, but the word in
   * this one that the person gets to choose. A native alert cannot draw it,
   * which is how a single decision ended up asked as three grey boxes in a
   * row — the checkbox is the reason this dialog exists.
   */
  option?: {
    label: string
    /** What ticking it changes, in a sentence. */
    hint: string
    value: boolean
    /** Ticking it is what makes the act destructive, so it turns the button red. */
    danger?: boolean
  }
  /** Red button, for the one that cannot be taken back. */
  danger: boolean
  /** The button that says no, when "Cancel" is the wrong word for it. */
  cancel?: string
  /** Asked to be typed back before the button will do anything. */
  typeToConfirm?: string
  /**
   * Already known to be refused: the body says why, and the only button
   * closes it. Better than a yes that answers with an error.
   */
  blocked?: boolean
  /**
   * Still being worked out. The question opens at once and its sentences fill
   * in, rather than the button hanging for the length of a `git diff` with
   * nothing on screen — but it cannot be answered before they have.
   */
  waiting?: boolean
}

/**
 * Most questions here are a git plan wearing plain words. Some are not: removing
 * a conversation runs no git at all, and it is still a question with the same
 * shape — a title, a sentence about what it costs, a red button. It carries the
 * act instead of a plan, and answers the same way: `true` if it happened.
 *
 * One dialog for both, deliberately. A second confirmation drawn its own way is
 * how an app ends up asking "are you sure" in three different voices.
 */
export type PendingConfirm = ConfirmBase &
  (
    | { plan: PlanPreview; run?: never }
    | { plan?: never; run: (option: boolean) => Promise<boolean> }
  )

export async function applyPendingConfirm(): Promise<void> {
  const c = state.pendingConfirm
  if (!c) return
  if (!c.plan) {
    state.planBusy = true
    const ok = await c.run(c.option?.value ?? false)
    state.planBusy = false
    // Not always a refusal. `run` returns false either because it said no —
    // "it is still running", toasted — or because the answer turned out to be
    // another question, which it has already put in this dialog's place. Both
    // want the box to stay open on what is now in it.
    if (!ok) return
    state.pendingConfirm = null
    // `danger` is the table's own word for "this took something away", and a
    // green tick is the wrong face for that however well it went.
    toast(c.danger ? 'info' : 'ok', c.done, { ...(c.danger ? { icon: 'discard' as const } : {}), lines: c.doneLines })
    return
  }
  // §4 — it belonged to the question, and the question is answered.
  const from = state.pendingPlanFrom
  // Held until settlePlan has refreshed the list, so the row never comes back
  // for a frame between the apply answering and the topic leaving.
  const deleting = deletePlans.get(c.plan.planId)
  if (deleting) deletingTopics[deleting] = true
  let ok: boolean
  try {
    const res = await applyAside(c.plan, () => {
      if (state.pendingConfirm === c) state.pendingConfirm = null
      if (state.pendingPlanFrom === from) state.pendingPlanFrom = null
    })
    if (res === undefined) return
    // Its own wording rather than settlePlan's "<operation> applied": the button
    // said "Put it back", and the toast that follows should agree with it.
    ok = await settlePlan(c.plan, res, c.done, c.doneLines)
  } finally {
    if (deleting) {
      delete deletingTopics[deleting]
      deletePlans.delete(c.plan.planId)
    }
  }
  // Run aside, so the window may be asking something else by now; the offer
  // would take that question's place, and it is the one that can wait.
  if (ok && from && !state.pendingConfirm && !state.pendingPlan) await offerPush(from.scope)
}

export async function applyPendingPlan(): Promise<void> {
  const plan = state.pendingPlan
  if (!plan) return
  const res = await applyAside(plan, () => {
    if (state.pendingPlan === plan) {
      state.pendingPlan = null
      state.pendingPlanFrom = null
    }
  })
  if (res === undefined) return
  await settlePlan(plan, res)
}

/* ── commit and land ─────────────────────────────────────────────────────
 * §16 — "revue humaine du diff avant tout commit". The review is the Diff
 * tab, so the commit lives there too; and §4 — landing is one act across
 * every repository the topic spans, like opening and rebasing it.
 */

/**
 * A question whose plan the core is still building, put up at once.
 *
 * Commit and Push used to say nothing until the plan came back, which meant
 * every repository re-read first: the click seemed not to have landed. The
 * dialog is on screen from the click instead, its button held (`waiting`)
 * until the real question replaces it. Nothing can be answered early: the
 * placeholder's own `run` does nothing.
 */
function askWhilePlanning(q: { title: string; verb: string; quote?: string }): PendingConfirm {
  const placeholder: PendingConfirm = {
    title: q.title,
    body: [],
    ...(q.quote ? { quote: q.quote } : {}),
    verb: q.verb,
    done: '',
    danger: false,
    waiting: true,
    run: async () => false,
  }
  state.pendingConfirm = placeholder
  return placeholder
}

/** Whether that placeholder is still the question on screen (not cancelled, not replaced). */
function stillAsking(placeholder: PendingConfirm): boolean {
  const open = state.pendingConfirm
  return !!open && toRaw(open) === placeholder
}

/** The plan did not come: the placeholder goes, if it is still up. */
function dropWhilePlanning(placeholder: PendingConfirm): void {
  if (stillAsking(placeholder)) state.pendingConfirm = null
}

/**
 * What a commit over these repositories would take. One id is the Diff on one
 * repository; several is the Diff on "All", which commits them together.
 */
export async function commitPreview(workspaceIds: string[], all: boolean): Promise<CommitPreview[]> {
  try {
    return await client.call('git.commitPreview', { workspaceIds, all })
  } catch {
    // A core older than this window has no such method; the Diff tab still
    // shows the diff, which is the part that matters.
    return []
  }
}

export async function commit(
  workspaceIds: string[],
  message: string,
  all: boolean,
  opts: { pathsBy?: Record<string, string[]>; amend?: boolean; push?: boolean } = {},
): Promise<boolean> {
  // Sent flat beside `pathsBy`: see `PROTOCOL_VERSION` 2.67.
  const paths = opts.pathsBy && Object.values(opts.pathsBy).flat()
  if (stillBusy(workspaceIds)) return false
  // §16 — the review already happened, in the tab this was pressed from. What
  // is left to confirm is the sentence and where it lands, not two lines of
  // `git add` under a numbered heading.
  const title = (n: number) =>
    opts.amend
      ? 'Amend the last commit' + (opts.push ? ' and push?' : '?')
      : 'Commit ' + n + ' file' + (n === 1 ? '' : 's') + (opts.push ? ' and push?' : '?')
  const verb = opts.amend ? 'Amend' : opts.push ? 'Commit & push' : 'Commit'
  // Counted from what the window already knows, for the question to be up
  // before the core has re-read every repository; the plan's count replaces it.
  const guess =
    paths?.length ??
    state.workspaces
      .filter((w) => workspaceIds.includes(w.id))
      .reduce((sum, w) => sum + (w.git ? (all ? w.git.staged + w.git.unstaged + w.git.untracked : w.git.staged) : 0), 0)
  // Nothing to commit by the window's count: the core's answer is a refusal,
  // and a question that flashes up only to be withdrawn is worse than a wait.
  const asking = guess > 0 || opts.amend ? askWhilePlanning({ title: title(guess), verb, quote: message }) : null
  const res = await guard(() =>
    client.call('git.commit', {
      workspaceIds,
      message,
      all,
      ...opts,
      ...(paths ? { paths } : {}),
    }),
  )
  if (!res || !res.ok || !res.plan) {
    if (asking) dropWhilePlanning(asking)
    if (res) toast('error', res.detail)
    return false
  }
  // Closed while it was being worked out: that was a no.
  if (asking && !stillAsking(asking)) return false
  const n = paths?.length ?? res.preview
    .filter((r) => r.willCommit)
    .reduce((sum, r) => sum + (all ? r.staged + r.unstaged : r.staged), 0)
  const files = n + ' file' + (n === 1 ? '' : 's')
  state.pendingConfirm = {
    title: title(n),
    body: res.plan.warnings,
    quote: message,
    verb,
    done: opts.amend
      ? 'Amended the last commit' + (opts.push ? ' and pushed' : '')
      : 'Committed ' + files + (opts.push ? ' and pushed' : ''),
    doneLines: [message.split('\n')[0]!.slice(0, 120)].filter(Boolean),
    danger: res.plan.steps.some((s) => s.destructive),
    plan: res.plan,
  }
  return true
}

/**
 * §16 — the staging, commit or push an agent's recap proposed, run because
 * the person pressed its button. The press is the confirmation: the card
 * already said what goes where, so the plan runs aside without a second
 * question, unless it would take something away (a force-push), which keeps
 * the red button it has everywhere else. The core reads the proposal back from
 * the journal and records the outcome on the thread.
 */
export async function runAgentGit(
  sessionId: string,
  toolUseId: string,
  said: { verb: string; done: string; lines: string[] },
): Promise<boolean> {
  const res = await guard(() => client.call('agent.gitPlan', { sessionId, toolUseId }))
  if (!res) return false
  if (!res.ok || !res.plan) {
    toast('error', res.detail)
    return false
  }
  const plan = res.plan
  if (plan.steps.some((s) => s.destructive)) {
    state.pendingConfirm = {
      title: said.verb + '?',
      body: plan.warnings,
      verb: said.verb,
      done: said.done,
      doneLines: said.lines,
      danger: true,
      plan,
    }
    return true
  }
  const out = await applyAside(plan, () => {})
  if (out === undefined) return false
  return settlePlan(plan, out, said.done, said.lines)
}

/**
 * The last commit taken back — only ever one that no remote has. Asked as a
 * question like the commit was, with the message it is about to unmake.
 */
export async function undoCommit(workspaceId: string, hash: string, subject: string): Promise<boolean> {
  const res = await guard(() => client.call('git.undoCommit', { workspaceId, hash }))
  if (!res) return false
  if (!res.ok || !res.plan) {
    toast('error', res.detail)
    return false
  }
  state.pendingConfirm = {
    title: 'Undo this commit?',
    body: res.plan.warnings,
    quote: subject,
    verb: 'Undo commit',
    done: 'Commit undone — its changes are back in the files',
    doneLines: [subject.slice(0, 120)],
    danger: false,
    plan: res.plan,
  }
  return true
}

/** The last commit's whole message, for an amend to start from. */
export async function lastCommitMessage(workspaceId: string): Promise<string | null> {
  try {
    return await client.call('git.lastMessage', { workspaceId })
  } catch {
    return null
  }
}

/**
 * The commit box of one repository — or of the Diff on "All", which writes
 * one message for every repository it lists — what is being written, the
 * amend mode, and a draft in flight. `key` is the repository's id, or
 * `spanBoxKey` for "All".
 *
 * It lives here rather than in the Diff tab because the tab does not last:
 * switching tool or repository unmounts it, and a draft that came back to a
 * component that was gone used to land nowhere — the "too large" toast fired,
 * the box stayed empty. Kept per repository, a draft started on one lands in
 * that one's box, and what was typed is still there on the way back.
 */
export interface CommitBox {
  subject: string
  body: string
  amending: boolean
  /** What was being written before Amend filled the box, put back on leaving it. */
  beforeAmend: { subject: string; body: string } | null
  /** The running draft's id, or null. */
  drafting: string | null
}

export const commitBoxes = reactive<Record<string, CommitBox>>({})

export function commitBox(key: string): CommitBox {
  // Made on the raw record: this is read inside a computed, and a write
  // through the proxy there would invalidate the computed while it runs.
  // Nothing can be watching a box no one has asked for yet.
  const raw = toRaw(commitBoxes)
  raw[key] ??= { subject: '', body: '', amending: false, beforeAmend: null, drafting: null }
  return commitBoxes[key]!
}

/** The box of the span's Diff on "All": one per topic or project, never a repository's. */
export function spanBoxKey(spanKey: string): string {
  return 'span:' + spanKey
}

/**
 * §16 — a first sentence out of the diff, into the box a person types in.
 *
 * Whatever is already in the box is a hint, not a thing to protect: someone
 * who types "fixes the TVA rounding" and presses Draft is asking for that note
 * turned into a message, not preserved beside one.
 */
export async function draftCommitMessage(
  key: string,
  workspaceIds: string[],
  all: boolean,
  pathsBy?: Record<string, string[]>,
): Promise<void> {
  const box = commitBox(key)
  if (box.drafting) return
  const draftId = newId()
  box.drafting = draftId
  const hint = box.subject.trim()
  let res: RpcResult<'git.draftMessage'>
  try {
    // Several repositories are one draft: the engine is shown every diff and
    // asked for the message that describes them together.
    res = await client.call('git.draftMessage', {
      workspaceIds,
      all,
      draftId,
      ...(hint ? { hint } : {}),
      ...(pathsBy ? { pathsBy, paths: Object.values(pathsBy).flat() } : {}),
    })
  } catch (err) {
    // Cancelled while the call was out: whatever it says is no longer asked for.
    if (box.drafting !== draftId) return
    box.drafting = null
    toast('error', err instanceof Error ? err.message : String(err))
    return
  }
  // Cancelled, or a newer draft took its place: this answer is not wanted.
  if (box.drafting !== draftId) return
  box.drafting = null
  if (res.cancelled) return
  if (!res.ok) {
    // A core from before the engine's own words were passed on answers with
    // an empty detail, and a toast with nothing in it is not an answer.
    toast('error', res.detail || 'Draft failed, and the engine did not say why — is the claude CLI signed in?')
    return
  }
  if (res.truncated) toast('warn', 'The diff was too large to send whole — the largest files were abridged. Read the draft closely.')
  // The summary line only — there is nowhere for a body to go.
  box.subject = res.message.trim().split('\n')[0] ?? ''
  box.body = ''
}

/** Stops the draft running in this box; the box is left as it was. */
export function cancelCommitDraft(key: string): void {
  const box = commitBox(key)
  const draftId = box.drafting
  if (!draftId) return
  box.drafting = null
  // A core from before cancel answers with an error; the result is dropped
  // here either way, so the engine finishing on its own is harmless.
  client.call('git.cancelDraft', { draftId }).catch(() => undefined)
}

/* ── stash ───────────────────────────────────────────────────────────────
 * §16 — the list is the feature. See `stash.ts` in the core for why: a stash
 * the app does not mention is how uncommitted work goes missing.
 */

export async function stashList(
  topicId: string | null,
  workspaceId: string,
): Promise<StashEntry[]> {
  try {
    const rows = await client.call(
      'git.stashList',
      topicId ? { topicId } : { workspaceIds: [workspaceId] },
    )
    // The daemon outlives the window it was started from: `pnpm dev` reloads
    // the renderer, the core keeps running, and a field added on one side
    // arrives undefined on the other for as long as that process lives.
    //
    // This is not a theoretical concern. `titled` and `paths` were added after
    // a running core, so `paths.length` threw inside a render — which does not
    // fail like a missing feature, it fails like a broken app: the whole review
    // column goes blank and every later update is dropped. A version seam is
    // filled in here, once, rather than trusted in a template.
    return rows.map((e) => ({
      ...e,
      titled: e.titled ?? true,
      paths: e.paths ?? [],
      files: e.files ?? 0,
    }))
  } catch {
    // A core older than this window has no stash at all; the diff and the
    // commit are unaffected, so this stays quiet rather than raising a toast
    // on every refresh.
    return []
  }
}

/** What each verb is called, in the question and on the button. */
const STASH_WORDS: Record<
  'push' | 'pop' | 'apply' | 'drop',
  { title: (label?: string) => string; verb: string; done: (label?: string) => string; danger: boolean }
> = {
  push: {
    title: () => 'Set this work aside?',
    verb: 'Set aside',
    done: () => 'Work set aside — listed under the files',
    danger: false,
  },
  pop: {
    title: (l) => (l ? 'Put back “' + l + '”?' : 'Put this back?'),
    verb: 'Put it back',
    done: (l) => (l ? 'Put back “' + l + '”' : 'Put back into the working tree'),
    danger: false,
  },
  apply: {
    title: (l) => (l ? 'Copy back “' + l + '”?' : 'Copy this back?'),
    verb: 'Copy it back',
    done: (l) => (l ? 'Copied back “' + l + '”' : 'Copied back') + ' — the entry is still there',
    danger: false,
  },
  drop: {
    title: (l) => (l ? 'Drop “' + l + '”?' : 'Drop this entry?'),
    verb: 'Drop it',
    done: (l) => (l ? 'Dropped “' + l + '”' : 'Entry dropped'),
    danger: true,
  },
}

/**
 * §16 — discarding uncommitted work. Nothing is asked first, because nothing
 * is lost: the core stashes what goes (see `discard.ts`), the entry appears
 * under Set aside, and the toast carries the short way back.
 */
export async function discard(params: {
  workspaceId: string
  paths?: string[]
  hunk?: { path: string; index: number; lines: { kind: 'context' | 'add' | 'del'; text: string }[] }
}): Promise<boolean> {
  if (stillBusy([params.workspaceId])) return false
  const res = await guard(() => client.call('git.discard', params))
  if (!res) return false
  if (!res.ok) {
    toast('error', res.detail)
    return false
  }
  const entry = res.entry
  toast('info', res.detail + ' — kept under Set aside', {
    icon: 'discard',
    ...(entry
      ? { action: { label: 'Undo', run: () => void undoDiscard(params.workspaceId, entry, res.detail) } }
      : {}),
  })
  return true
}

export async function undoDiscard(workspaceId: string, entry: string, what?: string): Promise<void> {
  const res = await guard(() => client.call('git.discardUndo', { workspaceId, entry }))
  if (!res) return
  const where = state.workspaces.find((w) => w.id === workspaceId)?.repoName
  if (res.ok)
    toast('ok', 'Discard undone' + (where ? ' in ' + where : ''), { icon: 'undo', lines: what ? ['was: ' + what] : [] })
  else toast('error', res.detail)
  discardTick.value++
}

/** Bumped when an undo lands, so a Diff tab showing the file reads it again. */
export const discardTick = ref(0)

export async function stash(
  params: {
    topicId: string | null
    workspaceId: string
    action: 'push' | 'pop' | 'apply' | 'drop'
    message?: string
    includeUntracked?: boolean
    ref?: string
    /** The entry's own name, so the question can say which one it means. */
    label?: string
  },
): Promise<boolean> {
  const { topicId, workspaceId, action, label, ...rest } = params
  if (stillBusy(action === 'push' && topicId ? topicWorkspaceIds(topicId) : [workspaceId])) return false
  const res = await guard(() =>
    client.call('git.stash', {
      // push sweeps the whole topic; pop, apply and drop name one entry in one
      // repository, so they carry the workspace and never the topic.
      ...(action === 'push' && topicId ? { topicId } : { workspaceIds: [workspaceId] }),
      workspaceId,
      action,
      ...rest,
    }),
  )
  if (!res) return false
  if (!res.ok || !res.plan) {
    toast('error', res.detail)
    return false
  }
  const w = STASH_WORDS[action]
  state.pendingConfirm = {
    title: w.title(label),
    body: res.plan.warnings,
    verb: w.verb,
    done: w.done(label),
    danger: w.danger,
    plan: res.plan,
  }
  return true
}

/**
 * §4 — every branch of the topic to origin, in one act.
 *
 * The one topic-wide verb the commit box gave up. A commit message describes a
 * diff, and a topic's repositories do not share one — but a push says nothing
 * at all, so doing them together invents nothing. It keeps the full plan
 * dialog: this is the step that leaves the machine.
 */
export async function pushTopic(topicId: string): Promise<void> {
  const ids = topicWorkspaceIds(topicId)
  if (stillBusy(ids)) return
  // A topic forks one branch name across its repositories, so nearly always
  // there is one name to say. Saying "2 branches" when both are `vat-rework`
  // is technically true and reads as though they were different things.
  const branches = new Set(
    state.workspaces
      .filter((w) => w.topicId === topicId && w.git?.branch)
      .map((w) => w.git!.branch!),
  )
  const one = branches.size === 1 ? [...branches][0]! : null
  const subject = (n: number) =>
    n > 1
      ? one
        ? one + ' from ' + n + ' repositories'
        : n + ' branches to origin'
      : (one ?? 'this branch') + ' to origin'
  const asking = askPushWhilePlanning(ids, (guess) => subject(guess.length))
  const res = await guard(() => client.call('topic.push', { topicId }))
  if (!res || !res.ok || !res.plan) {
    if (asking) dropWhilePlanning(asking)
    if (res) toast('info', res.detail)
    return
  }
  if (asking && !stillAsking(asking)) return
  askPush(res.plan, subject(res.plan.repos?.length ?? res.plan.steps.length))
}

/** §7 — the project's push: the repositories a project conversation is on, each on its own branch. */
export async function pushProject(workspaceIds: string[]): Promise<void> {
  if (stillBusy(workspaceIds)) return
  const subject = (n: number, first: string | undefined) =>
    n > 1 ? n + ' branches to origin' : (first ?? 'this branch') + ' to origin'
  const asking = askPushWhilePlanning(workspaceIds, (guess) => subject(guess.length, guess[0]?.name))
  const res = await guard(() => client.call('project.push', { workspaceIds }))
  if (!res || !res.ok || !res.plan) {
    if (asking) dropWhilePlanning(asking)
    if (res) toast('info', res.detail)
    return
  }
  if (asking && !stillAsking(asking)) return
  askPush(res.plan, subject(res.plan.repos?.length ?? res.plan.steps.length, res.plan.repos?.[0]))
}

/**
 * §7 — the project's pull: each repository it is on brought level with its own
 * branch on origin. Asked at once, like Push: the core fetches every one of
 * them before it can say what would come in, and that takes a moment.
 */
export async function pullProject(workspaceIds: string[]): Promise<void> {
  if (stillBusy(workspaceIds)) return
  const subject = (n: number, first: string | undefined) =>
    n > 1 ? n + ' repositories from origin' : (first ?? 'this branch') + ' from origin'
  // Asked early only for the repositories that look like they have something
  // coming: a question that flashes up only to be withdrawn is worse than a wait.
  const guess = state.workspaces.filter((w) => workspaceIds.includes(w.id) && (w.git?.incoming ?? 0) > 0)
  const asking = guess.length
    ? askWhilePlanning({ title: 'Pull ' + subject(guess.length, guess[0]?.git?.branch ?? undefined) + '?', verb: 'Pull' })
    : null
  const res = await guard(() => client.call('project.pull', { workspaceIds }))
  if (!res || !res.ok || !res.plan) {
    if (asking) dropWhilePlanning(asking)
    if (res) toast('info', res.detail)
    return
  }
  if (asking && !stillAsking(asking)) return
  const plan = res.plan
  const n = plan.repos?.length ?? plan.steps.length
  // One repository is named by its branch, as the repository's own Pull is.
  const only = n === 1 ? state.workspaces.find((w) => workspaceIds.includes(w.id) && w.name === plan.repos?.[0]) : null
  const what = subject(n, only?.git?.branch ?? plan.repos?.[0])
  state.pendingConfirm = {
    title: 'Pull ' + what + '?',
    body: [
      ...(plan.steps.some((s) => s.destructive) ? [] : ['What origin holds comes in. Nothing of yours is rewritten.']),
      ...plan.warnings,
    ],
    verb: 'Pull',
    done: 'Pulled ' + what,
    danger: false,
    plan,
  }
}

/**
 * Push's question, up before its plan: the repositories that look like they
 * have something to send, read off the window's own copy of their state (the
 * same test the core's plan makes, on a probe that may be a moment older).
 * The plan's own sentence replaces it. None when nothing looks ready to go.
 */
function askPushWhilePlanning(ids: string[], subject: (guess: Workspace[]) => string): PendingConfirm | null {
  const guess = state.workspaces.filter((w) => {
    const g = w.git
    return ids.includes(w.id) && !!g?.branch && g.hasRemote && (g.published === false || g.ahead > 0)
  })
  // Nothing to send by the window's reading: the plan will say so in a toast,
  // and a question that flashes up only to be withdrawn is worse than a wait.
  if (!guess.length) return null
  const force = guess.some((w) => {
    const g = w.git!
    return g.upstream === 'origin/' + g.branch && g.behind > 0 && g.ahead > 0
  })
  return askWhilePlanning({ title: (force ? 'Force-push ' : 'Push ') + subject(guess) + '?', verb: force ? 'Force-push' : 'Push' })
}

/**
 * §4 — the second half of a Catch up, for a branch origin already has.
 *
 * Replaying a published branch leaves origin holding the commits it replaced,
 * and until that is pushed the two disagree: the branch reads as ahead *and*
 * behind its own remote, and nothing on the bar said the way out was Push. So
 * the question is asked the moment the replay ends — asked, not done: it is a
 * force-push, the button is red and Cancel holds the focus.
 *
 * Only for a branch that was already there. One that has never been pushed has
 * nothing on origin to disagree with, and its first push is nobody's to
 * suggest.
 */
async function offerPush(scope: { kind: 'workspace' | 'topic'; id: string }): Promise<void> {
  const rewritten = state.workspaces
    .filter((w) => (scope.kind === 'topic' ? w.topicId === scope.id : w.id === scope.id))
    .some((w) => {
      const g = w.git
      return !!g?.branch && g.upstream === 'origin/' + g.branch && g.ahead > 0 && g.behind > 0 && g.incoming === 0
    })
  if (!rewritten) return
  if (scope.kind === 'topic') await pushTopic(scope.id)
  else await requestPlan(scope.id, 'push')
}

/**
 * §16 — the verb that leaves the machine, asked rather than briefed.
 *
 * Push is short: one command per repository, no rollback to describe, no
 * restore point to promise. Everything the plan dialog draws around it — the
 * numbered steps, the all-or-nothing note, the shield saying nothing is
 * destructive — is scaffolding around a single sentence and a single decision.
 * The commands are still there, one disclosure down, which is what §3.7 asks
 * for: the plan is shown before it runs, not necessarily read first.
 *
 * A force-push keeps the red button. It is the one push that can take
 * something away from someone else.
 */
function askPush(plan: PlanPreview, subject: string): void {
  const force = plan.steps.some((s) => s.destructive)
  state.pendingConfirm = {
    title: (force ? 'Force-push ' : 'Push ') + subject + '?',
    body: plan.warnings,
    verb: force ? 'Force-push' : 'Push',
    done: force ? 'force-pushed' : 'pushed to origin',
    danger: force,
    plan,
  }
}

/**
 * §4 — Catch up, asked rather than briefed, and for the same reason Push is.
 *
 * It was the heavy dialog: four numbered commands, an all-or-nothing note and
 * a shield, above the one thing anybody wanted to change (which branch) and the
 * one thing anybody had to read (the warnings). Nothing there was wrong and all
 * of it was scaffolding around a single decision. The commands are one
 * disclosure down, which is what §3.7 asks for — the plan is shown before it
 * runs, not necessarily read first.
 *
 * Not `danger`, deliberately, even though it rewrites history: a Catch up takes
 * a restore point, so it is the kind of thing you can take back, and the red
 * button is reserved for the kind you cannot. The sentence says so instead.
 */
function askCatchUp(plan: PlanPreview, onto: string[]): void {
  // One name when every repository catches up from the same branch, which is
  // nearly always; several, and the rows under the question say which.
  const distinct = [...new Set(onto.filter(Boolean))]
  const named = distinct.length > 1 ? distinct.slice(0, -1).join(', ') + ' and ' + distinct.at(-1) : (distinct[0] ?? '')
  // A Catch up with nothing destructive in it is the fast-forward the planner
  // builds when the branch *is* the base — a different sentence, because
  // nothing is replayed and nothing is rewritten.
  const replays = plan.steps.some((s) => s.destructive)
  const body = [
    replays
      ? 'Your work is replayed on top of ' + named + '.'
      : 'This only moves you forward — nothing of yours is replayed.',
  ]
  body.push(...plan.warnings)
  if (plan.capturesRestorePoint) body.push('A restore point is captured first, so this can be undone.')

  state.pendingConfirm = {
    title: 'Catch up from ' + named + '?',
    body,
    verb: 'Catch up',
    done: 'caught up with ' + named,
    danger: false,
    plan,
  }
}

/**
 * §4 — the other direction, and the one nothing covered: what origin holds for
 * *this* branch. Short enough to be a question, like Push and Catch up.
 */
function askPull(plan: PlanPreview, branch: string): void {
  const rewrites = plan.steps.some((s) => s.destructive)
  const body = [
    rewrites
      ? 'You and origin have both moved, so there is no fast-forward to be had: your commits are replayed on top of what origin has.'
      : 'What origin holds for ' + branch + ' comes in. Nothing of yours is rewritten.',
    ...plan.warnings,
  ]
  state.pendingConfirm = {
    title: 'Pull ' + branch + ' from origin?',
    body,
    verb: 'Pull',
    done: 'Pulled ' + branch + ' from origin',
    danger: false,
    plan,
  }
}

/**
 * §4 — the step the lifecycle was missing. The topic branch goes onto the
 * base in each repository's main checkout, as one `--no-ff` merge.
 */
export async function mergeTopic(
  topicId: string,
  push: boolean,
  /** By the topic's workspace id: a repository landing somewhere other than its base. */
  bases: Record<string, string> = {},
  /** The branch lists the question already read, kept across a re-plan. */
  known?: Record<string, string[]>,
): Promise<void> {
  if (stillBusy(topicWorkspaceIds(topicId))) return
  // Re-planned from the question: it stays up, unanswerable, while the plan is rebuilt.
  const asked = state.pendingConfirm?.into ? state.pendingConfirm : null
  if (asked) asked.waiting = true
  const res = await guard(() =>
    client.call('topic.merge', { topicId, push, ...(Object.keys(bases).length ? { bases } : {}) }),
  )
  if (asked && state.pendingConfirm === asked) asked.waiting = false
  if (!res) return
  if (!res.ok || !res.plan) {
    const name = state.topics.find((t) => t.id === topicId)?.name ?? 'the topic'
    toast('error', 'Not sent: ' + name, {
      lines: res.detail.split('; '),
      ...(res.needsCatchUp ? { action: { label: 'Catch up', run: () => void rebaseTopic(topicId) } } : {}),
    })
    return
  }
  askSendTo(topicId, push, bases, res.plan, known)
}

/** "main", or "main and dev": the branches a question lands on, the way it would be said. */
function namedBranches(list: string[]): string {
  const d = [...new Set(list.filter(Boolean))]
  return d.length > 1 ? d.slice(0, -1).join(', ') + ' and ' + d.at(-1) : (d[0] ?? 'the base')
}

/**
 * The branches a repository can land on: what origin has, by plain name, the
 * rule BasePicker keeps. Its own branch is not one of them.
 */
async function landingOptions(ws: Workspace[]): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {}
  await Promise.all(
    ws.map(async (w) => {
      const bs = await client.call('git.branches', { workspaceId: w.id }).catch(() => [] as BranchRef[])
      const seen = new Set<string>()
      for (const b of bs) {
        if (b.remoteOnly) seen.add(b.name.replace(/^[^/]+\//, ''))
        // Tracked under its own name: a topic's branch is made tracking
        // `origin/main`, which says where it came from, not that origin has it.
        else if (b.upstream && b.upstream.replace(/^[^/]+\//, '') === b.name) seen.add(b.name)
      }
      if (w.git?.branch) seen.delete(w.git.branch)
      out[w.id] = [...seen]
    }),
  )
  return out
}

/** Reads the branch lists into the question that is still up, once. */
function fillInto(into: ConfirmInto, ws: Workspace[]): void {
  void landingOptions(ws).then((o) => {
    const now = state.pendingConfirm?.into
    if (!now || now.rows.map((r) => r.id).join() !== into.rows.map((r) => r.id).join()) return
    now.options = o
    now.loading = false
  })
}

/**
 * §4 — Send to, asked as a question like Catch up: where each repository's
 * branch lands, changeable on its row, this once. The project's base stays
 * the answer nearly always; picking another re-plans in place.
 */
function askSendTo(
  topicId: string,
  push: boolean,
  bases: Record<string, string>,
  plan: PlanPreview,
  known?: Record<string, string[]>,
): void {
  const ws = state.workspaces.filter((w) => w.topicId === topicId && w.repo && w.git?.branch)
  const onto = (w: Workspace) => bases[w.id] || w.git?.base || ''
  const named = namedBranches(ws.map(onto))
  const options = known ?? {}
  const into: ConfirmInto = {
    rows: ws.map((w) => ({ id: w.id, name: w.name, value: bases[w.id] ?? '', fallback: w.git?.base || 'its base' })),
    options,
    loading: !known,
    title: 'Send to another branch',
    pick: (id, name) => {
      const next = { ...bases }
      if (name) next[id] = name
      else delete next[id]
      // Kept for next time, picked or put back: there is no later moment
      // that knows the answer, the plan is applied elsewhere.
      void rememberLanding(ws.filter((w) => w.id === id), (w) => next[w.id] || w.git?.base || '')
      void mergeTopic(topicId, push, next, state.pendingConfirm?.into?.options ?? options)
    },
  }
  state.pendingConfirm = {
    title: 'Send to ' + named + '?',
    into,
    body: [
      (ws.length === 1 ? 'The branch goes' : 'Each branch goes') + ' onto ' + named + ' as one merge.',
      ...plan.warnings.filter((w) => !w.startsWith('--no-ff')),
      ...(plan.tracker ? [trackerSentence(plan.tracker)] : []),
      ...(plan.onFailure === 'halt' && ws.length > 1 ? ['Stops at the first repository that conflicts, and keeps what already landed.'] : []),
    ],
    verb: 'Send to ' + named,
    done: 'Sent to ' + named,
    danger: false,
    plan,
  }
  if (!known) fillInto(into, ws)
}

/* ── conflicts ───────────────────────────────────────────────────────────
 * §3.7 — the state a stopped rebase leaves behind, and the three verbs that
 * end it. Nothing is cached here: `git.operation` rides along on every
 * workspace push, and the core re-probes on every file change — so a conflict
 * resolved in the IDE updates this panel without anyone asking it to.
 */

/**
 * The checkouts a topic's operation can be stopped in: its own branches, and
 * the main checkout of each repository, which is where Send to merges. A
 * conflict on Send was in a row the topic does not list, so standing on the
 * topic showed every verb live over a merge that was waiting on you.
 */
export function topicStops(topicId: string): Workspace[] {
  const own = state.workspaces.filter((w) => w.topicId === topicId && w.repo)
  const folders = new Set(own.map((w) => w.path.split('/').pop()))
  const mains = state.workspaces.filter(
    (w) => w.kind === 'main' && w.repo && w.projectId === own[0]?.projectId && folders.has(w.path.split('/').pop()),
  )
  return [...own, ...mains.filter((m) => !own.includes(m))].filter((w) => !!w.git?.operation)
}

/**
 * The one checkout the conflict panel speaks for: the one you stand on, or,
 * on a topic, the first of its repositories that is stopped.
 */
export const conflictWorkspace = computed<Workspace | null>(() => {
  const w = activeWorkspace.value
  if (w?.git?.operation) return w
  if (onProject.value) return projectScopeWorkspaces.value.find((x) => !!x.git?.operation) ?? null
  const t = selectedTopicGroup.value?.topic
  return t ? (topicStops(t.id)[0] ?? null) : null
})

/**
 * What the window holds about a conflict while you resolve it, and nothing
 * the disk can answer: the model's proposals (each tied to the file's mtime,
 * so an edit elsewhere drops them) and every path seen in this operation, so
 * a file staged on the way stays in the list as done rather than vanishing.
 */
export const conflictUi = reactive({
  path: null as string | null,
  proposals: {} as Record<string, ConflictProposal>,
  proposing: {} as Record<string, boolean>,
  seen: {} as Record<string, string[]>,
})

export function conflictKey(w: Workspace): string {
  return w.id + ':' + (w.git?.operation?.kind ?? '')
}

export async function proposeConflict(w: Workspace, path: string): Promise<void> {
  const k = w.id + ':' + path
  if (conflictUi.proposing[k]) return
  conflictUi.proposing[k] = true
  try {
    const res = await guard(() => client.call('conflict.propose', { workspaceId: w.id, path }))
    if (!res) return
    if (!res.ok) toast('error', 'No proposal for ' + path, { lines: [res.detail] })
    else conflictUi.proposals[k] = res
  } finally {
    delete conflictUi.proposing[k]
  }
}

/** Every file still carrying markers, two at a time: each is one model call. */
export async function proposeAllConflicts(w: Workspace): Promise<void> {
  const todo = [...(w.git?.operation?.unresolvedPaths ?? [])].filter((p) => !conflictUi.proposals[w.id + ':' + p])
  const next = async (): Promise<void> => {
    const p = todo.shift()
    if (!p) return
    await proposeConflict(w, p)
    return next()
  }
  await Promise.all([next(), next()])
}

export async function saveConflict(w: Workspace, path: string, content: string, mtimeMs: number | null): Promise<boolean> {
  const res = await guard(() => client.call('conflict.save', { workspaceId: w.id, path, content, expectMtimeMs: mtimeMs }))
  if (!res) return false
  if (!res.ok) {
    toast('error', path + ' changed on disk', { lines: ['It was edited since it was read. Read again and choose once more.'] })
    return false
  }
  delete conflictUi.proposals[w.id + ':' + path]
  return true
}

export async function restartConflict(w: Workspace, path: string): Promise<void> {
  const res = await guard(() => client.call('conflict.restart', { workspaceId: w.id, path }))
  if (res && !res.ok) toast('error', 'Could not start ' + path + ' over', { lines: [res.detail] })
}

export async function takeConflictSide(w: Workspace, path: string, side: 'ours' | 'theirs'): Promise<void> {
  const res = await guard(() => client.call('conflict.take', { workspaceId: w.id, path, side }))
  if (res && !res.ok) toast('error', 'Could not take that side of ' + path, { lines: [res.detail] })
}

export const activeConflict = computed(() => conflictWorkspace.value?.git?.operation ?? null)

/** Every workspace mid-operation, so a topic-wide rebase can be picked up
 *  from whichever repository the user is looking at. */
export const conflictedWorkspaces = computed(() =>
  state.workspaces.filter((w) => w.projectId === state.activeProjectId && w.git?.operation),
)

export const conflictBusy = ref(false)

export async function resolveConflict(action: 'continue' | 'abort' | 'skip'): Promise<void> {
  const w = conflictWorkspace.value
  if (!w || conflictBusy.value) return
  conflictBusy.value = true
  const res = await guard(() => client.call('git.resolve', { workspaceId: w.id, action }))
  conflictBusy.value = false
  if (!res) return
  toast(res.ok ? 'ok' : 'error', res.detail)
  // A Catch up that stopped on a conflict ends here rather than in the dialog
  // that started it, and owes the same question.
  if (res.ok && action === 'continue' && !res.operation) {
    await refreshTopics()
    await offerPush({ kind: 'workspace', id: w.id })
  }
}

/** The escape hatch for a file whose content is *meant* to contain markers. */
export async function markResolved(paths: string[]): Promise<void> {
  const w = conflictWorkspace.value
  if (!w || !paths.length || conflictBusy.value) return
  conflictBusy.value = true
  const res = await guard(() => client.call('git.stage', { workspaceId: w.id, paths }))
  conflictBusy.value = false
  if (res && !res.ok) toast('error', res.detail)
}

/** Opens one conflicted file where it can actually be fixed (§2). */
export async function openConflictFile(path: string): Promise<void> {
  const w = conflictWorkspace.value
  if (!w) return
  await openIn(w.id, 'ide', path)
}

/* ── pull requests (§5, `review`) ─────────────────────────────────────────
 * Read from the host, cached by the core for under a minute. The window asks
 * for the checkouts in view when they come into view, and again every minute
 * while they stay there; nothing else polls.
 */

export const prStatus = reactive<Record<string, ReviewStatus>>({})
export const prBusy = ref<null | 'open' | 'merge' | 'read'>(null)

/**
 * §4 — where a repository's work goes when it is sent: the branch picked last
 * time (`ProjectSettings.landsOn`), else the topic's base.
 */
export function landingTarget(w: Workspace): string {
  const s = state.projects.find((p) => p.id === w.projectId)?.settings
  return s?.landsOn?.[w.repoName] || w.git?.base || ''
}

/** Keeps what was picked for next time; a pick back onto the base forgets it. Quiet: no toast. */
async function rememberLanding(ws: Workspace[], target: (w: Workspace) => string): Promise<void> {
  const byProject = new Map<string, Workspace[]>()
  for (const w of ws) byProject.set(w.projectId, [...(byProject.get(w.projectId) ?? []), w])
  for (const [projectId, list] of byProject) {
    const p = state.projects.find((x) => x.id === projectId)
    if (!p) continue
    const next = { ...(p.settings.landsOn ?? {}) }
    for (const w of list) {
      const t = target(w)
      if (!t || t === w.git?.base) delete next[w.repoName]
      else next[w.repoName] = t
    }
    if (JSON.stringify(next) === JSON.stringify(p.settings.landsOn ?? {})) continue
    const res = await client.call('project.settings', { projectId, patch: { landsOn: next } }).catch(() => null)
    if (res) p.settings = { ...p.settings, landsOn: next }
  }
}

export async function refreshReview(ids: string[], force = false): Promise<void> {
  if (!ids.length) return
  if (force) prBusy.value = 'read'
  const res = await client.call('review.status', { workspaceIds: ids, force }).catch(() => null)
  if (force) prBusy.value = null
  for (const r of res ?? []) prStatus[r.workspaceId] = r
}

/** The checkouts of a topic that have something of their own to send. */
function prCandidates(ws: Workspace[]): Workspace[] {
  return ws.filter((w) => !!w.repo && !!w.git?.branch && w.git.branch !== w.git.base && (w.git.aheadOfBase ?? 0) > 0)
}

/**
 * §4 — Send to, the one way a topic's work leaves it. Where origin is on
 * GitHub or Bitbucket it goes through a pull request and the merge is asked
 * after; where it is on neither, the merge is done here and is the question.
 */
export async function sendTopic(topicId: string, ws: Workspace[]): Promise<void> {
  const repos = ws.filter((w) => !!w.repo && !!w.git?.branch)
  const unknown = repos.filter((w) => !prStatus[w.id]).map((w) => w.id)
  if (unknown.length) await refreshReview(unknown)
  if (repos.length && repos.every((w) => prStatus[w.id] && !prStatus[w.id]!.host)) {
    const bases: Record<string, string> = {}
    for (const w of repos) {
      const t = landingTarget(w)
      if (t && t !== w.git?.base) bases[w.id] = t
    }
    await mergeTopic(topicId, false, bases)
    return
  }
  const name = state.topics.find((t) => t.id === topicId)?.name ?? ''
  askSend(name, ws)
}

/** Pushes each branch and opens a pull request for it into where it lands, then asks about the merge. */
function askSend(title: string, ws: Workspace[]): void {
  // §5 — the topic's ticket, asked of Jira while the question is up.
  const ticket = ticketOf(ws[0] ?? null) ? planTicket(ws, 'pr') : null
  const todo = prCandidates(ws).filter((w) => !prStatus[w.id]?.pr || !['open', 'draft'].includes(prStatus[w.id]!.pr!.state))
  if (!todo.length) {
    toast('error', 'Nothing to send', { lines: ['No repository here has commits its base does not.'] })
    return
  }
  const host = prStatus[todo[0]!.id]?.host
  const where = host === 'bitbucket' ? 'Bitbucket' : host === 'github' ? 'GitHub' : 'the host'
  const asking = () => state.pendingConfirm
  // §4 — where each request goes: what it went to last time, unless picked otherwise on its row.
  const target = (w: Workspace) => asking()?.into?.rows.find((r) => r.id === w.id)?.value || landingTarget(w)
  const count = (w: Workspace, onto: string) =>
    onto === w.git!.base ? w.git!.aheadOfBase + ' commit' + (w.git!.aheadOfBase === 1 ? '' : 's') : undefined
  // Read before the question is up, then off its rows.
  let up = false
  const named = () => namedBranches(todo.map((w) => (up ? target(w) : landingTarget(w))))
  const verb = () => 'Send to ' + named()
  const into: ConfirmInto = {
    rows: todo.map((w) => ({ id: w.id, name: w.name, value: '', fallback: landingTarget(w), note: count(w, landingTarget(w)) })),
    options: {},
    loading: true,
    title: 'Send to another branch',
    pick: (id, name) => {
      const c = asking()
      const row = c?.into?.rows.find((r) => r.id === id)
      if (!c || !row) return
      row.value = name
      // The count is against the base; against another branch it would be a guess.
      const w = todo.find((x) => x.id === id)!
      row.note = count(w, target(w))
      c.title = verb() + '?'
      c.verb = verb()
    },
  }
  const question: PendingConfirm = {
    title: verb() + '?',
    quote: title,
    into,
    body: ['Pushes and opens a pull request on ' + where + '. The merge is asked next.'],
    verb: verb(),
    done: 'Sent',
    danger: false,
    ...(ticket ? { waiting: true } : {}),
    run: async () => {
      prBusy.value = 'open'
      const lines: string[] = []
      try {
        for (const w of todo) {
          const subjects = await client.call('git.log', { workspaceId: w.id, limit: (w.git!.aheadOfBase ?? 0) || 1 }).catch(() => [])
          const body = (subjects as { subject: string }[]).map((c) => '- ' + c.subject).join('\n')
          const res = await guard(() => client.call('review.open', { workspaceId: w.id, title, body, target: target(w) }))
          if (!res) return false
          if (!res.ok) {
            toast('error', 'Not sent: ' + w.name, { lines: [res.detail] })
            return false
          }
          if (res.status) prStatus[w.id] = res.status
          const pr = prStatus[w.id]?.pr
          lines.push(w.name + ': ' + (pr ? '#' + pr.number + ' into ' + pr.target : 'into ' + target(w)))
        }
        await rememberLanding(todo, target)
        const t = await ticket
        if (t) {
          const links = todo
            .map((w) => prStatus[w.id]?.pr)
            .filter((p): p is NonNullable<typeof p> => !!p)
            .map((p) => ({ url: p.url, title: 'Pull request #' + p.number + ': ' + p.title }))
          const line = await moveTicket(t.projectId, { ...t.move, links }, t.topicId)
          if (line) lines.push(line)
        }
      } finally {
        prBusy.value = null
      }
      const opened = (todo.length === 1 ? 'Pull request opened on ' : 'Pull requests opened on ') + where
      const asked = state.pendingConfirm
      if (asked) Object.assign(asked, { done: opened, doneLines: lines })
      // The end of sending is the merge, asked in this question's place; false
      // keeps the box open on it, so the toast is said here.
      if (!askMergePr(ws, true)) return true
      toast('ok', opened, { lines })
      return false
    },
  }
  state.pendingConfirm = question
  up = true
  const asked = state.pendingConfirm
  fillInto(into, todo)
  void ticket?.then((t) => {
    const c = state.pendingConfirm
    if (!c || c !== asked) return
    if (t) c.body = [...(c.body ?? []), trackerSentence(t.move, true)]
    c.waiting = false
  })
}

/**
 * Merges the open pull requests on the host. `next`: asked straight after
 * sending, as the end of it ("Complete the merge?"), where no is "Not now"
 * and the request stays open for review.
 */
export function askMergePr(ws: Workspace[], next = false): boolean {
  const open = ws.filter((w) => prStatus[w.id]?.pr?.state === 'open')
  if (!open.length) return false
  const ticket = ticketOf(open[0] ?? null) ? planTicket(open, 'merge') : null
  const one = open.length === 1 ? prStatus[open[0]!.id]!.pr! : null
  const where = prStatus[open[0]!.id]?.host === 'bitbucket' ? 'Bitbucket' : 'GitHub'
  const verb = one ? 'Merge #' + one.number : 'Merge them'
  state.pendingConfirm = {
    title: next ? 'Complete the merge?' : one ? 'Merge #' + one.number + ' into ' + one.target + '?' : 'Merge ' + open.length + ' pull requests?',
    body: [
      'Merged on ' + where + ' with a merge commit. The branch stays.',
      ...(one && !next ? [] : open.map((w) => { const p = prStatus[w.id]!.pr!; return w.name + ': #' + p.number + ' into ' + p.target })),
    ],
    verb,
    ...(next ? { cancel: 'Not now' } : {}),
    done: 'Merged',
    doneLines: [],
    danger: false,
    ...(ticket ? { waiting: true } : {}),
    run: async () => {
      prBusy.value = 'merge'
      const asked = state.pendingConfirm
      try {
        for (const w of open) {
          const res = await guard(() => client.call('review.merge', { workspaceId: w.id }))
          if (!res) return false
          if (res.status) prStatus[w.id] = res.status
          if (!res.ok) {
            toast('error', 'Not merged: ' + w.name, { lines: [res.detail] })
            return false
          }
        }
        const t = await ticket
        if (t) {
          const line = await moveTicket(t.projectId, t.move, t.topicId)
          if (line && asked) asked.doneLines = [...(asked.doneLines ?? []), line]
        }
        return true
      } finally {
        prBusy.value = null
      }
    },
  }
  void ticket?.then((t) => {
    const c = state.pendingConfirm
    if (!c || c.verb !== verb) return
    if (t) c.body = [...(c.body ?? []), trackerSentence(t.move)]
    c.waiting = false
  })
  return true
}

export function openPrPage(url: string): void {
  openLink(url)
}

/**
 * Where a link a dev server printed really is. `localhost:8174` is the core's
 * machine, not this one: on a core that announces `previews`, the browser
 * goes to that address instead. Anything else is left as it is.
 */
export function browserUrl(url: string): string {
  const tpl = state.status?.previews
  if (!tpl) return url
  const m = /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::(\d+))(\/.*)?$/i.exec(url.trim())
  if (!m) return url
  return tpl.replace('{port}', m[1]!).replace(/\/$/, '') + (m[2] ?? '/')
}

/** The one way a link leaves the app: the main process hands it to the system browser (§13 rule 1). */
export function openLink(url: string): void {
  window.open(browserUrl(url), '_blank')
}

/**
 * §4 — catching a topic up is one act across every repository it spans.
 * It stops at the first conflict and keeps what already replayed; running it
 * again after resolving picks up the rest, because a branch already rebased
 * costs only a fetch.
 */
export async function rebaseTopic(
  topicId: string,
  base?: string,
  bases: Record<string, string> = {},
): Promise<void> {
  if (stillBusy(topicWorkspaceIds(topicId))) return
  const res = await guard(() =>
    client.call('topic.rebase', { topicId, base, ...(Object.keys(bases).length ? { bases } : {}) }),
  )
  if (!res) return
  if (!res.ok || !res.plan) {
    toast('error', res.detail)
    return
  }
  // The first repository that has a base: they are forked from the same one,
  // and its branch list is the one to offer if the base is changed.
  const anchor = state.workspaces.find((w) => w.topicId === topicId && !!w.git?.base)
  const onto = base ?? anchor?.git?.base ?? ''
  state.pendingPlanFrom = {
    scope: { kind: 'topic', id: topicId },
    workspaceId: anchor?.id ?? '',
    base: onto,
    chosen: base ?? '',
    bases,
  }
  // What each repository replays onto, read the way the core reads it.
  const each = state.workspaces
    .filter((w) => w.topicId === topicId && w.repo)
    .map((w) => bases[w.id] || base || w.git?.base || '')
  askCatchUp(res.plan, each.length ? each : [onto])
}

/**
 * §4 — the same act, onto a different branch, without leaving the dialog.
 *
 * "Always catch up from `main`" is the project's setting and stays the answer
 * nearly always; this is the exception you take once, on the plan you are
 * already looking at, and it does not change the setting.
 */
export async function replanBase(base: string, bases?: Record<string, string>): Promise<void> {
  const from = state.pendingPlanFrom
  if (!from) return
  state.pendingPlan = null
  // The question stays where it is while its plan is rebuilt — the rows you
  // are choosing in would otherwise blink out — but it cannot be agreed to:
  // the plan on screen is the one being replaced.
  const asked = state.pendingConfirm
  if (asked) asked.waiting = true
  try {
    if (from.scope.kind === 'topic') await rebaseTopic(from.scope.id, base || undefined, bases ?? from.bases)
    else await requestPlan(from.scope.id, 'rebase', base ? { base } : {})
  } finally {
    // A plan that came back replaced the question; one that did not left it.
    if (asked && state.pendingConfirm === asked) asked.waiting = false
  }
}

/* ── topics ────────────────────────────────────────────────────────────
 * §4 — the durable unit of work. Everything here is a thin call: the core
 * decides what is possible, the window only asks.
 */

export async function refreshTopics(): Promise<void> {
  const [topics, workspaces] = await Promise.all([
    // Closed ones included: you cannot reopen or delete what is not listed.
    client.call('topic.list', { includeArchived: true }),
    client.call('workspace.list', {}),
  ])
  state.topics = topics
  state.workspaces = calm(workspaces)
  ensureSelection()
}

export const projectTopics = computed(() =>
  state.topics.filter((f) => f.projectId === state.activeProjectId && f.state !== 'closed'),
)

export const liveTopic = computed(() => projectTopics.value.find((f) => f.state === 'running') ?? null)

/** Closed, but still on record — reopenable, and deletable. */
export const archivedTopics = computed(() =>
  state.topics.filter((f) => f.projectId === state.activeProjectId && f.state === 'closed'),
)

/**
 * §4 — the one verb an inferred topic has, and the one that gives it the
 * rest.
 *
 * Nothing on disk moves: it writes the record that the grouping is deliberate,
 * after which the row is an ordinary topic. Reversible in the plainest way —
 * deleting it with the branch box unticked keeps the branches, which puts the
 * inference back.
 */
export async function adoptTopic(topicId: string): Promise<boolean> {
  const res = await guard(() => client.call('topic.adopt', { topicId }))
  if (!res) return false
  if (!res.ok) {
    toast('error', res.detail)
    return false
  }
  await refreshTopics()
  toast('ok', res.detail)
  return true
}

export async function reopenTopic(topicId: string): Promise<void> {
  const res = await guard(() => client.call('topic.reopen', { topicId }))
  if (!res) return
  if (!res.ok) {
    toast('error', res.detail)
    return
  }
  await refreshTopics()
  toast('ok', res.detail)
}

/**
 * §16 — close keeps a topic, delete discards it, and the one decision that
 * separates them is the branch: leave it and every commit stays reachable,
 * take it and nothing brings them back. So it is this question's checkbox
 * rather than a question of its own.
 *
 * It used to be three `window.confirm`s in a row — the branch, the override,
 * the plan — which is both the wrong number of questions and the wrong voice
 * for all of them. The app has one dialog; a delete is not the place to grow
 * a second.
 */
export function askDeleteTopic(topicId: string): void {
  const f = state.topics.find((x) => x.id === topicId)
  if (!f) return
  const wss = state.workspaces.filter((w) => w.topicId === topicId && w.kind === 'worktree')
  const body = [
    wss.length
      ? 'Its ' + (wss.length > 1 ? wss.length + ' checkouts go' : 'checkout goes') +
        ' to the Trash, with everything the topic kept beside them.'
      : 'The topic leaves the list. Nothing on disk changes.',
  ]
  const unpushed = wss.filter((w) => w.git?.hasUnpushedWork).map((w) => w.name)
  if (unpushed.length) {
    body.push(unpushed.join(', ') + ': commits that no remote has a copy of.')
  }
  // The delete discards this rather than refusing over it, which is only
  // honest if it is said before the click and not only in the plan behind it.
  const dirty = wss
    .map((w) => ({ name: w.name, n: (w.git?.staged ?? 0) + (w.git?.unstaged ?? 0) }))
    .filter((x) => x.n > 0)
  if (dirty.length) {
    body.push(
      dirty.map((x) => x.name + ' (' + x.n + ')').join(', ') +
        ': uncommitted changes, discarded with the checkout.',
    )
  }

  state.pendingConfirm = {
    title: 'Delete "' + f.name + '"?',
    body,
    option: {
      label: 'Delete the branch ' + f.slug + ' in every repository too',
      hint: 'Left alone, the branches stay and every commit on them is still reachable.',
      // Ticked: a delete that leaves the branches behind reads as one that did
      // not finish. Commits that exist nowhere else still stop it (forceable).
      value: true,
      danger: true,
    },
    // The ellipsis is honest: this one opens the plan rather than running it.
    verb: 'Delete…',
    done: 'deleted ' + f.name,
    danger: false,
    run: (deleteBranches) => askDeletePlan(f, deleteBranches, false),
  }
}

/**
 * Asks the core, and turns whatever comes back into the next question in the
 * same box: a plan to agree to, a discard to say out loud, or a refusal that
 * is nobody's to override.
 *
 * Always `false` — the dialog it leaves behind is the one that acts. Only
 * a topic with nothing on disk to remove is finished here, and that one has
 * no plan because there is nothing to run.
 */
async function askDeletePlan(f: Topic, deleteBranches: boolean, force: boolean): Promise<boolean> {
  // The database copy goes with the checkout it was made for. Always asked
  // for, never assumed: it arrives as a red step in the plan below, and the
  // core leaves out the main checkout's own database and any on another
  // machine. Never sending this is how every topic's copy was left behind.
  const res = await guard(() =>
    client.call('topic.delete', {
      topicId: f.id,
      removeWorktrees: true,
      deleteBranches,
      dropDatabases: true,
      force,
    }),
  )
  if (!res) return false

  if (!res.ok) {
    // A delete refuses over one thing only: commits git could not give back.
    // Everything else it used to refuse over — a dirty tree, an agent still
    // talking, a runtime up — it now discards or stops, because discarding is
    // what the command is for. Anything else that arrives here is a real
    // failure to read, not a prompt to click through.
    if (!res.forceable) {
      toast('error', res.detail)
      return false
    }
    state.pendingConfirm = {
      title: 'Discard "' + f.name + '" and its commits?',
      body: [res.detail],
      verb: 'Discard',
      done: 'discarded ' + f.name,
      danger: true,
      run: () => askDeletePlan(f, deleteBranches, true),
    }
    return false
  }

  if (res.plan) {
    deletePlans.set(res.plan.planId, f.id)
    // §3.7 — the commands, one disclosure down, before any of them runs.
    state.pendingConfirm = {
      title: 'Delete "' + f.name + '" for good?',
      body: res.warnings.length ? res.warnings : ['This cannot be undone.'],
      verb: 'Delete',
      done: 'deleted ' + f.name,
      danger: true,
      plan: res.plan,
    }
    return false
  }

  await refreshTopics()
  return true
}

/** The project's repositories a topic could still take in. */
export async function topicAddable(topicId: string): Promise<{ id: string; name: string }[]> {
  try {
    return await client.call('topic.addable', { topicId })
  } catch {
    return []
  }
}

/** A repository into a topic that already exists: a plan, asked like Create. */
export async function addReposToTopic(topicId: string, repoWorkspaceIds: string[]): Promise<void> {
  const f = state.topics.find((x) => x.id === topicId)
  if (!f || !repoWorkspaceIds.length) return
  const res = await guard(() => client.call('topic.addRepos', { topicId, repoWorkspaceIds }))
  if (!res) return
  const names = res.plan.repos ?? []
  state.pendingConfirm = {
    title: 'Add ' + names.join(', ') + ' to "' + f.name + '"?',
    body: [
      (names.length === 1 ? 'It gets' : 'Each gets') + ' the branch ' + f.slug +
        ', checked out beside the others. The repository itself is not touched.',
      ...res.plan.warnings,
      ...(res.plan.after?.length
        ? ['Then ' + res.plan.after.length + ' setup command' + (res.plan.after.length === 1 ? '' : 's') + ' from cockpit.yaml.']
        : []),
    ],
    verb: 'Add',
    done: 'Added to “' + f.name + '”',
    doneLines: names,
    danger: false,
    plan: res.plan,
  }
}

/**
 * One repository out of a topic. The branch question is the same checkbox
 * Delete asks, unticked here: the topic goes on, and the branch usually with it.
 */
export function askRemoveRepoFromTopic(topicId: string, workspaceId: string): void {
  const f = state.topics.find((x) => x.id === topicId)
  const w = state.workspaces.find((x) => x.id === workspaceId)
  if (!f || !w) return
  const body = ['Its checkout goes to the Trash. The rest of the topic stays as it is.']
  const n = (w.git?.staged ?? 0) + (w.git?.unstaged ?? 0)
  if (n) body.push(n + ' uncommitted change(s), discarded with the checkout.')
  if (w.git?.hasUnpushedWork) body.push('Commits that no remote has a copy of.')
  state.pendingConfirm = {
    title: 'Remove ' + w.name + ' from "' + f.name + '"?',
    body,
    option: {
      label: 'Delete the branch ' + f.slug + ' in ' + w.name + ' too',
      hint: 'Left alone, the branch stays and every commit on it is still reachable.',
      value: false,
      danger: true,
    },
    verb: 'Remove…',
    done: 'Removed ' + w.name + ' from “' + f.name + '”',
    danger: false,
    run: (deleteBranch) => askRemoveRepoPlan(f, w, deleteBranch, false),
  }
}

async function askRemoveRepoPlan(f: Topic, w: Workspace, deleteBranch: boolean, force: boolean): Promise<boolean> {
  const res = await guard(() =>
    client.call('topic.removeRepo', { topicId: f.id, workspaceId: w.id, deleteBranch, force }),
  )
  if (!res) return false
  if (!res.ok) {
    if (!res.forceable) {
      toast('error', res.detail)
      return false
    }
    state.pendingConfirm = {
      title: 'Remove ' + w.name + ' and lose its commits?',
      body: [res.detail],
      verb: 'Discard',
      done: 'Removed ' + w.name + ' from “' + f.name + '”',
      danger: true,
      run: () => askRemoveRepoPlan(f, w, deleteBranch, true),
    }
    return false
  }
  if (res.plan) {
    state.pendingConfirm = {
      title: 'Remove ' + w.name + ' from "' + f.name + '"?',
      body: res.warnings,
      verb: 'Remove',
      done: 'Removed ' + w.name + ' from “' + f.name + '”',
      danger: true,
      plan: res.plan,
    }
    return false
  }
  return true
}

/**
 * §7 — what a new worktree will be missing, before it is created.
 *
 * Tolerated on its own: a core older than this window answers `unknown_method`,
 * and losing the whole topic sheet over the seed section would be worse than
 * showing it without one.
 */
export async function previewSeed(
  slug: string,
  repoWorkspaceIds: string[],
): Promise<SeedProposal[]> {
  if (!state.activeProjectId || !slug) return []
  try {
    return await client.call('worktree.seedPreview', {
      projectId: state.activeProjectId,
      repoWorkspaceIds,
      slug,
    })
  } catch {
    return []
  }
}

/** §10 — what giving each worktree its own database would involve. */
export async function previewDatabase(
  slug: string,
  repoWorkspaceIds: string[],
): Promise<DatabasePlan[]> {
  if (!state.activeProjectId || !slug) return []
  try {
    return await client.call('database.preview', {
      projectId: state.activeProjectId,
      repoWorkspaceIds,
      slug,
    })
  } catch {
    return []
  }
}

/** §3.7 — opening a topic is a plan like any other: previewed, then applied. */
export async function openTopic(input: {
  name: string
  setup: 'branch' | 'isolated'
  repoWorkspaceIds?: string[]
  base?: string
  bases?: Record<string, string>
  branch?: string
  ticket?: TicketRef
  seed?: SeedProposal[]
  rememberSeed?: boolean
  cloneDatabase?: boolean
}): Promise<void> {
  if (!state.activeProjectId) return
  const res = await guard(() =>
    client.call('topic.open', { projectId: state.activeProjectId!, ...input }),
  )
  if (!res) return
  state.topicDialogOpen = false
  // Asked as the question it is, like a push: the name, what becomes of the
  // repositories, and the commands one click away. It came up as a bare plan
  // headed "Open topic" with an Apply button and a line about restore points,
  // none of which was what had just been asked for.
  const branch = input.branch ?? slugify(input.name)
  const name = input.name || branch
  const n = res.plan.repos?.length ?? input.repoWorkspaceIds?.length ?? 1
  // "Open s?" read as opening a folder called s. The question is about making
  // something: a topic, by its name, and then what that does to the code.
  const onBranch = (input.branch ? 'the branch ' : 'a new branch ') + branch
  openingNames.set(res.plan.planId, { projectId: state.activeProjectId!, name })
  state.pendingConfirm = {
    title: 'Create the topic "' + name + '"?',
    body: [
      input.setup === 'branch'
        ? (n === 1
            ? 'The repository switches to ' + onBranch + '.'
            : 'Each of the ' + n + ' repositories switches to ' + onBranch + '.')
        : (n === 1
            ? 'The repository gets ' + onBranch + ', checked out in a folder of its own. The repository itself is not touched.'
            : 'Each of the ' + n + ' repositories gets ' + onBranch + ', checked out in a folder of its own. The repositories themselves are not touched.'),
      ...res.plan.warnings,
      ...(res.plan.tracker ? [trackerSentence(res.plan.tracker)] : []),
      // §7 — said once here; the lines themselves are under the commands.
      ...(res.plan.after?.length
        ? ['Then ' + res.plan.after.length + ' setup command' + (res.plan.after.length === 1 ? '' : 's') + ' from cockpit.yaml.']
        : []),
    ],
    verb: 'Create topic',
    done: 'Created topic “' + name + '”',
    doneLines: ['on ' + onBranch.replace(/^the |^a /, '')],
    danger: false,
    plan: res.plan,
  }
}

/**
 * §8 — an exclusive runtime held elsewhere is a refusal, not a failure. The
 * second call is the user answering "yes, park the other one".
 */
/**
 * §8 — what to say after starting, now that starting reports what happened.
 *
 * "started" was the only outcome this could ever announce, because `up`
 * answered before the server had done anything. It can now come back three
 * ways, and each one is a different sentence: it is serving, it is still
 * coming up, or it died and here is what it said.
 */
type Started = {
  name: string
  ok: boolean
  status: string
  log: string
  url?: string | null
  waitedMs?: number
  /** The checkout it came up in, when the headline should say so. */
  where?: string
  /** Facts that say more than `url` alone — one per server of a checkout started whole. */
  lines?: string[]
}

function reportStart(res: { servers: Started[] }, title?: string): void {
  const failed = res.servers.filter((r) => !r.ok)
  const starting = res.servers.filter((r) => r.ok && r.status === 'starting')
  const up = res.servers.filter((r) => r.status === 'up')

  if (failed.length) {
    // The name and the last line it wrote: enough to know which repository
    // broke and why, without opening anything.
    const first = failed[0]!
    const lines = first.log.split('\n').filter(Boolean)
    const why = lines.slice(-1)[0] ?? 'it exited before it answered'
    // The last line says which failure it was; the tail says why. It used to
    // be 160 characters of the first and nothing of the second.
    toast('error', first.name + ' did not start — ' + why.slice(0, 160), {
      ...(lines.length > 1 ? { detail: lines.slice(-40).join('\n') } : {}),
      ...(failed.length > 1
        ? { action: { label: 'See all ' + failed.length, run: () => { state.reviewTool = 'output' } } }
        : {}),
    })
    // The rest of the reason is one click away rather than in a toast.
    state.reviewTool = 'output'
    if (state.view === 'agent') state.view = 'split'
    return
  }
  if (starting.length) {
    toast('info', starting.map((r) => r.name).join(', ') + ' — still starting, no answer yet', {
      icon: 'clock',
      lines: starting.flatMap((r) => r.lines ?? (r.url ? [shortUrl(r.url)] : [])),
    })
    return
  }
  // Where it answers and how long it took: the two things you would go and
  // look up next.
  const at = (r: Started) =>
    [r.url ? shortUrl(r.url) : null, r.waitedMs ? 'ready in ' + span(r.waitedMs) : null].filter(Boolean).join(' · ')
  if (up.length === 1) {
    const r = up[0]!
    toast('ok', r.name + ' is up' + (r.where ? ' in ' + r.where : ''), {
      icon: 'server',
      lines: r.lines ?? [at(r)].filter(Boolean),
    })
    return
  }
  toast('ok', (title ? title + ': ' : '') + (up.length ? up.length + ' servers up' : 'up'), {
    icon: 'server',
    lines: up.flatMap((r) => r.lines?.map((l) => r.name + ' · ' + l) ?? [[r.name, at(r)].filter(Boolean).join(' · ')]),
  })
}

/* ── what a stop says ──────────────────────────────────────────────── */

/** `http://localhost:3000/` → `localhost:3000`: the part anyone reads. */
function shortUrl(url: string): string {
  return url.replace(/^https?:\/\//, '').replace(/\/$/, '')
}

/** "1.4s", "38s", "12m", "2h 14m", "3d 2h" — how long something ran or took. */
function span(ms: number): string {
  if (ms < 10_000) return (ms / 1000).toFixed(1).replace(/\.0$/, '') + 's'
  const sec = Math.round(ms / 1000)
  if (sec < 60) return sec + 's'
  const m = Math.floor(sec / 60)
  if (m < 60) return m + 'm'
  const h = Math.floor(m / 60)
  if (h < 24) return h + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : '')
  return Math.floor(h / 24) + 'd' + (h % 24 ? ' ' + (h % 24) + 'h' : '')
}

function portIn(w: Workspace, server: string): number | null {
  return w.runtime?.ports.find((p) => p.name === server)?.port ?? null
}

/** One server about to go down, read before it does — afterwards there is nothing left to read. */
type Going = { server: string; where: string; repo: string; port: number | null; startedAt: number | null }

function runningIn(w: Workspace, only?: string[]): Going[] {
  const first = new Map<string, number>()
  for (const p of w.runtime?.processes ?? []) {
    if (only && !only.includes(p.label)) continue
    first.set(p.label, Math.min(first.get(p.label) ?? Infinity, p.startedAt))
  }
  // A named stop of something the probe has not seen yet still names it.
  for (const n of only ?? []) if (!first.has(n)) first.set(n, NaN)
  return [...first].map(([server, at]) => ({
    server,
    where: w.name,
    repo: w.repoName || w.name,
    port: portIn(w, server),
    startedAt: Number.isFinite(at) ? at : null,
  }))
}

/**
 * "Stopped web in api", then a line per server: its port, now free, and how
 * long it had been running. `title` names the whole (a topic) when there is one.
 */
function reportStop(gone: Going[], title?: string, after: string[] = []): void {
  const now = Date.now()
  const repos = new Set(gone.map((g) => g.repo))
  const facts = (g: Going) =>
    [g.port ? 'port ' + g.port + ' freed' : null, g.startedAt ? 'ran ' + span(now - g.startedAt) : null].filter(Boolean)
  let head: string
  let lines: string[]
  if (gone.length === 1 && !title) {
    const g = gone[0]!
    head = 'Stopped ' + g.server + ' in ' + g.where
    lines = [facts(g).join(' · ')].filter(Boolean)
  } else {
    head = 'Stopped ' + (title ?? (gone.length ? gone.length + ' servers' : 'servers')) +
      (!title && repos.size === 1 ? ' in ' + gone[0]!.where : '')
    lines = gone.map((g) => [...(repos.size > 1 ? [g.repo] : []), g.server, ...facts(g)].join(' · '))
  }
  toast('info', head, { icon: 'stop', lines: [...lines, ...after] })
}

/**
 * §8 — the switches mid-act, by workspace or topic id, and which way.
 *
 * `up` answers once the server has answered or died, which is a second or two
 * of a button that looked as if it had not been pressed — so it was pressed
 * again. While an id is here its switch is off and says what it is doing, and
 * every other way in (the row, the menus, the palette) is a no-op.
 */
export const runtimeBusy = reactive<Record<string, 'start' | 'stop'>>({})

async function switching(id: string, way: 'start' | 'stop', fn: () => Promise<void>): Promise<void> {
  if (runtimeBusy[id]) return
  runtimeBusy[id] = way
  try {
    await fn()
  } finally {
    delete runtimeBusy[id]
  }
}

export function startTopic(topicId: string): Promise<void> {
  return switching(topicId, 'start', () => startTopicNow(topicId))
}

async function startTopicNow(topicId: string): Promise<void> {
  const res = await guard(() => client.call('topic.start', { topicId, force: false }))
  if (!res) return
  if (!res.ok && res.conflicts.length) {
    // A port is held by another topic's servers. Nothing is lost by taking it
    // — they come back up on their own next time — so this is a question in
    // plain words, not a red one.
    state.pendingConfirm = {
      title: 'Stop what is holding the ports?',
      body: res.conflicts,
      verb: 'Stop it and start',
      done: 'started',
      danger: false,
      async run() {
        await switching(topicId, 'start', async () => {
          const forced = await guard(() => client.call('topic.start', { topicId, force: true }))
          if (!forced) return
          await refreshTopics()
          await refreshBoard()
          if (forced.stoppedTopics.length)
            toast('info', 'Stopped ' + forced.stoppedTopics.join(', ') + ' to free the ports', {
              icon: 'stop',
              lines: res.conflicts,
            })
          reportStart(forced, topicName(topicId))
          // `reportStart` says what came up, in more detail than a toast saying
          // "started" would, so the dialog's own word is not wanted on top of it.
          state.pendingConfirm = null
        })
        return false
      },
    }
    return
  }
  await refreshTopics()
  await refreshBoard()
  // A refusal with no servers behind it (a closed topic, nothing to start) has
  // only its own sentence to offer.
  if (!res.servers.length) {
    toast(res.ok ? 'info' : 'error', res.detail)
    return
  }
  reportStart(res, topicName(topicId))
}

function topicName(topicId: string): string | undefined {
  return state.topics.find((t) => t.id === topicId)?.name
}

/** §11 — the board is machine-wide, so anything that starts or stops refreshes it. */
export async function refreshBoard(): Promise<void> {
  const rows = await client.call('runtime.board', undefined).catch(() => null)
  if (rows) state.board = rows
}

/**
 * The history, and the live buffer for the same workspace let go of.
 *
 * Replies and pushes share one socket in order, so every chunk that arrived
 * before this answer is already inside it — keeping them would print them
 * twice. Whatever arrives after is new, and lands in `procOutput` again.
 */
export async function loadRuntimeLogs(workspaceId: string): Promise<ProcessLog[]> {
  const logs = (await client.call('runtime.logs', { workspaceId }).catch(() => null)) as ProcessLog[] | null
  if (!logs) return []
  dropLiveOutput(workspaceId)
  return logs
}

/** §8 — Clear: forgotten by the core too, so it stays cleared. */
export async function clearRuntimeLogs(workspaceId: string): Promise<boolean> {
  const res = await guard(() => client.call('runtime.clearLogs', { workspaceId }))
  if (!res) return false
  dropLiveOutput(workspaceId)
  return true
}

function dropLiveOutput(workspaceId: string): void {
  for (const [id, o] of Object.entries(state.procOutput)) if (o.workspaceId === workspaceId) delete state.procOutput[id]
}

/** §7 — `worktrees.setup` again, where it failed. Its output goes to the log pane. */
export async function rerunTopicSetup(topicId: string): Promise<void> {
  const res = await guard(() => client.call('topic.setup', { topicId }))
  if (!res) return
  if (!res.ok) toast('error', res.detail)
  showSetupLog()
}

/** Where a topic's setup writes: the log pane, beside the conversation. */
export function showSetupLog(): void {
  state.reviewTool = 'output'
  if (state.view === 'agent') state.view = 'split'
}

export function stopTopic(topicId: string): Promise<void> {
  return switching(topicId, 'stop', async () => {
    const gone = state.workspaces.filter((w) => w.topicId === topicId).flatMap((w) => runningIn(w))
    const res = await guard(() => client.call('topic.stop', { topicId }))
    if (!res) return
    await refreshTopics()
    await refreshBoard()
    reportStop(gone, topicName(topicId) ?? 'topic', ['Branches stay exactly where they are'])
  })
}

/**
 * §8 — start or stop one checkout's servers, from wherever the row is.
 *
 * The same three outcomes as a topic, reported the same way: this is the one
 * function behind the Start button on the bar and the play control on the row,
 * so they cannot drift into saying different things about the same act.
 */
/**
 * The switch, for every server on `start:` or for one named server.
 *
 * `name` null is the plain Start this has always been. Named, it is one
 * server — and `start:` is not consulted, which is what makes a server left
 * off that list reachable at all.
 */
export async function toggleWorkspaceRuntime(w: Workspace, name?: string | null): Promise<void> {
  if (!w.runtime) return
  const names = name ? [name] : undefined
  const label = name ?? w.name
  const running = name ? runningServers(w).has(name) : w.runtime.status === 'up' || w.runtime.status === 'starting'

  if (running) {
    await switching(w.id, 'stop', async () => {
      const gone = runningIn(w, names)
      const res = await guard(() => client.call('runtime.down', { workspaceId: w.id, ...(names ? { names } : {}) }))
      await refreshBoard()
      if (!res) return
      if (!res.ok) toast('warn', res.detail || 'Not everything in ' + w.name + ' stopped')
      else reportStop(gone)
    })
    return
  }
  await switching(w.id, 'start', async () => {
    const res = await guard(() => client.call('runtime.up', { workspaceId: w.id, ...(names ? { names } : {}) }))
    await refreshBoard()
    if (!res) return
    reportStart({ servers: [{ ...upFacts(w, res, names), name: label, where: name ? w.name : undefined }] })
  })
}

/**
 * §7 — the project's switch: every checkout given, as one act and one report.
 * Each checkout is held in `runtimeBusy` while it answers, as it is when
 * switched on its own.
 */
export async function switchWorkspaces(ws: Workspace[], way: 'start' | 'stop'): Promise<void> {
  const hosts = ws.filter(
    (w) => w.runtime && !runtimeBusy[w.id] &&
      (way === 'start' || w.runtime.status === 'up' || w.runtime.status === 'starting'),
  )
  if (!hosts.length) return
  for (const w of hosts) runtimeBusy[w.id] = way
  try {
    if (way === 'stop') {
      const before = hosts.map((w) => runningIn(w))
      const res = await Promise.all(hosts.map((w) => guard(() => client.call('runtime.down', { workspaceId: w.id }))))
      await refreshBoard()
      reportStop(before.filter((_, i) => res[i]?.ok).flat())
      return
    }
    // One after another, as a topic starts: ports are handed out as each
    // checkout comes up, and two at once could reach for the same one.
    const servers: Started[] = []
    for (const w of hosts) {
      const r = await guard(() => client.call('runtime.up', { workspaceId: w.id }))
      if (r) servers.push({ ...upFacts(w, r), name: w.name })
    }
    await refreshBoard()
    if (servers.length) reportStart({ servers })
  } finally {
    for (const w of hosts) delete runtimeBusy[w.id]
  }
}

/**
 * Which declared servers have a live process, read off the workspace itself.
 *
 * `RuntimeState.processes` is pushed with every probe and `declaredRuntime`
 * labels each process with the server's name, so this is current without
 * anything having to ask.
 */
export function runningServers(w: Workspace | null): Set<string> {
  return new Set((w?.runtime?.processes ?? []).map((p) => p.label))
}

/**
 * What a checkout's `up` came back with, plus — when it started more than one
 * server — a line per server with its port, so the toast can say which.
 */
function upFacts(w: Workspace, r: RuntimeUpResult, names?: string[]): Omit<Started, 'name'> {
  const fresh = state.workspaces.find((x) => x.id === w.id) ?? w
  const served = names ?? [...runningServers(fresh)]
  const took = r.waitedMs ? 'ready in ' + span(r.waitedMs) : null
  const lines =
    served.length > 1
      ? served.map((s) => [s, portIn(fresh, s) ? 'localhost:' + portIn(fresh, s) : null].filter(Boolean).join(' · '))
          .concat(took ? [took] : [])
      : undefined
  return { ok: r.ok, status: r.status, log: r.log, url: r.url, waitedMs: r.waitedMs, ...(lines ? { lines } : {}) }
}

/* ── which server the Start button switches ──────────────────────────
 *
 * The same habit the Run button keeps, and the same storage (see
 * `chosenCommand`): the last thing you asked for here is what the button is
 * pointed at next time. The difference is that servers have a meaningful
 * *all*, which is the default and is what `''` means — so a checkout nobody
 * has picked a server in behaves exactly as it did before any of this.
 */
const SERVER_KEY = 'cockpit.server'

const serverChoice = ref<Record<string, string>>(readChoice(SERVER_KEY))

/**
 * The name the button switches, or null for every server on `start:`.
 *
 * One declared server has no *all*: it is the whole list, so the button is
 * pointed at it by name — "All servers" over a list of one said nothing the
 * name did not. The topic's bar applies the same rule to its own list.
 */
export const chosenServer = computed<string | null>(() =>
  state.servers.length === 1
    ? state.servers[0]!.name
    : serverChoiceFor(activeWorkspace.value, state.servers),
)

/** The same choice for any checkout and its own list of servers. */
export function serverChoiceFor(w: Workspace | null, servers: { name: string }[]): string | null {
  if (!w) return null
  const want = serverChoice.value[runKeyFor(w)]
  // A name that is no longer declared is not a target; fall back to all of
  // them rather than to a button that refers to nothing.
  return want && servers.some((s) => s.name === want) ? want : null
}

/**
 * Point the button at a server — or at all of them — without switching
 * anything. The topic's button needs this half on its own: its *all* is the
 * topic's switch, not this checkout's.
 */
export function pointServer(w: Workspace, name: string | null): void {
  serverChoice.value = { ...serverChoice.value, [runKeyFor(w)]: name ?? '' }
  try {
    localStorage.setItem(SERVER_KEY, JSON.stringify(serverChoice.value))
  } catch {
    // Same as the Run button: no storage means the choice lasts the session.
  }
}

/** Switch it, and leave the button pointed at it. */
export async function chooseServer(name: string | null): Promise<void> {
  const w = activeWorkspace.value
  if (!w) return
  pointServer(w, name)
  await toggleWorkspaceRuntime(w, name)
}

/** §16 — refuses over unpushed work; removing the checkouts is its own plan. */
export async function closeTopic(topicId: string, removeWorktrees: boolean): Promise<void> {
  const res = await guard(() => client.call('topic.close', { topicId, removeWorktrees }))
  if (!res) return
  if (!res.ok) {
    toast('error', res.detail)
    return
  }
  if (res.plan) {
    state.pendingPlan = res.plan
    return
  }
  await refreshTopics()
  toast('ok', res.detail)
}

void host?.info?.().then((i) => {
  state.hostInfo = i
  if (i.intelOnArm) {
    toast('warn', 'This is the Intel build of Cockpit', {
      lines: ['On this Mac, Cockpit-' + i.version + '-arm64.dmg runs it and its browser 2 to 3 times faster'],
      action: { label: 'Download', run: () => openLink(RELEASES) },
    })
  }
})

/** Where the installers are. */
export const RELEASES = 'https://github.com/lucascashplannr/Cockpit/releases/latest'

/**
 * The service this window is talking to was started by a different app — in
 * practice, by the version before an update. It keeps running across the
 * update (§13), so until it is restarted the fixes in the new version that
 * live in the service are not there. A service started without an app (the
 * CLI) has no version to compare and is not flagged.
 */
export const serviceStale = computed(() => {
  const s = state.status
  const h = state.hostInfo
  if (!s || !h || s.version === 'unknown') return false
  return s.version !== h.version
})

/** Both logs, read on demand for the Service sheet. */
export async function readLogs(bytes = 64_000): Promise<{ service: LogTail | null; app: LogTail | null }> {
  const [service, app] = await Promise.all([
    client.call('core.logs', { bytes }).catch(() => null),
    host?.appLog ? host.appLog(bytes).catch(() => null) : Promise.resolve(null),
  ])
  return { service, app }
}

/**
 * A server that deploys itself from main (deploy/autodeploy.sh) says what it
 * last took; this window says so once per commit, when it connects again.
 */
const DEPLOY_SEEN_KEY = 'cockpit.deploySeen'
function noticeDeploy(status: CoreStatus): void {
  const d = status.deployed
  if (!d) return
  const where = hostName()
  let seen: Record<string, string> = {}
  try {
    seen = JSON.parse(localStorage.getItem(DEPLOY_SEEN_KEY) ?? '{}') ?? {}
  } catch {
    /* unreadable: start again */
  }
  const mark = d.sha + (d.ok ? '' : ':failed')
  if (seen[where] === mark) return
  localStorage.setItem(DEPLOY_SEEN_KEY, JSON.stringify({ ...seen, [where]: mark }))
  const line = d.sha.slice(0, 7) + ' ' + d.subject
  if (d.ok) toast('ok', 'Updated ' + where + ' from main', { icon: 'restart', lines: [line] })
  else toast('error', 'Could not update ' + where + ' from main', { lines: [line, ...(d.error ? [d.error] : [])] })
}

export async function refreshStatus(): Promise<void> {
  try {
    state.status = await client.call('core.status', undefined)
  } catch {
    /* disconnected: the banner already says so */
  }
}

/** Every repository fetched and looked at again — the Refresh in the rail and the palette. */
export async function refreshEverything(): Promise<void> {
  const r = await guard(() => client.call('core.reconcile', {}))
  if (!r) return
  toast('ok', 'Refreshed ' + r.changed + ' repositor' + (r.changed === 1 ? 'y' : 'ies'), {
    icon: 'restart',
    lines: ['fetched from origin and checked again'],
  })
}

export function revealLogs(): void {
  if (host?.revealLogs) void host.revealLogs()
  else toast('info', 'the logs are in ' + (state.status?.home ?? '~/.cockpit') + '/logs')
}

/**
 * §13 — stop the core over its own socket, then have the host spawn a fresh
 * one. Needed because this app starts the core detached: without it, picking
 * up new core code means finding a pid by hand.
 */
export async function restartCore(): Promise<void> {
  if (state.restarting) return
  if (remoteCore) return restartRemoteCore()
  if (!host?.restartCore) {
    toast('info', 'This window cannot start the service', { lines: ['Run `cockpit restart` in a terminal.'] })
    return
  }
  state.restarting = true
  try {
    // Asked to stop over its own socket, so it closes its terminals and says
    // so in the journal. Only while connected, and never waited on for long:
    // a frozen service is exactly the one being restarted, and the host takes
    // its port by force after this.
    if (state.connection === 'connected') {
      await Promise.race([
        client.call('core.shutdown', undefined).catch(() => null),
        new Promise((r) => setTimeout(r, 2500)),
      ])
    }
    const up = await host.restartCore()
    if (up) client.reconnectNow()
    // Up is the port answering; restarted is this window talking to it again.
    const back = up && (await connectedWithin(10_000))
    if (!back) {
      toast('error', 'The service did not start', {
        lines: ['Its log says why.'],
        action: { label: 'Show the log', run: openService },
      })
      return
    }
    await refreshStatus()
    const st = state.status
    toast('ok', 'Service restarted', {
      icon: 'restart',
      lines: st ? [[st.version, st.port ? 'port ' + st.port : null].filter(Boolean).join(' · ')] : [],
    })
  } finally {
    state.restarting = false
  }
}

/**
 * A core on a server is restarted by whatever runs it there (Compose's
 * `restart: unless-stopped`): asked to stop over its socket, then waited for.
 * Nothing on this machine is killed: the port here is at most a tunnel.
 */
async function restartRemoteCore(): Promise<void> {
  if (state.connection !== 'connected' && state.connection !== 'outdated') {
    client.reconnectNow()
    return
  }
  state.restarting = true
  try {
    const before = state.status?.pid
    await Promise.race([client.call('core.shutdown', undefined).catch(() => null), new Promise((r) => setTimeout(r, 2500))])
    // Gone first, then back: a reconnect before it has stopped would only find the old one.
    const until = Date.now() + 5000
    while (state.connection === 'connected' && Date.now() < until) await new Promise((r) => setTimeout(r, 200))
    client.reconnectNow()
    const back = await connectedWithin(30_000)
    await refreshStatus()
    if (!back || state.status?.pid === before) {
      toast('error', 'The service on ' + hostName() + ' did not come back', {
        lines: ['Whatever runs it there starts it again (docker compose).'],
      })
      return
    }
    toast('ok', 'Service restarted', { icon: 'restart', lines: [hostName()] })
  } finally {
    state.restarting = false
  }
}

/** `wss://cockpit.example.org` → `cockpit.example.org`: what a sentence names. */
export function hostName(): string {
  return coreTarget.url.replace(/^wss?:\/\//, '').replace(/\/.*$/, '')
}

/** Whether the window is talking to a service again before `ms` runs out. */
async function connectedWithin(ms: number): Promise<boolean> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (state.connection === 'connected') return true
    await new Promise((r) => setTimeout(r, 150))
  }
  return state.connection === 'connected'
}

/** §6 — the conversation is still there; the memory has moved on since. */
/**
 * §6 — the next turn, whether or not the engine is still on the last one.
 *
 * A live conversation is written into: the process is there with its stdin
 * open, and a turn said while it works is queued rather than refused. A
 * conversation whose process is gone is resumed, which hands the engine back
 * its own context. The composer does not have to know which it is.
 */
export async function sendTurn(
  sessionId: string,
  prompt: string,
  files: DraftFile[] = [],
): Promise<boolean> {
  const key = draftKey(null, sessionId)
  prompt = plainFileChips(prompt, key)
  const c = state.agents.find((x) => x.id === sessionId)
  if (c && stopAgentOnProtected(state.workspaces.filter((w) => c.workspaceIds.includes(w.id)), key)) return false
  rememberPrompt(prompt)
  if (c && isLive(c)) {
    const res = await guard(() =>
      client.call('agent.send', {
        sessionId, prompt, attachments: wire(files), options: engineOptions(key),
      }),
    )
    if (!res) return false
    if (!res.ok) {
      toast('error', res.reason)
      return false
    }
    // Queued says itself: the turn is drawn in the thread with "Queued" under it.
    return true
  }
  return resumeSession(sessionId, prompt, files)
}

/**
 * The composer's mode, picked with a conversation open.
 *
 * Said to its engine at once rather than with the next turn: switching Auto to
 * Manual while the agent is working means the rest of *this* turn. A refusal —
 * leaving Plan on a protected branch — puts the composer back where it was.
 */
export async function switchMode(sessionId: string, mode: PermissionMode, was: PermissionMode): Promise<void> {
  const res = await guard(() => client.call('agent.mode', { sessionId, mode }))
  if (!res || res.ok) return
  state.modes[draftKey(null, sessionId)] = was
  saveComposer()
  toast('error', res.reason)
}

/* ── §16, the undo ──────────────────────────────────────────────────────── */

/** "1 file" — the count and its noun, agreeing. */
function count(n: number, noun: string): string {
  return n + ' ' + noun + (n === 1 ? '' : 's')
}

/** What the files would do, as the sentence that says so. */
function filesSentence(plan: RevertPreviewEntry[], redo: boolean): string {
  const verb = redo ? 'come back' : 'go back'
  if (!plan.length) return redo ? 'No file changes with it.' : 'No file has changed since, so none move.'
  const files = plan.reduce((n, e) => n + e.files, 0)
  const ins = plan.reduce((n, e) => n + e.insertions, 0)
  const del = plan.reduce((n, e) => n + e.deletions, 0)
  const where = plan.length === 1 ? 'in ' + plan[0]!.name : 'across ' + plan.map((e) => e.name).join(', ')
  return count(files, 'file') + ' ' + (files === 1 ? verb + 's' : verb) + ' ' + where + ' (+' + ins + ' −' + del + ').'
}

/**
 * The files a turn went in with, back in the box it was written in.
 *
 * Under the handles they had, so the `#image` in the returned sentence is the
 * chip it was rather than plain text pointing at nothing. Read back from the
 * core's copy — the window never kept the bytes once they were sent. Anything
 * whose copy is gone is simply not there; the sentence still names it, and a
 * toast would be louder than the loss.
 */
async function restoreFiles(key: string, sent: Attachment[]): Promise<void> {
  const back = await readSentFiles(sent)
  // Only into a box that is still as it was left: something typed or dropped
  // in the meantime is theirs, and this does not get to reorder it.
  if (back.length && !state.attachments[key]?.length) state.attachments[key] = back
}

/** A sent turn's files, read back from the core's copy; one whose copy is gone is left out. */
export async function readSentFiles(sent: Attachment[]): Promise<DraftFile[]> {
  const back: DraftFile[] = []
  for (const a of sent) {
    const data = await guard(() => client.call('agent.attachment', { path: a.path }))
    if (!data) continue
    back.push({
      id: 'df_' + Math.random().toString(36).slice(2, 10),
      name: a.name,
      handle: a.handle,
      mediaType: a.mediaType,
      bytes: a.bytes,
      data,
      ...(a.pasted ? { pasted: true, text: fromBase64(data) } : {}),
      ...(a.pasted && a.quoted ? { quoted: a.quoted } : {}),
    })
  }
  return back
}

/**
 * A sent message on the clipboard, beside its plain words: what it said as
 * sent and the saved copies of what it went with, by path. Only a Cockpit
 * composer asks for this type; every other app reads the words.
 */
export const MESSAGE_MIME = 'application/x-cockpit-message'
export interface CopiedMessage {
  prompt: string
  attachments: Attachment[]
}

/** The words for everyone, the message for a composer: one copy, both kinds. */
export function copyMessage(plain: string, message: CopiedMessage): boolean {
  const put = (e: ClipboardEvent): void => {
    e.preventDefault()
    e.clipboardData?.setData('text/plain', plain)
    e.clipboardData?.setData(MESSAGE_MIME, JSON.stringify(message))
  }
  document.addEventListener('copy', put)
  try {
    return document.execCommand('copy')
  } finally {
    document.removeEventListener('copy', put)
  }
}

/**
 * What a message recalled with ↑ went with: its pictures, files, pasted text,
 * tickets and conversations, from the latest turn that sent those words, in
 * any conversation. Read from the core's saved copies, the paths the turn
 * keeps, so the history itself holds only words. A copy that is gone (its
 * conversation deleted for good) is left out; the words still come back.
 */
export async function recalledFiles(prompt: string): Promise<DraftFile[]> {
  const t = prompt.trim()
  let best: AgentTurn | null = null
  for (const c of state.agents)
    for (const turn of c.history)
      if (turn.attachments?.length && turn.prompt.trim() === t && (!best || turn.startedAt > best.startedAt)) best = turn
  return best ? readSentFiles(best.attachments) : []
}

/**
 * §16 — undo from a turn, or redo the last undo, asked the way every other
 * question in the app is asked.
 *
 * It had a dialog of its own — a badge, a rule under the title, an amber
 * button — which made a reversible step look like the most dangerous thing on
 * screen. It is the same shape as Commit now: the question, their words
 * quoted, what happens in sentences, one button that says the verb.
 *
 * The files half is read from the core after the dialog is up; the button
 * waits for it, because an undo whose size is unknown is a gamble.
 */
export async function askUndo(sessionId: string, turn: AgentTurn, redo: boolean): Promise<void> {
  const conv = state.agents.find((a) => a.id === sessionId)
  const history = conv?.history ?? []
  // What leaves the thread with it: this turn, and what is still showing after it.
  const taking = redo
    ? history.filter((t) => t.undoneBy === turn.id).length
    : history.filter((t) => t.seq >= turn.seq && !t.undoneBy).length
  const later = taking - 1
  const convo = turn.forgettable

  const say = (files: string): string[] => {
    const lines: string[] = []
    if (redo) {
      lines.push(
        convo
          ? (taking > 1 ? 'The ' + count(taking, 'turn') + ' come back' : 'The turn comes back') +
              ' into the conversation, and the agent remembers them again.'
          : 'The files go back to how they were after this turn ran.',
      )
    } else if (convo) {
      lines.push(
        'The conversation goes back to before this was asked' +
          (later > 0 ? ', along with the ' + count(later, 'turn') + ' after it' : '') +
          '. The agent forgets ' +
          (later > 0 ? 'them' : 'it') +
          ' too.',
      )
    } else {
      lines.push('The files go back to how they were before this turn was asked.')
      lines.push(
        'This conversation began before undo could take the agent back as well, so the turns stay and the agent still remembers them.',
      )
    }
    lines.push(files)
    lines.push(redo ? 'Undo takes it all away again.' : 'Nothing is lost — Redo brings it all back.')
    return lines
  }

  const turnId = redo ? 'redo_' + turn.id : turn.id
  const title = redo
    ? convo && taking > 1
      ? 'Bring back ' + count(taking, 'turn') + '?'
      : 'Bring this turn back?'
    : convo && later > 0
      ? 'Undo this turn and the ' + count(later, 'turn') + ' after it?'
      : 'Undo this turn?'

  const q: PendingConfirm = {
    title,
    quote: turn.prompt,
    body: say(redo ? 'Reading what would come back…' : 'Reading what would change…'),
    verb: redo ? 'Redo' : 'Undo',
    done: redo ? 'Brought back' : 'Undone',
    danger: false,
    waiting: true,
    run: async () => {
      const r = await guard(() => client.call('agent.undo', { sessionId, turnId: turn.id, redo }))
      if (!r) return false
      if (!r.ok) {
        toast('error', r.detail)
        return false
      }
      q.done = r.detail
      // What was taken back is what you were about to rephrase, most of the
      // time: it goes back in the box — unless the box already has something
      // in it, which is never thrown away for this.
      if (!redo && convo && conv) {
        const key = draftKey(conv.scope, conv.id)
        if (!(state.drafts[key] ?? '').trim() && !state.attachments[key]?.length) {
          state.drafts[key] = turn.prompt
          void restoreFiles(key, turn.attachments ?? [])
        }
      }
      return true
    },
  }
  state.pendingConfirm = q

  const plan = (await guard(() => client.call('agent.revertPreview', { sessionId, turnId }))) ?? []
  // Only if it is still the same question: the dialog can be dismissed, or
  // another turn asked about, while this was in flight.
  const open = state.pendingConfirm
  if (!open || toRaw(open) !== q) return
  // A turn a Fork copied in: what it did to the files happened in the
  // conversation it came from, and stays.
  open.body = say(
    turn.branched && !plan.length
      ? 'The files stay as they are — this turn came from the conversation this one was forked from.'
      : filesSentence(plan, redo),
  )
  // Nothing at all to do is a real answer, not an error: an undo that could
  // only move the files, over files that have not moved.
  if (!convo && !plan.length) {
    open.body = ['The files are already in that state — there is nothing to put back.']
    return
  }
  open.waiting = false
}

/**
 * §16 — Fork: a new conversation holding this one up to and including a turn,
 * opened in a tab of its own with an empty box. The original stays as it is.
 *
 * Not asked first: nothing is changed or thrown away, and the fork is one ×
 * away from gone.
 */
export async function forkConversation(sessionId: string, turnId: string): Promise<void> {
  const r = await guard(() => client.call('agent.fork', { sessionId, turnId }))
  if (!r) return
  if (!r.ok) {
    toast('error', r.reason)
    return
  }
  const from = state.agents.find((a) => a.id === sessionId)
  const made = state.agents.find((a) => a.id === r.sessionId)
  if (made) openConversation(made)
  else if (from) pinThread(from.scope, r.sessionId)
  toast('info', 'Forked ' + quoted(sessionId) + ' into a new tab', { icon: 'fork' })
}

/**
 * An engine's name as it is written, not as it is keyed.
 *
 * The ids are lowercase because they are ids — they key a binary on PATH and
 * a row in the database. Claude and Codex are products with names, and a chip
 * that says `claude` reads as a command someone forgot to capitalise. The id
 * is untouched; only what the window prints changes.
 */
export function engineName(id: string): string {
  return id.charAt(0).toUpperCase() + id.slice(1)
}

/** The mode of one box: its own, or the one a new conversation starts from. */
export function modeFor(key: string): PermissionMode {
  return state.modes[key] ?? state.engineOptions.permissionMode
}

/**
 * Picked in a thread, it is that thread's alone. Picked on the invitation, it
 * is also what the next conversation starts from — unless it is Plan or
 * Bypass, which are decisions about one piece of work.
 */
export function pickMode(key: string, mode: PermissionMode): void {
  state.modes[key] = mode
  if (key.startsWith('new:') && kept(mode)) state.engineOptions.permissionMode = mode
  saveComposer()
}

/** What the composer of one box currently says, in the shape the core takes. */
export function engineOptions(key: string): EngineOptions {
  const o = state.engineOptions
  return { model: o.model, effort: o.effort, permissionMode: modeFor(key) }
}

export async function resumeSession(
  sessionId: string,
  prompt: string,
  files: DraftFile[] = [],
): Promise<boolean> {
  const c = state.agents.find((x) => x.id === sessionId)
  const together = !!c && !!state.alongside[scopeKey(c.scope)]
  const res = await guard(() =>
    client.call('agent.resume', {
      sessionId,
      prompt,
      options: engineOptions(draftKey(null, sessionId)),
      attachments: wire(files),
      alongside: together,
    }),
  )
  if (!res) return false
  if ('denied' in res) {
    toast('error', res.reason)
    return false
  }
  if (together && c) delete state.alongside[scopeKey(c.scope)]
  toast('info', 'Resumed ' + quoted(sessionId), { icon: 'play' })
  return true
}

export const busy = ref(false)


/** The service's section of Settings: version, PATH, engines, logs. */
export function openService(): void {
  state.settingsSection = 'service'
  state.settingsOpen = true
}

/* ── the engine's own version ─────────────────────────────────────────── */

/** An update is under way. Here rather than in the sheet, which may be closed meanwhile. */
export const engineUpdating = ref(false)
/** Counts finished updates: what shows the engine's models asks again. */
export const engineUpdates = ref(0)

/** `claude update` where the service runs; the outcome is said in a toast. */
export async function updateEngine(): Promise<void> {
  if (engineUpdating.value) return
  engineUpdating.value = true
  try {
    let r = await client.call('agent.updateEngine', undefined)
    // A long download outlasts one call: the same update is asked after again.
    while (r.state === 'running') r = await client.call('agent.updateEngine', undefined)
    if (r.state === 'updated') {
      toast('ok', 'Claude Code updated to ' + r.to, r.from ? { lines: ['It was ' + r.from + '.'] } : undefined)
    } else if (r.state === 'current') {
      toast('info', 'Claude Code is already up to date' + (r.version ? ' (' + r.version + ')' : ''))
    } else {
      toast('error', 'Claude Code was not updated', { lines: r.lines })
    }
  } catch (e) {
    toast('error', 'Claude Code was not updated', { lines: [e instanceof Error ? e.message : String(e)] })
  } finally {
    engineUpdating.value = false
    engineUpdates.value++
  }
}

/* ── Accounts ─────────────────────────────────────────────────────────── */

/** Asked of the service; `refresh` asks each engine again who is signed in. */
export async function loadAccounts(refresh = false): Promise<AccountsState | null> {
  try {
    state.accounts = await client.call('accounts.list', { refresh })
  } catch {
    // An older service has no accounts: the composer then offers engines as before.
    state.accounts = null
  }
  return state.accounts
}

/** The plan limits of every Claude account; the service caches them briefly. */
export async function loadLimits(refresh = false): Promise<void> {
  try {
    state.accountLimits = (await client.call('accounts.limits', { refresh })).accounts
  } catch {
    // An older service: no bars.
  }
}

export function limitsOf(id: string | null | undefined): AccountLimits | null {
  return id ? (state.accountLimits?.find((l) => l.accountId === id) ?? null) : null
}

/** The account closest to any of its limits, once there are two to compare. */
export function nearestLimit(): string | null {
  const read = (state.accountLimits ?? []).filter((l) => l.limits.length)
  if (read.length < 2) return null
  const top = (l: AccountLimits) => Math.max(...l.limits.map((x) => x.percent))
  return read.reduce((a, b) => (top(b) > top(a) ? b : a)).accountId
}

/** The agent accounts a conversation can run as: installed, and signed in. */
export function agentAccounts(): Account[] {
  return (state.accounts?.accounts ?? []).filter((a) => (a.kind === 'claude' || a.kind === 'codex') && !a.missing)
}

export function accountById(id: string | null | undefined): Account | null {
  return id ? (state.accounts?.accounts.find((a) => a.id === id) ?? null) : null
}

function topicOfScope(scope: AgentScope): string | null {
  if (scope.kind === 'topic') return scope.topicId
  if (scope.kind === 'workspace') return state.topics.find((t) => t.workspaceIds.includes(scope.workspaceId))?.id ?? null
  return null
}

/**
 * The account the next conversation on this scope runs as: the one picked in
 * the composer, else the topic's, else the project's, else the default. Null
 * when the service holds no accounts (an older one), and the engine picker
 * decides as it used to.
 */
export function accountFor(scope: AgentScope | null): Account | null {
  if (!state.accounts) return null
  const uses = state.accounts.uses
  const topic = scope ? topicOfScope(scope) : null
  const project = scope ? projectOfScope(scope) : null
  const chain = [
    scope ? state.accountChoice[scopeKey(scope)] : undefined,
    topic ? uses.topics[topic] : undefined,
    project ? uses.projects[project] : undefined,
    uses.default ?? undefined,
  ]
  for (const id of chain) {
    const a = id ? accountById(id) : null
    if (a && (a.kind === 'claude' || a.kind === 'codex') && !a.missing) return a
  }
  // Nothing chosen anywhere: the machine's login, unless it is signed out and
  // another account is not.
  const machine = accountById('claude')
  return machine?.signedIn ? machine : (agentAccounts().find((a) => a.signedIn) ?? machine)
}

/** On the wire, the machine's own login is null. */
export function accountWire(a: Account | null): string | null | undefined {
  if (!a) return undefined
  return a.machine ? null : a.id
}

/** The account a running conversation is on, as the list shows it. */
export function accountOfConversation(c: Conversation): Account | null {
  return accountById(c.account ?? c.engine)
}

export function chooseAccount(scope: AgentScope, id: string): void {
  state.accountChoice[scopeKey(scope)] = id
}

/** From the next turn on; the service lets an idle process go to make it so. */
export async function setConversationAccount(c: Conversation, id: string): Promise<void> {
  const a = accountById(id)
  if (!a) return
  const r = await guard(() => client.call('agent.setAccount', { sessionId: c.id, accountId: accountWire(a) ?? null }))
  if (r && !r.ok) toast('error', r.reason)
}

/** Which account the default, a project or a topic starts with. */
export async function useAccount(scope: 'default' | 'project' | 'topic', id: string | undefined, accountId: string | null): Promise<void> {
  const r = await guard(() => client.call('accounts.use', { scope, id, accountId }))
  if (r) state.accounts = r
}

// Last in the module: it reads `browserKey`, whose inputs are declared above.
/**
 * A conversation begun in a place the person was previewing in takes the
 * place's page (core `adopt`): it stays on screen, and it is the page the
 * agent then drives, not an empty one. Only within one place: going to
 * another place's conversation moves nothing.
 */
watch(browserKey, (k, was) => {
  if (!k || !was?.startsWith('place:') || k.startsWith('place:')) return
  if (activeWorkspace.value?.id !== was.slice('place:'.length)) return
  void client.call('browser.adopt', { from: was, to: k }).catch(() => false)
})
