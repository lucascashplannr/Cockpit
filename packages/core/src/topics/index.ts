import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { isTracker, memoryTemplate, newId, stableId } from '@cockpit/shared'
import type {
  ConversationMark, ConversationMarkKind, Setup, DatabasePlan, Topic, PlanPreview, PlanStep, SeedProposal, TicketRef, Workspace,
} from '@cockpit/shared'
import { append } from '../journal.js'
import { cleanMark } from '../mark.js'
import { countBehind, defaultBranch, fetchRemote, git, listWorktrees } from '../git.js'
import * as plans from '../plans.js'
import { pushRefusal } from '../protect.js'
import * as registry from '../registry.js'
import { onHost } from '../review.js'
import * as tickets from '../tickets/index.js'
import { moveToTrash } from '../files.js'
import * as runtime from '../runtime/index.js'
import * as agents from '../agents.js'
import * as docsSignals from '../docsSignals.js'
import * as memoryTidy from '../memoryTidy.js'

/**
 * §15 — the branch this path's project says it works against, and only then
 * what git guesses.
 *
 * The single-repository planner has read it through `baseOverride` since the
 * setting existed; the topic planners called `defaultBranch` directly and so
 * ignored it — a project set to work against `develop` still had its topics
 * fetch and rebase onto `main`, silently, which is the exact failure the
 * setting exists to prevent.
 */
async function baseFor(path: string): Promise<string> {
  return registry.baseOverride(path) ?? (await defaultBranch(path))
}
import * as database from '../database.js'
import * as seed from '../seed.js'
import * as setupRunner from './setup.js'
import * as store from './store.js'

export * from './store.js'
export { rerun as rerunSetup } from './setup.js'

/**
 * §4 — the topic, promoted from an inference to an object.
 *
 * The rule it must not break: a session is still "a list of paths + an engine
 * + a lease", never "a topic" (§7). The topic decides *where* the paths
 * are and *what the agent should know*; the lease still does the locking, so
 * C0 and C3 behave identically.
 */

export interface OpenTopicInput {
  projectId: string
  name: string
  setup: Setup
  /** Main checkouts to span. Empty means every repository in the project. */
  repoWorkspaceIds?: string[]
  base?: string
  /**
   * The base for one repository, by workspace id, where it differs from
   * `base`: a front that works against `dev` beside a back on `master`.
   */
  bases?: Record<string, string>
  /**
   * §4 — a branch that already exists, to open the topic *on* rather than a
   * name to derive one from. Taken verbatim: it is the topic's slug, so a
   * `feature/2fa` stays `feature/2fa` — the same thing `adopt` records for a
   * topic found on disk. A repository that does not have it gets it created
   * from the base, like any other topic.
   */
  branch?: string
  ticketUrl?: string
  /** The ticket the topic was made from, as the list showed it. Wins over `ticketUrl`. */
  ticket?: TicketRef
  /**
   * §7 — the gitignored local config to carry into each worktree, as approved.
   * Absent means "whatever the manifest declares, or nothing" — never the
   * detected proposal, because a detected proposal has not been seen yet.
   */
  seed?: SeedProposal[]
  /** §5 — write the approved answer into cockpit.yaml so the next one is free. */
  rememberSeed?: boolean
  /**
   * §10 — give each worktree its own copy of the data. Off unless asked: it
   * copies a whole database, which is slow and takes real disk.
   */
  cloneDatabase?: boolean
}

function mains(projectId: string, only?: string[]): Workspace[] {
  // A topic is a worktree per repository, made on this disk: a repository on
  // another machine is never one of its members, nor one with topics (or git)
  // switched off (features.ts).
  const all = registry
    .allWorkspaces(projectId)
    .filter((w) => w.kind === 'main' && w.repo && !w.remote && !w.off?.includes('topics'))
  if (!only?.length) return all
  const set = new Set(only)
  return all.filter((w) => set.has(w.id))
}

/**
 * §3.7 — one plan for the whole topic, previewed before anything exists.
 * The topic row is written by `onApplied`, so a plan the user cancels, or one
 * that fails on the third repository, leaves nothing behind to clean up.
 */
export async function openPlan(
  input: OpenTopicInput,
): Promise<{ plan: PlanPreview; topicId: string }> {
  const project = registry.allProjects().find((p) => p.id === input.projectId)
  if (!project) throw new Error('unknown project: ' + input.projectId)

  const onBranch = input.branch?.trim() || null
  const name = input.name.trim() || onBranch || ''
  if (!name) throw new Error('a topic needs a name')
  const slug = onBranch ?? store.slugify(name)

  const existing = store.bySlug(project.id, slug)
  if (existing && existing.state !== 'closed') {
    throw new Error('"' + existing.name + '" already occupies the branch ' + slug)
  }

  const repos = mains(project.id, input.repoWorkspaceIds)
  if (!repos.length) throw new Error('no repository in this project')

  const topicId = stableId('feat', project.id, slug)
  const steps: PlanStep[] = []
  const warnings: string[] = []

  // §21.4, decided: grouped. Every repo's worktree lands under one folder, and
  // that folder is what holds the memory and the cross-repo CONTEXT.md (§7).
  const rootPath =
    input.setup === 'branch' ? null : plans.topicRootPath(repos[0]!.path, slug)

  if (onBranch) {
    // The name came from a list of refs, but the plan is the layer that has to
    // be right on its own: one answer from git, asked of the first repository.
    const ok = await git(repos[0]!.path, ['check-ref-format', '--branch', onBranch], 10_000)
    if (!ok.ok) throw new Error('"' + onBranch + '" is not a branch name git will take')
  }

  for (const repo of repos) {
    const base = input.bases?.[repo.id] || input.base || (await baseFor(repo.path))
    const branchTaken = await hasBranch(repo.path, slug)
    // Known to this clone as of its last fetch — the step below fetches it
    // again before anything is built on it.
    const onRemote = !!onBranch && !branchTaken && (await hasRemoteBranch(repo.path, slug))
    /** Nothing to fork: the branch is here, or on the remote to be tracked. */
    const reused = !!onBranch && (branchTaken || onRemote)

    if (branchTaken && !onBranch) {
      warnings.push(repo.name + ': branch "' + slug + '" already exists and will be reused as-is.')
    }
    // A branch named from a ticket is new more often than not: the warning is
    // for a branch someone picked expecting it to be there.
    if (onBranch && !reused && !input.ticket) {
      warnings.push(
        repo.name + ': no branch "' + slug + '" here or on origin — it is created from ' + base + '.',
      )
    }

    // Git allows a branch in one worktree at a time. A new folder cannot take
    // one that is out anywhere, the main checkout included; a switch in place
    // only minds the others.
    if (branchTaken) {
      const held = (await listWorktrees(repo.path)).find(
        (w) => w.branch === slug && (input.setup !== 'branch' || w.path !== repo.path),
      )
      if (held) {
        warnings.push(
          repo.name + ': "' + slug + '" is already checked out at ' + held.path +
            ' — git allows a branch in one worktree at a time, so the plan will stop there.' +
            (input.setup !== 'branch' && held.path === repo.path
              ? ' Switch that checkout to another branch first.'
              : ''),
        )
      }
    }

    // A branch that is already here has nothing to fetch: it is opened as it
    // stands, and catching it up is the topic's own verb afterwards.
    // Nor has a repository with no remote, whose base is its local branch.
    const remote = repo.git?.hasRemote !== false
    const fetched = reused ? (onRemote ? slug : null) : base
    if (fetched && remote) {
      steps.push({
        title: repo.name + ': fetch ' + fetched,
        command: 'git fetch origin ' + fetched,
        cwd: repo.path,
        destructive: false,
      })
    }

    if (input.setup === 'branch') {
      // A branch in the existing checkout. Switching back is the only honest
      // undo: deleting the branch could take a commit the agent already made.
      const dirty = (repo.git?.staged ?? 0) + (repo.git?.unstaged ?? 0)
      if (reused && dirty) {
        warnings.push(
          repo.name + ': ' + dirty + ' uncommitted change(s) come across to "' + slug +
            '". If any would be overwritten, git refuses and the plan stops there.',
        )
      }
      steps.push({
        title: repo.name + (reused ? ': switch to ' : ': create branch ') + slug,
        command: branchTaken && onBranch
          ? 'git switch ' + slug
          : onRemote
            ? 'git switch -c ' + slug + ' --track origin/' + slug
            : 'git switch -c ' + slug,
        cwd: repo.path,
        destructive: false,
        undo: [{ title: repo.name + ': switch back', command: 'git switch -', cwd: repo.path }],
      })
      continue
    }

    const target = join(rootPath!, basename(repo.path))
    if (existsSync(target)) {
      warnings.push(repo.name + ': ' + target + ' already exists; the plan will stop there.')
    }

    // Two steps rather than `worktree add -b`, so the rollback is exact: the
    // branch and the checkout come undone separately.
    if (!branchTaken) {
      steps.push({
        title: repo.name + (onRemote ? ': track origin/' : ': create branch ') + slug,
        command: onRemote
          ? 'git branch --track ' + slug + ' origin/' + slug
          : 'git branch ' + slug + ' ' + plans.baseRef(base, remote),
        cwd: repo.path,
        destructive: false,
        undo: [{ title: repo.name + ': delete branch ' + slug, command: 'git branch -D ' + slug, cwd: repo.path }],
      })
    }
    steps.push({
      title: repo.name + ': check out into ' + target,
      command: 'git worktree add ' + target + ' ' + slug,
      cwd: repo.path,
      destructive: false,
      undo: [
        { title: repo.name + ': remove the branch folder', command: 'git worktree remove --force ' + target, cwd: repo.path },
        { title: repo.name + ': prune', command: 'git worktree prune', cwd: repo.path },
      ],
    })
  }

  // §10 — the third global thing. Ports and hostnames are already scoped per
  // topic; without this the worktrees still share one database, so a
  // migration run by an agent in one breaks the other two.
  const dbEnv: Record<string, string> = {}
  if (input.cloneDatabase && input.setup !== 'branch') {
    for (const repo of repos) {
      const conn = database.connectionOf(repo.path)
      if (!conn || conn.engine === 'sqlite') continue
      if (!conn.local) {
        warnings.push(
          repo.name + ': ' + conn.database + ' is on ' + conn.host +
            ', not this machine — it is not copied, and the branch shares it.',
        )
        continue
      }
      const target = (await seed.contextFor({
        projectId: project.id,
        repoPath: repo.path,
        slug,
        tld: 'test',
        baseDb: conn.database,
      })).db
      const tools = await database.resolveTools(conn)
      const cloneSteps = database.clonePlan(conn, target, repo.path, tools)
      if (!cloneSteps.length) continue
      steps.push(...cloneSteps)
      Object.assign(dbEnv, database.envFor(conn))
      if (tools.missing.length) {
        warnings.push(
          repo.name + ': ' + tools.missing.join(', ') +
            ' not found — the clone will fail and the plan will stop there.',
        )
      } else {
        warnings.push(
          repo.name + ': ' + conn.database + ' is copied into ' + target +
            '. A large database makes this slow and costs the same disk again.',
        )
      }
    }
  }

  // §7 — `worktrees.setup`, resolved now so the question shows what will run.
  // Only for new folders: a branch switched in place is a checkout already set up.
  const setupLines =
    input.setup !== 'branch' && setupRunner.declared(project.id)
      ? await setupRunner.resolve(project.id, slug, [
          ...repos.map((r) => ({ repoName: r.repoName, cwd: join(rootPath!, basename(r.path)), mainPath: r.path })),
          { repoName: '', cwd: rootPath!, mainPath: null },
        ])
      : { lines: [], warnings: [], contexts: [] }
  warnings.push(...setupLines.warnings)

  if (input.setup !== 'branch') {
    warnings.push(
      'Under ' + rootPath + '. They take disk until the topic is closed.',
    )
  }
  if (repos.length > 1) {
    warnings.push(
      'A CONTEXT.md is created there to say how these repositories relate. ' +
        'Fill it in before an agent works across them.',
    )
  }

  // §5 — what creating it does to the ticket it is made from, asked of its tracker now.
  const move = isTracker(input.ticket?.provider) ? await tickets.plan(project.id, input.ticket.key, 'open') : null
  const tracker = move ? { ...move, projectId: project.id, topicId } : null

  const preview: PlanPreview = {
    planId: newId('plan_'),
    operation: 'topic.open',
    steps,
    warnings,
    ...(tracker ? { tracker } : {}),
    capturesRestorePoint: false,
    repos: repos.map((r) => r.name),
    ...(setupLines.lines.length ? { after: setupRunner.asSteps(setupLines.lines) } : {}),
  }

  plans.register(preview, {
    workspaceIds: repos.map((r) => r.id),
    // §16 — the database password reaches the client through here and nowhere
    // else: not in the previewed command, not in the journal, not in `ps`.
    ...(Object.keys(dbEnv).length ? { env: dbEnv } : {}),
    async onApplied() {
      store.save({
        id: topicId,
        projectId: project.id,
        name,
        slug,
        rootPath,
        state: 'stopped',
        setup: input.setup,
        ticket: input.ticket
          ? { ...input.ticket }
          : input.ticketUrl
            ? { provider: 'url', key: slug, title: name, status: 'open', url: input.ticketUrl }
            : null,
        review: null,
        mark: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      createMemory(topicId)
      if (rootPath) scaffold(rootPath, name, slug, repos)

      // §7 — only now do the worktrees exist to be seeded. Before this point
      // there is nowhere to put a `.env`; after it, the topic is bootable
      // rather than a checkout missing every file git refuses to track.
      if (input.setup !== 'branch') await runSeed(input, repos, slug, project.id)
      // The plan showed its setup lines with ports it only peeked at, since a
      // plan can be cancelled. Applied, they are this topic's to keep.
      for (const ctx of setupLines.contexts) await seed.claimPorts(project.id, ctx)

      append({
        type: 'topic.opened',
        projectId: project.id,
        payload: { topicId, name, slug, setup: input.setup, repos: repos.map((r) => r.name), rootPath },
      })
      await registry.reconcile(project.id)
      // Last, and not awaited: the worktrees are workspaces now, so the output
      // lands in their logs, and the topic is usable while it runs.
      void setupRunner.begin(topicId, project.id, rootPath, setupLines.lines)
    },
  })

  return { plan: preview, topicId }
}

/**
 * §5 — the approved proposal if the caller supplied one, otherwise whatever
 * the manifest already declares. Never the detected proposal on its own: a
 * detection nobody has seen must not write into someone's `.env`.
 */
async function runSeed(
  input: OpenTopicInput,
  repos: Workspace[],
  slug: string,
  projectId: string,
): Promise<void> {
  const approved = new Map((input.seed ?? []).map((p) => [p.repo, p]))

  for (const repo of repos) {
    const name = basename(repo.path)
    let proposal = approved.get(name) ?? null
    // Approved in the sheet, where its ports were only peeked at: the files
    // are about to be written with those numbers, so they are kept now.
    if (proposal) await seed.claimPorts(projectId, proposal.context)

    if (!proposal) {
      const detected = await seed.propose({ projectId, repoPath: repo.path, slug, claim: true })
      // Declared in the manifest is an answer already given; detected is a
      // question nobody was asked, and acting on it unasked is exactly the
      // guessing §5 warns about.
      if (detected.source !== 'manifest') continue
      proposal = detected
    }
    if (!proposal.files.length) continue

    const res = seed.applySeed(proposal)
    if (res.errors.length) {
      // Not fatal: a topic with three of four files carried is workable and
      // fixable, while unwinding three worktrees over one unreadable `.env`
      // is not. The journal has the detail either way.
      append({
        type: 'worktree.seeded',
        level: 'warn',
        payload: { repo: name, errors: res.errors },
      })
    }
  }

  // §5 — approve once. Written after the copies so a manifest is only updated
  // by something that actually worked.
  if (input.rememberSeed) {
    for (const proposal of input.seed ?? []) {
      if (!proposal.manifestPath || !proposal.files.length) continue
      seed.saveToManifest(proposal.manifestPath, [seed.toManifestEntry(proposal)])
    }
  }
}

async function hasBranch(repoPath: string, branch: string): Promise<boolean> {
  const r = await git(repoPath, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch], 10_000)
  return r.ok && !!r.stdout.trim()
}

async function hasRemoteBranch(repoPath: string, branch: string): Promise<boolean> {
  const r = await git(repoPath, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/' + branch], 10_000)
  return r.ok && !!r.stdout.trim()
}

/**
 * §6 — every topic has a memory from the moment it exists, whatever its setup:
 * the empty form, with a line under each heading saying what goes there. A
 * topic that is only a branch has no folder, so its memory lives with the
 * project's (`registry.topicMemoryFile`). Never overwrites one already there.
 */
function createMemory(topicId: string): void {
  const f = store.get(topicId)
  if (!f) return
  const file = registry.topicMemoryFile(f)
  if (existsSync(file)) return
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, memoryTemplate('topic', f.name), 'utf8')
}

/**
 * §7 — the instruction file without which "un agent multi-repo est plus
 * dangereux qu'utile", in the topic's own folder. (The memory beside it is
 * `createMemory`'s, for every topic.)
 */
function scaffold(rootPath: string, name: string, slug: string, repos: Workspace[]): void {
  mkdirSync(join(rootPath, '.cockpit'), { recursive: true })

  const contextFile = join(rootPath, 'CONTEXT.md')
  if (!existsSync(contextFile)) {
    writeFileSync(
      contextFile,
      [
        '# ' + name + ' — cross-repository context',
        '',
        'Read by every agent session scoped to more than one of these repositories.',
        'Until it says something true, an agent spanning them is more dangerous than',
        'useful (§7) — so fill it in before widening a session past one repo.',
        '',
        '## Repositories in this topic',
        '',
        ...repos.map((r) => '- `' + basename(r.path) + '/` — _(what it is, what it owns)_'),
        '',
        '## Who calls whom',
        '',
        '_(direction of the dependency, the API surface between them)_',
        '',
        '## Conventions that cross the boundary',
        '',
        '_(shared types, error shapes, naming, versioning)_',
        '',
        '## Do not touch',
        '',
        '_(generated files, vendored code, anything owned by another team)_',
        '',
        '---',
        '',
        'Branch: `' + slug + '` in every repository above.',
      ].join('\n'),
      'utf8',
    )
  }
}

/* ── started / stopped ───────────────────────────────────────────────────────
 * The part that decides whether several topics can actually be tested at
 * once. Ports are already global and deterministic (§11), so portable
 * runtimes coexist for free. Everything else is arbitrated here.
 */

export interface StartResult {
  ok: boolean
  detail: string
  /** Topics taken down to make room. */
  stoppedTopics: string[]
  /** Why it refused, when it did. */
  conflicts: string[]
  /**
   * §8 — one entry per repository that was asked to start, and what came of
   * it. A topic spanning three repositories where one server died is not
   * "started" and is not "failed" either; it is this list, and the window can
   * only say which one broke if it is told which one broke.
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

function workspacesOf(topicId: string): Workspace[] {
  return registry.allWorkspaces().filter((w) => w.topicId === topicId)
}

/**
 * §8 — `exclusive` is the flag that says "only one of these at a time on this
 * machine". Two live topics sharing an exclusive runtime is not a topic to
 * build, it is a state to refuse — with the offer to park the other one.
 */
function exclusiveConflicts(topicId: string, targets: Workspace[]): { ws: Workspace; holder: Topic | null }[] {
  const out: { ws: Workspace; holder: Topic | null }[] = []
  const impls = new Set(targets.filter((w) => w.runtime?.exclusive).map((w) => w.runtime!.impl))
  if (!impls.size) return out

  for (const w of registry.allWorkspaces()) {
    if (w.topicId === topicId) continue
    if (!w.runtime?.exclusive || !impls.has(w.runtime.impl)) continue
    if (w.runtime.status !== 'up' && w.runtime.status !== 'starting') continue
    out.push({ ws: w, holder: registry.allTopics().find((f) => f.id === w.topicId) ?? null })
  }
  return out
}

export async function start(topicId: string, force = false): Promise<StartResult> {
  const f = store.get(topicId)
  if (!f) throw new Error('unknown topic: ' + topicId)
  if (f.state === 'closed') {
    return {
      ok: false,
      detail: 'this topic is closed; re-open it before starting it',
      stoppedTopics: [],
      conflicts: [],
      servers: [],
    }
  }

  // §7 — a server started over a half-run `composer install` dies on
  // `vendor/autoload.php`; the setup is what makes the worktree startable.
  await setupRunner.settled(topicId)

  const targets = workspacesOf(topicId).filter((w) => w.runtime)
  if (!targets.length) {
    store.patch(topicId, (x) => {
      x.state = 'running'
    })
    return { ok: true, detail: 'nothing to start in this topic', stoppedTopics: [], conflicts: [], servers: [] }
  }

  const clashes = exclusiveConflicts(topicId, targets)
  if (clashes.length && !force) {
    // One line per holder, not per workspace: three worktrees of the same
    // topic holding the same runtime is one problem, not three.
    const seen = new Set<string>()
    const conflicts: string[] = []
    for (const c of clashes) {
      const key = (c.holder?.id ?? c.ws.id) + '/' + c.ws.runtime!.impl
      if (seen.has(key)) continue
      seen.add(key)
      conflicts.push(
        (c.holder?.name ?? c.ws.name) + ' is holding ' + c.ws.runtime!.impl + ', which runs one at a time',
      )
    }
    return {
      ok: false,
      stoppedTopics: [],
      conflicts,
      servers: [],
      detail: 'stop it first, or start with force to have Cockpit stop it for you',
    }
  }

  const stoppedTopics: string[] = []
  for (const c of clashes) {
    await runtime.down(c.ws)
    await registry.probeWorkspace(c.ws.id)
    const label = c.holder?.name ?? c.ws.name
    if (c.holder && c.holder.state !== 'stopped') {
      store.patch(c.holder.id, (x) => {
        x.state = 'stopped'
      })
      append({ type: 'topic.stopped', payload: { topicId: c.holder.id, reason: 'made room for ' + f.name } })
    }
    if (!stoppedTopics.includes(label)) stoppedTopics.push(label)
  }

  // In parallel, and that is not an optimisation: `up` now waits for each
  // server to answer, so starting a three-repository topic one at a time would
  // stack three timeouts into a wait long enough to look like a hang. The
  // servers are independent — the only thing that was not, the exclusive
  // runtime arbitration, has already happened above.
  const servers = await Promise.all(
    targets.map(async (w) => {
      const res = await runtime.up(w)
      await registry.probeWorkspace(w.id)
      return {
        workspaceId: w.id,
        name: w.name,
        impl: w.runtime!.impl,
        ok: res.ok,
        status: res.status,
        detail: res.detail,
        url: res.url,
        log: res.log,
        portable: w.runtime!.portable,
      }
    }),
  )

  const details = servers.flatMap((r) => [
    r.name + ': ' + r.detail,
    ...(r.portable ? [] : [r.name + ': ' + r.impl + ' is machine-local (§8) — this will not follow you elsewhere']),
  ])
  const failed = servers.filter((r) => !r.ok)

  // Running means at least one server came up. A topic where every server
  // died is not running, and marking it so would put a green dot on nothing.
  const anyUp = servers.some((r) => r.ok)
  store.patch(topicId, (x) => {
    x.state = anyUp ? 'running' : 'stopped'
  })
  append({
    type: 'topic.started',
    level: failed.length ? 'warn' : 'info',
    projectId: f.projectId,
    payload: { topicId, workspaces: targets.length, stoppedTopics, failed: failed.map((r) => r.name) },
  })
  return {
    ok: anyUp && !failed.length,
    detail: details.join('\n'),
    stoppedTopics,
    conflicts: [],
    servers: servers.map(({ portable: _p, ...rest }) => rest),
  }
}

/** Servers down, ports freed, worktrees untouched. Picking it back up is one click. */
export async function stop(topicId: string): Promise<{ ok: boolean; detail: string }> {
  const f = store.get(topicId)
  if (!f) throw new Error('unknown topic: ' + topicId)

  // Together: each waits for its servers to end, and one slow to leave should
  // not hold up asking the others.
  const details = await Promise.all(
    workspacesOf(topicId).filter((x) => x.runtime).map(async (w) => {
      const res = await runtime.down(w)
      await registry.probeWorkspace(w.id)
      return w.name + ': ' + res.detail
    }),
  )
  store.patch(topicId, (x) => {
    x.state = 'stopped'
  })
  append({ type: 'topic.stopped', projectId: f.projectId, payload: { topicId } })
  return { ok: true, detail: details.join('\n') || 'nothing was running' }
}

/**
 * §4 + §3.7 — the topic is the unit of work, so bringing it up to date is
 * one act, not one per repository.
 *
 * `onFailure: 'halt'` is the whole difference from every other multi-repo plan
 * here. Opening a topic is all-or-nothing because a half-created topic is
 * unusable; a half-rebased one is not — the repositories that replayed cleanly
 * are genuinely done, and rolling them back to "recover" from a conflict in
 * the third would be throwing away good work to tidy up.
 *
 * Re-running it is the way forward after a conflict is resolved: a branch
 * already replayed answers "up to date" and costs a fetch.
 *
 * A base per repository, by workspace id, wins over the one for all of them:
 * the same order `open` reads them in.
 */
export async function rebasePlan(
  topicId: string,
  base?: string,
  bases?: Record<string, string>,
): Promise<{ ok: boolean; detail: string; plan: PlanPreview | null }> {
  const f = store.get(topicId)
  if (!f) throw new Error('unknown topic: ' + topicId)
  if (f.state === 'closed') return { ok: false, detail: 'this topic is closed; re-open it first', plan: null }

  const repos = workspacesOf(topicId).filter((w) => w.repo)
  if (!repos.length) return { ok: false, detail: 'no repository in this topic', plan: null }

  // A repository mid-conflict cannot take another rebase, and saying so up
  // front beats a plan whose second step is guaranteed to fail.
  const blocked = repos.filter((w) => w.git?.headState === 'rebasing' || w.git?.headState === 'merging')
  if (blocked.length) {
    return {
      ok: false,
      plan: null,
      detail:
        blocked.map((w) => w.name + ' is mid-' + w.git!.headState).join(', ') +
        '. Finish or abort that first — the conflict panel has both.',
    }
  }

  const steps: PlanStep[] = []
  const warnings: string[] = []
  const names: string[] = []
  const published: string[] = []
  const targets: NonNullable<PlanPreview['targets']> = []
  const merged: string[] = []

  for (const w of repos) {
    const onto = bases?.[w.id] || base || (await baseFor(w.path))
    const branch = w.git?.branch ?? f.slug
    names.push(w.name)
    // Not every repository has to catch up, and which do depends on the base
    // each was given — so the plan says, rather than leaving it to be guessed.
    targets.push({ workspaceId: w.id, name: w.name, onto, behind: await countBehind(w.path, onto) })
    const remote = w.git?.hasRemote !== false
    if (remote) {
      steps.push({
        title: w.name + ': fetch ' + onto,
        command: 'git fetch origin ' + onto,
        cwd: w.path,
        destructive: false,
      })
    }
    // §4 — where work lands through a pull request (origin on GitHub or
    // Bitbucket), a published branch takes the base in by merge: a rebase
    // would force-push over the commits a reviewer has read, and their
    // comments with them.
    if (remote && w.git?.published && (await onHost(w.path))) {
      steps.push({
        title: w.name + ': merge ' + onto + ' into ' + branch,
        command: 'git merge --no-ff --autostash -m "Merge ' + onto + ' into ' + branch + '" ' + plans.baseRef(onto, remote),
        cwd: w.path,
        destructive: true,
      })
      merged.push(w.name)
    } else {
      steps.push(...plans.rebaseStep(w.path, branch, onto, remote))
      if (w.git?.upstream === 'origin/' + branch) published.push(w.name)
    }
  }
  if (merged.length) {
    warnings.push(
      (merged.length === repos.length ? '' : merged.join(', ') + ': ') +
        'The pull request is under review, so the base is merged in rather than replayed under it: one merge commit, a plain push, and nothing the reviewer read is rewritten.',
    )
  }

  if (published.length) {
    warnings.push(
      (published.length === repos.length ? '' : published.join(', ') + ': ') + plans.REWRITES_ORIGIN,
    )
  }
  if (repos.some((w) => (w.git?.staged ?? 0) + (w.git?.unstaged ?? 0) > 0)) {
    warnings.push(
      'Uncommitted changes are set aside and put back when each rebase ends, abort included.',
    )
  }
  warnings.push(
    'It stops at the first conflict and keeps what already replayed. Resolve, then run it again.',
  )

  const preview: PlanPreview = {
    planId: newId('plan_'),
    operation: 'topic.rebase',
    steps,
    warnings,
    capturesRestorePoint: true,
    repos: names,
    targets,
    onFailure: 'halt',
  }

  plans.register(preview, { workspaceIds: repos.map((w) => w.id) })
  return { ok: true, detail: 'plan ready', plan: preview }
}

/**
 * §4 — the verb the lifecycle was missing.
 *
 * A topic could be opened, worked in, rebased and closed, and nothing in
 * Cockpit ever put it back on the main branch. `merge` goes the other way —
 * it brings the base *into* the branch to catch it up — so the last step,
 * the one that makes the work count, was "go to a terminal". This is that
 * step: for every repository the topic spans, take its main checkout to the
 * base branch, fast-forward it, and merge the topic branch into it.
 *
 * It runs in the MAIN checkout, never in the worktree. Git will not have one
 * branch checked out twice, and the main checkout is already sitting on the
 * base — which is precisely what the worktree layout buys.
 */
/**
 * §4 — the topic's branches go to the remote, in one act.
 *
 * The counterpart of the thing the commit box stopped doing. A message is
 * written per repository because each repository's diff is its own; a push
 * carries no words at all, so there is nothing to be wrong about doing them
 * together — and "↑2" on the topic row, made of "↑1" and "↑1", was already
 * telling you it was one number.
 *
 * The branch is pushed from the worktree it is checked out in, not from the
 * main checkout: unlike `merge`, nothing here needs the base.
 */
export async function pushPlan(
  topicId: string,
): Promise<{ ok: boolean; detail: string; plan: PlanPreview | null }> {
  const f = store.get(topicId)
  if (!f) throw new Error('unknown topic: ' + topicId)

  const trees = workspacesOf(topicId).filter((w) => w.repo && w.kind !== 'group')
  if (!trees.length) return { ok: false, detail: 'no repository in this topic', plan: null }
  return pushPlanOf(trees)
}

/**
 * §7 — the same push, for the repositories a project conversation is on: each
 * main checkout's current branch to origin. Protection still applies per
 * repository (`pushRefusal`), so a protected base sits out and says why.
 */
export async function pushPlanForWorkspaces(
  workspaceIds: string[],
): Promise<{ ok: boolean; detail: string; plan: PlanPreview | null }> {
  const trees = workspaceIds
    .map((id) => registry.requireWorkspace(id))
    .filter((w) => w.repo && w.kind !== 'group')
  if (!trees.length) return { ok: false, detail: 'no repository to push', plan: null }
  return pushPlanOf(trees)
}

async function pushPlanOf(
  trees: Workspace[],
): Promise<{ ok: boolean; detail: string; plan: PlanPreview | null }> {
  const steps: PlanStep[] = []
  const warnings: string[] = []
  const names: string[] = []
  const ids: string[] = []
  /** Repositories whose branch origin has never seen. */
  const firsts: string[] = []

  // Probed side by side, then read in order: one after another, a push over
  // five repositories kept its dialog waiting for five probes end to end.
  const probed = await Promise.all(trees.map((t) => registry.refreshGit(t.id)))
  for (const [i, tree] of trees.entries()) {
    const fresh = probed[i] ?? tree
    const g = fresh.git
    if (!g) continue

    if (!g.branch) {
      warnings.push(fresh.name + ': detached HEAD — nothing to push.')
      continue
    }
    // Nowhere to push to is not a first push waiting to happen.
    if (!g.hasRemote) continue
    // Level with its own remote. A branch origin has never seen is not that,
    // whatever its count says — the count is the base's until the first push.
    const first = g.published === false
    if (!first && g.ahead === 0) continue

    // §16 — this repository sits the push out and says why; the others go.
    const refusal = await pushRefusal(fresh, g.branch)
    if (refusal) {
      warnings.push(refusal)
      continue
    }

    // Diverged: the remote has commits this branch does not. Force-with-lease
    // is what `git.plan` does for one repository and the reasoning is the same
    // — but across a topic it is worth naming the repository it applies to.
    //
    // `own` for the same reason it is there: a topic branch tracks
    // `origin/<base>` until it is pushed, so `behind` is the base's distance
    // and forcing on it would rewrite a remote branch that does not exist.
    const own = g.upstream === 'origin/' + g.branch
    const force = own && g.behind > 0 && g.ahead > 0
    // Somebody else's commits are not this push's to replace: it sits out.
    const stranger = force ? plans.pushOverwrites(g.branch, g.incoming) : null
    if (stranger) {
      warnings.push(fresh.name + ': ' + stranger)
      continue
    }
    steps.push({
      title: force
        ? fresh.name + ': force-push (with lease) ' + g.branch
        : first
          ? fresh.name + ': create ' + g.branch + ' on origin and push it'
          : fresh.name + ': push ' + g.branch + ' (' + g.ahead + ' commit(s))',
      command: force ? plans.FORCE_PUSH + g.branch : 'git push -u origin ' + g.branch,
      cwd: fresh.path,
      destructive: force,
    })
    if (force) warnings.push(fresh.name + ': ' + plans.forcePushWarning(g.branch, g.behind))
    if (first) firsts.push(fresh.name)
    names.push(fresh.name)
    ids.push(fresh.id)
  }

  if (!steps.length) {
    return {
      ok: false,
      detail: warnings.join(' ') || 'nothing to push — every branch is level with its remote',
      plan: null,
    }
  }

  // Ahead of the rest: it is what this push does that the next one will not.
  if (firsts.length) {
    warnings.unshift(
      firsts.length === names.length
        ? plans.FIRST_PUSH
        : 'First push in ' + firsts.join(', ') + ': the branch is created on origin there.',
    )
  }

  // §16 — a push is the one thing agents may never do, and the reason is that
  // it is the first step that leaves this machine. A person doing it should be
  // told the same thing.
  warnings.push(
    'This is the step that leaves your machine: ' + names.length +
      (names.length === 1 ? ' repository pushes' : ' repositories push') +
      ' to origin. Nothing is merged anywhere by it.',
  )
  // Side by side unless one of them is a force-push: that one keeps the old
  // order and stops at the first refusal (plans.ts `runsTogether`).
  const together = steps.length > 1 && !steps.some((s) => s.destructive)
  if (steps.length > 1) {
    warnings.push(
      together
        ? 'Repositories push side by side; one that is refused does not stop the others, and the ones that went are kept.'
        : 'Repositories push in order and it stops at the first refusal, keeping the ones that went.',
    )
  }

  const preview: PlanPreview = {
    planId: newId('plan_'),
    operation: 'topic.push',
    steps,
    warnings,
    // A restore point anchors local commits, and a push moves nothing local.
    capturesRestorePoint: false,
    repos: names,
    // Two repositories pushed and one refused is two repositories correctly
    // pushed. Un-pushing them to "recover" would be a rewrite of the remote.
    onFailure: 'halt',
  }
  plans.register(preview, { workspaceIds: ids, concurrent: together })
  return { ok: true, detail: names.join(', '), plan: preview }
}

/**
 * §7 — the project's pull: each repository's current branch brought level with
 * its own branch on origin, the per-repository `pull` (plans.ts) over all of
 * them at once.
 *
 * Fetched first, on purpose and not throttled: the counts the bar shows are as
 * old as the last background fetch, and a person pressing Pull is asking what
 * origin holds now. A repository with nothing incoming sits out silently; one
 * whose branch has no branch of its own on origin sits out and says why.
 */
export async function pullPlanForWorkspaces(
  workspaceIds: string[],
): Promise<{ ok: boolean; detail: string; plan: PlanPreview | null }> {
  const trees = workspaceIds
    .map((id) => registry.requireWorkspace(id))
    .filter((w) => w.repo && w.kind !== 'group' && w.git?.hasRemote !== false)
  if (!trees.length) return { ok: false, detail: 'no repository with a remote to pull from', plan: null }

  await Promise.all(trees.map((t) => fetchRemote(t.path, { force: true }).catch(() => false)))
  const probed = await Promise.all(trees.map((t) => registry.refreshGit(t.id)))

  const steps: PlanStep[] = []
  const warnings: string[] = []
  const names: string[] = []
  const ids: string[] = []
  const replayed: string[] = []
  /** A fast-forward over uncommitted changes, which git may refuse. */
  let dirtyForwards = false
  for (const [i, tree] of trees.entries()) {
    const fresh = probed[i] ?? tree
    const g = fresh.git
    if (!g) continue
    if (g.operation) {
      warnings.push(fresh.name + ': in the middle of a ' + g.operation + '. Finish or abort it first.')
      continue
    }
    if (!g.branch) {
      warnings.push(fresh.name + ': detached HEAD, no branch to pull.')
      continue
    }
    // A branch that tracks the base, or nothing, has no branch of its own on
    // origin: Catch up is its verb, and a first push comes before any pull.
    if (g.upstream !== 'origin/' + g.branch) continue
    if (g.incoming === 0) continue

    // One step per repository, so the plan can run them side by side
    // (`runsTogether`): `git pull` is the fetch and the merge in one.
    const replay = g.ahead > 0
    steps.push({
      title: replay
        ? fresh.name + ': replay your ' + g.ahead + ' commit(s) on top of ' + g.upstream
        : fresh.name + ': fast-forward ' + g.branch + ' (' + g.incoming + ' commit(s))',
      command: replay
        ? 'git pull --rebase --autostash origin ' + g.branch
        : 'git pull --ff-only origin ' + g.branch,
      cwd: fresh.path,
      destructive: replay,
    })
    if (replay) replayed.push(fresh.name)
    else if (g.staged + g.unstaged > 0) dirtyForwards = true
    names.push(fresh.name)
    ids.push(fresh.id)
  }

  if (!steps.length) {
    return {
      ok: false,
      detail: warnings.join(' ') || 'nothing to pull, every branch is level with origin',
      plan: null,
    }
  }

  if (replayed.length) {
    warnings.push(
      (replayed.length === names.length ? '' : replayed.join(', ') + ': ') +
        'Your commits there are not on origin yet, so they are replayed on top of what arrived. Uncommitted changes are set aside and put back.',
    )
  }
  if (dirtyForwards) {
    warnings.push('A fast-forward refuses over changes git would have to overwrite; commit or stash them if it stops.')
  }
  const together = steps.length > 1 && !steps.some((s) => s.destructive)
  if (steps.length > 1) {
    warnings.push(
      together
        ? 'Repositories pull side by side; one that stops does not stop the others.'
        : 'Repositories pull in order and it stops at the first one that cannot, keeping the ones that went.',
    )
  }

  const preview: PlanPreview = {
    planId: newId('plan_'),
    operation: 'topic.pull',
    steps,
    warnings,
    capturesRestorePoint: replayed.length > 0,
    repos: names,
    onFailure: 'halt',
  }
  plans.register(preview, { workspaceIds: ids, concurrent: together })
  return { ok: true, detail: names.join(', '), plan: preview }
}

export async function mergePlan(
  topicId: string,
  /**
   * `base` for every repository; `bases`, by the topic's workspace id, for one
   * that lands somewhere else. Neither named, each its own base.
   */
  opts: { push?: boolean; base?: string; bases?: Record<string, string> } = {},
): Promise<{ ok: boolean; detail: string; plan: PlanPreview | null; needsCatchUp?: boolean }> {
  const f = store.get(topicId)
  if (!f) throw new Error('unknown topic: ' + topicId)
  if (f.state === 'closed') return { ok: false, detail: 'this topic is closed; re-open it first', plan: null }

  const trees = workspacesOf(topicId).filter((w) => w.repo && w.kind !== 'group')
  if (!trees.length) return { ok: false, detail: 'no repository in this topic', plan: null }

  const mains = registry.allWorkspaces(f.projectId).filter((w) => w.kind === 'main' && w.repo)
  const steps: PlanStep[] = []
  const warnings: string[] = []
  const names: string[] = []
  const blockers: string[] = []
  /** §9 — what the topic changes, as `covers:` names code; read now, while the base is still behind. */
  const changed: string[] = []
  let sentTo: string | null = null
  /** Every branch something lands on: one, nearly always. */
  const landsOn = new Set<string>()
  /** Repositories whose branch would stop on a conflict against the base. */
  const conflicted: string[] = []
  /** Main checkouts on the base with edits git sets aside for the merge. */
  const setAside: string[] = []
  /** Where each base was before a merge done aside, which no restore point covers. */
  const movedFrom: string[] = []

  for (const tree of trees) {
    // A worktree's own main checkout is the one with the same folder name; for
    // a C1 topic the "tree" IS the main checkout and the two coincide.
    const main = mains.find((m) => basename(m.path) === basename(tree.path)) ?? null
    if (!main) {
      blockers.push(tree.name + ': cannot find its main checkout')
      continue
    }

    // Everything that would make the merge lie about what it merged.
    if ((tree.git?.staged ?? 0) + (tree.git?.unstaged ?? 0) > 0) {
      blockers.push(tree.name + ': uncommitted changes — commit them first')
    }
    if (tree.git?.headState === 'rebasing' || tree.git?.headState === 'merging') {
      blockers.push(tree.name + ': mid-' + tree.git.headState + ', finish or abort it first')
    }
    const base = opts.bases?.[tree.id] || opts.base || (await baseFor(main.path))
    const branch = tree.git?.branch ?? f.slug
    if (branch === base) {
      warnings.push(tree.name + ' is already on ' + base + ' — nothing to land.')
      continue
    }
    names.push(main.name)
    sentTo ??= base
    landsOn.add(base)
    const diff = await git(main.path, ['diff', '--name-only', base + '...' + branch], 30_000)
    if (diff.ok) for (const rel of diff.stdout.split('\n').filter(Boolean)) changed.push(docsSignals.projectPath(main.id, rel))

    // No remote: the local base is the only one there is, and it is current.
    const remote = main.git?.hasRemote !== false
    const onto = remote ? 'origin/' + base : base
    if (remote) await git(main.path, ['fetch', 'origin', base], 60_000)

    // §3.7 — a Send that would stop on a conflict is refused before it starts.
    // Resolving belongs in the topic, where the branch is yours and the
    // Conflicts tool is: Catch up brings the base in, then Send has nothing
    // left to argue about.
    const clash = await git(main.path, ['merge-tree', '--write-tree', '--quiet', onto, branch], 30_000)
    if (clash.code === 1) {
      conflicted.push(tree.name)
      continue
    }

    /**
     * §4 — the main checkout is somebody's place of work, and Send used to
     * take it over: switch it to the base, merge there, and leave it there.
     * Uncommitted work on another branch blocked the whole Send, and a clean
     * checkout came back on a branch nobody had asked for.
     *
     * On the base already, it merges there and git sets any edits aside and
     * puts them back (`--autostash`). Anywhere else, the base is checked out
     * in a folder of its own for the length of the merge and then removed:
     * the main checkout, its branch and its edits are never touched.
     */
    const dirtyMain = (main.git?.staged ?? 0) + (main.git?.unstaged ?? 0) > 0
    const onBase = main.git?.branch === base
    let cwd = main.path
    let aside: string | null = null
    if (!onBase) {
      const held = (await listWorktrees(main.path)).find((w) => w.branch === base && w.path !== main.path)
      if (held && !held.path.includes('/.send/')) {
        blockers.push(main.name + ': ' + base + ' is checked out at ' + held.path + '. Send from there, or switch it off ' + base)
        continue
      }
      // A folder left by a Send that stopped halfway is Cockpit's own; it goes.
      if (held) await git(main.path, ['worktree', 'remove', '--force', held.path], 30_000)
      aside = join(plans.worktreeRoot(main.path), '.send', f.slug + '-' + basename(main.path))
      cwd = aside
      const was = (await git(main.path, ['rev-parse', '--short', base], 5_000)).stdout.trim()
      if (was) movedFrom.push(main.name + ': ' + base + ' was at ' + was)
      steps.push({
        title: main.name + ': check out ' + base + ' aside',
        command: 'git worktree add ' + aside + ' ' + base,
        cwd: main.path,
        destructive: false,
      })
    } else if (dirtyMain) {
      setAside.push(main.name)
    }
    if (remote) {
      steps.push({
        title: main.name + ': fast-forward ' + base,
        command: 'git merge --ff-only ' + (onBase && dirtyMain ? '--autostash ' : '') + onto,
        cwd,
        destructive: false,
      })
    }
    steps.push({
      title: main.name + ': merge ' + branch + ' into ' + base,
      command: 'git merge --no-ff ' + (onBase && dirtyMain ? '--autostash ' : '') + branch + ' -m "Merge ' + f.name.replace(/"/g, '') + '"',
      cwd,
      destructive: true,
    })
    if (opts.push && remote) {
      // §16 — a Send only adds a merge, which a protected base takes; what
      // would stop the push is a commit already sitting on it from elsewhere.
      const refusal = await pushRefusal(main, base)
      if (refusal) blockers.push(refusal)
      steps.push({
        title: main.name + ': push ' + base,
        command: 'git push origin ' + base,
        cwd,
        destructive: true,
      })
    }
    if (aside) {
      steps.push({
        title: main.name + ': remove the folder ' + base + ' was checked out in',
        command: 'git worktree remove ' + aside,
        cwd: main.path,
        destructive: false,
      })
    }
  }

  if (conflicted.length) {
    return {
      ok: false,
      detail:
        conflicted.join(', ') + ' would conflict with ' + (sentTo ?? opts.base ?? 'the base') +
        '. Catch up first and resolve it in the topic, then Send.',
      plan: null,
      needsCatchUp: true,
    }
  }
  if (setAside.length) {
    warnings.push(setAside.join(', ') + ': the uncommitted changes there are set aside for the merge and put back after it.')
  }
  if (movedFrom.length) {
    warnings.push('The main checkout stays on its branch, untouched; the base is merged in a folder of its own. ' + movedFrom.join('; ') + '.')
  }

  if (blockers.length) return { ok: false, detail: blockers.join('; '), plan: null }
  if (!steps.length) {
    return { ok: false, detail: warnings.join(' ') || 'nothing to land', plan: null }
  }

  warnings.push(
    '--no-ff, so the topic stays one identifiable merge in the history of ' +
      (landsOn.size === 1 ? [...landsOn][0] : 'each base') + ' rather than a scatter of commits.',
  )
  if (!opts.push) {
    warnings.push('Nothing is pushed. The merge is local until you push it yourself.')
  }

  // §5 — the work is on its base: its ticket is done, by the workflow's word for it.
  const move = isTracker(f.ticket?.provider) ? await tickets.plan(f.projectId, f.ticket.key, 'merge') : null
  const tracker = move ? { ...move, projectId: f.projectId, topicId } : null

  const preview: PlanPreview = {
    planId: newId('plan_'),
    operation: 'topic.merge',
    steps,
    warnings,
    ...(tracker ? { tracker } : {}),
    // A restore point anchors the checkout's HEAD; a merge done aside moves
    // a branch the checkout is not on, so it would anchor nothing (see `movedFrom`).
    capturesRestorePoint: steps.some((st) => st.destructive && mains.some((m) => m.path === st.cwd)),
    repos: names,
    // A half-landed topic is two repositories genuinely merged and one
    // conflicted, which is a state to finish — not one to undo.
    onFailure: 'halt',
  }
  plans.register(preview, {
    workspaceIds: mains.map((m) => m.id),
    // §9 — the work is final now: the pages it may have made untrue are
    // offered for an update, in the conversation that did it.
    onApplied: () => {
      try {
        docsSignals.offerAfterSend({
          projectId: f.projectId,
          topicId,
          conversations: agents.listForTopic(topicId),
          changed,
          label: 'Sent to ' + (sentTo ?? 'the base'),
        })
      } catch {
        /* the docs are a courtesy here: a failure must not fail the Send */
      }
      // §6 — what the topic built is in the base now: its memory's notes on
      // it are the code's to say. Drawn in its latest conversation.
      memoryTidy.soon(memoryTidy.topicHome(topicId), 'sent', agents.listForTopic(topicId)[0]?.id ?? null)
    },
  })
  return { ok: true, detail: 'plan ready', plan: preview }
}

/**
 * The folder an inferred topic is *already* laid out in, or null.
 *
 * An inference knows nothing about layout: it grouped worktrees that happen to
 * share a branch name, wherever they sit. But a group whose every member is
 * exactly where Cockpit would have put it — `worktrees/<slug>/<repo>` §(21.4)
 * — has a parent folder that *is* the topic root, and claiming it is the
 * difference between a topic that can hold a memory and one that cannot (§7).
 *
 * All or nothing: one member elsewhere and there is no single folder to claim,
 * so the topic is adopted without one rather than with a guess.
 */
function laidOutRoot(f: Topic): string | null {
  const wss = workspacesOf(f.id).filter((w) => w.kind === 'worktree')
  if (!wss.length) return null

  const repos = registry.allWorkspaces(f.projectId).filter((w) => w.kind === 'main' && w.repo)
  let root: string | null = null
  for (const w of wss) {
    const owner = repos.find((m) => basename(m.path) === basename(w.path))
    if (!owner) return null
    if (resolve(plans.topicWorktreePath(owner.path, f.slug)) !== resolve(w.path)) return null
    const candidate = resolve(plans.topicRootPath(owner.path, f.slug))
    if (root && candidate !== root) return null
    root = candidate
  }
  return root && existsSync(root) ? root : null
}

/**
 * §4 — the inference promoted to an object, which is the only thing it was
 * ever missing.
 *
 * `deriveTopics` groups worktrees that share a branch name so the list reads
 * as the work rather than as N checkouts; what it cannot do is persist the
 * claim that they *are* one piece of work, because nothing said so. Every verb
 * past "open a conversation" reads the record — start, close, rename, delete
 * all begin with `store.get` — so an inferred topic has none of them, and the
 * menus drop them rather than disable them (§3.9).
 *
 * Adopting writes that record and stops. No branch is created, nothing is
 * checked out, nothing moves on disk: membership is probed by branch name
 * exactly as it was a moment earlier (§3.4), and the id is the same
 * `stableId('feat', project, slug)` the inference used, so the selection, the
 * conversations aimed at it and the journal all survive the promotion.
 */
export async function adopt(topicId: string): Promise<{ ok: boolean; detail: string }> {
  const f = registry.getTopic(topicId)
  if (!f) throw new Error('unknown topic: ' + topicId)
  if (!f.derived) return { ok: true, detail: '"' + f.name + '" is already on the record' }

  // A closed record holding this branch is why the leftovers were re-derived
  // in the first place (see `deriveTopics`); adopting over it would hide it
  // for good. Reopening is the verb for that one.
  const clash = store.bySlug(f.projectId, f.slug)
  if (clash) {
    return {
      ok: false,
      detail:
        '"' + clash.name + '" already holds the branch ' + f.slug +
        (clash.state === 'closed' ? ' — it is closed, so reopen it rather than taking it over' : ''),
    }
  }

  const rootPath = laidOutRoot(f)
  const wss = workspacesOf(f.id)
  const now = Date.now()

  store.save({
    id: f.id,
    projectId: f.projectId,
    name: f.name,
    slug: f.slug,
    rootPath,
    // Parked, never running: the record is new, and claiming its servers are
    // up because something is listening would be the invention §3.4 forbids.
    state: 'stopped',
    // What was found, not what was arranged: a folder per repository is the
    // most an inference can attest to — whether seeds were carried or servers
    // ever came up is not written anywhere it could read.
    setup: 'isolated',
    ticket: f.ticket,
    review: f.review,
    mark: null,
    createdAt: now,
    updatedAt: now,
  })

  // Only when the folder is genuinely the topic's own. Idempotent, and it adds
  // the two files §7 asks for without touching anything already there.
  createMemory(topicId)
  if (rootPath) scaffold(rootPath, f.name, f.slug, wss)

  append({
    type: 'topic.adopted',
    projectId: f.projectId,
    payload: { topicId, name: f.name, slug: f.slug, rootPath, repos: wss.map((w) => w.name) },
  })
  await registry.reconcile(f.projectId)

  return {
    ok: true,
    detail: rootPath
      ? 'taken over — it can now be renamed, parked, closed and deleted, and its folder holds the memory'
      : 'taken over — it can now be renamed, parked, closed and deleted',
  }
}

/* ── its repositories, after it exists ──────────────────────────────────────
 * A topic's members are probed, never stored (registry.deriveTopics): the
 * checkouts in its folder. So widening one is a checkout added there, and
 * narrowing one is a checkout taken out of it. The record does not change.
 */

/** The topic's own checkouts, by the repository folder they are named after. */
function memberNames(topicId: string): Set<string> {
  return new Set(workspacesOf(topicId).filter((w) => w.kind === 'worktree').map((w) => basename(w.path)))
}

/** The repositories of the project a topic could still take in. */
export function addableRepos(topicId: string): Workspace[] {
  const f = store.get(topicId)
  if (!f || !f.rootPath) return []
  const have = memberNames(topicId)
  return mains(f.projectId).filter((r) => !have.has(basename(r.path)))
}

/** The CONTEXT.md line for one repository, as `scaffold` writes it. */
function contextLine(name: string): string {
  return '- `' + name + '/` — _(what it is, what it owns)_'
}

function contextAdd(rootPath: string, names: string[]): void {
  const file = join(rootPath, 'CONTEXT.md')
  const text = readIfPresent(file)
  if (!text) return
  const missing = names.filter((n) => !text.includes('- `' + n + '/`'))
  if (!missing.length) return
  const lines = text.split('\n')
  // After the last repository line of the list, or under its heading.
  let at = -1
  for (let i = 0; i < lines.length; i++) if (/^- `[^`]+\/`/.test(lines[i]!)) at = i
  if (at < 0) at = lines.findIndex((l) => l.startsWith('## Repositories in this topic')) + 1
  if (at <= 0) return
  lines.splice(at + 1, 0, ...missing.map(contextLine))
  writeFileSync(file, lines.join('\n') + '\n', 'utf8')
}

/** Only the untouched template line goes: a line someone filled in is theirs. */
function contextRemove(rootPath: string, name: string): void {
  const file = join(rootPath, 'CONTEXT.md')
  const text = readIfPresent(file)
  if (!text) return
  const next = text.split('\n').filter((l) => l !== contextLine(name))
  if (next.join('\n') !== text) writeFileSync(file, next.join('\n') + '\n', 'utf8')
}

export interface AddReposInput {
  topicId: string
  repoWorkspaceIds: string[]
  /** The base for every new branch; each repository's own otherwise. */
  base?: string
  bases?: Record<string, string>
}

/**
 * A repository taken into a topic that already exists: the topic's branch,
 * checked out in the topic's folder beside the others. The same steps as
 * `openPlan`, for the repositories named, and the branch is reused where it
 * is already there or on origin, as opening on an existing branch does.
 */
export async function addReposPlan(input: AddReposInput): Promise<{ plan: PlanPreview }> {
  const f = store.get(input.topicId)
  if (!f) throw new Error('unknown topic: ' + input.topicId)
  if (f.state === 'closed') throw new Error('this topic is closed; reopen it first')
  if (!f.rootPath) {
    throw new Error('this topic switched its repositories in place, so it has no folder to add one to')
  }
  const slug = f.slug
  const have = memberNames(f.id)
  const repos = mains(f.projectId, input.repoWorkspaceIds).filter((r) => !have.has(basename(r.path)))
  if (!repos.length) throw new Error('every repository named is already in this topic')

  const steps: PlanStep[] = []
  const warnings: string[] = []

  for (const repo of repos) {
    const base = input.bases?.[repo.id] || input.base || (await baseFor(repo.path))
    const branchTaken = await hasBranch(repo.path, slug)
    const onRemote = !branchTaken && (await hasRemoteBranch(repo.path, slug))
    const remote = repo.git?.hasRemote !== false

    if (branchTaken) {
      warnings.push(repo.name + ': the branch ' + slug + ' is already here and is used as it stands.')
      const held = (await listWorktrees(repo.path)).find((w) => w.branch === slug)
      if (held) {
        warnings.push(
          repo.name + ': ' + slug + ' is checked out at ' + held.path +
            '. Git allows a branch in one folder at a time, so the plan will stop there.',
        )
      }
    }

    const fetched = branchTaken ? null : onRemote ? slug : base
    if (fetched && remote) {
      steps.push({
        title: repo.name + ': fetch ' + fetched,
        command: 'git fetch origin ' + fetched,
        cwd: repo.path,
        destructive: false,
      })
    }

    const target = join(f.rootPath, basename(repo.path))
    if (existsSync(target)) {
      warnings.push(repo.name + ': ' + target + ' already exists; the plan will stop there.')
    }
    if (!branchTaken) {
      steps.push({
        title: repo.name + (onRemote ? ': track origin/' : ': create branch ') + slug,
        command: onRemote
          ? 'git branch --track ' + slug + ' origin/' + slug
          : 'git branch ' + slug + ' ' + plans.baseRef(base, remote),
        cwd: repo.path,
        destructive: false,
        undo: [{ title: repo.name + ': delete branch ' + slug, command: 'git branch -D ' + slug, cwd: repo.path }],
      })
    }
    steps.push({
      title: repo.name + ': check out into ' + target,
      command: 'git worktree add ' + target + ' ' + slug,
      cwd: repo.path,
      destructive: false,
      undo: [
        { title: repo.name + ': remove the branch folder', command: 'git worktree remove --force ' + target, cwd: repo.path },
        { title: repo.name + ': prune', command: 'git worktree prune', cwd: repo.path },
      ],
    })
  }

  const setupLines = setupRunner.declared(f.projectId)
    ? await setupRunner.resolve(
        f.projectId,
        slug,
        repos.map((r) => ({ repoName: r.repoName, cwd: join(f.rootPath!, basename(r.path)), mainPath: r.path })),
      )
    : { lines: [], warnings: [], contexts: [] }
  warnings.push(...setupLines.warnings)

  const preview: PlanPreview = {
    planId: newId('plan_'),
    operation: 'topic.add',
    steps,
    warnings,
    capturesRestorePoint: false,
    repos: repos.map((r) => r.name),
    ...(setupLines.lines.length ? { after: setupRunner.asSteps(setupLines.lines) } : {}),
  }

  plans.register(preview, {
    workspaceIds: repos.map((r) => r.id),
    async onApplied() {
      contextAdd(f.rootPath!, repos.map((r) => basename(r.path)))
      // Only what the manifest declares: nobody was shown a detected seed here.
      await runSeed({ projectId: f.projectId, name: f.name, setup: 'isolated' }, repos, slug, f.projectId)
      for (const ctx of setupLines.contexts) await seed.claimPorts(f.projectId, ctx)
      store.patch(f.id, () => {})
      append({
        type: 'topic.repos_added',
        projectId: f.projectId,
        payload: { topicId: f.id, repos: repos.map((r) => r.name) },
      })
      await registry.reconcile(f.projectId)
      void setupRunner.begin(f.id, f.projectId, f.rootPath, setupLines.lines)
    },
  })

  return { plan: preview }
}

export interface RemoveRepoInput {
  topicId: string
  /** The topic's checkout to take out. */
  workspaceId: string
  /** Delete the topic's branch in that repository too. */
  deleteBranch: boolean
  /** Proceed over commits that would be lost with the branch. */
  force?: boolean
}

/**
 * One repository out of a topic: its checkout goes, the rest of the topic
 * stays. The branch stays unless asked, so its commits stay reachable. Like
 * `deletePlan` it discards what stands in the folder rather than refusing,
 * and says so first; only losing commits needs `force`.
 */
export async function removeRepoPlan(
  input: RemoveRepoInput,
): Promise<{ ok: boolean; detail: string; warnings: string[]; forceable: boolean; plan: PlanPreview | null }> {
  const f = store.get(input.topicId)
  if (!f) throw new Error('unknown topic: ' + input.topicId)
  const all = workspacesOf(f.id).filter((w) => w.kind === 'worktree')
  const w = all.find((x) => x.id === input.workspaceId)
  if (!w) throw new Error('that checkout is not one of this topic\'s')
  const no = (detail: string, forceable = false) => ({ ok: false, detail, warnings: [], forceable, plan: null })
  if (all.length < 2) return no('it is the only repository left in this topic. Delete the topic instead.')

  const owner = registry
    .allWorkspaces(f.projectId)
    .find((m) => m.kind === 'main' && m.repo && basename(m.path) === basename(w.path)) ?? null
  const cwd = owner?.path ?? w.path
  const warnings: string[] = []

  if (input.deleteBranch && w.git?.hasUnpushedWork && !input.force) {
    return no(
      'these commits exist nowhere but this machine: ' + (await unpushedSubjects(w.path)).join(', ') +
        '. Push them first, or remove it and lose them.',
      true,
    )
  }

  const steps: PlanStep[] = [...(await removeCheckoutSteps(w.name, w.path, cwd))]

  if (input.deleteBranch && owner) {
    const merged = await isMerged(owner.path, f.slug, await baseFor(owner.path))
    if (merged !== null) {
      if (!merged && !input.force) {
        return no(
          'the branch ' + f.slug + ' in ' + w.name + ' holds commits not merged into the base. ' +
            'Deleting it loses them for good.',
          true,
        )
      }
      if (!merged) warnings.push(w.name + ': UNMERGED commits will be lost. Nothing can bring them back.')
      steps.push({
        title: w.name + ': delete branch ' + f.slug + (merged ? '' : ' (UNMERGED)'),
        command: 'git branch -D ' + f.slug,
        cwd: owner.path,
        destructive: true,
      })
    }
  }

  const changes = (w.git?.staged ?? 0) + (w.git?.unstaged ?? 0)
  if (changes) {
    warnings.push(w.name + ': ' + changes + ' uncommitted change(s) go with the checkout. Nothing keeps a copy.')
  }
  const sessions = [...w.agentSessions]
  if (sessions.length) warnings.push(w.name + ': its conversation is stopped first. The journal keeps what was said.')
  const up = w.runtime?.status === 'up' || w.runtime?.status === 'starting'
  if (up) warnings.push(w.name + ': its servers are brought down first.')
  if (!input.deleteBranch) {
    warnings.push(
      'The branch ' + f.slug + ' stays in ' + w.name + (w.git?.hasUnpushedWork ? ', with commits no remote has.' : '.'),
    )
  }

  const preview: PlanPreview = {
    planId: newId('plan_'),
    operation: 'topic.remove',
    steps,
    warnings,
    capturesRestorePoint: input.deleteBranch && !!w.git?.hasUnpushedWork,
    repos: [w.name],
  }
  plans.register(preview, {
    workspaceIds: [w.id, ...(owner ? [owner.id] : [])],
    async onBefore() {
      for (const id of sessions) agents.stop(id)
      for (let i = 0; i < 30 && sessions.some((id) => {
        const c = agents.get(id)
        return !!c && c.status !== 'ended' && c.status !== 'failed'
      }); i++) {
        await new Promise((r) => setTimeout(r, 100))
      }
      if (up) {
        try {
          await runtime.down(w)
        } catch {
          // Best effort; `git worktree remove --force` does not need it.
        }
      }
    },
    async onApplied() {
      contextRemove(f.rootPath ?? '', basename(w.path))
      store.patch(f.id, () => {})
      append({
        type: 'topic.repo_removed',
        projectId: f.projectId,
        payload: { topicId: f.id, repo: w.name, deletedBranch: input.deleteBranch },
      })
      await registry.reconcile(f.projectId)
    },
  })
  return { ok: true, detail: 'plan ready', warnings, forceable: false, plan: preview }
}

export function rename(topicId: string, name: string): void {
  const trimmed = name.trim()
  if (!trimmed) throw new Error('a topic needs a name')
  const f = store.patch(topicId, (x) => {
    // The slug is the branch name in N repositories; renaming the display name
    // must not try to rename branches behind the user's back.
    x.name = trimmed
  })
  if (!f) throw new Error('unknown topic: ' + topicId)
  append({ type: 'topic.renamed', projectId: f.projectId, payload: { topicId, name: trimmed } })
}

/**
 * Where a person says a topic stands, and why: set from its header, kept until
 * changed. An inferred topic has no record to keep it in, so it is refused
 * rather than lost at the next reconcile.
 */
export function setMark(
  topicId: string,
  input: { kind: ConversationMarkKind | null; note: string } | null,
): { ok: true; mark: ConversationMark | null } | { ok: false; reason: string } {
  if (!store.get(topicId)) {
    return registry.getTopic(topicId)
      ? { ok: false, reason: 'An inferred topic has nowhere to keep a status. Take it over first.' }
      : { ok: false, reason: 'That topic is gone.' }
  }
  const mark = cleanMark(input)
  store.setMark(topicId, mark)
  return { ok: true, mark }
}

/**
 * §5 — the topic's ticket, linked after it was made, or null to unlink it.
 * The branch keeps its name and the ticket its status: both may be under way.
 * `updatedAt` stays too, as for a status: linking is not work on the topic.
 */
export function setTicket(topicId: string, ticket: TicketRef | null): { ok: true } | { ok: false; reason: string } {
  const f = store.get(topicId)
  if (!f) {
    return registry.getTopic(topicId)
      ? { ok: false, reason: 'An inferred topic has nowhere to keep a ticket. Take it over first.' }
      : { ok: false, reason: 'That topic is gone.' }
  }
  if (ticket && (!isTracker(ticket.provider) || !ticket.key)) return { ok: false, reason: 'That is not a ticket.' }
  store.save({
    ...f,
    ticket: ticket && { provider: ticket.provider, key: ticket.key, title: ticket.title, status: ticket.status, url: ticket.url },
  })
  return { ok: true }
}

/**
 * The steps that take one of a topic's checkouts off disk, run from the
 * repository that owns it.
 *
 * Normally git's own `worktree remove`. But one that fails half-way — a file
 * written into the folder while git was emptying it, "Directory not empty" —
 * still drops git's record of the checkout, and every retry after it was
 * refused with "is not a working tree" (exit 128): a topic that could never be
 * deleted again. A folder git no longer knows goes to the Trash instead, so
 * whatever is left in it can still be put back. One already gone needs only
 * the prune.
 */
async function removeCheckoutSteps(name: string, path: string, cwd: string): Promise<PlanStep[]> {
  const prune: PlanStep = { title: 'Prune ' + basename(cwd), command: 'git worktree prune', cwd, destructive: false }
  if (!existsSync(path)) return [prune]

  const known = await listWorktrees(cwd)
  if (!known.length || known.some((k) => resolve(k.path) === resolve(path))) {
    return [
      {
        title: 'Remove the folder holding ' + name,
        command: 'git worktree remove --force ' + path,
        cwd,
        destructive: true,
      },
      prune,
    ]
  }

  const quoted = '"' + path + '"'
  return [
    {
      title: 'Move the folder holding ' + name + ' to the Trash (git had already let go of it)',
      ...(process.platform === 'darwin'
        ? { command: 'trash ' + quoted, run: 'trash' }
        : { command: 'gio trash ' + quoted, run: 'gio' }),
      cwd,
      destructive: true,
    },
    prune,
  ]
}

/**
 * §16 — closing refuses over anything that would lose work, and removing the
 * worktrees is a plan of its own. Nothing here ever runs `rm -rf`.
 */
export async function closePlan(
  topicId: string,
  removeWorktrees: boolean,
): Promise<{ ok: boolean; detail: string; plan: PlanPreview | null }> {
  const f = store.get(topicId)
  if (!f) throw new Error('unknown topic: ' + topicId)

  const wss = workspacesOf(topicId)
  const blockers: string[] = []
  /** Worth saying out loud, but closing cannot lose a commit: the branch stays. */
  const unpushed: string[] = []
  for (const w of wss) {
    if (w.git?.hasUnpushedWork) unpushed.push(w.name)
    if ((w.git?.staged ?? 0) + (w.git?.unstaged ?? 0) > 0) blockers.push(w.name + ': uncommitted changes')
    if (w.agentSessions.length) blockers.push(w.name + ': an agent session is open')
    if (w.runtime?.status === 'up' || w.runtime?.status === 'starting') blockers.push(w.name + ': runtime is up')
  }
  if (blockers.length) {
    return { ok: false, detail: blockers.join('; '), plan: null }
  }
  const unpushedNote = unpushed.length
    ? ' — ' + unpushed.join(', ') + ' still holds commits no remote has, on a branch that stays'
    : ''

  if (!removeWorktrees) {
    store.patch(topicId, (x) => {
      x.state = 'closed'
    })
    append({ type: 'topic.closed', projectId: f.projectId, payload: { topicId, removedWorktrees: false } })
    return { ok: true, detail: 'closed; the branch folders are still on disk' + unpushedNote, plan: null }
  }

  const steps: PlanStep[] = []
  for (const w of wss.filter((x) => x.kind === 'worktree')) {
    const owner = registry
      .allWorkspaces(f.projectId)
      .find((m) => m.kind === 'main' && m.repo && basename(m.path) === basename(w.path))
    steps.push(...(await removeCheckoutSteps(w.name, w.path, owner?.path ?? w.path)))
  }
  if (!steps.length) {
    store.patch(topicId, (x) => {
      x.state = 'closed'
    })
    return { ok: true, detail: 'closed; there was no branch folder to remove' + unpushedNote, plan: null }
  }

  const preview: PlanPreview = {
    planId: newId('plan_'),
    operation: 'topic.close',
    steps,
    // That the branches stay is the dialog's own lead sentence; only what
    // differs from topic to topic is said here.
    warnings: [
      unpushed.length ? unpushed.join(', ') + ': commits no remote has stay on the branch.' : '',
      // §9 — the memory file sits beside the checkouts, not inside them.
      'Its memory stays until the topic is deleted — /document what is worth keeping.',
    ].filter(Boolean),
    capturesRestorePoint: false,
    repos: wss.map((w) => w.name),
  }

  plans.register(preview, {
    workspaceIds: wss.map((w) => w.id),
    async onApplied() {
      store.patch(topicId, (x) => {
        x.state = 'closed'
      })
      append({ type: 'topic.closed', projectId: f.projectId, payload: { topicId, removedWorktrees: true } })
      await registry.reconcile(f.projectId)
    },
  })

  return { ok: true, detail: 'plan ready', plan: preview }
}

/**
 * §7 — "Un agent qui embrasse plusieurs repos a besoin d'un fichier
 * d'instructions à la racine du groupe." This is how it gets there: handed to
 * the engine at the opening of the prompt, beside the memory (see
 * `memory.preamble`), so clearing a session costs nothing (§6).
 *
 * Only when the session actually spans more than one repository — a
 * single-repo session does not need the map, and padding the prompt with it
 * buys nothing.
 */
export function contextBlock(topicId: string | null, scopePaths: string[]): string {
  if (!topicId || scopePaths.length < 2) return ''
  const f = store.get(topicId)
  if (!f?.rootPath) return ''
  const context = readIfPresent(join(f.rootPath, 'CONTEXT.md'))
  return context ? '# Cross-repository context\n\n' + context : ''
}

function readIfPresent(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8').trim() || null : null
  } catch {
    return null
  }
}

/**
 * §4 — "on peut toujours monter de niveau" has a counterpart: a topic closed
 * by mistake, or one picked back up in December, must be reopenable. Archiving
 * is not a one-way door, which is what makes it a safe default for `close`.
 */
export function reopen(topicId: string): { ok: boolean; detail: string } {
  const f = store.get(topicId)
  if (!f) throw new Error('unknown topic: ' + topicId)
  if (f.state !== 'closed') return { ok: true, detail: 'it was never closed' }

  const clash = store.bySlug(f.projectId, f.slug)
  if (clash && clash.id !== f.id && clash.state !== 'closed') {
    return { ok: false, detail: '"' + clash.name + '" has taken the branch ' + f.slug + ' since' }
  }
  store.patch(topicId, (x) => {
    x.state = 'stopped'
  })
  append({ type: 'topic.opened', projectId: f.projectId, payload: { topicId, reopened: true } })
  return {
    ok: true,
    detail: f.rootPath
      ? 'reopened, stopped. Its branch folders may no longer exist — a refresh will say'
      : 'reopened, stopped',
  }
}

/** Is every commit on this branch already reachable from the base? */
async function isMerged(repoPath: string, branch: string, base: string): Promise<boolean | null> {
  const exists = await git(repoPath, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch], 10_000)
  if (!exists.ok || !exists.stdout.trim()) return null
  for (const ref of ['origin/' + base, base]) {
    const r = await git(repoPath, ['merge-base', '--is-ancestor', branch, ref], 15_000)
    if (r.ok) return true
    // Exit 1 is a clean "not an ancestor"; anything else means the ref is
    // missing and the next candidate deserves a try.
    if (r.code === 1) return false
  }
  return false
}

/**
 * The commits a checkout holds that no remote has, newest first — the exact
 * list a discard is about to throw away, so it can be named rather than
 * summarised as "unpushed commits".
 */
async function unpushedSubjects(cwd: string, show = 4): Promise<string[]> {
  const r = await git(cwd, ['log', 'HEAD', '--not', '--remotes', '--format=%s'])
  if (!r.ok) return []
  const all = r.stdout.split('\n').map((x) => x.trim()).filter(Boolean)
  if (all.length <= show) return all
  return [...all.slice(0, show), '+' + String(all.length - show) + ' more']
}

export interface DeleteTopicInput {
  topicId: string
  /** Remove the checkouts. The folder goes to the Trash, never `rm -rf`. */
  removeWorktrees: boolean
  /** Delete the branch in every repository. This is the irreversible half. */
  deleteBranches: boolean
  /**
   * §10 — drop the per-worktree databases. Off by default and destructive:
   * a database has no Trash to go to, so unlike the folder this one is gone.
   */
  dropDatabases?: boolean
  /**
   * Proceed over commits that would be lost: a branch not merged into the
   * base, or one no remote has. Nothing else can be forced.
   */
  force?: boolean
}

/**
 * §16 — the difference between this and `close`: close archives and keeps
 * everything, delete drops the record for good.
 *
 * So the refusals belong to `close`, not here. Closing over a dirty tree is a
 * refusal to lose work the user still wants; refusing to *delete* over the
 * same tree refuses to do the one thing the command is for — and left no way
 * to get rid of a topic short of the shell the window exists to replace. A
 * delete throws away the uncommitted work, brings the runtime down and stops
 * the agents, and says all three out loud in the warnings first.
 *
 * What still needs saying out loud is the half git cannot give back: deleting
 * a branch that holds commits no remote has, or commits not merged into the
 * base. Those need `force`.
 */
export async function deletePlan(
  input: DeleteTopicInput,
): Promise<{ ok: boolean; detail: string; warnings: string[]; forceable: boolean; plan: PlanPreview | null }> {
  const f = store.get(input.topicId)
  if (!f) throw new Error('unknown topic: ' + input.topicId)

  const wss = workspacesOf(input.topicId)
  const warnings: string[] = []

  const unpushed: Workspace[] = []
  /** Thrown away with the checkout, not refused over: this is the discard. */
  const dirty: { ws: Workspace; count: number }[] = []
  /** Processes standing in a folder a step removes — stopped, not waited for. */
  const running: Workspace[] = []
  const talking: { ws: Workspace; sessions: string[] }[] = []
  for (const w of wss) {
    if (w.agentSessions.length) talking.push({ ws: w, sessions: [...w.agentSessions] })
    if (w.runtime?.status === 'up' || w.runtime?.status === 'starting') running.push(w)
    const changes = (w.git?.staged ?? 0) + (w.git?.unstaged ?? 0)
    if (changes > 0) dirty.push({ ws: w, count: changes })
    // Not a blocker but a question. Discarding a topic IS discarding its
    // commits; refusing outright left no way to say so anywhere but the
    // shell, which is the thing the window exists to replace (§16).
    if (w.git?.hasUnpushedWork) unpushed.push(w)
  }

  // Only deleting the branch loses them. Keeping it — the default — leaves
  // every commit reachable after the checkout is gone, so there is nothing
  // to refuse and nothing to force.
  if (unpushed.length && input.deleteBranches && !input.force) {
    const named = await Promise.all(
      unpushed.map(async (w) => w.name + ': ' + (await unpushedSubjects(w.path)).join(', ')),
    )
    return {
      ok: false,
      warnings: [],
      forceable: true,
      plan: null,
      detail:
        'these commits exist nowhere but this machine — ' + named.join('; ') +
        '. Push them first, or discard the topic and lose them.',
    }
  }

  const repos = registry.allWorkspaces(f.projectId).filter((w) => w.kind === 'main' && w.repo)
  const steps: PlanStep[] = []

  if (input.removeWorktrees) {
    for (const w of wss.filter((x) => x.kind === 'worktree')) {
      const owner = repos.find((m) => basename(m.path) === basename(w.path)) ?? null
      steps.push(...(await removeCheckoutSteps(w.name, w.path, owner?.path ?? w.path)))
    }
  }

  if (input.deleteBranches) {
    const unmerged: string[] = []
    for (const repo of repos) {
      const base = await baseFor(repo.path)
      const merged = await isMerged(repo.path, f.slug, base)
      if (merged === null) continue // no such branch here; nothing to delete
      if (!merged) unmerged.push(repo.name)
      steps.push({
        title: repo.name + ': delete branch ' + f.slug + (merged ? '' : ' (UNMERGED)'),
        command: 'git branch -D ' + f.slug,
        cwd: repo.path,
        destructive: true,
      })
    }
    if (unmerged.length && !input.force) {
      return {
        ok: false,
        warnings: [],
        forceable: true,
        plan: null,
        detail:
          'the branch "' + f.slug + '" holds commits not merged into the base in ' +
          unmerged.join(', ') +
          '. Deleting it loses them for good — merge it first, or delete with force.',
      }
    }
    if (unmerged.length) {
      warnings.push(
        'UNMERGED commits in ' + unmerged.join(', ') + ' will be lost. Nothing can bring them back.',
      )
    }
  }

  // §16 — what the delete throws away, said before it is thrown. Only when
  // the checkouts actually go: leaving them on disk leaves the work on disk
  // with them, and there is nothing standing in the way to bring down.
  if (input.removeWorktrees) {
    for (const { ws, count } of dirty) {
      warnings.push(
        ws.name + ': ' + count + ' uncommitted change(s) go with the checkout. ' +
          'Nothing keeps a copy — not a stash, not the Trash.',
      )
    }
    for (const { ws, sessions } of talking) {
      warnings.push(
        ws.name + ': ' + (sessions.length > 1 ? sessions.length + ' agent sessions are' : 'its agent session is') +
          ' stopped first. The journal keeps what was said.',
      )
    }
    for (const w of running) {
      warnings.push(w.name + ': its runtime is brought down first — the folder cannot go while it is up.')
    }
  }

  // §10 — a database left behind after the topic is gone is the silent
  // accumulation §16 warns about: nothing lists it and nobody remembers it.
  const dbEnv: Record<string, string> = {}
  if (input.dropDatabases) {
    for (const w of wss.filter((x) => x.kind === 'worktree')) {
      const conn = database.connectionOf(w.path)
      if (!conn || conn.engine === 'sqlite' || !conn.database) continue
      if (!conn.local) {
        warnings.push(
          w.name + ': ' + conn.database + ' is on ' + conn.host +
            ', not this machine. Cockpit never drops a database there.',
        )
        continue
      }
      // The worktree's own `.env` names the database it actually uses, which
      // is the only trustworthy answer: recomputing the name from the slug
      // would drop the wrong one if anybody edited it.
      const owner = repos.find((m) => basename(m.path) === basename(w.path))
      if (!owner) {
        warnings.push(
          w.name + ': no main checkout to compare its database with, so ' + conn.database +
            ' is left alone.',
        )
        continue
      }
      const main = database.connectionOf(owner.path)
      if (main && main.database === conn.database) {
        warnings.push(
          w.name + ': its .env still points at ' + conn.database +
            ', which is the main checkout\'s own database. It will NOT be dropped.',
        )
        continue
      }
      // From the main checkout: these steps come after the folder removals,
      // so the worktree is gone by the time they run and spawning in it fails.
      steps.push(...database.dropPlan(conn, conn.database, owner.path, await database.resolveTools(conn)))
      Object.assign(dbEnv, database.envFor(conn))
      warnings.push(
        w.name + ': the database ' + conn.database + ' is dropped for good. There is no Trash for it.',
      )
    }
  }

  // §6 — the memory lives the topic's life, and this is the end of it — unless
  // the topic's folder is being kept, and the memory in it with it.
  if (!f.rootPath || input.removeWorktrees) {
    warnings.push('The topic memory goes to the Trash with it — /document what is worth keeping first (§9).')
  }
  if (!input.deleteBranches) {
    warnings.push('The branches stay. Only the record and the checkouts go.')
    for (const w of unpushed) {
      warnings.push(w.name + ': commits no remote has stay on the branch ' + f.slug + '.')
    }
  } else {
    for (const w of unpushed) {
      warnings.push(
        w.name + ': its unpushed commits go with the branch. A restore point records the tip ' +
          'first, so they stay reachable by SHA until git collects them.',
      )
    }
  }

  /**
   * The half of the delete git has no command for. A dev server or an engine
   * whose cwd is about to be removed is not a reason to refuse — it is a
   * process this core started, so this is where it stops it.
   *
   * Never fatal: a runtime that will not come down is worth a line in the
   * output, not a topic that cannot be deleted.
   */
  const isLive = (id: string) => {
    const c = agents.get(id)
    return !!c && c.status !== 'ended' && c.status !== 'failed'
  }
  const stopWhatStands = async () => {
    const stopping: string[] = []
    for (const { sessions } of talking) {
      for (const id of sessions) {
        agents.stop(id)
        stopping.push(id)
      }
    }
    // A moment for SIGTERM to land, so the engine is not still writing into
    // the folder the next step removes. Bounded: a process that ignores it
    // does not get to hold the delete.
    for (let i = 0; i < 30 && stopping.some((id) => isLive(id)); i++) {
      await new Promise((r) => setTimeout(r, 100))
    }
    for (const w of running) {
      try {
        await runtime.down(w)
      } catch {
        // Down is best effort; `git worktree remove --force` does not need it.
      }
    }
  }

  const finish = async () => {
    if (input.removeWorktrees && f.rootPath) await moveToTrash(f.rootPath)
    // A branch-only topic's memory is not in a folder of its own, so it goes
    // on its own. Inside a topic folder it went with the folder above — or
    // stays with it, when the checkouts are kept.
    const memoryFile = registry.topicMemoryFile(f)
    if (!f.rootPath && existsSync(memoryFile)) await moveToTrash(memoryFile)
    store.remove(input.topicId)
    append({
      type: 'topic.deleted',
      projectId: f.projectId,
      payload: {
        topicId: input.topicId,
        name: f.name,
        slug: f.slug,
        removedWorktrees: input.removeWorktrees,
        deletedBranches: input.deleteBranches,
      },
    })
    await registry.reconcile(f.projectId)
  }

  // Nothing for git to do: the record is the only thing left to remove.
  if (!steps.length) {
    if (input.removeWorktrees) await stopWhatStands()
    await finish()
    return { ok: true, detail: 'deleted "' + f.name + '"', warnings, forceable: false, plan: null }
  }

  const preview: PlanPreview = {
    planId: newId('plan_'),
    operation: 'topic.delete',
    steps,
    warnings,
    // The one delete that has something to anchor: a branch whose commits no
    // remote holds. The SHA outlives the branch, which is the difference
    // between "gone" and "gone unless you look".
    capturesRestorePoint: input.deleteBranches && unpushed.length > 0,
    repos: repos.map((r) => r.name),
  }
  plans.register(preview, {
    workspaceIds: [...wss.map((w) => w.id), ...repos.map((r) => r.id)],
    ...(Object.keys(dbEnv).length ? { env: dbEnv } : {}),
    ...(input.removeWorktrees ? { onBefore: stopWhatStands } : {}),
    onApplied: finish,
  })
  return { ok: true, detail: 'plan ready', warnings, forceable: false, plan: preview }
}
