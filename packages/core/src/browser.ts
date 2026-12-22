import { execFileSync } from 'node:child_process'
import { accessSync, constants, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, hostname, platform } from 'node:os'
import { join } from 'node:path'
import type { BrowserContext, CDPSession, Page, Request } from 'playwright-core'
import { newId } from '@cockpit/shared'
import type {
  BrowserHover, BrowserInput, BrowserLogLine, BrowserPicked, BrowserRequest, BrowserRequestDetail, BrowserState,
  BrowserStorage, BrowserStorageArea,
} from '@cockpit/shared'
import { COCKPIT_HOME, loadConfig } from './config.js'

/**
 * The agent's browser, and the person's view of it.
 *
 * It runs where the core runs, never where the window is. That is the whole
 * design: the dev servers an agent wants to look at are on the core's machine
 * (`localhost` on the home server is the server's), and so are the repositories
 * it is checking its work against. A browser inside the window would see the
 * window's localhost, which on a server-hosted core is the wrong machine, and
 * it would die with the window while the agent is still working.
 *
 * So the core drives a headless Chromium through Playwright, and a window that
 * opens the Browser tool watches the page as a screencast (CDP JPEG frames sent
 * down the same socket) and drives it with the person's own mouse and keys,
 * sent back up. The agent and the person are on the same page, literally.
 *
 * One profile per core (`browser/profile`), so a sign-in made in the Browser
 * tool is one the agent can use next turn. One tab per conversation, keyed by
 * its id, so two agents at work never fight over a page; the person browsing
 * with no conversation open gets a tab of their own per place (`place:<id>`).
 */

const ROOT = join(COCKPIT_HOME, 'browser')
const PROFILE = join(ROOT, 'profile')
const SHOTS = join(ROOT, 'shots')

/** What a page is sized at until someone says otherwise: a laptop, not a phone. */
export const DEFAULT_VIEWPORT = { width: 1280, height: 800 }

/** Past this, the least recently used tab nobody is watching is closed. */
const MAX_TABS = 12
/** No tab used and nobody watching for this long: the browser goes, and its memory with it. */
const IDLE_MS = 15 * 60_000
/** Screenshots older than this are deleted on start: they are evidence of a turn, not an archive. */
const SHOT_DAYS = 30
/** A console line kept per tab, newest last. */
const LOG_MAX = 500
/** Requests kept per tab; a new document starts the list over, as devtools does. */
const NET_MAX = 600
/** A response body is read on demand up to this, and shown cut past it. */
const BODY_MAX = 256 * 1024

export type LogLine = BrowserLogLine

export interface Watcher {
  send(msg: Record<string, unknown>): void
  /** The socket's own backlog: frames are held, not queued, while it is full. */
  backlog(): number
  /** A window on this machine: the socket is free, so every frame can be exact. */
  lossless?: boolean
  /** A window on another machine: its frames are bytes, and paced by what it says it has drawn. */
  link?: Link
}

/** The live view's way to a window on a network. */
export interface Link {
  /** A frame's header, then its image as it is (base64 in JSON would be a third more). */
  sendBytes(head: Record<string, unknown>, image: Buffer): void
  /** Frames sent and not drawn yet, and when each left; the `timed` ones tell how the link does. */
  flight: Map<number, { at: number; sharp: boolean; timed: boolean }>
  sent: number
  /** The newest frame, waiting for room: a newer one takes its place. */
  next: Frame | null
  /** The sharp frames the window still holds, oldest first. */
  kept: number[]
  /** How long a moving frame takes to be drawn: lately, and at its best. */
  delay: number
  best: number
}

export function linkOf(sendBytes: Link['sendBytes']): Link {
  return { sendBytes, flight: new Map(), sent: 0, next: null, kept: [], delay: 0, best: Infinity }
}

interface Tab {
  key: string
  page: Page
  cdp: CDPSession | null
  casting: boolean
  watchers: Set<Watcher>
  log: LogLine[]
  /** How far `browser_console` has read, so the agent is told what is new. */
  logRead: number
  usedAt: number
  /** An agent's call is running on this page: the window says so. */
  acting: number
  /** The person's input, one event after the other: a click's up never overtakes its down. */
  inputs: Promise<void>
  /** The size follows the watching pane (BrowserState.fit) until someone chooses one. */
  fit: boolean
  /** A move or a wheel queued and not applied yet: the next one joins it rather than queue behind it. */
  queued: BrowserInput | null
  /** Wheel events the page has been given and not painted yet. */
  wheels: Set<Promise<void>>
  /** The Network list, oldest first, and each entry's request for its detail. */
  net: BrowserRequest[]
  reqs: Map<string, Request>
  /** A document is loading; and why the last one did not, in words. */
  loading: boolean
  error: string | null
  /** The address that failed, which the error page stands in for. */
  failedUrl: string | null
  /** When the person last pressed a key in it. */
  typedAt: number
  /** When the cursor under the person's pointer was last read. */
  cursorAt: number
  /** What the watchers have not been sent yet; flushed a few times a second. */
  pend: { console: BrowserLogLine[]; requests: Map<string, BrowserRequest>; reset: boolean; timer: NodeJS.Timeout | null }
}

let launching: Promise<BrowserContext> | null = null
let context: BrowserContext | null = null
const tabs = new Map<string, Tab>()
let idleTimer: NodeJS.Timeout | null = null

/* ── finding a Chromium ─────────────────────────────────────────────────── */

/**
 * A Chromium-family browser on this machine, or null.
 *
 * `COCKPIT_BROWSER` wins. Then the browsers people already have, in the order
 * that drives most like the real thing, then whatever Playwright downloaded.
 * Nothing is downloaded here: a browser is a large binary, and installing one
 * is the person's decision (or the server image's, which ships Chromium).
 */
export function findChromium(): string | null {
  const env = process.env.COCKPIT_BROWSER?.trim()
  if (env && existsSync(env)) return env
  const home = homedir()
  const os = platform()
  const fixed: string[] =
    os === 'darwin'
      ? [
          'Google Chrome', 'Chromium', 'Microsoft Edge', 'Brave Browser', 'Google Chrome Canary', 'Vivaldi',
        ].flatMap((n) => [
          '/Applications/' + n + '.app/Contents/MacOS/' + n,
          join(home, 'Applications', n + '.app', 'Contents', 'MacOS', n),
        ])
      : os === 'win32'
        ? [
            join(process.env.PROGRAMFILES ?? 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
            join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
            join(process.env.LOCALAPPDATA ?? '', 'Google\\Chrome\\Application\\chrome.exe'),
            join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
            join(process.env.PROGRAMFILES ?? 'C:\\Program Files', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'),
          ]
        : [
            '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
            '/usr/bin/microsoft-edge', '/usr/bin/brave-browser', '/snap/bin/chromium',
          ]
  for (const p of fixed) if (p && existsSync(p)) return p
  return playwrightDownload(os)
}

/** A Chromium Playwright itself installed (`npx playwright install chromium`). */
function playwrightDownload(os: NodeJS.Platform): string | null {
  const cache =
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
    (os === 'darwin'
      ? join(homedir(), 'Library', 'Caches', 'ms-playwright')
      : os === 'win32'
        ? join(process.env.LOCALAPPDATA ?? '', 'ms-playwright')
        : join(homedir(), '.cache', 'ms-playwright'))
  let dirs: string[]
  try {
    dirs = readdirSync(cache).filter((d) => d.startsWith('chromium')).sort().reverse()
  } catch {
    return null
  }
  for (const d of dirs) {
    const base = join(cache, d)
    const tries =
      os === 'darwin'
        ? [
            'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
            'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
            'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
            'chrome-headless-shell-mac-arm64/chrome-headless-shell',
            'chrome-headless-shell-mac-x64/chrome-headless-shell',
          ]
        : os === 'win32'
          ? ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe', 'chrome-headless-shell-win64/chrome-headless-shell.exe']
          : ['chrome-linux64/chrome', 'chrome-linux/chrome', 'chrome-headless-shell-linux64/chrome-headless-shell']
    for (const t of tries) if (existsSync(join(base, t))) return join(base, t)
  }
  return null
}

export const NO_BROWSER =
  'There is no Chromium-family browser on the machine Cockpit\'s core runs on, so there is no page to drive. ' +
  'Install Google Chrome or Chromium there (on Linux: apt install chromium), or point COCKPIT_BROWSER at one, then try again.'

/* ── the browser itself ─────────────────────────────────────────────────── */

function inContainer(): boolean {
  return existsSync('/.dockerenv') || existsSync('/run/.containerenv')
}

/**
 * The browser as this Mac's own code, whatever this core is.
 *
 * The Intel build of Cockpit runs under Rosetta on Apple Silicon, and a
 * universal Chromium started from a translated process is given its Intel
 * half: every page's script then runs translated, two to three times slower.
 * `arch -arm64` picks the native half; Playwright's pipe passes through it.
 */
function nativeOf(exe: string): string {
  if (process.platform !== 'darwin' || process.arch !== 'x64' || !translated() || !hasArm64(exe)) return exe
  const sh = join(ROOT, 'native-browser.sh')
  writeFileSync(sh, `#!/bin/sh\nexec /usr/bin/arch -arm64 '${exe.replaceAll("'", `'\\''`)}' "$@"\n`)
  chmodSync(sh, 0o755)
  return sh
}

/** This process is Intel code running under Rosetta. */
function translated(): boolean {
  try {
    return execFileSync('/usr/sbin/sysctl', ['-in', 'sysctl.proc_translated'], { encoding: 'utf8' }).trim() === '1'
  } catch {
    return false
  }
}

/** A Mach-O universal binary with an arm64 slice, read from its header. */
export function hasArm64(exe: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(exe, 'r')
    const b = Buffer.alloc(4096)
    const n = readSync(fd, b, 0, b.length, 0)
    const magic = b.readUInt32BE(0)
    if (magic !== 0xcafebabe && magic !== 0xcafebabf) return false
    const size = magic === 0xcafebabe ? 20 : 32
    const count = b.readUInt32BE(4)
    for (let i = 0; i < count && 8 + (i + 1) * size <= n; i++) if (b.readUInt32BE(8 + i * size) === 0x0100000c) return true
    return false
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * A Linux GPU this process may use. Headless Chromium paints on the CPU unless
 * told otherwise; on a home server's Intel graphics a page scrolls at 55
 * frames a second rather than 40, and answers sooner while a sharp frame is
 * taken. In a container the device has to be handed in, and the EGL driver
 * installed (deploy/docker-compose.yml, deploy/Dockerfile).
 */
function hasGpu(): boolean {
  if (platform() !== 'linux') return false
  try {
    accessSync('/dev/dri/renderD128', constants.R_OK | constants.W_OK)
    return true
  } catch {
    return false
  }
}

async function ensureContext(): Promise<BrowserContext> {
  if (context) return context
  if (launching) return launching
  launching = (async () => {
    // The browser closing for idleness still holds the profile.
    if (closing) await closing
    const exe = findChromium()
    if (!exe) throw new Error(NO_BROWSER)
    const { chromium } = await import('playwright-core')
    mkdirSync(PROFILE, { recursive: true })
    // This core is the profile's only user. A lock left by a browser that was
    // killed (a core stopped hard, a container made anew under another host
    // name) would have Chromium refuse to start, as if another machine had it.
    for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) rmSync(join(PROFILE, f), { force: true })
    // A screen at 2x, not only a page emulating one: headless then paints, and
    // casts, at 2x, so the live view is sharp while it moves and needs no
    // second capture when it stops. What the agent is given stays 1x.
    // On Linux, a server most often, there is no GPU to paint with: at 2x a
    // scroll ran at 9 to 16 frames a second, at 1x at 50. There the page moves
    // at 1x and its sharp frame comes when it stops.
    const args: string[] = ['--force-device-scale-factor=' + (platform() === 'linux' ? 1 : SHARP_SCALE)]
    // Docker's default seccomp profile refuses the namespaces Chromium's
    // sandbox is made of, and /dev/shm there is 64 MB. The container is the
    // sandbox on a server.
    if (platform() === 'linux' && inContainer()) args.push('--no-sandbox', '--disable-dev-shm-usage')
    if (hasGpu()) args.push('--use-angle=gl-egl', '--ignore-gpu-blocklist')
    const ctx = await chromium.launchPersistentContext(PROFILE, {
      executablePath: nativeOf(exe),
      headless: true,
      viewport: DEFAULT_VIEWPORT,
      // Drawn at 2x: the window that watches is on a Retina screen, and a 1x
      // frame shown there is visibly soft. What the agent is given stays 1x
      // (`scale: 'css'` on its screenshots), so the model pays nothing for it.
      deviceScaleFactor: SHARP_SCALE,
      args,
      // A dev server's self-signed certificate is the common case, not an attack.
      ignoreHTTPSErrors: true,
      // The core's own shutdown decides; Playwright still kills the browser on exit.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      // The engine's env is the core's, and the core may be running as Electron.
      env: Object.fromEntries(Object.entries(process.env).filter(([k, v]) => k !== 'ELECTRON_RUN_AS_NODE' && v !== undefined)) as Record<string, string>,
    })
    ctx.on('close', () => {
      // A browser closed on purpose (closeAll) has already been let go: a newer one may be running.
      if (context !== ctx) return
      context = null
      for (const t of tabs.values()) orphan(t)
      tabs.clear()
    })
    // The blank page a persistent context opens with is nobody's.
    for (const p of ctx.pages()) void p.close().catch(() => {})
    context = ctx
    return ctx
  })()
  try {
    return await launching
  } finally {
    launching = null
  }
}

function touchIdle(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    idleTimer = null
    const watched = [...tabs.values()].some((t) => t.watchers.size)
    const recent = [...tabs.values()].some((t) => Date.now() - t.usedAt < IDLE_MS)
    if (watched || recent) return touchIdle()
    void closeAll()
  }, IDLE_MS)
  idleTimer.unref?.()
}

let closing: Promise<void> | null = null

export async function closeAll(): Promise<void> {
  const c = context
  context = null
  for (const t of tabs.values()) {
    gone.set(t.key, 'idle')
    orphan(t)
  }
  tabs.clear()
  if (!c) return closing ?? undefined
  closing = c.close().catch(() => {})
  await closing
  closing = null
}

/**
 * Why a tab closed that its owner did not close: said once, on the next call,
 * so the agent knows its refs and page are gone rather than finding an empty
 * tab with no word why.
 */
const gone = new Map<string, 'idle' | 'evicted' | 'crashed'>()

export function goneWhy(key: string): string | null {
  const why = gone.get(key)
  if (!why) return null
  gone.delete(key)
  return why === 'crashed'
    ? 'The page this conversation had open crashed (out of memory, most often), and the tab started over empty.'
    : why === 'evicted'
      ? 'This conversation\'s tab was closed to make room for others, and started over empty.'
      : 'The browser had been idle and was closed; this conversation\'s tab started over empty.'
}

const making = new Map<string, Promise<Tab>>()

/** The tab for this key, made if there is none; two first calls get the same one. */
export async function tab(key: string): Promise<Tab> {
  const had = tabs.get(key)
  if (had && !had.page.isClosed()) {
    had.usedAt = Date.now()
    touchIdle()
    return had
  }
  const m = making.get(key)
  if (m) return m
  const p = makeTab(key, had).finally(() => making.delete(key))
  making.set(key, p)
  return p
}

async function makeTab(key: string, had: Tab | undefined): Promise<Tab> {
  const ctx = await ensureContext()
  const page = await ctx.newPage()
  // Whoever was already looking at this conversation's (empty) page sees it now.
  const watchers = new Set<Watcher>([...(had?.watchers ?? []), ...(pendingWatchers.get(key) ?? [])])
  pendingWatchers.delete(key)
  const t: Tab = {
    key, page, cdp: null, casting: false, watchers, log: [], logRead: 0, usedAt: Date.now(), acting: 0,
    inputs: Promise.resolve(), fit: true, queued: null, wheels: new Set(), net: [], reqs: new Map(), loading: false, error: null, failedUrl: null, typedAt: 0, cursorAt: 0,
    pend: { console: [], requests: new Map(), reset: false, timer: null },
  }
  tabs.set(key, t)
  wire(t)
  evict()
  touchIdle()
  if (t.watchers.size) void startCast(t)
  pushState(t)
  return t
}

export function existing(key: string): Tab | null {
  const t = tabs.get(key)
  return t && !t.page.isClosed() ? t : null
}

function evict(): void {
  if (tabs.size <= MAX_TABS) return
  const idle = [...tabs.values()].filter((t) => !t.watchers.size && !t.acting).sort((a, b) => a.usedAt - b.usedAt)
  for (const t of idle.slice(0, Math.max(0, tabs.size - MAX_TABS))) {
    tabs.delete(t.key)
    gone.set(t.key, 'evicted')
    void t.page.close().catch(() => {})
  }
}

export async function closeTab(key: string): Promise<void> {
  const t = tabs.get(key)
  gone.delete(key)
  if (!t) return
  tabs.delete(key)
  await t.page.close().catch(() => {})
  orphan(t)
}

let logSeq = 0
let reqSeq = 0

/** A line for the console, the agent's and the window's. */
export function addLog(t: Tab, level: LogLine['level'], text: string, source?: string): void {
  const line: LogLine = { id: ++logSeq, at: Date.now(), level, text: text.slice(0, 4000), ...(source ? { source } : {}) }
  t.log.push(line)
  if (t.log.length > LOG_MAX) {
    const drop = t.log.length - LOG_MAX
    t.log.splice(0, drop)
    t.logRead = Math.max(0, t.logRead - drop)
  }
  if (t.watchers.size) {
    t.pend.console.push(line)
    // A page logging in a loop: the window keeps LOG_MAX lines anyway, so no more go in one batch.
    if (t.pend.console.length > LOG_MAX) t.pend.console.splice(0, t.pend.console.length - LOG_MAX)
    flushSoon(t)
  }
}

function netChanged(t: Tab, e: BrowserRequest): void {
  if (!t.watchers.size) return
  t.pend.requests.set(e.id, e)
  flushSoon(t)
}

/** Devtools go out in small batches: a page loading sends a hundred requests in a second. */
function flushSoon(t: Tab): void {
  if (t.pend.timer) return
  t.pend.timer = setTimeout(() => {
    t.pend.timer = null
    const msg = {
      t: 'browser-devtools',
      key: t.key,
      console: t.pend.console,
      requests: [...t.pend.requests.values()],
      ...(t.pend.reset ? { reset: true } : {}),
    }
    t.pend.console = []
    t.pend.requests = new Map()
    t.pend.reset = false
    for (const w of t.watchers) w.send(msg)
  }, 150)
}

function wire(t: Tab): void {
  const add = (level: LogLine['level'], text: string, source?: string) => addLog(t, level, text, source)
  const p = t.page
  /** The tab's own document; a frame not made yet (an iframe's first request) throws, and is not it. */
  const isMain = (r: Request): boolean => {
    try {
      return r.isNavigationRequest() && r.frame() === p.mainFrame()
    } catch {
      return false
    }
  }
  // A renderer that died (out of memory) leaves a page that answers nothing:
  // the tab goes, and the next call starts a new one and says why.
  p.on('crash', () => {
    add('error', 'The page crashed.')
    void closeTab(t.key).then(() => gone.set(t.key, 'crashed'))
  })
  p.on('console', (m) => {
    const type = m.type()
    // The browser's own request for an icon the app never had is not the app's error.
    if (type === 'error' && /favicon\.ico/.test(m.location()?.url ?? '')) return
    const level: LogLine['level'] = type === 'error' ? 'error' : type === 'warning' ? 'warning' : type === 'info' ? 'info' : type === 'debug' ? 'debug' : 'log'
    const loc = m.location()
    const source = loc?.url ? loc.url.replace(/^https?:\/\/[^/]+/, '') + ':' + (loc.lineNumber + 1) : undefined
    add(level, m.text(), source)
  })
  p.on('pageerror', (e) => add('error', 'Uncaught ' + (e.stack || e.message)))
  p.on('requestfailed', (r) => {
    const why = r.failure()?.errorText ?? ''
    // The page itself did not load: said over it, not only in the console.
    if (isMain(r) && !/ERR_ABORTED/.test(why)) {
      t.loading = false
      t.failedUrl = r.url()
      t.error = unreachable(r.url(), why)
      pushState(t)
    }
    const e = entryOf(t, r)
    if (e) {
      e.failed = why || 'failed'
      e.ms = Date.now() - e.start
      netChanged(t, e)
    }
    // A request the page itself dropped (navigating away) is not the app's failure.
    if (!/ERR_ABORTED/.test(why)) add('network', r.method() + ' ' + r.url() + ' failed: ' + why)
  })
  p.on('request', (r) => {
    // A new document: the list starts over, as it does in a browser's own devtools.
    // A redirect is the same navigation: its hops stay in the list, as they do in devtools.
    if (isMain(r) && !r.redirectedFrom()) {
      t.loading = true
      t.error = null
      pushState(t)
      t.net = []
      t.reqs.clear()
      t.pend.requests.clear()
      // Only a window watching has a list to clear; one that opens later reads the list as it is.
      if (t.watchers.size) t.pend.reset = true
      add('nav', 'Navigated to ' + r.url())
    }
    const e: BrowserRequest = {
      id: 'q' + ++reqSeq,
      method: r.method(),
      url: r.url(),
      type: r.resourceType(),
      status: null,
      mime: null,
      start: Date.now(),
      ms: null,
      size: null,
    }
    ids.set(r, e.id)
    t.net.push(e)
    t.reqs.set(e.id, r)
    if (t.net.length > NET_MAX) for (const gone of t.net.splice(0, t.net.length - NET_MAX)) t.reqs.delete(gone.id)
    netChanged(t, e)
  })
  p.on('response', (r) => {
    const e = entryOf(t, r.request())
    if (e) {
      e.status = r.status()
      e.mime = (r.headers()['content-type'] ?? '').split(';')[0] || null
      const len = Number(r.headers()['content-length'])
      if (Number.isFinite(len)) e.size = len
      netChanged(t, e)
    }
    if (r.status() >= 400 && !/\/favicon\.ico(\?|$)/.test(r.url())) add('network', r.request().method() + ' ' + r.url() + ' → ' + r.status())
  })
  p.on('requestfinished', (r) => {
    const e = entryOf(t, r)
    if (!e) return
    const timing = r.timing()
    e.ms = timing.responseEnd > 0 ? Math.round(timing.responseEnd) : Date.now() - e.start
    // The body's true size costs a round trip per request: only for a window watching.
    if (!t.watchers.size) return
    void r
      .sizes()
      .then((z) => {
        e.size = z.responseBodySize
        netChanged(t, e)
      })
      .catch(() => netChanged(t, e))
  })
  // An alert left open freezes the page for everyone, the person included.
  p.on('dialog', (d) => {
    add('dialog', d.type() + ': ' + d.message() + (d.type() === 'beforeunload' ? '' : ' (accepted)'))
    void d.accept().catch(() => {})
  })
  // A link that opens a new tab: followed here instead, so the one page stays the page.
  p.on('popup', (pop) => {
    void (async () => {
      const url = pop.url()
      await pop.close().catch(() => {})
      if (url && url !== 'about:blank') await p.goto(url).catch(() => {})
    })()
  })
  p.on('framenavigated', (f) => {
    if (f !== p.mainFrame()) return
    pushState(t)
    visited(f.url())
  })
  p.on('load', () => {
    t.loading = false
    pushState(t)
  })
  p.on('domcontentloaded', () => pushState(t))
  p.on('close', () => {
    if (tabs.get(t.key) === t) tabs.delete(t.key)
    orphan(t)
  })
}

const ids = new WeakMap<Request, string>()
function entryOf(t: Tab, r: Request): BrowserRequest | null {
  const id = ids.get(r)
  if (!id) return null
  for (let i = t.net.length - 1; i >= 0; i--) if (t.net[i]!.id === id) return t.net[i]!
  return null
}

export function logOf(t: Tab, onlyNew: boolean): { lines: LogLine[]; earlier: number } {
  const from = onlyNew ? t.logRead : 0
  t.logRead = t.log.length
  // The person's own console lines are theirs; a navigation is said by the page line.
  return { lines: t.log.slice(from).filter((l) => l.level !== 'input' && l.level !== 'result' && l.level !== 'nav'), earlier: from }
}

/** Errors since the agent last looked, for the line after an action. */
export function newErrors(t: Tab): number {
  // A failed API call is as much the action's consequence as an exception.
  return t.log.slice(t.logRead).filter((l) => l.level === 'error' || l.level === 'network').length
}

/* ── what the window sees ───────────────────────────────────────────────── */

async function stateOf(t: Tab, extra: Partial<BrowserState> = {}): Promise<BrowserState> {
  const p = t.page
  const v = p.isClosed() ? null : p.viewportSize()
  let title = ''
  if (!p.isClosed()) title = await p.title().catch(() => '')
  return {
    key: t.key,
    open: !p.isClosed(),
    // Chromium's own error page is not where the person was going.
    url: p.isClosed() ? '' : t.error && t.failedUrl && p.url().startsWith('chrome-error:') ? t.failedUrl : p.url(),
    title,
    width: v?.width ?? DEFAULT_VIEWPORT.width,
    height: v?.height ?? DEFAULT_VIEWPORT.height,
    acting: t.acting > 0,
    fit: t.fit,
    loading: t.loading && !p.isClosed(),
    error: t.error,
    ...extra,
  }
}

function pushState(t: Tab, extra: Partial<BrowserState> = {}): void {
  if (!t.watchers.size) return
  void stateOf(t, extra).then((state) => {
    for (const w of t.watchers) w.send({ t: 'browser-state', state })
  })
}

/** The window is sent the page at 2x, for a Retina screen. */
const SHARP_SCALE = 2
/** Chromium's own frames while the page moves: at 2x pixels, 70 keeps up near 150 KB a frame. */
const CAST_QUALITY = 70
/** The same at 1x, best first: a link that falls behind gets the next one down. */
const SOFT_QUALITY = [60, 40, 25]
/** No paint for this long and the page is still: time for the sharp frame. */
const SETTLE_MS = 120
/** The same when the sharp frame is painted anew: up to 200 ms, which must not land between two keystrokes. */
const SETTLE_SOFT_MS = 250
/** And while the person types: a pause between words is not the end. */
const SETTLE_TYPING_MS = 700
/** Frames on their way to a window on a network. More would be a queue: smooth, and late. */
const IN_FLIGHT = 2
/** A frame unanswered for this long is not waited for. */
const LOST_MS = 2000
/** A window this far behind gets no moving frames; it is sent the next one when it catches up. */
const BEHIND = 1_500_000

/**
 * The live view, the way remote desktops do it.
 *
 * While the page moves, the window gets the screencast's frames as Chromium
 * paints them: no capture cost, and paced by the window (a frame is acked,
 * so the next one is made, only once the window has taken the last). The
 * browser runs on a 2x screen, so they are 2x. But they are JPEG, which keeps
 * colour at half resolution: coloured text and icons come out smeared even at
 * quality 95 (25 dB on coloured pixels against 40 on grey).
 *
 * So when the page settles, one lossless PNG of it replaces the last JPEG:
 * what stands still is exact. A plain capture of a 2x screen is a copy of
 * what was painted, about 20 ms. (A Chromium that ignores the 2x screen casts
 * at 1x; its settle capture asks for 2x itself, a re-render at 40 to 90 ms.)
 */
async function startCast(t: Tab, settle = true): Promise<void> {
  if (t.casting || t.page.isClosed()) return
  t.casting = true
  const c = castOf(t)
  c.format = formatFor(t)
  const run = ++c.run
  // Chromium refuses while the page changes process, which is when a tab's
  // first address opens. Given up on there, the tab stayed blank for good.
  for (let tries = 0; tries < 40; tries++) {
    try {
      const cdp = await cdpOf(t)
      await cdp.send('Page.startScreencast', {
        format: c.format,
        ...(c.format === 'jpeg' ? { quality: c.native === false ? SOFT_QUALITY[c.tier] : CAST_QUALITY } : {}),
        maxWidth: 3840,
        maxHeight: 2400,
        everyNthFrame: 1,
      })
      if (settle) sharpen(t)
      return
    } catch {
      await sleep(50)
      // Stopped, or started anew, meanwhile.
      if (c.run !== run || !t.casting) return
      if (t.page.isClosed() || !t.watchers.size) break
    }
  }
  t.casting = false
}

/**
 * PNG when every window watching is on this machine. A moving page is then as
 * sharp as a still one, and nothing changes when it stops: no soft frames, no
 * sharp one landing a moment later. About 700 KB a frame at 2x, which a local
 * socket and the window's decoder (8 ms) take at 60 a second; a window on a
 * network gets JPEG and the settle capture.
 */
function formatFor(t: Tab): 'png' | 'jpeg' {
  return t.watchers.size && [...t.watchers].every((w) => w.lossless) ? 'png' : 'jpeg'
}

/** A window came or went: the cast changes format if the windows now call for another. */
async function recast(t: Tab): Promise<void> {
  if (!t.casting || castOf(t).format === formatFor(t)) return
  await stopCast(t)
  await startCast(t)
}

type CastFrame = { data: string; sessionId: number; metadata: { deviceWidth: number; deviceHeight: number } }

function onFrame(t: Tab, cdp: CDPSession, f: CastFrame): void {
  const c = castOf(t)
  // Taking the sharp frame makes Chromium paint again, the same pixels:
  // counted as a change, it would undo itself and start over, forever.
  if (f.data === c.lastCast) {
    void cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {})
    return
  }
  c.lastCast = f.data
  c.seq++
  clearTimeout(c.settle)
  c.native ??= frameWidth(f.data) >= f.metadata.deviceWidth * 1.5
  // Pixels seen a moment ago, already taken sharp: a caret blinking in a
  // focused field, a spinner's frames. Sent sharp at once, nothing captured.
  const known = c.sharp.get(f.data)
  const frame: Frame = known ? { ...known, key: t.key } : { t: 'browser-frame', key: t.key, data: f.data, width: Math.round(f.metadata.deviceWidth), height: Math.round(f.metadata.deviceHeight) }
  for (const w of t.watchers) give(w, frame, BEHIND)
  void ackWhenTaken(t, cdp, f.sessionId)
  // Exact already: nothing to settle into.
  if (!known && (c.format !== 'png' || !c.native)) c.settle = setTimeout(() => sharpen(t), c.native ? SETTLE_MS : Date.now() - t.typedAt < SETTLE_TYPING_MS ? SETTLE_TYPING_MS : SETTLE_SOFT_MS)
}

/** One picture of the page. `sharp` names a settled one, so a window that holds it is not sent it again. */
interface Frame {
  t: 'browser-frame'
  key: string
  data: string
  width: number
  height: number
  sharp?: number
  [more: string]: unknown
}

/** A frame for one window: now if it keeps up, else the newest once it does (a link), or not at all. */
function give(w: Watcher, frame: Frame, behind: number): void {
  const l = w.link
  if (!l) {
    if (w.backlog() < behind) w.send(frame)
  } else if (roomIn(l)) put(w, l, frame)
  else l.next = frame
}

function roomIn(l: Link): boolean {
  const now = Date.now()
  for (const [n, f] of l.flight) if (now - f.at > LOST_MS) l.flight.delete(n)
  return l.flight.size < IN_FLIGHT
}

function put(w: Watcher, l: Link, frame: Frame): void {
  l.next = null
  const { data, ...head } = frame
  const n = ++l.sent
  // Behind a sharp one, ten times its size, a frame's time says nothing of the link.
  const sharp = frame.sharp !== undefined
  l.flight.set(n, { at: Date.now(), sharp, timed: !sharp && ![...l.flight.values()].some((f) => f.sharp) })
  if (frame.sharp !== undefined) {
    const held = l.kept.includes(frame.sharp)
    l.kept = [...l.kept.filter((s) => s !== frame.sharp), frame.sharp].slice(-SHARP_KEPT)
    if (held) return w.send({ ...head, n })
  }
  l.sendBytes({ ...head, n }, Buffer.from(data, 'base64'))
}

/**
 * A window on a network has drawn frame `n`. This, not the socket's backlog,
 * says how far behind it is: a proxy and the system's own buffers take
 * megabytes at once and look empty from here.
 */
export function seen(key: string, w: Watcher, n: number): void {
  const l = w.link
  const f = l?.flight.get(n)
  if (!l || !f) return
  l.flight.delete(n)
  if (f.timed) {
    const took = Date.now() - f.at
    l.best = Math.min(l.best, took)
    l.delay = l.delay ? l.delay * 0.8 + took * 0.2 : took
  }
  if (l.next) put(w, l, l.next)
  const t = existing(key)
  if (t && f.timed) void tune(t)
}

/** Lighter moving frames for a link that queues them, better ones when it has kept up a while. */
async function tune(t: Tab): Promise<void> {
  const c = castOf(t)
  if (!t.casting || c.native !== false || c.format !== 'jpeg') return
  const queued = Math.max(0, ...[...t.watchers].map((w) => (w.link ? w.link.delay - w.link.best : 0)))
  const since = Date.now() - c.tunedAt
  const tier = queued > 60 && since > 800 ? c.tier + 1 : queued < 20 && since > 10_000 ? c.tier - 1 : c.tier
  if (tier === c.tier || !SOFT_QUALITY[tier]) return
  c.tier = tier
  c.tunedAt = Date.now()
  await stopCast(t)
  // Mid-scroll: the sharp frame waits for the page to stop, as ever.
  if (t.watchers.size) await startCast(t, false)
}

/** The next frame is made once the window has the last: a slow link gets fewer, never older, frames. */
async function ackWhenTaken(t: Tab, cdp: CDPSession, sessionId: number): Promise<void> {
  const full = (w: Watcher) => (w.link ? !roomIn(w.link) : w.backlog() > BEHIND / 3)
  for (const until = Date.now() + 1500; Date.now() < until && [...t.watchers].some(full); ) await sleep(5)
  await cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
}

interface Cast {
  /** Counts the screencast's frames: a sharp capture taken across one is out of date. */
  seq: number
  settle?: ReturnType<typeof setTimeout>
  busy: boolean
  again: boolean
  /** The last screencast frame, to know a repaint of the same pixels. */
  lastCast?: string
  /** The last few sharp frames, by the screencast frame they stand for. */
  sharp: Map<string, Frame>
  /** The cast is 2x itself; known from its first frame. */
  native?: boolean
  format?: 'png' | 'jpeg'
  /** Which SOFT_QUALITY moving frames are at, and since when. */
  tier: number
  tunedAt: number
  /** The cast is stopped while a sharp frame is taken; this takes it up again. */
  resume?: () => Promise<void>
  /** Counts the starts, so one still trying knows it was replaced. */
  run: number
}

/** A frame's width in pixels, read from its PNG or JPEG header; 0 if not found. */
export function frameWidth(b64: string): number {
  const b = Buffer.from(b64.slice(0, 8192), 'base64')
  // PNG: the signature, then IHDR, whose first field is the width.
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47) return b.readUInt32BE(16)
  let i = 2
  while (i + 8 < b.length && b[i] === 0xff) {
    const mk = b[i + 1]!
    if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) return b.readUInt16BE(i + 7)
    i += 2 + b.readUInt16BE(i + 2)
  }
  return 0
}
const SHARP_KEPT = 3
let sharpId = 0
const casts = new WeakMap<Tab, Cast>()
function castOf(t: Tab): Cast {
  let c = casts.get(t)
  if (!c) casts.set(t, (c = { seq: 0, busy: false, again: false, sharp: new Map(), tier: 0, tunedAt: 0, run: 0 }))
  return c
}

/** The page as it stands, lossless at 2x. Dropped if the page moved while it was taken. */
function sharpen(t: Tab): void {
  const c = castOf(t)
  // A cast just started sends its first frame by itself, and its settling brings this back.
  if (c.native === undefined) return
  if (c.busy) {
    c.again = true
    return
  }
  c.busy = true
  c.again = false
  void (async () => {
    try {
      if (!t.casting || !t.cdp || t.page.isClosed() || !t.watchers.size) return
      const seq = c.seq
      const of = c.lastCast
      const v = t.page.viewportSize() ?? DEFAULT_VIEWPORT
      let shot: { data: string }
      let moved = false
      if (c.native) {
        shot = (await t.cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true })) as { data: string }
      } else {
        const m = (await t.cdp.send('Page.getLayoutMetrics')) as { cssVisualViewport: { pageX: number; pageY: number } }
        // Painted at 2x for the capture then at 1x again, the page casts a
        // frame of each, and both would be drawn over the sharp one. With the
        // cast stopped meanwhile it sends one, the bytes of the last: dropped
        // as a repaint, while a page that did change sends something else.
        const resume = async () => {
          if (c.resume !== resume) return
          c.resume = undefined
          if (!t.casting) return
          t.casting = false
          await startCast(t, false)
        }
        c.resume = resume
        await t.cdp.send('Page.stopScreencast')
        try {
          shot = (await t.cdp.send('Page.captureScreenshot', {
            format: 'png',
            // A slow link gains more from a smaller picture than from a sooner one.
            optimizeForSpeed: c.tier === 0,
            clip: { x: m.cssVisualViewport.pageX, y: m.cssVisualViewport.pageY, width: v.width, height: v.height, scale: SHARP_SCALE },
          })) as { data: string }
        } finally {
          // Taken up already by the person's hand: this picture is of before it.
          moved = c.resume !== resume
          await resume()
        }
      }
      if (moved || seq !== c.seq) return
      const frame: Frame = { t: 'browser-frame', key: t.key, data: shot.data, width: v.width, height: v.height, sharp: ++sharpId }
      for (const w of t.watchers) give(w, frame, 4_000_000)
      if (of) {
        c.sharp.delete(of)
        c.sharp.set(of, frame)
        for (const k of c.sharp.keys()) if (c.sharp.size > SHARP_KEPT) c.sharp.delete(k)
      }
    } catch {
      /* a page navigating away mid-capture: its next paint brings another */
    } finally {
      c.busy = false
      if (c.again) sharpen(t)
    }
  })()
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function stopCast(t: Tab): Promise<void> {
  if (!t.casting) return
  t.casting = false
  const c = castOf(t)
  c.resume = undefined
  c.sharp.clear()
  // A restarted cast's first frame must not be taken for a repaint of the last.
  c.lastCast = undefined
  await t.cdp?.send('Page.stopScreencast').catch(() => {})
}

/**
 * A window starts looking at a tab. The tab is not made by looking: a
 * conversation that never browsed has nothing to show, and the window says so.
 */
export function watch(key: string, w: Watcher): () => void {
  let t = existing(key)
  if (!t) {
    // Kept as a placeholder so the watcher is there when the tab is made.
    const pending = pendingWatchers.get(key) ?? new Set<Watcher>()
    pending.add(w)
    pendingWatchers.set(key, pending)
    w.send({ t: 'browser-state', state: closedState(key) })
  } else {
    t.watchers.add(w)
    t.usedAt = Date.now()
    void startCast(t)
    void recast(t)
    pushState(t)
    // A frame now, not at the next change: a still page sends none.
    sharpen(t)
  }
  return () => {
    const pend = pendingWatchers.get(key)
    pend?.delete(w)
    if (pend && !pend.size) pendingWatchers.delete(key)
    const now = existing(key)
    if (!now) return
    now.watchers.delete(w)
    if (!now.watchers.size) void stopCast(now)
    else void recast(now)
  }
}

const pendingWatchers = new Map<string, Set<Watcher>>()

function closedState(key: string): BrowserState {
  return { key, open: false, url: '', title: '', ...DEFAULT_VIEWPORT, acting: false, fit: true, loading: false, error: null }
}

/**
 * The page under `from` becomes `to`'s, when `to` has none: the person was
 * previewing in their place's tab and a conversation started there. Those
 * watching `from` are told it went; those already watching `to` see it.
 */
export function adopt(from: string, to: string): boolean {
  const t = existing(from)
  if (!t || from === to || existing(to) || t.page.url() === 'about:blank') return false
  tabs.delete(from)
  const left = pendingWatchers.get(from) ?? new Set<Watcher>()
  for (const w of t.watchers) {
    w.send({ t: 'browser-state', state: closedState(from) })
    left.add(w)
  }
  if (left.size) pendingWatchers.set(from, left)
  t.watchers = new Set(pendingWatchers.get(to) ?? [])
  pendingWatchers.delete(to)
  t.key = to
  t.usedAt = Date.now()
  tabs.set(to, t)
  if (t.watchers.size) {
    void startCast(t)
    sharpen(t)
  } else void stopCast(t)
  pushState(t)
  return true
}

/**
 * A tab that went (closed, evicted, the browser gone): its watchers are told,
 * and wait for the next tab under the same key rather than being dropped.
 */
function orphan(t: Tab): void {
  if (!t.watchers.size) return
  const empty = closedState(t.key)
  const pending = pendingWatchers.get(t.key) ?? new Set<Watcher>()
  for (const w of t.watchers) {
    w.send({ t: 'browser-state', state: empty })
    pending.add(w)
  }
  pendingWatchers.set(t.key, pending)
  t.watchers.clear()
  t.casting = false
}

/** Marks a tab as driven by the agent while `run` goes, so the window can say so. */
export async function acting<T>(t: Tab, run: () => Promise<T>): Promise<T> {
  t.acting++
  if (t.acting === 1) pushState(t)
  try {
    return await run()
  } finally {
    t.acting--
    t.usedAt = Date.now()
    pushState(t)
  }
}

export async function resize(t: Tab, width: number, height: number, fit = false): Promise<void> {
  t.fit = fit
  await t.page.setViewportSize({ width, height })
  if (t.casting) {
    await stopCast(t)
    await startCast(t)
  }
  pushState(t)
}

/* ── the person's hands ─────────────────────────────────────────────────── */

export type { BrowserInput }

export function input(key: string, i: BrowserInput): Promise<void> {
  const t = existing(key)
  if (!t) return Promise.resolve()
  t.usedAt = Date.now()
  if (i.kind === 'key' || i.kind === 'text') t.typedAt = t.usedAt
  // The page answers the hand at once; the sharp frame can wait for it to stop.
  if (i.kind !== 'move') void casts.get(t)?.resume?.()
  // A trackpad sends a wheel event every few milliseconds, faster than a page
  // takes them: queued one by one, a flick kept scrolling long after the
  // fingers stopped. One still waiting takes the next one's distance instead.
  const q = t.queued
  if (q && q.kind === i.kind && (i.kind === 'wheel' || i.kind === 'move')) {
    q.x = i.x
    q.y = i.y
    if (i.kind === 'wheel') {
      q.dx = (q.dx ?? 0) + (i.dx ?? 0)
      q.dy = (q.dy ?? 0) + (i.dy ?? 0)
    }
    return t.inputs
  }
  const own = { ...i }
  t.queued = i.kind === 'wheel' || i.kind === 'move' ? own : null
  t.inputs = t.inputs
    .then(() => {
      if (t.queued === own) t.queued = null
      return apply(t, own)
    })
    .catch(() => {})
  return t.inputs
}

/** How many wheel events may be on their way into the page at once. */
const WHEELS = 4

async function apply(t: Tab, i: BrowserInput): Promise<void> {
  const m = t.page.mouse
  switch (i.kind) {
    case 'move':
      await m.move(i.x ?? 0, i.y ?? 0)
      break
    case 'down':
      await m.move(i.x ?? 0, i.y ?? 0)
      await m.down({ button: i.button ?? 'left', clickCount: i.clicks ?? 1 })
      break
    case 'up':
      await m.move(i.x ?? 0, i.y ?? 0)
      await m.up({ button: i.button ?? 'left', clickCount: i.clicks ?? 1 })
      break
    case 'wheel':
      // One call, at the pointer, rather than Playwright's move then wheel.
      if (t.cdp) {
        // Answered once the page has painted it, 50 ms on a server with no GPU:
        // waited for one by one, a scroll moved twenty times a second. A few
        // overlap (they are taken in order); past that, the next ones add up.
        const sent = t.cdp
          .send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: i.x ?? 0, y: i.y ?? 0, deltaX: i.dx ?? 0, deltaY: i.dy ?? 0 })
          .then(() => {}, () => {})
          .finally(() => t.wheels.delete(sent))
        t.wheels.add(sent)
        if (t.wheels.size >= WHEELS) await Promise.race(t.wheels)
      } else {
        await m.move(i.x ?? 0, i.y ?? 0)
        await m.wheel(i.dx ?? 0, i.dy ?? 0)
      }
      break
    case 'key':
      if (i.key) await t.page.keyboard.press(i.key)
      break
    case 'text':
      if (i.text) await t.page.keyboard.insertText(i.text)
      break
  }
}

export async function navigate(key: string, url: string): Promise<BrowserState> {
  const t = await tab(key)
  const go = url.trim()
  if (go === 'stop') {
    await t.page.evaluate('window.stop()').catch(() => {})
    t.loading = false
    pushState(t)
    return stateOf(t)
  }
  // Reloading Chromium's error page is trying the address again.
  const retry = go === 'reload' && t.error && t.failedUrl ? t.failedUrl : null
  const target = retry ?? (go === 'back' || go === 'forward' || go === 'reload' ? null : normalizeUrl(go))
  try {
    if (go === 'back') await t.page.goBack({ timeout: 30_000 })
    else if (go === 'forward') await t.page.goForward({ timeout: 30_000 })
    else if (go === 'reload' && !retry) await t.page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 })
    else {
      await carrySignIn(target!)
      await t.page.goto(target!, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    }
  } catch (e) {
    const why = (e as Error).message ?? String(e)
    // Another navigation took over (a redirect, a second click): not a failure.
    if (!/ERR_ABORTED|interrupted by another navigation/i.test(why)) {
      t.failedUrl = target ?? t.failedUrl
      t.error = unreachable(t.failedUrl ?? t.page.url(), why.split('\n')[0] ?? why)
      t.loading = false
      pushState(t)
    }
  }
  return stateOf(t)
}

/** A failed load, in words that say what to do: most often, a dev server that is not running. */
export function unreachable(url: string, why: string): string {
  if (/ERR_CONNECTION_REFUSED|ECONNREFUSED/.test(why)) {
    return 'Nothing answers at ' + url + ' on ' + hostname() + '. Is its dev server running there?'
  }
  if (/ERR_NAME_NOT_RESOLVED/.test(why)) return 'No such host: ' + url + '.'
  if (/Timeout/i.test(why)) return url + ' took longer than 30 s to load.'
  if (/ERR_CERT/.test(why)) return url + ': the certificate was refused.'
  return 'Could not open ' + url + ': ' + why.replace(/^\w+\.\w+:\s*/, '').replace(/\s*Call log:[\s\S]*$/, '')
}

/* ── one sign-in per server, whatever its port ──────────────────────────── */

/*
 * Each topic runs its own copy of a declared server, on a port of its own,
 * and a browser keeps localStorage per origin, port included. An app that
 * keeps its sign-in there (a token, most SPAs) asked for it again on every
 * topic. So the first time this browser opens a port of a declared server, it
 * is given what the port of the same server last opened had: the same app,
 * the same person. Only keys it lacks, and only once: after that the port is
 * its own, so signing out there stays signed out. Cookies need none of this,
 * they ignore the port.
 */

const SIGNINS = join(ROOT, 'signins.json')
const SEEN_MAX = 1000

interface SignIns {
  /** `<project>/<server>` → the origin of it last opened. */
  last: Record<string, string>
  /** Origins this browser has opened: never filled in again. */
  seen: string[]
}

let signIns: SignIns | null = null
let signInsTimer: NodeJS.Timeout | null = null

function signInsOf(): SignIns {
  if (signIns) return signIns
  try {
    const raw = JSON.parse(readFileSync(SIGNINS, 'utf8')) as Partial<SignIns>
    signIns = { last: raw.last && typeof raw.last === 'object' ? raw.last : {}, seen: Array.isArray(raw.seen) ? raw.seen : [] }
  } catch {
    signIns = { last: {}, seen: [] }
  }
  return signIns
}

function saveSignInsSoon(): void {
  if (signInsTimer) return
  signInsTimer = setTimeout(() => {
    signInsTimer = null
    try {
      mkdirSync(ROOT, { recursive: true })
      writeFileSync(SIGNINS, JSON.stringify(signInsOf()))
    } catch {
      /* the next visit writes it again */
    }
  }, 500)
  signInsTimer.unref?.()
}

function loopbackOrigin(url: string): string | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (!/^https?:$/.test(u.protocol) || !u.port) return null
  return /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname) ? u.origin : null
}

/** The declared server on a loopback origin's port, as `<project>/<server>`; null for anything else. */
export function serverAt(origin: string): string | null {
  const port = Number(new URL(origin).port)
  for (const [k, p] of Object.entries(loadConfig().portAssignments)) {
    if (p !== port) continue
    // `<project>/<workspace>/<server>`: the workspace is what differs between topics.
    const a = k.indexOf('/')
    const b = k.indexOf('/', a + 1)
    return a > 0 && b > a ? k.slice(0, a) + '/' + k.slice(b + 1) : null
  }
  return null
}

function markSeen(s: SignIns, origin: string): void {
  if (s.seen.includes(origin)) return
  s.seen.push(origin)
  if (s.seen.length > SEEN_MAX) s.seen.splice(0, s.seen.length - SEEN_MAX)
}

/** A page opened: its origin is now the one its server's sign-in is taken from. */
function visited(url: string): void {
  const origin = loopbackOrigin(url)
  if (!origin) return
  const id = serverAt(origin)
  if (!id) return
  const s = signInsOf()
  markSeen(s, origin)
  s.last[id] = origin
  saveSignInsSoon()
}

const READ_LOCAL = 'JSON.stringify(Object.entries(localStorage))'
const fillStorage = (items: string) => `((items) => {
  let n = 0
  for (const [k, v] of items) if (localStorage.getItem(k) === null) { localStorage.setItem(k, v); n++ }
  return n
})(${items})`

/**
 * Before the first visit to `url`'s origin: the sign-in its server had on
 * the port last used, if it is a declared server's. Read and written through
 * a page of each origin (Chromium hands storage only to a page of its own),
 * whose every request is answered here: neither server is asked anything.
 * Returns how many keys were filled in.
 */
export async function carrySignIn(url: string): Promise<number> {
  const origin = loopbackOrigin(url)
  if (!origin) return 0
  const id = serverAt(origin)
  if (!id) return 0
  const s = signInsOf()
  if (s.seen.includes(origin)) return 0
  markSeen(s, origin)
  saveSignInsSoon()
  const from = s.last[id]
  if (!from || from === origin) return 0
  const helper = await (await ensureContext()).newPage()
  try {
    await helper.route('**/*', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '' }))
    await helper.goto(from + '/', { timeout: 5000 })
    const items = await helper.evaluate(READ_LOCAL)
    if (typeof items !== 'string' || items === '[]') return 0
    await helper.goto(origin + '/', { timeout: 5000 })
    const n = await helper.evaluate(fillStorage(items))
    return typeof n === 'number' ? n : 0
  } catch {
    return 0
  } finally {
    await helper.close().catch(() => {})
  }
}

/* ── the cursor, and the clipboard ──────────────────────────────────────── */

const CURSOR = `(([x, y]) => {
  let el = document.elementFromPoint(x, y)
  while (el && el.shadowRoot) {
    const inner = el.shadowRoot.elementFromPoint(x, y)
    if (!inner || inner === el) break
    el = inner
  }
  if (!el) return 'default'
  const c = getComputedStyle(el).cursor
  if (c && c !== 'auto') return c
  if (el.closest('a[href]')) return 'pointer'
  if (el.isContentEditable || el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !/^(button|submit|reset|checkbox|radio|range|color|file|image)$/i.test(el.type))) return 'text'
  // Over the text itself, not the blank beside it: the caret's nearest text, then its own lines' boxes.
  const r = document.caretRangeFromPoint ? document.caretRangeFromPoint(x, y) : null
  if (r && r.startContainer.nodeType === 3 && /\\S/.test(r.startContainer.textContent || '')) {
    const all = document.createRange()
    all.selectNodeContents(r.startContainer)
    for (const b of all.getClientRects()) if (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom) return 'text'
  }
  return 'default'
})`

/** The cursor the page shows at a point, a few times a second at most; undefined in between. */
export async function cursorAt(key: string, x: number, y: number): Promise<string | undefined> {
  const t = existing(key)
  if (!t || Date.now() - t.cursorAt < 100) return undefined
  t.cursorAt = Date.now()
  const c = await t.page.evaluate(CURSOR + '([' + Number(x) + ',' + Number(y) + '])').catch(() => null)
  return typeof c === 'string' ? c : undefined
}

const COPY = `((cut) => {
  const a = document.activeElement
  if (a && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && /^(text|search|url|tel|email|number)$/i.test(a.type || 'text')))) {
    const s = a.selectionStart, e = a.selectionEnd
    if (s == null || s === e) return ''
    const t = a.value.slice(s, e)
    if (cut && !a.readOnly && !a.disabled) {
      a.setRangeText('', s, e, 'end')
      a.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteByCut' }))
    }
    return t
  }
  const t = String(window.getSelection() || '')
  if (cut && t && a && a.isContentEditable) document.execCommand('delete')
  return t
})`

/** The page's selection, for the person's clipboard; `cut` takes it out of an editable field. */
export async function copy(key: string, cut: boolean): Promise<string> {
  const t = existing(key)
  if (!t) return ''
  const v = await t.page.evaluate(COPY + '(' + (cut ? 'true' : 'false') + ')').catch(() => '')
  return typeof v === 'string' ? v : ''
}

/** `localhost:5173` and `example.com` are what people type; a scheme is what goto wants. */
export function normalizeUrl(url: string): string {
  const u = url.trim()
  // `localhost:5173` looks like a scheme to a parser; only a real one is kept.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u) || /^(about|data|blob|file|javascript):/i.test(u)) return u
  if (/^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(u) || /^:\d+/.test(u)) return 'http://' + u.replace(/^:/, 'localhost:')
  if (/^\d+$/.test(u)) return 'http://localhost:' + u
  return 'https://' + u
}

/* ── screenshots, kept so the window can draw them ──────────────────────── */

const SHOT_ID = /^[a-z0-9_-]{4,64}$/i

/**
 * A screenshot kept under its conversation. What goes to the model is PNG;
 * the sharp 2x copy only the person sees is JPEG, a tenth of the size, and
 * its name says which.
 */
export function saveShot(sessionId: string, img: Buffer): string {
  const id = newId('s')
  const dir = join(SHOTS, safe(sessionId))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, id + (isJpeg(img) ? '.jpg' : '.png')), img)
  return id
}

function isJpeg(b: Buffer): boolean {
  return b.length > 2 && b[0] === 0xff && b[1] === 0xd8
}

/** The file of shot `id` in `dir`, whichever kind it was kept as. */
function shotIn(dir: string, id: string): string | null {
  for (const ext of ['.png', '.jpg']) {
    const p = join(dir, id + ext)
    if (existsSync(p)) return p
  }
  return null
}

export function readShot(sessionId: string, id: string): string | null {
  if (!SHOT_ID.test(id)) return null
  // A forked conversation shows the turns it copied, whose pictures are its
  // parent's. Ids are unique across conversations, so any folder will do.
  const p = shotIn(join(SHOTS, safe(sessionId)), id) ?? findShot(id)
  try {
    return p ? readFileSync(p).toString('base64') : null
  } catch {
    return null
  }
}

export function shotPath(sessionId: string, id: string): string | null {
  if (!SHOT_ID.test(id)) return null
  return shotIn(join(SHOTS, safe(sessionId)), id)
}

function safe(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, '_')
}

/** On start: screenshots past their keep-by date go. */
export function pruneShots(): void {
  const cutoff = Date.now() - SHOT_DAYS * 86_400_000
  let dirs: string[]
  try {
    dirs = readdirSync(SHOTS)
  } catch {
    return
  }
  for (const d of dirs) {
    const dir = join(SHOTS, d)
    try {
      const files = readdirSync(dir)
      for (const f of files) {
        const p = join(dir, f)
        if (statSync(p).mtimeMs < cutoff) rmSync(p, { force: true })
      }
      if (!readdirSync(dir).length) rmSync(dir, { recursive: true, force: true })
    } catch {
      /* a folder that went while we looked */
    }
  }
}

/** For Settings › Service and the agent's error: which browser, if any. */
export function info(): { executable: string | null; running: boolean; tabs: number } {
  return { executable: findChromium(), running: !!context, tabs: tabs.size }
}

/** A screenshot by id, whichever tab's folder it is in: a pick made before the conversation began is the place's. */
export function findShot(id: string): string | null {
  if (!SHOT_ID.test(id)) return null
  try {
    for (const d of readdirSync(SHOTS)) {
      const p = shotIn(join(SHOTS, d), id)
      if (p) return p
    }
  } catch {
    /* no screenshots at all */
  }
  return null
}

/* ── the person's devtools ──────────────────────────────────────────────── */

export function devtools(key: string): { console: LogLine[]; requests: BrowserRequest[] } {
  const t = existing(key)
  return t ? { console: t.log.slice(), requests: t.net.slice() } : { console: [], requests: [] }
}

export function clearLog(key: string, what: 'console' | 'network'): void {
  const t = existing(key)
  if (!t) return
  if (what === 'console') {
    t.log = []
    t.logRead = 0
    t.pend.console = []
  } else {
    t.net = []
    t.reqs.clear()
    t.pend.requests.clear()
  }
  for (const w of t.watchers) w.send({ t: 'browser-devtools', key, console: [], requests: [], cleared: what })
}

const TEXTUAL = /^(text\/|application\/(json|javascript|ecmascript|xml|x-www-form-urlencoded|graphql|ld\+json|manifest\+json)|image\/svg)|\+json|\+xml/i

/** The promise's value, or null past `ms` or on a refusal. */
function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    p.catch(() => null),
    new Promise<null>((r) => {
      timer = setTimeout(() => r(null), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

export async function requestDetail(key: string, id: string): Promise<BrowserRequestDetail | null> {
  const t = existing(key)
  const r = t?.reqs.get(id)
  const e = t?.net.find((x) => x.id === id)
  if (!t || !r || !e) return null
  // Both wait for the network: a request still open (a long poll, a stream)
  // would hold the call forever. One with no answer yet is said so at once.
  const res = e.status == null || e.failed ? null : await within(r.response(), 3000)
  // allHeaders waits for the response too: the ones sent are enough meanwhile.
  const reqHeaders = (await within(r.allHeaders(), 1000)) ?? r.headers()
  const resHeaders = res ? ((await within(res.allHeaders(), 1000)) ?? res.headers()) : {}
  let body: string | null = null
  let bodyNote = ''
  if (!res) bodyNote = e.failed ? 'Failed: ' + e.failed : 'No response yet.'
  else if (r.method() === 'OPTIONS' || res.status() === 204 || (res.status() >= 300 && res.status() < 400)) bodyNote = 'No body.'
  else if (e.mime && !TEXTUAL.test(e.mime)) bodyNote = e.mime + (e.size != null ? ', ' + e.size + ' bytes' : '') + ': not text.'
  else if (e.mime === 'text/event-stream') bodyNote = 'An event stream: it has no end to show.'
  else if (e.ms == null) bodyNote = 'Still arriving.'
  else {
    try {
      const buf = await within(res.body(), 3000)
      if (!buf) throw new Error('slow')
      body = buf.subarray(0, BODY_MAX).toString('utf8')
      if (buf.length > BODY_MAX) bodyNote = 'The first ' + Math.round(BODY_MAX / 1024) + ' KB of ' + Math.round(buf.length / 1024) + ' KB.'
      // JSON, laid out: one line of minified JSON is not something to read.
      if (/json/i.test(e.mime ?? '') && buf.length <= BODY_MAX) {
        try {
          body = JSON.stringify(JSON.parse(body), null, 2)
        } catch {
          /* not JSON after all */
        }
      }
    } catch {
      bodyNote = 'The body is no longer kept by the browser.'
    }
  }
  const pairs = (h: Record<string, string>) => Object.entries(h).sort(([a], [b]) => a.localeCompare(b))
  return { ...e, requestHeaders: pairs(reqHeaders), responseHeaders: pairs(resHeaders), postData: r.postData(), body, bodyNote }
}

export async function storage(key: string): Promise<BrowserStorage | null> {
  const t = existing(key)
  if (!t) return null
  const url = t.page.url()
  let origin = ''
  try {
    origin = new URL(url).origin
  } catch {
    /* about:blank */
  }
  if (!/^https?:/.test(url)) return { url, origin, cookies: [], local: [], session: [] }
  const cookies = (await t.page.context().cookies(url).catch(() => [])).map((c) => ({
    name: c.name, value: c.value, domain: c.domain, path: c.path, expires: c.expires, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite,
  }))
  // A string, not a function: a bundler's helpers (esbuild's `__name`) would
  // be written into a function's source and are not defined in the page.
  const kv = (await t.page.evaluate(READ_STORAGE).catch(() => null)) as { local: { key: string; value: string }[]; session: { key: string; value: string }[] } | null
  return { url, origin, cookies, ...(kv ?? { local: [], session: [] }) }
}

const READ_STORAGE = `(() => {
  const read = (s) => {
    const out = []
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i)
      if (k !== null) out.push({ key: k, value: s.getItem(k) ?? '' })
    }
    return out.sort((a, b) => a.key.localeCompare(b.key))
  }
  try {
    return { local: read(localStorage), session: read(sessionStorage) }
  } catch {
    return { local: [], session: [] }
  }
})()`

export async function storageEdit(
  key: string,
  area: BrowserStorageArea,
  op: 'set' | 'delete' | 'clear',
  name = '',
  value = '',
): Promise<BrowserStorage | null> {
  const t = existing(key)
  if (!t) return null
  const url = t.page.url()
  if (!/^https?:/.test(url)) return storage(key)
  const ctx = t.page.context()
  if (area === 'cookies') {
    const mine = await ctx.cookies(url).catch(() => [])
    if (op === 'set') {
      const had = mine.find((c) => c.name === name)
      await ctx.addCookies([had ? { ...had, value } : { name, value, url }]).catch(() => {})
    } else {
      for (const c of mine) if (op === 'clear' || c.name === name) await ctx.clearCookies({ name: c.name, domain: c.domain, path: c.path }).catch(() => {})
    }
  } else {
    const target = area === 'local' ? 'localStorage' : 'sessionStorage'
    const js = op === 'set' ? target + '.setItem(' + JSON.stringify(name) + ', ' + JSON.stringify(value) + ')'
      : op === 'delete' ? target + '.removeItem(' + JSON.stringify(name) + ')'
      : target + '.clear()'
    await t.page.evaluate(js).catch(() => {})
  }
  return storage(key)
}

const cdpMaking = new WeakMap<Tab, Promise<CDPSession>>()

/** The tab's one CDP session, made once; its screencast frames are heard from the start. */
async function cdpOf(t: Tab): Promise<CDPSession> {
  if (t.cdp) return t.cdp
  let p = cdpMaking.get(t)
  if (!p) {
    p = (async () => {
      const cdp = await t.page.context().newCDPSession(t.page)
      cdp.on('Page.screencastFrame', (f: CastFrame) => onFrame(t, cdp, f))
      t.cdp = cdp
      return cdp
    })()
    cdpMaking.set(t, p)
    p.catch(() => cdpMaking.delete(t))
  }
  return p
}

interface RemoteObject {
  type: string
  subtype?: string
  className?: string
  value?: unknown
  unserializableValue?: string
  description?: string
  preview?: { overflow: boolean; properties: { name: string; type: string; value?: string; subtype?: string }[]; subtype?: string }
}

/** A value the way a console prints it on one line: `{id: 3, name: 'Ada'}`, `Array(3) [1, 2, 3]`. */
function printed(o: RemoteObject): string {
  if (o.type === 'undefined') return 'undefined'
  if (o.unserializableValue) return o.unserializableValue
  if (o.type === 'string') return JSON.stringify(o.value)
  if (o.type !== 'object' || o.subtype === 'null') return o.description ?? String(o.value)
  const p = o.preview
  if (!p || o.subtype === 'node' || o.subtype === 'error' || o.subtype === 'regexp' || o.subtype === 'date') return o.description ?? o.className ?? 'Object'
  const val = (x: { type: string; value?: string; subtype?: string }) => (x.type === 'string' ? JSON.stringify(x.value ?? '') : (x.value ?? x.type))
  const more = p.overflow ? ', …' : ''
  if (o.subtype === 'array' || o.subtype === 'typedarray') return (o.description ?? 'Array') + ' [' + p.properties.map(val).join(', ') + more + ']'
  return (o.className && o.className !== 'Object' ? o.className + ' ' : '') + '{' + p.properties.map((x) => x.name + ': ' + val(x)).join(', ') + more + '}'
}

/**
 * The person's console line. Through the DevTools protocol rather than an
 * `eval` in the page, so a page whose CSP forbids eval still answers, and with
 * the console's own conveniences (`$`, `$$`, `await` at the top level).
 */
export async function evaluate(key: string, expression: string): Promise<{ ok: boolean; text: string }> {
  const t = existing(key)
  if (!t) return { ok: false, text: 'No page open.' }
  addLog(t, 'input', expression)
  try {
    const cdp = await cdpOf(t)
    const r = (await cdp.send('Runtime.evaluate', {
      expression,
      replMode: true,
      awaitPromise: true,
      includeCommandLineAPI: true,
      generatePreview: true,
      userGesture: true,
      timeout: 10_000,
    })) as { result: RemoteObject; exceptionDetails?: { exception?: RemoteObject; text: string } }
    if (r.exceptionDetails) {
      const text = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text
      addLog(t, 'error', text)
      return { ok: false, text }
    }
    const text = printed(r.result)
    addLog(t, 'result', text)
    return { ok: true, text }
  } catch (e) {
    const text = (e as Error).message.split('\n')[0] ?? String(e)
    addLog(t, 'error', text)
    return { ok: false, text }
  }
}

/* ── pointing at an element ─────────────────────────────────────────────── */

/**
 * Runs in the page: the element under a point, through open shadow roots,
 * and what the overlay and the conversation need to know about it.
 */
const DESCRIBE = `(([x, y, full]) => {
  let el = document.elementFromPoint(x, y)
  while (el && el.shadowRoot) {
    const inner = el.shadowRoot.elementFromPoint(x, y)
    if (!inner || inner === el) break
    el = inner
  }
  if (!el) return null
  const r = el.getBoundingClientRect()
  const tag = el.tagName.toLowerCase()
  const classes = [...el.classList].filter((c) => !/[:[\\]/]/.test(c)).slice(0, 2)
  const short = tag + (el.id ? '#' + el.id : '') + classes.map((c) => '.' + c).join('')
  const box = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
  if (!full) return { ...box, label: short + '  ' + box.width + '×' + box.height }

  const root = el.getRootNode()
  const unique = (s) => { try { return root.querySelectorAll(s).length === 1 } catch { return false } }
  const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, '\\\\$&'))
  const selector = (() => {
    if (el.id && unique('#' + esc(el.id))) return '#' + esc(el.id)
    for (const a of ['data-testid', 'data-test', 'data-cy', 'data-qa', 'name', 'aria-label']) {
      const v = el.getAttribute(a)
      if (v && v.length < 80) {
        const s = tag + '[' + a + '="' + v.replace(/"/g, '\\\\"') + '"]'
        if (unique(s)) return s
      }
    }
    const parts = []
    let cur = el
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      const t = cur.tagName.toLowerCase()
      if (cur.id && cur !== el) { parts.unshift('#' + esc(cur.id)); const s = parts.join(' > '); if (unique(s)) return s; break }
      let part = t
      const cls = [...cur.classList].filter((c) => /^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(c) && c.length < 40).slice(0, 2)
      part += cls.map((c) => '.' + c).join('')
      const parent = cur.parentElement
      if (parent) {
        const same = [...parent.children].filter((c) => c.tagName === cur.tagName)
        if (same.length > 1 && !(cls.length && same.filter((c) => cls.every((k) => c.classList.contains(k))).length === 1)) {
          part += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')'
        }
      }
      parts.unshift(part)
      const s = parts.join(' > ')
      if (unique(s)) return s
      cur = parent
    }
    return parts.join(' > ')
  })()

  const role = el.getAttribute('role') || ({ a: 'link', button: 'button', input: 'textbox', select: 'combobox', textarea: 'textbox', img: 'img', nav: 'navigation', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading' })[tag] || null
  const text = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim()
  const name = el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title') || el.getAttribute('placeholder') || text
  const label = (role && role !== 'img' ? role : tag) + (name ? ' "' + (name.length > 40 ? name.slice(0, 40) + '…' : name) + '"' : '')

  let html = el.outerHTML
  if (html.length > 1800) {
    const open = html.slice(0, html.indexOf('>') + 1)
    html = open.length > 600 ? open.slice(0, 600) + '…>' : open + ' … (' + el.children.length + ' children, ' + html.length + ' characters) … </' + tag + '>'
  }

  const cs = getComputedStyle(el)
  const KEYS = ['display', 'position', 'top', 'left', 'z-index', 'box-sizing', 'width', 'height', 'margin', 'padding', 'gap',
    'flex-direction', 'justify-content', 'align-items', 'grid-template-columns', 'font-family', 'font-size', 'font-weight',
    'line-height', 'letter-spacing', 'color', 'background-color', 'background-image', 'border', 'border-radius', 'box-shadow',
    'opacity', 'overflow', 'transform', 'cursor']
  const SKIP = { position: 'static', 'z-index': 'auto', top: 'auto', left: 'auto', 'background-color': 'rgba(0, 0, 0, 0)', 'background-image': 'none',
    'box-shadow': 'none', opacity: '1', overflow: 'visible', transform: 'none', 'letter-spacing': 'normal', 'border-radius': '0px',
    margin: '0px', padding: '0px', gap: 'normal', 'grid-template-columns': 'none', cursor: 'auto', 'flex-direction': 'row',
    'justify-content': 'normal', 'align-items': 'normal', 'box-sizing': 'content-box' }
  const styles = {}
  for (const k of KEYS) {
    let v = cs.getPropertyValue(k)
    if (k === 'border') v = cs.borderTopWidth === '0px' || cs.borderTopStyle === 'none' ? '' : cs.borderTopWidth + ' ' + cs.borderTopStyle + ' ' + cs.borderTopColor
    if (!v || SKIP[k] === v) continue
    if ((k.startsWith('flex') || k === 'justify-content' || k === 'align-items' || k === 'gap') && !/flex|grid/.test(cs.display)) continue
    if (k === 'grid-template-columns' && !/grid/.test(cs.display)) continue
    styles[k] = v.length > 160 ? v.slice(0, 160) + '…' : v
  }

  // The component, as a dev build marks it.
  let component = null
  try {
    let n = el
    while (n && !component) {
      const vue = n.__vueParentComponent
      if (vue) {
        const chain = []
        let c = vue
        while (c && chain.length < 4) { const nm = c.type && (c.type.name || c.type.__name || (c.type.__file || '').split('/').pop()); if (nm) chain.push(nm); c = c.parent }
        component = 'Vue ' + chain.join(' < ') + (vue.type && vue.type.__file ? '  (' + vue.type.__file + ')' : '')
        break
      }
      if (n.__vue__) { const o = n.__vue__.$options; component = 'Vue ' + (o.name || o._componentTag || '') + (o.__file ? '  (' + o.__file + ')' : ''); break }
      const fk = Object.keys(n).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'))
      if (fk) {
        let f = n[fk]
        const chain = []
        let src = null
        while (f && chain.length < 4) {
          if (typeof f.type === 'function' || (f.type && typeof f.type === 'object')) {
            const nm = f.type.displayName || f.type.name || (f.type.render && (f.type.render.displayName || f.type.render.name))
            if (nm) chain.push(nm)
            if (!src && f._debugSource) src = f._debugSource.fileName + ':' + f._debugSource.lineNumber
          }
          f = f.return
        }
        if (chain.length) component = 'React ' + chain.join(' < ') + (src ? '  (' + src + ')' : '')
        break
      }
      if (n.__svelte_meta && n.__svelte_meta.loc) { const l = n.__svelte_meta.loc; component = 'Svelte  (' + l.file + ':' + l.line + ')'; break }
      n = n.parentElement
    }
  } catch {}

  return {
    url: location.href, title: document.title, label, selector, tag, role, text: text.slice(0, 400), html, box,
    viewport: { width: innerWidth, height: innerHeight }, styles, component,
  }
})`

export async function inspect(key: string, x: number, y: number): Promise<BrowserHover | null> {
  const t = existing(key)
  if (!t || t.page.url() === 'about:blank') return null
  return (await t.page.evaluate(DESCRIBE + '([' + Number(x) + ',' + Number(y) + ',false])').catch(() => null)) as BrowserHover | null
}

export async function pick(key: string, x: number, y: number): Promise<BrowserPicked | null> {
  const t = existing(key)
  if (!t || t.page.url() === 'about:blank') return null
  const d = (await t.page.evaluate(DESCRIBE + '([' + Number(x) + ',' + Number(y) + ',true])').catch(() => null)) as Omit<BrowserPicked, 'shot' | 'png'> | null
  if (!d) return null
  // Its picture, with a little of what is around it, cut to what is on screen.
  let shot: string | null = null
  let png: string | null = null
  const pad = 6
  const v = t.page.viewportSize() ?? DEFAULT_VIEWPORT
  const x0 = Math.max(0, d.box.x - pad)
  const y0 = Math.max(0, d.box.y - pad)
  const x1 = Math.min(v.width, d.box.x + d.box.width + pad)
  const y1 = Math.min(v.height, d.box.y + d.box.height + pad)
  if (x1 - x0 >= 2 && y1 - y0 >= 2) {
    const big = (x1 - x0) * (y1 - y0) > 700 * 500
    const buf = await t.page
      .screenshot({ clip: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }, scale: big ? 'css' : 'device' })
      .catch(() => null)
    if (buf) {
      shot = saveShot(key, buf)
      png = buf.toString('base64')
    }
  }
  return { ...d, shot, png }
}
