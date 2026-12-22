import type { CommitRules } from './commitRules.js'
import type { DocsContract } from './docs.js'
import type { FeatureSwitches, RepoFeature } from './features.js'

/**
 * §4 — Concepts. Workspace is the primitive; Topic is a decoration.
 */

export type WorkspaceKind = 'main' | 'worktree' | 'group' | 'external'

/** §5 — the capability set. Absent = invisible, never greyed out (§3.9). */
export type CapabilityId =
  | 'vcs'
  | 'tickets'
  | 'review'
  | 'ci'
  | 'runtime'
  | 'agents'
  | 'docs'
  | 'memory'

export interface Capability {
  id: CapabilityId
  /** Which implementation is behind it, e.g. `git`, `github`, `herd`, `compose`. */
  impl: string
  /** Detected from disk vs. declared in the manifest. */
  /** Detected from disk, declared in the manifest, or set on this machine (§15). */
  source: 'detected' | 'manifest' | 'settings'
  detail?: Record<string, unknown>
}

/** §4 — setup levels. */
export type Setup = 'none' | 'branch' | 'isolated' | 'full'

/**
 * §3.7 — a conflicted rebase is a state to work in, not an error to report.
 * Everything here is read off `.git` on every probe rather than remembered
 * (§3.4): a rebase the user advances in a terminal must show up in the window
 * exactly as one advanced by the button does.
 */
export interface GitOperation {
  kind: 'rebase' | 'merge' | 'cherry-pick' | 'revert'
  /** The branch being replayed. HEAD is detached mid-rebase, so status cannot say. */
  branch: string | null
  /** What it is being replayed onto, named if git kept the name, else a short sha. */
  onto: string | null
  /** Position in the sequence; null for a merge, which has no steps. */
  step: number | null
  total: number | null
  /** Paths git reports as unmerged — the ones actually blocking. */
  conflictedPaths: string[]
  /**
   * Of those, the ones that still carry conflict markers. Continue refuses
   * over these; a path here and not in `conflictedPaths` cannot happen.
   */
  unresolvedPaths: string[]
  /**
   * Files the operation already merged without a conflict. Git stages them
   * for the commit that ends it, so status reads them as uncommitted work;
   * they are not, they are the operation's own result, waiting.
   */
  merged?: number
  /**
   * Uncommitted work git set aside on the way in (an autostash) and puts back
   * when the operation ends, abort included. False when there was none.
   */
  held?: boolean
}

/** §5 — the `review` capability's hosts. */
export type ReviewHost = 'github' | 'bitbucket'

/** A pull request, read the same way from either host. */
export interface PullRequest {
  host: ReviewHost
  number: number
  url: string
  title: string
  state: 'open' | 'draft' | 'merged' | 'closed'
  source: string
  target: string
  author: string | null
  /** Null when the host reports none, or the request is no longer open. */
  checks: 'passing' | 'failing' | 'pending' | null
  review: 'approved' | 'changes' | 'waiting' | null
  /** Would merging the target in stop on a conflict? Worked out locally. */
  conflicts: boolean | null
}

/** One checkout's branch, and the pull request it has, if any. */
export interface ReviewStatus {
  workspaceId: string
  /** Null: origin is on neither host, so there are no PR verbs here. */
  host: ReviewHost | null
  pr: PullRequest | null
  /** Why it could not be read, said once. */
  error: string | null
}

/** §3.7 — one side of a conflict, named by its branch rather than ours/theirs. */
export interface ConflictSide {
  label: string
  /** The work being brought in, as opposed to what it lands on. */
  yours: boolean
  /** Subjects of the commits on this side that touched the file, newest first. */
  commits: string[]
}

export type ConflictSegment =
  | { kind: 'same'; text: string }
  | { kind: 'hunk'; i: number; ours: string; base: string | null; theirs: string }

/** A conflicted file, read off its markers. */
export interface ConflictFile {
  path: string
  /** `deleted`: one side removed it and the other changed it; no markers to read. */
  kind: 'text' | 'binary' | 'deleted'
  segments: ConflictSegment[]
  hunks: number
  ours: ConflictSide
  theirs: ConflictSide
  mtimeMs: number | null
}

/** What the model would put in place of each hunk. Nothing is written by it. */
export interface ConflictProposal {
  ok: boolean
  detail: string
  hunks: { i: number; text: string; why: string }[]
  mtimeMs?: number
}

/**
 * A branch this repository could be put on.
 *
 * Local and remote in one list because the question the picker answers is
 * "where do I want to be", and "it exists on origin but not here yet" is an
 * answer to that, not a different question — it just costs one more step
 * (`git switch --track`).
 */
export interface BranchRef {
  /** Short name: `dev` for a local branch, `origin/dev` for a remote one. */
  name: string
  /** HEAD is on it, in the checkout that was asked. */
  current: boolean
  /** Only on the remote so far: taking it creates a local tracking branch. */
  remoteOnly: boolean
  /**
   * The other worktree holding it, if any. Git refuses to check out a branch
   * that is already out somewhere else, and this app hands out worktrees, so
   * the picker has to say so rather than offer a step that will fail.
   */
  checkedOutAt: string | null
  upstream: string | null
  ahead: number
  behind: number
  /** Last commit on it, which is the only useful way to order the list. */
  ts: number
  subject: string
}

export interface GitState {
  branch: string | null
  /** Detached HEAD, mid-rebase, mid-merge… */
  headState: 'attached' | 'detached' | 'rebasing' | 'merging' | 'bisecting'
  upstream: string | null
  /**
   * The branch this one is worked against — what "Catch up" pulls from and
   * "Send to" goes back onto.
   *
   * Distinct from `upstream`, which is this branch's own tracking ref
   * (`origin/two-factor-auth`) and says nothing about where the work belongs.
   * Exposed so the buttons can name it: a verb that says *which direction the
   * code moves* is the whole reason they were renamed, and "Send to dev"
   * cannot be written without knowing it is dev.
   */
  base: string | null
  /**
   * Ahead of and behind `upstream` — this branch against its own tracking ref,
   * and nothing else.
   *
   * Which ref that *is* changes under you, and that is the trap: a topic branch
   * is created with `git branch <slug> origin/<base>`, so until it is pushed
   * git tracks `origin/main` and these two read against the base. `git push -u`
   * then repoints the upstream at `origin/<slug>` and the same two fields
   * silently start answering a different question. Anything about the base must
   * read `aheadOfBase` / `behindBase`; these two are for the branch's own
   * remote — what a push sends, and what a pull would bring.
   */
  ahead: number
  behind: number
  /**
   * The part of `behind` this branch has never held — what a pull would bring.
   *
   * `behind` cannot tell a colleague's push from your own past. Catch up a
   * branch that is already on origin and every commit it had there is replaced
   * by a replayed one: origin still holds the originals, git counts them as
   * "behind", and the bar offered to pull back the very commits the rebase had
   * just rewritten. They are told apart by the branch's reflog — a commit this
   * branch once pointed at is not news. The same test `--force-if-includes`
   * makes at the remote, made here first so the bar agrees with it.
   *
   * Zero with `behind` above zero means rewritten, and the next push is a
   * force-push. Above zero means somebody else pushed, and it must be pulled
   * before anything is pushed over it.
   */
  incoming: number
  /**
   * Commits on this branch that `base` does not have — what Send would land.
   *
   * Distinct from `ahead`, and the distinction is not academic: push a topic
   * branch and `ahead` drops to zero while everything it holds is still
   * unmerged. The Send button counted `ahead` for a long time and so read
   * "nothing to send" the moment you pushed, which was survivable while it was
   * only a label and is not once the button is disabled by it.
   *
   * Null when it cannot be told — no base, or a base that does not resolve
   * locally. Unknown is not zero: the button stays live rather than blocking
   * on ignorance.
   */
  aheadOfBase: number | null
  /**
   * Commits `base` has that this branch does not — what Catch up would replay
   * this branch on top of.
   *
   * The counterpart of `aheadOfBase`, and needed for the same reason. Catch up
   * counted `behind` for a long time, which is right only for as long as the
   * upstream happens to be `origin/<base>` — that is to say, until the first
   * push. After it the count reads zero while the base has moved on, and the
   * one button whose whole job is to notice that says "already up to date".
   *
   * Null when there is no such distance to give: no base, a base that does not
   * resolve locally, or — the common one — a branch that *is* the base. You
   * cannot catch up with yourself; being behind `origin/main` while standing on
   * `main` is a pull, and `behind` is already counting it. Anything reading
   * this must treat null as "Catch up does not apply here", not as zero.
   */
  behindBase: number | null
  staged: number
  unstaged: number
  untracked: number
  conflicted: number
  /**
   * Which files are unmerged, not merely how many.
   *
   * `operation.conflictedPaths` covers a rebase or a merge, and for a long time
   * that was every way to get one. `git stash pop` is not: it can leave markers
   * in the index with nothing in progress at all — no MERGE_HEAD, no rebase
   * directory, so no operation to continue or abort. The window still has to be
   * able to name those files and mark them resolved, and this is the only place
   * that knows them.
   */
  conflictedPaths: string[]
  lastCommit: { hash: string; subject: string; author: string; ts: number } | null
  /**
   * The repository has somewhere to push to. A repository that was only ever
   * `git init`ed has no upstream either, and that is not "never pushed yet":
   * there is no first push to make, so Push is not a verb it has (§3.9).
   */
  hasRemote: boolean
  /**
   * `origin/<branch>` exists. Not the same as having an upstream: a topic
   * branch is forked from `origin/<base>` and tracks *that* until its first
   * push, so "no upstream" never described a branch nobody had pushed — and
   * its counts were the base's. Optional: an older core says nothing.
   */
  published?: boolean
  /** §16 — refuse to tear down a workspace holding unpushed commits. */
  hasUnpushedWork: boolean
  /** Null whenever `headState` is `attached` or `detached`. */
  operation: GitOperation | null
}

/* ── worktree seeding (§7) ─────────────────────────────────────────────── */

/** The values that make one worktree's config its own rather than a copy. */
export interface SeedContext {
  slug: string
  /** The repository's folder name. */
  repo: string
  /** `repo-slug` — unique across topics, which is what Herd and Compose key on. */
  scoped: string
  /** `scoped.test`, the hostname this worktree answers on. */
  host: string
  /**
   * Ports §11 allocated for this worktree, before it exists, keyed by service.
   * `web` is always present when one was free. A second listener — a Vite dev
   * server beside the app — gets its own entry and its own number, because two
   * servers on one port is the collision the global allocator exists to stop.
   */
  ports: Record<string, number>
  /** The per-worktree database name. */
  db: string
  /** Absolute path the worktree will land at. */
  path: string
}

/** One key inside one copied file that must not be shared between worktrees. */
export interface SeedKeyChange {
  key: string
  /** What the main checkout has, or null when the key is absent there. */
  from: string | null
  /** The rule, kept because it is what goes in the manifest: `https://{{host}}`. */
  template: string
  /** That rule resolved for this worktree — what will actually be written. */
  to: string
  /** Why Cockpit believes this value is per-worktree. Shown, not hidden. */
  reason: string
}

export interface SeedFileProposal {
  /** Relative to the repository root. */
  path: string
  bytes: number
  reason: string
  changes: SeedKeyChange[]
}

/**
 * §5 — what Cockpit proposes to carry into one repository's worktree.
 * `source` is the honest half: `detected` wants approval, `manifest` is settled.
 */
export interface SeedProposal {
  repo: string
  repoPath: string
  /** Where the worktree will land. */
  target: string
  source: 'manifest' | 'detected'
  /**
   * §8 — this repository runs from a declared server, so its address and its
   * ports are resolved per environment at start and are deliberately not
   * rewritten into any file here. Said out loud because the absence is the
   * surprising part for anyone who saw the old proposal.
   */
  wired: boolean
  /** Where an approval would be written, or null when there is no manifest. */
  manifestPath: string | null
  context: SeedContext
  files: SeedFileProposal[]
  /** Found and deliberately not carried, each with the reason. */
  skipped: { path: string; reason: string }[]
}

/**
 * §10 — "une base par workspace". What cloning the data for one worktree
 * involves, shown before it happens.
 */
export interface DatabasePlan {
  repo: string
  /**
   * `unknown` means the checkout names a database but never says which engine
   * serves it. Cockpit will not guess one — but staying silent about a
   * database it can see would be worse, so it is reported and not cloned.
   */
  engine: 'mysql' | 'pgsql' | 'sqlite' | 'unknown'
  /** The database the main checkout uses. */
  from: string
  /** The one this worktree will get. Null for sqlite, which needs no server. */
  to: string | null
  detail: string
  /** Client binaries this needs and could not find — on PATH, beside the server, or where installers put them. */
  missingTools: string[]
}

/**
 * §16 — what one repository would contribute to a commit, before it is made.
 * The review the rule asks for needs numbers to review.
 */
export interface CommitPreview {
  workspaceId: string
  repo: string
  branch: string | null
  staged: number
  /** Unstaged plus untracked — what `all` would sweep in. */
  unstaged: number
  /** False for a repo with nothing to contribute; it is skipped, not emptied. */
  willCommit: boolean
  /** Unresolved conflicts block a commit outright. */
  conflicted: number
}

/**
 * §16 — a stash git took and the app never mentioned was the failure mode that
 * kept `--autostash` in the rebase plan instead of a push/pop pair. If Cockpit
 * is going to make stashes of its own, every one of them has to be listed
 * where the work it holds was taken from.
 */
export interface StashEntry {
  workspaceId: string
  repo: string
  /** `stash@{0}` — the ref as git names it, and as the plan will pass it. */
  ref: string
  /** The subject line git recorded, message and all. */
  subject: string
  /**
   * Whether a person named this entry.
   *
   * Git writes "On <branch>: <message>" when it was given one and "WIP on
   * <branch>: <sha> <subject of HEAD>" when it was not — and that second
   * form is a trap in a list: it is the subject of the commit the work was
   * sitting on, so an unnamed stash reads as though it contains that commit.
   * The window shows what it holds instead. See `files` and `paths`.
   */
  titled: boolean
  /** The first few paths in the entry, for naming one that has no name. */
  paths: string[]
  /** The branch the work was taken from. */
  branch: string | null
  ts: number
  /** Files the entry holds, so a stash is never an opaque parcel. */
  files: number
}

export interface RuntimeState {
  impl: string
  status: 'unknown' | 'down' | 'starting' | 'up' | 'unhealthy'
  /** §8 — `preview` may return a URL, a QR payload, or nothing at all. */
  preview: { kind: 'url' | 'qr' | 'none'; value?: string } | null
  ports: PortAllocation[]
  portable: boolean
  exclusive: boolean
  processes: SupervisedProcess[]
}

/** §8 — a scope a declaration can belong to: a repository, or the project. */
export interface DeclarationScope {
  /** The repository folder name; empty means the project's own folder. */
  repo: string
  label: string
  path: string
}

/**
 * §8 — one `servers:` or `commands:` entry, flattened for editing.
 *
 * One shape for both because the window edits them side by side and the
 * difference is four fields, not two forms. The core writes back only what was
 * filled in, so the file keeps the shape a person would have typed.
 */
export interface Declaration {
  kind: 'server' | 'command'
  name: string
  /** Empty means the project's own folder (§8). */
  repo: string
  cmd: string
  url: string
  health: string
  env: { key: string; value: string }[]
  ask: { key: string; label: string }[]
  runs: string[]
  /** '' none, 'true' the default question, or the question itself. */
  confirm: string
  /** Servers only: whether one click starts it. */
  inStart: boolean
  /** Servers only: whether its address is offered on the bar, to open. */
  open: boolean
}

export interface Declarations {
  projectId: string
  /** Null when nothing has been declared and no manifest exists yet. */
  manifestPath: string | null
  scopes: DeclarationScope[]
  declarations: Declaration[]
  /** The servers Start would run without being told: one per folder at most. */
  guesses: GuessedServer[]
}

/**
 * §5 — a server nobody declared, guessed from the files in a folder.
 *
 * It is what Start runs in a repository that says nothing, and it used to be
 * visible nowhere: the button was there, the sheet said "nothing declared",
 * and both were true. Listed beside the declarations so it can be confirmed —
 * written down as one — or deleted, which stops the guessing for that folder.
 */
export interface GuessedServer {
  /** The repository folder; empty is the project's own. */
  repo: string
  /** Which adapter would run it: `node`, `herd`, `compose`… */
  impl: string
  /** The file the guess was read from. */
  from: string
  /** What Start runs, as a person would type it. */
  line: string
  /**
   * The same server as a declaration, ready for the form. Null where there is
   * no one line that means the same thing — Herd links a folder rather than
   * running a process, so it can only be kept as a guess or deleted.
   */
  draft: Declaration | null
}

/**
 * §8 — one declared server, resolved for the checkout you are standing in.
 *
 * The one-shot's twin (`DeclaredCommand`), and it exists for the same reason:
 * until now the window knew a workspace had *servers*, plural and nameless —
 * a status word and a row of ports — so the only act it could offer was all of
 * them at once. A server left off `start:` had no way in at all, which made
 * "Start it with one click" a checkbox that could turn a server off for good.
 */
export interface DeclaredServer {
  name: string
  /** The line as it will be spawned, placeholders already filled. */
  cmd: string
  url: string | null
  port: number | null
  /** Whether its address is a page — `open: false` is an API, never offered to a browser. */
  open: boolean
  /** Whether the plain Start starts it. */
  inStart: boolean
  /**
   * Deliberately not here: whether it is running.
   *
   * `RuntimeState.processes` already carries a label per live process and is
   * pushed with every probe, so the window reads the dot from the workspace it
   * is already holding. Answering it here too would be a second source of
   * truth that goes stale between fetches — and this list only changes when
   * the manifest does.
   */
  /** Placeholders that resolved to nothing: it would refuse to start (§7). */
  unresolved: string[]
}

/** §8 — a declared one-shot, resolved for the environment that will run it. */
export interface DeclaredCommand {
  name: string
  /**
   * Which scope declared it: a repository's folder name, or `''` for the
   * project. Not decoration — it is what decides where the command is offered
   * at all (`listCommands`), and the window says it beside a project-level one
   * so a command appearing under a repository that did not declare it reads as
   * the project's rather than as a stray.
   */
  repo: string
  workspaceId: string
  cwd: string
  /** The line as declared, placeholders intact — shown before anything is asked. */
  cmd: string
  /** §8 — the other declarations this one runs, in order. Empty for a plain command. */
  runs: string[]
  inputs: { key: string; label: string }[]
  /** The question to ask first, or null when it just runs. */
  confirm: string | null
  /** True when its repository has no checkout here and main was used. */
  fellBack: boolean
}

export interface CommandRunResult {
  ok: boolean
  detail: string
  /**
   * §8 — the workspaces this touched, for the caller to re-probe.
   *
   * The board reports the runtime state recorded at the last probe, so a
   * command whose `runs:` list started two servers leaves two rows saying
   * `down` about something answering on its port unless someone asks again.
   */
  touched: string[]
  procId: string | null
  /** What was actually spawned, so the window never has to guess (§3.7). */
  cmd: string
  cwd: string
}

export interface PortAllocation {
  /** Logical name inside the project, e.g. `web`, `api`, `bundler`. */
  name: string
  port: number
  /** §11 — allocation is global across all projects, not per project. */
  scope: 'global'
}

export interface SupervisedProcess {
  id: string
  label: string
  pid: number | null
  status: 'running' | 'exited' | 'failed'
  startedAt: number
  exitCode: number | null
  cwd: string
}

/**
 * §8 — what one supervised process has written, and how it ended.
 *
 * The supervisor has always captured stdout and stderr into a ring buffer and
 * nothing has ever been able to read it: `logsFor` existed, no method exposed
 * it, and the window could not tell a server that failed to boot from one that
 * booted perfectly. This is the type that closes that hole.
 */
export interface ProcessLog {
  procId: string
  label: string
  cwd: string
  startedAt: number
  status: 'running' | 'exited' | 'failed'
  exitCode: number | null
  /** Everything still in the ring, oldest first, ANSI included. */
  text: string
}

/** A command run in the terminal tab, as the project's history holds it. */
export interface TerminalCommand {
  command: string
  /** Its latest run. */
  ts: number
  /** How that run ended; null while it runs, or when the shell died under it. */
  exitCode: number | null
  /** Where that run was; null for a shell at the project's root. */
  workspaceId: string | null
  /** How many times it was run. */
  count: number
}

/**
 * §8 — the answer to "start this", after it has actually been tried.
 *
 * `up` used to call `spawn()` and return `{ ok: true }` on the very next line,
 * so the window said *started* whether the server was booting or had already
 * died on a missing dependency — and the status only moved on the next probe,
 * long after the toast was gone. This carries what was actually observed:
 * whether the port answered, the URL if it did, and the tail of the server's
 * own output, which is the only thing that ever explains a failure.
 */
export interface RuntimeUpResult {
  ok: boolean
  /**
   * `up` — the port answered. `starting` — the process is alive but has not
   * answered yet, which is a normal state for a slow bundler and not a
   * failure. `down` — it is gone.
   */
  status: RuntimeState['status']
  detail: string
  url: string | null
  /** How long was spent waiting for the port, in ms. */
  waitedMs: number
  /** The tail of the process's own output. Empty when there is nothing to say. */
  log: string
}

export interface Workspace {
  id: string
  projectId: string
  kind: WorkspaceKind
  /** Display name; for a worktree, usually the branch. */
  name: string
  path: string
  /**
   * §8 — the repository this is a checkout *of*, by folder name.
   *
   * Not derivable from the path, which is the reason it is stored: a topic's
   * worktree sits at `worktrees/<slug>/api` and a branch worktree at
   * `worktrees/api/<branch>`, so `basename` answers "api" for one and the
   * branch name for the other. This is what `servers[].repo` matches, and it
   * has to mean the same thing in the main checkout and in every worktree of
   * it — otherwise the same manifest line would run in one and not the other.
   */
  repoName: string
  /** Absent for `external` workspaces with no repo (§7). */
  repo: string | null
  git: GitState | null
  runtime: RuntimeState | null
  /** Null is the normal case, not the exception (§4). */
  topicId: string | null
  /**
   * §4 — the group this repository sits in: the id of the `group` workspace
   * for the folder holding it, `<project>/<group>/<repo>`. The folder *is* the
   * group — Cockpit reads it off the disk, so a folder of repositories made in
   * Finder is one too. A branch of a grouped repository carries its main's.
   * Null, or absent from an older core, for a repository at the project root.
   */
  groupId?: string | null
  capabilities: Capability[]
  /** Active agent sessions whose scope covers this path. */
  agentSessions: string[]
  lease: LeaseInfo | null
  /**
   * Every lock covering this path. More than one only when conversations work
   * Alongside; `lease` is the first of them, kept for older readers.
   */
  leases?: LeaseInfo[]
  hasMemory: boolean
  /**
   * Where a person says a repository stands, set from its row: the same
   * status and note as a topic's, and it stays until changed. Only on a
   * repository's own checkout (`kind: 'main'`); absent elsewhere and from an
   * older core.
   */
  mark?: ConversationMark | null
  lastProbedAt: number
  /** Disk footprint, surfaced because it accumulates silently (§16). */
  diskBytes: number | null
  /**
   * A repository on another machine, reached over SSH by the core. `path` is
   * then a folder the core keeps for it (its memory lives there), never the
   * code: every git call, file read and shell goes to `remote.path` on
   * `remote.target`. Absent for every checkout on the core's own disk.
   */
  remote?: WorkspaceRemote
  /**
   * What is switched off for it (features.ts), worked out by the core from the
   * project's settings. Absent from an older core: nothing is.
   */
  off?: RepoFeature[]
}

/** Where a remote repository lives, and whether it could be reached last time. */
export interface WorkspaceRemote {
  id: string
  /** `user@host` or a Host name from the core machine's ~/.ssh/config. */
  target: string
  port: number | null
  /** The folder on that machine. */
  path: string
  /** Null when the last probe answered; the error otherwise. */
  error: string | null
  /**
   * The branch checked out there, read even with git switched off (then it is
   * the one git call made): what branch protection is judged on. See `standingOn`.
   */
  branch?: string | null
}

/**
 * A repository on another machine, as a project's settings keep it. The SSH
 * key is either the core machine's own (agent, ~/.ssh/config) or one saved in
 * Cockpit (`keyId`, a 0600 file under COCKPIT_HOME/ssh/keys).
 */
export interface RemoteRepo {
  id: string
  /** Its name in the project, unique there. */
  name: string
  target: string
  port: number | null
  path: string
  keyId: string | null
}

/**
 * §4 — a name + a set of workspaces, plus optional decorations.
 *
 * Durable on purpose: a topic outlives the daemon, the window and the day,
 * because that is the granularity at which work is actually picked up and put
 * down. Sessions inside it stay disposable (§6) — that separation is the point.
 */
export type TopicState =
  /** Worktrees on disk, agents may run, no server is bound. */
  | 'stopped'
  /** Runtime up, ports bound, preview reachable. */
  | 'running'
  | 'closed'

export interface Topic {
  id: string
  projectId: string
  /** Human name, e.g. "Two-factor auth". */
  name: string
  /** Branch- and folder-safe form; the branch created in every repo it spans. */
  slug: string
  /**
   * §7 — the folder holding `.cockpit/memory.md` and the cross-repo
   * `CONTEXT.md`. Null for a topic merely inferred from branch names, which
   * has nowhere to keep either.
   */
  rootPath: string | null
  workspaceIds: string[]
  state: TopicState
  ticket: TicketRef | null
  review: ReviewRef | null
  setup: Setup
  /**
   * §7 — `worktrees.setup` running in its new worktrees, or what failed
   * there. Null once every line exited cleanly, and for a topic with none.
   */
  preparing?: TopicPreparation | null
  /** Inferred from matching branch names rather than opened deliberately. */
  derived: boolean
  /**
   * Where a person says the topic stands, set by hand from its header: To
   * review, On hold, Done, or only a note. The same shape as a conversation's,
   * but it stays until changed: no turn sent on the topic clears it. Always
   * null for an inferred topic, which has no record to keep it in.
   */
  mark?: ConversationMark | null
  createdAt: number
  updatedAt: number
}

/** One repository's `worktrees.setup` list, as it stands. */
export interface PreparationStep {
  repo: string
  /** Where its output is: the checkout it runs in. */
  workspaceId: string | null
  state: 'running' | 'failed' | 'done'
  /** The line running now, or the one that failed. */
  command: string
  /** How it failed — the last lines it wrote. */
  detail?: string
}

export interface TopicPreparation {
  state: 'running' | 'failed'
  steps: PreparationStep[]
}

export interface TicketRef {
  provider: string
  key: string
  title: string
  status: string
  url: string
}

/**
 * §5 — the `tickets` capability as this machine can use it: which tracker the
 * manifest names, and whether this machine holds a way in. Null from
 * `tickets.status` when the project has no tickets at all (absent = invisible).
 */
export interface TicketsStatus {
  provider: TrackerProvider
  /**
   * Where this machine's account for it is kept, without a trailing slash:
   * `https://<site>.atlassian.net`, or `https://trello.com`.
   */
  site: string
  /** The Jira project key the list is narrowed to, when the manifest names one. */
  project: string | null
  connected: boolean
  /** Who the token answers to, once connected: the Atlassian email, the Trello username. */
  email: string | null
  /** Before connecting: the repository's git email, which usually is that account. */
  suggestedEmail: string | null
}

/**
 * §5 — the trackers Cockpit reads, and the few words in which they differ.
 * Everything else about a ticket is the same shape whichever answered it; a
 * part one tracker does not have (Jira's priority, Trello's due date) is
 * simply absent, and the window draws nothing for it.
 */
export const TRACKERS = {
  jira: { name: 'Jira', assignee: 'Assignee', nobody: 'Unassigned' as string | null },
  trello: { name: 'Trello', assignee: 'Members', nobody: null as string | null },
} as const
export type TrackerProvider = keyof typeof TRACKERS
export function isTracker(p: string | null | undefined): p is TrackerProvider {
  return !!p && Object.prototype.hasOwnProperty.call(TRACKERS, p)
}
/** "Jira", "Trello"; a provider this does not know reads as "the tracker". */
export function trackerName(p: string | null | undefined): string {
  return isTracker(p) ? TRACKERS[p].name : 'the tracker'
}

/**
 * §5 — the tracker a project reads its tickets from, as the Tickets picker in
 * the project's settings names it: `tickets:` in cockpit.yaml, or this
 * machine's settings for a project without one.
 */
export type TrackerChoice =
  | { provider: 'trello'; board: string }
  /** No `project`: every project on the site, as a cockpit.yaml may say. */
  | { provider: 'jira'; baseUrl: string; project?: string }

/** One board or project an account on this machine can reach: a row of the Tickets picker. */
export interface TicketPlace {
  choice: TrackerChoice
  name: string
  /** The account it was read with: a Trello username, a Jira site's host. */
  account: string
}

export interface TicketPlaces {
  places: TicketPlace[]
  /** The trackers this machine holds an account for. */
  connected: TrackerProvider[]
  /** An account that could not be read, one line each. */
  problems: string[]
}

/**
 * Where a status stands, by its words alone: what a Trello list's name says
 * (Trello has no categories), and what the window shows for a status a topic
 * kept before the tracker answers. Jira's own category wins wherever Jira
 * gives one. A word none of these knows is under way on Jira, where every
 * status past the first usually is, and to do on Trello, where a board's
 * first lists are its ideas and inbox.
 */
export function phaseOfStatus(status: string, provider?: string): TicketPhase {
  const s = status.toLowerCase()
  if (/\b(done|complete[d]?|closed|shipped|released|finished|deployed|live|merged|resolved|archived?)\b/.test(s)) return 'done'
  if (/\b(to ?do|open|backlog|new|inbox|ideas?|icebox|triage|later|next|planned)\b/.test(s)) return 'todo'
  if (/(doing|progress|review|\bqa\b|test|\bwip\b|started|working|current|ongoing|blocked|staging|hold)/.test(s)) return 'doing'
  return provider === 'trello' ? 'todo' : 'doing'
}

/** Jira's three status categories, which every workflow's statuses fall into. */
export type TicketPhase = 'todo' | 'doing' | 'done'

/** A ticket as a list shows it. */
export interface TicketSummary {
  key: string
  title: string
  status: string
  phase: TicketPhase
  /** Story, Bug, Task, Sub-task… as the tracker names it. */
  type: string
  assignee: string | null
  url: string
}

/**
 * §5 — what an act in Cockpit does to its ticket: create the topic, open its
 * pull request, merge it. Worked out before the act, shown in its question,
 * and made once the act went through.
 */
export type TicketEvent = 'open' | 'pr' | 'merge'

export interface TicketMove {
  key: string
  /** The status it is in now. */
  from: string
  /** The status it goes to, or null when it stays where it is (a link only). */
  to: string | null
  /** The workflow's transition that gets it there, as Jira names them: by id. */
  transitionId: string | null
  /** Pull requests to link on the ticket, filled in once they exist. */
  links?: { url: string; title: string }[]
  /** The tracker it is made in, for the words around it ("In Trello, …"). */
  provider?: TrackerProvider
}

/**
 * A ticket linked to another, with the relation as the tracker words it from
 * the other one's side: "is a parent of", "blocks", "is blocked by".
 */
export interface TicketLink extends TicketSummary {
  relation: string
}

/**
 * §5 — why a ticket could not be read, for the window to say in its own
 * words: Jira not answering is nothing to fix here, a refused token is.
 * `line` is the cause in a few words; `detail` the raw error, for a tooltip.
 */
export interface TicketProblem {
  kind: 'network' | 'auth' | 'access' | 'tracker'
  line: string
  detail?: string
}

/** A ticket as the Ticket tool and the agent read it. */
export interface TicketDetail extends TicketSummary {
  priority: string | null
  labels: string[]
  /** Converted to Markdown from the tracker's own format. */
  description: string
  parent: TicketSummary | null
  subtasks: TicketSummary[]
  /** Other tickets linked to this one, in Jira's order. */
  links: TicketLink[]
  /** The latest first, at most a few. */
  comments: { author: string; at: number; body: string }[]
  /** Trello: when it is due, and whether that was ticked off. */
  due?: { at: number; done: boolean } | null
  /** Trello: its checklists, in the card's order. */
  checklists?: TicketChecklist[]
  /** Links on it that are not tickets: a pull request, a document. */
  webLinks?: { title: string; url: string }[]
}

/** One checklist; an item that is itself a card carries it as `ticket`. */
export interface TicketChecklist {
  name: string
  items: { text: string; done: boolean; ticket?: TicketSummary }[]
}

export interface ReviewRef {
  provider: string
  number: number
  title: string
  state: 'draft' | 'open' | 'merged' | 'closed'
  url: string
  ci: 'unknown' | 'pending' | 'passing' | 'failing'
}

/**
 * §15 — what this machine has been told about one project.
 *
 * Machine-local for the same reason the display name is: setting one lives in
 * `~/.cockpit`, never in a file inside somebody's checkout. A team convention
 * belongs in `cockpit.yaml`, which is versioned and reviewed; "do not let me
 * commit to main on this laptop" is not a team convention, it is a handrail
 * one person put up.
 */
export interface ProjectSettings {
  /**
   * The branch this project forks from and lands on, when the probe gets it
   * wrong. Null means "ask git": `origin/HEAD`, then main, master, develop.
   * A repository whose default is `develop` and whose `main` is a stale
   * release branch is the case this exists for.
   */
  defaultBranch: string | null
  /**
   * §16 — per repository, the branches Cockpit refuses to commit on, and only
   * pushes to what arrived through Send to. Keyed by `Workspace.repoName`.
   *
   * This used to be one hardcoded rule: never commit on the default branch,
   * applied to agents and people alike. For an agent that is §16 and it stays
   * absolute. For a person it was a guess about how they work, and it was
   * wrong often enough to be worth removing — plenty of repositories are
   * committed to directly, on purpose, by the one person who owns them.
   *
   * Then it was one list for the whole project, which was the wrong level: a
   * project of an API on `main` and a front on `dev` has two different
   * branches worth guarding, and a list that applies `dev` to both guards a
   * branch the API does not have. The key is the repository, so every
   * checkout of it — its main one and a topic's branch of it alike — answers
   * to the same list.
   *
   * Opt-in: Cockpit offers to protect each repository's default branch when a
   * project is created or a repository joins one, and otherwise nothing is
   * protected until you protect it. `*` is allowed, so `release/*` covers a
   * family.
   */
  protectedBranches: Record<string, string[]>
  /**
   * §9 — where this project's lasting documentation lives: a folder inside one
   * of its repositories, or a repository of its own (a wiki, a vault). Absolute.
   * Null falls back to the manifest's `docs:`, then to a `docs/` folder at the
   * root. Agents read it; they never write it during work — changes to it are
   * proposed by the Document step and accepted one by one.
   */
  docsPath: string | null
  /**
   * §7 — repositories this machine was told to leave out of the project, as
   * paths relative to its root. They stay on disk exactly as they were; the
   * list is what keeps detection, and a manifest's `repos:`, from bringing
   * them straight back.
   */
  untrackedRepos: string[]
  /**
   * How the project is drawn where there is no room for its name — the rail's
   * tile. `mark` is up to three letters, null for the two Cockpit takes from
   * the name. `logo` is an image as a `data:` URL, already scaled down to a
   * tile's size, and wins over both.
   */
  mark: string | null
  logo: string | null
  /**
   * The same, per repository, keyed by `Workspace.repoName`: what the
   * repository menu shows when the tool strip is too narrow for the name.
   */
  repoMarks: Record<string, string>
  /**
   * Skills a new conversation in this project starts with switched off — the
   * composer's starting point, changed there for one conversation or saved
   * back here for all of them.
   */
  skillsOff: string[]
  /**
   * §4 — where each repository's work last went, keyed by `Workspace.repoName`:
   * the branch Send to starts from next time, until another is picked. Unset
   * means the topic's base. Send to is one act everywhere: it pushes, opens a
   * pull request when origin is on GitHub or Bitbucket, and asks whether to
   * complete the merge.
   */
  landsOn: Record<string, string>
  /** Repositories on other machines, reached over SSH (`Workspace.remote`). */
  remoteRepos: RemoteRepo[]
  /** The project's default for each switch (features.ts). Absent is on. */
  features: FeatureSwitches
  /**
   * Per repository, keyed by `Workspace.repoName`: a switch set here wins over
   * the project's; one absent follows it.
   */
  repoFeatures: Record<string, FeatureSwitches>
  /**
   * §5 — the tracker, for a project without a cockpit.yaml to name it in.
   * A manifest's `tickets:` wins; the picker writes there when there is one.
   */
  tickets: TrackerChoice | null
}

export interface Project {
  id: string
  name: string
  /** §15 — this machine's settings for it. Never written into the repo. */
  settings: ProjectSettings
  /** Root folder that contains the manifest, or that was simply pointed at. */
  root: string
  /** Null when running manifest-less on detection alone (§5). */
  manifestPath: string | null
  capabilities: Capability[]
  defaultSetup: Setup
  workspaceIds: string[]
  topicIds: string[]
}

/** §7 — a lease is taken on a set of subtrees, never on a topic. */
export interface LeaseInfo {
  id: string
  holder: string
  paths: string[]
  acquiredAt: number
  expiresAt: number | null
  reason: string
  /**
   * §7 — held Alongside: other conversations that also agreed to share may
   * work in the same paths. Only a conversation wanting them to itself is
   * stopped. Absent from an older core, which only ever held exclusive ones.
   */
  shared?: boolean
}

/**
 * §7 — what a session is *for*.
 *
 * The doc's scope table is four rows, and until now the code had none of them:
 * a session was a bag of `workspaceIds` with a `topicId` bolted on the side,
 * so "an agent on this topic" and "an agent on this repo" were the same call
 * with different checkboxes ticked, and nothing downstream could tell them
 * apart. The scope is what the window, the journal and the preamble read.
 *
 * The **lease is still taken on paths and never on this** (§7: "le verrou porte
 * sur des chemins, jamais sur des topics"), which is what makes a topic
 * agent and a repo agent inside it collide exactly as they should.
 */
export type AgentScope =
  /** Every worktree the topic spans, with its memory and CONTEXT.md (§6). */
  | { kind: 'topic'; topicId: string }
  /**
   * Every repository in the project, at its main checkout (§7, C0) — or, with
   * `only`, the ones named and no others: the backend and the service beside
   * it, with the rest of the project neither handed to the engine nor leased,
   * so a second conversation can run on what was left out.
   *
   * `only` is workspace ids. Absent on a scope being aimed means all of them;
   * a conversation's own scope always carries the set it was started on.
   */
  | { kind: 'project'; projectId: string; only?: string[] }
  /**
   * One checkout — a worktree, or a main, or a folder with no repo at all.
   * Or a group (§4): the repositories in its folder, each at its main
   * checkout, the way a topic is its branches.
   */
  | { kind: 'workspace'; workspaceId: string }
  /** One subtree of one checkout, for when the blast radius should be smaller. */
  | { kind: 'folder'; workspaceId: string; subpath: string }

/**
 * §6 — one exchange in a conversation.
 *
 * A session used to carry a single `prompt` column that `agent.resume`
 * overwrote, so the opening question was destroyed the first time the work was
 * picked back up: exactly the state in which nobody can tell what a session was
 * ever for. Turns are append-only; the session's `title` is turn 1 and never
 * moves.
 */
/**
 * §16 — "Coût affiché", and §6's reason for existing: a conversation whose
 * context is filling up is one whose quality is about to fall off, and you
 * cannot act on that if nothing says it.
 *
 * Every number here is the engine's own. `window` in particular is *reported*,
 * not assumed: `claude` names the context window of the model it actually used
 * on its result event, which is the difference between a percentage that is
 * true and one that is a guess baked into a table that rots.
 */
export interface TurnUsage {
  /** Fresh prompt tokens — small, once a conversation is warm. */
  input: number
  output: number
  cacheRead: number
  cacheCreation: number
  /**
   * How full the window was for this turn: everything the model was sent,
   * cached or not. This is the number a meter is about, and it is not the sum
   * of the turn's tokens — it is the size of the conversation so far.
   */
  context: number
  /**
   * How much of `context` the model read back out of the cache on that same
   * last call, rather than being sent whole. The remainder is what this turn
   * actually had to put on the wire.
   *
   * Per-call like `context` and for the same reason: `cacheRead` above is the
   * turn's total across every call it made, which can be many times the window.
   */
  contextCached: number
  /** The engine's own figure for the model it used. 0 when it did not say. */
  window: number
  /**
   * What *this* turn cost. The engine reports a running total per process, so
   * this is the delta — which is also what makes a resumed conversation add up
   * rather than start again from zero.
   */
  costUsd: number
  /** Which model actually answered, as the engine names it. */
  model: string
}

/**
 * A turn said while the last one was still running, as the window draws it:
 * the words and the pictures, the same bubble it will be once it goes in.
 */
export interface QueuedAsk {
  /** As typed, `#handle` chips included. Empty for a screenshot sent alone. */
  prompt: string
  attachments: Attachment[]
  /** What `agent.unqueue` names it by: the words, or a summary of the files. */
  key: string
}

/**
 * A file the person put into the box: a screenshot pasted out of the clipboard,
 * a log dropped onto the composer, a mockup picked with the `+`.
 *
 * The window sends the bytes; the core writes them under its own home and
 * hands back one of these. Two things are needed and neither can be dropped:
 * the **path**, because a file on disk is the only form an agent can go back
 * to on a later turn or after a resume, and the **name the person gave it**,
 * because `att_1f3a-Capture.png` is not what they will call it in the next
 * sentence.
 */
export interface Attachment {
  id: string
  /** As it was on their disk, which is how they will refer to it. */
  name: string
  /**
   * The short name it answers to inside the prompt — `#sidebar-reference`.
   *
   * What makes "this screenshot goes with point 2" a thing the message can
   * say. Empty on every turn taken before anchors existed, which reads as
   * "about the message as a whole" and is exactly right for those.
   */
  handle: string
  /** `image/png`, `text/plain`, `application/pdf` — as the browser reported it. */
  mediaType: string
  /** Where the core wrote it. Inside a directory every session may read. */
  path: string
  bytes: number
  /**
   * Whether the model can be *shown* it rather than told where it is.
   *
   * True only for the four formats the API takes inline — png, jpeg, gif,
   * webp. A HEIC screenshot is an image to a person and a file to the engine,
   * and pretending otherwise would send bytes that come back as an error.
   */
  image: boolean
  /**
   * Text that was pasted into the box and folded into a tag rather than left
   * sprawling across it.
   *
   * It is still what was *said*, not a file anyone has on disk, so the core
   * writes it back into the message where the tag stands — the engine reads
   * it inline, exactly as if it had been typed there. The copy on disk is for
   * later turns, the same as every other attachment.
   */
  pasted?: boolean
  /**
   * Folded text that was not brought in from outside but picked out of this
   * very conversation: a passage selected in the thread and referred to.
   *
   * Always beside `pasted` — it travels and is drawn the same way, a tag in
   * the sentence and the words written back in where the tag stands. What
   * differs is what the engine is told it is: not new material to read, but
   * the part of what was already said that the sentence around it is about.
   */
  quoted?: QuoteSource
  /**
   * A picked element's picture (`quoted: 'element'`), copied beside the
   * attachment. The engine is shown it right after the element's text.
   */
  shot?: string
}

/**
 * Who said the passage a reference points at: the agent, in an answer; the
 * person, in a question; or `thread`, when the selection ran across both.
 *
 * `conversation` is the one that is not a passage of this thread at all: a
 * summary of another conversation in the same project, tagged with `@` so
 * this one starts from where that one got to. The attachment's `name` is that
 * conversation's title.
 *
 * `terminal` is a command this conversation suggested, run from its code card
 * in the Terminal: the line, what it printed and how it ended. The
 * attachment's `name` is the command.
 *
 * `ticket` is a ticket of the project's tracker, pointed at with `@`: read
 * when it was picked, as `ticket_read` answers. The attachment's `name` is
 * its key.
 *
 * `element` is an element of the page in the Browser tool, pointed at with
 * the pick: where it is, how it is styled, its markup, and (`shot`) its
 * picture. `devtools` is a console line or a request from that tool's
 * devtools. The `name` of either is what its chip says.
 */
export type QuoteSource = 'agent' | 'user' | 'thread' | 'conversation' | 'terminal' | 'ticket' | 'element' | 'devtools'

/** What `agent.summary` answers: another conversation, as context for this one. */
export interface ConversationSummary {
  title: string
  summary: string
  /**
   * Written by a model from the transcript. False when there was no engine to
   * write it, and what came back is the transcript's own outline instead.
   */
  drafted: boolean
}

/** The same file on its way in, before the core has anywhere to put it. */
export interface AttachmentInput {
  name: string
  /** Chosen by the window, which is where the prompt naming it was written. */
  handle: string
  mediaType: string
  /** Base64, with no `data:` prefix. */
  data: string
  /** Folded text rather than a file — see `Attachment.pasted`. */
  pasted?: boolean
  /** A passage of this conversation, referred to — see `Attachment.quoted`. */
  quoted?: QuoteSource
  /** A picked element's screenshot id in the browser (`BrowserPicked.shot`). */
  shot?: string
}

/** The model and effort a turn was run at, as the composer said. */
export interface TurnPick {
  model: string
  effort: string
}

export interface AgentTurn {
  id: string
  seq: number
  prompt: string
  startedAt: number
  endedAt: number | null
  status: 'running' | 'done' | 'failed'
  /** Absent on a turn from before it was kept, and on one the engine woke up into. */
  pick?: TurnPick
  /**
   * §16 — whether the tree as it stood before this turn was captured, and can
   * therefore be put back.
   *
   * Not every turn has one: a folder that has since been deleted, a snapshot
   * store that failed to initialise, and every turn taken before checkpoints
   * existed all answer no. The window offers the button only where there is
   * something behind it — an undo that might work is not an undo.
   */
  restorable: boolean
  /**
   * §16 — whether the state this turn's undo discarded is still there.
   *
   * An undo snapshots what it is about to throw away before throwing it, so
   * pressing it is not a one-way door. This is what makes that reachable
   * rather than merely true.
   */
  redoable: boolean
  /**
   * §16 — whether undoing from here also takes the conversation back: the
   * turn and those after it leave the thread, and the engine resumes before
   * them. False for an engine that cannot be resumed at a message, and for a
   * thread from before that was recorded — there an undo moves the files only.
   */
  forgettable: boolean
  /**
   * The turn whose undo took this one out of the conversation, or null while
   * it is still in it. The thread folds these away; a Redo from the turn named
   * here brings back exactly the ones it took.
   */
  undoneBy: string | null
  /**
   * §16 — copied in when this conversation was forked from another. Its files
   * were never this conversation's, so undoing from here takes back the
   * conversation only — and whatever this conversation itself changed since.
   */
  branched?: boolean
  /**
   * §16 — whether a Fork can start from here: a finished turn still in the
   * thread, whose last message the engine can be resumed at.
   */
  forkable?: boolean
  /** §16 — what it cost and how full the window was. Null before it lands. */
  usage: TurnUsage | null
  /**
   * What was attached to this turn, so the thread still says so tomorrow.
   *
   * Stored on the turn rather than derived from the prompt: the paths are
   * appended to what the engine reads, never to what the person wrote, and a
   * bubble that silently grew three filesystem paths would be a lie about what
   * was typed.
   */
  attachments: Attachment[]
}

/**
 * Who decides whether a tool call runs, as the engine names it.
 *
 * `auto` lets the engine's own classifier approve what is safe and asks about
 * the rest; `manual` asks about anything that writes or runs; `acceptEdits`
 * takes file edits without asking and asks about commands; `plan` reads and
 * proposes, and writes nothing (§3.7); `dontAsk` never asks, and refuses
 * whatever it would have asked about; `bypassPermissions` never asks, and runs
 * everything. `git push` and `git commit` are refused in every one of them —
 * that is `DEFAULT_DENY`, not the mode, and deny rules are read before the
 * mode is.
 */
export type PermissionMode = 'auto' | 'manual' | 'acceptEdits' | 'plan' | 'dontAsk' | 'bypassPermissions'

/** Something a conversation left running in the background. See `Conversation.background`. */
export interface BackgroundTask {
  /** The engine's id for it. */
  id: string
  /** In the agent's words: "Run the backend tests". */
  description: string
  /** `shell` for a command, `agent` for a sub-agent, or whatever else the engine calls it. */
  kind: string
  startedAt: number
  /** Its output can be read while it runs (`agent.taskLog`): known once the call that started it has answered. */
  log: boolean
  /** The shell line it runs, for a command. */
  command?: string
}

/**
 * A tool call the engine will not make until a person says yes.
 *
 * Live only, like the queue: the question belongs to the running process, and
 * a process that has gone has nobody left waiting for the answer.
 */
export interface PermissionRequest {
  /** The engine's id for the question — what the answer is addressed to. */
  id: string
  tool: string
  /** The call's own arguments, whole: the command, the file, the edit. */
  input: Record<string, unknown>
  /** The engine's one-line account of the call, when it gives one. */
  description?: string
  /** Why it had to ask rather than just run it. */
  reason?: string
  /** The call in the thread this is about, when the engine names it. */
  toolUseId?: string
  askedAt: number
}

/**
 * The tool an agent asks a person something with.
 *
 * It rides the same channel as a permission — the engine will not go on until
 * the window answers — but what it wants back is a choice rather than a yes:
 * the answers go in with the call, keyed by the question they answer.
 */
export const QUESTION_TOOL = 'AskUserQuestion'

export interface AgentQuestion {
  question: string
  /** A word or two naming what is being decided. */
  header: string
  options: { label: string; description: string }[]
  /** More than one option may be taken. */
  multiSelect: boolean
}

/** Each question's answer, by the question's own text. Several choices are joined with `, `. */
export type AgentAnswers = Record<string, string>

/** The questions in an `AskUserQuestion` call, read defensively: the model wrote them. */
export function questionsIn(input: Record<string, unknown>): AgentQuestion[] {
  const raw = input.questions
  if (!Array.isArray(raw)) return []
  const out: AgentQuestion[] = []
  for (const q of raw as Record<string, unknown>[]) {
    const question = typeof q?.question === 'string' ? q.question : ''
    if (!question) continue
    const options = Array.isArray(q.options) ? (q.options as Record<string, unknown>[]) : []
    out.push({
      question,
      header: typeof q.header === 'string' ? q.header : '',
      options: options
        .map((o) => ({ label: String(o?.label ?? ''), description: typeof o?.description === 'string' ? o.description : '' }))
        .filter((o) => o.label),
      multiSelect: !!q.multiSelect,
    })
  }
  return out
}

/**
 * The end of a working turn, in two or three sentences: what is now true, where
 * it stands, and — when the next move is the person's — the one question and
 * the replies that answer it. Written by the agent with a tool the core hosts
 * (`wrapTools.ts`), drawn by the window as a box under the answer.
 */
export const WRAP_TOOL = 'mcp__cockpit__wrap_up'

export interface AgentWrap {
  recap: string
  /** Absent when nothing waits on the person. */
  ask: string
  /** What a button sends, as the person would say it. The first is the agent's pick. */
  replies: string[]
  /**
   * §16 — staging, a commit or a push the person asked for, proposed and not
   * done: the agent never runs them. Cockpit does, as the person's own act,
   * when they press the card's button (core `agentGit.ts`).
   */
  git: AgentGitProposal | null
  /** The call's id, which is what the button names when it asks the core. Set by the window. */
  toolUseId?: string
  /** What came of the button, once it was pressed (`agent.git`). Set by the window. */
  done?: AgentGitDone | null
}

/**
 * What the person asked the agent to hand to git, as the agent wrote it down.
 *
 * - `message` set: a commit — of `files` when there are any, of every change otherwise.
 * - no `message`, `files` set: staging only.
 * - `push`: the branch goes to origin afterwards, or on its own with neither of the above.
 */
export interface AgentGitProposal {
  /** The repository's name, when the conversation is on more than one. */
  repo: string
  files: string[]
  message: string
  push: boolean
}

/** Journalled on the conversation's thread once the person's button has run. */
export const AGENT_GIT_EVENT = 'agent.git'

export interface AgentGitDone {
  toolUseId: string
  ok: boolean
  /** One line: what was done, or why it stopped. */
  text: string
}

/** The `git` field of a `wrap_up` call, read defensively: the model wrote it. */
export function gitProposalIn(raw: unknown): AgentGitProposal | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  const files = Array.isArray(o.files) ? [...new Set(o.files.map(str).filter(Boolean))] : []
  const message = str(o.message)
  const push = o.push === true
  if (!message && !files.length && !push) return null
  return { repo: str(o.repo), files, message, push }
}

/** A `wrap_up` call's input, read defensively: the model wrote it. */
export function wrapIn(input: Record<string, unknown>): AgentWrap | null {
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  const recap = str(input.recap)
  if (!recap) return null
  const git = gitProposalIn(input.git)
  // One decision per card: a proposal is the question, and its buttons are fixed.
  const ask = git ? '' : str(input.ask)
  const raw = Array.isArray(input.replies) ? input.replies : []
  const replies = ask ? [...new Set(raw.map(str).filter(Boolean))].slice(0, 2) : []
  return { recap, ask, replies, git }
}

export interface Conversation {
  id: string
  engine: string
  workspaceIds: string[]
  paths: string[]
  status: 'starting' | 'idle' | 'thinking' | 'ended' | 'failed'
  startedAt: number
  endedAt: number | null
  turns: number
  leaseId: string | null
  lastMessage: string | null
  /** Which topic it was run under, when it was run under one (§4). */
  topicId: string | null
  /**
   * §6 — the memory this conversation reads and writes: `off`, `new` (created
   * on its first note), or a memory's id. Chosen when it starts; a `/next`
   * hands the next conversation the same one.
   */
  memory: string
  /**
   * The engine's own resume handle (`claude --resume`, `codex exec resume`).
   * Without it a session dies with the daemon, and multi-day work is a fiction.
   */
  engineSessionId: string | null
  /** Ended, but the engine can pick the conversation back up. */
  resumable: boolean
  /**
   * The account it runs as (`Account.id`), or null for the engine's own login
   * on the machine the core runs on. Picked in the composer; between turns it
   * can change, and the next turn resumes as the other account.
   */
  account: string | null
  /** The opening prompt, kept so a resumed session is recognisable in a list. */
  prompt: string
  /** §7 — what this session is for. Resolved to `paths` at launch. */
  scope: AgentScope
  /** Turn 1's prompt, frozen: what the conversation is called, forever. */
  title: string
  /** §6 — every turn, oldest first. Append-only; a resume adds, never replaces. */
  history: AgentTurn[]
  /**
   * §6 — what has been said while it was still answering, in the order it goes
   * in. Live only: the queue is the running process's, so a conversation whose
   * process is gone has an empty one and nothing was lost.
   *
   * Carried on the conversation rather than fetched separately because the
   * window has to *show* it — a turn typed and then invisible until the engine
   * gets to it is indistinguishable from a turn that was dropped.
   */
  queued: QueuedAsk[]
  /**
   * Tool calls waiting on a yes or a no, oldest first. The turn is paused on
   * the first of them until it is answered.
   */
  pending: PermissionRequest[]
  /**
   * What it started and left running: a shell command or an agent sent off in
   * the background, oldest first. Live only, like the queue — the process owns
   * them, and they go with it.
   *
   * Between turns this is what tells "finished" from "waiting on something":
   * the engine picks the conversation up again on its own when each one ends.
   */
  background: BackgroundTask[]
  /**
   * A name for it is being written from turn 1. Live only: the window shows a
   * placeholder rather than the typed prompt, which is about to be replaced.
   */
  naming: boolean
  /**
   * §6 — where the conversation stands against its own limit, and what it has
   * cost so far.
   *
   * The context is the *last* turn's, not a sum: it is a level, not a total.
   * The cost is a sum, because that is what a cost is.
   */
  usage: {
    contextTokens: number
    contextWindow: number
    costUsd: number
    model: string
    /** When the engine last said what fills the window (`agent.context`); null before it ever has. */
    breakdownAt: number | null
    /**
     * What the engine holds back below its compaction window for the summary
     * itself: it compacts at the limit minus this. From the last breakdown;
     * null before there is one.
     */
    compactBuffer: number | null
  } | null
  /**
   * §16 — the tools the allow-list refused during the last turn, by name.
   *
   * The engine reports them on the event that ends the turn and then stops. A
   * conversation that ends with this non-empty did not finish what it was
   * asked: it ran out of permission, and that is a question for a person
   * rather than a session to leave sitting in a list looking done.
   */
  denials: string[]
  /**
   * §6 — removed from the list, but kept: its memory's notes point at it, and
   * a reference that leads nowhere is a memory that cannot be checked. Also
   * every one `/clear` or `/erase` took out. It goes for good only when a
   * person deletes it from the removed list. Null for every one still in the list.
   */
  hiddenAt: number | null
  /**
   * §7 — it works Alongside other conversations in the same folder rather than
   * holding the folder to itself. Set when it was started that way or when
   * another conversation joined it; it stays set, so picking it back up does
   * not lock out the one it was sharing with.
   */
  alongside?: boolean
  /**
   * §7 — what other conversations told it that it has not read yet, oldest
   * first. A message never starts a turn: a working agent reads it after its
   * next tool call, an idle one at the top of its next turn.
   */
  inbox?: PeerMessage[]
  /**
   * §16 — the conversation this one was forked from, and the turn it was
   * forked at. Kept after that conversation is removed: it is where the
   * copied turns came from, not a link that has to stay live.
   */
  forkedFrom?: { sessionId: string; title: string } | null
  /**
   * What the engine said it loaded when its process started: the composer's
   * Context popover reads it. Live only — kept by the core while it runs, and
   * absent until the conversation's process has started once.
   */
  loadout?: AgentLoadout | null
  /** What it was given beyond its scope, as chosen in the composer before it started. */
  choice?: LoadoutChoice | null
  /**
   * Where a person says it stands, set by hand from its tab: Brainstorm, To
   * review, On hold, Done — or only a note. Nothing the engine reports ever sets it, and
   * the next turn a person sends clears it: the work has been picked back up.
   */
  mark?: ConversationMark | null
}

/**
 * What a person can say about a conversation, a topic or a repository: the id
 * of one of the statuses in Settings (`CockpitSettings.statuses`).
 */
export type ConversationMarkKind = string

/** The icons a status may wear, by their lucide name. */
export const MARK_ICONS = [
  'lightbulb', 'scan-eye', 'circle-pause', 'circle-check', 'flag', 'star', 'bookmark', 'bug',
  'flame', 'zap', 'rocket', 'hammer', 'clock', 'circle-help', 'test-tube', 'eye', 'ban', 'heart',
] as const
export type MarkIcon = (typeof MARK_ICONS)[number]

/** The inks a status may wear: the window's own meaning colours, and none. */
export const MARK_COLORS = ['dim', 'accent', 'info', 'ok', 'warn', 'danger', 'agent'] as const
export type MarkColor = (typeof MARK_COLORS)[number]

/** One status a person can set: kept by id, so renaming it renames it everywhere. */
export interface MarkStatus {
  id: string
  label: string
  icon: MarkIcon
  color: MarkColor
}

/** The statuses a new machine starts with. */
export const MARK_STATUSES_DEFAULT: readonly MarkStatus[] = [
  { id: 'brainstorm', label: 'Brainstorm', icon: 'lightbulb', color: 'info' },
  { id: 'review', label: 'To review', icon: 'scan-eye', color: 'accent' },
  { id: 'hold', label: 'On hold', icon: 'circle-pause', color: 'dim' },
  { id: 'done', label: 'Done', icon: 'circle-check', color: 'ok' },
]

/** At most this many: the status sheet draws them side by side. */
export const MARK_STATUSES_MAX = 8

/**
 * A stored or sent list as it is kept: ids unique and plain, a name on each,
 * an icon and colour from the sets above. Not a list at all is the defaults;
 * an empty one stays empty (a note can still be left on its own).
 */
export function normalizeMarkStatuses(v: unknown): MarkStatus[] {
  if (!Array.isArray(v)) return MARK_STATUSES_DEFAULT.map((s) => ({ ...s }))
  const out: MarkStatus[] = []
  for (const raw of v) {
    if (out.length >= MARK_STATUSES_MAX) break
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Partial<MarkStatus>
    const id = typeof r.id === 'string' ? r.id.trim().toLowerCase() : ''
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id) || out.some((s) => s.id === id)) continue
    const label = typeof r.label === 'string' ? r.label.replace(/\s+/g, ' ').trim().slice(0, 24) : ''
    out.push({
      id,
      label: label || 'Untitled',
      icon: MARK_ICONS.includes(r.icon as MarkIcon) ? (r.icon as MarkIcon) : 'flag',
      color: MARK_COLORS.includes(r.color as MarkColor) ? (r.color as MarkColor) : 'dim',
    })
  }
  return out
}

export interface ConversationMark {
  /** Null for a note on its own. */
  kind: ConversationMarkKind | null
  note: string
  at: number
}

/**
 * The engine's own account of what it was given, from its `init` event.
 * Cockpit decides some of it (the tool set, the folders, its own MCP server);
 * the rest — skills, plugins, the user's MCP servers — comes from the engine's
 * settings, and this is the only place that says which ones actually loaded.
 */
/**
 * §6 — what a conversation is given beyond its scope, chosen in the composer
 * before it starts and fixed once it has: the engine reads all of it at launch.
 */
export interface LoadoutChoice {
  /** Instruction files left out (CLAUDE.md, AGENTS.md…), as absolute paths. */
  instructionsOff: string[]
  /** Skills switched off, by the name the engine lists them under. */
  skillsOff: string[]
  /**
   * The docs it reads instead of the project's: an absolute folder, or null
   * for none. Absent is the project's own Docs home.
   */
  docs?: string | null
  /** §5 — a conversation on a topic made from a ticket opens without it. */
  ticketOff?: boolean
}

/** §6 — where a skill is kept: the person's own, or a repository's (shared with it). */
export type SkillWhere = { kind: 'user' } | { kind: 'repo'; workspaceId: string }

/** §6 — a skill found on disk (`<dir>/<name>/SKILL.md`). */
export interface SkillInfo {
  name: string
  /** What the model reads to decide whether to use it. */
  description: string
  /** `library`: synced from claude.ai, read-only here; the engine calls it `anthropic-skills:<name>`. */
  where: SkillWhere['kind'] | 'library'
  workspaceId?: string
  repo?: string
  /** Its folder. */
  path: string
}

export interface AgentLoadout {
  at: number
  version: string | null
  cwd: string
  /** Every tool it can call, MCP tools included (`mcp__server__tool`). */
  tools: string[]
  mcp: { name: string; status: string }[]
  skills: string[]
  /** Sub-agents it can hand work to. */
  agents: string[]
  plugins: { name: string; source: string }[]
  /** Folders beyond its working directory (`--add-dir`). */
  dirs: string[]
}

/** §7 — one conversation's message to another (`mcp__cockpit__tell`). */
export interface PeerMessage {
  id: string
  fromId: string
  /** The sender's title, as it was when it wrote. */
  fromTitle: string
  toId: string
  toTitle: string
  text: string
  sentAt: number
}

export interface DiffFile {
  path: string
  oldPath: string | null
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'U'
  additions: number
  deletions: number
  /** §12 — the human/agent split, resolved from the journal. */
  attribution: 'human' | 'agent' | 'mixed' | 'unknown'
  binary: boolean
  /**
   * §7 — the conversations whose edits made this change, since the last
   * commit. More than one is a file two of them worked on. Uncommitted view
   * only; absent from an older core.
   */
  by?: { id: string; title: string }[]
}

export interface DiffHunkLine {
  kind: 'context' | 'add' | 'del' | 'meta'
  oldLine: number | null
  newLine: number | null
  text: string
}

export interface FileDiff {
  path: string
  binary: boolean
  lines: DiffHunkLine[]
}

/**
 * A ref as the Commits graph draws it. `current` is the branch HEAD is on;
 * `head` is HEAD itself when it is detached and so has no branch to stand for it.
 */
export interface GraphRef {
  name: string
  kind: 'local' | 'remote' | 'tag' | 'head'
  current: boolean
}

export interface GraphCommit {
  hash: string
  /** First parent first — the lane a commit continues is always its first. */
  parents: string[]
  subject: string
  author: string
  email: string
  /** Author time, ms. */
  ts: number
  refs: GraphRef[]
  /**
   * Reachable from a remote-tracking ref. Meaningless when the repository has
   * no remote at all, which `CommitGraph.hasRemote` says.
   */
  pushed: boolean
  /** A co-author trailer names an agent (Claude, Codex, Copilot…). */
  agent: boolean
  /**
   * Every push that left this commit at the tip of a remote branch, read from
   * that ref's reflog (`update by push`). Git keeps no other record of a push.
   */
  pushes: { ref: string; ts: number }[]
  /** On a file's commits: the name the file had after this one. */
  path?: string
}

export interface CommitGraph {
  commits: GraphCommit[]
  /** There are older commits past `limit`. */
  more: boolean
  hasRemote: boolean
}

export interface CommitDetail {
  hash: string
  parents: string[]
  author: string
  email: string
  ts: number
  committer: string
  committedTs: number
  subject: string
  /** The message after its subject line, trimmed. Empty when there is none. */
  body: string
  /** Against the first parent — a merge shows what it brought in. */
  files: Omit<DiffFile, 'attribution'>[]
  /**
   * The branches that hold this commit — not only the ones whose tip it is,
   * which is all a label on the graph can say. The current one first; a remote
   * branch is left out when the local one of the same name is already there.
   * Absent from a core older than 2.27.
   */
  branches?: GraphRef[]
}

export interface BlameCommit {
  hash: string
  author: string
  email: string
  /** Author time, ms. */
  ts: number
  subject: string
  /** False for the lines on disk that no commit has yet. */
  committed: boolean
  /** A co-author trailer names an agent, as on the Commits tool's rows. */
  agent: boolean
}

export interface FileBlame {
  /** False when git has no history for the file — untracked, or no commit yet. */
  tracked: boolean
  commits: BlameCommit[]
  /** One per line of the file: an index into `commits`. */
  lines: number[]
}

export interface SearchHit {
  workspaceId: string
  path: string
  line: number
  column: number
  text: string
}

/** One memory a conversation can be pointed at, as the picker lists it. */
export interface MemorySummary {
  id: string
  name: string
  kind: 'topic' | 'named' | 'project'
  /** How many entries are written in it — what "is this the one?" is judged by. */
  entries: number
  updatedAt: number
}

/** §6 — a memory that was erased, while Cockpit still keeps it. */
export interface ErasedMemory {
  /** Which erasing this is: one memory can be erased more than once. */
  key: string
  /** The memory it was. */
  id: string
  name: string
  kind: 'topic' | 'named' | 'project'
  entries: number
  erasedAt: number
}

export interface MemoryDoc {
  /** Which memory this is, for everything that edits it. */
  id: string
  name: string
  kind: 'topic' | 'named' | 'project'
  path: string
  content: string
  sections: { title: string; body: string }[]
  updatedAt: number | null
  /**
   * The conversations its notes are signed with, by `conversationRef` — what
   * a signature is shown as, since a repository and a date say nothing about
   * which conversation it was. A ref missing here is one that is gone.
   */
  sources: Record<string, MemorySource>
}

export interface MemorySource {
  title: string
  /** Removed from the list, and kept because this memory names it. */
  removed: boolean
}

/**
 * §9 — the documentation a project is linked to, as the window shows it.
 * `source` says who decided: this machine's settings, the manifest, or a
 * `docs/` folder found at the root.
 */
export interface DocsInfo {
  path: string
  /** `conversation`: one conversation reads another folder than the project's home. */
  source: 'settings' | 'manifest' | 'detected' | 'conversation'
  /** The checkout the path is in, when it is in one — where its Diff lives. */
  workspaceId: string | null
  /** The repository the docs are in, by folder name, and the folder inside it ('' for all of it). */
  repo: string | null
  folder: string
  /** What under the docs is not a page of them — `Clippings`, `Untitled*`. */
  exclude: string[]
  /** The page that says how the docs are organised, when there is one. */
  guide: string | null
  /** Cockpit's page contract with the project's own on top (`docs.contract` in the manifest). */
  contract: DocsContract
}

/** One thing a page does not do that the contract asks of it. */
export interface DocsIssue {
  code: 'frontmatter' | 'title' | 'summary' | 'type' | 'folder' | 'field' | 'size' | 'link'
  text: string
}

/**
 * §9 — one page, as the index has it: enough to list it, link to it, and say
 * what it lacks, without its text.
 */
export interface DocsPage {
  /** Relative to the docs folder. */
  path: string
  title: string
  /** `type:`, when the page says one. */
  kind: string | null
  /** `summary:`, or the quote under the heading: the page's line in the index. */
  summary: string | null
  aliases: string[]
  covers: string[]
  updated: string | null
  words: number
  /** The pages it links to, resolved. */
  links: string[]
  /** Links that name no page. */
  broken: string[]
  issues: DocsIssue[]
}

/**
 * §9 — one change the Document step proposes to one page. Nothing reaches the
 * docs until a person accepts it: the memory is disposable and written freely,
 * the docs are forever and gated.
 */
export interface DocsProposal {
  /** Relative to the docs folder. */
  path: string
  kind: 'new' | 'changed' | 'deleted'
  /** The page as the docs have it now; null for a new one. */
  before: string | null
  /** The page as proposed; null when it is proposed for deletion. */
  after: string | null
  /** The agent's one line on why, when it gave one. */
  why: string | null
  state: 'pending' | 'accepted' | 'rejected'
  /** The page changed in the docs after the proposal was drafted from it. */
  drifted: boolean
  /** What the proposed page does not do that the contract asks — shown on its card. */
  issues?: DocsIssue[]
}

/**
 * §9 — a page an agent said is wrong, incomplete or missing, while it worked.
 * A note, never an edit: it waits for the next moment the work is final.
 */
export interface DocsFlag {
  id: string
  /** A path from the docs' root — or, when `missing`, the name of a page to write. */
  page: string
  missing: boolean
  text: string
  sessionId: string | null
  topicId: string | null
  createdAt: number
}

/** One page an offer would bring up to date, and every reason it was picked. */
export interface DocsOfferPage {
  path: string
  missing: boolean
  reasons: string[]
}

/**
 * §9 — "these pages may be out of date", said at the moment the work is final:
 * after Send to the base, and in a `/next` handoff. Drafting is one click, in
 * the conversation that did the work, and touches only these pages.
 */
export interface DocsOffer {
  id: string
  projectId: string
  /** The conversation that did the work — where the draft is written. Null: none left. */
  sessionId: string | null
  topicId: string | null
  moment: 'send' | 'next'
  /** What happened, as the line says it: "Sent to dev". */
  label: string
  createdAt: number
  pages: DocsOfferPage[]
  /** Lasting memory entries (Decisions, Contracts, Constraints) the docs may not say yet. */
  memory: string[]
  flagIds: string[]
  /** `drafting` until its set is decided, then `done`. */
  state: 'open' | 'drafting' | 'done' | 'dismissed'
  setId: string | null
}

export interface DocsSignals {
  flags: DocsFlag[]
  offers: DocsOffer[]
}

export interface DocsProposalSet {
  id: string
  projectId: string
  docsPath: string
  /** The conversation the proposals were drafted in. */
  sessionId: string
  title: string
  createdAt: number
  status: 'drafting' | 'ready' | 'failed' | 'dismissed'
  detail: string | null
  files: DocsProposal[]
  /**
   * The memory entries the docs now cover, proposed for removal — the memory
   * emptying into the docs. Decided after the pages: pruning a note only makes
   * sense once the page that says it for good has been accepted.
   */
  forget: { entries: string[]; state: 'pending' | 'accepted' | 'rejected' } | null
}

export interface CoreStatus {
  /**
   * The version of the app that started this service — not of the window
   * asking. The service outlives the window, and after an update the two
   * differ until it is restarted; that difference is what the window shows.
   */
  version: string
  protocol: { major: number; minor: number }
  pid: number
  startedAt: number
  /** Absent from services older than protocol 2.8, as is everything below. */
  build?: 'packaged' | 'source'
  port?: number
  /** The address it listens on: `127.0.0.1` unless a deploy said otherwise. Since 2.47. */
  bind?: string
  /** `COCKPIT_PROJECTS`: where a new project goes when no Dev folder is set. Since 2.47. */
  projectsRoot?: string | null
  /**
   * `COCKPIT_PREVIEWS`: where a browser reaches a dev server this core runs,
   * with `{port}` for its port (`https://{port}.dev.example.org`). Null on a
   * core whose servers are on the window's own machine, at localhost. Since 2.48.
   */
  previews?: string | null
  /** COCKPIT_HOME: the database, attachments, checkpoints and logs. */
  home?: string
  /** Where this service's own output is written. */
  logPath?: string
  /** The Node it runs under — Electron's, whichever launched it. */
  runtime?: string
  /** The PATH every agent and server it starts inherits. */
  path?: string
  journalEvents: number
  projects: number
  workspaces: number
  activeLeases: number
  activeProcesses: number
  /**
   * The last update a server's auto-deploy made (deploy/autodeploy.sh writes
   * `COCKPIT_HOME/deployed.json`). Null where nothing deploys this service.
   */
  deployed?: DeployNote | null
}

/**
 * What moving a project to another core (a server) would carry, read before
 * it starts: the sheet shows it, and `problems` are what stop it.
 */
export interface MovePlan {
  projectId: string
  name: string
  root: string
  repos: {
    name: string
    /** Where the server clones it from; null when it has no origin, and goes whole. */
    url: string | null
    /** Commits on no branch of origin's default one: they travel in a bundle. */
    unpushed: number
    /** Files changed and not committed: carried as they are. */
    changed: number
  }[]
  /** Topic branches checked out beside the repositories. */
  worktrees: number
  conversations: number
  /** The project's own files outside its repositories: memory, docs, cockpit.yaml. */
  filesBytes: number
  problems: string[]
}

/** A move under way or just finished, as the sheet follows it. */
export interface MoveJob {
  id: string
  /** The server's name. */
  to: string
  startedAt: number
  done: boolean
  projects: MoveStep[]
}

export interface MoveStep {
  projectId: string
  name: string
  /** What it is doing now, in a few words. */
  step: string
  done: boolean
  error: string | null
  /** What the server did that is worth knowing: a branch kept under another name, a file left aside. */
  report: string[]
}

/** A project this machine moved away, kept so it can come back. */
export interface MovedProject {
  root: string
  name: string
  to: string
  at: number
}

/** One auto-deploy: the commit of main it took, or the one it could not. */
export interface DeployNote {
  sha: string
  subject: string
  at: number
  ok: boolean
  /** Why it was not deployed, when `ok` is false. */
  error?: string
}

/**
 * §15 — what the machine remembers about how this person works, as opposed to
 * what it remembers about any one project.
 */
export interface CockpitSettings {
  /**
   * The folder holding one folder per project (§7 layout). New projects are
   * created inside it. Null until it is named: nothing is ever created at a
   * guessed path, so the new-project sheet asks for a parent instead.
   */
  devRoot: string | null
  /** Command run to open a workspace in an editor. */
  ide: string
  /**
   * How a commit message is written — Draft follows it ahead of its own
   * format. Off means the built-in one line, in the repository's own style.
   */
  commitRules: CommitRules
  /**
   * How far a conversation's context may grow before the engine summarises it
   * (its auto-compact window), in tokens. Null is the model's whole window.
   * See `CONTEXT_LIMITS`.
   */
  contextLimit: number | null
  /**
   * A conversation left alone while its context is larger than this is
   * summarised shortly before the engine's cache expires. Null is never.
   * See `PAUSE_LIMITS`.
   */
  pauseLimit: number | null
  /** The terminal tab's shell. Null is the login shell (`$SHELL`). */
  shell: string | null
  /** §13 — how long the journal and Undo's snapshots are kept, in days. */
  journalRetentionDays: number
  /** §11 — the ports handed out to servers, inclusive. */
  portRange: [number, number]
  /** Ports never handed out, because something else on the machine owns them. */
  portBlocklist: number[]
  /**
   * The statuses a conversation, a topic or a repository can be given, in the
   * order they are offered. A status taken out of the list is taken off
   * everything that had it; a note beside it stays.
   */
  statuses: MarkStatus[]
}

/** The history lengths on offer, in days. */
export const HISTORY_DAYS = [7, 14, 30, 90, 365] as const

/** §11 — what a port range may be: unprivileged, and wide enough to be one. */
export function normalizePortRange(v: unknown): [number, number] | null {
  if (!Array.isArray(v) || v.length !== 2) return null
  const [lo, hi] = v.map((n) => Math.round(Number(n)))
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null
  if (lo! < 1024 || hi! > 65535 || hi! - lo! < 10) return null
  return [lo!, hi!]
}

/** The context limit a new machine starts on. */
export const CONTEXT_LIMIT_DEFAULT = 300_000

/**
 * The context limits on offer, smallest first; null is the model's whole window.
 *
 * Every call a turn makes reads the whole context back, so the level is what
 * the bill scales with: on the 1M window a long conversation sat at ~300k and
 * each of a turn's forty calls paid for all of it. Measured over two weeks of
 * real turns, the ones above 200k were two thirds of the spend. Past that the
 * engine summarises instead, and the memory keeps what a summary would lose.
 */
export const CONTEXT_LIMITS = [
  100_000, 150_000, 200_000, 250_000, 300_000, 400_000, 500_000, 600_000, 800_000, null,
] as const

/** A stored or sent limit as the engine accepts it: 100k to 1M, or the model's own. */
export function normalizeContextLimit(v: unknown): number | null {
  if (v === null) return null
  if (typeof v !== 'number' || !Number.isFinite(v)) return CONTEXT_LIMIT_DEFAULT
  return Math.min(1_000_000, Math.max(100_000, Math.round(v)))
}

/**
 * The sizes past which a pause gets a conversation summarised; null is never.
 *
 * The engine's cache lasts an hour. Picked up after that, the whole context is
 * written again at twenty times the price of reading it, so a long one is
 * summarised while it can still be read cheaply. Over two weeks of real turns
 * half the conversations left for an hour were never opened again, and their
 * summaries are paid for nothing: below ~150k that eats what the rest save.
 */
export const PAUSE_LIMITS = [null, 50_000, 100_000, 150_000, 200_000, 300_000] as const
export const PAUSE_LIMIT_DEFAULT = 150_000

export function normalizePauseLimit(v: unknown): number | null {
  if (v === null) return null
  if (typeof v !== 'number' || !Number.isFinite(v)) return PAUSE_LIMIT_DEFAULT
  return Math.min(1_000_000, Math.max(20_000, Math.round(v)))
}

/** §6 — one summary the engine wrote of a conversation, and works from since. */
export interface ConversationCompaction {
  at: number
  /** Markdown, as the agent reads it. */
  text: string
  /** Tokens in the context before it. */
  before: number
  /** The one the agent is working from now. */
  current: boolean
}

/** §7 — how a project comes into existence. Three sources, one layout. */
export type NewProjectSource =
  /** An empty project folder, optionally with a first repository inside it. */
  | { kind: 'scratch'; repoName: string | null }
  /**
   * A folder that already exists. `wrap` moves it into a project folder of its
   * own — the answer when the folder picked is itself a repository, which is
   * the one shape the layout rules out.
   */
  | { kind: 'folder'; folder: string; wrap: boolean; repoName: string | null }
  /** Cloned into `<project>/<repo>`, never into the project root. */
  | { kind: 'clone'; url: string; repoName: string | null; branch: string | null }

/**
 * §7 — how a repository joins a project that already exists.
 *
 * The same three sources as a new project, minus the one that makes no sense
 * here: there is no "register it where it is", because the whole point is that
 * it ends up beside its siblings under the project root.
 */
export type AddRepoSource =
  /** `git init` in `<project>/<repo>`, with one commit so it has a branch. */
  | { kind: 'scratch'; repoName: string }
  /**
   * A folder already on this machine, moved in. It is initialised on arrival
   * if it is not a repository yet — a backend written before anyone ran
   * `git init` is still a repository waiting to happen.
   */
  | { kind: 'folder'; folder: string; repoName: string | null }
  /** Cloned into `<project>/<repo>`. */
  | { kind: 'clone'; url: string; repoName: string | null; branch: string | null }


/**
 * §6 — what fills a conversation's window, in the engine's own accounting
 * (its `get_context_usage`, the figures behind `/context`). Asked once a turn
 * ends; read on demand through `agent.context`, never pushed with the list.
 */
export interface ContextBreakdown {
  at: number
  /** What the engine counts as in the window, and the window itself. */
  total: number
  max: number
  /** The level the engine compacts at, or null when it never does. */
  compactAt: number | null
  /**
   * `kind`: `used` is in the window, `deferred` is known but not loaded until
   * asked for, `buffer` is held back for the compaction itself, `free` is room.
   */
  categories: { id: string; name: string; tokens: number; kind: string }[]
  /** The parts of a category, keyed by the category's `id`, largest first. */
  parts: Record<string, { name: string; tokens: number; detail?: string }[]>
}

/* ── Accounts ─────────────────────────────────────────────────────────── */

/**
 * The kinds of account Cockpit holds. Agents run conversations; code hosts
 * answer pull requests; Jira and Trello answer tickets.
 */
export type AccountKind = 'claude' | 'codex' | 'github' | 'bitbucket' | 'jira' | 'trello'

export const AGENT_KINDS: AccountKind[] = ['claude', 'codex']
export const isAgentKind = (k: AccountKind): k is 'claude' | 'codex' => k === 'claude' || k === 'codex'

/**
 * One account, as the window sees it. Never carries a token: those stay with
 * the core (the engine's own folder, the keychain, or a 0600 file).
 */
export interface Account {
  id: string
  kind: AccountKind
  /** What the person calls it: "Personal", "Cashplannr". */
  name: string
  /** Who it is signed in as: an email, a username. Null while signed out. */
  identity: string | null
  /** The plan or organisation behind it, when the service says: "Max", "Team · Cashplannr". */
  plan: string | null
  /**
   * Where it applies. A code host: `bitbucket.org/cashplannr` (one workspace)
   * or `github.com` (every one). Jira: the site. Null for an agent.
   */
  host: string | null
  signedIn: boolean
  /** Why it is not usable, when it was checked and is not. */
  problem: string | null
  /**
   * The engine's own login on the core's machine, which Cockpit did not make
   * and does not remove. Every other agent account is a folder Cockpit keeps.
   */
  machine: boolean
  /** Its engine is not installed where the core runs. */
  missing?: boolean
}

/** Which agent account a project or topic starts its conversations with. */
export interface AccountUses {
  /** The account a conversation starts with when nothing narrower is set. */
  default: string | null
  projects: Record<string, string>
  topics: Record<string, string>
}

export interface AccountsState {
  accounts: Account[]
  uses: AccountUses
}

/**
 * One of a plan's usage limits, as the engine's own `/usage` reads it: the
 * 5-hour window, the week across all models, a week for one model.
 */
export interface PlanLimit {
  /** The engine's name for it: `session`, `weekly_all`, `weekly_scoped`. */
  kind: string
  /** "5-hour limit", "Weekly · all models", "Weekly · Fable". */
  label: string
  /** 0 to 100. */
  percent: number
  /** When it starts again, ms. */
  resetsAt: number | null
}

/** An agent account's plan limits, read without a turn. */
export interface AccountLimits {
  accountId: string
  name: string
  plan: string | null
  limits: PlanLimit[]
  /** When these numbers were read, ms; null if they never were. */
  readAt: number | null
  /** Why they could not be read just now, when they could not. */
  problem: string | null
}

/** A sign-in under way: the address to open, and whether it wants a code back. */
export interface AccountSignIn {
  id: string
  accountId: string
  /** Open this to sign in. Null until the engine has printed it. */
  url: string | null
  /** A code the person types on the page (device sign-in), when there is one. */
  userCode: string | null
  state: 'starting' | 'waiting' | 'done' | 'failed'
  error: string | null
}

/** A repository a code-host account can see, offered when cloning. */
export interface HostedRepo {
  accountId: string
  host: 'github' | 'bitbucket'
  /** `owner/name`. */
  fullName: string
  https: string
  ssh: string
  private: boolean
  /** Last push or update, ms. */
  updatedAt: number
  description: string | null
}
