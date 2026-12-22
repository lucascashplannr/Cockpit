import Database from 'better-sqlite3'
import { existsSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { COCKPIT_HOME, ensureHome } from './config.js'

/**
 * §13 rule 3 — the core persists the journal, not the state. Everything in
 * here is either append-only history or a cache that may be thrown away and
 * rebuilt by probing.
 */
export type Db = Database.Database

/**
 * Bump on any incompatible change to the tables below. `CREATE TABLE IF NOT
 * EXISTS` alone is not a migration strategy: against a database written by a
 * different schema it silently no-ops on the tables and then fails on the
 * indexes, which is exactly the kind of opaque breakage §13 rule 3 exists to
 * avoid.
 */
const SCHEMA_VERSION = 6

export type SchemaOutcome =
  | { kind: 'fresh' }
  | { kind: 'current' }
  | { kind: 'adopted' }
  | { kind: 'replaced'; movedTo: string }

let db: Db | null = null
let outcome: SchemaOutcome = { kind: 'current' }

/** What happened to the schema at open time, so the daemon can report it. */
export function schemaOutcome(): SchemaOutcome {
  return outcome
}

const DB_NAME = 'cockpit.db'
/** SQLite keeps its journal beside the file; all three move together. */
const SIDECARS = ['', '-wal', '-shm']

export function getDb(): Db {
  if (db) return db
  ensureHome()
  const path = join(COCKPIT_HOME, DB_NAME)

  let d = open(path)
  const decision = inspect(d)

  if (decision === 'replace') {
    // §16 — a bin with a lifetime, never an immediate delete. The old journal
    // belongs to the user even when this core cannot read it.
    d.close()
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const movedTo = path + '.' + stamp + '.bak'
    for (const ext of SIDECARS) {
      const from = path + ext
      if (existsSync(from)) renameSync(from, movedTo + ext)
    }
    d = open(path)
    migrate(d)
    d.pragma('user_version = ' + SCHEMA_VERSION)
    outcome = { kind: 'replaced', movedTo }
  } else {
    migrate(d)
    d.pragma('user_version = ' + SCHEMA_VERSION)
    outcome =
      decision === 'fresh' ? { kind: 'fresh' } : decision === 'adopt' ? { kind: 'adopted' } : { kind: 'current' }
  }

  db = d
  return db
}

function open(path: string): Db {
  const d = new Database(path)
  d.pragma('journal_mode = WAL')
  d.pragma('synchronous = NORMAL')
  return d
}

type Decision = 'fresh' | 'current' | 'adopt' | 'replace'

function inspect(d: Db): Decision {
  const version = Number(d.pragma('user_version', { simple: true }) ?? 0)

  if (version > SCHEMA_VERSION) {
    throw new Error(
      'this ~/.cockpit database was written by a newer core (schema v' +
        version +
        ', this core speaks v' +
        SCHEMA_VERSION +
        '). Refusing to downgrade it — upgrade the core, or move the file aside.',
    )
  }
  if (version === SCHEMA_VERSION) return 'current'

  // version 0: either a brand-new file, a database this core wrote before
  // versioning existed, or one belonging to an entirely different program.
  const tables = d
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[]
  if (!tables.length) return 'fresh'

  const events = tables.find((t) => t.name === 'events')
  if (!events) return 'replace'

  // The discriminator: our journal keys events by workspace_id / project_id.
  const columns = d.prepare('PRAGMA table_info(events)').all() as { name: string }[]
  const ours = columns.some((c) => c.name === 'workspace_id') && columns.some((c) => c.name === 'project_id')
  return ours ? 'adopt' : 'replace'
}

function migrate(d: Db): void {
  // v3 → v4, and it has to run before the CREATE TABLEs below: those would
  // otherwise make an empty `topics` beside the populated `features` and
  // orphan every record in it. The rename is the vocabulary pass — a feature
  // is a topic, its ceremony is its setup, and its three states say what they
  // mean — so nothing here changes shape, only names.
  renameTable(d, 'features', 'topics')
  renameColumn(d, 'topics', 'ceremony', 'setup')
  renameColumn(d, 'agent_sessions', 'feature_id', 'topic_id')
  // The index follows the table through a rename, under its old name; the
  // CREATE below would then make a second one over the same column.
  d.exec('DROP INDEX IF EXISTS features_project')

  d.exec(`
    CREATE TABLE IF NOT EXISTS events (
      seq         INTEGER PRIMARY KEY AUTOINCREMENT,
      id          TEXT NOT NULL UNIQUE,
      ts          INTEGER NOT NULL,
      type        TEXT NOT NULL,
      level       TEXT NOT NULL,
      actor       TEXT NOT NULL,
      project_id  TEXT,
      workspace_id TEXT,
      payload     TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_ts       ON events(ts DESC);
    CREATE INDEX IF NOT EXISTS events_ws       ON events(workspace_id, ts DESC);
    CREATE INDEX IF NOT EXISTS events_type     ON events(type, ts DESC);
    -- §3.3 — the transcript is the journal filtered by conversation. Without
    -- this index that filter is a full scan of every event ever written, on
    -- every thread the window opens.
    CREATE INDEX IF NOT EXISTS events_session  ON events(json_extract(actor, '$.sessionId'), seq);

    -- Cache only. Dropping this table must never lose information (§3.4).
    CREATE TABLE IF NOT EXISTS workspace_cache (
      id      TEXT PRIMARY KEY,
      json    TEXT NOT NULL,
      updated INTEGER NOT NULL
    );

    -- Which process/port we started, so orphans can be reaped at boot (§13).
    CREATE TABLE IF NOT EXISTS processes (
      id          TEXT PRIMARY KEY,
      workspace_id TEXT,
      label       TEXT NOT NULL,
      pid         INTEGER,
      cwd         TEXT NOT NULL,
      command     TEXT NOT NULL,
      started_at  INTEGER NOT NULL,
      status      TEXT NOT NULL,
      exit_code   INTEGER
    );

    -- §7 — leases are on paths, never on topics.
    CREATE TABLE IF NOT EXISTS leases (
      id          TEXT PRIMARY KEY,
      holder      TEXT NOT NULL,
      paths       TEXT NOT NULL,
      acquired_at INTEGER NOT NULL,
      expires_at  INTEGER,
      reason      TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_sessions (
      id          TEXT PRIMARY KEY,
      engine      TEXT NOT NULL,
      paths       TEXT NOT NULL,
      workspace_ids TEXT NOT NULL,
      status      TEXT NOT NULL,
      started_at  INTEGER NOT NULL,
      ended_at    INTEGER,
      -- Vestigial: nothing writes or reads it since the cost display was
      -- dropped. Kept so an existing database still opens unmodified.
      cost_usd    REAL NOT NULL DEFAULT 0,
      turns       INTEGER NOT NULL DEFAULT 0,
      lease_id    TEXT,
      last_message TEXT
    );

    -- Restore points, so undo is backed by something real (§16).
    CREATE TABLE IF NOT EXISTS restore_points (
      id           TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      ref          TEXT NOT NULL,
      head         TEXT NOT NULL,
      strategy     TEXT NOT NULL,
      reason       TEXT NOT NULL,
      created_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS restore_ws ON restore_points(workspace_id, created_at DESC);

    -- §16 — the working tree before each agent turn, so undo is undo and not a
    -- reset that refuses whenever there is something to undo. The trees live
    -- in a git object store per workspace under COCKPIT_HOME/checkpoints; this
    -- is only the index into it.
    CREATE TABLE IF NOT EXISTS checkpoints (
      id           TEXT PRIMARY KEY,
      session_id   TEXT NOT NULL,
      turn_id      TEXT,
      workspace_id TEXT NOT NULL,
      path         TEXT NOT NULL,
      commit_sha   TEXT NOT NULL,
      reason       TEXT NOT NULL,
      created_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS checkpoints_turn ON checkpoints(session_id, turn_id);
    CREATE INDEX IF NOT EXISTS checkpoints_ws   ON checkpoints(workspace_id, created_at DESC);

    -- §12 — attribution of a diff to human vs agent, keyed by path.
    CREATE TABLE IF NOT EXISTS touches (
      workspace_id TEXT NOT NULL,
      path         TEXT NOT NULL,
      actor        TEXT NOT NULL,
      session_id   TEXT,
      ts           INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS touches_ws ON touches(workspace_id, path);

    -- §4 — the durable half of the model. Worktrees, branches and running
    -- processes are all probed; what cannot be probed is the intent that
    -- grouped them, and that is the only thing this table holds.
    CREATE TABLE IF NOT EXISTS topics (
      id           TEXT PRIMARY KEY,
      project_id   TEXT NOT NULL,
      name         TEXT NOT NULL,
      slug         TEXT NOT NULL,
      root_path    TEXT,
      state        TEXT NOT NULL,
      setup     TEXT NOT NULL,
      ticket       TEXT,
      review       TEXT,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS topics_project ON topics(project_id, updated_at DESC);
  `)

  // Added in v2. `CREATE TABLE IF NOT EXISTS` cannot add a column to a table
  // that already exists, and an adopted v1 database has agent_sessions in it.
  addColumn(d, 'agent_sessions', 'topic_id', 'TEXT')
  addColumn(d, 'agent_sessions', 'engine_session_id', 'TEXT')
  addColumn(d, 'agent_sessions', 'prompt', "TEXT NOT NULL DEFAULT ''")

  // Added in v3 — §7's scope, and §6's conversation.
  //
  // `scope_kind` defaults to 'workspace' because that is what every v2 session
  // actually was: a set of paths under one checkout, or a topic's worktrees
  // with `topic_id` set. `backfillScopes` below reads the latter back into a
  // topic scope rather than leaving old sessions mislabelled.
  addColumn(d, 'agent_sessions', 'scope_kind', "TEXT NOT NULL DEFAULT 'workspace'")
  addColumn(d, 'agent_sessions', 'scope_id', "TEXT NOT NULL DEFAULT ''")
  addColumn(d, 'agent_sessions', 'scope_subpath', 'TEXT')
  addColumn(d, 'agent_sessions', 'title', "TEXT NOT NULL DEFAULT ''")

  // Added in v5 — §16's refusals, kept rather than merely logged. A session
  // that stopped because the allow-list said no looks exactly like one that
  // finished, and the window has no way to tell them apart without this.
  addColumn(d, 'agent_sessions', 'denials', "TEXT NOT NULL DEFAULT '[]'")

  // Added in v6 — §6, which memory the conversation uses: `off`, `new`, or a
  // memory's id. Every conversation before this used its topic's memory, or
  // the project's one: said so, rather than left to read as `off`.
  addColumn(d, 'agent_sessions', 'memory', 'TEXT')
  d.prepare(
    "UPDATE agent_sessions SET memory = CASE WHEN topic_id IS NOT NULL THEN 'topic:' || topic_id ELSE 'project' END WHERE memory IS NULL",
  ).run()

  // §6 — a conversation removed while its memory's notes still name it: out
  // of the list, kept until that memory is erased. A nullable column, which an
  // older core simply never reads, so no version bump.
  addColumn(d, 'agent_sessions', 'hidden_at', 'INTEGER')

  // §7 — Alongside: conversations that agreed to share a folder. A lock held
  // that way stops only a conversation that wants the folder to itself, and a
  // conversation that once worked alongside takes its lock that way again
  // when it is picked back up. Both default to the old behaviour, so an older
  // core reading them sees exactly what it always did.
  addColumn(d, 'agent_sessions', 'alongside', 'INTEGER NOT NULL DEFAULT 0')
  // §6 — instruction files, skills and docs as chosen in the composer, as
  // JSON. Nullable, so an older core reads nothing and launches as it did.
  addColumn(d, 'agent_sessions', 'choice', 'TEXT')
  // The account a conversation runs as (accounts.ts). Null is the engine's
  // own login on this machine, which is what every older row meant.
  addColumn(d, 'agent_sessions', 'account', 'TEXT')
  addColumn(d, 'leases', 'shared', 'INTEGER NOT NULL DEFAULT 0')

  // §7 — a message one conversation left for another. Undelivered until the
  // recipient reads it: after its next tool call when it is working, at the
  // top of its next turn otherwise. Nothing here starts a turn.
  d.exec(`
    CREATE TABLE IF NOT EXISTS peer_messages (
      id           TEXT PRIMARY KEY,
      from_session TEXT NOT NULL,
      to_session   TEXT NOT NULL,
      from_title   TEXT NOT NULL,
      to_title     TEXT NOT NULL,
      text         TEXT NOT NULL,
      sent_at      INTEGER NOT NULL,
      delivered_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS peer_messages_to ON peer_messages (to_session, delivered_at);
  `)

  d.exec(`
    -- §6 — the conversation. Append-only: a resume adds a row, it never
    -- overwrites the question that opened the thread.
    CREATE TABLE IF NOT EXISTS agent_turns (
      id         TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      seq        INTEGER NOT NULL,
      prompt     TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at   INTEGER,
      cost_usd   REAL NOT NULL DEFAULT 0,  -- vestigial, see agent_sessions
      status     TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_turn_session ON agent_turns(session_id, seq);

    -- What was typed into the terminal tab, as the shell reported it. Not the
    -- journal: it is the user's own, it is not pruned with it, and a line of
    -- it can be forgotten. A new table an older core never reads, so no
    -- version bump.
    CREATE TABLE IF NOT EXISTS terminal_history (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      ts           INTEGER NOT NULL,
      project_id   TEXT NOT NULL,
      workspace_id TEXT,
      command      TEXT NOT NULL,
      exit_code    INTEGER
    );
    CREATE INDEX IF NOT EXISTS terminal_history_project ON terminal_history(project_id, id DESC);

    -- Where a person says a repository stands, on its own checkout: the same
    -- status and note a topic carries. Keyed by the repository's name, not its
    -- checkout's id, which a move into a group rekeys. A new table an older
    -- core never reads, so no version bump.
    CREATE TABLE IF NOT EXISTS repo_marks (
      project_id   TEXT NOT NULL,
      repo         TEXT NOT NULL,
      mark         TEXT NOT NULL,
      PRIMARY KEY (project_id, repo)
    );

    -- The journal's counts, by the hour, kept past its pruning: tool calls and
    -- a person's acts for the Usage sheet. Derived, so it may be rebuilt from
    -- whatever the journal still holds; usage_mark is how far it has read.
    -- New tables an older core never reads, so no version bump.
    CREATE TABLE IF NOT EXISTS usage_hours (
      hour        INTEGER NOT NULL,
      -- Whose it was, resolved to a project when read: projects move and
      -- rename, and at boot none is loaded yet. s:<session> w:<checkout>
      -- p:<project> d:<folder>, or '' for the core's own.
      owner       TEXT NOT NULL,
      kind        TEXT NOT NULL,
      name        TEXT NOT NULL,
      actor       TEXT NOT NULL,
      n           INTEGER NOT NULL DEFAULT 0,
      err         INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (hour, owner, kind, name, actor)
    );
    CREATE TABLE IF NOT EXISTS usage_mark (
      id   INTEGER PRIMARY KEY CHECK (id = 1),
      seq  INTEGER NOT NULL
    );
  `)

  // §16 — "Coût affiché", and §6's whole argument: a conversation whose window
  // is filling up is one about to drift, and nothing could say so. Columns
  // rather than a table: they belong to exactly one turn and are read with it.
  // `cost_usd` already exists on agent_turns — vestigial until now.
  addColumn(d, 'agent_turns', 'input_tokens', 'INTEGER NOT NULL DEFAULT 0')
  addColumn(d, 'agent_turns', 'output_tokens', 'INTEGER NOT NULL DEFAULT 0')
  addColumn(d, 'agent_turns', 'cache_read', 'INTEGER NOT NULL DEFAULT 0')
  addColumn(d, 'agent_turns', 'cache_creation', 'INTEGER NOT NULL DEFAULT 0')
  // How full the window was, and how big it is. The second is engine-reported
  // per turn rather than assumed, so a model change mid-conversation reads
  // correctly instead of being measured against the wrong denominator.
  addColumn(d, 'agent_turns', 'context_tokens', 'INTEGER NOT NULL DEFAULT 0')
  addColumn(d, 'agent_turns', 'context_window', 'INTEGER NOT NULL DEFAULT 0')
  // How much of `context_tokens` was read back out of the cache on the same
  // call. Beside it rather than derived from `cache_read`: that column is the
  // turn's total over every call it made, which is a different question.
  addColumn(d, 'agent_turns', 'context_cached', 'INTEGER NOT NULL DEFAULT 0')
  addColumn(d, 'agent_turns', 'model', "TEXT NOT NULL DEFAULT ''")
  // §6 — what filled the window at the end of the turn, as the engine itemises
  // it (ContextBreakdown, JSON). Null for a turn that was never asked.
  addColumn(d, 'agent_turns', 'context_breakdown', 'TEXT')
  // A turn the engine's own message ended (a usage limit, an API error) used to
  // record the sum of every call it made as its level: no per-call figure, the
  // totals in its place, far past the window, and the meter pinned at 100%. That
  // shape is no level a call can have; cleared to "unknown" so the roll-up reads
  // the turn before. Idempotent — nothing written since matches it.
  d.exec(`UPDATE agent_turns SET context_tokens = 0
    WHERE context_window > 0 AND context_tokens > context_window AND context_cached = 0
      AND cache_read > 0 AND context_tokens = input_tokens + cache_read + cache_creation`)
  // From 2026-11-12 to 2026-11-25 the window was stored capped to the context
  // limit, so the meter read against the compaction point instead of the model.
  // Given back the model's own window wherever that model has reported a
  // bigger one. Idempotent: a restored row is no longer a limit value.
  d.exec(`UPDATE agent_turns SET context_window = (
      SELECT MAX(w.context_window) FROM agent_turns w WHERE w.model = agent_turns.model)
    WHERE context_window IN (200000, 300000, 400000) AND model <> ''
      AND (SELECT MAX(w.context_window) FROM agent_turns w WHERE w.model = agent_turns.model) > context_window`)
  // The screenshots and files that went in with the prompt, as JSON. On the
  // turn rather than on the session: it is a property of what was asked, and a
  // thread reread next week has to show what was attached to *which* question.
  addColumn(d, 'agent_turns', 'attachments', "TEXT NOT NULL DEFAULT '[]'")
  // §16 — undoing a turn takes the conversation back as well as the files.
  // `engine_anchor` is the engine's id for the last message the turn wrote: a
  // later undo resumes the engine *at* it, so it forgets what came after.
  // `undone_by` hides a turn from the thread and names the undo that did it,
  // so a Redo brings back exactly the turns it took and no others.
  addColumn(d, 'agent_turns', 'engine_anchor', 'TEXT')
  addColumn(d, 'agent_turns', 'undone_by', 'TEXT')
  // Which engine session the anchor is a message of: after an undo back to the
  // first turn the engine starts afresh, and an anchor from the old session
  // names a message the new one has never heard of.
  addColumn(d, 'agent_turns', 'anchor_session', 'TEXT')
  // When the undo that hid it happened. A Redo is only honest while nothing
  // has been asked since — and "since" is a time, not a position in the thread.
  addColumn(d, 'agent_turns', 'undone_at', 'INTEGER')

  // §16 — a Fork: a conversation copied up to one turn of another, carrying
  // on by itself. `forked_from` + `forked_cut` say whose journal its copied
  // turns read their messages from, and up to when. `fork_engine` +
  // `fork_at` are the engine session and message its first launch forks
  // from; both are cleared once the engine has announced the fork's own id.
  // `branched` marks a copied turn: its files were never this conversation's,
  // so an undo there takes back the conversation only.
  addColumn(d, 'agent_sessions', 'forked_from', 'TEXT')
  addColumn(d, 'agent_sessions', 'forked_cut', 'INTEGER')
  addColumn(d, 'agent_sessions', 'fork_engine', 'TEXT')
  addColumn(d, 'agent_sessions', 'fork_at', 'TEXT')
  addColumn(d, 'agent_turns', 'branched', 'INTEGER NOT NULL DEFAULT 0')
  // The model and effort the turn was run at, as JSON.
  addColumn(d, 'agent_turns', 'pick', 'TEXT')
  // Where a person says a conversation stands — Brainstorm, To review, On hold, Done, or
  // a note alone — as JSON. Nullable: an older core reads nothing.
  addColumn(d, 'agent_sessions', 'mark', 'TEXT')
  // The same, on a topic's header. It stays until changed: nothing clears it.
  addColumn(d, 'topics', 'mark', 'TEXT')

  remapVocabulary(d)
  backfillScopes(d)

  // One-time fixes to rows already written, each run once and named here.
  d.exec('CREATE TABLE IF NOT EXISTS repairs (name TEXT PRIMARY KEY, at INTEGER NOT NULL)')
  once(d, 'carried-cost', repairCarriedCost)
}

function once(d: Db, name: string, fix: (d: Db) => void): void {
  if (d.prepare('SELECT 1 FROM repairs WHERE name = ?').get(name)) return
  d.transaction(() => {
    fix(d)
    d.prepare('INSERT INTO repairs (name, at) VALUES (?, ?)').run(name, Date.now())
  })()
}

/**
 * Until 2026-12-02 a resumed engine's first turn recorded the whole running
 * total the engine had put back from its transcript, on top of its own cost:
 * every relaunch paid again for all the turns before it, about 3x in all.
 *
 * What a turn really cost is still on the row, in its tokens. Priced at one
 * rate per model, taken from that model's first turns (which can never carry
 * anything), they come out to the cent on Opus 5.5. A turn recorded well above
 * its tokens is given their price. A model whose first turns do not agree on
 * one rate is left as it was: no rate, no repair.
 */
function repairCarriedCost(d: Db): void {
  // Relative to input: output 5x, cache read 0.05x, 1h cache write 2x. The
  // rate per model scales it to dollars.
  const units = 'input_tokens + 5.0 * output_tokens + 0.05 * cache_read + 2.0 * cache_creation'
  const firsts = d
    .prepare(
      `SELECT model, cost_usd / (${units}) AS rate FROM agent_turns
        WHERE seq = 1 AND branched = 0 AND cost_usd > 0 AND (${units}) > 0 AND model <> ''`,
    )
    .all() as { model: string; rate: number }[]
  const byModel = new Map<string, number[]>()
  for (const f of firsts) byModel.set(f.model, [...(byModel.get(f.model) ?? []), f.rate])
  const fix = d.prepare(
    `UPDATE agent_turns SET cost_usd = (${units}) * ?
      WHERE model = ? AND branched = 0 AND cost_usd > (${units}) * ? * 1.25 + 0.05`,
  )
  for (const [model, rates] of byModel) {
    if (rates.length < 3) continue
    const sorted = [...rates].sort((a, z) => a - z)
    const rate = sorted[Math.floor(sorted.length / 2)]!
    const agree = rates.filter((r) => Math.abs(r / rate - 1) <= 0.03).length
    if (agree < rates.length * 0.8) continue
    fix.run(rate, model, rate)
  }
}

/**
 * v3 → v4 — the same rename, carried into the values. A topic that was `live`
 * is `running`, one that was `parked` is `stopped`, one that was `archived` is
 * `closed`; the setup levels drop the C-codes for what they actually do.
 *
 * Idempotent, because every one of these is a no-op once it has run.
 */
function remapVocabulary(d: Db): void {
  if (!hasTable(d, 'topics')) return
  const state = d.prepare('UPDATE topics SET state = ? WHERE state = ?')
  state.run('running', 'live')
  state.run('stopped', 'parked')
  state.run('closed', 'archived')

  const setup = d.prepare('UPDATE topics SET setup = ? WHERE setup = ?')
  setup.run('none', 'C0')
  setup.run('branch', 'C1')
  setup.run('isolated', 'C2')
  setup.run('full', 'C3')

  if (hasColumn(d, 'agent_sessions', 'scope_kind')) {
    d.prepare("UPDATE agent_sessions SET scope_kind = 'topic' WHERE scope_kind = 'feature'").run()
  }
}

function hasTable(d: Db, table: string): boolean {
  return !!d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(table)
}

function hasColumn(d: Db, table: string, column: string): boolean {
  if (!hasTable(d, table)) return false
  const cols = d.prepare('PRAGMA table_info(' + table + ')').all() as { name: string }[]
  return cols.some((c) => c.name === column)
}

/** Idempotent rename: absent source, or a target already there, is a no-op. */
function renameTable(d: Db, from: string, to: string): void {
  if (!hasTable(d, from) || hasTable(d, to)) return
  d.exec('ALTER TABLE ' + from + ' RENAME TO ' + to)
}

function renameColumn(d: Db, table: string, from: string, to: string): void {
  if (!hasColumn(d, table, from) || hasColumn(d, table, to)) return
  d.exec('ALTER TABLE ' + table + ' RENAME COLUMN ' + from + ' TO ' + to)
}

/**
 * v2 → v3. Every existing session becomes a conversation with one turn, so the
 * history view is not empty for work that predates it, and a session that ran
 * under a topic is labelled as a topic scope rather than as a workspace
 * one. Idempotent: `scope_id` is only empty before this has run.
 */
function backfillScopes(d: Db): void {
  const rows = d
    .prepare("SELECT id, topic_id, workspace_ids, prompt, started_at, ended_at, cost_usd, status FROM agent_sessions WHERE scope_id = ''")
    .all() as Record<string, unknown>[]
  if (!rows.length) return

  const setScope = d.prepare('UPDATE agent_sessions SET scope_kind = ?, scope_id = ?, title = ? WHERE id = ?')
  const addTurn = d.prepare(
    'INSERT OR IGNORE INTO agent_turns (id, session_id, seq, prompt, started_at, ended_at, cost_usd, status) VALUES (?,?,?,?,?,?,?,?)',
  )
  const tx = d.transaction(() => {
    for (const r of rows) {
      const id = String(r.id)
      const topicId = r.topic_id == null ? '' : String(r.topic_id)
      let wsId = ''
      try {
        wsId = (JSON.parse(String(r.workspace_ids)) as string[])[0] ?? ''
      } catch {
        wsId = ''
      }
      const kind = topicId ? 'topic' : 'workspace'
      const scopeId = topicId || wsId
      // A session whose only workspace is gone has nothing to point at; it
      // keeps its journal and its cost, and reads as scopeless in the list.
      const prompt = r.prompt == null ? '' : String(r.prompt)
      setScope.run(kind, scopeId, prompt.slice(0, 200), id)
      const status = String(r.status)
      addTurn.run(
        'turn_' + id + '_1',
        id,
        1,
        prompt,
        Number(r.started_at),
        r.ended_at === null ? null : Number(r.ended_at),
        Number(r.cost_usd ?? 0),
        status === 'failed' ? 'failed' : status === 'ended' ? 'done' : 'running',
      )
    }
  })
  tx()
}

/**
 * Idempotent ALTER, so migrating an adopted database never loses its journal.
 *
 * The table must already exist, which is a real ordering constraint and not an
 * obvious one: `PRAGMA table_info` on a missing table answers with an empty
 * list — indistinguishable from a table that merely lacks the column — so an
 * ALTER placed above its own CREATE threw `no such table` and took the whole
 * service down before it ever listened. That is a crash only a *fresh*
 * database ever sees, which is exactly the one nobody tests. Saying so beats
 * raising SQLite's own message from four frames down.
 */
function addColumn(d: Db, table: string, column: string, decl: string): void {
  const cols = d.prepare('PRAGMA table_info(' + table + ')').all() as { name: string }[]
  if (!cols.length) {
    throw new Error(
      'migration order: addColumn("' + table + '", "' + column + '") runs before that table is created',
    )
  }
  if (cols.some((c) => c.name === column)) return
  d.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + decl)
}

/** §13 — log rotation: a permanent service fills a disk in weeks. */
export function pruneJournal(retentionDays: number): number {
  const d = getDb()
  const cutoff = Date.now() - retentionDays * 86_400_000
  const res = d
    .prepare("DELETE FROM events WHERE ts < ? AND type NOT IN ('git.applied','git.restore_point','memory.promoted')")
    .run(cutoff)
  d.prepare('DELETE FROM touches WHERE ts < ?').run(cutoff)
  return res.changes
}
