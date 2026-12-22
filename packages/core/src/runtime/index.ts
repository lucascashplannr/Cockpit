import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { scopedName as scopedNameFor } from '@cockpit/shared'
import type { DeclaredServer, RuntimeState, RuntimeUpResult, Workspace } from '@cockpit/shared'
import type { Framework } from '../detect.js'
import { hostedServersOf, needsComposerInstall, needsInstall, resolveEnvironment, serversOf, startsOnPress } from './declared.js'
import { run } from '../exec.js'
import { allocate, portKey } from '../ports.js'
import { append } from '../journal.js'
import * as sup from '../supervisor.js'
import * as topicStore from '../topics/store.js'

/**
 * §8 — "Il unifie les questions qu'il pose, pas les réponses."
 * Every runtime answers the same seven verbs; none of them share a schema.
 */
export interface Runtime {
  id: string
  /** §8 — can this workspace run somewhere other than this machine? */
  portable: boolean
  /** §8 — can several workspaces of this runtime run at once? */
  exclusive: boolean
  provision(ws: Workspace): Promise<{ ok: boolean; detail: string }>
  /**
   * `procIds` is how `up` below watches what it started: a process that dies
   * during the wait is the answer, and the fastest one available. A runtime
   * with nothing to supervise — Herd links a folder, Compose detaches — simply
   * omits it and is judged on its health check alone.
   *
   * A list rather than one id because a declared repository may hold several
   * servers (§8): an API and its queue worker start together, and a worker
   * that dies on boot has to be reported, not waited out. One of them failing
   * is the environment failing.
   */
  /**
   * `names` asks for those servers by name rather than for `start:`. Only the
   * declared runtime has names to match, so every other one ignores it — which
   * is correct, not a gap: Herd links a folder and Compose brings a project
   * up, and neither has a handle for half of itself.
   */
  up(ws: Workspace, names?: string[]): Promise<{ ok: boolean; detail: string; procIds?: string[] }>
  down(ws: Workspace, names?: string[]): Promise<{ ok: boolean; detail: string }>
  health(ws: Workspace): Promise<{ status: RuntimeState['status']; detail: string }>
  preview(ws: Workspace): Promise<NonNullable<RuntimeState['preview']>>
  ports(ws: Workspace): Promise<{ name: string; port: number }[]>
}

function runtimeDetail(ws: Workspace): Record<string, unknown> {
  return (ws.capabilities.find((c) => c.id === 'runtime')?.detail ?? {}) as Record<string, unknown>
}

/**
 * A name unique across topics, for runtimes that key on the folder name.
 *
 * This is the collision that breaks running two topics at once, and it is
 * silent: `worktrees/2fa/api` and `worktrees/search/api` are both `api`, so
 * Docker Compose adopts the other topic's containers and Herd serves one
 * topic's code at the other's hostname. The disambiguator is the topic.
 */
function scopedName(ws: Workspace): string {
  const base = basename(ws.path)
  if (!ws.topicId) return base
  const slug = topicStore.get(ws.topicId)?.slug ?? ws.git?.branch ?? null
  // The same function the seed uses to write this hostname into `.env`. Two
  // implementations of it would be one bug: Herd serving `api-2fa.test` while
  // the app inside it believes it is `api-two-fa.test`.
  return scopedNameFor(base, slug)
}

/**
 * `any` counts a 5xx as an answer. A dev server that answers 500 is up and
 * broken, which is a different thing from not up yet — a Laravel app whose
 * database is down answers every request with one, and waiting 45 seconds
 * to call that "still starting" would hide the only useful fact.
 */
async function httpOk(url: string, any = false): Promise<boolean> {
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), 2500)
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'manual' })
    clearTimeout(t)
    return any || res.status < 500
  } catch {
    return false
  }
}

/**
 * The two loopback addresses, because a dev server picks one and they are not
 * interchangeable.
 *
 * Vite binds `[::1]` and nothing else, so polling `127.0.0.1` — which is what
 * every health check here used to do — is refused by a server that is up and
 * serving perfectly. That reported `starting` forever, indistinguishable from
 * a server that never came up, and it is the second half of why Start could
 * not be trusted: fixing the port alone would have moved the failure rather
 * than removed it.
 */
const LOOPBACKS = ['127.0.0.1', '[::1]'] as const

/** True as soon as either family answers. */
async function listening(port: number, path = '', any = false): Promise<boolean> {
  const tries = await Promise.all(LOOPBACKS.map((h) => httpOk('http://' + h + ':' + port + path, any)))
  return tries.some(Boolean)
}

/**
 * §8 — a declared URL, polled the way the port checks are.
 *
 * `localhost` is not enough on its own here. Vite binds `[::1]` and nothing
 * else, and a `localhost` that resolves to `127.0.0.1` first is refused by a
 * server that is up and serving — the exact fault that used to report
 * `starting` forever. So a loopback URL is tried on both families and the
 * first answer wins; anything else is fetched as written.
 */
async function reachable(url: string): Promise<boolean> {
  const m = /^(https?:\/\/)(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(.*)$/i.exec(url)
  if (!m) return httpOk(url)
  const [, scheme, , port = '', rest = ''] = m
  const tries = await Promise.all(LOOPBACKS.map((h) => httpOk(scheme + h + port + rest)))
  return tries.some(Boolean)
}

/**
 * The URL to hand a person, as opposed to the one to poll.
 *
 * `localhost` rather than a literal address on purpose: it resolves to
 * whichever family the server actually chose, so the link works without the
 * window having to know which one that was.
 */
const localUrl = (port: number) => 'http://localhost:' + port

function packageManager(dir: string): string {
  if (existsSync(join(dir, 'pnpm-lock.yaml'))) return 'pnpm'
  if (existsSync(join(dir, 'yarn.lock'))) return 'yarn'
  return 'npm'
}

/**
 * §11 — how each dev server is told the port the allocator picked for it.
 *
 * `PORT` in the environment is a convention, not a rule, and the most common
 * dev server on this machine ignores it: Vite reads `--port` and otherwise
 * binds 5173 whatever the environment says. That does not fail — it *runs*, on
 * a number nothing in the window knows about, so health polls the allocated
 * port forever, reports `starting`, and Preview opens a URL with nothing
 * behind it. Passing the port a way the server actually listens to is the
 * difference between the allocator being true and being decorative.
 *
 * `--strictPort` is Vite's own, and it is deliberate: the allocator already
 * proved this port free, so a Vite that moved to the next one has hit
 * something Cockpit cannot see. Failing loudly beats drifting silently.
 */
interface PortStyle {
  flag: string | null
  extra: string[]
  env: string[]
}

/** Nothing recognised: the convention is all there is, so use it and say so. */
const PORT_BY_ENV: PortStyle = { flag: null, extra: [], env: ['PORT'] }

const PORT_STYLES: Record<string, PortStyle> = {
  vite: { flag: '--port', extra: ['--strictPort'], env: [] },
  quasar: { flag: '--port', extra: [], env: [] },
  next: { flag: '--port', extra: [], env: ['PORT'] },
  nuxt: { flag: '--port', extra: [], env: ['PORT', 'NUXT_PORT'] },
  astro: { flag: '--port', extra: [], env: [] },
  angular: { flag: '--port', extra: [], env: [] },
}

/** A plain `npm run dev` style server. The most common case by far. */
const nodeRuntime: Runtime = {
  id: 'node',
  portable: true,
  exclusive: false,
  async provision(ws) {
    if (existsSync(join(ws.path, 'node_modules'))) return { ok: true, detail: 'dependencies present' }
    const pm = packageManager(ws.path)
    const r = await run(pm, ['install'], { cwd: ws.path, timeoutMs: 600_000 })
    return { ok: r.ok, detail: r.ok ? pm + ' install done' : r.stderr.slice(-800) }
  },
  async up(ws) {
    const detail = runtimeDetail(ws)
    const script = String(detail.script ?? 'dev')
    const framework = (detail.framework as Framework) ?? null
    const style = (framework ? PORT_STYLES[framework] : null) ?? PORT_BY_ENV
    const port = await allocate(portKey(ws.projectId, ws.id, 'web'))
    const pm = packageManager(ws.path)

    // `--` is what makes npm forward the rest to the script rather than eat it;
    // pnpm and yarn accept it too, so one form covers all three.
    const args = ['run', script]
    if (style.flag) args.push('--', style.flag, String(port), ...style.extra)

    const env: Record<string, string> = {}
    for (const key of style.env) env[key] = String(port)

    const proc = sup.start({
      workspaceId: ws.id,
      label: pm + ' run ' + script,
      cwd: ws.path,
      command: pm,
      args,
      env,
    })
    return {
      ok: true,
      procIds: [proc.id],
      detail: style.flag
        ? 'port ' + port + ' via ' + style.flag
        : 'port ' + port + ' via PORT (no framework recognised — if the server picks its own port, set it in the script)',
    }
  },
  async down(ws) {
    const n = sup.stopWorkspace(ws.id)
    return { ok: true, detail: 'stopped ' + n + ' process(es)' }
  },
  async health(ws) {
    const procs = sup.listForWorkspace(ws.id)
    if (!procs.length) return { status: 'down', detail: 'no process' }
    const port = await allocate(portKey(ws.projectId, ws.id, 'web'))
    const ok = await listening(port)
    return { status: ok ? 'up' : 'starting', detail: 'port ' + port }
  },
  async preview(ws) {
    const port = await allocate(portKey(ws.projectId, ws.id, 'web'))
    return { kind: 'url', value: localUrl(port) }
  },
  async ports(ws) {
    return [{ name: 'web', port: await allocate(portKey(ws.projectId, ws.id, 'web')) }]
  },
}

/**
 * §5 — what a guessed server runs, the way a person would type it.
 *
 * Beside `nodeRuntime.up` on purpose: the sheet shows this line as "what Start
 * does here", and a second copy of the argument building would be free to say
 * one thing while the button did another.
 */
export function guessedLine(dir: string, impl: string, detail: Record<string, unknown>): string {
  switch (impl) {
    case 'node':
      return packageManager(dir) + ' run ' + String(detail.script ?? 'dev')
    case 'expo':
      return 'npx expo start'
    case 'laravel':
      return 'php artisan serve'
    case 'compose':
    case 'devcontainer':
      return 'docker compose up'
    default:
      return impl
  }
}

/**
 * The guessed server as a declaration: the same command, told its port the
 * same way, so confirming a guess changes where it is written and nothing
 * about what runs. Null where no single command line means the same thing —
 * Compose detaches and is judged on its services.
 */
export function guessedAsDeclaration(
  dir: string,
  impl: string,
  detail: Record<string, unknown>,
): { cmd: string; url: string; env: { key: string; value: string }[] } | null {
  if (impl === 'expo') {
    return { cmd: 'npx expo start --port {{port}}', url: '', env: [] }
  }
  if (impl === 'laravel') {
    return { cmd: ['php', ...laravelArgs('{{port}}')].join(' '), url: laravelUrl('{{port}}'), env: [] }
  }
  if (impl !== 'node') return null
  const framework = (detail.framework as Framework) ?? null
  const style = (framework ? PORT_STYLES[framework] : null) ?? PORT_BY_ENV
  const flag = style.flag ? ' -- ' + [style.flag, '{{port}}', ...style.extra].join(' ') : ''
  return {
    cmd: guessedLine(dir, impl, detail) + flag,
    url: 'http://localhost:{{port}}',
    env: style.env.map((key) => ({ key, value: '{{port}}' })),
  }
}

/**
 * §11 — Expo. The bundler defaults to 8081, which collides across projects;
 * the global allocator is what makes several bundlers coexist.
 */
const expoRuntime: Runtime = {
  ...nodeRuntime,
  id: 'expo',
  exclusive: false,
  async up(ws) {
    const port = await allocate(portKey(ws.projectId, ws.id, 'bundler'))
    const proc = sup.start({
      workspaceId: ws.id,
      label: 'expo start',
      cwd: ws.path,
      command: 'npx',
      args: ['expo', 'start', '--port', String(port)],
    })
    return { ok: true, procIds: [proc.id], detail: 'bundler on ' + port }
  },
  async preview(ws) {
    const port = await allocate(portKey(ws.projectId, ws.id, 'bundler'))
    // §11 — preview returns the bundler URL and a QR payload; the UI renders
    // whichever it can. The verb already generalises, no new concept needed.
    return { kind: 'qr', value: 'exp://127.0.0.1:' + port }
  },
  async health(ws) {
    const procs = sup.listForWorkspace(ws.id)
    if (!procs.length) return { status: 'down', detail: 'no bundler' }
    const port = await allocate(portKey(ws.projectId, ws.id, 'bundler'))
    const ok = await listening(port, '/status')
    return { status: ok ? 'up' : 'starting', detail: 'bundler ' + port }
  },
  async ports(ws) {
    return [{ name: 'bundler', port: await allocate(portKey(ws.projectId, ws.id, 'bundler')) }]
  },
}

/**
 * §8 — the declared runtime: the command comes from `cockpit.yaml`.
 *
 * Every other adapter in this file knows a stack and infers the command. This
 * one knows nothing and reads it, which is why it is the default whenever a
 * manifest declares `servers:`. What used to be the `PORT_STYLES` table is now
 * whatever the user wrote after `cmd:`, and `--port={{port}}` is legible in
 * the repository instead of decided here.
 */
/** Commands that need `node_modules` before they can run anything. */
const NODE_LAUNCHERS = new Set(['npm', 'pnpm', 'yarn', 'npx', 'pnpx', 'bun', 'bunx', 'node'])

/** Commands that need `vendor/` — `php`, a versioned `php8.3`, or composer itself. */
const isPhpLauncher = (cmd: string) => cmd === 'composer' || /^php[\d.]*$/.test(cmd)

const declaredRuntime: Runtime = {
  id: 'declared',
  portable: true,
  exclusive: false,
  async provision(ws) {
    // The installer follows the command, not the files. A `package.json`
    // alone proves nothing: a Laravel app carries one for its assets, and
    // Start on `php artisan serve` used to begin with a full `npm install`
    // that it did not need and that held Start for minutes — while the
    // `vendor/` it did need was never installed, so a fresh worktree died
    // on `vendor/autoload.php` the moment artisan loaded.
    const launchers = (await hostedServersOf(ws)).map((s) => basename(s.command))
    const done: string[] = []
    if (launchers.some(isPhpLauncher) && needsComposerInstall(ws.path)) {
      const r = await run('composer', ['install'], { cwd: ws.path, timeoutMs: 600_000 })
      if (!r.ok) return { ok: false, detail: r.stderr.slice(-800) || 'composer install failed' }
      done.push('composer install done')
    }
    if (launchers.some((l) => NODE_LAUNCHERS.has(l)) && needsInstall(ws.path)) {
      const pm = packageManager(ws.path)
      const r = await run(pm, ['install'], { cwd: ws.path, timeoutMs: 600_000 })
      if (!r.ok) return { ok: false, detail: r.stderr.slice(-800) || pm + ' install failed' }
      done.push(pm + ' install done')
    }
    return { ok: true, detail: done.length ? done.join('; ') : 'nothing to provision' }
  },
  async up(ws, names) {
    // Named, `start:` is not consulted: asking for `worker` by name *is* the
    // answer to "should this one start", and filtering it back out afterwards
    // would refuse the only request the list was in the way of.
    const servers = names?.length
      ? (await hostedServersOf(ws)).filter((s) => names.includes(s.name))
      : await serversOf(ws)
    if (!servers.length) {
      return {
        ok: false,
        detail: names?.length
          ? 'nothing named ' + names.join(', ') + ' here'
          : 'no server declared for ' + (ws.repoName || basename(ws.path)),
      }
    }
    // Refusing to spawn a line that still has a placeholder in it: the process
    // would start, fail on a nonsense argument, and the log would show the
    // symptom rather than the line to fix (§7 — write the truth, never a guess).
    const broken = servers.filter((s) => s.unresolved.length)
    if (broken.length) {
      return {
        ok: false,
        detail: broken
          .map((s) => s.name + ': nothing named ' + s.unresolved.map((u) => '{{' + u + '}}').join(', '))
          .join('; '),
      }
    }

    // One already up is left alone: started by name a minute ago, it would
    // otherwise be spawned a second time by the plain Start and the two would
    // fight over one port — and the loser's exit would be reported as Start
    // failing.
    const alive = sup.runningLabels(ws.id)
    const procIds: string[] = []
    for (const s of servers) {
      if (alive.has(s.name)) continue
      const proc = sup.start({
        workspaceId: ws.id,
        label: s.name,
        cwd: s.cwd,
        command: s.command,
        args: s.args,
        env: s.env,
      })
      procIds.push(proc.id)
    }
    const detail = servers
      .map((s) => s.name + (s.port ? ' on ' + s.port : '') + (s.fellBack ? ' (main checkout)' : ''))
      .join(', ')
    return { ok: true, procIds, detail }
  },
  async down(ws, names) {
    const n = names?.length ? sup.stopLabelled(ws.id, names) : sup.stopWorkspace(ws.id)
    return { ok: true, detail: 'stopped ' + n + ' process(es)' }
  },
  async health(ws) {
    const procs = sup.listForWorkspace(ws.id)
    if (!procs.length) return { status: 'down', detail: 'no process' }

    // What is *running*, not what `start:` says would run if you pressed the
    // button. Those were the same list until a server could be started by
    // name; now they are not, and reading the old one meant starting `worker`
    // alone left the workspace `starting` forever, waiting on a `web` nobody
    // had asked for.
    const alive = sup.runningLabels(ws.id)
    const servers = (await hostedServersOf(ws)).filter((s) => alive.has(s.name))

    // A server with no URL is judged on being alive, because there is nothing
    // else to ask it: a queue worker answers no request and is not unhealthy
    // for it. Only the ones that declared an address get polled.
    const addressed = servers.filter((s) => s.probe)
    if (!addressed.length) return { status: 'up', detail: procs.length + ' running' }

    const answers = await Promise.all(addressed.map((s) => reachable(s.probe!)))
    const late = addressed.filter((_, i) => !answers[i])
    if (!late.length) return { status: 'up', detail: addressed.map((s) => s.name).join(', ') }
    return { status: 'starting', detail: 'waiting on ' + late.map((s) => s.name).join(', ') }
  },
  async preview(ws) {
    // The address of something that is actually answering, and nothing else.
    //
    // It used to be the first declared server with a URL, which was the same
    // answer while Start was all-or-nothing. It stopped being: start `worker`
    // alone and this handed back `web`'s address — a link the window offers,
    // on a port nothing is listening to. There is no useful fallback here,
    // because a URL for a server that was never started is a connection
    // refused with extra steps (§7: write the truth, never a guess).
    const alive = sup.runningLabels(ws.id)
    // `open: false` is a server saying its address is not a page: an API is
    // up at a URL nobody wants in a browser, and must not take the link from
    // the frontend declared after it.
    const serving = (await hostedServersOf(ws)).find((s) => s.url && s.open && alive.has(s.name))
    return serving?.url ? { kind: 'url', value: serving.url } : { kind: 'none' }
  },
  async ports(ws) {
    const servers = await resolveEnvironment(ws)
    return servers
      .filter((s) => s.workspaceId === ws.id && s.port !== null)
      .map((s) => ({ name: s.name, port: s.port! }))
  },
}

/** Every invocation carries the project namespace; forgetting one on `down`
 *  would tear down the default project instead of this topic's. */
function composeArgs(ws: Workspace, rest: string[]): string[] {
  return ['compose', '-p', 'cockpit-' + scopedName(ws), ...rest]
}

const composeRuntime: Runtime = {
  id: 'compose',
  portable: true,
  /**
   * §8 — host ports published in a compose file are literals, so two topics
   * running the same file want the same port and the second one fails deep
   * inside Docker. Cockpit refuses up front and offers to park the other (§11
   * only allocates the ports it owns; it cannot rewrite someone's compose.yaml).
   */
  exclusive: true,
  async provision(ws) {
    const r = await run('docker', composeArgs(ws, ['build']), { cwd: ws.path, timeoutMs: 900_000 })
    return { ok: r.ok, detail: r.ok ? 'built' : r.stderr.slice(-800) }
  },
  async up(ws) {
    const r = await run('docker', composeArgs(ws, ['up', '-d']), { cwd: ws.path, timeoutMs: 300_000 })
    return { ok: r.ok, detail: r.ok ? 'compose up (' + 'cockpit-' + scopedName(ws) + ')' : r.stderr.slice(-800) }
  },
  async down(ws) {
    const r = await run('docker', composeArgs(ws, ['down']), { cwd: ws.path, timeoutMs: 120_000 })
    return { ok: r.ok, detail: r.ok ? 'compose down' : r.stderr.slice(-800) }
  },
  async health(ws) {
    const r = await run('docker', composeArgs(ws, ['ps', '--format', 'json']), { cwd: ws.path, timeoutMs: 20_000 })
    if (!r.ok) return { status: 'unknown', detail: 'docker unavailable' }
    const lines = r.stdout.split('\n').filter(Boolean)
    if (!lines.length) return { status: 'down', detail: 'no containers' }
    const running = lines.filter((l) => l.includes('"State":"running"')).length
    return {
      status: running === lines.length ? 'up' : running ? 'unhealthy' : 'down',
      detail: running + '/' + lines.length + ' running',
    }
  },
  async preview(ws) {
    const port = await allocate(portKey(ws.projectId, ws.id, 'web'))
    return { kind: 'url', value: localUrl(port) }
  },
  async ports(ws) {
    return [{ name: 'web', port: await allocate(portKey(ws.projectId, ws.id, 'web')) }]
  },
}

/**
 * `--host` is written rather than left to the default because the URL is
 * built from it: `SERVER_HOST` in someone's `.env` would otherwise move the
 * server and leave the link pointing where it used to be. `--port` is the
 * same argument for the port, and Laravel only hunts for a free one when it
 * is *not* given — so a port the allocator chose is the port that is bound.
 */
const LARAVEL_HOST = '127.0.0.1'
const laravelArgs = (port: string) => ['artisan', 'serve', '--host=' + LARAVEL_HOST, '--port=' + port]
const laravelUrl = (port: string) => 'http://' + LARAVEL_HOST + ':' + port

/**
 * A Laravel app, run the way a Vite app is: `php artisan serve` on a port §11
 * allocated, supervised, stopped by Stop.
 *
 * This replaced Herd as what the artisan file means, and the reason is that
 * Herd has no off. It serves every linked folder for as long as it runs, and
 * its nginx answers *every* `.test` name — an unknown one with a 404 — so a
 * health check against `repo.test` said "up" for a checkout nobody started,
 * and the only Stop that made it say otherwise was quitting Herd. A server
 * the window reports should be one the window started.
 *
 * Herd is still what provides `php` on most of these machines, and a site
 * linked in Herd keeps being served by Herd; Cockpit simply does not claim
 * it. Someone who wants Herd to be the runtime says `runtime: herd`.
 */
const laravelRuntime: Runtime = {
  id: 'laravel',
  portable: true,
  exclusive: false,
  async provision(ws) {
    if (existsSync(join(ws.path, 'vendor'))) return { ok: true, detail: 'vendor present' }
    const r = await run('composer', ['install'], { cwd: ws.path, timeoutMs: 600_000 })
    return { ok: r.ok, detail: r.ok ? 'composer install done' : r.stderr.slice(-800) }
  },
  async up(ws) {
    const port = await allocate(portKey(ws.projectId, ws.id, 'web'))
    const proc = sup.start({
      workspaceId: ws.id,
      label: 'php artisan serve',
      cwd: ws.path,
      command: 'php',
      args: laravelArgs(String(port)),
    })
    return { ok: true, procIds: [proc.id], detail: 'port ' + port + ' via --port' }
  },
  async down(ws) {
    const n = sup.stopWorkspace(ws.id)
    return { ok: true, detail: 'stopped ' + n + ' process(es)' }
  },
  async health(ws) {
    const procs = sup.listForWorkspace(ws.id)
    if (!procs.length) return { status: 'down', detail: 'no process' }
    const port = await allocate(portKey(ws.projectId, ws.id, 'web'))
    const ok = await listening(port, '', true)
    return { status: ok ? 'up' : 'starting', detail: 'port ' + port }
  },
  async preview(ws) {
    const port = await allocate(portKey(ws.projectId, ws.id, 'web'))
    return { kind: 'url', value: laravelUrl(String(port)) }
  },
  async ports(ws) {
    return [{ name: 'web', port: await allocate(portKey(ws.projectId, ws.id, 'web')) }]
  },
}

/**
 * Where Herd keeps its links: one symlink per site, named for the host.
 * Reading it costs a `realpath`; asking `herd links` costs a PHP boot per
 * workspace per refresh.
 */
function herdSites(): string {
  return process.platform === 'win32'
    ? join(homedir(), '.config', 'herd', 'config', 'valet', 'Sites')
    : join(homedir(), 'Library', 'Application Support', 'Herd', 'config', 'valet', 'Sites')
}

/** Whether Herd serves *this* checkout under the name Cockpit gave it. */
function herdLinked(ws: Workspace): boolean {
  try {
    return realpathSync(join(herdSites(), scopedName(ws))) === realpathSync(ws.path)
  } catch {
    return false
  }
}

/**
 * Laravel Herd, when a manifest asks for it with `runtime: herd`. Not
 * portable: it is a machine-local service, and §8 says such a runtime must
 * say so explicitly rather than silently failing elsewhere.
 *
 * Up is "linked", because a link is the only thing Cockpit does to Herd and
 * so the only thing it can honestly report. Herd's nginx answers every
 * `.test` name, unknown ones with a 404, so the URL answering proves nothing
 * on its own — which is how an unlinked checkout used to read as running.
 */
const herdRuntime: Runtime = {
  id: 'herd',
  portable: false,
  exclusive: false,
  async provision(ws) {
    if (existsSync(join(ws.path, 'vendor'))) return { ok: true, detail: 'vendor present' }
    const r = await run('composer', ['install'], { cwd: ws.path, timeoutMs: 600_000 })
    return { ok: r.ok, detail: r.ok ? 'composer install done' : r.stderr.slice(-800) }
  },
  async up(ws) {
    // Herd serves linked folders permanently; "up" means link + ensure served.
    // The link name carries the topic, or two topics fight over one host.
    const r = await run('herd', ['link', scopedName(ws)], { cwd: ws.path, timeoutMs: 30_000 })
    return { ok: r.ok, detail: r.ok ? 'linked as ' + scopedName(ws) : 'herd CLI unavailable' }
  },
  async down(ws) {
    const r = await run('herd', ['unlink', scopedName(ws)], { cwd: ws.path, timeoutMs: 30_000 })
    return { ok: r.ok, detail: r.ok ? 'unlinked' : 'herd CLI unavailable' }
  },
  async health(ws) {
    if (!herdLinked(ws)) return { status: 'down', detail: 'not linked in Herd' }
    const url = herdUrl(ws)
    const ok = await httpOk(url)
    return { status: ok ? 'up' : 'unhealthy', detail: url }
  },
  async preview(ws) {
    return { kind: 'url', value: herdUrl(ws) }
  },
  async ports() {
    return []
  },
}

function herdUrl(ws: Workspace): string {
  const detail = runtimeDetail(ws)
  const tld = String(detail.tld ?? 'test')
  return 'http://' + scopedName(ws) + '.' + tld
}

const devcontainerRuntime: Runtime = {
  ...composeRuntime,
  id: 'devcontainer',
  exclusive: true,
  async up(ws) {
    const r = await run('devcontainer', ['up', '--workspace-folder', ws.path], { timeoutMs: 900_000 })
    return { ok: r.ok, detail: r.ok ? 'devcontainer up' : r.stderr.slice(-800) }
  },
}

/** §3.9 — no runtime means no server button at all, not a disabled one. */
const REGISTRY: Record<string, Runtime> = {
  node: nodeRuntime,
  expo: expoRuntime,
  declared: declaredRuntime,
  compose: composeRuntime,
  laravel: laravelRuntime,
  herd: herdRuntime,
  devcontainer: devcontainerRuntime,
}

export function runtimeFor(ws: Workspace): Runtime | null {
  const cap = ws.capabilities.find((c) => c.id === 'runtime')
  if (!cap) return null
  return REGISTRY[cap.impl] ?? null
}

export async function runtimeStateFor(ws: Workspace): Promise<RuntimeState | null> {
  const rt = runtimeFor(ws)
  if (!rt) return null
  const processes = sup.listForWorkspace(ws.id)
  const [health, ports] = await Promise.all([
    processes.length || rt.id === 'herd' || rt.id === 'compose'
      ? rt.health(ws)
      : Promise.resolve({ status: 'down' as const, detail: 'not started' }),
    rt.ports(ws).catch(() => []),
  ])
  const preview = health.status === 'up' ? await rt.preview(ws).catch(() => null) : null
  return {
    impl: rt.id,
    status: health.status,
    preview,
    ports: ports.map((p) => ({ name: p.name, port: p.port, scope: 'global' as const })),
    portable: rt.portable,
    exclusive: rt.exclusive,
    processes,
  }
}

/**
 * How long to keep asking before answering `starting` rather than `up`.
 *
 * Generous on purpose: a cold webpack build or a first-run Vite dep
 * optimisation genuinely takes half a minute, and calling that a failure would
 * be a worse lie than the one this replaces.
 */
const UP_TIMEOUT_MS = 45_000
const POLL_MS = 350

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function upResult(over: Partial<RuntimeUpResult>): RuntimeUpResult {
  return { ok: false, status: 'down', detail: '', url: null, waitedMs: 0, log: '', ...over }
}

/**
 * §8 — wait for the thing that was started to actually be up, and report what
 * was observed rather than what was attempted.
 *
 * The old `up` returned `{ ok: true }` on the line after `spawn()`, so the
 * window said *started* for a process that had already died on a missing
 * dependency, and the status only corrected itself on the next probe — long
 * after the toast was gone. Three outcomes are worth telling apart, and this
 * is where they are told apart: it answered, it died (and here is what it
 * said), or it is still coming up, which is not a failure.
 */
async function settle(
  ws: Workspace,
  rt: Runtime,
  procIds: string[],
  timeoutMs: number,
): Promise<RuntimeUpResult> {
  const started = Date.now()
  let lastDetail = ''
  // The first process is the one whose output is shown when there is nothing
  // more specific to show: it is the server the declaration named first.
  const lead = procIds[0] ?? null

  for (;;) {
    const waitedMs = Date.now() - started

    // A process that exited is the answer, and the fastest one there is —
    // there is no point polling a port for 45 seconds when the thing that was
    // meant to bind it is already gone.
    for (const id of procIds) {
      const st = sup.statusOf(id)
      if (st && !st.alive) {
        return upResult({
          ok: false,
          status: 'down',
          detail: sup.labelOf(id) + ' exited with code ' + (st.exitCode ?? '?') + ' before it answered',
          waitedMs,
          log: sup.tail(id, 24),
        })
      }
    }

    const h = await rt.health(ws)
    lastDetail = h.detail

    if (h.status === 'up') {
      const preview = await rt.preview(ws).catch(() => null)
      return upResult({
        ok: true,
        status: 'up',
        detail: h.detail,
        url: preview?.kind === 'url' ? (preview.value ?? null) : null,
        waitedMs: Date.now() - started,
        log: lead ? sup.tail(lead, 8) : '',
      })
    }
    if (h.status === 'unhealthy') {
      return upResult({
        ok: false,
        status: 'unhealthy',
        detail: h.detail,
        waitedMs: Date.now() - started,
        log: lead ? sup.tail(lead, 24) : '',
      })
    }

    if (Date.now() - started >= timeoutMs) break
    await sleep(POLL_MS)
  }

  // Alive, but silent. Not a failure — a slow one, and saying so is the point.
  return upResult({
    ok: true,
    status: 'starting',
    detail: 'still starting after ' + Math.round(timeoutMs / 1000) + 's — ' + lastDetail,
    waitedMs: Date.now() - started,
    log: lead ? sup.tail(lead, 12) : '',
  })
}

export async function up(ws: Workspace, names?: string[]): Promise<RuntimeUpResult> {
  // Switched off for this repository (features.ts): nothing starts, whoever asks.
  if (ws.off?.includes('servers')) throw new Error('Servers are switched off for ' + ws.name + '.')
  const rt = runtimeFor(ws)
  if (!rt) return upResult({ status: 'unknown', detail: 'no runtime for this workspace' })

  append({ type: 'runtime.provision', workspaceId: ws.id, payload: { impl: rt.id } })
  const prov = await rt.provision(ws)
  if (!prov.ok) {
    append({
      type: 'runtime.up',
      level: 'error',
      workspaceId: ws.id,
      payload: { impl: rt.id, detail: prov.detail, phase: 'provision' },
    })
    return upResult({ detail: prov.detail, log: prov.detail })
  }

  const res = await rt.up(ws, names)
  if (!res.ok) {
    append({
      type: 'runtime.up',
      level: 'error',
      workspaceId: ws.id,
      payload: { impl: rt.id, detail: res.detail },
    })
    return upResult({ detail: res.detail, log: res.detail })
  }

  const settled = await settle(ws, rt, res.procIds ?? [], UP_TIMEOUT_MS)
  append({
    type: 'runtime.up',
    level: settled.ok ? 'info' : 'error',
    workspaceId: ws.id,
    payload: {
      impl: rt.id,
      // What the runtime set up, then what was actually observed of it.
      detail: res.detail + ' — ' + settled.detail,
      status: settled.status,
      waitedMs: settled.waitedMs,
    },
  })
  // The launch line names the port and how it was passed; the settle line says
  // what came of it. Both matter, so neither is dropped.
  return { ...settled, detail: res.detail + ' — ' + settled.detail }
}

/** §8 — what the servers of this workspace have written, the dead included. */
export function logs(ws: Workspace) {
  return sup.logsForWorkspace(ws.id)
}

export function clearLogs(ws: Workspace) {
  sup.clearWorkspace(ws.id)
  return { ok: true as const }
}

export async function down(ws: Workspace, names?: string[]) {
  const rt = runtimeFor(ws)
  if (!rt) return { ok: false, detail: 'no runtime for this workspace' }
  const going = sup.targetsOf(ws.id, names)
  let res = await rt.down(ws, names)
  // The sweep behind the runtime's own `down` exists because a runtime may
  // detach what it started; narrowed with `names`, so stopping one server no
  // longer takes the rest of the workspace down with it.
  if (names?.length) sup.stopLabelled(ws.id, names)
  else sup.stopWorkspace(ws.id)
  // Answered once they have ended, so the probe that follows sees them gone.
  if (!(await sup.gone(going))) res = { ok: false, detail: 'some servers of ' + ws.name + ' would not stop' }
  append({
    type: 'runtime.down',
    workspaceId: ws.id,
    payload: { impl: rt.id, detail: res.detail, names: names ?? null },
  })
  return res
}

/**
 * §8 — the declared servers of this checkout, by name, with what is true of
 * each one now.
 *
 * Empty for every runtime but the declared one, and that is the honest answer
 * rather than a missing feature: a detected `node` or Laravel project, Herd
 * and Compose have one opaque "the servers" and no handle on any part of it. The window
 * reads an empty list as "nothing to pick" and keeps the plain switch.
 */
export async function servers(ws: Workspace): Promise<DeclaredServer[]> {
  if (runtimeFor(ws)?.id !== 'declared') return []
  const onStart = startsOnPress(ws)
  return (await hostedServersOf(ws)).map((s) => ({
    name: s.name,
    cmd: s.cmd,
    url: s.url,
    port: s.port,
    open: s.open,
    inStart: onStart(s.name),
    unresolved: s.unresolved,
  }))
}

export async function health(ws: Workspace) {
  const rt = runtimeFor(ws)
  if (!rt) return { status: 'unknown', detail: 'no runtime' }
  const r = await rt.health(ws)
  append({ type: 'runtime.health', level: 'debug', workspaceId: ws.id, payload: r })
  return r
}

export async function preview(ws: Workspace) {
  const rt = runtimeFor(ws)
  if (!rt) return { kind: 'none' as const }
  return rt.preview(ws)
}

/** Reads a compose file only to surface service names in the UI. */
export function composeServices(ws: Workspace): string[] {
  const detail = runtimeDetail(ws)
  const file = String(detail.file ?? 'compose.yaml')
  const p = join(ws.path, file)
  if (!existsSync(p)) return []
  try {
    const text = readFileSync(p, 'utf8')
    const out: string[] = []
    let inServices = false
    for (const line of text.split('\n')) {
      if (/^services:\s*$/.test(line)) {
        inServices = true
        continue
      }
      if (inServices) {
        if (/^\S/.test(line)) break
        const m = /^ {2}(\w[\w-]*):/.exec(line)
        if (m?.[1]) out.push(m[1])
      }
    }
    return out
  } catch {
    return []
  }
}
