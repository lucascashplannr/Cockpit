/**
 * §13 rule 1 — "L'interface n'a pas de système de fichiers."
 * Every read, list, write, spawn and terminal goes through this contract.
 * Only the address changes when the core moves to another machine (§10 C).
 */
import type { PROTOCOL_VERSION } from './protocol-version.js'
import type { CockpitEvent } from './events.js'
import type { EngineInfo, EngineUpdate } from './engine-models.js'
import type {
  AddRepoSource, AgentAnswers, AgentLoadout, AgentScope, AttachmentInput, BranchRef, Conversation, ConversationMark, ConversationMarkKind, ConversationSummary, LoadoutChoice, PermissionMode, SkillInfo, SkillWhere,
  CockpitSettings, ConflictFile, ContextBreakdown, ConversationCompaction, ConflictProposal, ReviewStatus,
  CommandRunResult, CommitDetail, CommitGraph, FileBlame, CommitPreview, CoreStatus, Declaration, Declarations, DeclaredCommand,
  DeclaredServer, MovedProject, MoveJob, MovePlan,
  DatabasePlan,
  DiffFile, Topic,
  DocsInfo, DocsPage, DocsProposalSet, DocsSignals, ErasedMemory, FileDiff, GitOperation, MemoryDoc, MemorySummary, NewProjectSource, ProcessLog, Project, RuntimeUpResult,
  ProjectSettings, SearchHit, SeedProposal, StashEntry,
  TicketDetail, TicketEvent, TicketMove, TicketPlaces, TicketProblem, TicketRef, TicketSummary, TicketsStatus, TrackerChoice,
  Workspace,
  AccountLimits, AccountSignIn, AccountsState, HostedRepo,
} from './model.js'

/**
 * The facts about one checkout that are read once, when someone asks.
 *
 * Workspaces are probed rather than recorded (§3.4), so there is no "added at"
 * to read back. The folder's own creation time is the honest stand-in: for a
 * branch Cockpit opened it is exactly when that happened, and for a repository
 * it is when it was cloned onto this machine.
 */
export interface WorkspaceDetails {
  /** Birth time of the folder, or null where the filesystem does not keep one. */
  createdAt: number | null
  /** `origin`'s URL — where the code came from and where a push goes. */
  remoteUrl: string | null
  /** The commit HEAD is on. */
  head: { sha: string; subject: string; author: string; at: number } | null
}

/**
 * §11 — one row of "what is running on this machine, and whose is it".
 *
 * The port allocator has always been able to list its assignments, and the
 * window has never asked: `ports.map` answers in project and workspace ids,
 * which is not something a person can read. This is the same information with
 * the names resolved and the health attached, which is the whole of the
 * question "which of my worktrees is on which port".
 */
export interface ServerBoardRow {
  workspaceId: string
  workspace: string
  projectId: string
  project: string
  /** The topic this checkout belongs to, when it belongs to one (§4). */
  topic: string | null
  branch: string | null
  impl: string
  status: string
  url: string | null
  ports: { name: string; port: number }[]
  /** Processes this core is supervising for it. */
  processes: number
}

/**
 * §7 — starting is allowed to refuse, and a refusal that does not say what to
 * do instead is a dead end. `remedy` is the offer the window can act on.
 */
/**
 * How the engine is asked to run: chosen in the composer, remembered by the
 * window, and passed again on resume so a thread stays on the model it was
 * started with. Not persisted core-side — that would be a schema change for
 * something the window is the source of truth for anyway.
 */
export interface EngineOptions {
  /** An id or alias the engine understands: `opus`, `sonnet`, `haiku`. */
  model?: string
  /**
   * `low` | `medium` | `high` | `xhigh` | `max` | `ultracode`. The last is not
   * an engine flag: the core runs it at `max` and adds the keyword to each turn.
   */
  effort?: string
  /**
   * Who approves tool calls. Unlike the model and the effort, which wait for
   * the next turn, it applies to the one in flight.
   */
  permissionMode?: PermissionMode
  /** The old spelling of `permissionMode: 'plan'`, still read. */
  plan?: boolean
}

export type AgentStartResult =
  | { sessionId: string; restorePoints: { workspaceId: string; head: string }[] }
  | { denied: true; reason: string; remedy?: { kind: 'branch'; workspaceIds: string[] } }

/** One path a scope resolves to, and what running there would mean. */
export interface AgentScopePath {
  workspaceId: string
  name: string
  path: string
  /** Null for a folder with no repository at all (§7, last row of the table). */
  branch: string | null
  kind: string
  /** On its repository's default branch: allowed, but a restore point first. */
  onDefaultBranch: boolean
  /** Held by another session; this scope cannot start until it is released. */
  leasedBy: string | null
}

/** What `agent.start` would do with this scope, before it is asked to do it. */
/**
 * §7 — why a scope cannot be started on, said in terms a person can act on.
 *
 * This was a list of sentences already joined together — "Init — held by
 * agent:claude" — which named the internal holder string and nothing else: not
 * which conversation, not when, not whether anything was still running behind
 * it. A lock nobody can trace to a cause reads as the app being broken.
 *
 * One entry per *lease*, not per workspace: a topic-wide session holds one
 * lease over both its repositories, and saying the same sentence twice was the
 * loudest part of the banner.
 */
export interface ScopeBlock {
  leaseId: string
  /** Every workspace of this scope that this one lease covers, by name. */
  names: string[]
  /** The conversation holding it, when it is one this core still knows. */
  sessionId: string | null
  /** What that conversation was asked — the lease carries it already. */
  reason: string
  acquiredAt: number
  /**
   * Whether anything is actually running behind it.
   *
   * A lease can outlive its process — a core killed mid-turn leaves one for up
   * to its six-hour TTL — and that is a leftover to clear, not a colleague to
   * wait for. The two look identical until this says which.
   */
  live: boolean
  /**
   * §7 — the lock is held Alongside, or could be: a running conversation's
   * lock can be shared by starting this one Alongside. A leftover lock, or one
   * held by something other than a conversation, cannot.
   */
  shareable: boolean
  /** Already held Alongside. */
  shared: boolean
}

export interface AgentScopePreview {
  scope: AgentScope
  label: string
  paths: AgentScopePath[]
  /** Non-empty when a lease already covers part of the scope: start will refuse. */
  blocked: ScopeBlock[]
  /** Whether a topic memory / cross-repo CONTEXT.md will be prepended (§6). */
  preamble: { memory: boolean; context: boolean }
}

/** §3.7 — the size of what an undo would discard, per repository. */
export interface RevertPreviewEntry {
  workspaceId: string
  name: string
  files: number
  insertions: number
  deletions: number
}

/** The outcome of acting on a conflict — always carrying the state after. */
export interface GitResolveResult {
  ok: boolean
  detail: string
  /** Null once the operation is over; otherwise where it now stands. */
  operation: GitOperation | null
  /** Paths still carrying markers, when that is why it refused. */
  unresolved: string[]
  output: string
}

/** What a folder turns out to be, for a window that cannot look for itself. */
export interface FolderInfo {
  /** Absolute, resolved by the core. */
  path: string
  exists: boolean
  isDirectory: boolean
  /** Holds nothing but the odd `.DS_Store`. */
  empty: boolean
  /** `.git` is here — the one shape the project layout rules out (§7). */
  isRepo: boolean
  /** A worktree of a repository elsewhere: it cannot be moved on its own. */
  isWorktree: boolean
  /** Repositories one level down: the layout, already in place. */
  childRepos: string[]
  /** Its first remote, when it has one. */
  remote: string | null
  /** Already registered as a project — its id, or null. */
  projectId: string | null
}

/**
 * One folder on the core's machine, for a window that is somewhere else
 * (`host.browse`). Folders only: it exists to choose where things live.
 */
export interface FolderListing {
  /** The folder listed: the one asked for, or its nearest existing parent. */
  path: string
  /** What was asked for when it does not exist yet, so the window can keep it. */
  asked: string | null
  /** Null at the root. */
  parent: string | null
  /** Hidden ones left out. `repo` when it holds a `.git`. */
  dirs: { name: string; repo: boolean }[]
  /** Where to start from: the projects root, the Dev folder, home. */
  places: { label: string; path: string }[]
  /** Why the list is empty when it is not because the folder is. */
  error: string | null
}

export interface ConfigView {
  settings: CockpitSettings
  /**
   * Where projects go: the core's projects root when its deploy names one
   * (`COCKPIT_PROJECTS`), else the parent folder most of the registered ones
   * share. A suggestion for the Dev folder, never a value: nothing is created
   * at a path nobody confirmed.
   */
  suggestedDevRoot: string | null
}

export interface FileEntry {
  name: string
  path: string
  kind: 'file' | 'dir' | 'symlink'
  size: number
  /** Used for the mtime check before writing (§16, concurrence). */
  mtimeMs: number
  gitStatus: string | null
}

export interface PlanStep {
  title: string
  command: string
  cwd: string
  /** Destructive steps are rendered in red and require confirmation (§3.7). */
  destructive: boolean
  /**
   * The binary this step runs, when it is not git.
   *
   * A plan could only ever run git until a database had to be cloned per
   * worktree (§10, "une base par workspace"), and `mysqldump` is not git. It
   * is opt-in rather than inferred from the command string so that the narrow
   * property stays the default: a step with no `run` cannot execute anything
   * but git, whatever its text says.
   *
   * Secrets never appear here. A password reaches the process through the
   * environment, which §16 keeps out of the journal — so what is previewed is
   * exactly what the user should see, and nothing more.
   */
  run?: string
  /**
   * How to take this step back. A plan spanning several repos must not be left
   * half-applied: if step 3 fails, the undos of steps 1-2 run in reverse (§3.7).
   * A list, because undoing `git worktree add -b` is two commands, not one.
   * Each carries its own `run` for the same reason the step does: the undo of
   * `createdb` is `dropdb`, a different binary entirely.
   */
  undo?: { title: string; command: string; cwd: string; run?: string }[]
}

export interface PlanPreview {
  planId: string
  operation: string
  steps: PlanStep[]
  warnings: string[]
  /** Whether applying will first capture a restore point (§16). */
  capturesRestorePoint: boolean
  /** Every repository the plan touches, so the UI can say how wide it reaches. */
  repos?: string[]
  /**
   * §4 — a Catch up across a topic, repository by repository: what each one
   * replays onto, and how far behind it is there. `behind` is read off the
   * refs as they stand, before the plan's own fetch — zero means "nothing to
   * do as far as this clone knows", null that the base is not known here yet.
   */
  targets?: { workspaceId: string; name: string; onto: string; behind: number | null }[]
  /**
   * §3.7 — what a failed step means for the steps that already ran.
   *
   * `rollback` is all-or-nothing and the default: three worktrees of which one
   * failed is worse than none. `halt` stops and keeps what succeeded, which is
   * the only honest answer for a rebase — the conflict is a state to work in,
   * and undoing the two repositories that rebased cleanly to "recover" from it
   * would throw away the work the user is about to finish.
   */
  onFailure?: 'rollback' | 'halt'
  /**
   * §7 — `worktrees.setup`, resolved: what runs in the new worktrees once
   * the plan has applied. Not steps, because a failed `composer install` is
   * no reason to take the worktrees back — the topic stays, and says so.
   */
  after?: PlanStep[]
  /**
   * §5 — what the ticket this plan is about does in its tracker once the plan
   * has applied: a status it moves to. Not a step: Jira refusing it is no
   * reason to take back the branches, so it is made after, and said after.
   */
  tracker?: TicketMove & { projectId: string; topicId: string }
}

/**
 * What `git.apply` reports. A halted plan is not a failure: it is the plan
 * having reached something only a person can decide.
 */
export interface ApplyResult {
  ok: boolean
  output: string
  restorePoint: string | null
  /**
   * Set when a step stopped on a conflict rather than an error. The workspace
   * named is the one to open; `git.state` there has the detail.
   */
  conflict?: { workspaceId: string; repo: string; kind: string }
  /** Steps that never ran because an earlier one halted. */
  remaining?: number
}

/** Every method: params in, result out. */
export interface Rpc {
  'core.status': { params: void; result: CoreStatus }
  'core.reconcile': { params: { projectId?: string }; result: { changed: number } }
  'core.shutdown': { params: void; result: { ok: true } }
  /** The end of the service's own log file, for the Service sheet. */
  'core.logs': {
    params: { bytes?: number }
    result: { path: string; text: string; size: number; missing: boolean }
  }

  /** What moving these projects to a server would carry, and what stops it. */
  'move.plan': { params: { projectIds: string[] }; result: MovePlan[] }
  /** Moves them, one after another, to the core at `to`. Follow it with `move.status`. */
  'move.run': { params: { to: { url: string; token: string; name: string }; projectIds: string[] }; result: MoveJob }
  'move.status': { params: void; result: MoveJob | null }
  /** The projects this machine moved away. */
  'move.moved': { params: void; result: MovedProject[] }
  /** One of them, back in the list here. Its folder never left. */
  'move.bringBack': { params: { root: string }; result: Project }
  /** The receiving core's half: a package arrives in pieces, then is put in place. */
  'move.receive.begin': { params: { name: string; machine: string; bytes: number }; result: { moveId: string } }
  'move.receive.put': { params: { moveId: string; offset: number; data: string }; result: { received: number } }
  'move.receive.finish': { params: { moveId: string }; result: { ok: true } }
  'move.receive.status': {
    params: { moveId: string }
    result: { step: string; done: boolean; error: string | null; report: string[]; projectId: string | null }
  }

  'project.list': { params: void; result: Project[] }
  'project.add': { params: { root: string }; result: Project }
  'project.forget': { params: { projectId: string }; result: { ok: true } }
  'project.rescan': { params: { projectId: string }; result: Project }
  /** `name: null` clears the override and falls back to the manifest or folder. */
  'project.rename': { params: { projectId: string; name: string | null }; result: Project }
  /**
   * §15 — the machine's settings for one project. Merged, not replaced: the
   * window sends the field it changed and nothing else.
   */
  'project.settings': {
    params: { projectId: string; patch: Partial<ProjectSettings> }
    result: Project
  }
  /**
   * §16 — each repository's default branch, probed now, for the question a
   * new project asks: "protect main?". Probed rather than read off `GitState`,
   * which a repository created a second ago has not been given yet.
   */
  'project.defaultBranches': {
    params: { projectId: string }
    result: { repo: string; branch: string }[]
  }
  /**
   * Re-points the project at another folder. With `moveFiles`, the folder is
   * moved there first. The project's id is derived from its path, so the result
   * carries a new id — the caller must re-select it (§3.4).
   */
  'project.move': {
    params: { projectId: string; root: string; moveFiles: boolean }
    result: Project
  }
  /** To the system Trash, never `rm -rf`, and never over live or unpushed work. */
  'project.trash': { params: { projectId: string }; result: { ok: true; trashed: string } }
  /**
   * §7 — creates the folder layout, then registers what it created. `project.add`
   * takes what is already there; this one is the other half, and the only path
   * by which a repository ever lands one level below the project root rather
   * than at it. All or nothing: a clone that fails leaves no folder behind.
   */
  'project.create': {
    params: { name: string; parent: string; source: NewProjectSource }
    result: Project
  }

  /**
   * §7 — the second repository, and every one after it. It lands in
   * `<project>/<repo>`, beside the ones already there.
   *
   * The one project this cannot be done to as it stands is the one whose root
   * is itself a repository: there is nowhere to put a sibling. `wrapRootAs`
   * names the folder that repository moves into first, which frees the root —
   * it is required in that case and ignored in every other, so the caller has
   * to have said it out loud before anything moves.
   */
  'project.addRepo': {
    params: { projectId: string; source: AddRepoSource; wrapRootAs?: string | null }
    result: {
      project: Project
      /** Absolute path of the repository that just joined. */
      repoPath: string
      /** The folder the root repository was moved into, when it had to move. */
      wrapped: string | null
      /** Whether `repos:` in the manifest was updated to match (§5). */
      manifestUpdated: boolean
      /** `git init` worked, the first commit did not — usually no user.email. */
      note: string | null
    }
  }

  /**
   * §7 — the way back out: Cockpit forgets one repository of a project and
   * touches nothing on disk. Remembered on this machine only, so neither
   * detection nor a manifest's `repos:` brings it back.
   *
   * Refused while a topic still holds a branch of it, or while something runs
   * in it: its worktrees would leave the list with it, and a topic closed
   * afterwards would not know they were there.
   */
  'project.untrackRepo': { params: { projectId: string; workspaceId: string }; result: Project }
  /** `path` as `ProjectSettings.untrackedRepos` lists it. */
  'project.trackRepo': { params: { projectId: string; path: string }; result: Project }

  /**
   * §4 — repositories into the group `group`, its folder made under the
   * project root if it is not there yet; `null` moves them back out to the
   * root. The folders really move: their conversations, journal, checkpoints
   * and transcripts follow, and their branches are relinked. Refused while a
   * server runs or a conversation is open in any of them.
   */
  'project.group': { params: { projectId: string; workspaceIds: string[]; group: string | null }; result: Project }
  /** The group's folder renamed; `groupId` is the group's own workspace. */
  'project.renameGroup': { params: { projectId: string; groupId: string; name: string }; result: Project }
  /** Every repository of the group back to the project root, and its folder gone if nothing else is in it. */
  'project.ungroup': { params: { projectId: string; groupId: string }; result: Project }

  /**
   * §13 rule 1 — the window has no filesystem, so it cannot know whether the
   * folder someone just picked is a repository, is already the right shape, or
   * is a name already taken. It asks.
   */
  'project.inspect': { params: { path: string }; result: FolderInfo }
  /**
   * The folders in one folder on the core's machine. The window's folder
   * picker when the core is not on the window's machine; no path starts at
   * the Dev folder, the projects root, or home.
   */
  'host.browse': { params: { path?: string | null }; result: FolderListing }

  'config.get': { params: void; result: ConfigView }
  /** Only the keys present are written; the rest keep their value. */
  'config.set': { params: Partial<CockpitSettings>; result: ConfigView }

  'workspace.list': { params: { projectId?: string }; result: Workspace[] }
  'workspace.get': { params: { workspaceId: string }; result: Workspace | null }
  'workspace.probe': { params: { workspaceId: string }; result: Workspace }
  /**
   * What the details sheet shows that the probe does not carry: none of it
   * changes often enough to be worth probing on every refresh.
   */
  'workspace.details': { params: { workspaceId: string }; result: WorkspaceDetails | null }
  /**
   * `locate`: run nothing, say what would be opened (`path` for the editor
   * and the file manager, `url` for the browser). A window on another
   * machine than the core opens it itself.
   */
  'workspace.openIn': {
    params: { workspaceId: string; target: 'ide' | 'finder' | 'browser'; path?: string; locate?: boolean }
    result: { ok: boolean; detail?: string; path?: string; url?: string }
  }

  'topic.list': { params: { projectId?: string; includeArchived?: boolean }; result: Topic[] }
  'topic.get': { params: { topicId: string }; result: Topic | null }
  /**
   * §4 — opening a topic is one plan across N repositories, previewed before
   * anything is created and rolled back as a unit if any repo fails. The
   * topic is only recorded once that plan applies.
   */
  'topic.open': {
    params: {
      projectId: string
      name: string
      /**
       * Every topic has its memory whatever it is set up as (§6), so there is
       * no third level that adds one — `full` survives only in stored records
       * and old manifests, where it reads as `isolated`.
       */
      setup: 'branch' | 'isolated'
      /** Workspace ids of the main checkouts to span. Empty means all of them. */
      repoWorkspaceIds?: string[]
      /** Branch to fork from; defaults to each repo's own default branch. */
      base?: string
      /**
       * An existing branch to open the topic on, verbatim — it becomes the
       * slug, and `name` may then be empty. Reused where it is local, tracked
       * where it is only on origin, created from the base where it is neither.
       */
      branch?: string
      /** The base for one repository, by workspace id, where it differs from `base`. */
      bases?: Record<string, string>
      ticketUrl?: string
      /** The ticket the topic was made from, as the list showed it. Wins over `ticketUrl`. */
      ticket?: TicketRef
      /**
       * §7 — the local config to carry into each worktree, as approved by the
       * caller. Omit and only what `cockpit.yaml` declares is applied: a
       * detected proposal nobody has seen never writes to anyone's `.env`.
       */
      seed?: SeedProposal[]
      /** §5 — write that answer into cockpit.yaml, so the next one is free. */
      rememberSeed?: boolean
      /**
       * §10 — give each worktree its own copy of the data, so a migration run
       * in one cannot break the others. Off unless asked: it copies a whole
       * database, which is slow and costs the disk again.
       */
      cloneDatabase?: boolean
    }
    result: { plan: PlanPreview; topicId: string }
  }
  /**
   * §7 — what a new worktree would be missing, per repository, and the values
   * that must differ from the main checkout's. Detected from disk unless
   * `cockpit.yaml` already declares it, which the `source` field says.
   */
  'worktree.seedPreview': {
    params: { projectId: string; repoWorkspaceIds?: string[]; slug: string }
    result: SeedProposal[]
  }
  /**
   * §10 — what giving each worktree its own database would involve, read out
   * of each repository's own `.env`. Null entries are repositories that use
   * no database at all, which is most of them.
   */
  'database.preview': {
    params: { projectId: string; repoWorkspaceIds?: string[]; slug: string }
    result: DatabasePlan[]
  }
  /** Bring its runtimes up. Refuses when an exclusive runtime is held elsewhere. */
  'topic.start': {
    params: { topicId: string; force?: boolean }
    result: {
      ok: boolean
      detail: string
      stoppedTopics: string[]
      conflicts: string[]
      /**
       * §8 — one entry per repository asked to start, and what came of it. A
       * topic spanning three repositories where one server died is neither
       * started nor failed; it is this list, and the window can only name the
       * one that broke if it is told which one broke.
       */
      servers: {
        workspaceId: string
        name: string
        impl: string
        ok: boolean
        status: string
        detail: string
        url: string | null
        log: string
      }[]
    }
  }
  /** Take its runtimes down and free the exclusive resources. Worktrees stay. */
  'topic.stop': { params: { topicId: string }; result: { ok: boolean; detail: string } }
  /** §7 — run `worktrees.setup` again where it failed, read afresh from the manifest. */
  'topic.setup': { params: { topicId: string }; result: { ok: boolean; detail: string } }
  'topic.rename': { params: { topicId: string; name: string }; result: Topic }
  /**
   * The same for a repository, from its own checkout's row. Kept per
   * repository, so every window and a move into a group keep it.
   */
  'repo.mark': {
    params: { workspaceId: string; mark: { kind: ConversationMarkKind | null; note: string } | null }
    result: { ok: true; mark: ConversationMark | null } | { ok: false; reason: string }
  }
  /** §5 — the topic's ticket, linked after it was made; null unlinks it. Nothing changes on the ticket. */
  'topic.ticket': {
    params: { topicId: string; ticket: TicketRef | null }
    result: { ok: true } | { ok: false; reason: string }
  }
  /**
   * Where a person says a topic stands, and why. Null clears it, and so does a
   * mark with neither a kind nor a note. An inferred topic answers not ok.
   */
  'topic.mark': {
    params: { topicId: string; mark: { kind: ConversationMarkKind | null; note: string } | null }
    result: { ok: true; mark: ConversationMark | null } | { ok: false; reason: string }
  }
  /**
   * §16 — closing refuses over unpushed commits and live work; removing the
   * worktrees is a plan of its own, never a silent `rm -rf`.
   */
  'topic.close': {
    params: { topicId: string; removeWorktrees: boolean }
    result: { ok: boolean; detail: string; plan: PlanPreview | null }
  }
  /**
   * §4 — one plan that replays every repository the topic spans onto its
   * base. It stops at the first conflict and keeps what already replayed;
   * running it again after resolving picks up the rest.
   *
   * `base` is for every repository; `bases`, by workspace id, is for the one
   * that catches up from somewhere else. Neither named, each uses its own.
   */
  'topic.rebase': {
    params: { topicId: string; base?: string; bases?: Record<string, string> }
    result: { ok: boolean; detail: string; plan: PlanPreview | null }
  }
  /**
   * §4 — the step the lifecycle was missing: the topic branch goes onto the
   * base, in each repository's MAIN checkout, as one identifiable `--no-ff`
   * merge. Halts on the first conflict and keeps what already merged.
   */
  'topic.merge': {
    params: { topicId: string; push?: boolean; base?: string; bases?: Record<string, string> }
    result: { ok: boolean; detail: string; plan: PlanPreview | null; needsCatchUp?: boolean }
  }
  /**
   * §4 — every branch of the topic to origin, in one act.
   *
   * The counterpart of what the commit box deliberately does not do. One
   * message across two different diffs is a lie in one of them, so committing
   * is per repository; a push carries no words, so there is nothing to be
   * wrong about doing them together.
   */
  'topic.push': {
    params: { topicId: string }
    result: { ok: boolean; detail: string; plan: PlanPreview | null }
  }
  /**
   * §7 — the same push for a project conversation: the current branch of each
   * repository it is on, to origin, in one plan.
   */
  'project.push': {
    params: { workspaceIds: string[] }
    result: { ok: boolean; detail: string; plan: PlanPreview | null }
  }
  /**
   * §7 — the other direction: what origin holds of each repository's current
   * branch that the checkout does not, brought in, in one plan.
   */
  'project.pull': {
    params: { workspaceIds: string[] }
    result: { ok: boolean; detail: string; plan: PlanPreview | null }
  }
  /** Archiving is not a one-way door; this is how a closed topic comes back. */
  'topic.reopen': { params: { topicId: string }; result: { ok: boolean; detail: string } }
  /**
   * §4 — write the record an inferred topic never had.
   *
   * An inferred topic is a pattern in branch names, not an object: nothing
   * persists it, so there is nothing to name, park, close or delete. This is
   * the one verb that changes that, and it touches no branch and no checkout —
   * the group on screen stays exactly as it is and becomes the topic's
   * membership, probed as it always was.
   */
  'topic.adopt': { params: { topicId: string }; result: { ok: boolean; detail: string } }
  /**
   * §16 — the record goes for good. Refuses over anything that would lose work;
   * deleting a branch with unmerged commits is the one thing `force` unlocks,
   * because it is the one thing nothing can undo.
   */
  'topic.delete': {
    params: {
      topicId: string
      removeWorktrees: boolean
      deleteBranches: boolean
      /** §10 — drop the per-worktree databases. There is no Trash for those. */
      dropDatabases?: boolean
      force?: boolean
    }
    /**
     * `forceable` is the refusal saying it would take `force` — commits that
     * would be lost. Every other refusal is a state to fix, not a prompt to
     * click through, so the window never offers to override one.
     */
    result: {
      ok: boolean
      detail: string
      warnings: string[]
      forceable: boolean
      plan: PlanPreview | null
    }
  }

  /**
   * A topic's repositories after it exists. The ones of the project it could
   * still take in; then a plan that checks the topic's branch out beside the
   * others; and one that takes a checkout out (the branch stays unless asked).
   */
  'topic.addable': { params: { topicId: string }; result: { id: string; name: string }[] }
  'topic.addRepos': {
    params: { topicId: string; repoWorkspaceIds: string[]; base?: string; bases?: Record<string, string> }
    result: { plan: PlanPreview }
  }
  'topic.removeRepo': {
    params: { topicId: string; workspaceId: string; deleteBranch: boolean; force?: boolean }
    result: { ok: boolean; detail: string; warnings: string[]; forceable: boolean; plan: PlanPreview | null }
  }

  'fs.list': { params: { workspaceId: string; rel: string }; result: FileEntry[] }
  'fs.read': {
    params: { workspaceId: string; rel: string }
    result: { content: string; mtimeMs: number; truncated: boolean; binary: boolean }
  }
  /** An image's bytes, base64. `data` is null past the size the window will draw. */
  'fs.readImage': {
    params: { workspaceId: string; rel: string }
    result: { data: string | null; mediaType: string; bytes: number; mtimeMs: number }
  }
  'fs.write': {
    params: { workspaceId: string; rel: string; content: string; expectMtimeMs: number | null }
    result: { ok: boolean; conflict?: boolean; mtimeMs: number }
  }
  /** Renamed in its own folder; `path` is where it is now. Refused over something already there. */
  'fs.rename': { params: { workspaceId: string; rel: string; name: string }; result: { path: string } }
  /** An empty file or a folder, in `dir` (`''` for the top). */
  'fs.create': {
    params: { workspaceId: string; dir: string; name: string; kind: 'file' | 'dir' }
    result: { path: string }
  }
  /** To the system's Trash (§16). Refused on a repository over SSH, which has none. */
  'fs.trash': { params: { workspaceId: string; rel: string }; result: { ok: true } }
  'fs.tracked': { params: { workspaceId: string }; result: string[] }

  'search.text': {
    params: { workspaceIds: string[]; query: string; regex?: boolean; caseSensitive?: boolean; max?: number }
    result: { hits: SearchHit[]; truncated: boolean; engine: string }
  }

  'diff.files': { params: { workspaceId: string; base?: string }; result: DiffFile[] }
  'diff.file': { params: { workspaceId: string; path: string; base?: string }; result: FileDiff }

  /**
   * §16 — "revue humaine du diff avant tout commit". The review existed and
   * the commit did not, which left `topic.close` refusing over a state
   * nothing in the app could clear. One message, one commit per repository.
   */
  'git.commitPreview': {
    params: { topicId?: string; workspaceIds?: string[]; all: boolean }
    result: CommitPreview[]
  }
  'git.commit': {
    params: {
      topicId?: string
      workspaceIds?: string[]
      message: string
      all: boolean
      /** Only these files — one repository. */
      paths?: string[]
      /** Only these files, per workspace: a selection across repositories. Wins over `paths`. */
      pathsBy?: Record<string, string[]>
      amend?: boolean
      push?: boolean
    }
    result: { ok: boolean; detail: string; plan: PlanPreview | null; preview: CommitPreview[] }
  }
  /**
   * The last commit, taken back while no remote has it: a plan that resets
   * softly to its parent, so what it held returns as staged changes.
   */
  'git.undoCommit': {
    params: { workspaceId: string; hash: string }
    result: { ok: boolean; detail: string; plan: PlanPreview | null }
  }
  /** The last commit's full message, for an amend to start from. */
  'git.lastMessage': { params: { workspaceId: string }; result: string | null }

  /**
   * §16 — the message is drafted, never committed. The engine reads the diff
   * and proposes a sentence into the same field a person types in; what gets
   * committed is whatever stands there after they have read it. A draft that
   * arrives already committed would be an agent committing, which §16 forbids
   * and §12 could not attribute.
   */
  'git.draftMessage': {
    params: { topicId?: string; workspaceIds?: string[]; all: boolean; hint?: string; draftId?: string; paths?: string[]; pathsBy?: Record<string, string[]> }
    result: { ok: boolean; detail: string; message: string; engine: string; truncated: boolean; cancelled?: boolean }
  }
  /** Stops a running draft by the id it was started with; false when none was running. */
  'git.cancelDraft': { params: { draftId: string }; result: boolean }

  /**
   * §16 — every stash this app makes, listed where the work was taken from.
   * A stash nothing mentions is how uncommitted work disappears, which is the
   * reason the rebase plan uses `--autostash` and not a push/pop pair.
   */
  'git.stashList': { params: { topicId?: string; workspaceIds?: string[] }; result: StashEntry[] }
  'git.stash': {
    params: {
      topicId?: string
      workspaceIds?: string[]
      action: 'push' | 'pop' | 'apply' | 'drop'
      /** push only. */
      message?: string
      /** push only — untracked files come along, which is what "set aside" means. */
      includeUntracked?: boolean
      /** pop/apply/drop — the entry, in the workspace it belongs to. */
      workspaceId?: string
      ref?: string
    }
    result: { ok: boolean; detail: string; plan: PlanPreview | null }
  }

  /**
   * §2 — "on ne cache pas git". Every branch this checkout could be put on,
   * local and remote, with the tracking counts and — because this app hands
   * out worktrees — where each one is already checked out.
   */
  'git.branches': { params: { workspaceId: string }; result: BranchRef[] }
  'git.plan': {
    params: {
      workspaceId: string
      operation: 'rebase' | 'merge' | 'branch' | 'switch' | 'worktree' | 'push' | 'pull' | 'sync'
      args?: Record<string, string>
    }
    result: PlanPreview
  }
  'git.apply': { params: { planId: string }; result: ApplyResult }
  'git.undo': { params: { workspaceId: string }; result: { ok: boolean; detail: string } }
  /**
   * §3.7 — the state a stopped operation left behind, re-probed on every call.
   * Null means nothing is in progress, which is the answer most of the time.
   */
  'git.state': { params: { workspaceId: string }; result: GitOperation | null }
  /**
   * The three verbs that end a conflict. `continue` refuses over files still
   * carrying markers and stages the rest itself, so resolving in an editor is
   * enough — nobody has to remember `git add`.
   */
  'git.resolve': {
    params: { workspaceId: string; action: 'continue' | 'abort' | 'skip' }
    result: GitResolveResult
  }
  /** Marks paths resolved by hand — the escape hatch for a file meant to
   *  contain conflict markers, which `continue` refuses over on purpose. */
  'git.stage': { params: { workspaceId: string; paths: string[] }; result: GitResolveResult }
  /** §5 — the pull request of each checkout's branch. Cached briefly; `force` asks the host again. */
  'review.status': { params: { workspaceIds: string[]; force?: boolean }; result: ReviewStatus[] }
  /** Pushes the branch and opens a pull request into `target` (or finds the open one). */
  'review.open': {
    params: { workspaceId: string; title: string; body: string; target: string }
    result: { ok: boolean; detail: string; status: ReviewStatus | null }
  }
  /** Merges the open pull request on the host, where the project allows it. */
  'review.merge': { params: { workspaceId: string }; result: { ok: boolean; detail: string; status: ReviewStatus | null } }
  /** §3.7 — a conflicted file as hunks, each side named. Re-read every time. */
  'conflict.file': { params: { workspaceId: string; path: string }; result: ConflictFile }
  /** The model's resolution of each hunk, as text. Writes nothing. */
  'conflict.propose': { params: { workspaceId: string; path: string }; result: ConflictProposal }
  /** Re-merges one file, markers and all. */
  'conflict.restart': { params: { workspaceId: string; path: string }; result: { ok: boolean; detail: string } }
  /** One side of a file, whole, staged. A side that deleted it deletes it. */
  'conflict.take': {
    params: { workspaceId: string; path: string; side: 'ours' | 'theirs' }
    result: { ok: boolean; detail: string }
  }
  /** Writes a resolution, refused if the file moved since it was read. Not staged. */
  'conflict.save': {
    params: { workspaceId: string; path: string; content: string; expectMtimeMs: number | null }
    result: { ok: boolean; conflict?: boolean; mtimeMs: number }
  }
  /**
   * §16 — throwing away uncommitted work, whole files or one hunk. Never a bare
   * restore: what goes is stashed first, titled "Discarded …", and `entry` is
   * the stash commit that holds it, for `git.discardUndo`.
   */
  'git.discard': {
    params: {
      workspaceId: string
      paths?: string[]
      hunk?: { path: string; index: number; lines: { kind: 'context' | 'add' | 'del'; text: string }[] }
    }
    result: { ok: boolean; detail: string; entry: string | null }
  }
  'git.discardUndo': { params: { workspaceId: string; entry: string }; result: { ok: boolean; detail: string } }
  'git.log': {
    params: { workspaceId: string; limit?: number }
    result: { hash: string; subject: string; author: string; ts: number; refs: string }[]
  }
  /**
   * §2 — the Commits tool: what was committed and what was pushed, drawn as a
   * graph. `branch` is HEAD, its upstream and the base — how this branch sits
   * against the two things it is measured by; `all` is every branch and tag.
   */
  'git.graph': {
    /** `path` narrows it to one file's commits, followed across renames, on HEAD. */
    params: { workspaceId: string; scope: 'branch' | 'all'; limit?: number; path?: string | null }
    result: CommitGraph
  }
  /** §2 — the commit that last touched each line of a file, as it is on disk. */
  'git.blame': { params: { workspaceId: string; path: string }; result: FileBlame }
  'git.show': { params: { workspaceId: string; hash: string }; result: CommitDetail }
  'git.showFile': {
    params: { workspaceId: string; hash: string; path: string; oldPath?: string | null }
    result: FileDiff
  }

  /**
   * §8 — starts the servers and waits for them to answer, so the result is
   * what was observed rather than what was attempted. It can therefore take
   * as long as the server takes to boot; `status` distinguishes a server that
   * is up from one that is merely still coming up.
   */
  /**
   * `names` narrows it to those servers by name; omit it for the plain Start,
   * which is every server on `start:`. Named, `start:` is not consulted at all
   * — asking for a server by name is the answer to "should this one start".
   * A runtime with no named servers (a detected `node`, Herd, Compose) ignores
   * it and starts what it always starts.
   */
  'runtime.up': { params: { workspaceId: string; names?: string[] }; result: RuntimeUpResult }
  'runtime.down': {
    params: { workspaceId: string; names?: string[] }
    result: { ok: boolean; detail: string }
  }
  /**
   * §8 — the declared servers of this checkout, one row each, `start:` or not.
   *
   * Workspace-scoped for the same reason `commands.list` is: the same `web` is
   * a different process on a topic and on main, with a different port, and
   * only the checkout you are standing in says which.
   */
  'runtime.servers': { params: { workspaceId: string }; result: DeclaredServer[] }
  'runtime.health': { params: { workspaceId: string }; result: { status: string; detail: string } }
  'runtime.preview': { params: { workspaceId: string }; result: { kind: 'url' | 'qr' | 'none'; value?: string } }
  /**
   * §8 — what this workspace's servers have written, the ones that already
   * died included. The supervisor has captured this since it was written and
   * nothing has ever been able to read it, which is why a server that failed
   * to boot and one that booted looked identical from the window.
   */
  'runtime.logs': { params: { workspaceId: string }; result: ProcessLog[] }
  /** §8 — the output pane's Clear: what has been written so far is forgotten. */
  'runtime.clearLogs': { params: { workspaceId: string }; result: { ok: true } }

  /**
   * §8 — the declared one-shots available where you are standing. Listed per
   * workspace rather than per project because that is what decides where they
   * run: the same `build` is a different act in a topic and on main.
   */
  'commands.list': { params: { workspaceId: string }; result: DeclaredCommand[] }
  /**
   * §8 — what the project declares, for editing. Project-scoped, not
   * workspace-scoped: a declaration belongs to the repository or to the
   * project, never to the topic you happen to be standing in.
   */
  'declare.list': { params: { projectId: string }; result: Declarations }
  'declare.save': {
    params: { projectId: string; declaration: Declaration; previousName?: string }
    result: { ok: boolean; detail: string; manifestPath: string | null }
  }
  'declare.remove': {
    params: { projectId: string; kind: 'server' | 'command'; name: string }
    result: { ok: boolean; detail: string; manifestPath: string | null }
  }
  /** §8 — put one server on `start:` or take it off; project-wide, like the list. */
  'declare.setStart': {
    params: { projectId: string; name: string; inStart: boolean }
    result: { ok: boolean; detail: string; manifestPath: string | null }
  }
  /** §5 — stop guessing a server for this folder: `guess: { <repo>: false }`. */
  'declare.forgetGuess': {
    params: { projectId: string; repo: string }
    result: { ok: boolean; detail: string; manifestPath: string | null }
  }
  'commands.run': {
    params: { workspaceId: string; name: string; answers?: Record<string, string> }
    result: CommandRunResult
  }

  'ports.map': { params: void; result: { port: number; owner: string; name: string }[] }
  /**
   * §11 — every port this machine has handed out, with the workspace and topic
   * behind it resolved. `ports.map` answers in ids; this answers in names,
   * which is what a window showing "what is running where" needs.
   */
  'runtime.board': { params: void; result: ServerBoardRow[] }

  /**
   * Which engines are on PATH, and for `claude` the models the installed
   * version offers, as it lists them itself. `models` is absent when it did not
   * answer, which the window takes as "offer `CLAUDE_MODELS`" rather than none.
   */
  'agent.engines': { params: void; result: EngineInfo[] }
  /** `claude update`, run where the service runs. `running` means ask again. */
  'agent.updateEngine': { params: void; result: EngineUpdate }
  /**
   * §7 — the scope says what the session is for; the core resolves it to the
   * paths the lease is taken on. `workspaceIds` is still accepted for a caller
   * that only knows where it is standing, and is read as a workspace scope.
   */
  /** §6 — the skills on disk for these checkouts: the person's own, then each repository's. */
  'skills.list': { params: { workspaceIds: string[] }; result: SkillInfo[] }
  /** §6 — a new skill, written as the engine reads one. */
  /**
   * §6 — what Claude would load in these checkouts (skills, plugins,
   * sub-agents), asked of the engine without starting a conversation.
   */
  'skills.catalog': { params: { workspaceIds: string[]; fresh?: boolean }; result: AgentLoadout | null }
  'skills.create': {
    params: { name: string; description: string; body: string; where: SkillWhere }
    result: SkillInfo
  }
  /** §6 — every skill on this machine: yours, the claude.ai library, every repository's. */
  'skills.all': { params: undefined; result: SkillInfo[] }
  /** §6 — a skill's folder in the editor, or its SKILL.md shown in the file manager. */
  'skills.open': { params: { path: string; target: 'ide' | 'finder' }; result: { ok: boolean; detail?: string } }
  /** §6 — one of yours or a repository's, moved to the Trash. The library's are managed on claude.ai. */
  'skills.remove': { params: { path: string }; result: { name: string; trashedTo: string } }
  /** §6 — skills copied in from a folder or a .zip: one, or a folder of them. */
  'skills.import': {
    params: { from: string; where: SkillWhere }
    result: { imported: string[]; skipped: { name: string; reason: string }[] }
  }
  'agent.start': {
    params: {
      engine: string
      scope?: AgentScope
      /** Legacy form: one or more workspaces, read as `{ kind: 'workspace' }`. */
      workspaceIds?: string[]
      prompt: string
      setup?: string
      /** Scopes the session to a topic: its memory and CONTEXT.md are prepended. */
      topicId?: string
      options?: EngineOptions
      /** Screenshots and files put into the box with the prompt. */
      attachments?: AttachmentInput[]
      /**
       * §6 — `off`, `new`, or a memory's id. Absent: the topic's memory in a
       * topic, a new one anywhere else.
       */
      memory?: string
      /** §7 — share the folder with the conversation already running there. */
      alongside?: boolean
      /** §6 — instruction files and skills left out, and the docs it reads. */
      choice?: LoadoutChoice | null
      /** The agent account to run as; absent, the topic's, the project's, then the default. */
      account?: string | null
    }
    result: AgentStartResult
  }
  /**
   * §7 — what a scope would actually do, before it is asked to do it: which
   * paths, which of them are on a protected branch, and what the lease would
   * collide with. The window shows this under the composer so a refusal never
   * arrives after the prompt has been written.
   */
  'agent.preview': {
    params: { scope: AgentScope }
    result: AgentScopePreview
  }
  /**
   * §6 — the session is disposable, the memory is not. Resuming hands the
   * engine back its own conversation; starting fresh against the same memory
   * is the other half of the same idea.
   */
  'agent.resume': {
    params: {
      sessionId: string
      prompt: string
      options?: EngineOptions
      attachments?: AttachmentInput[]
      /** §7 — picked back up Alongside a conversation that started here meanwhile. */
      alongside?: boolean
    }
    result: AgentStartResult
  }
  /**
   * The bytes of one attachment, for a window that has to show it.
   *
   * Not a `file://` URL: in development the window is served over http and the
   * browser refuses to reach the disk from there, so a thumbnail that worked
   * in a release build would be a broken tile all through the writing of it.
   * Confined to the cockpit's own attachments directory — this reads a file
   * off a path the caller supplies, and everywhere else is not its business.
   *
   * Base64, and null when the path is outside that directory or gone.
   */
  'agent.attachment': { params: { path: string }; result: string | null }
  'agent.list': { params: void; result: Conversation[] }
  /**
   * Another conversation, summarised so it can be tagged into this one with
   * `@`. A summary and never the transcript: what was wanted, what was done,
   * what was decided and where it stands. Null when there is no such
   * conversation, or nothing was said in it.
   */
  'agent.summary': { params: { sessionId: string }; result: ConversationSummary | null }
  'agent.stop': { params: { sessionId: string }; result: { ok: true } }
  /**
   * §6 — `/next`: one turn in which the agent brings the shared memory
   * up to date. Answers once that turn has landed. `skipped` when there was
   * nothing to hand off — no turn yet, or the last one already was a handoff.
   */
  'agent.handoff': {
    params: { sessionId: string }
    result: { ok: true; skipped: boolean; docsSetId?: string | null } | { ok: false; reason: string }
  }
  /**
   * `/memorize` — the same note-taking turn, with the conversation kept.
   * Answers once the turn is sent; it lands in the thread like any other.
   */
  'agent.memorize': { params: { sessionId: string }; result: { ok: true } | { ok: false; reason: string } }
  /** Waits (at most ~90s) for the conversation's turns to land; call again if not `settled`. */
  'agent.settled': { params: { sessionId: string }; result: { settled: boolean } }
  /** §5 — the project's tracker as this machine can reach it; null when it has none. */
  'tickets.status': { params: { projectId: string }; result: TicketsStatus | null }
  /** Checks the account against the tracker before keeping it: the token in the keychain, the email in config. */
  'tickets.connect': {
    /** Jira: the Atlassian `email`. Trello: the API `key`. */
    params: { projectId: string; email?: string; key?: string; token: string }
    result: { ok: true; status: TicketsStatus } | { ok: false; reason: string }
  }
  'tickets.disconnect': { params: { projectId: string }; result: TicketsStatus | null }
  /** The Trello boards and Jira projects this machine's accounts can reach, for the Tickets picker. */
  'tickets.places': { params: Record<string, never>; result: TicketPlaces }
  /** The project's tracker: `tickets:` in cockpit.yaml, or this machine's settings without one. Null takes it away. */
  'tickets.setTracker': { params: { projectId: string; tracker: TrackerChoice | null }; result: Project }
  /** Open tickets (yours, or in an open sprint) when `q` is empty; else a key or text match. */
  'tickets.search': { params: { projectId: string; q?: string }; result: { tickets: TicketSummary[]; error: string | null } }
  /**
   * What `event` would do to the ticket, by the project's workflow and its
   * `tickets.moves`: null when it would do nothing, or Jira cannot say.
   */
  'tickets.plan': { params: { projectId: string; key: string; event: TicketEvent }; result: TicketMove | null }
  /** Makes a move worked out by `tickets.plan`, and links what it names. */
  'tickets.move': {
    params: { projectId: string; move: TicketMove; topicId?: string }
    result: { ok: boolean; detail: string }
  }
  /**
   * One ticket, read now. With `topicId`, the topic's stored status follows what it says.
   * `text` is the ticket as the agent's `ticket_read` answers it, and
   * `problem` what went wrong in the window's terms (both since 2.56).
   */
  'tickets.get': {
    params: { projectId: string; key: string; topicId?: string }
    result: { ticket: TicketDetail | null; error: string | null; text?: string; problem?: TicketProblem }
  }
  /** Every account Cockpit holds, checked now, and which one each project and topic uses. */
  'accounts.list': { params: { refresh?: boolean } | void; result: AccountsState }
  /** Each signed-in Claude account's plan limits, read briefly cached. `refresh` reads again past the cache. */
  'accounts.limits': { params: { refresh?: boolean } | void; result: { accounts: AccountLimits[] } }
  /**
   * A new agent account (a folder of its own), or an existing one signed in
   * again. Answers at once with the sign-in; `accounts.signInState` follows it.
   * `openHere`: the core shares the window's machine, so the engine may open
   * the browser itself and catch the answer without a pasted code.
   */
  'accounts.signIn': {
    params: { kind: 'claude' | 'codex'; name?: string; accountId?: string; openHere?: boolean }
    result: { ok: true; signIn: AccountSignIn } | { ok: false; reason: string }
  }
  'accounts.signInState': { params: { id: string }; result: AccountSignIn | null }
  /** The code the sign-in page showed, pasted back. */
  'accounts.signInCode': { params: { id: string; code: string }; result: { ok: true } | { ok: false; reason: string } }
  'accounts.signInCancel': { params: { id: string }; result: { ok: true } }
  /**
   * A code host or Jira account, checked against the service before it is
   * kept. The token goes to the keychain (or a 0600 file), never to config.
   * With `accountId`, that account is changed; an empty token keeps its own.
   */
  'accounts.saveToken': {
    params: {
      kind: 'github' | 'bitbucket' | 'jira' | 'trello'
      accountId?: string
      name?: string
      /** github.com, bitbucket.org/<workspace>, or a Jira site. Trello: ignored. */
      host: string
      /** Bitbucket and Jira: the Atlassian email. Trello: the API key. GitHub: not needed. */
      user?: string
      token: string
    }
    result: { ok: true; state: AccountsState } | { ok: false; reason: string }
  }
  /**
   * Reaches a folder on another machine over SSH, as `remote.add` would: says
   * whether it answered, and what is there (a git repository, its branch).
   * `key` is a private key pasted to be saved with the repository.
   */
  /** Cockpit's own key on the core's machine, made on first ask: the line to add on a server. */
  'remote.publicKey': { params: Record<string, never>; result: { key: string } }
  'remote.test': {
    params: { target: string; port?: number | null; path: string; keyId?: string | null; key?: string | null }
    result: { ok: true; branch: string | null; repo: boolean; home: string } | { ok: false; reason: string }
  }
  /** The folders in one folder of that machine, to pick the repository from. */
  'remote.browse': {
    params: { target: string; port?: number | null; path: string; keyId?: string | null; key?: string | null }
    result: { ok: true; path: string; parent: string | null; dirs: { name: string; repo: boolean }[]; repo: boolean; home: string } | { ok: false; reason: string }
  }
  /** Adds it to a project. A pasted key is saved with it. */
  'remote.add': {
    params: { projectId: string; name: string; target: string; port?: number | null; path: string; keyId?: string | null; key?: string | null }
    result: Project
  }
  /** Name, or the connection. */
  'remote.update': {
    params: { projectId: string; id: string; name?: string; target?: string; port?: number | null; path?: string }
    result: Project
  }
  /** Leaves the project's list. Nothing on that machine is touched. */
  'remote.remove': { params: { projectId: string; id: string }; result: Project }
  /** Every repository the GitHub and Bitbucket accounts can see, most recently pushed first. */
  'accounts.repos': { params: { refresh?: boolean } | void; result: { repos: HostedRepo[]; errors: string[] } }
  'accounts.rename': { params: { accountId: string; name: string }; result: AccountsState }
  /** Signs out and forgets it. The machine's own login is only signed out of Cockpit's list, never removed. */
  'accounts.remove': { params: { accountId: string }; result: { ok: true; state: AccountsState } | { ok: false; reason: string } }
  /** Which agent account the default, a project or a topic uses; null clears it. */
  'accounts.use': {
    params: { scope: 'default' | 'project' | 'topic'; id?: string; accountId: string | null }
    result: AccountsState
  }
  /**
   * The account a conversation runs as from its next turn. Refused while a
   * turn is in flight; an idle process is let go so the next turn resumes as
   * the new account.
   */
  'agent.setAccount': { params: { sessionId: string; accountId: string | null }; result: { ok: true } | { ok: false; reason: string } }
  /** §9 — draft documentation proposals in this conversation. Answers once sent. */
  'docs.document': { params: { sessionId: string }; result: { ok: true; setId: string } | { ok: false; reason: string } }
  'docs.info': { params: { projectId: string }; result: DocsInfo | null }
  /** §9 — every page, with what it lacks against the contract. */
  'docs.index': { params: { projectId: string }; result: DocsPage[] }
  'docs.page': { params: { projectId: string; path: string }; result: string | null }
  /** §9 — what is waiting to be documented: agents' flags, and offers made at Send and `/next`. */
  'docs.signals': { params: { projectId: string }; result: DocsSignals }
  /** Draft an offer's pages in the conversation that did the work. */
  'docs.draft': { params: { offerId: string }; result: { ok: true; setId: string } | { ok: false; reason: string } }
  /** "Not now": the offer goes, and the flags it carried with it. */
  'docs.dismissOffer': { params: { offerId: string }; result: { ok: true } }
  'docs.dropFlag': { params: { projectId: string; flagId: string }; result: { ok: true } }
  /** Into `cockpit.yaml` as `{ repo, folder }` when it can be; null unlinks. */
  'docs.setHome': { params: { projectId: string; path: string | null }; result: DocsInfo | null }
  /** Proposal sets still waiting on a person, newest first. */
  'docs.pending': { params: { projectId: string }; result: DocsProposalSet[] }
  /** One page accepted (written into the docs, `content` if edited) or rejected. */
  'docs.resolve': {
    params: { setId: string; path: string; accept: boolean; content?: string }
    result: DocsProposalSet
  }
  /** The memory entries the docs now cover: removed (all but `keep`) or kept. After the pages. */
  'docs.forget': { params: { setId: string; accept: boolean; keep?: string[] }; result: DocsProposalSet }
  'docs.dismiss': { params: { setId: string }; result: { ok: true } }
  /**
   * §6 — the conversation removed, and only the conversation.
   *
   * The turns and the row in the list go; the journal, the checkpoints and the
   * per-path attribution stay, because those record what happened to the code
   * rather than what was said about it. Refuses while the engine is still
   * running: stopping is its own decision.
   *
   * A conversation with a memory is *hidden* instead (`kept`): the memory's
   * notes name it. It stays hidden when that memory goes.
   *
   * `letGo` is `/clear`'s, `/next`'s and `/erase`'s: an open conversation between turns is let go first
   * rather than refused — clearing is the decision to let it go.
   *
   * `hide` is `/clear`'s: hidden whatever its memory, so it is in the removed
   * list. A hidden one no memory keeps, removed again, goes for good.
   */
  'agent.delete': {
    params: { sessionId: string; letGo?: boolean; hide?: boolean }
    result: { ok: true; kept: boolean } | { ok: false; reason: string }
  }
  /**
   * A conversation named by hand. Refused when the name is empty; a memory
   * still named after the conversation takes the new name with it.
   */
  'agent.rename': {
    params: { sessionId: string; title: string }
    result: { ok: true } | { ok: false; reason: string }
  }
  /**
   * Where a person says a conversation stands, and why. Null clears it, and
   * so does a mark with neither a kind nor a note.
   */
  'agent.mark': {
    params: { sessionId: string; mark: { kind: ConversationMarkKind | null; note: string } | null }
    result: { ok: true; mark: ConversationMark | null } | { ok: false; reason: string }
  }
  /**
   * §6 — the conversation a memory note is signed with (`conversationRef`),
   * hidden or not, so the note can lead back to it. Null once it is gone.
   */
  'agent.find': { params: { projectId: string; ref: string }; result: Conversation | null }
  /** Every hidden conversation, most recently removed first — the drawer's "Show removed". */
  'agent.removed': { params: void; result: Conversation[] }
  /** A hidden conversation back in the list. Sending a turn into one does the same. */
  'agent.restore': { params: { sessionId: string }; result: { ok: true } }
  /**
   * §6 — a turn written into a conversation that is already open.
   *
   * A streaming engine holds one process for the whole conversation with its
   * stdin open, so this is how the second question reaches the first session
   * rather than starting a new one. Sent while the engine is still working it
   * is *queued*, not refused: typing the next thing before the current turn
   * lands is the normal way to work, and making it an error was the reason the
   * composer had to be disabled.
   *
   * A one-shot engine has no stdin to write into and refuses with a reason.
   */
  'agent.send': {
    params: {
      sessionId: string
      prompt: string
      attachments?: AttachmentInput[]
      /** The composer as it is now: it applies to this turn. */
      options?: EngineOptions
    }
    result: { ok: true; queued: boolean } | { ok: false; reason: string }
  }
  /**
   * The composer's mode, said to a conversation whose engine is running.
   *
   * Applied the moment it is picked, turn in flight or not: a person who
   * switches Auto to Manual halfway through a turn means the rest of that
   * turn. Refused on a protected branch for anything but Plan, as a turn
   * would be. A conversation with no process has nothing to tell; its next
   * launch reads the composer anyway, so that is `{ ok: true }` too.
   */
  'agent.mode': {
    params: { sessionId: string; mode: PermissionMode }
    result: { ok: true } | { ok: false; reason: string }
  }
  /**
   * The answer to one of `Conversation.pending`. A refusal goes back to the
   * engine as a refusal, and it carries on from there.
   *
   * `answers` is for a question the agent asked (`QUESTION_TOOL`): what was
   * chosen, by question. Without `allow` it is a question left unanswered.
   */
  'agent.permission': {
    params: { sessionId: string; requestId: string; allow: boolean; answers?: AgentAnswers }
    result: { ok: boolean; reason?: string }
  }
  /**
   * §16 — the git a conversation's recap proposed (`AgentWrap.git`), as a plan
   * the window applies when the person presses the card's button. The core
   * reads the proposal back from the journal rather than taking it from the
   * window, and records what came of it on the thread once it has run.
   */
  'agent.gitPlan': {
    params: { sessionId: string; toolUseId: string }
    result: { ok: boolean; detail: string; plan: PlanPreview | null }
  }
  /**
   * A queued turn taken back before the engine ever reads it. Named by its
   * text rather than its position: the queue drains on its own, so an index is
   * out of date by the time it crosses the socket.
   */
  'agent.unqueue': {
    params: { sessionId: string; prompt: string }
    result: { ok: boolean; reason?: string }
  }
  /**
   * The end of what a background task has written so far — a test run, read
   * while it is still going. Only for a task the conversation is running now.
   */
  'agent.taskLog': {
    params: { sessionId: string; taskId: string }
    result: { ok: true; text: string; truncated: boolean } | { ok: false; reason: string }
  }
  /**
   * §3.3 — one conversation's transcript, filtered out of the journal.
   *
   * The window cannot derive this from the events it happens to be holding:
   * that buffer is every workspace's, capped, and rolling. A thread opened
   * tomorrow has to read as what was said, and this is where that comes from.
   */
  'agent.transcript': { params: { sessionId: string }; result: CockpitEvent[] }
  /** §6 — what fills the window, as of the end of the last turn that said. */
  'agent.context': { params: { sessionId: string }; result: ContextBreakdown | null }
  /** §6 — every summary the engine wrote of the conversation, oldest first. */
  'agent.compactions': { params: { sessionId: string }; result: ConversationCompaction[] }
  /**
   * §3.7 — what going back to a turn would change, per repository, before it
   * changes anything. An undo that says "this will revert 12 files, +340 −18"
   * is a decision; one that just says "undo?" is a gamble.
   */
  'agent.revertPreview': {
    params: { sessionId: string; turnId: string }
    result: RevertPreviewEntry[]
  }
  /**
   * §16 — back to before that turn was asked, or forward again with `redo`.
   *
   * The working tree as it stood — files edited, created, deleted, tracked or
   * not — and, where the engine allows it (`AgentTurn.forgettable`), the
   * conversation too: the turn and those after it leave the thread and the
   * engine's memory. What is discarded is snapshotted on the way in, so this
   * is not a one-way door.
   */
  'agent.undo': {
    params: { sessionId: string; turnId: string; redo: boolean }
    result: { ok: boolean; detail: string }
  }
  /**
   * §16 — a new conversation holding this one up to and including a turn,
   * which carries on by itself. The original is left exactly as it is. The
   * engine forks at that turn's last message on the new one's first turn.
   */
  'agent.fork': {
    params: { sessionId: string; turnId: string }
    result: { ok: true; sessionId: string } | { ok: false; reason: string }
  }

  /**
   * §6 — the memories a conversation in this project can be pointed at, most
   * recently written first. `memoryId` on the calls below picks one of them;
   * without it, a checkout's own (its topic's, else the project's).
   */
  'memory.list': { params: { projectId: string }; result: MemorySummary[] }
  'memory.read': { params: { workspaceId: string; memoryId?: string }; result: MemoryDoc | null }
  'memory.write': { params: { workspaceId: string; content: string; memoryId?: string }; result: { ok: true } }
  /** Out of the list, kept for a while (`memory.erased`). A topic's is re-created empty; a named one is gone. */
  'memory.erase': { params: { workspaceId: string; memoryId?: string }; result: { ok: true; erased: boolean } }
  /** The erased ones still kept, most recently erased first. */
  'memory.erased': { params: { projectId: string }; result: ErasedMemory[] }
  /** One of them, to be read before deciding. Null once it is no longer kept. */
  'memory.readErased': { params: { projectId: string; key: string }; result: MemoryDoc | null }
  /** Back where it was — or, its name taken since, beside it. Answers which memory it is now. */
  'memory.restore': { params: { projectId: string; key: string }; result: { ok: true; memoryId: string } }
  /** An erased one gone for good: its file to the Trash. */
  'memory.purge': { params: { projectId: string; key: string }; result: { ok: true } }
  'memory.promote': {
    params: { workspaceId: string; section: string; text: string; memoryId?: string }
    result: { ok: true }
  }
  /**
   * §6 — the tidy, asked for: a model makes the memory shorter. Answers once
   * it is started; `memory.tidied` lands when it is done (or nothing, when
   * there was nothing to change).
   */
  'memory.tidy': { params: { workspaceId: string; memoryId?: string; sessionId?: string }; result: { ok: true; started: boolean } }
  /** A tidy taken back, line for line, over whatever was written since. */
  'memory.untidy': { params: { tidyId: string }; result: { ok: true; lines: number } | { ok: false; reason: string } }

  /** Counts of what was done in Cockpit over a range, for the Usage sheet. */
  'usage.stats': { params: import('./usage.js').UsageQuery; result: import('./usage.js').UsageStats }

  'journal.tail': {
    params: { workspaceId?: string; projectId?: string; limit?: number; types?: string[] }
    result: CockpitEvent[]
  }

  'lease.list': { params: void; result: import('./model.js').LeaseInfo[] }
  'lease.release': { params: { leaseId: string }; result: { ok: true } }

  /** In a checkout — or, given `projectId` instead, at the project's root folder. */
  'terminal.open': {
    params: { workspaceId?: string; projectId?: string; cols: number; rows: number; shell?: string }
    /** `integrated`: the shell marks its prompts (OSC 7717) and binds the key a sent command is run with. */
    result: { termId: string; integrated?: boolean }
  }
  /** Back to a shell opened earlier, with what it printed since. Fails for one that is gone. */
  'terminal.attach': {
    params: { termId: string; cols: number; rows: number }
    result: { scrollback: string; integrated: boolean }
  }
  'terminal.write': { params: { termId: string; data: string }; result: { ok: true } }
  'terminal.resize': { params: { termId: string; cols: number; rows: number }; result: { ok: true } }
  'terminal.close': { params: { termId: string }; result: { ok: true } }
  /** What was run in this project's terminals, each command once, latest first. */
  'terminal.history': {
    params: { projectId: string; q?: string; limit?: number }
    result: import('./model.js').TerminalCommand[]
  }
  /** One command's every run — or, with none named, the project's whole history. */
  'terminal.forget': { params: { projectId: string; command?: string }; result: { removed: number } }
  /** The agent's browser (core browser.ts): which Chromium, and whether it is up. */
  'browser.info': { params: Record<string, never>; result: BrowserInfo }
  /** Start getting `browser-state` / `browser-frame` for a tab, on this socket only. */
  /**
   * `lossless`: a window on the core's own machine, sent exact frames while the page moves.
   * `remote`: a window across a network. Its frames are binary messages (the
   * header's length in 4 bytes, the push as JSON, the image) and it answers
   * each with `browser.seen`; two are on their way at most.
   */
  'browser.watch': { params: { key: string; lossless?: boolean; remote?: boolean }; result: { ok: true } }
  /** Frame `n` has been drawn (or passed over): there is room for another. */
  'browser.seen': { params: { key: string; n: number }; result: void }
  'browser.unwatch': { params: { key: string }; result: { ok: true } }
  /** Open a URL (or back / forward / reload) in a tab, made if there is none. */
  'browser.navigate': { params: { key: string; url: string }; result: BrowserState }
  /**
   * The person's mouse and keys, in the page's CSS pixels. A move answers with
   * the cursor the page shows there (`pointer` over a link), at most a few
   * times a second; everything else with nothing.
   */
  'browser.input': { params: { key: string; input: BrowserInput }; result: { cursor?: string } | void }
  /** What is selected in the page (or in its focused field), for ⌘C: the page has no clipboard of its own. */
  'browser.copy': { params: { key: string; cut?: boolean }; result: string }
  /**
   * The page under `from` becomes `to`'s, when `to` has none: what the person
   * was previewing stays on screen when a conversation starts, and it is the
   * page its agent then drives. False when there was nothing to move.
   */
  'browser.adopt': { params: { from: string; to: string }; result: boolean }
  /** `fit`: the size is the pane's, and keeps following it; otherwise it was chosen. */
  'browser.resize': { params: { key: string; width: number; height: number; fit?: boolean }; result: { ok: true } }
  'browser.close': { params: { key: string }; result: void }
  /** A screenshot an agent took, as base64 PNG; null when it is gone. */
  'browser.shot': { params: { sessionId: string; id: string }; result: string | null }
  /** The devtools as they stand: what was logged and requested on the tab, newest last. */
  'browser.devtools': { params: { key: string }; result: BrowserDevtools }
  /** Forget what the console or the network list holds (the page is untouched). */
  'browser.clearLog': { params: { key: string; what: 'console' | 'network' }; result: { ok: true } }
  /** One request in full: headers both ways, what was sent, what came back. Null once it is gone. */
  'browser.request': { params: { key: string; id: string }; result: BrowserRequestDetail | null }
  /** The page's cookies, localStorage and sessionStorage. Null with no page. */
  'browser.storage': { params: { key: string }; result: BrowserStorage | null }
  /** Set, delete or clear in one of them; answers with the storage after. */
  'browser.storageEdit': {
    params: { key: string; area: BrowserStorageArea; op: 'set' | 'delete' | 'clear'; name?: string; value?: string }
    result: BrowserStorage | null
  }
  /** The person's console line, run in the page; it and its answer join the console. */
  'browser.evaluate': { params: { key: string; expression: string }; result: { ok: boolean; text: string } }
  /** The element under a point of the page, for the pick overlay. Null over nothing. */
  'browser.inspect': { params: { key: string; x: number; y: number }; result: BrowserHover | null }
  /** The element under a point, described for the agent and pictured. Null over nothing. */
  'browser.pick': { params: { key: string; x: number; y: number }; result: BrowserPicked | null }
}

export type BrowserStorageArea = 'cookies' | 'local' | 'session'

/** One console line, or one of the core's own notes (a failed request, a dialog, a navigation). */
export interface BrowserLogLine {
  id: number
  at: number
  level: 'error' | 'warning' | 'info' | 'log' | 'debug' | 'network' | 'dialog' | 'nav' | 'input' | 'result'
  text: string
  /** `file:line` the message came from, when the page said. */
  source?: string
}

/** One request the page made, as the Network list shows it. */
export interface BrowserRequest {
  id: string
  method: string
  url: string
  /** Playwright's resource type: document, script, fetch, xhr, image, stylesheet… */
  type: string
  /** Null while it has no answer. */
  status: number | null
  mime: string | null
  start: number
  /** From start to the last byte; null while it runs. */
  ms: number | null
  /** The response body, in bytes; null when not known. */
  size: number | null
  /** Why it failed, when it did. */
  failed?: string
}

export interface BrowserRequestDetail extends BrowserRequest {
  requestHeaders: [string, string][]
  responseHeaders: [string, string][]
  postData: string | null
  /** The response, as text, cut when long. Null when it is binary or not kept. */
  body: string | null
  bodyNote: string
}

export interface BrowserDevtools {
  console: BrowserLogLine[]
  requests: BrowserRequest[]
}

export interface BrowserCookie {
  name: string
  value: string
  domain: string
  path: string
  /** Seconds since 1970; -1 for a session cookie. */
  expires: number
  httpOnly: boolean
  secure: boolean
  sameSite: string
}

export interface BrowserStorage {
  url: string
  origin: string
  cookies: BrowserCookie[]
  local: { key: string; value: string }[]
  session: { key: string; value: string }[]
}

/** What the pick overlay draws over the hovered element: its box, in the page's CSS pixels. */
export interface BrowserHover {
  x: number
  y: number
  width: number
  height: number
  /** `button.save  96×32` */
  label: string
}

/** An element the person pointed at, for the conversation. */
export interface BrowserPicked {
  url: string
  title: string
  /** `button "Save"`: what the chip says. */
  label: string
  /** A CSS selector that finds it again; the agent acts on it as `css=<selector>`. */
  selector: string
  tag: string
  role: string | null
  text: string
  html: string
  box: { x: number; y: number; width: number; height: number }
  viewport: { width: number; height: number }
  /** The computed styles worth reading, non-default ones only. */
  styles: Record<string, string>
  /** The UI component it belongs to, from a dev build's own markers (Vue, React, Svelte). */
  component: string | null
  /** Its picture, kept with the tab's screenshots (`browser.shot`). */
  shot: string | null
  /** The same picture, base64 PNG, for the chip. */
  png: string | null
}

export interface BrowserInput {
  kind: 'move' | 'down' | 'up' | 'wheel' | 'key' | 'text'
  x?: number
  y?: number
  button?: 'left' | 'middle' | 'right'
  clicks?: number
  dx?: number
  dy?: number
  /** Playwright's key name with modifiers: `Shift+Tab`, `Meta+a`. */
  key?: string
  text?: string
}

export type RpcMethod = keyof Rpc
export type RpcParams<M extends RpcMethod> = Rpc[M]['params']
export type RpcResult<M extends RpcMethod> = Rpc[M]['result']

export interface RpcRequest<M extends RpcMethod = RpcMethod> {
  t: 'req'
  id: number
  method: M
  params: RpcParams<M>
}

export interface RpcResponse {
  t: 'res'
  id: number
  ok: boolean
  result?: unknown
  error?: { code: string; message: string; detail?: unknown }
}

/** Server-pushed messages. */
export type ServerPush =
  | { t: 'hello'; protocol: typeof PROTOCOL_VERSION; core: CoreStatus }
  | { t: 'event'; event: CockpitEvent }
  /** Pushed on every project mutation, so every window's rail stays true. */
  | { t: 'projects'; projects: Project[] }
  | { t: 'workspaces'; workspaces: Workspace[] }
  | { t: 'topics'; topics: Topic[] }
  | { t: 'agents'; sessions: Conversation[] }
  /**
   * §3.3 — the journal is what the transcript derives from, and a token is not
   * a journal entry. Deltas are pushed beside the journal, never into it: the
   * window paints them as the sentence forms and drops them the moment the
   * durable `agent.output` event arrives with the finished message.
   *
   * `messageId` is the engine's own id for the message being written, so a
   * delta cannot be appended to the wrong one when two arrive interleaved.
   */
  | { t: 'agent-delta'; sessionId: string; messageId: string; text: string }
  /**
   * How far into the answer the turn in flight is, in the engine's own output
   * tokens, and zero the moment it lands.
   *
   * Beside the journal for the same reason deltas are: a count that is only
   * true while it is moving is not history. It is what lets the window say
   * "still writing" with a number behind it rather than with an animation.
   */
  | { t: 'agent-progress'; sessionId: string; outputTokens: number }
  | { t: 'term'; termId: string; data: string }
  | { t: 'term-exit'; termId: string; code: number }
  /**
   * §8 — a dev server's output, as it is written.
   *
   * Beside the journal for the same reason agent deltas are (§3.3): a log line
   * is not an event, and putting several thousand of them a minute into the
   * journal would drown the history it exists to keep. The window holds a
   * bounded tail and drops it when the workspace goes away.
   */
  | { t: 'runtime-log'; workspaceId: string | null; procId: string; label: string; chunk: string }
  /**
   * The agent's browser, as a window watching it sees it (`browser.watch`).
   * Sent to that window only, never broadcast: a frame is tens of kilobytes.
   */
  | { t: 'browser-state'; state: BrowserState }
  /**
   * One screencast frame, the page at `width`×`height` CSS pixels: `data` in
   * base64, or `image` for a `remote` watcher, whose frames are numbered `n`.
   * `sharp` names a settled frame. With neither, it is one the window holds.
   */
  | { t: 'browser-frame'; key: string; data?: string; image?: Uint8Array<ArrayBuffer>; width: number; height: number; n?: number; sharp?: number }
  /**
   * What the devtools gained since the last push: console lines, and requests
   * new or changed (same id = the same request, further along). `reset` drops
   * the network list first: a new document was loaded.
   */
  | { t: 'browser-devtools'; key: string; console: BrowserLogLine[]; requests: BrowserRequest[]; reset?: boolean; cleared?: 'console' | 'network' }

/**
 * A browser tab in the core: one per conversation (its id), or the person's
 * own per place (`place:<workspaceId>`). `open` false: there is no page yet,
 * or it went.
 */
export interface BrowserState {
  key: string
  open: boolean
  url: string
  title: string
  width: number
  height: number
  /** An agent's call is acting on the page right now. */
  acting: boolean
  /**
   * The size follows the pane it is watched in, like a browser window does.
   * False once someone chose a size (a preset, or the agent's browser_resize):
   * that size then stands until Fit is asked for again.
   */
  fit: boolean
  /** A document is loading in the tab. */
  loading: boolean
  /** Why the last navigation failed, in words; null once a page loads. */
  error: string | null
}

/** Which browser the core drives, for the empty Browser tool and Settings. */
export interface BrowserInfo {
  executable: string | null
  running: boolean
  tabs: number
  /** The machine the core, and so the browser, runs on. */
  host: string
}

export type ClientMessage = RpcRequest
export type ServerMessage = RpcResponse | ServerPush
