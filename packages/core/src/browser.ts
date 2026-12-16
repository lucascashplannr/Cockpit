import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'
import type { BrowserContext, CDPSession, Page, Request } from 'playwright-core'
import { newId } from '@cockpit/shared'
import type {
  BrowserHover, BrowserInput, BrowserLogLine, BrowserPicked, BrowserRequest, BrowserRequestDetail, BrowserState,
  BrowserStorage, BrowserStorageArea,
} from '@cockpit/shared'
import { COCKPIT_HOME } from './config.js'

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

interface Watcher {
  send(msg: Record<string, unknown>): void
  /** The socket's own backlog: frames are held, not queued, while it is full. */
  backlog(): number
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
  /** The Network list, oldest first, and each entry's request for its detail. */
  net: BrowserRequest[]
  reqs: Map<string, Request>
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

async function ensureContext(): Promise<BrowserContext> {
  if (context) return context
  if (launching) return launching
  launching = (async () => {
    const exe = findChromium()
    if (!exe) throw new Error(NO_BROWSER)
    const { chromium } = await import('playwright-core')
    mkdirSync(PROFILE, { recursive: true })
    const args: string[] = []
    // Docker's default seccomp profile refuses the namespaces Chromium's
    // sandbox is made of, and /dev/shm there is 64 MB. The container is the
    // sandbox on a server.
    if (platform() === 'linux' && inContainer()) args.push('--no-sandbox', '--disable-dev-shm-usage')
    const ctx = await chromium.launchPersistentContext(PROFILE, {
      executablePath: exe,
      headless: true,
      viewport: DEFAULT_VIEWPORT,
      // Drawn at 2x: the window that watches is on a Retina screen, and a 1x
      // frame shown there is visibly soft. What the agent is given stays 1x
      // (`scale: 'css'` on its screenshots), so the model pays nothing for it.
      deviceScaleFactor: 2,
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

export async function closeAll(): Promise<void> {
  const c = context
  context = null
  tabs.clear()
  await c?.close().catch(() => {})
}

/** The tab for this key, made if there is none. */
export async function tab(key: string): Promise<Tab> {
  const had = tabs.get(key)
  if (had && !had.page.isClosed()) {
    had.usedAt = Date.now()
    touchIdle()
    return had
  }
  const ctx = await ensureContext()
  const page = await ctx.newPage()
  // Whoever was already looking at this conversation's (empty) page sees it now.
  const watchers = new Set<Watcher>([...(had?.watchers ?? []), ...(pendingWatchers.get(key) ?? [])])
  pendingWatchers.delete(key)
  const t: Tab = {
    key, page, cdp: null, casting: false, watchers, log: [], logRead: 0, usedAt: Date.now(), acting: 0,
    inputs: Promise.resolve(), fit: true, queued: null, net: [], reqs: new Map(),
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
    void t.page.close().catch(() => {})
  }
}

export async function closeTab(key: string): Promise<void> {
  const t = tabs.get(key)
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
    if (r.isNavigationRequest() && r.frame() === p.mainFrame()) {
      t.net = []
      t.reqs.clear()
      t.pend.requests.clear()
      t.pend.reset = true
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
    if (f === p.mainFrame()) pushState(t)
  })
  p.on('load', () => pushState(t))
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
  return t.log.slice(t.logRead).filter((l) => l.level === 'error').length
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
    url: p.isClosed() ? '' : p.url(),
    title,
    width: v?.width ?? DEFAULT_VIEWPORT.width,
    height: v?.height ?? DEFAULT_VIEWPORT.height,
    acting: t.acting > 0,
    fit: t.fit,
    ...extra,
  }
}

function pushState(t: Tab, extra: Partial<BrowserState> = {}): void {
  if (!t.watchers.size) return
  void stateOf(t, extra).then((state) => {
    for (const w of t.watchers) w.send({ t: 'browser-state', state })
  })
}

/** At rest the window is sent the page at 2x, for a Retina screen. */
const SHARP_SCALE = 2
/** Moving: Chromium's own frames, light enough to keep up with a scroll. */
const CAST_QUALITY = 60
/** No paint for this long and the page is still: time for the sharp frame. */
const SETTLE_MS = 120
/** A window this far behind gets no moving frames; it is sent the sharp one when it catches up. */
const BEHIND = 600_000

/**
 * The live view, the way remote desktops do it.
 *
 * While the page moves, the window gets the screencast's frames as Chromium
 * paints them: no capture cost, and paced by the window (a frame is acked,
 * so the next one is made, only once the window has taken the last). They are
 * 1x, which headless always casts at. When the page settles, one 2x capture
 * replaces the last of them, so what stands still is sharp.
 */
async function startCast(t: Tab): Promise<void> {
  if (t.casting || t.page.isClosed()) return
  t.casting = true
  try {
    const cdp = t.cdp ?? (await t.page.context().newCDPSession(t.page))
    if (!t.cdp) {
      t.cdp = cdp
      cdp.on('Page.screencastFrame', (f: { data: string; sessionId: number; metadata: { deviceWidth: number; deviceHeight: number } }) => {
        const c = castOf(t)
        // Taking the sharp frame makes Chromium paint again, the same pixels:
        // counted as a change, it would undo itself and start over, forever.
        if (f.data === c.lastCast) {
          void cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {})
          return
        }
        c.lastCast = f.data
        c.seq++
        const frame = { t: 'browser-frame', key: t.key, data: f.data, width: Math.round(f.metadata.deviceWidth), height: Math.round(f.metadata.deviceHeight) }
        for (const w of t.watchers) if (w.backlog() < BEHIND) w.send(frame)
        void ackWhenTaken(t, cdp, f.sessionId)
        clearTimeout(c.settle)
        c.settle = setTimeout(() => sharpen(t), SETTLE_MS)
      })
    }
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: CAST_QUALITY, maxWidth: 3840, maxHeight: 2400, everyNthFrame: 1 })
    sharpen(t)
  } catch {
    t.casting = false
  }
}

/** The next frame is made once the window has the last: a slow link gets fewer, never older, frames. */
async function ackWhenTaken(t: Tab, cdp: CDPSession, sessionId: number): Promise<void> {
  for (let i = 0; i < 100 && [...t.watchers].some((w) => w.backlog() > BEHIND / 3); i++) await sleep(15)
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
}
const casts = new WeakMap<Tab, Cast>()
function castOf(t: Tab): Cast {
  let c = casts.get(t)
  if (!c) casts.set(t, (c = { seq: 0, busy: false, again: false }))
  return c
}

/** The page as it stands, at 2x. Dropped if the page moved while it was taken. */
function sharpen(t: Tab): void {
  const c = castOf(t)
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
      const v = t.page.viewportSize() ?? DEFAULT_VIEWPORT
      const m = (await t.cdp.send('Page.getLayoutMetrics')) as { cssVisualViewport: { pageX: number; pageY: number } }
      const shot = (await t.cdp.send('Page.captureScreenshot', {
        format: 'jpeg',
        quality: 80,
        optimizeForSpeed: true,
        clip: { x: m.cssVisualViewport.pageX, y: m.cssVisualViewport.pageY, width: v.width, height: v.height, scale: SHARP_SCALE },
      })) as { data: string }
      if (seq !== c.seq) return
      const frame = { t: 'browser-frame', key: t.key, data: shot.data, width: v.width, height: v.height }
      for (const w of t.watchers) if (w.backlog() < 4_000_000) w.send(frame)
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
    w.send({ t: 'browser-state', state: { key, open: false, url: '', title: '', ...DEFAULT_VIEWPORT, acting: false, fit: true } satisfies BrowserState })
  } else {
    t.watchers.add(w)
    t.usedAt = Date.now()
    void startCast(t)
    pushState(t)
    // A frame now, not at the next change: a still page sends none.
    sharpen(t)
  }
  return () => {
    pendingWatchers.get(key)?.delete(w)
    const now = existing(key)
    if (!now) return
    now.watchers.delete(w)
    if (!now.watchers.size) void stopCast(now)
  }
}

const pendingWatchers = new Map<string, Set<Watcher>>()

/**
 * A tab that went (closed, evicted, the browser gone): its watchers are told,
 * and wait for the next tab under the same key rather than being dropped.
 */
function orphan(t: Tab): void {
  if (!t.watchers.size) return
  const empty: BrowserState = { key: t.key, open: false, url: '', title: '', ...DEFAULT_VIEWPORT, acting: false, fit: true }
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
        await t.cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: i.x ?? 0, y: i.y ?? 0, deltaX: i.dx ?? 0, deltaY: i.dy ?? 0 })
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
  if (go === 'back') await t.page.goBack().catch(() => {})
  else if (go === 'forward') await t.page.goForward().catch(() => {})
  else if (go === 'reload') await t.page.reload().catch(() => {})
  else await t.page.goto(normalizeUrl(go), { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {})
  return stateOf(t)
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

export function saveShot(sessionId: string, png: Buffer): string {
  const id = newId('s')
  const dir = join(SHOTS, safe(sessionId))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, id + '.png'), png)
  return id
}

export function readShot(sessionId: string, id: string): string | null {
  if (!SHOT_ID.test(id)) return null
  try {
    return readFileSync(join(SHOTS, safe(sessionId), id + '.png')).toString('base64')
  } catch {
    // A forked conversation shows the turns it copied, whose pictures are its
    // parent's. Ids are unique across conversations, so any folder will do.
    try {
      for (const d of readdirSync(SHOTS)) {
        const p = join(SHOTS, d, id + '.png')
        if (existsSync(p)) return readFileSync(p).toString('base64')
      }
    } catch {
      /* no screenshots at all */
    }
    return null
  }
}

export function shotPath(sessionId: string, id: string): string | null {
  if (!SHOT_ID.test(id)) return null
  const p = join(SHOTS, safe(sessionId), id + '.png')
  return existsSync(p) ? p : null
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
      const p = join(SHOTS, d, id + '.png')
      if (existsSync(p)) return p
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

export async function requestDetail(key: string, id: string): Promise<BrowserRequestDetail | null> {
  const t = existing(key)
  const r = t?.reqs.get(id)
  const e = t?.net.find((x) => x.id === id)
  if (!t || !r || !e) return null
  const res = await r.response().catch(() => null)
  const reqHeaders = await r.allHeaders().catch(() => r.headers())
  const resHeaders = res ? await res.allHeaders().catch(() => res.headers()) : {}
  let body: string | null = null
  let bodyNote = ''
  if (!res) bodyNote = e.failed ? 'Failed: ' + e.failed : 'No response yet.'
  else if (r.method() === 'OPTIONS' || res.status() === 204 || (res.status() >= 300 && res.status() < 400)) bodyNote = 'No body.'
  else if (e.mime && !TEXTUAL.test(e.mime)) bodyNote = e.mime + (e.size != null ? ', ' + e.size + ' bytes' : '') + ': not text.'
  else {
    try {
      const buf = await res.body()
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

async function cdpOf(t: Tab): Promise<CDPSession> {
  if (!t.cdp) t.cdp = await t.page.context().newCDPSession(t.page)
  return t.cdp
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
