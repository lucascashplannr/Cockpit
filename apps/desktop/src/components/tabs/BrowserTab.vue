<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  AppWindow, ArrowLeft, ArrowRight, Bot, ChevronDown, CircleAlert, Expand, ExternalLink, Globe, Laptop, LoaderCircle, Maximize2,
  Minimize2, Monitor, PanelBottom, RotateCw, Smartphone, SquareDashedMousePointer, Tablet, X,
} from '@lucide/vue'
import type { BrowserHover, BrowserInfo, BrowserInput, BrowserPicked, BrowserState, DeclaredServer, Workspace } from '@cockpit/shared'
import { browserKey, client, onBrowserPush, openLink, referToAgent, remoteCore, runningServers, state, toast } from '../../core/store.js'
import type { BrowserPush } from '../../core/store.js'
import BrowserDevtools from './BrowserDevtools.vue'
import OverflowMenu from '../OverflowMenu.vue'

/**
 * The agent's browser, live.
 *
 * The page is not here: it runs in the core, beside the repositories and the
 * dev servers (core `browser.ts`), so on a server-hosted core `localhost` is
 * the server's. What is here is a screencast of it and the person's hands on
 * it — mouse and keys are sent back in the page's own pixels. The tab shown is
 * the open conversation's, the one its agent drives; with none open, the
 * person's own for the place.
 */

const props = defineProps<{ workspace: Workspace }>()

const page = ref<BrowserState | null>(null)
/** The size of what is drawn, in the page's CSS pixels; the pixels themselves go straight to the canvas. */
const frame = ref<{ width: number; height: number } | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const info = ref<BrowserInfo | null>(null)
const address = ref('')
const addressInput = ref<HTMLInputElement | null>(null)
const editing = ref(false)
const stage = ref<HTMLElement | null>(null)
const box = ref({ w: 0, h: 0 })

const SIZES = [
  { id: 'mobile', label: 'Mobile', icon: Smartphone, width: 390, height: 844 },
  { id: 'tablet', label: 'Tablet', icon: Tablet, width: 820, height: 1180 },
  { id: 'laptop', label: 'Laptop', icon: Laptop, width: 1280, height: 800 },
  { id: 'desktop', label: 'Desktop', icon: Monitor, width: 1440, height: 900 },
] as const

const key = computed(() => browserKey.value)
const open = computed(() => !!page.value?.open)

/**
 * Nearly the whole window: the same element lifted over everything (Teleport,
 * not a second view), so the page keeps streaming and nothing is re-watched.
 */
const full = ref(false)

/** The page sized to the space it is drawn in, so it fills it at 1:1. */
const fitSize = computed(() => ({ width: Math.max(320, Math.floor(box.value.w)), height: Math.max(320, Math.floor(box.value.h)) }))

/**
 * Fit is where a page starts: it takes its pane's size, as a browser window
 * does. A preset, or the agent's own browser_resize, is a choice the core
 * remembers (`BrowserState.fit` false), and it stands until Fit is pressed.
 */
const size = computed(() => {
  const p = page.value
  if (!p) return null
  if (p.fit) return 'fit'
  return SIZES.find((s) => s.width === p.width && s.height === p.height)?.id ?? null
})

function fit(): void {
  const k = key.value
  if (!k || !open.value || box.value.w < 50) return
  void client.call('browser.resize', { key: k, ...fitSize.value, fit: true }).catch(() => {})
}

/** A fitting page whose size is not its pane's yet: a new one, a pane resized, a Fit just pressed. */
let refit: number | undefined
function refitSoon(): void {
  const p = page.value
  if (!p?.open || !p.fit) return
  const f = fitSize.value
  if (Math.abs(p.width - f.width) <= 1 && Math.abs(p.height - f.height) <= 1) return
  window.clearTimeout(refit)
  refit = window.setTimeout(fit, 120)
}
watch(fitSize, refitSoon)

function toggleFull(): void {
  full.value = !full.value
}

// Esc leaves it, unless the page has the keys: there Esc is the page's.
function onWindowKey(e: KeyboardEvent): void {
  if (picking.value && e.key === 'Escape') {
    e.preventDefault()
    e.stopImmediatePropagation()
    picking.value = false
    return
  }
  if (!full.value || e.key !== 'Escape') return
  if (stage.value?.contains(document.activeElement)) return
  // Taken before the window's own Esc, which would close the whole column.
  e.preventDefault()
  e.stopImmediatePropagation()
  toggleFull()
}

/** The page drawn as large as fits, never larger than itself. */
const view = computed(() => {
  const f = frame.value
  const w = page.value?.width ?? f?.width ?? 1280
  const h = page.value?.height ?? f?.height ?? 800
  const s = Math.min(1, box.value.w / w || 1, box.value.h / h || 1)
  return { w: Math.floor(w * s), h: Math.floor(h * s), pw: w, ph: h }
})

let stopPush: (() => void) | null = null
let watching: string | null = null

function watchKey(k: string | null): void {
  if (watching) {
    void client.call('browser.unwatch', { key: watching }).catch(() => {})
    stopPush?.()
    stopPush = null
  }
  watching = k
  page.value = null
  clearFrame()
  held.clear()
  if (!k) return
  stopPush = onBrowserPush(k, (m) => {
    if (m.t === 'browser-state') {
      page.value = m.state
      refitSoon()
      if (!editing.value) address.value = m.state.url === 'about:blank' ? '' : hostOf(m.state.url)
      if (!m.state.open) clearFrame()
    } else if (m.t === 'browser-frame') {
      void show(m).finally(() => {
        // Drawn, or passed over: either way the core may send another.
        if (m.n !== undefined) void client.call('browser.seen', { key: k, n: m.n }).catch(() => {})
      })
    }
  })
  // On this machine the socket is free: every frame exact, moving or still.
  void client.call('browser.watch', { key: k, lossless: !remoteCore, remote: remoteCore }).catch(() => {})
}

/*
 * Frames come at up to 60 a second while a page scrolls. Each is decoded off
 * the main thread (an ImageBitmap: 6 to 8 ms, half what an <img> takes), one
 * that is overtaken while decoding is dropped, and it is drawn onto one canvas
 * kept at 2x. PNG throughout when the core is on this machine; over a network,
 * JPEG while the page moves and one PNG once it settles, and each is answered
 * so the core never sends more than this window draws.
 */
type Frame = Extract<BrowserPush, { t: 'browser-frame' }>
/** The last sharp frames from a core on a network, which names one again (a blinking caret) instead of sending it. */
const held = new Map<number, Uint8Array<ArrayBuffer>>()
const HELD = 4
let asked = 0
let drawn = 0
let last: ImageBitmap | null = null
/** Nothing drawn, and a frame of the page before, still decoding, is not drawn after. */
function clearFrame(): void {
  frame.value = null
  last?.close()
  last = null
  drawn = ++asked
}
function bytesOf(m: Frame): Uint8Array<ArrayBuffer> | null {
  if (m.data !== undefined) {
    const bin = atob(m.data)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return bytes
  }
  const bytes = m.image ?? (m.sharp !== undefined ? held.get(m.sharp) : undefined)
  if (bytes && m.sharp !== undefined) {
    held.delete(m.sharp)
    held.set(m.sharp, bytes)
    for (const s of held.keys()) if (held.size > HELD) held.delete(s)
  }
  return bytes ?? null
}
function show(m: Frame): Promise<void> {
  const { width, height } = m
  const n = ++asked
  const bytes = bytesOf(m)
  if (!bytes) return Promise.resolve()
  // 0x89: a PNG's first byte.
  return createImageBitmap(new Blob([bytes], { type: bytes[0] === 0x89 ? 'image/png' : 'image/jpeg' }))
    .then((im) => {
      if (n < drawn) return im.close()
      drawn = n
      if (last !== im) last?.close()
      last = im
      const f = frame.value
      if (!f || f.width !== width || f.height !== height) frame.value = { width, height }
      if (canvas.value) draw(im)
    })
    .catch(() => {})
}
function draw(im: ImageBitmap): void {
  const c = canvas.value
  const f = frame.value
  if (!c || !f) return
  const w = f.width * 2
  const h = f.height * 2
  if (c.width !== w) c.width = w
  if (c.height !== h) c.height = h
  const g = c.getContext('2d')
  if (!g) return
  g.imageSmoothingQuality = 'high'
  g.drawImage(im, 0, 0, w, h)
}
// A canvas made anew (the first frame, a page reopened) starts blank.
watch([canvas, frame], () => last && draw(last), { flush: 'post' })

watch(key, (k) => watchKey(k), { immediate: true })
// A socket that dropped took its watch with it: the core forgets a window it lost.
watch(() => state.connection, (c, was) => {
  if (c === 'connected' && was !== 'connected') {
    const k = watching
    watching = null
    watchKey(k)
    void readInfo()
  }
})

async function readInfo(): Promise<void> {
  info.value = await client.call('browser.info', {}).catch(() => null)
}

let ro: ResizeObserver | undefined
onMounted(() => {
  window.addEventListener('keydown', onWindowKey, true)
  void readInfo()
  if (!stage.value) return
  ro = new ResizeObserver(([e]) => {
    // The content box: the stage's padding is already outside it.
    if (e) box.value = { w: e.contentRect.width, h: e.contentRect.height }
  })
  ro.observe(stage.value)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onWindowKey, true)
  ro?.disconnect()
  watchKey(null)
})

/* ── the address bar ───────────────────────────────────────────────────── */

async function go(url: string): Promise<void> {
  const k = key.value
  if (!k || !url.trim()) return
  editing.value = false
  ;(document.activeElement as HTMLElement | null)?.blur()
  stage.value?.focus()
  // A refusal (no browser, a bad address) is said where the page would be.
  const s = await client.call('browser.navigate', { key: k, url }).catch((e: unknown) => {
    toast('error', 'Could not open ' + url, { lines: [e instanceof Error ? e.message : String(e)] })
    return null
  })
  if (s && key.value === k) page.value = s
}

function resize(s: (typeof SIZES)[number]): void {
  const k = key.value
  if (!k || !open.value) return
  void client.call('browser.resize', { key: k, width: s.width, height: s.height, fit: false }).catch(() => {})
}

function closePage(): void {
  const k = key.value
  if (k) void client.call('browser.close', { key: k }).catch(() => {})
}

/* ── the person's hands ────────────────────────────────────────────────── */

function send(input: BrowserInput): void {
  const k = key.value
  if (!k || !open.value) return
  void client.call('browser.input', { key: k, input }).catch(() => {})
}

/** A point on the drawn frame, in the page's CSS pixels. */
function at(e: MouseEvent): { x: number; y: number } {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
  const v = view.value
  return {
    x: Math.round(((e.clientX - r.left) / r.width) * v.pw),
    y: Math.round(((e.clientY - r.top) / r.height) * v.ph),
  }
}

const BUTTONS = ['left', 'middle', 'right'] as const
/** The cursor the page shows under the pointer: a hand over a link, a bar over text. */
const cursor = ref('default')
/**
 * The pointer goes to the page once a screen frame, where it is by then, and
 * never while the last move is unanswered: hover follows the hand without a
 * queue building up behind it.
 */
let moveTo: { x: number; y: number } | null = null
let moving = false
function onMove(e: MouseEvent): void {
  if (picking.value) return inspectAt(at(e))
  const first = !moveTo
  moveTo = at(e)
  if (first && !moving) requestAnimationFrame(sendMove)
}
function sendMove(): void {
  const p = moveTo
  const k = key.value
  moveTo = null
  if (!p || !k || !open.value) return
  moving = true
  void client
    .call('browser.input', { key: k, input: { kind: 'move', ...p } })
    .then((r) => {
      if (r && r.cursor) cursor.value = r.cursor
    })
    .catch(() => {})
    .finally(() => {
      moving = false
      if (moveTo) requestAnimationFrame(sendMove)
    })
}
function onDown(e: MouseEvent): void {
  stage.value?.focus()
  e.preventDefault()
  // Pointing is not clicking: the page is not told.
  if (picking.value) {
    if (e.button === 0) void pickAt(at(e), e.shiftKey)
    else picking.value = false
    return
  }
  send({ kind: 'down', ...at(e), button: BUTTONS[e.button] ?? 'left', clicks: e.detail || 1 })
}
function onUp(e: MouseEvent): void {
  if (picking.value) return
  send({ kind: 'up', ...at(e), button: BUTTONS[e.button] ?? 'left', clicks: e.detail || 1 })
}
/** A trackpad fires wheel events faster than the screen draws: they go once a frame, added up. */
let wheel: { x: number; y: number; dx: number; dy: number } | null = null
function onWheel(e: WheelEvent): void {
  e.preventDefault()
  // What was outlined has moved away from under the pointer.
  hover.value = null
  const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? view.value.ph : 1
  const p = at(e)
  if (wheel) {
    wheel.x = p.x
    wheel.y = p.y
    wheel.dx += e.deltaX * k
    wheel.dy += e.deltaY * k
    return
  }
  wheel = { ...p, dx: e.deltaX * k, dy: e.deltaY * k }
  requestAnimationFrame(() => {
    const w = wheel
    wheel = null
    if (w) send({ kind: 'wheel', ...w })
  })
}

/** Keys Playwright names as words; everything else printable is typed as text. */
const NAMED = new Set([
  'Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown', 'Insert', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
])

async function onKey(e: KeyboardEvent): Promise<void> {
  if (picking.value && e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    picking.value = false
    return
  }
  if (e.isComposing || e.key === 'Dead' || e.key === 'Process') return
  if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key)) return
  const mod = e.metaKey || e.ctrlKey
  const k = key.value
  const lower = e.key.toLowerCase()
  // A browser's own keys, while the page has the focus.
  if (mod && !e.shiftKey && !e.altKey) {
    const own: Record<string, () => void> = {
      r: () => void go('reload'),
      l: () => addressInput.value?.focus(),
      '[': () => void go('back'),
      ']': () => void go('forward'),
    }
    if (own[lower]) {
      e.preventDefault()
      e.stopPropagation()
      own[lower]()
      return
    }
  }
  // The page has no clipboard: ⌘V brings this machine's in, ⌘C and ⌘X take its selection out.
  if (mod && lower === 'v') {
    e.preventDefault()
    e.stopPropagation()
    const t = await navigator.clipboard.readText().catch(() => '')
    if (t) send({ kind: 'text', text: t })
    return
  }
  if (mod && (lower === 'c' || lower === 'x') && k && open.value) {
    e.preventDefault()
    e.stopPropagation()
    const t = await client.call('browser.copy', { key: k, cut: lower === 'x' }).catch(() => '')
    if (t) await navigator.clipboard.writeText(t).catch(() => {})
    return
  }
  // The window's own shortcuts stay the window's (⌘1…, ⌘W, ⌘F, ⌘J…), except those a page uses.
  if (mod && !['a', 'z', 'y'].includes(lower) && !['Backspace', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Enter'].includes(e.key)) return
  e.preventDefault()
  e.stopPropagation()
  if (!mod && !e.altKey && e.key.length === 1) {
    send({ kind: 'text', text: e.key })
    return
  }
  const name = NAMED.has(e.key) ? e.key : e.key.length === 1 ? lower : null
  if (!name) return
  // ⌘ is the shortcut key on this Mac, Ctrl on a core that runs on Linux:
  // ControlOrMeta is whichever the page's machine uses, so ⌘A selects all on both.
  const combo = [e.metaKey && 'ControlOrMeta', e.ctrlKey && !e.metaKey && 'Control', e.altKey && 'Alt', e.shiftKey && 'Shift', name].filter(Boolean).join('+')
  send({ kind: 'key', key: combo })
}

const where = computed(() => info.value?.host ?? 'the core\'s machine')

/* ── the servers to preview ────────────────────────────────────────────── */

/**
 * Pages the place's dev servers answer at, while they run: this checkout's,
 * and its neighbours' on the same topic (or on main), so a front end and the
 * API it calls are one click each. Named servers that are pages first, then a
 * runtime's own preview address for the ones that name none.
 */
const declared = ref<Record<string, DeclaredServer[]>>({})
const hosts = computed(() => {
  const ws = props.workspace
  return state.workspaces.filter((w) => w.projectId === ws.projectId && w.runtime && (w.id === ws.id || w.topicId === ws.topicId))
})
watch(
  () => hosts.value.map((h) => h.id + ':' + h.runtime?.impl).join() + '|' + String(state.declarations ? 1 : 0),
  async () => {
    const out: Record<string, DeclaredServer[]> = {}
    for (const h of hosts.value) out[h.id] = await client.call('runtime.servers', { workspaceId: h.id }).catch(() => [])
    declared.value = out
  },
  { immediate: true },
)
const targets = computed(() => {
  const seen = new Set<string>()
  const out: { label: string; url: string }[] = []
  const ws = props.workspace
  const hs = [...hosts.value].sort((a, b) => (a.id === ws.id ? -1 : b.id === ws.id ? 1 : 0))
  for (const h of hs) {
    const live = runningServers(h)
    const suffix = h.id === ws.id ? '' : ' · ' + h.name
    for (const s of declared.value[h.id] ?? []) {
      if (!s.url || !s.open || !live.has(s.name) || seen.has(s.url)) continue
      seen.add(s.url)
      out.push({ label: s.name + suffix, url: s.url })
    }
    const p = h.runtime?.preview
    if (p?.kind === 'url' && p.value && !seen.has(p.value) && (h.runtime?.status === 'up' || h.runtime?.status === 'starting')) {
      seen.add(p.value)
      out.push({ label: (h.runtime?.impl ?? 'preview') + suffix, url: p.value })
    }
  }
  return out
})
const hostOf = (u: string) => u.replace(/^https?:\/\//, '').replace(/\/$/, '')

/** The page in the person's own browser, through the server's preview address when the core is elsewhere. */
function popOut(): void {
  if (pageUrl.value) openLink(pageUrl.value)
}

/** The address of a page there is one of. Shown short, edited whole. */
const pageUrl = computed(() => {
  const p = page.value
  return p?.open && p.url && p.url !== 'about:blank' ? p.url : null
})
async function editAddress(e: FocusEvent): Promise<void> {
  editing.value = true
  if (pageUrl.value) address.value = pageUrl.value
  await nextTick()
  ;(e.target as HTMLInputElement).select()
}

const dims = (s: { width: number; height: number }) => s.width + '×' + s.height

/* ── the devtools ──────────────────────────────────────────────────────── */

const devtools = ref(localStorage.getItem('cockpit.devtools.open') === '1')
watch(devtools, (v) => {
  localStorage.setItem('cockpit.devtools.open', v ? '1' : '0')
  if (v) unseen.value = 0
})
/** Errors the page logged while the devtools were closed: the toggle says so. */
const unseen = ref(0)
const devtoolsTitle = computed(() =>
  devtools.value
    ? 'Hide the devtools'
    : 'Console, network and storage' + (unseen.value ? ' · ' + unseen.value + ' new error' + (unseen.value === 1 ? '' : 's') : ''),
)
let stopErrors: (() => void) | null = null
watch(
  key,
  (k) => {
    stopErrors?.()
    stopErrors = null
    unseen.value = 0
    if (!k) return
    stopErrors = onBrowserPush(k, (m) => {
      if (m.t === 'browser-devtools' && !devtools.value) unseen.value += m.console.filter((l) => l.level === 'error').length
    })
  },
  { immediate: true },
)
onBeforeUnmount(() => stopErrors?.())

/* ── pointing at an element ────────────────────────────────────────────── */

const picking = ref(false)
const hover = ref<BrowserHover | null>(null)
/** The element just picked, outlined a moment so the person sees what went. */
const flash = ref<BrowserHover | null>(null)
watch(picking, (v) => {
  if (!v) hover.value = null
  else stage.value?.focus()
})
watch(open, (v) => {
  if (!v) picking.value = false
})

let inspecting = false
let nextAt: { x: number; y: number } | null = null
function inspectAt(p: { x: number; y: number }): void {
  const k = key.value
  if (!k) return
  if (inspecting) {
    nextAt = p
    return
  }
  inspecting = true
  void client
    .call('browser.inspect', { key: k, ...p })
    .then((h) => {
      if (picking.value) hover.value = h
    })
    .catch(() => {})
    .finally(() => {
      inspecting = false
      const n = nextAt
      nextAt = null
      if (n && picking.value) inspectAt(n)
    })
}

/** A box in the page's pixels, placed over the drawn frame. */
function boxStyle(b: BrowserHover): Record<string, string> {
  const v = view.value
  const s = v.w / v.pw
  return {
    left: Math.round(b.x * s) + 'px',
    top: Math.round(b.y * s) + 'px',
    width: Math.max(1, Math.round(b.width * s)) + 'px',
    height: Math.max(1, Math.round(b.height * s)) + 'px',
  }
}

async function pickAt(p: { x: number; y: number }, keep: boolean): Promise<void> {
  const k = key.value
  if (!k) return
  const got = await client.call('browser.pick', { key: k, ...p }).catch((e: unknown) => {
    toast('error', 'Could not read that element', { lines: [e instanceof Error ? e.message : String(e)] })
    return null
  })
  if (!keep) picking.value = false
  if (!got) return
  flash.value = { ...got.box, label: got.label }
  window.setTimeout(() => (flash.value = null), 700)
  referToAgent(describe(got), 'element', {
    name: got.label,
    handle: got.role && got.role !== 'img' ? got.role : got.tag,
    ...(got.shot ? { shot: got.shot } : {}),
    ...(got.png ? { preview: 'data:image/png;base64,' + got.png } : {}),
  })
}

/** What the agent is told about the element: where, what, how it is styled, its markup. */
function describe(e: BrowserPicked): string {
  const lines = [
    'Page: ' + (e.title ? '"' + e.title + '" ' : '') + e.url + '  (viewport ' + e.viewport.width + '×' + e.viewport.height + ')',
    'Element: ' + e.label,
    'Selector: css=' + e.selector,
  ]
  if (e.component) lines.push('Component: ' + e.component)
  lines.push('Box: x ' + e.box.x + ', y ' + e.box.y + ', ' + e.box.width + '×' + e.box.height)
  if (e.text) lines.push('Text: ' + e.text)
  const st = Object.entries(e.styles)
  if (st.length) lines.push('Computed styles:', ...st.map(([k, v]) => '  ' + k + ': ' + v))
  lines.push('HTML:', e.html)
  return lines.join('\n')
}
</script>

<template>
  <Teleport to="body" :disabled="!full">
  <div v-if="full" class="scrim" @click="toggleFull" />
  <div class="browser" :class="{ full }">
    <!-- What a hand reaches for stays on the bar at every width; the rest is
         named in the menu, and comes out beside it where there is room. -->
    <div class="ehead">
      <button class="icon-btn" :disabled="!open" title="Back (⌘[)" aria-label="Back" @click="go('back')"><ArrowLeft class="sm" /></button>
      <button class="icon-btn roomy" :disabled="!open" title="Forward (⌘])" aria-label="Forward" @click="go('forward')"><ArrowRight class="sm" /></button>
      <button v-if="page?.loading" class="icon-btn" title="Stop loading" aria-label="Stop loading" @click="go('stop')"><X class="sm" /></button>
      <button v-else class="icon-btn" :disabled="!open" title="Reload (⌘R)" aria-label="Reload" @click="go('reload')"><RotateCw class="sm" /></button>

      <!-- One field for where the page is: the servers it can go to, the
           address, and the way out to the person's own browser. -->
      <div class="addr">
        <OverflowMenu v-if="targets.length" class="servers" label="Go to a running server">
          <template #trigger>
            <LoaderCircle v-if="page?.loading" class="spin" />
            <CircleAlert v-else-if="page?.error" class="bad" />
            <AppWindow v-else />
            <ChevronDown class="chev" />
          </template>
          <button v-for="t in targets" :key="t.url" @click="go(t.url)">
            <AppWindow /> {{ t.label }} <span class="kb">{{ hostOf(t.url) }}</span>
          </button>
        </OverflowMenu>
        <LoaderCircle v-else-if="page?.loading" class="xs spin lead" />
        <CircleAlert v-else-if="page?.error" class="xs bad lead" />
        <Globe v-else class="xs lead" />
        <form @submit.prevent="go(address)">
          <input
            ref="addressInput"
            v-model="address"
            spellcheck="false"
            autocomplete="off"
            :placeholder="'Address on ' + where"
            :title="[page?.title, pageUrl].filter(Boolean).join('\n') || undefined"
            @focus="editAddress"
            @blur="editing = false; address = pageUrl ? hostOf(pageUrl) : address"
            @keydown.esc="($event.target as HTMLInputElement).blur()"
          />
        </form>
        <button v-if="pageUrl" class="icon-btn pop" title="Open in your browser" aria-label="Open in your browser" @click="popOut">
          <ExternalLink class="sm" />
        </button>
      </div>

      <span v-if="page?.acting" class="acting" title="The agent is using this page"><Bot class="sm" /></span>
      <div class="seg roomy" role="group" aria-label="Page size">
        <button :class="{ on: size === 'fit' }" :disabled="!open" :title="'Fit this space · ' + dims(fitSize)" aria-label="Fit" @click="fit">
          <Expand />
        </button>
        <button
          v-for="s in SIZES"
          :key="s.id"
          :class="{ on: size === s.id }"
          :disabled="!open"
          :title="s.label + ' · ' + dims(s)"
          :aria-label="s.label"
          @click="resize(s)"
        >
          <component :is="s.icon" />
        </button>
      </div>
      <button
        class="icon-btn"
        :class="{ on: picking }"
        :disabled="!open"
        :title="picking ? 'Stop pointing (Esc)' : 'Point at an element to add it to the conversation (⇧-click to pick several)'"
        aria-label="Point at an element"
        @click="picking = !picking"
      >
        <SquareDashedMousePointer class="sm" />
      </button>
      <button class="icon-btn dt roomy" :class="{ on: devtools }" :title="devtoolsTitle" aria-label="Devtools" @click="devtools = !devtools">
        <PanelBottom class="sm" />
        <i v-if="unseen && !devtools" class="dot" />
      </button>
      <!-- The way back stays out while it is lifted over the window. -->
      <button v-if="full" class="icon-btn" title="Back to the column (Esc)" aria-label="Back to the column" @click="toggleFull">
        <Minimize2 class="sm" />
      </button>
      <span class="rest">
        <OverflowMenu label="Page size, devtools and more">
          <button class="tight" :disabled="!open" @click="go('forward')"><ArrowRight /> Forward <span class="kb">⌘]</span></button>
          <span class="rule tight" />
          <button class="tight" :class="{ sel: size === 'fit' }" :disabled="!open" @click="fit">
            <Expand /> Fit this space <span class="kb">{{ dims(fitSize) }}</span>
          </button>
          <button v-for="s in SIZES" :key="s.id" class="tight" :class="{ sel: size === s.id }" :disabled="!open" @click="resize(s)">
            <component :is="s.icon" /> {{ s.label }} <span class="kb">{{ dims(s) }}</span>
          </button>
          <span class="rule tight" />
          <button class="tight" :title="devtoolsTitle" @click="devtools = !devtools">
            <PanelBottom /> {{ devtools ? 'Hide the devtools' : 'Devtools' }}
            <span v-if="unseen && !devtools" class="kb bad">{{ unseen }} error{{ unseen === 1 ? '' : 's' }}</span>
          </button>
          <button v-if="!full" @click="toggleFull"><Maximize2 /> Almost full screen</button>
          <span class="rule" :class="{ tight: full }" />
          <button :disabled="!open" @click="closePage"><X /> Close this page</button>
        </OverflowMenu>
        <i v-if="unseen && !devtools" class="dot tight" />
      </span>
    </div>

    <div ref="stage" class="stage" tabindex="0" @keydown="onKey">
      <div v-if="open && frame" class="framebox" :class="{ picking }" :style="{ width: view.w + 'px', height: view.h + 'px' }">
        <canvas
          ref="canvas"
          class="frame"
          :style="{ width: view.w + 'px', height: view.h + 'px', cursor: picking ? 'crosshair' : cursor }"
          @mousemove="onMove"
          @mousedown="onDown"
          @mouseup="onUp"
          @mouseleave="hover = null"
          @wheel="onWheel"
          @contextmenu.prevent
        ></canvas>
        <!-- Drawn here, not in the page: the page is never touched by pointing. -->
        <div v-if="picking && hover" class="hl" :style="boxStyle(hover)">
          <span class="tag" :class="{ below: hover.y < 24 }">{{ hover.label }}</span>
        </div>
        <div v-if="flash" class="hl flash" :style="boxStyle(flash)" />
        <!-- Why the page did not load, over the browser's own error page. -->
        <div v-if="page?.error && !page.loading" class="failed">
          <CircleAlert class="sm" />
          <span>{{ page.error }}</span>
          <button class="btn ghost" @click="go('reload')">Try again</button>
        </div>
      </div>
      <div v-else-if="info && !info.executable" class="empty">
        <Globe />
        <strong>No browser on {{ where }}</strong>
        <span>Install Chrome or Chromium there, then reopen this tool.</span>
      </div>
      <div v-else-if="!open" class="empty">
        <Globe />
        <strong>No page yet</strong>
        <span v-if="!targets.length">Type an address, start a server, or ask the agent to check its work.</span>
        <div v-else class="targets">
          <button v-for="t in targets" :key="t.url" class="btn" @click="go(t.url)">
            <AppWindow /> {{ t.label }} <span class="kb">{{ hostOf(t.url) }}</span>
          </button>
        </div>
      </div>
    </div>
    <BrowserDevtools v-if="devtools" :tab-key="key" :url="page?.url ?? ''" @close="devtools = false" />
  </div>
  </Teleport>
</template>

<style scoped>
.browser {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  container-type: inline-size;
}
/* Over the whole window, short of its edges: the window is still there, and
   the top margin leaves the traffic lights theirs. */
.browser.full {
  position: fixed;
  inset: 44px 16px 16px;
  height: auto;
  z-index: 900;
  border-radius: 12px;
  overflow: hidden;
  background: var(--surface-review);
  box-shadow: 0 0 0 1px var(--line), 0 24px 80px rgba(0, 0, 0, 0.45);
}
.scrim {
  position: fixed;
  inset: 0;
  z-index: 899;
  background: rgba(0, 0, 0, 0.45);
}
.ehead {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
  height: 40px;
  padding: 0 8px 0 6px;
  border-bottom: 1px solid var(--line);
}
.addr {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  height: 28px;
  margin: 0 4px;
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
  color: var(--text-dim);
}
.addr:has(input:focus) { box-shadow: 0 0 0 1px var(--accent); }
.addr .lead { flex: none; margin-left: 8px; }
.addr form { flex: 1; min-width: 0; display: flex; }
.addr input {
  flex: 1;
  min-width: 0;
  height: 28px;
  border: 0;
  background: none;
  outline: none;
  padding: 0 6px;
  font-size: var(--fs-xs);
  text-overflow: ellipsis;
  color: var(--text);
}
.acting {
  flex: none;
  display: inline-flex;
  align-items: center;
  color: var(--accent);
}
.seg { flex: none; }
.seg > button { height: 20px; padding: 0 6px; }
.seg .lucide { width: 12px; height: 12px; flex: none; }

.stage {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 12px;
  overflow: hidden;
  outline: none;
  background: var(--bg-sunken);
}
.frame {
  display: block;
  flex: none;
  background: #fff;
  border-radius: 4px;
  box-shadow: 0 0 0 1px var(--line), var(--shadow-md);
  user-select: none;
  cursor: default;
}
.stage:focus-visible .frame { box-shadow: 0 0 0 1px var(--accent), var(--shadow-md); }
.stage .empty { margin: auto; }
.framebox { position: relative; flex: none; }
.addr .bad { color: var(--danger); }
.failed {
  position: absolute;
  left: 12px;
  right: 12px;
  top: 12px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 8px 8px 12px;
  border-radius: var(--radius);
  background: var(--panel-raised);
  box-shadow: 0 0 0 1px var(--line), var(--shadow-md);
  color: var(--text);
  font-size: var(--fs-sm);
}
.failed > svg { flex: none; color: var(--danger); }
.failed > span { flex: 1; min-width: 0; }
.failed .btn { flex: none; }
.hl {
  position: absolute;
  pointer-events: none;
  background: color-mix(in srgb, var(--accent) 16%, transparent);
  box-shadow: 0 0 0 1px var(--accent);
  border-radius: 2px;
}
.hl .tag {
  position: absolute;
  left: -1px;
  bottom: 100%;
  margin-bottom: 3px;
  padding: 1px 6px;
  border-radius: 3px;
  background: var(--accent);
  color: var(--accent-text, #fff);
  font-family: var(--mono);
  font-size: 10.5px;
  line-height: 16px;
  white-space: nowrap;
}
.hl .tag.below { bottom: auto; top: 100%; margin: 3px 0 0; }
.hl.flash { animation: picked 0.7s ease-out forwards; }
@keyframes picked {
  from { background: color-mix(in srgb, var(--accent) 35%, transparent); }
  to { background: transparent; box-shadow: 0 0 0 1px transparent; }
}
/* Out on the bar where there is room, in the menu where there is not:
   never in both. */
@container (min-width: 561px) { .ehead .tight { display: none; } }
@container (max-width: 560px) { .ehead .roomy { display: none; } }
.rest { position: relative; flex: none; }
.rest .sel, .rest .sel .lucide { color: var(--accent); }
.rest .kb.bad { color: var(--danger); }
.dt { position: relative; }
.dt .dot, .rest .dot {
  pointer-events: none;
  position: absolute;
  top: 4px;
  right: 4px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--danger);
}
.servers { flex: none; }
.servers :deep(> button) { gap: 2px; height: 28px; padding: 0 4px 0 7px; border-color: transparent; background: none; box-shadow: none; }
.servers :deep(> button .lucide) { width: 14px; height: 14px; }
.servers :deep(> button .chev) { width: 11px; height: 11px; }
.servers :deep(.menu) { left: 0; right: auto; min-width: 240px; }
.targets .kb { margin-left: auto; padding-left: 12px; color: var(--text-dim); font-family: var(--mono); font-size: 11px; }
.targets { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; min-width: 240px; }
.targets .btn { display: flex; align-items: center; gap: 8px; justify-content: flex-start; }
</style>
