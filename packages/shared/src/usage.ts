/**
 * What has been done in Cockpit, counted: conversations, the turns in them,
 * what they cost, the tools the agent reached for and the acts a person took.
 *
 * Turns come from `agent_turns`, which is never pruned. Tool calls and acts
 * come from the journal, which is (§13), so the core rolls them up by the hour
 * into a table of its own before they go; `countsSince` says how far back
 * that reaches.
 */

export interface UsageQuery {
  /** Inclusive, ms. Omitted: from the first thing ever recorded. */
  from?: number
  /** Exclusive, ms. Omitted: now. */
  to?: number
  /** One project only. */
  projectId?: string
}

/** One hour of activity. `t` is the hour's start, ms since the epoch, UTC-aligned. */
export interface UsageHour {
  t: number
  /** Messages a person sent, i.e. turns started. */
  turns: number
  /** Conversations started. */
  conversations: number
  /** Tokens the model wrote. */
  output: number
  /** Tokens the model read: fresh, cache written and cache read. */
  input: number
  costUsd: number
  /** How long the agent spent working, summed over its turns. */
  agentMs: number
  tools: number
  /** Acts a person took: git, servers, commands, terminals, undo… */
  acts: number
}

export interface UsageTotals {
  conversations: number
  turns: number
  failedTurns: number
  undoneTurns: number
  output: number
  inputFresh: number
  cacheRead: number
  cacheCreation: number
  costUsd: number
  agentMs: number
  /** The longest single turn, ms. */
  longestTurnMs: number
  attachments: number
  tools: number
  toolErrors: number
  acts: number
  /** Distinct days with at least one turn. */
  activeDays: number
}

/** One row of a breakdown: a project, a topic, a model. */
export interface UsageSlice {
  id: string
  name: string
  /** The project a topic belongs to, for a topic row. */
  project?: string
  conversations: number
  turns: number
  output: number
  costUsd: number
  agentMs: number
}

export interface UsageCount {
  name: string
  count: number
  /** Tool calls that came back as an error. */
  errors?: number
}

export interface UsageConversation {
  id: string
  title: string
  project: string
  topic: string | null
  turns: number
  output: number
  costUsd: number
  agentMs: number
  startedAt: number
  lastAt: number
  /** Removed from the list; its numbers still count. */
  removed: boolean
}

export interface UsageStats {
  from: number
  to: number
  /** The first turn ever recorded, whatever the range. */
  firstTurnAt: number | null
  /** How far back tool and act counts reach: the journal is pruned. */
  countsSince: number | null
  totals: UsageTotals
  /** Sparse: hours with nothing in them are left out. */
  hours: UsageHour[]
  projects: UsageSlice[]
  topics: UsageSlice[]
  models: UsageSlice[]
  /** Agent tool calls by tool, most used first. */
  tools: UsageCount[]
  /**
   * Acts by kind, most frequent first. `git:<operation>` for git, otherwise
   * the journal's own event type (`runtime.up`, `agent.reverted`…).
   */
  acts: UsageCount[]
  /** The heaviest conversations of the range, by cost. */
  conversations: UsageConversation[]
}
