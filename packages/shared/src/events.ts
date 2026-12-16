/**
 * §3.3 — "Tout est un événement."
 *
 * One append-only journal from which the display, the logs, the automations
 * and the history all derive. The envelope is deliberately small and stable;
 * everything variable lives in `payload`.
 */

/** Who caused this event. The human/agent split is the core guard-rail (§12). */
export type Actor =
  | { kind: 'human' }
  | { kind: 'agent'; engine: string; sessionId: string }
  | { kind: 'system' }

export type EventLevel = 'debug' | 'info' | 'warn' | 'error'

export interface CockpitEvent<T = unknown> {
  /** Monotonic per-journal sequence. Assigned by the core on append. */
  seq: number
  /** ULID-ish, sortable, unique across cores. */
  id: string
  /** Epoch millis. */
  ts: number
  /** Dotted namespace, e.g. `git.rebase.applied`, `agent.output`. */
  type: EventType
  level: EventLevel
  actor: Actor
  /** Where it happened. Null for core-wide events. */
  projectId: string | null
  workspaceId: string | null
  /** Free-form, typed per event kind at the edges. */
  payload: T
}

export type EventType =
  // core lifecycle
  | 'core.started'
  | 'core.stopping'
  | 'core.reconciled'
  | 'core.orphan_reaped'
  // workspaces
  | 'workspace.discovered'
  | 'workspace.forgotten'
  | 'workspace.probed'
  | 'project.created'
  | 'project.repo_added'
  | 'project.remote_added'
  | 'project.remote_changed'
  | 'project.remote_removed'
  | 'project.repo_untracked'
  | 'project.repo_tracked'
  | 'project.renamed'
  /** §15 — a rule this machine put up for one project: a locked branch, a base. */
  | 'project.settings'
  | 'project.moved'
  | 'project.moved_out'
  | 'project.moved_in'
  | 'project.trashed'
  /** §4 — repositories moved into a group's folder, or back out to the root. */
  | 'project.grouped'
  | 'project.group_renamed'
  /** A branch whose repository moved, and that `git worktree repair` could not relink. */
  | 'project.group_repair_failed'
  // topics — the durable unit of work (§4)
  | 'topic.opened'
  /**
   * §4 — an inference promoted to a record. Distinct from `topic.opened`:
   * nothing was created, nothing was checked out; the branches were already
   * there and Cockpit merely agreed to own the grouping.
   */
  | 'topic.adopted'
  | 'topic.started'
  | 'topic.stopped'
  | 'topic.renamed'
  /** A repository taken into a topic that already existed, or taken out of one. */
  | 'topic.repos_added'
  | 'topic.repo_removed'
  | 'topic.closed'
  | 'topic.deleted'
  // git
  | 'git.plan'
  | 'git.applied'
  | 'git.failed'
  /**
   * A lock left by a git that died (`.git/index.lock` …) was removed because
   * nothing was using it, and the call that hit it was made again.
   */
  | 'git.lock_cleared'
  | 'git.restore_point'
  | 'git.undone'
  /** A plan stopped on a conflict rather than an error — a state, not a failure. */
  | 'git.conflict'
  /**
   * §12 — a commit message an engine wrote is not a commit an engine made, but
   * it is not nothing either: the journal records that the sentence in the box
   * was drafted rather than typed, so the attribution of a message nobody
   * rewrote is recoverable later.
   */
  | 'git.message_drafted'
  | 'git.conflict.resolved'
  | 'git.conflict.saved'
  | 'review.opened'
  | 'review.merged'
  | 'git.conflict.proposed'
  | 'git.conflict.aborted'
  /** §16 — uncommitted work thrown away, into a stash entry rather than nowhere. */
  | 'git.discarded'
  | 'git.discard_undone'
  // §7 — the gitignored local config carried into a new worktree
  | 'worktree.seeded'
  // §7 — `worktrees.setup`, run in a new worktree once its files are there
  | 'worktree.setup'
  // runtime
  | 'runtime.provision'
  | 'runtime.up'
  | 'runtime.down'
  | 'runtime.health'
  | 'runtime.log'
  // §8 — a declared one-shot: build, release, migrate
  | 'command.run'
  // §8 — servers or commands edited from the window
  | 'manifest.written'
  // process supervision
  | 'process.spawned'
  | 'process.exited'
  // agents
  | 'agent.session_started'
  | 'agent.session_resumed'
  | 'agent.output'
  | 'agent.tool_use'
  /**
   * §7 — a message from another conversation, journalled under the one it was
   * sent to (payload: PeerMessage). The sender's side is its own tool call.
   */
  | 'agent.peer_message'
  /**
   * What a tool call actually did. Split from `agent.tool_use` because the two
   * are separated by however long the command takes, and a transcript that
   * shows only the call reads as though every one of them succeeded.
   */
  | 'agent.tool_result'
  /** §16 — the allow-list refused a tool, so the turn stopped short of its job. */
  | 'agent.denied'
  /**
   * A tool call the engine asked about, and what a person answered. Journalled
   * because a command a person let through is theirs as much as the agent's.
   */
  | 'agent.permission'
  /**
   * §16 — the working tree as it stood before a turn was allowed to write, and
   * the moment one was put back. Both are journal entries because both are
   * things that happened to the code, not merely to the conversation.
   */
  | 'agent.checkpoint'
  | 'agent.reverted'
  /** The engine summarised its own conversation to make room — `/compact`. */
  | 'agent.compacted'
  /** §16 — the person ran the git an agent's recap proposed (`AgentWrap.git`). */
  | 'agent.git'
  /**
   * §16 — a conversation forked from another at one of its turns, journalled
   * under the fork (payload: `{ from, turnId, turns }`).
   */
  | 'agent.forked'
  | 'agent.session_ended'
  // leases
  | 'lease.acquired'
  | 'lease.released'
  | 'lease.denied'
  // memory
  | 'memory.written'
  | 'memory.promoted'
  /** §6 — a model made the memory shorter; and that, taken back. */
  | 'memory.tidied'
  | 'memory.untidied'
  // §9 — the Document step
  | 'docs.proposed'
  | 'docs.accepted'
  | 'docs.rejected'
  | 'docs.flagged'
  /** §6 — skills written or copied into a skills folder from the window. */
  | 'skills.added'
  | 'skills.removed'
  | 'docs.offered'
  // terminal
  | 'terminal.opened'
  | 'terminal.closed'
  // catch-all for capability-defined events
  | 'capability.event'

/**
 * §12 — attribution is what makes the diff splittable later, and "which tool"
 * was never enough to judge a turn by. The whole call is carried: the command
 * for a Bash, the path and the edit for a write.
 */
export interface AgentToolUsePayload {
  /** The engine's id for this call — what pairs it with its result. */
  toolUseId: string
  tool: string
  /** The tool's own arguments, as the engine reported them. */
  input: Record<string, unknown>
  /** Files this call names, already relative to the workspace. */
  paths: string[]
}

export interface AgentToolResultPayload {
  toolUseId: string
  tool: string
  stdout: string
  stderr: string
  isError: boolean
  /** Stopped by a person rather than by finishing. */
  interrupted: boolean
  /** `AskUserQuestion` only: what the person answered, by question. */
  answers?: Record<string, string>
}

export interface RestorePointPayload {
  /** git reflog / stash reference we can roll back to. */
  ref: string
  head: string
  strategy: 'reflog' | 'stash' | 'branch-backup'
  reason: string
}

export interface GitPlanStep {
  title: string
  command: string
  cwd: string
  /** Destructive steps are rendered in red and require confirmation (§3.7). */
  destructive: boolean
}

export interface GitPlanPayload {
  planId: string
  operation: string
  steps: GitPlanStep[]
  warnings: string[]
}
