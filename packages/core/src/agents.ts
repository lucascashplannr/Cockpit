import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { open, readFile, realpath, stat } from 'node:fs/promises'
import { CLAUDE_MODELS, FAMILY_ORDER, MEMORY_OFF, QUESTION_TOOL, WAKE_PROMPT, commandIn, commandPrompt, conversationRef, newId } from '@cockpit/shared'
import type {
  AgentAnswers, AgentLoadout, EngineModel, AgentScope, Attachment, ContextBreakdown, AttachmentInput, CockpitEvent, Conversation, ConversationCompaction, ConversationMark, ConversationMarkKind, AgentTurn, LoadoutChoice, MemorySource, PeerMessage, PermissionMode,
  PermissionRequest, QueuedAsk, TurnPick, TurnUsage, BackgroundTask,
} from '@cockpit/shared'
import * as accounts from './accounts.js'
import { getDb } from './db.js'
import { cleanMark, readMark } from './mark.js'
import { append, forSession, recordTouch, touchedBy } from './journal.js'
import { run, which } from './exec.js'
import * as leases from './leases.js'
import * as checkpoints from './checkpoints.js'
import * as attachments from './attachments.js'
import { ranUnasked } from './unasked.js'
import * as memory from './memory.js'
import * as docsTools from './docsTools.js'
import * as memoryTools from './memoryTools.js'
import * as memoryTidy from './memoryTidy.js'
import * as branchMap from './branchMap.js'
import * as wrapTools from './wrapTools.js'
import { DRAW_RULES } from './drawRules.js'
import { compactionsIn, restoredCost, rewound } from './engineTranscript.js'
import * as compactHook from './compactHook.js'
import * as agentGit from './agentGit.js'
import * as gitHook from './gitHook.js'
import * as peersTools from './peersTools.js'
import * as ticketTools from './ticketTools.js'
import * as remoteTools from './remoteTools.js'
import * as browserTools from './browserTools.js'
import { remoteAt } from './remoteMap.js'
import * as remote from './remote.js'
import * as docs from './docs.js'
import * as skills from './skills.js'
import { getTopic, getWorkspace } from './registry.js'
import { isInside, loadConfig } from './config.js'

/**
 * §7 — a session is a list of PATHS + an engine + a mode + a lease.
 * Never "a topic". That is what makes it work identically in C0 and C3.
 *
 * §16 — scope confined, command allow-list, never a push, never the main
 * branch, human diff review before any commit.
 */

/**
 * §16 — "périmètre confiné, liste blanche de commandes, jamais de push".
 *
 * Passed to every launch. Without it the engine runs in its default
 * non-interactive posture, which for `claude -p` means every file write waits
 * for an approval that has nowhere to arrive from — so the agent reports that
 * it needs permission and the session ends having changed nothing.
 */
export interface LaunchContext {
  /**
   * §7 — the other repositories in scope. The engine runs in `paths[0]`; every
   * other path has to be handed to it explicitly or a multi-repo session can
   * see exactly one of its repositories.
   */
  extraDirs: string[]
  /** §7 — some repositories are on another machine: the remote tools are offered. */
  remote?: boolean
  /**
   * §16 — "périmètre confiné", in the only form the engine actually enforces.
   *
   * This was an allow-list, and an allow-list does not confine: the flag it
   * was passed to is additive, so naming four tools left every other one
   * exactly as available as before. A session meant to read could still shell
   * out. Naming the set *outright* is what holds — the tools left out are not
   * refused at the call, they are absent from the list the model is given, and
   * it never reaches for them.
   */
  tools: string[]
  /**
   * §16 — "jamais de push", and no commit before a person has seen the diff.
   *
   * Command-level, and genuinely enforced: a call matching one of these is
   * refused as it is made and reported on the turn. This is the guard-rail
   * that has to hold even when the tool itself is allowed, because `Bash` is
   * one tool and `git push` is one command.
   */
  deny: string[]
  /**
   * Which model, and how hard it is asked to think. Both are the engine's own
   * flags, and both can be changed on a running process (`applyPick`). The
   * window is where the choice is made and remembered.
   */
  model?: string
  effort?: string
  /**
   * Who approves a tool call. What the mode does not approve by itself is
   * asked of the window over the control channel, and waits for an answer.
   * `plan` is §3.7 — "toute opération affiche son plan avant de s'exécuter",
   * applied to the agent itself: it reads and proposes, and writes nothing.
   */
  permissionMode?: PermissionMode
  /**
   * §6 — whether the conversation has a memory at all. Off, the engine is not
   * handed the memory tools nor told about them: a conversation asked to keep
   * nothing should not be invited to.
   */
  memory?: boolean
  /** §9 — whether the project has docs: the `docs_read` / `docs_search` tools. */
  docs?: boolean
  /** §5 — whether the project names a ticket tracker: the `ticket_read` tool. */
  tickets?: boolean
  /**
   * §6 — the engine's own settings for this launch (`--settings`): which
   * instruction files to leave out, which skills are off, and that AGENTS.md
   * is read beside CLAUDE.md. See `launchSettings`.
   */
  settings?: Record<string, unknown>
  /**
   * Instruction files the engine would not read on its own — an AGENTS.md in a
   * repository it was handed with `--add-dir` — said in the system prompt.
   */
  instructions?: string
}

/**
 * What an agent can reach when the project does not say otherwise.
 *
 * Editing, searching, and running commands — the job. `Bash` is in the set
 * because an agent that cannot run the test suite is a worse tool than the
 * terminal it replaces; what keeps it inside §16 is `DEFAULT_DENY`, not its
 * absence. `Skill` is in it because `--tools` replaces the set: left out, the
 * user's own skills in `~/.claude/skills` are on disk and unreachable, and the
 * agent says so instead of using them. It only loads instructions; anything a
 * skill then runs goes through `Bash` and the same deny list. A project
 * narrows or widens this in `cockpit.yaml` under `agents.allow`.
 */
export const DEFAULT_TOOLS = [
  'Read',
  'Edit',
  'Write',
  'Glob',
  'Grep',
  'NotebookEdit',
  'TodoWrite',
  'Bash',
  'Skill',
]

/**
 * §16's red lines. Push, because the doc forbids it outright. Commit, because
 * §7 requires the diff to be seen by a person first, and an agent that commits
 * its own work has taken that decision away. Add, because what goes into the
 * commit is that same decision. When the person asks for any of the three, the
 * agent proposes it on its recap card and Cockpit runs it on their click
 * (`agentGit.ts`). Worktree add, because a worktree on a branch no topic owns
 * is listed as a topic: an agent's throwaway preview checkout showed up in the
 * topic list as work the person never started (`gitHook.WORKTREE_REFUSAL`).
 *
 * Refused at the call rather than hidden from the model: it is told no, and
 * the turn carries what it asked for, so the thread can say which line was
 * crossed instead of merely that something was.
 */
export const DEFAULT_DENY = ['Bash(git push:*)', 'Bash(git commit:*)', 'Bash(git add:*)', 'Bash(git worktree add:*)']

/**
 * The historical name. `agents.allow` in a manifest is read as the tool set,
 * because that is what it was always meant to be — it simply could not be
 * enforced as one.
 */
export const DEFAULT_ALLOW = DEFAULT_TOOLS

export interface NormalizedEvent {
  kind:
    | 'ready'
    | 'message_start'
    | 'delta'
    | 'text'
    | 'tool'
    | 'tool_result'
    /**
     * How much of the answer has been written *so far*, in the engine's own
     * count. Not a journal entry and never persisted: it is a number that only
     * means anything while the turn it belongs to is still in flight.
     */
    | 'progress'
    /** §16 — what the turn cost and how full the window is. Engine-reported. */
    | 'usage'
    /**
     * §16 — how full the window is *right now*, from the call that just came
     * back. Distinct from `usage` on purpose: see `contextTokens`.
     */
    | 'context'
    /**
     * The engine will not make a call until someone answers. `requestId` is
     * what the answer goes back to; the call itself is `tool` and `input`.
     */
    | 'permission'
    /** A control request this driver does not handle, to be refused so the engine is not left waiting. */
    | 'control'
    /**
     * §7 — a hook this driver registered at `initialize` fired (a tool call
     * just finished). Answered with whatever messages are waiting for it.
     */
    | 'hook'
    /**
     * A call to an MCP server this process hosts (`type: 'sdk'`): `server` and
     * the JSON-RPC `message`, answered on the control channel. See memoryTools.
     */
    | 'mcp'
    /** The mode the engine says it is in, as `mode`. */
    | 'mode'
    /** The engine's answer to a control request this driver sent; `text` says why it refused. */
    | 'control_done'
    | 'control_error'
    /** §6 — the engine's answer to `get_context_usage`: what fills the window, as `breakdown`. */
    | 'context_usage'
    /**
     * The engine summarised its conversation — `/compact`, or on its own when
     * the window filled. `contextTokens` is where the window stands after,
     * `preTokens` where it stood before.
     */
    | 'compacted'
    | 'end'
    | 'error'
    /**
     * Something the engine started that outlives the call that started it — a
     * background command, a sub-agent. `task` says which and what.
     */
    | 'task_started'
    /** One of those has ended, however it ended. `task.summary` is the engine's own line about it. */
    | 'task_ended'
  /** `delta` / `text`: what was written. `end`: the closing message. */
  text?: string
  /** Which message this belongs to, so two in flight cannot be merged (§3.3). */
  messageId?: string
  /** `tool` / `tool_result`: what pairs a call with what it did. */
  toolUseId?: string
  tool?: string
  /** The tool's own arguments, whole. */
  input?: Record<string, unknown>
  paths?: string[]
  stdout?: string
  stderr?: string
  isError?: boolean
  interrupted?: boolean
  /** `mode` only: what the engine is actually running under. */
  mode?: PermissionMode
  /** `ready` only: what it says it loaded. */
  loadout?: AgentLoadout
  /** `hook` only: it fired inside a sub-agent. */
  subagent?: boolean
  /** `hook` only: which of the callbacks registered at `initialize`. */
  hook?: string
  /** `permission` / `control` / `control_done` / `control_error`: the id of the request. */
  requestId?: string
  /** `mcp` only: which hosted server, and the JSON-RPC message for it. */
  server?: string
  message?: Record<string, unknown>
  /** `permission` only: the engine's account of the call, and why it asked. */
  description?: string
  reason?: string
  /** `tool_result` only: where a call sent to the background writes its output. */
  outputFile?: string
  /** `context_usage` only. */
  breakdown?: ContextBreakdown
  /** `end` only: the invocations §16 refused during this turn. */
  denials?: string[]
  /** `task_started` / `task_ended` only. */
  task?: { id: string; description: string; kind: string; summary?: string; status?: string; toolUseId?: string }
  /** `progress` only: output tokens of the message being written right now. */
  outputTokens?: number
  /**
   * `context` only — what the model was actually holding on one call: its
   * fresh input plus everything served from cache.
   *
   * It has to come off a single assistant message, because the figures on the
   * closing `result` event are the turn's *cumulative* ones, summed over every
   * call it made. Those are right for money and wrong for occupancy: a turn
   * that reads twenty files makes twenty calls over the same ~80k window and
   * reports ~1.6M of cache reads, which is a real number answering a different
   * question. Added up as a level it read 1.69M of a 1M window — a meter past
   * 100%, telling someone to prune a conversation that was in fact 8% full.
   *
   * The last one of these in a turn is where the window actually stood when it
   * finished, which is the only thing the meter is asking.
   */
  contextTokens?: number
  /** `context` only — the model that made this call. */
  model?: string
  /** `context` only — how much of `contextTokens` came back out of the cache. */
  contextCached?: number
  /** `compacted` only — the engine did it by itself, at the context limit. */
  auto?: boolean
  /** `compacted` only — how full the window was before the summary. */
  preTokens?: number
  /**
   * `usage` only. `costUsd` is the engine's *running total for its process*,
   * not this turn's — the driver takes the delta, which is also what keeps a
   * resumed conversation adding up instead of starting over.
   */
  usage?: {
    input: number
    output: number
    cacheRead: number
    cacheCreation: number
    window: number
    cumulativeCostUsd: number
    model: string
    /** Every model this process has used, by the name its messages carry. See `answeredBy`. */
    models: Record<string, { model: string; window: number }>
  }
}

export interface EngineSpec {
  id: string
  bin: string
  /**
   * §6 — whether one process serves the whole conversation.
   *
   * A one-shot engine is spawned per turn with the prompt as an argument and
   * its stdin closed, so nothing can be said to it until it has finished. A
   * streaming engine is spawned once and holds its stdin open; every later
   * turn is a line written into it. That is what makes queueing the next
   * question — and watching the answer form — possible at all.
   */
  streaming: boolean
  /**
   * The process's arguments. For a streaming engine the prompt is *not* among
   * them: it goes over stdin through `encodeTurn`. It is still passed here so
   * that a one-shot engine can keep the same signature.
   */
  buildArgs(prompt: string, ctx: LaunchContext): string[]
  /**
   * §6 — the same conversation, picked back up. Without this a session cannot
   * outlive the daemon, and "work on it over several days" is a fiction: every
   * morning would start from an empty context against a stale memory.
   */
  buildResumeArgs(prompt: string, engineSessionId: string, ctx: LaunchContext, at?: string, fork?: boolean): string[]
  /**
   * §16 — the engine's id for a message it has just written, when the line is
   * one. Only an engine that can be resumed *at* such an id has this: it is
   * what lets an undo take back the conversation and not only the files.
   */
  anchorIn?(line: string): string | null
  /**
   * Streaming engines: one turn, as the line to write on stdin.
   *
   * `segs` is the turn in the order it was written — words, a picture, more
   * words. `prompt` is the same thing flattened, for an engine that can only
   * take a string. An engine whose input format has somewhere to put an image
   * should read `segs`, because that is where "this screenshot, at this point"
   * lives; anything else can ignore it and lose nothing but the inlining.
   */
  encodeTurn?(prompt: string, segs?: attachments.TurnSegment[]): string
  /** One line of output, as the zero or more things that happened in it. */
  parse(line: string): NormalizedEvent[]
  /**
   * Streaming engines with a control channel: the lines that open it, answer
   * a permission question, change the mode of a running process, and refuse a
   * request the driver has no answer for. Without it nothing can be asked, so
   * whatever the mode does not approve by itself is refused.
   */
  control?: {
    /** `memory`: whether the memory tools are hosted on this channel. */
    open(memory: boolean): string
    /** `refusal`: what the engine is told when the answer is no. */
    answer(requestId: string, allow: boolean, input: Record<string, unknown>, refusal?: string): string
    setMode(requestId: string, mode: PermissionMode): string
    /** The model from the next call on. Its cache is per model: the context is written again. */
    setModel?(requestId: string, model: string): string
    /** Launch settings changed on a running process; null puts a key back to the engine's own. */
    applySettings?(requestId: string, settings: Record<string, unknown>): string
    /** §6 — ask what fills the window. The id must start with `ctx_`: that is how the answer is told apart. */
    contextUsage?(requestId: string): string
    unsupported(requestId: string): string
    /** The answer to an `mcp` request: the server's JSON-RPC reply. */
    mcp?(requestId: string, response: Record<string, unknown> | null): string
    /** The answer to a `hook`: text the model reads after the tool's result, or nothing. */
    hook?(requestId: string, context: string): string
    /** The answer to the edit hook: why the edit is held, or nothing to let it through. */
    hold?(requestId: string, reason: string): string
  }
}

/**
 * Both engines announce their own session id on their own event shape; neither
 * is worth a parser branch, because the field name is the only difference.
 */
function engineSessionIdIn(line: string): string | null {
  const o = safeJson(line)
  if (!o) return null
  for (const key of ['session_id', 'sessionId', 'thread_id', 'threadId', 'conversation_id']) {
    const v = o[key]
    if (typeof v === 'string' && v) return v
  }
  return null
}

/** The `init` event, read into the shape the window shows. Missing fields are empty, never a throw. */
function loadoutIn(o: Record<string, unknown>): AgentLoadout {
  const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  const objs = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : []
  return {
    at: Date.now(),
    version: typeof o.claude_code_version === 'string' ? o.claude_code_version : null,
    cwd: String(o.cwd ?? ''),
    tools: strs(o.tools),
    mcp: objs(o.mcp_servers).map((m) => ({ name: String(m.name ?? ''), status: String(m.status ?? '') })),
    skills: strs(o.skills),
    agents: strs(o.agents),
    plugins: objs(o.plugins).map((p) => ({ name: String(p.name ?? ''), source: String(p.source ?? '') })),
    dirs: strs(o.additional_directories),
  }
}

function safeJson(line: string): Record<string, unknown> | null {
  const t = line.trim()
  if (!t.startsWith('{')) return null
  try {
    return JSON.parse(t) as Record<string, unknown>
  } catch {
    return null
  }
}

/** The files a call names, for §12's human/agent attribution on the diff. */
function pathsIn(input: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const key of ['file_path', 'path', 'notebook_path']) {
    const v = input[key]
    if (typeof v === 'string' && v) out.push(v)
  }
  return out
}

/**
 * What this harness does to the shell, said to the engine up front.
 *
 * §16's red lines are enforced with `--disallowedTools`, and a deny rule of
 * the form `Bash(git push:*)` puts every command through a matcher that has to
 * read it before it runs. A command carrying `$(…)` or backticks cannot be
 * read that way — the substitution is only knowable once it has run — so it is
 * refused outright with "Contains command_substitution".
 *
 * Nothing told the engine that, so it wrote one in the first minute of most
 * conversations (`git log … $(git rev-list --max-parents=0 HEAD)` is the
 * standard way to ask when a repository started), watched it fail, retried it
 * with `dangerouslyDisableSandbox` — which is about the sandbox and does
 * nothing here — and failed again. Two wasted calls and a red card in the
 * transcript, every time, before the work began.
 *
 * The rule is this harness's, not the project's, so it is stated here rather
 * than left to a CLAUDE.md nobody has written yet.
 */
const SHELL_RULES = [
  'You never run git add, git commit or git push here; when the person asks for one, it goes on your recap card (see "Staging, committing, pushing").',
  'You never make a git worktree either: a separate checkout is a Topic, which only the person creates. To try or preview something, change the checkout you are in (it can be undone) and run its dev server there.',
  'Bash in this session runs behind a permission check that reads each command before running it.',
  'A command containing command substitution — $(…) or backticks — cannot be read that way and is',
  'refused with "Contains command_substitution". Retrying it with dangerouslyDisableSandbox does not',
  'help: this is the permission matcher, not the sandbox. Write it as one command instead where you can',
  '(a pipe, xargs, or ; and &&); split it into two calls only when you need to read the first output',
  'before writing the second. Pipes, &&, ; and redirection are all fine.',
].join(' ')

/**
 * How to fetch and change things in fewer model calls. Every call re-reads the
 * whole context, and spend is context level × calls (`agent_turns`, Nov 2026:
 * 85% of tool-using calls made one tool call, in long runs of single greps and
 * `sed -n` slices).
 *
 * Replayed on real Cashplannr turns (2026-12-01): long turns made about a third
 * fewer calls and cost about 20% less; blind-judged quality did not differ
 * beyond what two runs of the same rules differ by. An earlier wording that
 * said calls are what a turn costs looked like it made the agent stop sooner,
 * so it says how, not why, and ends on covering the whole task.
 */
const BATCH_RULES = [
  '# Gathering and editing',
  'Fetch and change things in as few replies as the work allows:',
  '- When you can already name several things you need (files to read, patterns to search, commands to run), ask for all of them in one reply: several tool calls side by side, or one Bash command that chains them with `; echo ---;`. Wait for a result only when the next step depends on it.',
  '- Read a file once. If you will need more than one part of a file under about 600 lines, read it whole instead of in grep and sed -n slices.',
  '- Search wide first: one grep -rn over every folder that could hold the answer, with a few lines of context, then read the hits together.',
  '- When you know several edits to make, make them in one reply (several Edit calls side by side), not one per reply.',
  'Cover everything the task asks for; this changes how you fetch and edit, not how much you do.',
].join('\n')

/** The tools this process hosts for the conversation: its memory's, its docs', and who works beside it. */
function cockpitTools(ctx: LaunchContext): string[] {
  return [
    ...(ctx.memory ? memoryTools.TOOL_NAMES : []),
    ...(ctx.docs ? docsTools.TOOL_NAMES : []),
    ...peersTools.TOOL_NAMES,
    ...wrapTools.TOOL_NAMES,
    ...(ctx.tickets ? ticketTools.TOOL_NAMES : []),
    ...(ctx.remote ? remoteTools.TOOL_NAMES : []),
    ...browserTools.TOOL_NAMES,
  ]
}

/**
 * The tools that never ask: all of Cockpit's own but the remote command,
 * which asks as Bash does (`remoteTools.autoAllow`).
 */
function allowedCockpitTools(ctx: LaunchContext): string[] {
  return cockpitTools(ctx).filter((n) => n !== remoteTools.RUN_TOOL)
}

/** A choice as the window sent it, kept only for what it holds. */
function cleanChoice(c: LoadoutChoice | null | undefined): LoadoutChoice | null {
  if (!c) return null
  const list = (x: unknown) => (Array.isArray(x) ? [...new Set(x.filter((v): v is string => typeof v === 'string' && !!v))] : [])
  const out: LoadoutChoice = { instructionsOff: list(c.instructionsOff), skillsOff: list(c.skillsOff) }
  if (c.docs === null || typeof c.docs === 'string') out.docs = c.docs
  if (c.ticketOff === true) out.ticketOff = true
  return out.instructionsOff.length || out.skillsOff.length || 'docs' in out || out.ticketOff ? out : null
}

function readChoice(raw: unknown): LoadoutChoice | null {
  if (typeof raw !== 'string' || !raw) return null
  try {
    return cleanChoice(JSON.parse(raw) as LoadoutChoice)
  } catch {
    return null
  }
}

/**
 * §6 — what the engine is told through `--settings`, which it reads like a
 * settings file of its own for this one launch.
 *
 * AGENTS.md is read beside CLAUDE.md, not only where there is no CLAUDE.md
 * (the engine's default): a repository that keeps both meant both. The files
 * switched off in the composer are left out by path, and the skills by name.
 */
function launchSettings(choice: LoadoutChoice | null | undefined, contextLimit?: number | null): Record<string, unknown> {
  const out: Record<string, unknown> = {
    pluginConfigs: { 'cc-plugin-agents-md@builtin': { options: { instructionFiles: 'claude-md-and-agents-md' } } },
    // §16 — a shell `git add/commit/push` is refused with a sentence that sends
    // the agent to its recap card, before the deny rule refuses it in silence.
    // §6 — what every summary of the conversation is asked to keep.
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: JSON.stringify(gitHook.refusalHook()) }] }],
      PreCompact: [{ hooks: [{ type: 'command', command: JSON.stringify(compactHook.keepHook()) }] }],
    },
    // The engine's own prompt asks for a Co-Authored-By line on every commit,
    // and the agent carried it into the messages it proposes. A commit here is
    // the person's, written to Settings → Commit messages: no trailer. Both
    // names, the older one for an engine that predates `attribution`.
    attribution: { commit: '', pr: '' },
    includeCoAuthoredBy: false,
  }
  // The engine summarises once the context reaches this, instead of growing to
  // the model's whole window. Every call of a turn reads the context back, so
  // its level is what a turn costs — see `CONTEXT_LIMITS`. Not a prompt change:
  // the cache is untouched by it.
  if (contextLimit) out.autoCompactWindow = contextLimit
  if (choice?.instructionsOff.length) out.claudeMdExcludes = choice.instructionsOff
  if (choice?.skillsOff.length) out.skillOverrides = Object.fromEntries(choice.skillsOff.map((n) => [n, 'off']))
  return out
}

/** The most of one added AGENTS.md that is said; a file past it is cut and says so. */
const ADDED_INSTRUCTIONS_MAX = 40_000

/**
 * The AGENTS.md of each repository handed over with `--add-dir`.
 *
 * The engine reads CLAUDE.md there (see `engineEnv`) but never AGENTS.md, so a
 * repository that only keeps an AGENTS.md reached a multi-repo conversation
 * with no instructions at all. Said here instead, under its path — unless it
 * was switched off, or its CLAUDE.md already imports it.
 */
function addedInstructions(extraPaths: string[], choice: LoadoutChoice | null | undefined): string {
  const off = new Set(choice?.instructionsOff ?? [])
  const parts: string[] = []
  for (const dir of extraPaths) {
    const file = join(dir, 'AGENTS.md')
    if (off.has(file) || !existsSync(file)) continue
    const claude = join(dir, 'CLAUDE.md')
    if (existsSync(claude) && /(^|\s)@(\.\/)?AGENTS\.md\b/.test(readFileSync(claude, 'utf8'))) continue
    let body = readFileSync(file, 'utf8').trim()
    if (!body) continue
    if (body.length > ADDED_INSTRUCTIONS_MAX) body = body.slice(0, ADDED_INSTRUCTIONS_MAX) + '\n\n[… cut: the rest of ' + file + ' is in the file]'
    parts.push('# Instructions from ' + file + '\n\nThis repository is in your scope; follow these when you work in it.\n\n' + body)
  }
  return parts.join('\n\n')
}

/** Shared by start and resume, so the two cannot drift apart on permissions. */
function claudeCommon(ctx: LaunchContext): string[] {
  return [
    '--output-format', 'stream-json',
    '--verbose',
    // The turn is watched as it is written rather than reported once it is
    // over. Without this a three-minute turn is a spinner followed by a wall
    // of text, which is the whole of what made this feel like a batch job.
    '--include-partial-messages',
    // §16 — the tool set, replaced rather than added to. Comma-joined into one
    // argument on purpose: the flag is variadic, so space-separated values
    // would swallow the flag that follows them.
    // The question tool goes in whatever the project's own list says: it
    // reaches nothing, and without it an agent that is unsure can only guess.
    // The Skill tool too: which skills it gets is decided per conversation now
    // (`launchSettings`), so a project's tool list leaving it out only meant
    // no skill could ever run — `#name` in the box included.
    '--tools', [...new Set([...ctx.tools, QUESTION_TOOL, 'Skill']), ...cockpitTools(ctx)].join(','),
    ...(ctx.deny.length ? ['--disallowedTools', ctx.deny.join(',')] : []),
    // Chosen in the composer. What the mode does not approve by itself comes
    // back over stdio as a `can_use_tool` request and waits for the window.
    // Without the prompt tool it waited 65 seconds for an answer that had
    // nowhere to come from and was then refused, which is most of why a turn
    // in Cockpit ran longer than the same turn anywhere else.
    '--permission-mode', ctx.permissionMode ?? 'acceptEdits',
    // Without it the engine refuses a switch *into* bypassPermissions on a
    // running process, and the composer offers that switch mid-turn. It makes
    // the mode reachable, not active: what runs is still `--permission-mode`.
    '--allow-dangerously-skip-permissions',
    '--permission-prompt-tool', 'stdio',
    // §6 — the memory, hosted by this process over the control channel. Not
    // behind a question: a gate on the memory is the separate effort that
    // stops it being written (memoryTools.ts).
    ...(cockpitTools(ctx).length ? ['--mcp-config', memoryTools.MCP_CONFIG, '--allowedTools', allowedCockpitTools(ctx).join(',')] : []),
    // What the two flags above actually forbid, in words the engine reads
    // before it writes its first command rather than after — and when to
    // write the memory, which nothing else would tell it.
    '--append-system-prompt',
    SHELL_RULES + '\n\n' + BATCH_RULES + '\n\n' + wrapTools.WRAP_RULES + '\n\n' + DRAW_RULES + (ctx.memory ? '\n\n' + memoryTools.MEMORY_RULES : '') + (ctx.instructions ? '\n\n' + ctx.instructions : ''),
    ...(ctx.settings ? ['--settings', JSON.stringify(ctx.settings)] : []),
    ...(ctx.model ? ['--model', ctx.model] : []),
    ...(ctx.effort ? ['--effort', ctx.effort] : []),
    ...ctx.extraDirs.flatMap((d) => ['--add-dir', d]),
    // Where the window writes what was pasted or dropped into the box. Handed
    // over at launch and not per turn, because there is no way to widen a
    // running process's reach: a screenshot attached on turn nine has to be
    // readable under the flags turn one was started with.
    '--add-dir', attachments.attachmentsRoot(),
  ]
}

/**
 * The environment the engine process runs in.
 *
 * Two things are done to the one this core inherited, and both are about a
 * turn in Cockpit taking longer than the same turn in the CLI.
 *
 * **The cache is asked to outlive the pause.** A conversation here is paced by
 * a person: a question, an answer read, a minute or ten of thinking, the next
 * question. `claude` decides its own prompt-cache TTL — an hour on a
 * subscription, five minutes on an API key — and five minutes is shorter than
 * most of the gaps this app is designed around. Every turn on the far side of
 * one of those gaps then re-prefills the whole conversation instead of reading
 * it back, which is dead time before the first token and is exactly what the
 * cache-creation figures on our own turn rows were recording. Asked for
 * explicitly, so it does not depend on which credential the process happened
 * to pick up.
 *
 * **Nothing about somebody else's session is passed down.** These variables
 * are how a `claude` process tells its children who it is, and `CLAUDE_EFFORT`
 * is a live override of the effort the composer just chose. A core started
 * from a shell that has them — which is every core started from inside a
 * Claude session, so most of them during development — was handing its engine
 * another session's identity and effort, silently. What the composer picked
 * has to be what runs.
 *
 * Named one by one rather than dropped by their `CLAUDE_CODE_` prefix: that
 * prefix is also how a person configures Bedrock, a proxy, an output ceiling.
 * Those are deliberate and are none of this function's business. Only the
 * markers that describe a *parent session* go, and a TTL somebody set on
 * purpose is left exactly as they set it.
 */
export const INHERITED_SESSION_VARS = [
  'CLAUDECODE',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
  'CLAUDE_AGENT_SDK_VERSION',
  'AI_AGENT',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
]

function engineEnv(engine = 'claude', account?: string | null): NodeJS.ProcessEnv {
  // The account's folder, or the default account's when none is named
  // (accounts.ts). Set before the scrub, which never touches these.
  const env = { ...process.env, ...accounts.envFor(engine, account) }
  for (const key of INHERITED_SESSION_VARS) delete env[key]
  env.CLAUDE_CODE_PROMPT_CACHE_TTL ??= '1h'
  // §6 — one memory, Cockpit's. `claude` keeps an "auto memory" of its own in
  // ~/.claude/projects/<cwd>/memory/, and told about it in its system prompt,
  // an agent with a brand-new Cockpit memory (nothing yet to steer it) wrote
  // its decision there instead: outside the scope, invisible to the window,
  // unshared with any other conversation, and never documented or erased.
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
  // §7 — a conversation over several repositories reads every one's CLAUDE.md,
  // not only the one it runs in: the rest arrive with `--add-dir`, whose
  // instruction files the engine skips unless told otherwise.
  env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD = '1'
  return env
}

/** The shell line a Bash call ran, when it was one. */
function commandOf(input: Record<string, unknown> | undefined): string | undefined {
  return typeof input?.command === 'string' ? input.command : undefined
}

/** The engine's task types, in the window's words. */
function taskKind(t: unknown): string {
  const v = String(t ?? '')
  if (v === 'local_bash') return 'shell'
  if (v === 'local_agent' || v === 'remote_agent') return 'agent'
  return v.replace(/^local_/, '') || 'task'
}

const claudeEngine: EngineSpec = {
  id: 'claude',
  bin: 'claude',
  streaming: true,
  buildArgs: (_prompt, ctx) => ['-p', '--input-format', 'stream-json', ...claudeCommon(ctx)],
  buildResumeArgs: (_prompt, id, ctx, at, fork) => [
    '-p', '--input-format', 'stream-json', ...claudeCommon(ctx), '--resume', id,
    // The conversation as it stood after that message, and nothing later: an
    // undo's turns are dropped from what the engine reads, not merely hidden.
    // What it answers next is a branch from there, and a plain `--resume`
    // afterwards follows that branch.
    ...(at ? ['--resume-session-at', at] : []),
    // §16 — a Fork: the same, written into a transcript of its own under a new
    // id, so the conversation it came from is not touched. Message ids are
    // kept, which is what lets an undo inside the fork still find them.
    ...(fork ? ['--fork-session'] : []),
  ],
  anchorIn(line) {
    const o = safeJson(line)
    return o?.type === 'assistant' && typeof o.uuid === 'string' ? o.uuid : null
  },
  /**
   * A plain string while nothing is attached, and a block array the moment
   * something is: both are valid user content, and the string form is what
   * every existing turn has always sent.
   *
   * The image goes in beside the text rather than as a path for the engine to
   * read. A pasted screenshot is the thing being asked about, and a question
   * whose subject arrives one tool call later — or not at all, if the tool set
   * has been narrowed — is not the same question.
   *
   * And it goes in *where it was put*. The content array is ordered, so a
   * message that says "1) … 2) … 3) …" can carry each screenshot between the
   * point it belongs to and the next one. That ordering is the whole of what
   * makes three pictures in one turn unambiguous — to the engine, and to the
   * person reading the thread back afterwards.
   */
  encodeTurn: (prompt, segs) => {
    const blocks: Record<string, unknown>[] = []
    let run = ''
    const flush = (): void => {
      if (run) blocks.push({ type: 'text', text: run })
      run = ''
    }
    for (const seg of segs ?? []) {
      if (seg.kind === 'text') {
        run += seg.text
        continue
      }
      // A file that cannot be inlined was already named, with its path, in the
      // text run around it — there is nothing to add here.
      if (!seg.file.image) continue
      flush()
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: seg.file.mediaType,
          data: readFileSync(seg.file.path).toString('base64'),
        },
      })
    }
    flush()
    const inlined = blocks.some((b) => b.type === 'image')
    return JSON.stringify({
      type: 'user',
      message: { role: 'user', content: inlined ? blocks : prompt },
    })
  },
  parse(line) {
    const o = safeJson(line)
    if (!o) return []
    const type = String(o.type ?? '')

    // Its own word for the mode, which is not always the one it was given: an
    // Auto the model cannot run falls back to asking, and says so only here.
    const said = type === 'system' && (o.subtype === 'init' || o.subtype === 'status') ? engineMode(o.permissionMode) : null
    if (type === 'system' && o.subtype === 'init') {
      const ready: NormalizedEvent = { kind: 'ready', loadout: loadoutIn(o) }
      return said ? [ready, { kind: 'mode', mode: said }] : [ready]
    }
    if (said) return [{ kind: 'mode', mode: said }]

    // No assistant message follows a compaction, so without this the meter
    // would go on reading the last call before it — a window at 80% that is
    // in fact at 5%.
    if (type === 'system' && o.subtype === 'compact_boundary') {
      const m = (o.compact_metadata ?? {}) as { trigger?: unknown; pre_tokens?: unknown; post_tokens?: unknown }
      const n = (v: unknown): number => (typeof v === 'number' && isFinite(v) ? v : 0)
      return [{ kind: 'compacted', auto: m.trigger === 'auto', preTokens: n(m.pre_tokens), contextTokens: n(m.post_tokens) }]
    }

    // Background work. Reported as it starts and once as it ends; `task_updated`
    // is read only for an end, because a kill is sometimes said only there.
    if (type === 'system' && (o.subtype === 'task_started' || o.subtype === 'task_notification' || o.subtype === 'task_updated')) {
      const id = String(o.task_id ?? '')
      if (!id) return []
      if (o.subtype === 'task_started')
        return [
          {
            kind: 'task_started',
            task: {
              id,
              description: String(o.description ?? ''),
              kind: taskKind(o.task_type),
              toolUseId: o.tool_use_id == null ? undefined : String(o.tool_use_id),
            },
          },
        ]
      const status = String(o.subtype === 'task_updated' ? ((o.patch ?? {}) as { status?: unknown }).status ?? '' : o.status ?? '')
      if (!/^(completed|failed|killed|stopped)$/.test(status)) return []
      return [{ kind: 'task_ended', task: { id, description: '', kind: '', summary: typeof o.summary === 'string' ? o.summary : '', status } }]
    }

    if (type === 'control_response') {
      const r = (o.response ?? {}) as Record<string, unknown>
      const requestId = String(r.request_id ?? '')
      if (requestId.startsWith('ctx_')) {
        const breakdown = r.subtype === 'error' ? null : breakdownIn((r.response ?? {}) as Record<string, unknown>)
        return breakdown ? [{ kind: 'context_usage', requestId, breakdown }] : []
      }
      if (r.subtype !== 'error') return [{ kind: 'control_done', requestId }]
      return [{ kind: 'control_error', requestId, text: String(r.error ?? 'refused') }]
    }

    if (type === 'control_request') {
      const requestId = String(o.request_id ?? '')
      const r = (o.request ?? {}) as Record<string, unknown>
      if (r.subtype === 'mcp_message' && r.message && typeof r.message === 'object')
        return [{ kind: 'mcp', requestId, server: String(r.server_name ?? ''), message: r.message as Record<string, unknown> }]
      // `agent_id` is there only inside a sub-agent, whose context is not the
      // conversation's: a message read there is a message the agent never sees.
      if (r.subtype === 'hook_callback') {
        const h = (r.input ?? {}) as { agent_id?: unknown; tool_name?: unknown; tool_input?: unknown }
        return [
          {
            kind: 'hook',
            requestId,
            hook: String(r.callback_id ?? ''),
            toolUseId: r.tool_use_id == null ? undefined : String(r.tool_use_id),
            subagent: !!h.agent_id,
            tool: typeof h.tool_name === 'string' ? h.tool_name : undefined,
            input: h.tool_input && typeof h.tool_input === 'object' ? (h.tool_input as Record<string, unknown>) : undefined,
          },
        ]
      }
      if (r.subtype !== 'can_use_tool') return [{ kind: 'control', requestId }]
      const input = (r.input ?? {}) as Record<string, unknown>
      return [
        {
          kind: 'permission',
          requestId,
          tool: String(r.tool_name ?? 'tool'),
          input,
          toolUseId: r.tool_use_id == null ? undefined : String(r.tool_use_id),
          description: typeof r.description === 'string' ? r.description : undefined,
          reason: typeof r.decision_reason === 'string' ? r.decision_reason : undefined,
          paths: pathsIn(input),
        },
      ]
    }

    if (type === 'stream_event') {
      const ev = o.event as
        | {
            type?: string
            message?: { id?: string }
            delta?: { type?: string; text?: string }
            usage?: { output_tokens?: unknown }
          }
        | undefined
      // A delta carries no message id of its own, so the one opened here is
      // what the driver hangs the next run of tokens on.
      if (ev?.type === 'message_start')
        return [{ kind: 'message_start', messageId: String(ev.message?.id ?? '') }]
      if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text)
        return [{ kind: 'delta', text: ev.delta.text }]
      // The engine's own running count for the message being written. Taken
      // from it rather than estimated from the characters that have arrived:
      // a number the window prints as "tokens" has to be tokens.
      if (ev?.type === 'message_delta' && typeof ev.usage?.output_tokens === 'number')
        return [{ kind: 'progress', outputTokens: ev.usage.output_tokens }]
      return []
    }

    if (type === 'assistant') {
      const msg = o.message as
        | {
            id?: string
            model?: string
            content?: { type: string; text?: string; id?: string; name?: string; input?: unknown }[]
            usage?: Record<string, unknown>
          }
        | undefined
      const messageId = String(msg?.id ?? '')
      const out: NormalizedEvent[] = []
      // Before the blocks: this is the window as it stood for the call that
      // carried them, and the last one to arrive is the one that counts.
      const mu = msg?.usage
      if (mu) {
        const n = (v: unknown): number => (typeof v === 'number' && isFinite(v) ? v : 0)
        out.push({
          kind: 'context',
          contextTokens:
            n(mu.input_tokens) + n(mu.cache_read_input_tokens) + n(mu.cache_creation_input_tokens),
          contextCached: n(mu.cache_read_input_tokens),
          model: msg?.model,
        })
      }
      // Every block, not the first one that matches: an assistant message
      // routinely carries a sentence and two calls, and returning one of them
      // is how a transcript loses half of what happened.
      for (const p of msg?.content ?? []) {
        if (p.type === 'text' && p.text) out.push({ kind: 'text', text: p.text, messageId })
        else if (p.type === 'tool_use') {
          const input = (p.input ?? {}) as Record<string, unknown>
          out.push({
            kind: 'tool',
            toolUseId: String(p.id ?? ''),
            tool: p.name ?? 'tool',
            input,
            paths: pathsIn(input),
          })
        }
      }
      return out
    }

    // A tool's outcome comes back as a user message carrying the result
    // blocks, with the raw stdout and stderr beside them.
    if (type === 'user') {
      const content = (o.message as { content?: unknown })?.content
      // A `/command` that failed before the model ever saw it says so here,
      // and nowhere else: the result that follows is an empty success.
      if (typeof content === 'string') {
        const failed = /<local-command-stderr>([\s\S]*?)<\/local-command-stderr>/.exec(content)
        return failed ? [{ kind: 'error', text: commandFailure(failed[1]!) }] : []
      }
      if (!Array.isArray(content)) return []
      const r = o.tool_use_result as
        | { stdout?: string; stderr?: string; interrupted?: boolean }
        | undefined
      const out: NormalizedEvent[] = []
      for (const b of content as { type?: string; tool_use_id?: string; content?: unknown; is_error?: boolean }[]) {
        if (b?.type !== 'tool_result') continue
        // A call sent to the background answers at once, in its text and not
        // in `stdout` (empty), with the file its output goes to.
        const said = typeof b.content === 'string'
          ? b.content
          : Array.isArray(b.content)
            ? (b.content as { type?: string; text?: string }[]).map((x) => (x?.type === 'text' ? x.text ?? '' : '')).join('\n')
            : ''
        const outputFile = /written to: (\/\S+?)\.?(?:\s|$)/.exec(said)?.[1]
        out.push({
          ...(outputFile ? { outputFile } : {}),
          kind: 'tool_result',
          toolUseId: String(b.tool_use_id ?? ''),
          // An MCP tool's result is a list of blocks with no `stdout`: its text
          // is what it said, and was journalled as nothing until now.
          stdout: String(r?.stdout ?? said),
          stderr: String(r?.stderr ?? ''),
          isError: !!b.is_error,
          interrupted: !!r?.interrupted,
        })
      }
      return out
    }

    // In a streaming session this fires at the end of every *turn*, not of the
    // process — which is exactly the boundary a turn should be closed on.
    if (type === 'result') {
      const u = usageIn(o)
      // Usage before the end: the turn is closed on `end`, and a number that
      // arrives after the row is written is a number nobody stores.
      return [
        ...(u ? [{ kind: 'usage' as const, usage: u }] : []),
        { kind: 'end' as const, text: String(o.result ?? ''), denials: denialsIn(o) },
      ]
    }
    return []
  },
  control: {
    // Before the first turn: until it is initialised, the engine has no host
    // to ask and falls back to refusing after a timeout.
    // `sdkMcpServers` is what makes the `sdk` server in `--mcp-config` this
    // process: without it the engine lists the memory tools and has nobody to
    // send their calls to.
    open: (memory) =>
      JSON.stringify({
        type: 'control_request',
        request_id: 'init',
        request: {
          subtype: 'initialize',
          ...(memory ? { sdkMcpServers: [memoryTools.SERVER] } : {}),
          // §7 — after every tool call, a chance to hand a working agent the
          // messages other conversations left it, instead of at its next turn.
          hooks: {
            PostToolUse: [{ hookCallbackIds: [PEER_HOOK] }],
            // §7 — an edit to a file another running conversation changed.
            PreToolUse: [{ matcher: [...EDIT_TOOLS].join('|'), hookCallbackIds: [HOLD_HOOK] }],
          },
        },
      }),
    hold: (requestId, reason) =>
      JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response: reason
            ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
            : {},
        },
      }),
    hook: (requestId, context) =>
      JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response: context
            ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: context } }
            : {},
        },
      }),
    mcp: (requestId, response) =>
      JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          // A notification has no id and wants no answer, but the control
          // request carrying it still does — an empty result closes it.
          response: { mcp_response: response ?? { jsonrpc: '2.0', id: 0, result: {} } },
        },
      }),
    answer: (requestId, allow, input, refusal) =>
      JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response: allow
            ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: refusal ?? 'The person reviewing this refused it. Do not retry it as is.' },
        },
      }),
    setMode: (requestId, mode) =>
      JSON.stringify({
        type: 'control_request',
        request_id: requestId,
        request: { subtype: 'set_permission_mode', mode },
      }),
    setModel: (requestId, model) =>
      JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'set_model', model } }),
    applySettings: (requestId, settings) =>
      JSON.stringify({
        type: 'control_request',
        request_id: requestId,
        request: { subtype: 'apply_flag_settings', settings },
      }),
    contextUsage: (requestId) =>
      JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'get_context_usage' } }),
    unsupported: (requestId) =>
      JSON.stringify({
        type: 'control_response',
        response: { subtype: 'error', request_id: requestId, error: 'not supported by this host' },
      }),
  },
}

/** The engine calls Manual `default`; everything else is spelled as we spell it. */
function engineMode(v: unknown): PermissionMode | null {
  if (v === 'default') return 'manual'
  const known: PermissionMode[] = ['auto', 'manual', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions']
  return known.includes(v as PermissionMode) ? (v as PermissionMode) : null
}

/** A command's own failure, arriving HTML-escaped inside the engine's tags. */
function commandFailure(raw: string): string {
  const text = raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim()
  return 'The command stopped before Claude saw it.\n\n```\n' + text + '\n```'
}

/**
 * `claude` reports every refused call on its result event, as
 * `permission_denials: [{ tool_name, tool_use_id, tool_input }]`. Read
 * defensively: an engine that does not send the field is not an error, it
 * simply has nothing to say about permission.
 *
 * The command is kept, not just the tool name. "Bash was refused" says nothing
 * a person can act on; "git push" says exactly which of §16's lines it crossed.
 */
/**
 * §16 — the turn's tokens and money, as the engine reports them.
 *
 * Read from the result event rather than accumulated from the assistant
 * messages: those repeat the same prompt figures for every message in a turn,
 * so summing them counts the conversation once per sentence.
 *
 * `contextWindow` comes from `modelUsage`, which is the whole reason the meter
 * can be honest — the engine names the window of the model it actually used,
 * so nothing here has to keep a table of model sizes that silently goes stale.
 */
function usageIn(o: Record<string, unknown>): NormalizedEvent['usage'] | null {
  const u = o.usage as Record<string, unknown> | undefined
  if (!u) return null
  const n = (v: unknown): number => (typeof v === 'number' && isFinite(v) ? v : 0)

  // `modelUsage` is keyed by the model that answered. More than one key means
  // a sub-agent ran on another model; the window that matters is the main
  // conversation's, which is the largest one on offer.
  let window = 0
  let model = ''
  const models: Record<string, { model: string; window: number }> = {}
  const mu = o.modelUsage as Record<string, { contextWindow?: unknown; canonicalModel?: unknown }> | undefined
  for (const [key, v] of Object.entries(mu ?? {})) {
    const w = n(v?.contextWindow)
    const name = typeof v?.canonicalModel === 'string' ? v.canonicalModel : key
    models[key] = models[name] = { model: name, window: w }
    if (w > window) {
      window = w
      model = name
    }
  }

  return {
    input: n(u.input_tokens),
    output: n(u.output_tokens),
    cacheRead: n(u.cache_read_input_tokens),
    cacheCreation: n(u.cache_creation_input_tokens),
    window,
    cumulativeCostUsd: n(o.total_cost_usd),
    model,
    models,
  }
}

/**
 * The usage under the model that answered. `modelUsage` covers the whole life
 * of the process, so once a conversation has changed model it names several,
 * and the largest window no longer tells which one this turn ran on.
 */
function answeredBy(u: NonNullable<NormalizedEvent['usage']>, model: string): NonNullable<NormalizedEvent['usage']> {
  const bare = (id: string): string => id.replace(/\[.*\]$/, '')
  const hit = model ? Object.entries(u.models).find(([id]) => bare(id) === bare(model))?.[1] : undefined
  return hit?.window ? { ...u, ...hit } : u
}

function denialsIn(o: Record<string, unknown>): string[] {
  const raw = o.permission_denials
  if (!Array.isArray(raw)) return []
  // A question a person skipped arrives here too, and is not a refusal of
  // anything: the turn went on without the answer, which is what skipping asks.
  const refused = raw.filter((d) => (d as { tool_name?: unknown })?.tool_name !== QUESTION_TOOL)
  const names = refused.map((d) => {
    const e = d as { tool_name?: unknown; name?: unknown; tool_input?: Record<string, unknown> }
    const tool = String(e?.tool_name ?? e?.name ?? 'tool')
    const cmd = e?.tool_input?.command
    return typeof cmd === 'string' && cmd ? tool + '(' + cmd.slice(0, 120) + ')' : tool
  })
  return [...new Set(names)]
}

/**
 * Codex takes no tool set here. Its approval flags were not verified against a
 * real binary — it is not installed on the machine this was written on — and
 * guessing a permission flag is how an agent ends up either blocked or
 * unsandboxed. `extraDirs` is likewise unhandled: `codex exec` is given one
 * directory. Both are marked rather than faked, and it stays one-shot: writing
 * turns into the stdin of a process that does not read it would hang the
 * conversation rather than fail it.
 */
const codexEngine: EngineSpec = {
  id: 'codex',
  bin: 'codex',
  streaming: false,
  buildArgs: (prompt) => ['exec', '--json', prompt],
  buildResumeArgs: (prompt, id) => ['exec', 'resume', id, '--json', prompt],
  parse(line) {
    const o = safeJson(line)
    if (!o) return []
    const type = String(o.type ?? o.msg ?? '')
    if (type.includes('message') || type === 'agent_message') {
      const text = String((o.message as string) ?? (o.text as string) ?? '')
      return text ? [{ kind: 'text', text }] : []
    }
    if (type.includes('tool') || type.includes('exec')) {
      return [{ kind: 'tool', tool: String(o.name ?? 'exec'), input: {}, paths: [] }]
    }
    if (type.includes('complete') || type === 'task_complete') return [{ kind: 'end' }]
    return []
  },
}

const ENGINES: Record<string, EngineSpec> = { claude: claudeEngine, codex: codexEngine }

export async function engines(): Promise<
  { id: string; available: boolean; bin: string; models?: EngineModel[] }[]
> {
  const out: { id: string; available: boolean; bin: string; models?: EngineModel[] }[] = []
  for (const e of Object.values(ENGINES)) {
    const path = await which(e.bin)
    const models = path && e.id === 'claude' ? await readModels(path) : undefined
    out.push({ id: e.id, available: !!path, bin: path ?? e.bin, ...(models ? { models } : {}) })
  }
  return out
}

/** Keyed by the file behind the command and its mtime, so an update re-reads. */
const modelScans = new Map<string, EngineModel[]>()

/**
 * The models this `claude` offers, read out of the CLI itself.
 *
 * There is no command that lists them. But the CLI carries the picker Claude
 * Code draws, `model_selector_config`, whose `cc` entry names every model it
 * offers, its display name and its section (`main` or `overflow`). Reading that
 * means a new model appears the day the CLI that runs it is installed, and the
 * `claude` on PATH and the one bundled with the desktop app, routinely a few
 * versions apart, each get the list they can actually launch.
 *
 * A CLI whose picker is not found falls back to `CLAUDE_MODELS`, kept to the
 * ids found quoted inside it (a model it does not know fails its launch).
 */
async function readModels(path: string): Promise<EngineModel[] | undefined> {
  try {
    const file = await realpath(path)
    const { mtimeMs, size } = await stat(file)
    const key = file + ':' + mtimeMs + ':' + size
    const cached = modelScans.get(key)
    if (cached) return cached
    const bytes = await readFile(file)
    const models = selectorModels(bytes) ?? quotedModels(bytes)
    if (!models?.length) return undefined
    modelScans.set(key, models)
    return models
  } catch {
    return undefined
  }
}

/**
 * The `cc` picker inside the CLI, main rows in `FAMILY_ORDER`, then the
 * overflow grouped the same way, each family newest first as listed.
 */
function selectorModels(bytes: Buffer): EngineModel[] | undefined {
  const at = bytes.indexOf('model_selector_config:[')
  if (at < 0) return undefined
  const cc = bytes.indexOf('{id:"cc",models:[', at)
  if (cc < 0 || cc - at > 4096) return undefined
  let text = bytes.subarray(cc, cc + 256 * 1024).toString('latin1')
  // Up to the next surface's picker (`ccd`, `chat`, …).
  const next = /\{id:"(?!claude-)[\w-]+",models:\[/g
  next.lastIndex = 1
  const cut = next.exec(text)
  if (cut) text = text.slice(0, cut.index)

  const heads = [...text.matchAll(/\{id:"(claude-[a-z0-9-]+)",name:"([^"]+)"/g)]
  const seen = new Set<string>()
  const main: EngineModel[] = []
  const more: EngineModel[] = []
  heads.forEach((h, i) => {
    const id = h[1]!
    if (seen.has(id)) return
    seen.add(id)
    const body = text.slice(h.index!, heads[i + 1]?.index ?? text.length)
    const offered = /offered_on:\[([^\]]*)\]/.exec(body)?.[1]
    if (offered && !offered.includes('"first_party"')) return
    const short = /short_name:"([^"]+)"/.exec(body)?.[1]
    const family = (short ?? /^claude-([a-z]+)-/.exec(id)?.[1] ?? '').toLowerCase()
    const section = /section:"(\w+)"/.exec(body)?.[1]
    const m: EngineModel = { id, family, label: h[2]! }
    if (section === 'main') main.push(m)
    else more.push({ ...m, more: true })
  })
  if (!main.length) return undefined
  const rank = (f: string): number => {
    const i = FAMILY_ORDER.indexOf(f)
    return i < 0 ? FAMILY_ORDER.length : i
  }
  // Stable, so each family keeps the CLI's newest-first order.
  main.sort((a, z) => rank(a.family) - rank(z.family))
  more.sort((a, z) => rank(a.family) - rank(z.family))
  return [...main, ...more]
}

/** The fallback: `CLAUDE_MODELS` this CLI names, quoted so `-5` is not found in `-5-1`. */
function quotedModels(bytes: Buffer): EngineModel[] | undefined {
  const known = CLAUDE_MODELS.filter((m) => bytes.includes('"' + m.id + '"'))
  return known.length ? known : undefined
}

/** A turn said before the engine was free to hear it, with what came with it. */
interface QueuedTurn {
  prompt: string
  files: Attachment[]
  /** Asked at Ultracode — decided per turn, since the keyword travels with it. */
  ultracode: boolean
  /** The composer as it stood when this was said. See `pickFor`. */
  opts?: EngineOptions
}

interface Live {
  session: Conversation
  spec: EngineSpec
  child: ChildProcess
  buffer: string
  /** The process was launched at Ultracode. See `ULTRACODE`. */
  ultracode: boolean
  /** The model and effort it runs at now, so a change is sent once. */
  model: string
  effort: string
  /** The model named by its latest call: the one whose cache is warm. */
  answering: string
  /** Where the tokens arriving right now belong (§3.3). */
  streamingId: string | null
  /**
   * §6 — the questions asked while it was still answering the last one.
   *
   * Typing the next thing before the current turn lands is the normal way to
   * work; refusing it was the reason the composer had to grey itself out. A
   * streaming engine reads one turn at a time, so they wait here and go in as
   * each turn closes.
   */
  queue: QueuedTurn[]
  /** A turn is in flight: the next one queues instead of being written. */
  busy: boolean
  /**
   * What it left running, by the engine's task id. While any is, the process
   * is not let go when idle: closing it would kill them, and the engine picks
   * the conversation up again on its own when each one ends.
   */
  tasks: Map<string, BackgroundTask>
  /** Which call started each task, by task id: its answer names the file the output goes to. */
  taskCalls: Map<string, string>
  /** Where a call that went to the background writes its output, by tool use id. */
  outputs: Map<string, string>
  /**
   * The same, for tasks that have ended, by task id: the last lines a command
   * writes are written as it ends, and a window reading it then must still
   * find them. The most recent few only.
   */
  endedOutputs: Map<string, string>
  /** The engine's lines about the tasks that ended since the last turn, for the turn it wakes up into. */
  woke: string[]
  /** What a tool was called with, kept until its result comes back. */
  calls: Map<string, { tool: string; input: Record<string, unknown>; mode: PermissionMode; at: number }>
  /** Calls the engine asked a person about, by tool use id — see `ranUnasked`. */
  asked: Set<string>
  /**
   * The mode as the engine last reported it. What `mode` asked for and what
   * runs can differ — an Auto the model cannot do falls back to asking — and
   * whether a call was waved through is a question about what ran.
   */
  engineMode: PermissionMode | null
  /** What a person answered to a question, by tool use id, until its result is journalled. */
  answers: Map<string, AgentAnswers>
  /** Calls waiting on a person, by request id, in the order they were asked. */
  pending: Map<string, PermissionRequest>
  /** The mode the process is in now, so a change is sent once and only once. */
  mode: PermissionMode
  /**
   * Mode changes the engine has not answered yet, by request id, each with
   * the mode it replaced. A refusal puts that one back: believing a switch the
   * engine turned down is how a conversation reads as Manual and runs as Auto.
   */
  modeAsked: Map<string, PermissionMode>
  /** §6 — the countdown to letting the process go. See `armIdleTimer`. */
  idle: NodeJS.Timeout | null
  /**
   * Its stdin is closed and it is on its way out: set by `release`, settled
   * when it has gone. It takes no more turns. A turn written in now was read
   * by a process that had already been told to finish, so it ran as the
   * account being left or not at all, and its row closed as done with nothing
   * in it. The next turn waits for this and starts a new process instead.
   */
  leaving: Promise<void> | null
  /**
   * §6 — the memory as this conversation last saw it, and the lines it wrote
   * itself. What another conversation adds in between is passed on at the
   * start of the next turn (`memoryNews`): a process reads its preamble once,
   * and an agent on the backend that started before the frontend's note would
   * otherwise never learn of it.
   */
  memorySeen: string | null
  memoryOwn: Set<string>
  /** §7 — which conversations it was last told were working beside it. See `peersNews`. */
  peersSeen: string
  /**
   * §6 — the opening this process's context holds, kept for `handedOver` when
   * it is let go. Null when that is not known: a launch that sent no opening,
   * or a compaction that may have summarised it away.
   */
  handed: Handed | null
  /**
   * §16 — the engine session this launch forks from, until the engine
   * announces the fork's own id. See `fork`.
   */
  forkedFrom?: string
  /** §7 — files whose edit was held once, and when: held again only after another change. See `heldEdit`. */
  held: Map<string, number>
  /** §6 — the person's calls already recalled after an edit, by call and file: each is said once. See `callsRecalled`. */
  recalled: Set<string>
  /** §16 — what the turn in flight has reported, until its row is written. */
  usage: NormalizedEvent['usage'] | null
  /** Where this process summarises its context; the meter's window. Null is the model's own. */
  contextLimit: number | null
  /** The window as the most recent call left it. See `contextTokens`. */
  context: number
  contextCached: number
  /**
   * Output tokens for this turn: what the messages it has already finished
   * came to, plus the running count for the one being written.
   *
   * Two numbers because the engine counts per message and a turn is routinely
   * several — a single figure would drop back to zero mid-turn every time the
   * agent stopped to call a tool.
   */
  doneTokens: number
  msgTokens: number
  /**
   * The engine's running cost as of the last turn.
   *
   * It reports a cumulative figure, so a turn's own cost is the difference.
   * A `--resume` (a fork too) does not start that figure at zero: the engine
   * puts back the total its transcript last recorded (`restoredCost`), so a
   * launch starts from there. Started at zero, the first turn after every
   * relaunch paid again for all the turns before it, about 3x on Opus.
   */
  costSoFar: number
  /** §16 — the engine's id for the last message this turn wrote. See `anchorIn`. */
  anchor: string | null
}

/**
 * §6 — "la session est jetable, la conversation ne l'est pas."
 *
 * A streaming engine only exits when its stdin closes, so left alone it would
 * hold a process and — far worse — a §7 lease on its paths for as long as the
 * core is up. One conversation answered and walked away from would lock its
 * repository against every other session indefinitely.
 *
 * So an idle conversation is let go: stdin closes, the process exits, the lease
 * is released. Nothing is lost, because the engine's own session id is
 * persisted — the next turn is a `--resume` and reads as the same thread. What
 * is disposable is the process; the conversation outlives it.
 */
const IDLE_MS = 5 * 60_000

/** The parts of an opening that are said whole: the docs block and the caller's own (cross-repo context). */
interface Handed {
  home: string | null
  docs: string
  extra: string
  /** §6 — the branch map as handed: said again on a resume only once git says something else. */
  map: string
}

/** What a conversation's context holds once its process is gone. */
interface Handover extends Handed {
  /** The engine session that holds it: a different one holds none of it. */
  engineSession: string | null
  memory: string | null
  own: Set<string>
  peers: string
}

/**
 * §6 — what each let-go conversation was handed, so its next `--resume` says
 * only what changed since. The resumed context still holds the first opening;
 * sending it whole on every return after a pause stacked one more copy of the
 * memory, the docs index and the cross-repo map per pause, each read again on
 * every later call. Kept in this process only: after a core restart the next
 * resume hands everything over again, which is wasteful but never wrong.
 */
const handedOver = new Map<string, Handover>()

function armIdleTimer(l: Live): void {
  clearIdleTimer(l)
  l.idle = setTimeout(() => {
    if (l.busy || l.queue.length || l.tasks.size) return
    void release(l, false)
  }, IDLE_MS)
  // Never a reason to hold the core open by itself.
  l.idle.unref?.()
}

function clearIdleTimer(l: Live): void {
  if (l.idle) clearTimeout(l.idle)
  l.idle = null
}

const live = new Map<string, Live>()

/**
 * The conversations whose engine is on its way: the lease is held and the turn
 * is open, and the process does not exist yet (`launch`, then `boot`). Whatever
 * would have talked to the process waits for `done`; a Stop meanwhile sets
 * `stopped`, and `boot` gives up at its next step rather than start an engine
 * nobody wants any more.
 */
interface Boot {
  stopped: boolean
  done: Promise<void>
  /** Resolves on a Stop: a caller waiting on `done` is let go then, not once `boot` notices. */
  halted: Promise<void>
  halt: () => void
  /** Picked in the composer while it was on its way: what the engine is started in. */
  mode?: PermissionMode
}
const booting = new Map<string, Boot>()

/**
 * Once a launch has its process, or has given up; at once when none is under
 * way. True when it was stopped meanwhile: a turn that waited for it was said
 * to a conversation that has since been told to stop, and is not sent.
 */
export async function booted(sessionId: string): Promise<boolean> {
  const b = booting.get(sessionId)
  if (!b) return false
  await Promise.race([b.done, b.halted])
  return b.stopped
}

/**
 * §6 — a tidy's lines are the same facts said shorter: no conversation on that
 * memory is told them as "new since your last turn". Counted as its own, the
 * way its own notes are, whether it is running or let go.
 */
memoryTidy.onQuiet((file, lines) => {
  const on = (c: Conversation | null | undefined): boolean => !!c && memory.homeOf(c)?.file === file
  for (const l of live.values()) if (on(l.session)) for (const x of lines) l.memoryOwn.add(x)
  for (const [id, h] of handedOver) if (on(get(id))) for (const x of lines) h.own.add(x)
})

/**
 * §3.3 — the window is a view over what the core pushes, so a session that
 * ends has to say so. It used to persist the new status and stop there, and
 * `pushAgents` was only ever called from the RPC handlers — so a session that
 * finished on its own left the panel reading "thinking" until something else
 * happened to refresh it. An emitter rather than a direct call because
 * `server.ts` already imports this module.
 */
export const agentBus = new EventEmitter<{
  changed: []
  /**
   * §3.3 — beside the journal, never in it. A token is not something that
   * happened; the message it ends up in is. Carried as
   * `(sessionId, messageId, text)` so the window can hang a run of tokens on
   * the right message and throw the lot away when the real one arrives.
   */
  delta: [sessionId: string, messageId: string, text: string]
  /**
   * How far into the answer the turn in flight is, in output tokens, and zero
   * the moment it lands.
   *
   * Beside the journal for the same reason deltas are: it is a number that is
   * only true for as long as it is moving. It exists because a turn that shows
   * nothing but a spinner is indistinguishable from one that has hung — the
   * count is the difference between "working" and "still there".
   */
  progress: [sessionId: string, outputTokens: number]
}>()
agentBus.setMaxListeners(50)

function persist(s: Conversation): void {
  getDb()
    .prepare(
      `INSERT INTO agent_sessions (id, engine, paths, workspace_ids, status, started_at, ended_at, turns, lease_id, last_message, topic_id, engine_session_id, prompt, scope_kind, scope_id, scope_subpath, title, denials, memory, alongside, choice, account)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET status=excluded.status, ended_at=excluded.ended_at,
         turns=excluded.turns, last_message=excluded.last_message,
         lease_id=excluded.lease_id, engine_session_id=excluded.engine_session_id,
         prompt=excluded.prompt, denials=excluded.denials, memory=excluded.memory,
         alongside=excluded.alongside, choice=excluded.choice, account=excluded.account`,
    )
    .run(
      s.id,
      s.engine,
      JSON.stringify(s.paths),
      JSON.stringify(s.workspaceIds),
      s.status,
      s.startedAt,
      s.endedAt,
      s.turns,
      s.leaseId,
      s.lastMessage,
      s.topicId,
      s.engineSessionId,
      s.prompt,
      s.scope.kind,
      scopeId(s.scope),
      s.scope.kind === 'folder' ? s.scope.subpath : null,
      // Frozen at turn 1: `prompt` moves with the conversation, this does not.
      s.title,
      JSON.stringify(s.denials),
      s.memory,
      s.alongside ? 1 : 0,
      s.choice ? JSON.stringify(s.choice) : null,
      s.account,
    )
}

function scopeId(scope: AgentScope): string {
  switch (scope.kind) {
    case 'topic':
      return scope.topicId
    case 'project':
      return scope.projectId
    default:
      return scope.workspaceId
  }
}

function idList(raw: unknown): string[] {
  try {
    const v: unknown = JSON.parse(String(raw ?? '[]'))
    return Array.isArray(v) ? v.map(String) : []
  } catch {
    return []
  }
}

function readScope(r: Record<string, unknown>): AgentScope {
  const id = String(r.scope_id ?? '')
  switch (String(r.scope_kind ?? 'workspace')) {
    case 'topic':
      return { kind: 'topic', topicId: id }
    case 'project':
      // What it was started on is what it runs on for good — a resume goes
      // back into the same paths — so the set is read off the row's own
      // checkouts rather than kept twice.
      return { kind: 'project', projectId: id, only: idList(r.workspace_ids) }
    case 'folder':
      return { kind: 'folder', workspaceId: id, subpath: String(r.scope_subpath ?? '') }
    default:
      return { kind: 'workspace', workspaceId: id }
  }
}

/* ── the conversation (§6) ───────────────────────────────────────────────
 * Append-only. `agent.resume` used to overwrite the session's single `prompt`
 * column, which destroyed the opening question the first time work was picked
 * back up — the exact state in which a session can no longer be told apart
 * from any other in the list.
 */

export function turnsOf(sessionId: string): AgentTurn[] {
  const d = getDb()
  const rows = d
    .prepare('SELECT * FROM agent_turns WHERE session_id = ? ORDER BY seq ASC')
    .all(sessionId) as Record<string, unknown>[]
  // One query for the conversation rather than one per turn: a thread of forty
  // turns is hydrated on every push.
  const withCheckpoint = new Set(checkpoints.turnsWithCheckpoints(sessionId))
  const sess = d.prepare('SELECT engine, engine_session_id, fork_engine FROM agent_sessions WHERE id = ?').get(sessionId) as
    | { engine: string; engine_session_id: string | null; fork_engine: string | null }
    | undefined
  const anchored = !!ENGINES[sess?.engine ?? '']?.anchorIn
  // A fork that has not run yet still reads its turns' anchors as those of the
  // engine session it came from — the one its first launch forks.
  const current = sess?.fork_engine ?? sess?.engine_session_id ?? null

  const undoneBy = rows.map((r) => (r.undone_by == null ? null : String(r.undone_by)))
  // Whether the engine can be resumed at a point before each turn: the first
  // turn still in the conversation can always be (by starting afresh), any
  // other one only once something kept before it carries an anchor. A thread
  // from before anchors existed answers no, and undoing there moves the files
  // alone — as it always did.
  let keptBefore = false
  let anchorBefore = false
  const forgettable = rows.map((r, i) => {
    const ok = anchored && (!keptBefore || anchorBefore)
    if (!undoneBy[i]) {
      keptBefore = true
      if (usableAnchor(r, current)) anchorBefore = true
    }
    return ok
  })

  // The way back from an undo is the latest one's alone, and only until
  // something new is asked. Both are times: a turn asked after the undo and
  // then undone in its turn is hidden, but it still happened — and the engine
  // may have started a new session for it, which the old turns are not part
  // of. Judging this by what is showing is how a Redo once brought back turns
  // the engine could no longer resume at.
  const undoneAt = rows.map((r) => (r.undone_at == null ? null : Number(r.undone_at)))
  const lastAsked = Math.max(0, ...rows.map((r) => Number(r.started_at)))
  const lastUndo = Math.max(0, ...rows.map((r, i) => (undoneBy[i] ? (undoneAt[i] ?? 0) : 0)))

  return rows.map((r, i) => {
    const id = String(r.id)
    const at = undoneAt[i] ?? null
    const top = undoneBy[i] === id && at !== null && at >= lastUndo && at > lastAsked
    return {
      id,
      seq: Number(r.seq),
      prompt: String(r.prompt),
      startedAt: Number(r.started_at),
      endedAt: r.ended_at === null ? null : Number(r.ended_at),
      status: String(r.status) as AgentTurn['status'],
      usage: usageOf(r),
      pick: readPick(r.pick),
      attachments: attachmentsOf(r),
      restorable: withCheckpoint.has(id),
      forgettable: forgettable[i]!,
      undoneBy: undoneBy[i]!,
      branched: !!r.branched,
      forkable: anchored && !undoneBy[i] && String(r.status) !== 'running' && usableAnchor(r, current),
      // An undo that could only move the files keeps the old rule: its own
      // snapshot is filed under a turn id derived from this one, and while it
      // is there the files can go forward again.
      redoable: forgettable[i] ? top : !undoneBy[i] && withCheckpoint.has('redo_' + id),
    }
  })
}

/**
 * §16 — where the next launch picks the engine up, once an undo has happened.
 *
 * `undefined` when nothing is pending: the last turn is still in the thread,
 * so a plain resume reads exactly what is on screen. Otherwise the last message
 * of the last turn still showing — or `null` when none is, which is a fresh
 * start: there is nothing left for the engine to remember.
 */
function resumePoint(sessionId: string, engineSessionId: string | null): string | null | undefined {
  const rows = getDb()
    .prepare('SELECT undone_by, engine_anchor, anchor_session FROM agent_turns WHERE session_id = ? ORDER BY seq ASC')
    .all(sessionId) as Record<string, unknown>[]
  if (!rows.length || !rows[rows.length - 1]!.undone_by) return undefined
  const kept = rows.filter((r) => !r.undone_by)
  if (!kept.length) return null
  const at = kept.filter((r) => usableAnchor(r, engineSessionId)).pop()
  // Turns still showing and none of them resumable at: a thread from before
  // anchors were kept. `forgettable` never offers this, so it is only reached
  // by old data — and a plain resume is wrong by what it remembers, where a
  // bad anchor fails the turn outright.
  return at ? String(at.engine_anchor) : undefined
}

/** The files that went in with the turn. A row from before this is empty. */
function attachmentsOf(r: Record<string, unknown>): Attachment[] {
  try {
    const v = JSON.parse(String(r.attachments ?? '[]')) as unknown
    return Array.isArray(v) ? (v as Attachment[]) : []
  } catch {
    return []
  }
}

/**
 * A turn's numbers, or null when it has none.
 *
 * Null and not zeroes: a turn from before this existed, and one still in
 * flight, both have nothing to report — and "$0.00, 0 tokens" is a claim,
 * where an absent row is the truth.
 */
function usageOf(r: Record<string, unknown>): TurnUsage | null {
  const context = Number(r.context_tokens ?? 0)
  const output = Number(r.output_tokens ?? 0)
  if (!context && !output) return null
  return {
    input: Number(r.input_tokens ?? 0),
    output,
    cacheRead: Number(r.cache_read ?? 0),
    cacheCreation: Number(r.cache_creation ?? 0),
    context,
    contextCached: Number(r.context_cached ?? 0),
    window: Number(r.context_window ?? 0),
    costUsd: Number(r.cost_usd ?? 0),
    model: String(r.model ?? ''),
  }
}

function openTurn(sessionId: string, prompt: string, files: Attachment[] = []): string {
  const seq =
    Number(
      (
        getDb()
          .prepare('SELECT MAX(seq) AS n FROM agent_turns WHERE session_id = ?')
          .get(sessionId) as { n: number | null }
      ).n ?? 0,
    ) + 1
  const id = newId('turn_')
  getDb()
    .prepare(
      'INSERT INTO agent_turns (id, session_id, seq, prompt, attachments, started_at, ended_at, status) VALUES (?,?,?,?,?,?,?,?)',
    )
    .run(id, sessionId, seq, prompt, JSON.stringify(files), Date.now(), null, 'running')
  return id
}

/**
 * §16 — the tree before the turn, captured before the turn can reach it.
 *
 * Awaited by every caller. A snapshot racing the engine's first edit is a
 * checkpoint of a tree that never existed, which would make the undo button
 * worse than absent.
 */
async function checkpointTurn(
  session: Conversation,
  turnId: string,
  reason: string,
  /**
   * The repositories on this disk, the ones on another machine, or both. The
   * engine reaches one on another machine only through the remote tools, so
   * its snapshot can be what those wait for (`remoteTools.holdUntil`) rather
   * than what the engine's start waits for: over SSH it is seconds.
   */
  which: 'here' | 'far' | 'all' = 'all',
): Promise<void> {
  const targets = session.workspaceIds
    .map((id, i) => ({ workspaceId: id, path: session.paths[i] ?? session.paths[0]! }))
    .filter((t) => which === 'all' || (which === 'far') === remote.isRemote(t.path))
  if (!targets.length) return
  await checkpoints.capture(session.id, turnId, targets, reason.slice(0, 120))
}

/**
 * §16 — the turn's numbers, onto the turn that just finished.
 *
 * The running turn is found the same way `closeTurn` finds it, and for the
 * same reason: the id is not carried through the driver, and the one turn in
 * `running` state is unambiguous while a turn is in flight.
 */
function writeTurnUsage(
  sessionId: string,
  u: NonNullable<NormalizedEvent['usage']>,
  costSoFar: number,
  /**
   * The window as the turn's last call left it. Falls back to the cumulative
   * sum only when the engine never reported a per-call figure, which is the
   * old behaviour and is wrong the moment a turn makes more than one call.
   */
  contextTokens: number,
  contextCached: number,
): void {
  const row = getDb()
    .prepare("SELECT id FROM agent_turns WHERE session_id = ? AND status = 'running' ORDER BY seq DESC LIMIT 1")
    .get(sessionId) as { id: string } | undefined
  if (!row) return
  // Within a process the total only grows. A report below the baseline means
  // the engine did not put back the total we read for it, so the report is
  // this turn alone.
  const cost = u.cumulativeCostUsd >= costSoFar ? u.cumulativeCostUsd - costSoFar : u.cumulativeCostUsd
  // A turn that made no call of the main model — a `/compact` — names no
  // window, and the meter reads the window off the same row as the level.
  const prev = u.window
    ? null
    : (getDb()
        .prepare(
          'SELECT context_window AS win, model FROM agent_turns WHERE session_id = ? AND context_window > 0 ORDER BY seq DESC LIMIT 1',
        )
        .get(sessionId) as { win: number; model: string } | undefined)
  // The model's whole window, never the context limit: the meter reads the
  // level against what the model can hold and marks where the engine
  // compacts on top of it. Capped, one message on a 200k limit read as half full.
  const window = u.window || prev?.win || 0
  // The sum stands in for a level only when it could be one: past the window
  // it is several calls added up, and "unknown" (0, which the roll-up skips
  // for the turn before) is the honest reading.
  const sum = u.input + u.cacheRead + u.cacheCreation
  const level = contextTokens || (window && sum > window ? 0 : sum)
  getDb()
    .prepare(
      `UPDATE agent_turns SET input_tokens = ?, output_tokens = ?, cache_read = ?, cache_creation = ?,
         context_tokens = ?, context_cached = ?, context_window = ?, model = ?, cost_usd = ? WHERE id = ?`,
    )
    .run(
      u.input,
      u.output,
      u.cacheRead,
      u.cacheCreation,
      // What the model was actually holding on its last call: fresh prompt plus
      // everything served from cache. Cached is not free of the window — it is
      // the window. Not the turn's totals: those sum every call it made, which
      // is money, not level. See `contextTokens`.
      level,
      contextTokens ? contextCached : 0,
      window,
      u.model || prev?.model || '',
      cost,
      row.id,
    )
}

/**
 * §16 — where a later undo resumes the engine: the last message this turn
 * wrote. A turn that wrote none keeps none, and an undo past it resumes at the
 * turn before.
 */
function writeTurnAnchor(sessionId: string, anchor: string, engineSessionId: string | null): void {
  getDb()
    .prepare(
      "UPDATE agent_turns SET engine_anchor = ?, anchor_session = ? WHERE id = (SELECT id FROM agent_turns WHERE session_id = ? AND status = 'running' ORDER BY seq DESC LIMIT 1)",
    )
    .run(anchor, engineSessionId, sessionId)
}

/**
 * An anchor the engine can still be resumed at: one written by the session
 * the conversation is on now. Anything else names a message from before a
 * fresh start, and resuming at it fails the turn outright.
 */
function usableAnchor(r: Record<string, unknown>, engineSessionId: string | null): boolean {
  return !!r.engine_anchor && !!engineSessionId && r.anchor_session === engineSessionId
}

function closeTurn(sessionId: string, status: AgentTurn['status']): void {
  const row = getDb()
    .prepare("SELECT id FROM agent_turns WHERE session_id = ? AND status = 'running' ORDER BY seq DESC LIMIT 1")
    .get(sessionId) as { id: string } | undefined
  if (!row) return
  getDb()
    .prepare('UPDATE agent_turns SET ended_at = ?, status = ? WHERE id = ?')
    .run(Date.now(), status, row.id)
}

function readDenials(v: unknown): string[] {
  if (typeof v !== 'string' || !v) return []
  try {
    const a = JSON.parse(v) as unknown
    return Array.isArray(a) ? a.map(String) : []
  } catch {
    return []
  }
}

/**
 * What each conversation's engine said it loaded, by conversation id. Live
 * only, like the queue: a core restarted since has nothing until the process
 * starts again, which it says again on its first line.
 */
const loadouts = new Map<string, AgentLoadout>()

function hydrate(r: Record<string, unknown>): Conversation {
  const engineSessionId = r.engine_session_id == null ? null : String(r.engine_session_id)
  const status = String(r.status) as Conversation['status']
  return {
    id: String(r.id),
    engine: String(r.engine),
    paths: JSON.parse(String(r.paths)) as string[],
    workspaceIds: JSON.parse(String(r.workspace_ids)) as string[],
    status,
    startedAt: Number(r.started_at),
    endedAt: r.ended_at === null ? null : Number(r.ended_at),
    turns: Number(r.turns),
    leaseId: r.lease_id === null ? null : String(r.lease_id),
    lastMessage: r.last_message === null ? null : String(r.last_message),
    topicId: r.topic_id == null ? null : String(r.topic_id),
    memory: r.memory == null ? 'off' : String(r.memory),
    engineSessionId,
    // §6 — an ended session is not a dead one. As long as the engine still
    // holds the conversation, picking it back up tomorrow is one click.
    resumable: (!!engineSessionId || !!r.fork_engine) && (status === 'ended' || status === 'failed'),
    prompt: r.prompt == null ? '' : String(r.prompt),
    scope: readScope(r),
    title: r.title == null || String(r.title) === '' ? String(r.prompt ?? '') : String(r.title),
    history: turnsOf(String(r.id)),
    denials: readDenials(r.denials),
    usage: rollUp(String(r.id)),
    // Live only, and correctly empty for a conversation whose process is gone.
    queued: queuedIn(String(r.id)),
    pending: pendingIn(String(r.id)),
    background: backgroundIn(String(r.id)),
    naming: namingIds.has(String(r.id)),
    hiddenAt: r.hidden_at == null ? null : Number(r.hidden_at),
    alongside: !!r.alongside,
    choice: readChoice(r.choice),
    account: r.account == null ? null : String(r.account),
    mark: readMark(r.mark),
    inbox: inboxOf(String(r.id)),
    loadout: loadouts.get(String(r.id)) ?? null,
    forkedFrom: r.forked_from == null ? null : { sessionId: String(r.forked_from), title: titleOf(String(r.forked_from)) },
  }
}

/** A conversation's name, read on its own — kept even once it is hidden. */
function titleOf(sessionId: string): string {
  const r = getDb().prepare('SELECT title, prompt FROM agent_sessions WHERE id = ?').get(sessionId) as
    | { title: string | null; prompt: string | null }
    | undefined
  return r ? String(r.title || r.prompt || '') : ''
}

/**
 * §6 + §16 — where the conversation stands, and what it has cost.
 *
 * The context is the last turn that reported one, because a window is a level
 * and not a total; the cost is a sum, because a cost is. One query rather than
 * a pass over `history`, since the list hydrates a hundred conversations on
 * every push.
 */
function rollUp(sessionId: string): Conversation['usage'] {
  const row = getDb()
    .prepare(
      `SELECT
         (SELECT context_tokens FROM agent_turns WHERE session_id = ? AND context_tokens > 0 AND undone_by IS NULL ORDER BY seq DESC LIMIT 1) AS ctx,
         (SELECT context_window FROM agent_turns WHERE session_id = ? AND context_tokens > 0 AND undone_by IS NULL ORDER BY seq DESC LIMIT 1) AS win,
         (SELECT model         FROM agent_turns WHERE session_id = ? AND context_tokens > 0 AND undone_by IS NULL ORDER BY seq DESC LIMIT 1) AS model,
         (SELECT json_extract(context_breakdown, '$.at') FROM agent_turns WHERE session_id = ? AND context_breakdown IS NOT NULL AND undone_by IS NULL ORDER BY seq DESC LIMIT 1) AS bat,
         (SELECT json_extract(context_breakdown, '$.max') - json_extract(context_breakdown, '$.compactAt') FROM agent_turns
           WHERE session_id = ? AND json_extract(context_breakdown, '$.compactAt') > 0 AND undone_by IS NULL ORDER BY seq DESC LIMIT 1) AS buf,
         (SELECT COALESCE(SUM(cost_usd), 0) FROM agent_turns WHERE session_id = ?) AS cost`,
    )
    .get(sessionId, sessionId, sessionId, sessionId, sessionId, sessionId) as
    | { ctx: number | null; win: number | null; model: string | null; bat: number | null; buf: number | null; cost: number }
    | undefined
  if (!row?.ctx) return null
  return {
    contextTokens: row.ctx,
    contextWindow: Number(row.win ?? 0),
    costUsd: Number(row.cost ?? 0),
    model: String(row.model ?? ''),
    breakdownAt: row.bat == null ? null : Number(row.bat),
    compactBuffer: row.buf != null && row.buf > 0 ? Number(row.buf) : null,
  }
}

/**
 * §6 — the engine's account of what fills the window, kept on the turn it
 * describes: the last one, which `closeTurn` has just closed. A turn undone
 * since takes its account with it, as it takes its level.
 */
function writeBreakdown(sessionId: string, b: ContextBreakdown): boolean {
  const row = getDb()
    .prepare('SELECT id FROM agent_turns WHERE session_id = ? AND undone_by IS NULL ORDER BY seq DESC LIMIT 1')
    .get(sessionId) as { id: string } | undefined
  if (!row) return false
  getDb().prepare('UPDATE agent_turns SET context_breakdown = ? WHERE id = ?').run(JSON.stringify(b), row.id)
  return true
}

export function contextBreakdown(sessionId: string): ContextBreakdown | null {
  const row = getDb()
    .prepare(
      `SELECT context_breakdown AS b FROM agent_turns
        WHERE session_id = ? AND context_breakdown IS NOT NULL AND undone_by IS NULL ORDER BY seq DESC LIMIT 1`,
    )
    .get(sessionId) as { b: string } | undefined
  if (!row) return null
  try {
    return JSON.parse(row.b) as ContextBreakdown
  } catch {
    return null
  }
}

/**
 * The engine's `get_context_usage` answer, cut to what the panel shows. Its
 * `gridRows` (a terminal's square chart) and colours are its own rendering and
 * are dropped; the lists become parts of the category they add up to.
 */
function breakdownIn(r: Record<string, unknown>): ContextBreakdown | null {
  if (!Array.isArray(r.categories)) return null
  const n = (v: unknown): number => (typeof v === 'number' && isFinite(v) ? v : 0)
  const s = (v: unknown): string => (typeof v === 'string' ? v : '')
  const rows = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : []
  const tail = (p: string): string => p.split(/[\\/]/).filter(Boolean).slice(-2).join('/')
  const byTokens = (a: { tokens: number }, b: { tokens: number }) => b.tokens - a.tokens

  const categories = rows(r.categories)
    .map((c) => ({ id: s(c.id), name: s(c.name), tokens: n(c.tokens), kind: s(c.kind) || 'used' }))
    .filter((c) => c.id && c.name)

  const parts: ContextBreakdown['parts'] = {}
  const put = (id: string, items: { name: string; tokens: number; detail?: string }[]) => {
    const kept = items.filter((x) => x.name && x.tokens > 0).sort(byTokens)
    if (kept.length) parts[id] = kept
  }
  const m = (r.messageBreakdown ?? {}) as Record<string, unknown>
  put('messages', [
    { name: 'Tool results', tokens: n(m.toolResultTokens) },
    { name: 'Tool calls', tokens: n(m.toolCallTokens) },
    { name: 'Your messages', tokens: n(m.userMessageTokens) },
    { name: 'Answers', tokens: n(m.assistantMessageTokens) },
    { name: 'Attachments', tokens: n(m.attachmentTokens) },
  ])
  put('memory_files', rows(r.memoryFiles).map((f) => ({ name: tail(s(f.path)), tokens: n(f.tokens), detail: s(f.path) })))
  const sk = (r.skills ?? {}) as Record<string, unknown>
  put('skills', rows(sk.skillFrontmatter).map((x) => ({ name: s(x.name), tokens: n(x.tokens) })))
  const mcp = rows(r.mcpTools)
  put('mcp_tools', mcp.filter((t) => t.isLoaded !== false).map((t) => ({ name: s(t.name), tokens: n(t.tokens), detail: s(t.serverName) })))
  put('mcp_tools_deferred', mcp.filter((t) => t.isLoaded === false).map((t) => ({ name: s(t.name), tokens: n(t.tokens), detail: s(t.serverName) })))
  put('custom_agents', rows(r.agents).map((a) => ({ name: s(a.agentType) || s(a.name), tokens: n(a.tokens), detail: s(a.source) })))

  const threshold = n(r.autoCompactThreshold)
  return {
    at: Date.now(),
    total: n(r.totalTokens),
    max: n(r.maxTokens),
    compactAt: r.isAutoCompactEnabled === false || !threshold ? null : threshold,
    categories,
    parts,
  }
}

export function list(): Conversation[] {
  const rows = getDb()
    .prepare('SELECT * FROM agent_sessions WHERE hidden_at IS NULL ORDER BY started_at DESC LIMIT 100')
    .all() as Record<string, unknown>[]
  return rows.map(hydrate)
}

export function get(sessionId: string): Conversation | null {
  const row = getDb().prepare('SELECT * FROM agent_sessions WHERE id = ?').get(sessionId) as
    | Record<string, unknown>
    | undefined
  return row ? hydrate(row) : null
}

/** §7 — cost per topic, so it stays visible where the work accumulates. */
export function listForTopic(topicId: string): Conversation[] {
  const rows = getDb()
    .prepare('SELECT * FROM agent_sessions WHERE topic_id = ? ORDER BY started_at DESC')
    .all(topicId) as Record<string, unknown>[]
  return rows.map(hydrate)
}

/** Every conversation whose process is still up — the ones a badge is about. */
export function isLive(sessionId: string): boolean {
  return live.has(sessionId)
}

/**
 * Whether its next turn goes into the running process. Not while that
 * process is being let go (an account change, the idle timer, an undo): the
 * turn waits for it to close and resumes. `agent.send` asks this after
 * `settled`, and the window's own idea of "live" can be a second behind.
 */
export function takesTurns(sessionId: string): boolean {
  const l = live.get(sessionId)
  return !!l && !l.leaving
}

/**
 * Once a process being let go has gone, or one on its way has arrived; at once
 * when neither. A pause summary being written is given up, not waited for.
 */
export async function settled(sessionId: string): Promise<void> {
  await dropPauseSummary(sessionId)
  await booted(sessionId)
  const l = live.get(sessionId)
  if (l?.leaving) await l.leaving
}

/** A turn in flight or waiting in the queue. */
export function isBusy(sessionId: string): boolean {
  if (booting.has(sessionId)) return true
  const l = live.get(sessionId)
  return !!l && (l.busy || l.queue.length > 0)
}

/**
 * Resolves once the conversation has nothing in flight and nothing queued —
 * or its process has gone. For a caller that sent a turn on the person's
 * behalf and has to wait for it to land before going on (`agent.handoff`).
 */
export function whenSettled(sessionId: string, timeoutMs = 5 * 60_000): Promise<void> {
  const settled = (): boolean => {
    if (booting.has(sessionId)) return false
    const l = live.get(sessionId)
    return !l || (!l.busy && !l.queue.length)
  }
  if (settled()) return Promise.resolve()
  return new Promise((done) => {
    const check = (): void => {
      if (!settled()) return
      finish()
    }
    const finish = (): void => {
      clearTimeout(timer)
      agentBus.off('changed', check)
      done()
    }
    const timer = setTimeout(finish, timeoutMs)
    agentBus.on('changed', check)
  })
}

export function liveSessions(): Conversation[] {
  return list().filter((s) => s.status !== 'ended' && s.status !== 'failed')
}

/** Whether a session's scope and a path overlap, either way round. */
export function covers(session: Conversation, path: string): boolean {
  const p = resolve(path)
  return session.paths.some((sp) => p === sp || p.startsWith(sp + '/') || sp.startsWith(p + '/'))
}

export function sessionsTouching(path: string): Conversation[] {
  return liveSessions().filter((s) => covers(s, path))
}

export interface StartAgentInput {
  engine: string
  /** §7 — what the session is for. `paths` is this, resolved by the caller. */
  scope: AgentScope
  workspaceIds: string[]
  paths: string[]
  prompt: string
  /** §4 — the topic this session belongs to, when it belongs to one. */
  topicId?: string | null
  /**
   * §7 — the topic memory and cross-repo context, prepended to the prompt.
   * Kept out of `prompt` so the list shows what the user actually asked.
   */
  preamble?: string
  /** §16 — the project's own tool set, from `agents.allow`. Defaults apply. */
  allow?: string[]
  /** Model, effort and plan mode, as chosen in the composer. */
  options?: EngineOptions
  /** Screenshots and files pasted, dropped or picked into the box. */
  attachments?: AttachmentInput[]
  /** §6 — `off`, `new`, or a memory's id. The caller decides the default. */
  memory: string
  /** §6 — instruction files, skills and docs, as chosen in the composer. */
  choice?: LoadoutChoice | null
  /**
   * §7 — work Alongside whatever conversation is already running here rather
   * than be refused by its lock. Chosen by the person, never by default.
   */
  alongside?: boolean
  /** The account it runs as (accounts.ts); null is the engine's own login here. */
  account?: string | null
}

export type StartAgentResult = { sessionId: string } | { denied: true; reason: string }

/**
 * §4 — the main checkout is a workspace of full standing, not a degraded case,
 * and "yolo sur le checkout principal" is the first row of §7's scope table.
 * So this no longer refuses there: what §4 actually requires of C0 is that the
 * traceability is not relaxed, and the caller captures a restore point on every
 * repository in scope before this is reached. The refusals that remain are the
 * ones that protect something a restore point cannot: an overlapping lease,
 * and an engine that is not installed.
 */
export async function startAgent(input: StartAgentInput): Promise<StartAgentResult> {
  const spec = ENGINES[input.engine]
  if (!spec) return { denied: true, reason: 'unknown engine: ' + input.engine }

  const id = newId('agent_')
  // Before the row exists, so a file too large to keep refuses the start
  // rather than leaving a conversation in the list that never ran.
  let files: Attachment[]
  try {
    files = attachments.saveAttachments(id, input.attachments ?? [])
  } catch (e) {
    return { denied: true, reason: (e as Error).message }
  }

  const session: Conversation = {
    id,
    engine: input.engine,
    workspaceIds: input.workspaceIds,
    paths: input.paths.map((p) => resolve(p)),
    status: 'starting',
    startedAt: Date.now(),
    endedAt: null,
    turns: 0,
    leaseId: null,
    lastMessage: null,
    topicId: input.topicId ?? null,
    memory: input.memory,
    engineSessionId: null,
    resumable: false,
    prompt: input.prompt,
    scope: input.scope,
    // A screenshot pasted with nothing typed is a real question, and a
    // conversation called '' is unfindable. The files name it instead.
    title: input.prompt.slice(0, 200) || attachments.summarise(files),
    history: [],
    denials: [],
    queued: [],
    pending: [],
    background: [],
    naming: false,
    usage: null,
    hiddenAt: null,
    alongside: !!input.alongside,
    choice: cleanChoice(input.choice),
    account: input.account ?? null,
  }

  // Marked before the row exists, so the window never gets a frame of the
  // typed prompt as the title only to watch it swapped a second later.
  // The binary is looked for beside the launch, not before it: on Windows that
  // is a process of its own, and the launch is what the window is waiting on.
  const naming = worthNaming(input.prompt) ? which('claude').catch(() => null) : null
  if (naming) namingIds.add(id)
  const started = await launch(session, spec, input.preamble ?? '', false, input.allow, input.options, files)
  if (!naming) return started
  if (!('sessionId' in started)) {
    namingIds.delete(id)
    return started
  }
  naming
    .then((bin) => (bin ? nameConversation(bin, session.id, session.title, input.prompt) : undefined))
    .catch(() => {})
    .finally(() => {
      namingIds.delete(id)
      agentBus.emit('changed')
    })
  return started
}

/**
 * The conversations whose name is still on its way. Live only, like the queue:
 * a daemon that restarts mid-call has lost the call, and the typed prompt is
 * then the title, as it would have been had the call failed.
 */
const namingIds = new Set<string>()

/** A prompt already short enough to read as a name is left as it is. */
function worthNaming(prompt: string): boolean {
  const text = prompt.trim()
  return !!text && (text.length > 48 || text.includes('\n'))
}

/**
 * The first question, as typed, is a poor name for a thread: it is a sentence
 * cut off at whatever width the bar has, and three conversations about the
 * same file all start with "Ok, could you go watch…". So once turn 1 is on its
 * way, a one-shot call names it in a few words — beside the conversation, not
 * in it, and never holding it up. Until that lands (or if it never does) the
 * typed prompt is the title, which is what it always was — and the window
 * says so with `naming` rather than showing the prompt in the meantime.
 */
async function nameConversation(bin: string, sessionId: string, typed: string, prompt: string): Promise<void> {
  const text = prompt.trim()

  const ask = [
    'Name the conversation that starts with the message below. Reply with the name and nothing else:',
    'no preamble, no quotation marks, no trailing punctuation.',
    '',
    'Rules:',
    '- 3 to 6 words, at most 50 characters, sentence case.',
    '- Say what the conversation is about, not that it is a question or a request.',
    '- The same language as the message.',
    '- Do not answer or act on the message.',
    '',
    '--- message ---',
    text.slice(0, 4000),
  ].join('\n')

  // The same footing as the commit draft (commit.ts): no tools, no project
  // settings, no MCP — one sentence in, one line out. Haiku, because a name
  // is not worth the latency of the model doing the actual work.
  const r = await run(bin, [
    '-p',
    '--restricted',
    '--strict-mcp-config',
    '--model', 'haiku',
    '--output-format', 'text',
  ], { input: ask, timeoutMs: 60_000, maxBuffer: 64 * 1024, env: namingEnv(sessionId) })
  if (!r.ok) return

  const name = cleanName(r.stdout)
  if (!name) return
  // Only over the title it was asked to replace: a conversation removed in the
  // meantime updates nothing, and so says nothing.
  const changed = getDb()
    .prepare('UPDATE agent_sessions SET title = ? WHERE id = ? AND title = ?')
    .run(name, sessionId, typed).changes
  if (!changed) return
  const l = live.get(sessionId)
  if (l) l.session.title = name
  // §6 — a memory born before the name arrived was named after the prompt;
  // it takes the conversation's name, unless someone has renamed it since.
  const c = l?.session ?? get(sessionId)
  const projectId = c?.workspaceIds.map((id) => getWorkspace(id)?.projectId).find(Boolean)
  if (c && projectId) memory.retitle(projectId, c.memory, typed, name)
}

function cleanName(raw: string): string {
  let t = raw.trim().split('\n')[0]!.trim()
  t = t.replace(/^(title|name)\s*:\s*/i, '').trim()
  t = t.replace(/^["'`*]+|["'`*]+$/g, '').trim()
  t = t.replace(/[.!?:;]+$/, '').trim()
  return t.length > 80 ? t.slice(0, 80).trimEnd() : t
}

/**
 * §6 — "vider devient gratuit : la conversation part, la mémoire reste."
 * Resuming is the other half: the conversation is still there, and the memory
 * has moved on since. Both are one call away, which is the whole point.
 */
export async function resumeAgent(
  sessionId: string,
  prompt: string,
  preamble = '',
  allow?: string[],
  opts?: EngineOptions,
  incoming: AttachmentInput[] = [],
  /** §7 — picked back up Alongside a conversation that started here meanwhile. */
  alongside = false,
): Promise<StartAgentResult> {
  // A process being let go is waited for: the row it settles on (its account
  // above all) is the one this launch reads.
  await settled(sessionId)
  const prev = get(sessionId)
  if (!prev) return { denied: true, reason: 'unknown session: ' + sessionId }
  clearMark(sessionId)
  // §16 — a fork that has not run yet: its first launch forks the engine
  // session it came from, at the turn it was forked at (or earlier, after an
  // undo inside it).
  const forking = pendingFork(sessionId)
  // §16 — after an undo, what the engine reads next is the conversation as it
  // now stands on screen, not as it stood before the undo.
  const at = resumePoint(sessionId, forking?.engine ?? prev.engineSessionId)
  if (!prev.engineSessionId && !forking && at !== null) {
    return {
      denied: true,
      reason:
        'this session predates resume support, or the engine never announced an id — start a fresh one against the same memory instead',
    }
  }
  // §6 — a live streaming conversation is not something to relaunch: the
  // process is right there with its stdin open, and the next question is a
  // line written into it. Relaunching would fork the conversation in two and
  // collide with its own lease.
  const running = live.get(sessionId)
  if (running) {
    // Told to finish eight seconds ago and still there: a second process now
    // would collide with its lease.
    if (running.leaving) return { denied: true, reason: 'It is still closing. Try again in a moment.' }
    if (running.spec.streaming && running.spec.encodeTurn) {
      const r = await send(sessionId, prompt, incoming, opts)
      return r.ok ? { sessionId } : { denied: true, reason: r.reason }
    }
    return { denied: true, reason: 'that conversation is already running' }
  }

  const spec = ENGINES[prev.engine]
  if (!spec) return { denied: true, reason: 'unknown engine: ' + prev.engine }

  let files: Attachment[]
  try {
    files = attachments.saveAttachments(sessionId, incoming)
  } catch (e) {
    return { denied: true, reason: (e as Error).message }
  }

  // `prompt` is the turn in flight; `title` is turn 1 and never moves. Before
  // turns existed this line was the whole bug: it overwrote the only record of
  // what the conversation had originally been asked to do.
  const session: Conversation = {
    ...prev,
    status: 'starting',
    endedAt: null,
    leaseId: null,
    lastMessage: null,
    prompt,
    // The refusals belong to a turn, not to the conversation: carrying the
    // last one's forward would leave the thread flagged for help it has
    // already been given.
    denials: [],
    // Picked back up: a conversation someone is talking to again belongs in the list.
    hiddenAt: null,
    // Once Alongside, always: the conversation it shared with may still be here.
    alongside: !!prev.alongside || alongside,
  }
  restore(sessionId)
  // Every turn undone: nothing is left to resume, so the engine starts afresh
  // and the id it announces becomes the conversation's.
  if (at === null) {
    session.engineSessionId = null
    if (forking) clearFork(sessionId)
    return launch(session, spec, preamble, false, allow, opts, files)
  }
  if (forking) {
    session.engineSessionId = null
    return launch(session, spec, preamble, true, allow, opts, files, at ?? forking.at, forking.engine)
  }
  return launch(session, spec, preamble, true, allow, opts, files, at)
}

/** How the engine is asked to run, chosen per conversation by the window. */
export interface EngineOptions {
  model?: string
  effort?: string
  permissionMode?: PermissionMode
  /** The old spelling of `permissionMode: 'plan'`. */
  plan?: boolean
}

export function modeOf(opts: EngineOptions | undefined): PermissionMode {
  return opts?.permissionMode ?? (opts?.plan ? 'plan' : 'acceptEdits')
}

/**
 * The mode the next turn of a conversation runs in: what the composer says
 * now, or — when it says nothing — what the live process is already in.
 * Null for a conversation with no process, which only a resume can reach.
 */
export function turnMode(sessionId: string, opts: EngineOptions | undefined): PermissionMode | null {
  if (opts) return modeOf(opts)
  return live.get(sessionId)?.mode ?? null
}

/**
 * The level above Max, which is not an effort at all.
 *
 * `claude --effort` stops at `max`. Ultracode is a word in the prompt that
 * lets the turn fan out across a workflow of agents — so it launches at `max`
 * and says the word in every turn the engine reads, never in the one the
 * window shows. Only Claude knows the word; any other engine would take it as
 * part of the question.
 */
const ULTRACODE = 'ultracode'

function engineEffort(effort: string | undefined): string | undefined {
  return effort === ULTRACODE ? 'max' : effort
}

function readPick(raw: unknown): TurnPick | undefined {
  if (typeof raw !== 'string' || !raw) return undefined
  try {
    return JSON.parse(raw) as TurnPick
  } catch {
    return undefined
  }
}

/**
 * The model and effort of one turn, as the composer has them. Null when there
 * is nothing to say: a caller that sent no options, an engine that takes none.
 */
function pickFor(session: Conversation, opts?: EngineOptions): TurnPick | null {
  if (session.engine !== 'claude' || !opts) return null
  return { model: opts.model ?? '', effort: engineEffort(opts.effort) ?? '' }
}

function writePick(turnId: string, pick: TurnPick | null): void {
  if (pick) getDb().prepare('UPDATE agent_turns SET pick = ? WHERE id = ?').run(JSON.stringify(pick), turnId)
}

/**
 * A running process moved to the turn's model and effort, before the turn is
 * written. The effort keeps the prompt cache; a model writes it again.
 */
function applyPick(l: Live, pick: TurnPick | null): void {
  const c = l.spec.control
  if (!pick || !c?.setModel || !c.applySettings) return
  if (pick.model && pick.model !== l.model) {
    l.child.stdin?.write(c.setModel(newId('model_'), pick.model) + '\n')
    l.model = pick.model
  }
  if (pick.effort && pick.effort !== l.effort) {
    l.child.stdin?.write(c.applySettings(newId('effort_'), { effortLevel: pick.effort }) + '\n')
    l.effort = pick.effort
  }
}

function withUltracode(
  spec: EngineSpec,
  segs: attachments.TurnSegment[],
  on: boolean,
): attachments.TurnSegment[] {
  if (!on || spec.id !== 'claude') return segs
  return [...segs, { kind: 'text', text: '\n\n' + ULTRACODE }]
}

/* ── §6 — `#skill` in the box: use that skill on this turn ──────────────── */

/* ── §6 — what Claude would load here, asked without a conversation ─────────
 *
 * The composer lists skills, plugins and sub-agents before anything has
 * started, and a conversation's own report lives only as long as this core
 * does. So the engine is asked directly: launched in the scope's folders with
 * nothing but `/context` to read — a command it answers itself, no model call
 * — and stopped the moment its startup report arrives, about a second later.
 * MCP servers are still connecting at that point, so their state is left to a
 * real conversation's report.
 */
const probed = new Map<string, { at: number; loadout: AgentLoadout | null; pending?: Promise<AgentLoadout | null> }>()
const PROBE_TTL = 5 * 60_000

export function probeLoadout(paths: string[], fresh = false): Promise<AgentLoadout | null> {
  const key = paths.join('\n')
  const hit = probed.get(key)
  if (hit?.pending) return hit.pending
  if (hit && !fresh && Date.now() - hit.at < PROBE_TTL) return Promise.resolve(hit.loadout)
  const pending = new Promise<AgentLoadout | null>((done) => {
    if (!paths.length || !existsSync(paths[0]!)) return done(null)
    let over = false
    const args = [
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--tools', 'Skill',
      '--settings', JSON.stringify(launchSettings(null)),
      ...paths.slice(1).flatMap((d) => ['--add-dir', d]),
    ]
    const child = spawn(claudeEngine.bin, args, { cwd: paths[0], env: engineEnv(), stdio: ['pipe', 'pipe', 'ignore'] })
    const finish = (l: AgentLoadout | null): void => {
      if (over) return
      over = true
      clearTimeout(timer)
      child.kill()
      done(l)
    }
    const timer = setTimeout(() => finish(null), 20_000)
    let buf = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const o = safeJson(buf.slice(0, i))
        buf = buf.slice(i + 1)
        if (o?.type === 'system' && o.subtype === 'init') return finish(loadoutIn(o))
      }
    })
    child.on('error', () => finish(null))
    child.on('exit', () => finish(null))
    child.stdin?.end(JSON.stringify({ type: 'user', message: { role: 'user', content: '/context' } }) + '\n')
  }).then((l) => {
    probed.set(key, { at: Date.now(), loadout: l })
    return l
  })
  probed.set(key, { at: hit?.at ?? 0, loadout: hit?.loadout ?? null, pending })
  return pending
}

/** Every skill this conversation could be told to use, by the names the engine knows. */
function knownSkills(session: Conversation): string[] {
  const names = new Set(skills.list(session.workspaceIds).map((x) => x.name))
  for (const n of probed.get(session.paths.join('\n'))?.loadout?.skills ?? []) names.add(n)
  for (const n of session.loadout?.skills ?? loadouts.get(session.id)?.skills ?? []) names.add(n)
  // Before its own process has said what it loaded: the latest one that did.
  if (!session.loadout && !loadouts.has(session.id)) {
    let best: AgentLoadout | null = null
    for (const l of loadouts.values()) if (!best || l.at > best.at) best = l
    for (const n of best?.skills ?? []) names.add(n)
  }
  const off = new Set(session.choice?.skillsOff ?? [])
  return [...names].filter((n) => !off.has(n))
}

/**
 * The skills a turn names with `#`, resolved to the engine's names.
 *
 * `#pdf` finds `anthropic-skills:pdf` when that is the only skill of the name;
 * a `#` that names an attachment of the turn, or nothing known, is left as the
 * text it is.
 */
export function skillsNamed(prompt: string, known: string[], handles: Set<string>): string[] {
  const text = prompt.replace(/\u2011/g, '-')
  const out: string[] = []
  for (const m of text.matchAll(/(?:^|[\s\u00a0(\[,;])#([A-Za-z0-9][\w:-]*)/g)) {
    const token = m[1]!.replace(/[-:]+$/, '')
    if (handles.has(token)) continue
    const exact = known.find((n) => n === token)
    const bySuffix = known.filter((n) => n.endsWith(':' + token))
    const name = exact ?? (bySuffix.length === 1 ? bySuffix[0] : undefined)
    if (name && !out.includes(name)) out.push(name)
  }
  return out
}

/** `p`, or `fallback` once `ms` have passed or when it fails. */
function withinMs<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      () => {
        clearTimeout(t)
        resolve(fallback)
      },
    )
  })
}

/** The line that makes the turn use them: the Skill tool, called first. */
function withSkills(
  spec: EngineSpec,
  segs: attachments.TurnSegment[],
  session: Conversation,
  prompt: string,
  files: Attachment[],
  command: boolean,
): attachments.TurnSegment[] {
  if (spec.id !== 'claude' || command || !prompt.includes('#')) return segs
  const named = skillsNamed(prompt, knownSkills(session), new Set(files.map((f) => f.handle).filter(Boolean) as string[]))
  if (!named.length) return segs
  const line =
    '\n\n---\n' +
    (named.length === 1
      ? 'Use the `' + named[0] + '` skill for this: call the Skill tool with skill "' + named[0] + '" before anything else, then follow it.'
      : 'Use these skills for this: call the Skill tool with each of ' + named.map((n) => '"' + n + '"').join(', ') +
        ' before anything else, then follow them.')
  return [...segs, { kind: 'text', text: line }]
}

async function launch(
  session: Conversation,
  spec: EngineSpec,
  /**
   * §7's topic memory, which goes in front of the question.
   *
   * Kept apart from the question rather than joined to it by the caller: the
   * anchors are resolved against what was *typed*, and a `#` inside a memory
   * document names nothing in this turn.
   */
  preamble: string,
  resuming: boolean,
  allow?: string[],
  opts?: EngineOptions,
  files: Attachment[] = [],
  /** §16 — resume at this message rather than at the end. See `resumePoint`. */
  at?: string,
  /** §16 — the engine session a Fork's first launch forks from. See `fork`. */
  forkFrom?: string,
): Promise<StartAgentResult> {
  // §7 — the lease is what makes two overlapping agents impossible. It is taken
  // on paths, so a topic-wide session and a repo session inside it collide
  // exactly as they should.
  //
  // Alongside, the lock is shared instead: it overlaps other shared locks, and
  // a running conversation's exclusive lock becomes shared too — that
  // conversation is now working alongside this one, and is told so on its
  // next turn. A lock with no conversation behind it is never shared.
  const holderOf = (leaseId: string): Live | undefined =>
    [...live.values()].find((x) => x.session.leaseId === leaseId)
  const lease = leases.acquire({
    holder: 'agent:' + session.engine,
    paths: session.paths,
    reason: session.prompt.slice(0, 120),
    ttlMs: 6 * 3600_000,
    shared: !!session.alongside,
    share: (held) => !!holderOf(held.id),
  })
  if (!lease.ok || !lease.lease) {
    const by = lease.conflict ? holderOf(lease.conflict.lease.id) : undefined
    return {
      denied: true,
      reason: by
        ? 'locked by the conversation “' + by.session.title.slice(0, 60) + '” — start this one Alongside to share the folder'
        : 'scope overlaps an active lease held by ' +
          (lease.conflict?.lease.holder ?? 'another session') +
          ' on ' +
          (lease.conflict?.path ?? '?'),
    }
  }
  for (const id of lease.sharedWith ?? []) {
    const other = holderOf(id)
    if (other && !other.session.alongside) {
      other.session.alongside = true
      persist(other.session)
    }
  }
  session.leaseId = lease.lease.id
  persist(session)
  // After persist: the turn references the session row (§6).
  const turnId = openTurn(session.id, session.prompt, files)

  // The window is answered here, with the conversation open and its question
  // on screen, and the engine follows (`boot`). Everything that comes next —
  // the snapshot, the instruction files and branch map read through git or
  // over SSH, the engine's own start — used to sit between Return and the
  // thread appearing: the words stayed in the box, nothing moved, and a slow
  // repository read as a window that had hung. Until the engine speaks the
  // conversation says `starting`, which the window shows as "Connecting".
  let halt = (): void => {}
  const halted = new Promise<void>((done) => (halt = done))
  const b: Boot = { stopped: false, done: Promise.resolve(), halted, halt }
  booting.set(session.id, b)
  b.done = boot(session, spec, preamble, resuming, turnId, b, allow, opts, files, at, forkFrom)
    .catch((e: unknown) => {
      // A failure after the process exists, before anything listens to it: the
      // process goes with the conversation, or it is left running unread and
      // `takesTurns` keeps offering it turns.
      const l = live.get(session.id)
      if (l?.session === session) {
        live.delete(session.id)
        l.child.kill('SIGTERM')
      }
      if (!b.stopped) abandon(session, spec.bin + ' could not be started: ' + (e instanceof Error ? e.message : String(e)))
    })
    .finally(() => {
      if (booting.get(session.id) === b) booting.delete(session.id)
      agentBus.emit('changed')
    })
  agentBus.emit('changed')
  return { sessionId: session.id }
}

/**
 * A launch that will not reach its engine: stopped while it was on its way, or
 * failed before there was a process. Ends the conversation the way a process
 * that died at once would have (`finish`), so it is not left `starting` with
 * its lease held until the core restarts.
 */
function abandon(session: Conversation, why: string | null): void {
  const actor = { kind: 'agent' as const, engine: session.engine, sessionId: session.id }
  if (why) append({ type: 'agent.output', level: 'error', actor, workspaceId: session.workspaceIds[0] ?? null, payload: { text: why } })
  session.status = 'failed'
  session.endedAt = Date.now()
  persist(session)
  closeTurn(session.id, 'failed')
  if (session.leaseId) leases.release(session.leaseId)
  append({
    type: 'agent.session_ended',
    level: why ? 'error' : 'info',
    actor,
    payload: { code: null, turns: session.turns, resumable: !!session.engineSessionId },
  })
  agentBus.emit('changed')
}

/** How long a new conversation waits for its branch map before starting without it. */
const MAP_WAIT = 5_000

/**
 * What says a starting engine has its turn: `ready` (claude's init, once its
 * settings and MCP servers are loaded), or the model already at work, for an
 * engine that skips it.
 */
const REACHED = new Set<NormalizedEvent['kind']>(['ready', 'message_start', 'progress', 'delta', 'text', 'tool', 'permission', 'end', 'error'])

/**
 * What a conversation's process is started with. In one place because a pause
 * summary is started with it too: the engine's cache is keyed by the tools and
 * the system prompt these make, and one flag apart reads nothing back.
 */
function launchContext(
  session: Conversation,
  docsInfo: ReturnType<typeof docs.docsFor>,
  remoteRules: string,
  allow: string[] | undefined,
  pick: { model: string; effort: string } | null,
  permissionMode: PermissionMode,
): LaunchContext {
  const here = session.paths.filter((p) => !remote.isRemote(p))
  const cwd = here[0] ?? session.paths[0]!
  const docsOutside = !!docsInfo && !session.paths.some((p) => isInside(p, docsInfo.path))
  return {
    // §7 — the engine runs in the first path; the rest have to be handed over
    // explicitly, or a two-repo scope reaches exactly one repository.
    extraDirs: [...here.filter((p) => p !== cwd), ...(docsOutside ? [docsInfo!.path] : [])],
    remote: !!remoteRules,
    tools: allow?.length ? allow : DEFAULT_TOOLS,
    deny: DEFAULT_DENY,
    model: pick?.model || undefined,
    effort: pick?.effort || undefined,
    permissionMode,
    memory: session.memory !== MEMORY_OFF,
    docs: !!docsInfo,
    tickets: ticketTools.available(session),
    settings: launchSettings(session.choice, session.engine === 'claude' ? loadConfig().contextLimit : null),
    instructions: [addedInstructions(here.filter((p) => p !== cwd), session.choice), remoteRules].filter(Boolean).join('\n\n'),
  }
}

/** `launch`, from the snapshot to the engine's process. Not awaited by the window. */
async function boot(
  session: Conversation,
  spec: EngineSpec,
  preamble: string,
  resuming: boolean,
  turnId: string,
  b: Boot,
  allow?: string[],
  opts?: EngineOptions,
  files: Attachment[] = [],
  at?: string,
  forkFrom?: string,
): Promise<void> {
  // A repository on another machine is a folder here with nothing in it: the
  // engine starts in one on this disk when there is one, and is handed only
  // those. The others are reached with the remote tools (remoteTools.ts).
  const here = session.paths.filter((p) => !remote.isRemote(p))
  const cwd = here[0] ?? session.paths[0]!
  const command = commandIn(session.prompt)?.command.run === 'engine'
  // Side by side: each of these used to wait for the one before it, and over
  // SSH every one of them is a round trip.
  //
  // §16 — the snapshot is before the process exists, not beside it. The lease
  // is already held, so nothing else can be writing into the tree being read.
  // A repository on another machine is the exception: the engine reaches it
  // only through the remote tools, and those wait for its snapshot instead
  // (`remoteTools.holdUntil`), so a snapshot over SSH is not between the
  // question and the engine starting.
  const far = checkpointTurn(session, turnId, session.prompt, 'far')
  remoteTools.holdUntil(session.id, far)
  const [, remoteRules, mapNow] = await Promise.all([
    checkpointTurn(session, turnId, session.prompt, 'here'),
    // Never cut short as a whole: without these rules the engine is not given
    // the remote tools at all. Only its read of the instruction files over
    // SSH has a wait, inside.
    remoteTools.rules(session).catch(() => ''),
    // §6 — where the work lives, from git (branchMap.ts). Not before a
    // command: the engine reads one only bare. A help; an agent that never
    // starts is not, so past its wait the conversation starts without it.
    // Its git calls time out only once they get a read slot, and a repository
    // on another machine can keep those full.
    command ? Promise.resolve('') : withinMs(branchMap.forWorkspaces(session.workspaceIds), MAP_WAIT, ''),
  ])
  // With nothing asked, the engine's own Bash could `ssh` into one of those
  // repositories before its snapshot exists, past the remote tools. Only
  // there is that snapshot what the start waits for, as it always was.
  if (!b.stopped && (b.mode ?? modeOf(opts)) === 'bypassPermissions') await far.catch(() => {})
  if (b.stopped) return
  const pick = pickFor(session, opts)
  writePick(turnId, pick)
  // §9 — the project's docs, when it has them: named in the opening, and
  // readable even when they are a repository of their own outside the scope.
  const projectId = session.workspaceIds.map((id) => getWorkspace(id)?.projectId).find(Boolean)
  const docsInfo = docs.docsFor(projectId ?? null, session.choice)
  const contextLimit = loadConfig().contextLimit
  const ctx = launchContext(session, docsInfo, remoteRules, allow, pick, b.mode ?? modeOf(opts))
  // §16 — resuming at a message from before a summary: the engine is given
  // the conversation as it was then (`rewound`), and its turns follow.
  const source = forkFrom ?? session.engineSessionId
  if (resuming && at && source && spec.id === 'claude') {
    const cut = await rewound(cwd, source, at)
    if (b.stopped) return
    if (cut) {
      getDb()
        .prepare('UPDATE agent_turns SET anchor_session = ? WHERE session_id = ? AND anchor_session = ? AND undone_by IS NULL')
        .run(cut, session.id, source)
      if (forkFrom) {
        getDb().prepare('UPDATE agent_sessions SET fork_engine = ? WHERE id = ?').run(cut, session.id)
        forkFrom = cut
      } else {
        session.engineSessionId = cut
        persist(session)
      }
    }
  }
  // The turn in the order it was written: the words, each attachment at the
  // point its `#handle` put it, and whatever nobody pointed at at the end.
  // Said in the prompt the engine reads and never in the one the window shows.
  // A command is read by the engine only as the first thing in the turn and
  // only as typed: memory in front of it or the Ultracode word after it and it
  // is a sentence about compacting, answered in prose (`command`, above).
  const ultracode = opts?.effort === ULTRACODE
  // §6 — the memory, read here rather than by the caller: this launch has to
  // know exactly what it handed over, so that what changes after is what the
  // next turn is told. Only an engine that holds the memory tools is told
  // about the memory's rules; the preamble itself is for any engine.
  const home = memory.homeOf(session)
  const memoryNow = home ? memory.contentAt(home.file, home.kind) : null
  const docsNow = docs.preambleBlock(docsInfo, !!spec.control?.mcp)
  const extraNow = preamble.trim()
  // §7 — who is already working here, said once at the start; what changes
  // after is said at the top of the turn it changed before (`peersNews`).
  const peersNow = session.alongside ? peersFor(session) : []
  // §6 — a plain resume of a process let go when idle: its context already
  // holds an opening, so only what changed since is said (`handedOver`). Not
  // after an undo (`at`) or for a fork, whose history is not the one recorded.
  const record = handedOver.get(session.id)
  handedOver.delete(session.id)
  const told =
    resuming && at === undefined && !forkFrom && record &&
    record.engineSession === session.engineSessionId && record.home === (home?.file ?? null)
      ? record
      : undefined
  const unwrap = (s: string) => s.replace(/\n---\n\n\n$/, '').trim()
  const opening = [
    !told || told.memory === null
      ? memory.preamble(home)
      : home
        ? unwrap(memoryNewsText(home, told.memory, memoryNow, told.own))
        : '',
    told?.map === mapNow ? '' : mapNow,
    told?.docs === docsNow ? '' : docsNow,
    told?.extra === extraNow ? '' : extraNow,
    told?.peers === peersSignature(peersNow) ? '' : unwrap(peersTools.news(peersNow)),
    command ? '' : unwrap(takeInbox(session.id)),
    command ? '' : agentGit.takeNews(session.id).trim(),
  ]
    .filter(Boolean)
    .join('\n\n')
  // A command goes in bare, so its context holds only what it held before.
  const handed: Handed | null = command ? (told ?? null) : { home: home?.file ?? null, docs: docsNow, extra: extraNow, map: mapNow }
  const segs = withUltracode(
    spec,
    withSkills(
      spec,
      attachments.turnSegments(command || !opening ? '' : opening + '\n\n---\n\n', commandPrompt(session.prompt), files),
      session,
      commandPrompt(session.prompt),
      files,
      command,
    ),
    ultracode && !command,
  )
  const withFiles = attachments.flatten(segs)
  const args = resuming
    ? spec.buildResumeArgs(withFiles, forkFrom ?? session.engineSessionId!, ctx, at, !!forkFrom)
    : spec.buildArgs(withFiles, ctx)
  const child = spawn(spec.bin, args, {
    cwd,
    env: engineEnv(spec.id, session.account),
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const l: Live = {
    session,
    spec,
    child,
    buffer: '',
    ultracode,
    model: ctx.model ?? '',
    effort: ctx.effort ?? '',
    answering: '',
    streamingId: null,
    queue: [],
    usage: null,
    contextLimit: spec.id === 'claude' ? contextLimit : null,
    context: 0,
    contextCached: 0,
    doneTokens: 0,
    msgTokens: 0,
    costSoFar: resuming && spec.id === 'claude' ? restoredCost(cwd, forkFrom ?? session.engineSessionId!) : 0,
    anchor: null,
    busy: true,
    tasks: new Map(),
    taskCalls: new Map(),
    outputs: new Map(),
    endedOutputs: new Map(),
    woke: [],
    calls: new Map(),
    asked: new Set(),
    answers: new Map(),
    engineMode: null,
    pending: new Map(),
    mode: ctx.permissionMode ?? 'acceptEdits',
    modeAsked: new Map(),
    idle: null,
    leaving: null,
    memorySeen: command && told ? told.memory : memoryNow,
    memoryOwn: told?.own ?? new Set(),
    held: new Map(),
    recalled: new Set(),
    peersSeen: command && told ? told.peers : peersSignature(peersNow),
    handed,
    forkedFrom: forkFrom,
  }
  live.set(session.id, l)

  if (spec.streaming && spec.encodeTurn) {
    // Always: the peers tool is hosted whatever the memory and docs say.
    if (spec.control) child.stdin?.write(spec.control.open(true) + '\n')
    // The process serves the whole conversation, so its stdin stays open: it
    // is the channel every later turn arrives on.
    child.stdin?.write(spec.encodeTurn(withFiles, segs) + '\n')
  } else {
    // One-shot: the prompt was an argument. Leaving stdin open costs `claude
    // -p` a three-second wait and a warning on every launch while it hopes for
    // piped input that never comes.
    child.stdin?.end()
  }

  const actor = { kind: 'agent' as const, engine: session.engine, sessionId: session.id }
  const workspaceId = session.workspaceIds[0] ?? null
  append({
    type: resuming ? 'agent.session_resumed' : 'agent.session_started',
    actor,
    workspaceId,
    payload: {
      engine: session.engine,
      paths: session.paths,
      topicId: session.topicId,
      prompt: session.prompt.slice(0, 500),
      ...(resuming ? { engineSessionId: session.engineSessionId } : {}),
    },
  })

  // Still `starting`: the process exists, and until it says something it is
  // loading — its settings, hooks and MCP servers — not thinking. The window
  // reads the difference as "Connecting" against "Thinking".
  persist(session)

  const handleLine = (line: string) => {
    // Captured before parsing: the id arrives on an init event no parser cares
    // about, and without it the session dies with this process.
    if (!session.engineSessionId) {
      const eid = engineSessionIdIn(line)
      if (eid) {
        session.engineSessionId = eid
        persist(session)
        if (l.forkedFrom) {
          adoptFork(session.id, l.forkedFrom, eid)
          l.forkedFrom = undefined
        }
      }
    }

    const events = spec.parse(line)
    // Reached: the engine has loaded and the question is with the model. Not
    // its first line — claude says its SessionStart hooks within half a
    // second, a second before its MCP servers are up and it reads the turn.
    // An engine with no control channel has no such event to wait for.
    if (session.status === 'starting' && (!spec.control || events.some((e) => REACHED.has(e.kind)))) {
      session.status = 'thinking'
      persist(session)
      agentBus.emit('changed')
    }
    // The engine writing while no turn is open: a background task ended and it
    // picked the conversation up on its own. Opened as a turn of its own, or
    // the window reads a conversation at work as one that has finished.
    if (spec.streaming && !l.busy && events.some((e) => e.kind === 'message_start' || e.kind === 'text' || e.kind === 'tool'))
      wake(l)

    const anchor = spec.anchorIn?.(line)
    if (anchor) l.anchor = anchor

    let changed = false
    for (const ev of events) {
      switch (ev.kind) {
        case 'task_started':
          if (!ev.task) break
          if (ev.task.toolUseId) l.taskCalls.set(ev.task.id, ev.task.toolUseId)
          l.tasks.set(ev.task.id, {
            id: ev.task.id,
            description: ev.task.description,
            kind: ev.task.kind,
            startedAt: Date.now(),
            log: !!(ev.task.toolUseId && l.outputs.has(ev.task.toolUseId)),
            command: commandOf(ev.task.toolUseId ? l.calls.get(ev.task.toolUseId)?.input : undefined),
          })
          changed = true
          break

        case 'task_ended': {
          const t = ev.task && l.tasks.get(ev.task.id)
          if (!t) break
          l.tasks.delete(t.id)
          const call = l.taskCalls.get(t.id)
          l.taskCalls.delete(t.id)
          const file = call ? l.outputs.get(call) : undefined
          if (call) l.outputs.delete(call)
          if (file) {
            l.endedOutputs.set(t.id, file)
            if (l.endedOutputs.size > 20) l.endedOutputs.delete(l.endedOutputs.keys().next().value!)
          }
          // Only one that outlived its turn wakes the engine; one that ended
          // inside a turn was already read there. The engine's summary is
          // often empty on this channel, so the agent's own description of it
          // is the fallback.
          if (!l.busy) l.woke.push(ev.task!.summary || (t.description || 'A background ' + t.kind) + ' — ' + (ev.task!.status || 'ended'))
          // The idle countdown skipped this process while it waited.
          if (!l.busy && !l.tasks.size && spec.streaming) armIdleTimer(l)
          changed = true
          break
        }

        case 'ready':
          if (ev.loadout) {
            loadouts.set(session.id, ev.loadout)
            session.loadout = ev.loadout
            changed = true
          }
          break

        case 'message_start':
          l.streamingId = ev.messageId ?? null
          // The count that follows starts again from zero for this message, so
          // what the last one came to is banked before it does.
          l.doneTokens += l.msgTokens
          l.msgTokens = 0
          break

        case 'progress':
          l.msgTokens = ev.outputTokens ?? 0
          agentBus.emit('progress', session.id, l.doneTokens + l.msgTokens)
          break

        // §3.3 — a token is not a journal entry. Deltas go beside the journal,
        // and the window drops them the moment the finished message lands.
        case 'delta':
          if (ev.text && l.streamingId) {
            agentBus.emit('delta', session.id, l.streamingId, ev.text)
          }
          break

        case 'text':
          if (!ev.text) break
          session.lastMessage = ev.text.slice(0, 400)
          append({
            type: 'agent.output',
            actor,
            workspaceId,
            payload: { text: ev.text, messageId: ev.messageId ?? null },
          })
          changed = true
          break

        case 'tool': {
          const id = ev.toolUseId ?? ''
          const input = ev.input ?? {}
          l.calls.set(id, { tool: ev.tool ?? 'tool', input, mode: l.engineMode ?? l.mode, at: Date.now() })
          append({
            type: 'agent.tool_use',
            actor,
            workspaceId,
            payload: {
              toolUseId: id,
              tool: ev.tool ?? 'tool',
              input,
              paths: (ev.paths ?? []).map((x) => relativeTo(cwd, x)),
            },
          })
          // §12 — attribution: this is what makes the diff splittable later.
          // Only for a call that writes: a Read was recorded as a change, so an
          // agent "changed" every file it looked at — in the Diff, in `peers`,
          // and in what per-file Undo leaves alone.
          if (EDIT_TOOLS.has(ev.tool ?? '')) for (const path of ev.paths ?? []) {
            for (const wsId of session.workspaceIds)
              recordTouch(wsId, relativeTo(cwd, path), actor, session.id)
          }
          changed = true
          break
        }

        case 'tool_result': {
          const id = ev.toolUseId ?? ''
          // A call sent to the background answers at once with where its
          // output is going: kept, so the window can read it while it runs.
          const out = ev.outputFile
          if (out) {
            l.outputs.set(id, out)
            for (const [taskId, callId] of l.taskCalls) {
              const t = l.tasks.get(taskId)
              if (callId !== id || !t) continue
              t.log = true
              t.command ??= commandOf(l.calls.get(id)?.input)
            }
          }
          const call = l.calls.get(id)
          l.calls.delete(id)
          const asked = l.asked.delete(id)
          const answers = l.answers.get(id)
          l.answers.delete(id)
          // A refusal did not run, so nothing went through unasked.
          const refused = !!ev.isError && /has been denied/i.test(ev.stdout ?? '')
          const unasked = call && !refused ? ranUnasked(call.tool, call.input, call.mode, asked) : null
          append({
            type: 'agent.tool_result',
            level: ev.isError ? 'warn' : 'info',
            actor,
            workspaceId,
            payload: {
              toolUseId: id,
              tool: call?.tool ?? 'tool',
              // Capped here rather than in the window: the journal is durable,
              // and a `find /` belongs in a terminal, not in it.
              stdout: (ev.stdout ?? '').slice(0, 4000),
              stderr: (ev.stderr ?? '').slice(0, 2000),
              isError: !!ev.isError,
              interrupted: !!ev.interrupted,
              // Absent rather than null when it was not: most calls are not.
              ...(unasked ? { unasked } : {}),
              ...(answers ? { answers } : {}),
            },
          })
          changed = true
          break
        }

        // The turn stops here until the window answers — see `answerPermission`.
        case 'permission': {
          const id = ev.requestId ?? ''
          if (!id || !spec.control) break
          // §7 — a command on another machine is asked as Bash here would be:
          // let through only when the person chose not to be asked
          // (remoteTools.autoAllow).
          if (remoteTools.autoAllow(l.session, ev.tool ?? '', ev.input ?? {}, l.engineMode ?? l.mode)) {
            child.stdin?.write(spec.control.answer(id, true, ev.input ?? {}) + '\n')
            break
          }
          if (ev.toolUseId) l.asked.add(ev.toolUseId)
          l.pending.set(id, {
            id,
            tool: ev.tool ?? 'tool',
            input: ev.input ?? {},
            description: ev.description,
            reason: ev.reason,
            toolUseId: ev.toolUseId,
            askedAt: Date.now(),
          })
          changed = true
          break
        }

        case 'error':
          if (!ev.text) break
          append({ type: 'agent.output', level: 'warn', actor, workspaceId, payload: { text: ev.text } })
          changed = true
          break

        case 'control':
          if (ev.requestId && spec.control) child.stdin?.write(spec.control.unsupported(ev.requestId) + '\n')
          break

        // §7 — mid-turn: what other conversations said, read after this call.
        case 'hook': {
          if (!ev.requestId) break
          if (ev.hook === HOLD_HOOK) {
            if (!spec.control?.hold) break
            const reason = heldEdit(l, ev.tool ?? '', ev.input ?? {}, ev.toolUseId)
            child.stdin?.write(spec.control.hold(ev.requestId, reason) + '\n')
            break
          }
          if (!spec.control?.hook) break
          const mail = ev.subagent
            ? ''
            : [takeInbox(session.id), callsRecalled(l, ev.tool ?? '', ev.input ?? {})].filter(Boolean).join('\n\n')
          child.stdin?.write(spec.control.hook(ev.requestId, mail) + '\n')
          if (mail) changed = true
          break
        }

        // §6 — the memory tools. Answered in this process, which is the point:
        // it is the one that knows which conversation is writing.
        case 'mcp': {
          if (!ev.requestId || !spec.control?.mcp) break
          if (ev.server !== memoryTools.SERVER) {
            child.stdin?.write(spec.control.unsupported(ev.requestId) + '\n')
            break
          }
          let reply: Record<string, unknown> | Promise<Record<string, unknown>> | null
          const was = l.session.memory
          const id = (ev.message as { id?: unknown } | undefined)?.id
          const failed = (e: unknown) => ({ jsonrpc: '2.0', id, error: { code: -32603, message: (e as Error).message } })
          try {
            reply = memoryTools.handle(l.session, l.memoryOwn, ev.message as never)
            // A `new` memory that has just come into being: the conversation
            // is pointed at it for good, and the window hears which one.
            if (l.session.memory !== was) changed = true
          } catch (e) {
            reply = failed(e)
          }
          // A tool that asks something over the network answers later. Each
          // reply names the request it answers, so the engine takes it in any order.
          if (reply instanceof Promise) {
            const requestId = ev.requestId
            const answer = spec.control.mcp
            void reply.catch(failed).then((r) => {
              if (!child.stdin?.writable) return
              child.stdin.write(answer(requestId, r) + '\n')
            })
            break
          }
          child.stdin?.write(spec.control.mcp(ev.requestId, reply) + '\n')
          break
        }

        case 'mode':
          if (ev.mode) l.engineMode = ev.mode
          break

        case 'control_done':
          l.modeAsked.delete(ev.requestId ?? '')
          break

        case 'context_usage':
          if (ev.breakdown && writeBreakdown(session.id, ev.breakdown)) changed = true
          break

        case 'control_error': {
          const was = l.modeAsked.get(ev.requestId ?? '')
          if (was === undefined) break
          l.modeAsked.delete(ev.requestId!)
          // Only when nothing newer has been asked since: a later switch that
          // succeeded is the mode now, whatever became of this one.
          if (!l.modeAsked.size) l.mode = was
          append({
            type: 'agent.output',
            level: 'warn',
            actor,
            workspaceId,
            payload: { text: 'The mode did not change — ' + (ev.text || 'the engine refused it') + '. Still in ' + l.mode + '.' },
          })
          changed = true
          break
        }

        // §16 — kept on the live conversation until `end` writes the row: the
        // turn is not over, and a half-finished turn has no cost to record.
        case 'usage':
          if (ev.usage) l.usage = ev.usage
          break

        // Overwritten rather than accumulated: each call reports the whole
        // window it ran against, so the newest figure *is* the level.
        // Zero is no report: the engine's own messages — "You've hit your
        // limit", an API error — are assistant messages with an empty usage,
        // and no call was made for them. Taken as the level, they emptied it,
        // and `writeTurnUsage` then fell back to the turn's sum over every
        // call: 8.6M tokens against a 400k window, a meter at 100% on every
        // turn the limit cut short.
        case 'context':
          if (typeof ev.contextTokens === 'number' && ev.contextTokens > 0) {
            l.context = ev.contextTokens
            l.contextCached = ev.contextCached ?? 0
            if (ev.model) l.answering = ev.model
          }
          break

        // The level drops here and not on the next call: the next call may be
        // a day away, and the meter is read in the meantime.
        case 'compacted':
          l.context = ev.contextTokens ?? 0
          l.contextCached = 0
          // The summary may have dropped the opening: the next launch says it whole.
          l.handed = null
          append({
            type: 'agent.compacted',
            actor,
            workspaceId,
            payload: { before: ev.preTokens ?? 0, after: ev.contextTokens ?? 0, why: ev.auto ? 'limit' : 'asked' },
          })
          changed = true
          break

        case 'end': {
          // Here and not on `text`: a turn is a question answered, and the
          // engine writes many messages inside one. Counted on the text blocks,
          // a single question that worked for twenty minutes read as "35 turns"
          // in the same panel that said "end of turn 1" — and put the whole
          // conversation's cost over a denominator that was never turns.
          session.turns++
          if (l.usage) {
            writeTurnUsage(session.id, answeredBy(l.usage, l.answering), l.costSoFar, l.context, l.contextCached)
            l.costSoFar = l.usage.cumulativeCostUsd
            l.usage = null
          }
          session.denials = ev.denials ?? []
          if (session.denials.length) {
            append({
              type: 'agent.denied',
              level: 'warn',
              actor,
              workspaceId,
              payload: { tools: session.denials },
            })
          }
          // Before the turn closes: the running row is how it is found.
          if (l.anchor) writeTurnAnchor(session.id, l.anchor, session.engineSessionId)
          l.anchor = null
          // A streaming engine ends a *turn* here, not the process. Closing the
          // turn and letting the next one in is what the queue is waiting for.
          closeTurn(session.id, 'done')
          // §6 — a memory left over budget is tidied now, beside the work:
          // the next conversation that opens on it is handed the short one.
          if (session.memory !== MEMORY_OFF) memoryTidy.afterTurn(session)
          // §6 — what fills the window now, itemised. Answered from the
          // engine's own bookkeeping: no call to the model, nothing billed.
          if (spec.control?.contextUsage && child.stdin?.writable)
            child.stdin.write(spec.control.contextUsage(newId('ctx_')) + '\n')
          l.streamingId = null
          l.busy = false
          // Zero rather than left at the total: the window reads this as "how
          // far into the answer it is", and a turn that has landed is not part
          // way into anything. What it came to is on the turn's own row.
          l.doneTokens = 0
          l.msgTokens = 0
          agentBus.emit('progress', session.id, 0)
          session.status = 'idle'
          changed = true
          if (spec.streaming) {
            void flushQueue(l)
            // Only when nothing followed it in: a conversation being worked
            // through is not idle between two of its own turns.
            if (!l.busy) armIdleTimer(l)
          }
          break
        }

        default:
          break
      }
    }

    if (changed) {
      persist(session)
      agentBus.emit('changed')
    }
  }

  const onData = (chunk: Buffer) => {
    l.buffer += chunk.toString('utf8')
    const lines = l.buffer.split('\n')
    l.buffer = lines.pop() ?? ''
    for (const line of lines) if (line.trim()) handleLine(line)
  }

  child.stdout?.on('data', onData)
  child.stderr?.on('data', (c: Buffer) => {
    append({ type: 'agent.output', level: 'warn', actor, payload: { text: c.toString('utf8').slice(0, 2000) } })
  })

  // Once, whichever of the two arrives. A binary that cannot be started emits
  // `error` and never `close`: without this the conversation read "thinking"
  // for as long as the core lived, and `stop` had no process to signal.
  let ended = false
  const finish = (code: number | null) => {
    if (ended) return
    ended = true
    clearIdleTimer(l)
    live.delete(session.id)
    // Only a process that finished cleanly is known to have kept its opening.
    if (code === 0 && l.handed && session.engineSessionId) {
      handedOver.set(session.id, {
        ...l.handed,
        engineSession: session.engineSessionId,
        memory: l.memorySeen,
        own: l.memoryOwn,
        peers: l.peersSeen,
      })
    }
    session.status = code === 0 ? 'ended' : 'failed'
    session.endedAt = Date.now()
    persist(session)
    // Only a turn still open needs closing: a streaming conversation has been
    // closing its own on every `end`, and marking the last one failed because
    // the process was later shut down would be a lie about the work.
    closeTurn(session.id, code === 0 ? 'done' : 'failed')
    if (session.leaseId) leases.release(session.leaseId)
    append({
      type: 'agent.session_ended',
      level: code === 0 ? 'info' : 'error',
      actor,
      payload: { code, turns: session.turns, resumable: !!session.engineSessionId },
    })
    agentBus.emit('changed')
  }

  child.on('close', (code) => finish(code))
  child.on('error', (err: NodeJS.ErrnoException) => {
    // ENOENT is the one worth spelling out: an app opened from the Dock does
    // not inherit the shell's PATH, and "spawn claude ENOENT" says nothing
    // about where the binary was looked for.
    const text =
      err.code === 'ENOENT'
        ? spec.bin + ' was not found on the PATH the core runs with (' + (process.env.PATH ?? '') + ')'
        : spec.bin + ' could not be started: ' + err.message
    append({ type: 'agent.output', level: 'error', actor, workspaceId, payload: { text } })
    // `error` also covers a signal that could not be delivered to a process
    // that is still running; only one that never got a pid is over.
    if (child.pid === undefined) finish(null)
  })
}

/**
 * A turn the engine started by itself — see `WAKE_PROMPT`. No checkpoint: the
 * engine is already running, and a snapshot taken now could race its first
 * edit. An undo from the turn before still covers it.
 */
function wake(l: Live): void {
  clearIdleTimer(l)
  l.busy = true
  l.session.status = 'thinking'
  l.doneTokens = 0
  l.msgTokens = 0
  l.anchor = null
  openTurn(l.session.id, WAKE_PROMPT + l.woke.join('\n'))
  l.woke = []
  persist(l.session)
  agentBus.emit('changed')
}

/**
 * §6 — the next queued question, once the engine is free to read it.
 *
 * One at a time and in order: writing two turns into stdin at once would have
 * the engine answer them as a single muddled question, which is exactly the
 * failure a queue exists to prevent.
 */
async function flushQueue(l: Live): Promise<void> {
  if (l.busy || !l.queue.length) return
  clearIdleTimer(l)
  const { prompt, files, ultracode, opts } = l.queue.shift()!
  const encode = l.spec.encodeTurn
  if (!encode) return
  // Everything that decides whether another flush may start happens before the
  // first await: the busy flag is what a second `end` event reads, and it must
  // already be true by the time the snapshot is being taken.
  l.busy = true
  l.session.status = 'thinking'
  l.doneTokens = 0
  l.msgTokens = 0
  l.anchor = null
  const turnId = openTurn(l.session.id, prompt, files)
  persist(l.session)
  // The turn is on screen while its checkpoint is taken, rather than the
  // window sitting on the previous answer for the length of a snapshot.
  agentBus.emit('changed')
  const reason = prompt || attachments.summarise(files)
  // A repository on another machine: its remote tools wait for it, not the turn (`boot`).
  remoteTools.holdUntil(l.session.id, checkpointTurn(l.session, turnId, reason, 'far'))
  await checkpointTurn(l.session, turnId, reason, 'here')
  // Stopped while that was going on: its process is on its way out, and what
  // is written to it now has no reader.
  if (l.child.killed || !l.child.stdin?.writable) return
  const pick = pickFor(l.session, opts)
  writePick(turnId, pick)
  applyPick(l, pick)
  const command = commandIn(prompt)?.command.run === 'engine'
  const news = command ? '' : agentGit.takeNews(l.session.id) + memoryNews(l) + peersNews(l) + takeInbox(l.session.id)
  const segs = withUltracode(
    l.spec,
    withSkills(l.spec, attachments.turnSegments(news, commandPrompt(prompt), files), l.session, commandPrompt(prompt), files, command),
    ultracode && !command,
  )
  l.child.stdin?.write(encode(attachments.flatten(segs), segs) + '\n')
  agentBus.emit('changed')
}

/**
 * §6 — what other conversations wrote into the shared memory since this one
 * last looked, as the opening of its next turn. Only the new lines: the whole
 * file again would be the preamble twice in one context, every turn.
 *
 * Marked as read on the way out, so it is said once.
 */
function memoryNews(l: Live): string {
  const home = memory.homeOf(l.session)
  if (!home) return ''
  const now = memory.contentAt(home.file, home.kind)
  const news = memoryNewsText(home, l.memorySeen, now, l.memoryOwn)
  l.memorySeen = now
  return news
}

/** The lines added between two readings of a memory, minus the conversation's own. */
function memoryNewsText(home: memory.MemoryHome, then: string | null, now: string | null, own: Set<string>): string {
  if (now === then) return ''
  const added = memory.newSince(then, now, own)
  if (!added.length) return ''
  return [
    '# Memory — new since your last turn',
    'Written by other conversations on this ' + home.kind + ':',
    '',
    ...added.map((a) => '- ' + a),
    '',
    '---',
    '',
    '',
  ].join('\n')
}

/**
 * §7 — the other conversations working in this one's folders: every running
 * one, and — for a conversation that works Alongside — those that worked
 * alongside it in the last day and have since been let go. An idle process is
 * released after five minutes; the agent that wrote half the files in a folder
 * has not stopped mattering five minutes later.
 */
function peersFor(c: Conversation): peersTools.Peer[] {
  const DAY = 24 * 3600_000
  const seen = new Set<string>([c.id])
  const others: Conversation[] = []
  const overlaps = (x: Conversation) => c.paths.some((p) => covers(x, p))
  for (const l of live.values()) {
    if (seen.has(l.session.id) || !overlaps(l.session)) continue
    seen.add(l.session.id)
    others.push(l.session)
  }
  if (c.alongside) {
    const rows = getDb()
      .prepare(
        'SELECT id FROM agent_sessions WHERE alongside = 1 AND hidden_at IS NULL AND COALESCE(ended_at, started_at) > ? ORDER BY started_at DESC LIMIT 20',
      )
      .all(Date.now() - DAY) as { id: string }[]
    for (const r of rows) {
      if (seen.has(r.id)) continue
      const x = get(r.id)
      if (!x || !overlaps(x)) continue
      seen.add(x.id)
      others.push(x)
    }
  }
  const nameOf = (id: string) => {
    const w = getWorkspace(id)
    return w ? w.repoName || w.name : id
  }
  return others.map((x) => {
    const sharedIds = x.workspaceIds.filter((id) => c.workspaceIds.includes(id))
    const ids = sharedIds.length ? sharedIds : x.workspaceIds
    const many = ids.length > 1
    const files = [
      ...new Set(
        touchedBy(x.id)
          .filter((t) => ids.includes(t.workspaceId))
          .map((t) => (many ? nameOf(t.workspaceId) + '/' : '') + t.path),
      ),
    ]
    const l = live.get(x.id)
    return {
      id: x.id,
      ref: conversationRef(x.id),
      title: x.title || 'untitled',
      status: l ? (l.busy ? ('working' as const) : ('open' as const)) : ('stopped' as const),
      repositories: [...new Set(ids.map(nameOf))],
      files,
      lastMessage: x.lastMessage ? x.lastMessage.replace(/\s+/g, ' ').slice(0, 300) : null,
    }
  })
}
peersTools.provide(peersFor, tell)

/**
 * §6 — the person's calls that name the file just edited, said once each.
 *
 * Handed at the start, a call was still gone against mid-work (the memory
 * experiment, 27 Nov: "user's call: -edge, no stroke" with -line proposed). The
 * moment that matters is the edit to the file it is about, so that is when it
 * is said again. Matched on the file's name without its extension, as a whole
 * word in the call ("UnitRevenueChart"), never on names that say nothing alone.
 */
const VAGUE_STEMS = new Set(['index', 'main', 'types', 'utils', 'helpers', 'style', 'styles', 'readme', 'test', 'tests', 'config', 'constants'])

function callsRecalled(l: Live, tool: string, input: Record<string, unknown>): string {
  if (!EDIT_TOOLS.has(tool)) return ''
  const home = memory.homeOf(l.session)
  if (!home) return ''
  return recallCalls(memory.callsOf(memory.contentAt(home.file, home.kind)), l.recalled, input)
}

/** The reminder for one edited file, from the calls as written; `said` keeps each to once. */
export function recallCalls(calls: string[], said: Set<string>, input: Record<string, unknown>): string {
  const raw = String(input.file_path ?? input.notebook_path ?? '')
  const name = raw.split(/[\\/]/).pop() ?? ''
  const stem = name.replace(/\.[^.]+$/, '')
  if (stem.length < 4 || VAGUE_STEMS.has(stem.toLowerCase())) return ''
  const word = new RegExp('(^|[^A-Za-z0-9_-])' + stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^A-Za-z0-9_-]|$)')
  const hits = calls.filter((c) => word.test(c) && !said.has(c + '\0' + stem))
  if (!hits.length) return ''
  for (const c of hits) said.add(c + '\0' + stem)
  return [
    'Cockpit: you just edited ' + name + ". The person's calls on it:",
    ...hits.map((c) => '- ' + c),
    'Keep to them. If this edit goes against one, put that part back, or ask the person before going on.',
  ].join('\n')
}

const PEER_HOOK = 'cockpit_peer_mail'
const HOLD_HOOK = 'cockpit_hold_edit'
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

/**
 * §7 — a soft claim. An edit to a file another *running* conversation changed
 * since this one last wrote it is held once, with who and when, so the agent
 * looks before it writes over half of someone else's change. Asked again, it
 * goes through: the agent has been told, and the decision is its own.
 *
 * Nothing is claimed explicitly — what an agent changed is what it is working
 * on, and the touches already say that.
 */
export const HELD = 'Held by Cockpit: '

function heldEdit(l: Live, tool: string, input: Record<string, unknown>, toolUseId?: string): string {
  if (!EDIT_TOOLS.has(tool)) return ''
  const raw = String(input.file_path ?? input.notebook_path ?? '')
  if (!raw) return ''
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(l.session.paths[0] ?? '', raw)
  const far = farEdit(abs)
  if (far) return far
  const others = [...live.values()].filter((o) => o !== l && covers(o.session, abs))
  if (!others.length) return ''
  // The call being asked about was recorded as a touch when it arrived, a
  // moment before this hook: it is not a write that has happened.
  const before = (toolUseId && l.calls.get(toolUseId)?.at) || Date.now()
  const mine = lastTouch(l.session, abs, before)
  let by: { c: Conversation; at: number; busy: boolean } | null = null
  for (const o of others) {
    const at = lastTouch(o.session, abs)
    if (at && (!by || at > by.at)) by = { c: o.session, at, busy: o.busy }
  }
  if (!by || by.at <= Math.max(mine, l.held.get(abs) ?? 0)) return ''
  l.held.set(abs, Date.now())
  forgetTouch(l.session, abs, before)
  const ago = Math.max(1, Math.round((Date.now() - by.at) / 60_000))
  const rel = relative(l.session.paths[0] ?? '', abs) || abs
  return (
    HELD + '“' + by.c.title + '” (' + conversationRef(by.c.id) + ') changed ' + rel + ' ' + ago + ' min ago' +
    (by.busy ? ' and is working right now' : '') + '. ' +
    'If you have not read the file since, read it so you edit what is there now; do not undo its change. ' +
    'If your edit changes something it relies on, say so with mcp__cockpit__tell. Then make the edit again — it will go through.'
  )
}

/**
 * An edit into the folder that stands for a repository on another machine.
 * That folder is empty and only Cockpit's: a file written there looks made
 * and never reaches the server. Cockpit's own `.cockpit` there is left alone.
 */
function farEdit(abs: string): string {
  const at = remoteAt(abs)
  if (!at || at.rel === '.cockpit' || at.rel.startsWith('.cockpit/')) return ''
  return (
    'Refused by Cockpit: ' + abs + ' is not on ' + at.mount.repo.target + '. "' + at.mount.repo.name + '" is on that machine, and this folder only stands for it. ' +
    'Make the change there with mcp__cockpit__remote_edit or mcp__cockpit__remote_write, repo "' + at.mount.repo.name + '", path "' + (at.rel || '.') + '".'
  )
}

/**
 * §7 — for the Diff: which conversations changed each of these files (paths
 * relative to the workspace) since `since`. A touch is stored relative to the
 * workspace or to the conversation's working directory; both are tried.
 */
export function changedBy(workspaceId: string, paths: string[], since: number): Map<string, { id: string; title: string }[]> {
  const out = new Map<string, { id: string; title: string }[]>()
  const wsPath = getWorkspace(workspaceId)?.path
  if (!wsPath || !paths.length) return out
  const want = new Set(paths)
  const rows = getDb()
    .prepare(
      "SELECT DISTINCT session_id AS sid, path FROM touches WHERE workspace_id = ? AND actor = 'agent' AND session_id IS NOT NULL AND ts >= ?",
    )
    .all(workspaceId, since) as { sid: string; path: string }[]
  const convs = new Map<string, Conversation | null>()
  for (const r of rows) {
    if (!convs.has(r.sid)) convs.set(r.sid, get(r.sid))
    const c = convs.get(r.sid)
    if (!c) continue
    const bases = isAbsolute(r.path) ? [''] : [wsPath, c.paths[0]].filter((b): b is string => !!b)
    for (const b of bases) {
      const rel = relative(wsPath, resolve(b, r.path))
      if (!want.has(rel)) continue
      const list = out.get(rel) ?? []
      if (!list.some((x) => x.id === c.id)) list.push({ id: c.id, title: c.title || 'untitled' })
      out.set(rel, list)
      break
    }
  }
  return out
}

/** This conversation's touches of this file, by any reading of the stored path, newest first. */
function touchesOf(c: Conversation, abs: string): { rowid: number; ts: number }[] {
  const rows = getDb()
    .prepare("SELECT rowid, workspace_id AS ws, path, ts FROM touches WHERE session_id = ? AND actor = 'agent' ORDER BY ts DESC LIMIT 500")
    .all(c.id) as { rowid: number; ws: string; path: string; ts: number }[]
  return rows.filter((r) => {
    const bases = isAbsolute(r.path) ? [''] : [getWorkspace(r.ws)?.path, c.paths[0]].filter((b): b is string => !!b)
    return bases.some((b) => resolve(b, r.path) === abs)
  })
}

/** The last time this conversation changed this file, before `before`. */
function lastTouch(c: Conversation, abs: string, before = Infinity): number {
  return touchesOf(c, abs).find((r) => r.ts < before)?.ts ?? 0
}

/** A held edit changed nothing: the touch its call left is taken back, or the Diff would credit it. */
function forgetTouch(c: Conversation, abs: string, since: number): void {
  const del = getDb().prepare('DELETE FROM touches WHERE rowid = ?')
  for (const r of touchesOf(c, abs)) if (r.ts >= since) del.run(r.rowid)
}


/**
 * §7 — a message from one conversation to another in its folders. Kept until
 * read; never starts a turn. A working recipient reads it after its next tool
 * call (`hook`), any other at the top of its next turn (`takeInbox`).
 */
function tell(c: Conversation, to: string, text: string): { ok: boolean; text: string } {
  const peers = peersFor(c)
  const want = to.trim().toLowerCase()
  const p = peers.find((x) => x.ref.toLowerCase() === want) ?? peers.find((x) => x.title.toLowerCase() === want)
  if (!p)
    return {
      ok: false,
      text: peers.length
        ? 'No conversation “' + to + '” beside you. Send to one of: ' + peers.map((x) => x.ref + ' (“' + x.title + '”)').join(', ') + '.'
        : 'No other conversation is working in your folders.',
    }
  const since = c.history.at(-1)?.startedAt ?? c.startedAt
  const sent = getDb()
    .prepare('SELECT COUNT(*) AS n FROM peer_messages WHERE from_session = ? AND sent_at >= ?')
    .get(c.id, since) as { n: number }
  if (sent.n >= peersTools.PER_TURN)
    return { ok: false, text: 'Not sent: ' + peersTools.PER_TURN + ' messages this turn already. Finish your work and say the rest in your answer.' }
  // One unread at a time per pair: a second note before the first is read is
  // the first one, split in two.
  const waiting = getDb()
    .prepare('SELECT COUNT(*) AS n FROM peer_messages WHERE from_session = ? AND to_session = ? AND delivered_at IS NULL')
    .get(c.id, p.id) as { n: number }
  if (waiting.n)
    return {
      ok: false,
      text: 'Not sent: “' + p.title + '” has not read your last message yet. It will; do not add to it unless what it should do has changed since — and then the person can say so.',
    }
  const m: PeerMessage = {
    id: newId('pm_'),
    fromId: c.id,
    fromTitle: c.title || 'untitled',
    toId: p.id,
    toTitle: p.title,
    text,
    sentAt: Date.now(),
  }
  getDb()
    .prepare('INSERT INTO peer_messages (id, from_session, to_session, from_title, to_title, text, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(m.id, m.fromId, m.toId, m.fromTitle, m.toTitle, m.text, m.sentAt)
  const to_ = get(p.id)
  append({
    type: 'agent.peer_message',
    actor: { kind: 'agent', engine: to_?.engine ?? c.engine, sessionId: p.id },
    workspaceId: to_?.workspaceIds[0] ?? null,
    payload: m,
  })
  agentBus.emit('changed')
  return {
    ok: true,
    text:
      p.status === 'working'
        ? 'Sent. “' + p.title + '” is working; it reads this after its next step.'
        : 'Sent. “' + p.title + '” is not working right now; it reads this when the person next talks to it. Carry on without waiting for an answer.',
  }
}

function inboxOf(sessionId: string): PeerMessage[] {
  const rows = getDb()
    .prepare('SELECT * FROM peer_messages WHERE to_session = ? AND delivered_at IS NULL ORDER BY sent_at')
    .all(sessionId) as Record<string, unknown>[]
  return rows.map((r) => ({
    id: String(r.id),
    fromId: String(r.from_session),
    fromTitle: String(r.from_title),
    toId: String(r.to_session),
    toTitle: String(r.to_title),
    text: String(r.text),
    sentAt: Number(r.sent_at),
  }))
}

/** The waiting messages as the agent reads them, marked read on the way out. */
function takeInbox(sessionId: string): string {
  const msgs = inboxOf(sessionId)
  if (!msgs.length) return ''
  getDb()
    .prepare(`UPDATE peer_messages SET delivered_at = ? WHERE id IN (${msgs.map(() => '?').join(',')})`)
    .run(Date.now(), ...msgs.map((m) => m.id))
  return peersTools.mail(msgs.map((m) => ({ ref: conversationRef(m.fromId), title: m.fromTitle, text: m.text })))
}

function peersSignature(peers: peersTools.Peer[]): string {
  return peers.map((p) => p.ref).sort().join(',')
}

/**
 * §7 — who is working beside it, at the top of the next turn, but only when
 * that set has changed since it was last told: a conversation that joined, or
 * one that left. Said every turn, it would be a paragraph the agent learns to
 * skip; said on change, it is news.
 */
function peersNews(l: Live): string {
  if (!l.session.alongside) return ''
  const peers = peersFor(l.session)
  const sig = peersSignature(peers)
  if (sig === l.peersSeen) return ''
  l.peersSeen = sig
  if (!peers.length) return ''
  return peersTools.news(peers)
}

function relativeTo(root: string, p: string): string {
  const a = resolve(root)
  const b = resolve(p)
  return b.startsWith(a + '/') ? b.slice(a.length + 1) : b
}

/**
 * §6 — a conversation taken off the bench — for good, unless a memory names it.
 *
 * The line this draws is deliberate, and it is the one §16 needs: what leaves
 * is the **conversation** — the row in the list, its turns, its title. What
 * stays is everything that says what happened to the *code*: the journal
 * entries (§3.3, and the transcript is that journal filtered), the checkpoints
 * an undo is backed by, and the `touches` that tell a human-written line from
 * an agent-written one (§12). Deleting those would quietly reattribute code
 * nobody has read to a person, which is the one guard-rail this app exists to
 * keep.
 *
 * A running conversation is refused rather than killed: stopping it is a
 * separate decision with a separate button, and doing both behind one word is
 * how a mis-click ends a turn mid-write.
 */
export async function remove(
  sessionId: string,
  opts: { letGo?: boolean; hide?: boolean } = {},
): Promise<{ ok: true; kept: boolean } | { ok: false; reason: string }> {
  const l = live.get(sessionId)
  // `/clear` is the decision to let it go: an open conversation between turns
  // is released first. One mid-turn is still refused — that is a Stop.
  if (l && opts.letGo && l.session.status === 'idle') await release(l)
  await dropPauseSummary(sessionId)
  if (live.has(sessionId) || booting.has(sessionId)) {
    return { ok: false, reason: 'it is still running — stop it first' }
  }
  const s = get(sessionId)
  if (!s) return { ok: false, reason: 'no such conversation' }
  // Not live, but a lease outlives a crashed core: releasing it here is the
  // same repair `stop` does, and forgetting it would wedge the path forever
  // now that nothing points at the holder any more.
  if (s.leaseId) leases.release(s.leaseId)

  // §6 — a conversation with a memory is out of the list, not gone: the
  // memory's notes name the conversation they came from, and a note whose
  // source can no longer be opened is one nobody can check. It stays hidden
  // when that memory goes: only a person deletes a removed conversation.
  //
  // `hide` is `/clear`'s: the conversation goes to the removed list whatever
  // its memory, and can be opened or put back from there. Removed again from
  // that list, one no memory keeps goes for good.
  if (hasMemory(s) || (opts.hide && s.hiddenAt === null)) {
    if (s.hiddenAt === null) {
      getDb().prepare('UPDATE agent_sessions SET hidden_at = ? WHERE id = ?').run(Date.now(), sessionId)
    }
    agentBus.emit('changed')
    return { ok: true, kept: true }
  }
  erase(sessionId)
  return { ok: true, kept: false }
}

/** Gone for good: the row and its turns — never the journal, checkpoints or touches (see `remove`). */
function erase(sessionId: string): void {
  const d = getDb()
  d.transaction(() => {
    d.prepare('DELETE FROM agent_turns WHERE session_id = ?').run(sessionId)
    d.prepare('DELETE FROM agent_sessions WHERE id = ?').run(sessionId)
  })()
  // The turns that pointed at them are gone, so nothing can reach these files
  // any more. The journal and the checkpoints stay, as they always do — what
  // leaves is the conversation, and a screenshot is part of what was said.
  attachments.forgetSession(sessionId)
  agentBus.emit('changed')
}

/** The project a conversation belongs to, from where it ran — or, its checkouts gone, its scope. */
function projectOf(c: Conversation): string | null {
  const ws = c.workspaceIds.map((id) => getWorkspace(id)).find((w) => !!w)
  if (ws) return ws.projectId
  if (c.scope.kind === 'project') return c.scope.projectId
  if (c.scope.kind === 'topic') return getTopic(c.scope.topicId)?.projectId ?? null
  return null
}

/** Pointed at a memory that is there to be read — the ones the Memory tool lists. */
function hasMemory(c: Conversation): boolean {
  const projectId = projectOf(c)
  return !!projectId && memory.list(projectId).some((m) => m.id === c.memory)
}

/** What each of a memory's refs is shown as: the conversation's title, and whether it was removed. */
export function sourcesFor(projectId: string, content: string): Record<string, MemorySource> {
  const out: Record<string, MemorySource> = {}
  for (const m of content.matchAll(/,\s*([0-9A-Z]{8})\)_/g)) {
    const ref = m[1]!
    if (ref in out) continue
    const c = findByRef(projectId, ref)
    if (c) out[ref] = { title: c.title || 'untitled', removed: c.hiddenAt !== null }
  }
  return out
}

/** Removed but kept, most recently removed first. */
export function listHidden(): Conversation[] {
  const rows = getDb()
    .prepare('SELECT * FROM agent_sessions WHERE hidden_at IS NOT NULL ORDER BY hidden_at DESC LIMIT 200')
    .all() as Record<string, unknown>[]
  return rows.map(hydrate)
}

/** Back in the list: restored by hand, or picked up again with a new turn. */
export function restore(sessionId: string): void {
  const r = getDb().prepare('UPDATE agent_sessions SET hidden_at = NULL WHERE id = ? AND hidden_at IS NOT NULL').run(sessionId)
  if (r.changes) agentBus.emit('changed')
}

/**
 * A name a person typed, over whichever one the conversation had — the typed
 * prompt, or the few words drafted from it. A draft still on its way loses:
 * it only ever replaces the title it was asked to replace.
 */
export function rename(sessionId: string, title: string): { ok: true } | { ok: false; reason: string } {
  const name = title.replace(/\s+/g, ' ').trim().slice(0, 80).trimEnd()
  if (!name) return { ok: false, reason: 'A conversation needs a name.' }
  const c = live.get(sessionId)?.session ?? get(sessionId)
  if (!c) return { ok: false, reason: 'That conversation is gone.' }
  const was = c.title
  if (name === was) return { ok: true }
  getDb().prepare('UPDATE agent_sessions SET title = ? WHERE id = ?').run(name, sessionId)
  const l = live.get(sessionId)
  if (l) l.session.title = name
  namingIds.delete(sessionId)
  // §6 — a memory named after the conversation follows it, as it does when
  // the drafted name lands; one a person renamed is left alone.
  const projectId = projectOf(c)
  if (projectId) memory.retitle(projectId, c.memory, was, name)
  agentBus.emit('changed')
  return { ok: true }
}

/**
 * §6 — a conversation started with no memory is given one after all: asked
 * to `/memorize` or `/next`, the person has changed their mind. The memory
 * tools are fixed when the engine is launched, so a live process is let go
 * and the next turn relaunches it holding them.
 */
export async function giveMemory(
  sessionId: string,
  memoryId: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const l = live.get(sessionId)
  const c = l?.session ?? get(sessionId)
  if (!c) return { ok: false, reason: 'That conversation is gone.' }
  if (c.memory !== MEMORY_OFF) return { ok: true }
  if (l && (l.busy || l.queue.length)) return { ok: false, reason: 'it is still on a turn, let it finish first' }
  c.memory = memoryId
  if (l) {
    // No memory was ever in its context: the relaunch hands this one over
    // whole, and only it, since the docs and the map are already there.
    l.memorySeen = null
    await release(l)
    const record = handedOver.get(sessionId)
    if (record) record.home = memory.homeOf(c)?.file ?? null
  }
  getDb().prepare('UPDATE agent_sessions SET memory = ? WHERE id = ?').run(memoryId, sessionId)
  agentBus.emit('changed')
  return { ok: true }
}

/**
 * Where a person says a conversation stands, and why — set from its tab. A
 * mark with neither a kind nor a note is no mark at all.
 */
export function setMark(
  sessionId: string,
  input: { kind: ConversationMarkKind | null; note: string } | null,
): { ok: true; mark: ConversationMark | null } | { ok: false; reason: string } {
  const c = live.get(sessionId)?.session ?? get(sessionId)
  if (!c) return { ok: false, reason: 'That conversation is gone.' }
  const mark = cleanMark(input)
  getDb().prepare('UPDATE agent_sessions SET mark = ? WHERE id = ?').run(mark ? JSON.stringify(mark) : null, sessionId)
  const l = live.get(sessionId)
  if (l) l.session.mark = mark
  agentBus.emit('changed')
  return { ok: true, mark }
}

/**
 * Statuses taken out of Settings, taken off the conversations running now:
 * the stored ones were rewritten by `dropKinds`, these hold their own copy.
 */
export function forgetMarkKinds(ids: string[]): void {
  for (const l of live.values()) {
    const m = l.session.mark
    if (!m?.kind || !ids.includes(m.kind)) continue
    l.session.mark = m.note ? { ...m, kind: null } : null
  }
  agentBus.emit('changed')
}

/**
 * A turn a person sends picks the work back up: whatever the tab said about
 * it — on hold, to review, done — is no longer true.
 */
function clearMark(sessionId: string): void {
  const r = getDb().prepare('UPDATE agent_sessions SET mark = NULL WHERE id = ? AND mark IS NOT NULL').run(sessionId)
  const l = live.get(sessionId)
  if (l) l.session.mark = null
  if (r.changes) agentBus.emit('changed')
}

/**
 * The conversation a memory note is signed with — `conversationRef`, the tail
 * of its id — in this project, hidden or not. Null once it is gone for good.
 */
export function findByRef(projectId: string, ref: string): Conversation | null {
  if (!/^[0-9A-Z]{8}$/.test(ref)) return null
  const rows = getDb()
    .prepare("SELECT * FROM agent_sessions WHERE id LIKE '%' || ? ORDER BY started_at DESC")
    .all(ref) as Record<string, unknown>[]
  return rows.map(hydrate).find((c) => projectOf(c) === projectId) ?? null
}

export function stop(sessionId: string): void {
  const l = live.get(sessionId)
  if (l) {
    l.child.kill('SIGTERM')
    return
  }
  // Still on its way: ended now, and `boot` gives up at its next step rather
  // than start an engine for it. Not left to `boot` — a snapshot over SSH
  // could hold a Stop for as long as it takes.
  const b = booting.get(sessionId)
  if (b) {
    b.stopped = true
    booting.delete(sessionId)
    b.halt()
  }
  // By id, not out of `list()`: that is the newest hundred shown, and a
  // conversation resumed keeps the date it was started.
  const s = get(sessionId)
  // Neither live nor on its way and still saying it works: a launch that
  // never reached its engine. Stop is how it is ended, not a no-op.
  if (s && (b || s.status === 'starting' || s.status === 'thinking')) return abandon(s, null)
  // Not live: still release the lease so a crashed core does not wedge a path.
  if (s?.leaseId) leases.release(s.leaseId)
}

/** The name is written as the conversation's own Claude account, or the default one. */
function namingEnv(sessionId: string): Record<string, string> {
  const s = get(sessionId)
  return accounts.envFor('claude', s?.engine === 'claude' ? s.account : undefined)
}

/**
 * The account a conversation runs as from its next turn. The engine reads its
 * sign-in once, at launch, so an idle process is let go and the next turn
 * resumes as the other account: the transcript is shared between accounts
 * (accounts.ts), and `--resume` finds it. Refused mid-turn, when letting go
 * would cut the answer off.
 */
export async function setAccount(sessionId: string, accountId: string | null): Promise<{ ok: true } | { ok: false; reason: string }> {
  const s = get(sessionId)
  if (!s) return { ok: false, reason: 'unknown session: ' + sessionId }
  const next = accounts.validAgentAccount(s.engine, accountId)
  if (next === false) return { ok: false, reason: 'That account does not run ' + s.engine + '.' }
  if (next === s.account) return { ok: true }
  await dropPauseSummary(sessionId)
  // Its engine is being started as the account it has: changed now, the
  // process would run as one and the conversation say the other.
  if (booting.has(sessionId)) return { ok: false, reason: 'It is still starting. Change the account once it is done.' }
  const l = live.get(sessionId)
  // A process already on its way out takes no more turns, so it is not
  // working whatever it last said: only the account changes.
  if (l && !l.leaving && (l.busy || l.queue.length || l.tasks.size || l.session.status === 'starting')) {
    return { ok: false, reason: 'It is still working. Change the account once it is done.' }
  }
  if (l) {
    l.session.account = next
    persist(l.session)
    // Shown at once rather than once the old process has gone: a turn sent
    // meanwhile waits for it (`settled`) and starts as this account.
    const gone = release(l)
    agentBus.emit('changed')
    await gone
  } else {
    getDb().prepare('UPDATE agent_sessions SET account = ? WHERE id = ?').run(next, sessionId)
  }
  agentBus.emit('changed')
  return { ok: true }
}

/**
 * §6 — the process let go, and the wait until it has gone.
 *
 * Closing stdin is how a streaming engine is asked to finish; the lease and
 * the row are settled by its own `close`. Signalled only if it has not gone
 * in a few seconds, and never waited on for longer than that.
 */
function release(l: Live, kill = true): Promise<void> {
  // Asked twice (an account picked twice in a row), it is the same leaving.
  if (l.leaving) return l.leaving
  l.leaving = new Promise((done) => {
    const term = kill ? setTimeout(() => l.child.kill('SIGTERM'), 4000) : null
    const give = setTimeout(done, 8000)
    l.child.once('close', () => {
      if (term) clearTimeout(term)
      clearTimeout(give)
      done()
    })
    clearIdleTimer(l)
    l.child.stdin?.end()
  })
  return l.leaving
}

/**
 * §16 — back to before a turn was asked, or forward again to where the last
 * undo left off.
 *
 * Two things go back, and they go back together: the files, from the snapshot
 * taken before the turn could write, and the conversation — the turn and
 * everything after it leave the thread, and the engine is resumed at the last
 * message before them, so it does not remember what the thread no longer
 * shows. A thread that only pretended to forget would be the window lying
 * about what the agent is working from.
 *
 * A turn that changed no file is still worth undoing for the second half
 * alone: taking back a question is most of what "undo" means in a
 * conversation.
 *
 * The live process holds the whole conversation in memory, so it is let go
 * first; the next turn relaunches at the right point. Refused while a turn is
 * in flight, for the same reason the buttons are not drawn then.
 */
export async function undo(
  sessionId: string,
  turnId: string,
  redo: boolean,
): Promise<{ ok: boolean; detail: string }> {
  const s = get(sessionId)
  if (!s) return { ok: false, detail: 'no such conversation' }
  const l = live.get(sessionId)
  if (booting.has(sessionId) || (l && (l.busy || l.queue.length)))
    return { ok: false, detail: 'a turn is still running — stop it first' }
  const t = s.history.find((x) => x.id === turnId)
  if (!t) return { ok: false, detail: 'no such turn' }
  if (redo ? !t.redoable : t.undoneBy || (!t.restorable && !t.forgettable))
    return { ok: false, detail: redo ? 'there is nothing to bring back' : 'that turn cannot be undone' }

  if (!redo && t.forgettable && l) await release(l)
  await dropPauseSummary(sessionId)

  // The files first: they are the half that can fail, and a conversation
  // taken back over files that stayed put would be two different states.
  // A turn copied in by a Fork moves only what this conversation changed
  // itself — see `filesTurn`.
  const own = filesTurn(sessionId, turnId, redo)
  const snapshot = own ? (redo ? 'redo_' + own : own) : null
  let files = 0
  let workspaces = 0
  let failures: string[] = []
  let leftAlone: string[] = []
  if (own && snapshot && checkpoints.has(sessionId, snapshot)) {
    const paths = checkpoints.pathsOf(sessionId, snapshot)
    for (const p of paths) undoWriting.set(p, Infinity)
    try {
      const r = await checkpoints.revert(sessionId, snapshot, redo ? 'redo of a turn' : 'undo of a turn', undoLimit(sessionId, own, redo))
      if (!r.ok) return { ok: false, detail: r.detail }
      ;({ files, workspaces, failures, leftAlone } = r)
    } finally {
      // The watcher hears about a write a moment after it lands.
      for (const p of paths) undoWriting.set(p, Date.now() + UNDO_ECHO_MS)
    }
  }

  let turns = 0
  if (t.forgettable) {
    const d = getDb()
    turns = redo
      ? d.prepare('UPDATE agent_turns SET undone_by = NULL, undone_at = NULL WHERE session_id = ? AND undone_by = ?').run(sessionId, turnId)
          .changes
      : d
          .prepare(
            'UPDATE agent_turns SET undone_by = ?, undone_at = ? WHERE session_id = ? AND seq >= ? AND undone_by IS NULL',
          )
          .run(turnId, Date.now(), sessionId, t.seq).changes
  }

  append({
    type: 'agent.reverted',
    level: failures.length ? 'warn' : 'info',
    actor: { kind: 'agent', sessionId, engine: '' },
    workspaceId: s.workspaceIds[0] ?? null,
    // Which direction it went, and whether the conversation went with it.
    // The window draws a files-only undo as a line in the thread; one that
    // took turns away is drawn by the turns being gone.
    payload: { turnId, redo, files, workspaces, failures, turns, conversation: t.forgettable, leftAlone },
  })
  agentBus.emit('changed')

  const what = [
    ...(turns ? [turns + (turns === 1 ? ' turn' : ' turns')] : []),
    ...(files ? [files + (files === 1 ? ' file' : ' files')] : []),
  ]
  let detail = (redo ? 'brought back' : 'undone') + (what.length ? ' — ' + what.join(', ') : '')
  if (leftAlone.length)
    detail +=
      ' — left ' + (leftAlone.length === 1 ? leftAlone[0] : leftAlone.length + ' files') +
      ' as ' + (leftAlone.length === 1 ? 'it is' : 'they are') + ': another conversation here changed ' +
      (leftAlone.length === 1 ? 'it' : 'them') + ' since'
  return { ok: true, detail: failures.length ? detail + ' — ' + failures.join('; ') : detail }
}

/**
 * §16 — whose snapshot an undo from this turn puts the files back to.
 *
 * The turn's own, as a rule. A turn copied in by a Fork has none: what it did
 * to the files happened in the conversation it was copied from, and is not
 * this one's to take back. Undoing from there still takes away the fork's own
 * turns after it, so the files go back to before the first of those — the
 * tree as it stood when the fork started working. Null when there is nothing
 * of the fork's own to put back.
 */
export function filesTurn(sessionId: string, turnId: string, redo: boolean): string | null {
  const d = getDb()
  const t = d.prepare('SELECT seq, branched FROM agent_turns WHERE session_id = ? AND id = ?').get(sessionId, turnId) as
    | { seq: number; branched: number }
    | undefined
  if (!t) return null
  if (!t.branched) return turnId
  const first = (
    redo
      ? d
          .prepare('SELECT id FROM agent_turns WHERE session_id = ? AND undone_by = ? AND branched = 0 ORDER BY seq ASC LIMIT 1')
          .get(sessionId, turnId)
      : d
          .prepare(
            'SELECT id FROM agent_turns WHERE session_id = ? AND seq > ? AND undone_by IS NULL AND branched = 0 ORDER BY seq ASC LIMIT 1',
          )
          .get(sessionId, t.seq)
  ) as { id: string } | undefined
  return first?.id ?? null
}

/* ── §16, the Fork ─────────────────────────────────────────────────────── */

/**
 * §16 — a new conversation holding this one up to and including a turn, which
 * carries on by itself. The original is left exactly as it was.
 *
 * Three things make it a conversation and not a picture of one:
 *
 *   - the turns are copied, so the thread lists them, Undo can take them back,
 *     and the context meter reads the last one's level. Their files are not:
 *     a copied turn has no snapshot, and undoing there moves the conversation
 *     only (`filesTurn`). Their cost is not either — it was paid once;
 *   - the messages are not copied. The journal is never a second copy of
 *     itself: the fork reads the original's events up to the cut (`transcript`);
 *   - the engine forks at the turn's last message on the fork's first launch
 *     (`--fork-session`), so the agent remembers exactly what the thread shows
 *     and nothing the original said after.
 *
 * The attachments are copied, so removing the original does not take the
 * fork's pictures with it.
 */
export async function fork(
  sessionId: string,
  turnId: string,
): Promise<{ ok: true; sessionId: string } | { ok: false; reason: string }> {
  const d = getDb()
  const s = get(sessionId)
  if (!s) return { ok: false, reason: 'no such conversation' }
  const t = s.history.find((x) => x.id === turnId)
  if (!t) return { ok: false, reason: 'no such turn' }
  if (t.status === 'running') return { ok: false, reason: 'that turn is still running' }
  if (!t.forkable) return { ok: false, reason: 'the engine cannot be picked up at that turn' }
  const at = d.prepare('SELECT engine_anchor, anchor_session FROM agent_turns WHERE id = ?').get(turnId) as {
    engine_anchor: string
    anchor_session: string
  }

  const id = newId('agent_')
  const now = Date.now()
  // Where the forked turn's messages end: where the next turn began, or now.
  const next = d.prepare('SELECT MIN(started_at) AS n FROM agent_turns WHERE session_id = ? AND seq > ?').get(sessionId, t.seq) as {
    n: number | null
  }
  const cut = next.n ?? now

  const copy: Conversation = {
    ...s,
    id,
    status: 'ended',
    startedAt: now,
    endedAt: now,
    turns: s.history.filter((x) => x.seq <= t.seq).length,
    leaseId: null,
    lastMessage: null,
    engineSessionId: null,
    resumable: true,
    prompt: t.prompt,
    title: (s.title || t.prompt).slice(0, 190) + ' (fork)',
    history: [],
    denials: [],
    queued: [],
    pending: [],
    background: [],
    naming: false,
    hiddenAt: null,
  }

  const cols = (d.prepare('PRAGMA table_info(agent_turns)').all() as { name: string }[]).map((c) => c.name)
  const rows = d.prepare('SELECT * FROM agent_turns WHERE session_id = ? AND seq <= ? ORDER BY seq ASC').all(sessionId, t.seq) as Record<
    string,
    unknown
  >[]
  const ids = new Map(rows.map((r) => [String(r.id), newId('turn_')]))
  const insert = d.prepare(
    'INSERT INTO agent_turns (' + cols.join(', ') + ') VALUES (' + cols.map(() => '?').join(', ') + ')',
  )
  d.transaction(() => {
    persist(copy)
    d.prepare('UPDATE agent_sessions SET forked_from = ?, forked_cut = ?, fork_engine = ?, fork_at = ? WHERE id = ?').run(
      sessionId,
      cut,
      at.anchor_session,
      at.engine_anchor,
      id,
    )
    for (const r of rows) {
      const row: Record<string, unknown> = {
        ...r,
        id: ids.get(String(r.id)),
        session_id: id,
        undone_by: r.undone_by == null ? null : (ids.get(String(r.undone_by)) ?? String(r.undone_by)),
        attachments: JSON.stringify(copyAttachments(attachmentsOf(r), sessionId, id)),
        cost_usd: 0,
        branched: 1,
      }
      insert.run(...cols.map((c) => row[c] ?? null))
    }
  })()

  // An open, idle original holds the folder's lock and would make the fork's
  // first turn ask to work alongside it. It is let go instead — its next turn
  // picks it back up, exactly as after an undo. One still answering keeps it.
  const l = live.get(sessionId)
  if (l && !l.busy && !l.queue.length) await release(l)

  append({
    type: 'agent.forked',
    actor: { kind: 'agent', engine: s.engine, sessionId: id },
    workspaceId: s.workspaceIds[0] ?? null,
    payload: { from: sessionId, turnId, turns: rows.length },
  })
  agentBus.emit('changed')
  return { ok: true, sessionId: id }
}

/** The attachments of a copied turn, as files of the fork's own. */
function copyAttachments(files: Attachment[], from: string, to: string): Attachment[] {
  const root = attachments.attachmentsRoot()
  const src = join(root, from) + sep
  return files.map((a) => {
    if (!a.path.startsWith(src)) return a
    const path = join(root, to, a.path.slice(src.length))
    try {
      mkdirSync(dirname(path), { recursive: true })
      copyFileSync(a.path, path)
      return { ...a, path }
    } catch {
      return a
    }
  })
}

/** §16 — the fork a conversation's first launch still has to make, if any. */
function pendingFork(sessionId: string): { engine: string; at: string } | null {
  const r = getDb().prepare('SELECT fork_engine, fork_at FROM agent_sessions WHERE id = ?').get(sessionId) as
    | { fork_engine: string | null; fork_at: string | null }
    | undefined
  return r?.fork_engine && r.fork_at ? { engine: r.fork_engine, at: r.fork_at } : null
}

function clearFork(sessionId: string): void {
  getDb().prepare('UPDATE agent_sessions SET fork_engine = NULL, fork_at = NULL WHERE id = ?').run(sessionId)
}

/**
 * §16 — the engine has forked and announced the fork's own session. The
 * copied turns' anchors name messages the fork kept under the same ids, so
 * they now belong to it; an undo inside the fork resumes there.
 */
function adoptFork(sessionId: string, from: string, eid: string): void {
  const d = getDb()
  d.transaction(() => {
    d.prepare('UPDATE agent_turns SET anchor_session = ? WHERE session_id = ? AND anchor_session = ?').run(eid, sessionId, from)
    clearFork(sessionId)
  })()
}

/**
 * §3.3 — a conversation's transcript: the journal filtered by it, and for a
 * fork, what the conversation it came from said up to the cut, read as its
 * own. The journal is never copied; this is where the two are put together.
 */
export function transcript(sessionId: string, depth = 0): CockpitEvent[] {
  const own = forSession(sessionId)
  const r = getDb().prepare('SELECT forked_from, forked_cut FROM agent_sessions WHERE id = ?').get(sessionId) as
    | { forked_from: string | null; forked_cut: number | null }
    | undefined
  if (!r?.forked_from || r.forked_cut == null || depth > 16) return own
  const cut = r.forked_cut
  const before = transcript(r.forked_from, depth + 1)
    .filter((e) => e.ts < cut)
    .map((e) => (e.actor.kind === 'agent' ? { ...e, actor: { ...e.actor, sessionId } } : e))
  return [...before, ...own]
}

/**
 * The folders an Undo is writing into right now, or until when its echo may
 * still arrive. The watcher hears about a file a moment after it is written,
 * and a revert's writes are nobody's edit.
 */
const undoWriting = new Map<string, number>()
const UNDO_ECHO_MS = 3000

export function writtenByUndo(file: string): boolean {
  const now = Date.now()
  for (const [root, until] of undoWriting) {
    if (until < now) {
      undoWriting.delete(root)
      continue
    }
    if (file === root || file.startsWith(root + '/')) return true
  }
  return false
}

/**
 * §16 — which files an Undo may put back, once a folder has been worked in by
 * more than one conversation.
 *
 * Alone in a folder, a conversation's Undo puts back the whole tree as it
 * stood before the turn — including files changed through Bash, which no tool
 * call names. That is the default and it stays the default.
 *
 * Alongside another conversation, the same tree also holds that agent's work
 * as it stood then, and putting it back would erase everything it wrote since.
 * So the Undo narrows to the files this conversation is known to have changed
 * since the turn, minus any that someone else — another agent, a person, or a
 * change nobody can name — has touched since. What is left out is said.
 *
 * A redo is measured the same way: this conversation's files since the turn
 * it is bringing back, minus whatever others touched since the undo.
 */
export function undoLimit(sessionId: string, turnId: string, redo: boolean): checkpoints.RevertLimit {
  const cwdOf = new Map<string, string | null>()
  const cwd = (id: string | null): string | null => {
    if (!id) return null
    if (!cwdOf.has(id)) cwdOf.set(id, get(id)?.paths[0] ?? null)
    return cwdOf.get(id)!
  }
  return (cp) => {
    const othersSince = cp.createdAt
    const ownSince = redo ? (checkpoints.takenAt(sessionId, turnId, cp.workspaceId) ?? cp.createdAt) : cp.createdAt
    const rows = getDb()
      .prepare('SELECT path, actor, session_id AS sessionId, ts FROM touches WHERE workspace_id = ? AND ts >= ?')
      .all(cp.workspaceId, Math.min(ownSince, othersSince)) as {
      path: string
      actor: string
      sessionId: string | null
      ts: number
    }[]
    const isMine = (r: (typeof rows)[number]) => r.actor === 'agent' && r.sessionId === sessionId
    const shared =
      rows.some((r) => r.ts >= othersSince && r.actor === 'agent' && r.sessionId !== sessionId) ||
      liveSessions().some((c) => c.id !== sessionId && covers(c, cp.path))
    if (!shared) return null

    const wsPath = getWorkspace(cp.workspaceId)?.path ?? cp.path
    // A touch is stored relative to the workspace (the watcher) or to the
    // conversation's working directory (a tool call), and the row does not say
    // which. Both readings are tried: one that names nothing that moved is
    // harmless, because only files that moved are ever put back.
    const under = (r: (typeof rows)[number]): string[] => {
      const bases = isAbsolute(r.path) ? [''] : [wsPath, cwd(r.sessionId)].filter((b): b is string => !!b)
      const out: string[] = []
      for (const b of bases) {
        const rel = relative(cp.path, b ? resolve(b, r.path) : r.path)
        if (rel && !rel.startsWith('..') && !isAbsolute(rel)) out.push(rel)
      }
      return out
    }
    const own = new Set<string>()
    const others = new Set<string>()
    for (const r of rows) {
      if (isMine(r)) {
        if (r.ts >= ownSince) for (const p of under(r)) own.add(p)
      } else if (r.ts >= othersSince) for (const p of under(r)) others.add(p)
    }
    for (const p of others) own.delete(p)
    return own
  }
}

/**
 * §6 — another turn in a conversation that is already open.
 *
 * A streaming engine holds its stdin for the life of the conversation, so this
 * is a line written into a running process rather than a new one spawned. Said
 * while it is still working, the turn is *queued*: that is the normal way to
 * work, and refusing it is what forced the composer to grey itself out between
 * question and answer.
 *
 * A one-shot engine has nothing to write into and says so, pointing at the
 * `agent.resume` that does work for it.
 */
export async function send(
  sessionId: string,
  prompt: string,
  incoming: AttachmentInput[] = [],
  /**
   * What the composer is set to now, for this turn: the model and effort are
   * settled as it goes in (`pickFor`), Ultracode is a word in it.
   */
  opts?: EngineOptions,
): Promise<{ ok: true; queued: boolean } | { ok: false; reason: string }> {
  const l = live.get(sessionId)
  if (!l || l.leaving) return { ok: false, reason: 'no such live session — resume it instead' }
  if (!l.spec.streaming || !l.spec.encodeTurn) {
    return {
      ok: false,
      reason:
        l.session.engine +
        ' runs one-shot and does not read stdin; wait for it to finish and resume the conversation',
    }
  }
  const text = prompt.trim()
  // A screenshot with nothing typed is something to say. What is refused is an
  // empty turn — no words and no files — which the engine would answer anyway.
  if (!text && !incoming.length) return { ok: false, reason: 'nothing to say' }

  let files: Attachment[]
  try {
    files = attachments.saveAttachments(sessionId, incoming)
  } catch (e) {
    return { ok: false, reason: (e as Error).message }
  }

  const ultracode = opts ? opts.effort === ULTRACODE : l.ultracode
  if (opts) switchMode(l, modeOf(opts))
  clearMark(sessionId)
  if (l.busy) {
    l.queue.push({ prompt: text, files, ultracode, opts })
    agentBus.emit('changed')
    return { ok: true, queued: true }
  }
  clearIdleTimer(l)
  l.queue.push({ prompt: text, files, ultracode, opts })
  // Not awaited: the turn is open (and busy) before flushQueue's first await,
  // and what follows is the checkpoint, which the engine waits for and the
  // window does not. Awaited, the box held the words for as long as a
  // snapshot of every repository took, as though they had not been sent.
  flushQueue(l).catch((e) => {
    process.stderr.write('[cockpit-core] a turn did not go in: ' + String(e) + '\n')
  })
  return { ok: true, queued: false }
}

/**
 * The mode is the one launch setting a running process can take: said, it
 * applies from the engine's next decision on — the rest of a turn in flight
 * included — rather than waiting for the next launch.
 */
function switchMode(l: Live, mode: PermissionMode): void {
  if (mode === l.mode || !l.spec.control) return
  const requestId = newId('mode_')
  l.modeAsked.set(requestId, l.mode)
  l.child.stdin?.write(l.spec.control.setMode(requestId, mode) + '\n')
  l.mode = mode
  // What was asked for stands until the engine says otherwise.
  l.engineMode = null
}

/**
 * Settings → Context limit, changed while conversations are running: each
 * running process takes it from its next call on, rather than at the next
 * launch, which for a conversation in steady use may be hours away.
 */
export function applyContextLimit(limit: number | null): void {
  for (const l of live.values()) {
    if (l.spec.id !== 'claude' || !l.spec.control?.applySettings || l.contextLimit === limit) continue
    l.child.stdin?.write(l.spec.control.applySettings(newId('limit_'), { autoCompactWindow: limit }) + '\n')
    l.contextLimit = limit
  }
}

/* ── §6 — a conversation left alone, summarised before its cache expires ──
 *
 * The engine keeps a context cached for an hour. Picked up later than that,
 * all of it is written again at twenty times the price of reading it. So a
 * large one is compacted shortly before the hour, while it can still be read
 * cheaply, and whoever comes back starts from the summary.
 *
 * Not a turn: nobody asked, nothing is edited, so there is no question in the
 * thread, no lease on the folder and no snapshot. A process of its own runs
 * `/compact` on the conversation and goes. Anything said meanwhile wins:
 * the summary is dropped, and the transcript is as it was.
 */

/** Late enough that most pauses are over, early enough to be done within the hour. */
const PAUSE_MS = 50 * 60_000
const PAUSE_END_MS = 56 * 60_000
/** Longer than any summary measured; past it, something is stuck. */
const SUMMARY_MS = 5 * 60_000

interface PauseSummary {
  stopped: boolean
  child: ChildProcess | null
  gone: Promise<void>
}
const pauseSummaries = new Map<string, PauseSummary>()
/** The turn each conversation was last tried after: a failure is not repeated every minute. */
const pauseTried = new Map<string, string>()

async function dropPauseSummary(sessionId: string): Promise<void> {
  const s = pauseSummaries.get(sessionId)
  if (!s) return
  s.stopped = true
  s.child?.kill('SIGTERM')
  await s.gone
}

let sweeping = false

/** One pass over what has been left alone. `allowOf` is the project's own tool set, part of the cache's key. */
export async function compactPaused(allowOf: (c: Conversation) => string[] | undefined): Promise<void> {
  const limit = loadConfig().pauseLimit
  if (sweeping || limit === null) return
  sweeping = true
  try {
    const now = Date.now()
    const rows = getDb()
      .prepare(
        `SELECT s.id AS id, t.id AS turn FROM agent_sessions s
           JOIN agent_turns t ON t.session_id = s.id AND t.seq = (SELECT MAX(seq) FROM agent_turns WHERE session_id = s.id)
          WHERE s.engine = 'claude' AND s.hidden_at IS NULL AND s.engine_session_id IS NOT NULL
            AND t.status = 'done' AND t.undone_by IS NULL AND t.context_tokens >= ?
            AND t.ended_at BETWEEN ? AND ?`,
      )
      .all(limit, now - PAUSE_END_MS, now - PAUSE_MS) as { id: string; turn: string }[]
    for (const r of rows) {
      const c = get(r.id)
      // Marked done, it is not expected back, and its summary would be paid for nothing.
      if (!c || c.mark?.kind === 'done' || pauseTried.get(r.id) === r.turn) continue
      if (live.has(r.id) || booting.has(r.id) || pauseSummaries.has(r.id)) continue
      pauseTried.set(r.id, r.turn)
      await summarisePaused(c, allowOf(c))
    }
  } finally {
    sweeping = false
  }
}

function summarisePaused(session: Conversation, allow: string[] | undefined): Promise<void> {
  const s: PauseSummary = { stopped: false, child: null, gone: Promise.resolve() }
  pauseSummaries.set(session.id, s)
  s.gone = writePauseSummary(session, allow, s)
    .catch((e) => {
      process.stderr.write('[cockpit-core] a pause summary failed: ' + String(e) + '\n')
    })
    .finally(() => pauseSummaries.delete(session.id))
  return s.gone
}

async function writePauseSummary(session: Conversation, allow: string[] | undefined, s: PauseSummary): Promise<void> {
  const spec = claudeEngine
  const control = spec.control!
  const engineId = session.engineSessionId!
  const here = session.paths.filter((p) => !remote.isRemote(p))
  const cwd = here[0] ?? session.paths[0]!
  const remoteRules = await remoteTools.rules(session).catch(() => '')
  if (s.stopped) return
  // As the last turn ran: another model reads none of its cache.
  const last = getDb()
    .prepare("SELECT id, model, pick FROM agent_turns WHERE session_id = ? AND undone_by IS NULL ORDER BY seq DESC LIMIT 1")
    .get(session.id) as { id: string; model: string; pick: string | null } | undefined
  if (!last) return
  const pick = readPick(last.pick)
  const projectId = session.workspaceIds.map((id) => getWorkspace(id)?.projectId).find(Boolean)
  const ctx = launchContext(
    session,
    docs.docsFor(projectId ?? null, session.choice),
    remoteRules,
    allow,
    { model: pick?.model || last.model, effort: pick?.effort ?? '' },
    'acceptEdits',
  )
  const costBefore = restoredCost(cwd, engineId)
  const child = spawn(spec.bin, spec.buildResumeArgs('', engineId, ctx), {
    cwd,
    env: engineEnv('claude', session.account),
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  s.child = child
  const say = (line: string): void => {
    if (child.stdin?.writable) child.stdin.write(line + '\n')
  }
  let before = 0
  let after = 0
  let done = false
  let cost = 0
  let breakdown: ContextBreakdown | null = null

  const on = (ev: NormalizedEvent): void => {
    const requestId = ev.requestId ?? ''
    switch (ev.kind) {
      case 'mcp': {
        const id = (ev.message as { id?: unknown } | undefined)?.id
        const failed = (e: unknown) => ({ jsonrpc: '2.0', id, error: { code: -32603, message: (e as Error).message } })
        if (ev.server !== memoryTools.SERVER) return say(control.unsupported(requestId))
        // Only ever asked for the list of tools: a summary calls none.
        void Promise.resolve()
          .then(() => memoryTools.handle(session, new Set(), ev.message as never))
          .catch(failed)
          .then((r) => say(control.mcp!(requestId, r)))
        return
      }
      case 'permission':
        return say(control.answer(requestId, false, ev.input ?? {}, 'Only a summary is being written.'))
      case 'hook':
        return say(control.hook!(requestId, ''))
      case 'control':
        return say(control.unsupported(requestId))
      case 'compacted':
        done = true
        before = ev.preTokens ?? 0
        after = ev.contextTokens ?? 0
        return
      case 'usage':
        cost = Math.max(0, (ev.usage?.cumulativeCostUsd ?? 0) - costBefore)
        return
      case 'end':
        if (done) say(control.contextUsage!(newId('ctx_')))
        else child.stdin?.end()
        return
      case 'context_usage':
        breakdown = ev.breakdown ?? null
        child.stdin?.end()
        return
    }
  }

  await new Promise<void>((over) => {
    const stuck = setTimeout(() => child.kill('SIGTERM'), SUMMARY_MS)
    let buffer = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) if (line.trim()) for (const ev of spec.parse(line)) on(ev)
    })
    const finish = (): void => {
      clearTimeout(stuck)
      over()
    }
    child.stdin?.on('error', () => {})
    child.on('close', finish)
    child.on('error', finish)
    say(control.open(true))
    say(spec.encodeTurn!('/compact', []))
  })
  // Given up or failed before the summary was written: nothing has changed.
  if (!done) return

  // What it opened with may have been summarised away: the next launch says it whole.
  handedOver.delete(session.id)
  // On the turn it followed: that is where the meter reads the level, and the
  // money was spent on this conversation.
  const level = (breakdown as ContextBreakdown | null)?.total || after
  getDb()
    .prepare('UPDATE agent_turns SET context_tokens = ?, context_cached = 0, cost_usd = cost_usd + ? WHERE id = ?')
    .run(level, cost, last.id)
  if (breakdown) writeBreakdown(session.id, breakdown)
  append({
    type: 'agent.compacted',
    actor: { kind: 'agent', engine: session.engine, sessionId: session.id },
    workspaceId: session.workspaceIds[0] ?? null,
    payload: { before, after: level, why: 'pause', costUsd: cost },
  })
  agentBus.emit('changed')
}

/** §6 — every summary of a conversation, the one it works from now marked. */
export async function compactions(sessionId: string): Promise<ConversationCompaction[]> {
  const c = get(sessionId)
  if (!c || c.engine !== 'claude') return []
  const forking = pendingFork(sessionId)
  const source = forking?.engine ?? c.engineSessionId
  if (!source) return []
  const at = resumePoint(sessionId, source)
  if (at === null) return []
  const cwd = c.paths.find((p) => !remote.isRemote(p)) ?? c.paths[0]!
  return compactionsIn(cwd, source, at ?? forking?.at)
}

/**
 * The composer's mode, picked while a conversation is open. Nothing to do for
 * a conversation with no process: its next launch reads the composer.
 */
export function setMode(sessionId: string, mode: PermissionMode): { ok: true } {
  const l = live.get(sessionId)
  if (l) switchMode(l, mode)
  // On its way: the engine is started in it. `boot` reads this once its
  // waits are over, and nothing between that read and the process existing
  // awaits, so a mode said after it finds the process instead.
  else {
    const b = booting.get(sessionId)
    if (b && !b.stopped) b.mode = mode
  }
  return { ok: true }
}

/**
 * What the agent is told when its question is skipped. Not a refusal of the
 * work: the person declined to choose, and the worst reading of that is to
 * stop, or to ask the same thing again.
 */
const QUESTION_SKIPPED =
  'The person skipped this question without answering. Do not ask it again: go on with your best judgement and say which assumption you made, or ask in plain text at the end of your turn if you cannot proceed.'

/** The calls waiting on a person, oldest first. */
export function pendingIn(sessionId: string): PermissionRequest[] {
  return [...(live.get(sessionId)?.pending.values() ?? [])]
}

/**
 * A person's answer to a call the engine asked about.
 *
 * Journalled with a human actor either way: a command a person let through is
 * one they are answerable for, and one they refused explains a turn that took
 * another road.
 */
export function answerPermission(
  sessionId: string,
  requestId: string,
  allow: boolean,
  answers?: AgentAnswers,
): { ok: boolean; reason?: string } {
  const l = live.get(sessionId)
  const req = l?.pending.get(requestId)
  if (!l || !req || !l.spec.control) return { ok: false, reason: 'that question is no longer open' }
  // A question is answered by what goes back in with the call; a yes with
  // nothing in it would tell the agent the person chose nothing at all.
  const question = req.tool === QUESTION_TOOL
  if (question && allow && !Object.keys(answers ?? {}).length) return { ok: false, reason: 'answer the question, or skip it' }
  l.pending.delete(requestId)
  const input = question && allow ? { ...req.input, answers } : req.input
  if (question && allow && req.toolUseId) l.answers.set(req.toolUseId, answers!)
  l.child.stdin?.write(l.spec.control.answer(requestId, allow, input, question ? QUESTION_SKIPPED : undefined) + '\n')
  append({
    type: 'agent.permission',
    level: allow ? 'info' : 'warn',
    actor: { kind: 'human' },
    workspaceId: l.session.workspaceIds[0] ?? null,
    payload: { sessionId, tool: req.tool, input, allow },
  })
  agentBus.emit('changed')
  return { ok: true }
}

/** What it left running, oldest first. */
export function backgroundIn(sessionId: string): BackgroundTask[] {
  return [...(live.get(sessionId)?.tasks.values() ?? [])]
}

/**
 * The end of a background task's output — running, or one of the last few to
 * end. Read from the file the engine named for it and nowhere else: the path
 * never comes from the window.
 */
export async function taskLog(
  sessionId: string,
  taskId: string,
): Promise<{ ok: true; text: string; truncated: boolean } | { ok: false; reason: string }> {
  const l = live.get(sessionId)
  if (!l) return { ok: false, reason: 'that conversation is not running' }
  const call = l.taskCalls.get(taskId)
  const file = (call ? l.outputs.get(call) : undefined) ?? l.endedOutputs.get(taskId)
  if (!file) return { ok: false, reason: l.tasks.has(taskId) ? 'its output is not known yet' : 'that task is no longer running' }
  const TAIL = 24_000
  try {
    const fh = await open(file, 'r')
    try {
      const { size } = await fh.stat()
      const from = Math.max(0, size - TAIL)
      const buf = Buffer.alloc(size - from)
      await fh.read(buf, 0, buf.length, from)
      let text = buf.toString('utf8')
      // Start on a whole line: a cut mid-line reads as garbage.
      if (from > 0) text = text.slice(text.indexOf('\n') + 1)
      // Progress bars and colours are written for a terminal, not a page.
      text = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/[^\n]*\r(?!\n)/g, '')
      return { ok: true, text, truncated: from > 0 }
    } finally {
      await fh.close()
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return code === 'ENOENT' ? { ok: true, text: '', truncated: false } : { ok: false, reason: (e as Error).message }
  }
}

/** What is waiting to be asked, for a window that has to show it. */
export function queuedIn(sessionId: string): QueuedAsk[] {
  return (live.get(sessionId)?.queue ?? []).map((q) => ({
    prompt: q.prompt,
    attachments: q.files,
    key: q.prompt || attachments.summarise(q.files),
  }))
}

/**
 * Taking a queued turn back before the engine ever sees it.
 *
 * Matched on its text and not on its index: the queue moves on its own as
 * turns are flushed, so an index chosen in the window can name a different
 * question by the time it arrives. The first match goes, which is the one that
 * was shown as first.
 */
export function unqueue(sessionId: string, prompt: string): { ok: boolean; reason?: string } {
  const l = live.get(sessionId)
  if (!l) return { ok: false, reason: 'no such live session' }
  const i = l.queue.findIndex(
    (q) => (q.prompt || attachments.summarise(q.files)) === prompt,
  )
  if (i === -1) return { ok: false, reason: 'it has already gone in' }
  l.queue.splice(i, 1)
  agentBus.emit('changed')
  return { ok: true }
}

/**
 * A child process cannot survive the core, so nothing is left running at boot.
 * The conversation is another matter: `engine_session_id` stays, and that is
 * what makes yesterday's session resumable rather than merely readable (§6).
 */
export function reapSessions(): void {
  const now = Date.now()
  getDb()
    .prepare("UPDATE agent_sessions SET status = 'ended', ended_at = ? WHERE status IN ('starting','thinking','idle')")
    .run(now)
  // Its process died with the core; a turn that still reads "running" would
  // make the conversation look live forever.
  getDb()
    .prepare("UPDATE agent_turns SET status = 'done', ended_at = ? WHERE status = 'running'")
    .run(now)
}
