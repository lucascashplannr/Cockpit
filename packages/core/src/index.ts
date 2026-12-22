import { BIND_ADDRESS, DEFAULT_PORT, PROJECTS_ROOT, loadConfig } from './config.js'
import { getDb, pruneJournal, schemaOutcome } from './db.js'
import { rollUp as rollUpUsage } from './usage.js'
import { append } from './journal.js'
import * as registry from './registry.js'
import { pruneOrphans } from './ports.js'
import * as supervisor from './supervisor.js'
import * as agents from './agents.js'
import * as leases from './leases.js'
import * as checkpoints from './checkpoints.js'
import * as terminals from './terminals.js'
import * as browser from './browser.js'
import * as watcher from './watcher.js'
import * as remote from './remote.js'
import { compactPaused, pushTopics, pushWorkspaces, startServer } from './server.js'
import { coreToken } from './auth.js'
import { keepOwnLog } from './logfile.js'

/**
 * §13 — the core is a permanent service. It starts at login, restarts on
 * crash, and dev servers and agents survive the window being closed.
 * §13 rule 3 — it does not trust its own database at boot: it probes and
 * resynchronises. It persists the journal, not the state.
 */

async function main(): Promise<void> {
  keepOwnLog()
  const port = Number(process.env.COCKPIT_PORT ?? DEFAULT_PORT)
  // First, so `COCKPIT_TOKEN` is out of the environment before anything here
  // starts a process that would inherit it.
  coreToken()
  getDb()

  // Never let a schema replacement happen silently: the journal is the one
  // thing the core is supposed to keep (§13 rule 3).
  const schema = schemaOutcome()
  if (schema.kind === 'replaced') {
    process.stdout.write(
      '[cockpit-core] the database in COCKPIT_HOME was written by a different schema.\n' +
        '[cockpit-core] it has been moved aside, nothing was deleted:\n' +
        '[cockpit-core]   ' + schema.movedTo + '\n',
    )
  }

  const cfg = loadConfig()

  // Boot hygiene, all four consequences of running permanently (§13).
  const reaped = supervisor.reapOrphans()
  agents.reapSessions()
  const staleLeases = leases.releaseAll('service restart')
  // The counts the Usage sheet keeps, read out before the journal lets them go.
  rollUpUsage()
  const pruned = pruneJournal(cfg.journalRetentionDays)
  // §13 — the snapshot stores hold trees; left alone they are the one thing
  // here that grows with the size of the code rather than with its history.
  // Not awaited: it is boot hygiene, not a precondition for serving.
  void checkpoints.prune(cfg.journalRetentionDays)

  append({
    type: 'core.started',
    actor: { kind: 'system' },
    payload: {
      pid: process.pid,
      port,
      schema: schema.kind,
      reapedProcesses: reaped.reaped,
      adoptedProcesses: reaped.adopted,
      staleLeases,
      prunedEvents: pruned,
    },
  })

  // Before the socket, not after: `startServer` answers the first request that
  // arrives, and the first reconciliation below takes seconds because it goes
  // to origin. A window connecting inside that gap was handed an empty list
  // and an "unknown workspace" for the one it was already looking at. This is
  // the same enumeration without the probe, so it costs milliseconds.
  await registry.hydrate()
  // §11 — claims for workspaces that are not on disk. Previews used to claim
  // one per keystroke of a topic name; they peek now, and this gives back what
  // they took. Only here: mid-run, a topic being made claims ahead of its folder.
  const freedPorts = pruneOrphans(new Set(registry.allWorkspaces().map((w) => w.id)))
  if (freedPorts) process.stdout.write('[cockpit-core] released ' + freedPorts + ' orphaned port(s)\n')

  const server = startServer(port)
  server.on('listening', () => {
    process.stdout.write('[cockpit-core] listening on ws://' + BIND_ADDRESS + ':' + port + '\n')
    if (process.env.COCKPIT_PROJECTS && !PROJECTS_ROOT) {
      process.stdout.write('[cockpit-core] COCKPIT_PROJECTS is not a full path, ignored: ' + process.env.COCKPIT_PROJECTS + '\n')
    }
  })
  server.on('error', (e) => {
    process.stderr.write('[cockpit-core] ' + String(e) + '\n')
    process.exit(1)
  })

  // First reconciliation: real state wins over anything cached.
  await registry.reconcile()
  pushWorkspaces()
  watcher.start(() => pushWorkspaces())
  // The watcher's half for repositories on other machines: nothing changes on
  // this disk when a file changes there, so they are asked (remote.ts).
  remote.poll(
    async (standIns) => {
      const ids = registry.allWorkspaces().filter((w) => w.remote && standIns.includes(w.path)).map((w) => w.id)
      await Promise.all(ids.map((id) => registry.probeWorkspace(id).catch(() => null)))
      if (ids.length) pushWorkspaces()
    },
    (standIn) => !!registry.allWorkspaces().find((w) => w.remote && w.path === standIn)?.off?.includes('git'),
  )

  // Periodic re-probe. Cheap, and it is what keeps §3.4 honest when things
  // change outside the cockpit entirely.
  const slow = setInterval(() => {
    void registry.reconcile(undefined, { ifIdle: true }).then(() => {
      pushWorkspaces()
      // Topics are derived from the same pass: a worktree made in a terminal
      // is a topic's new member, and the list should say so without Refresh.
      pushTopics()
      watcher.start(() => pushWorkspaces())
    })
  }, 60_000)

  // §6 — its own clock: the pass above waits on git, and this one has a
  // window of a few minutes per conversation.
  const pauses = setInterval(compactPaused, 60_000)

  browser.pruneShots()
  const daily = setInterval(() => {
    browser.pruneShots()
    const days = loadConfig().journalRetentionDays
    rollUpUsage()
    pruneJournal(days)
    void checkpoints.prune(days)
  }, 6 * 3600_000)

  const shutdown = (signal: string) => {
    append({ type: 'core.stopping', actor: { kind: 'system' }, payload: { signal } })
    clearInterval(slow)
    clearInterval(pauses)
    clearInterval(daily)
    watcher.stop()
    remote.stopPoll()
    terminals.closeAll()
    // Dev servers are deliberately NOT killed here: they belong to the user's
    // work, not to this process's lifetime (§13 rule 2). Only a explicit
    // teardown stops them.
    server.close()
    // The browser is let close (its profile unlocked), but a hung one does not hold the exit.
    void Promise.race([browser.closeAll(), new Promise((r) => setTimeout(r, 1500))]).finally(() => process.exit(0))
  }

  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('uncaughtException', (e) => {
    process.stderr.write('[cockpit-core] uncaught: ' + String(e?.stack ?? e) + '\n')
  })
}

void main()
