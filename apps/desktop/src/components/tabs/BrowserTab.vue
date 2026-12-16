<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowLeft, ArrowRight, Bot, Expand, Globe, Laptop, Maximize2, Minimize2, Monitor, RotateCw, Smartphone, Tablet, X } from '@lucide/vue'
import type { BrowserInfo, BrowserInput, BrowserState, Workspace } from '@cockpit/shared'
import { browserKey, client, onBrowserPush, state } from '../../core/store.js'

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

defineProps<{ workspace: Workspace }>()

const page = ref<BrowserState | null>(null)
/** The size of what is drawn, in the page's CSS pixels; the pixels themselves go straight to the canvas. */
const frame = ref<{ width: number; height: number } | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const info = ref<BrowserInfo | null>(null)
const address = ref('')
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
  if (!k) return
  stopPush = onBrowserPush(k, (m) => {
    if (m.t === 'browser-state') {
      page.value = m.state
      refitSoon()
      if (!editing.value) address.value = m.state.url === 'about:blank' ? '' : m.state.url
      if (!m.state.open) clearFrame()
    } else {
      show(m.data, m.width, m.height)
    }
  })
  void client.call('browser.watch', { key: k }).catch(() => {})
}

/*
 * Frames come at up to 60 a second while a page scrolls. Each is decoded off
 * the main thread before it is shown, one that is overtaken while decoding is
 * dropped, and it is drawn onto one canvas kept at 2x: the moving frames are
 * 1x, the one sent when the page settles is 2x, and both fill it the same.
 */
let asked = 0
let drawn = 0
let last: HTMLImageElement | null = null
/** Nothing drawn, and a frame of the page before, still decoding, is not drawn after. */
function clearFrame(): void {
  frame.value = null
  last = null
  drawn = ++asked
}
function show(data: string, width: number, height: number): void {
  const n = ++asked
  const im = new Image()
  im.src = 'data:image/jpeg;base64,' + data
  im.decode()
    .then(() => {
      if (n < drawn) return
      drawn = n
      last = im
      const f = frame.value
      if (!f || f.width !== width || f.height !== height) frame.value = { width, height }
      if (canvas.value) draw(im)
    })
    .catch(() => {})
}
function draw(im: HTMLImageElement): void {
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
  await client.call('browser.navigate', { key: k, url }).catch(() => {})
  stage.value?.focus()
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
let lastMove = 0
function onMove(e: MouseEvent): void {
  // Hover states matter (menus, tooltips), but not at the pointer's full rate.
  const now = performance.now()
  if (now - lastMove < 40) return
  lastMove = now
  send({ kind: 'move', ...at(e) })
}
function onDown(e: MouseEvent): void {
  stage.value?.focus()
  e.preventDefault()
  send({ kind: 'down', ...at(e), button: BUTTONS[e.button] ?? 'left', clicks: e.detail || 1 })
}
function onUp(e: MouseEvent): void {
  send({ kind: 'up', ...at(e), button: BUTTONS[e.button] ?? 'left', clicks: e.detail || 1 })
}
/** A trackpad fires wheel events faster than the screen draws: they go once a frame, added up. */
let wheel: { x: number; y: number; dx: number; dy: number } | null = null
function onWheel(e: WheelEvent): void {
  e.preventDefault()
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
  if (e.isComposing || e.key === 'Dead' || e.key === 'Process') return
  if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key)) return
  const mod = e.metaKey || e.ctrlKey
  // ⌘V pastes this machine's clipboard into the page, which has none of its own.
  if (mod && e.key.toLowerCase() === 'v') {
    e.preventDefault()
    const t = await navigator.clipboard.readText().catch(() => '')
    if (t) send({ kind: 'text', text: t })
    return
  }
  // The window's own shortcuts stay the window's (⌘1…, ⌘W, ⌘F, ⌘J…), except those a page uses.
  if (mod && !['a', 'z', 'y', 'x', 'c', 'Backspace', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(e.key)) return
  e.preventDefault()
  e.stopPropagation()
  if (!mod && !e.altKey && e.key.length === 1) {
    send({ kind: 'text', text: e.key })
    return
  }
  const name = NAMED.has(e.key) ? e.key : e.key.length === 1 ? e.key.toLowerCase() : null
  if (!name) return
  const combo = [e.metaKey && 'Meta', e.ctrlKey && 'Control', e.altKey && 'Alt', e.shiftKey && 'Shift', name].filter(Boolean).join('+')
  send({ kind: 'key', key: combo })
}

const where = computed(() => info.value?.host ?? 'the core\'s machine')
</script>

<template>
  <Teleport to="body" :disabled="!full">
  <div v-if="full" class="scrim" @click="toggleFull" />
  <div class="browser" :class="{ full }">
    <div class="ehead">
      <button class="icon-btn" :disabled="!open" title="Back" aria-label="Back" @click="go('back')"><ArrowLeft class="sm" /></button>
      <button class="icon-btn" :disabled="!open" title="Forward" aria-label="Forward" @click="go('forward')"><ArrowRight class="sm" /></button>
      <button class="icon-btn" :disabled="!open" title="Reload" aria-label="Reload" @click="go('reload')"><RotateCw class="sm" /></button>
      <form class="addr" @submit.prevent="go(address)">
        <Globe class="xs" />
        <input
          v-model="address"
          spellcheck="false"
          autocomplete="off"
          :placeholder="'Address on ' + where"
          :title="page?.title || undefined"
          @focus="editing = true; ($event.target as HTMLInputElement).select()"
          @blur="editing = false; address = page?.url && page.url !== 'about:blank' ? page.url : address"
          @keydown.esc="($event.target as HTMLInputElement).blur()"
        />
      </form>
      <span v-if="page?.acting" class="acting" title="The agent is using this page"><Bot class="sm" /></span>
      <div class="seg" role="group" aria-label="Page size">
        <button
          :class="{ on: size === 'fit' }"
          :disabled="!open"
          :title="'Fit this space · ' + fitSize.width + '×' + fitSize.height"
          aria-label="Fit"
          @click="fit"
        >
          <Expand />
        </button>
        <button
          v-for="s in SIZES"
          :key="s.id"
          :class="{ on: size === s.id }"
          :disabled="!open"
          :title="s.label + ' · ' + s.width + '×' + s.height"
          :aria-label="s.label"
          @click="resize(s)"
        >
          <component :is="s.icon" />
        </button>

      </div>
      <button
        class="icon-btn"
        :title="full ? 'Back to the column (Esc)' : 'Almost full screen'"
        :aria-label="full ? 'Back to the column' : 'Almost full screen'"
        @click="toggleFull"
      >
        <component :is="full ? Minimize2 : Maximize2" class="sm" />
      </button>
      <button v-if="open" class="icon-btn" title="Close this page" aria-label="Close this page" @click="closePage"><X class="sm" /></button>
    </div>

    <div ref="stage" class="stage" tabindex="0" @keydown="onKey">
      <canvas
        v-if="open && frame"
        ref="canvas"
        class="frame"
        :style="{ width: view.w + 'px', height: view.h + 'px' }"
        @mousemove="onMove"
        @mousedown="onDown"
        @mouseup="onUp"
        @wheel="onWheel"
        @contextmenu.prevent
      ></canvas>
      <div v-else-if="info && !info.executable" class="empty">
        <Globe />
        <strong>No browser on {{ where }}</strong>
        <span>Install Chrome or Chromium there, then reopen this tool.</span>
      </div>
      <div v-else-if="!open" class="empty">
        <Globe />
        <strong>No page yet</strong>
        <span>Type an address, or ask the agent to check its work.</span>
      </div>
    </div>
  </div>
  </Teleport>
</template>

<style scoped>
.browser {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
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
  gap: 6px;
  height: 26px;
  margin: 0 4px;
  padding: 0 8px;
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
  color: var(--text-dim);
}
.addr input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: none;
  outline: none;
  padding: 0;
  font-size: var(--fs-xs);
  color: var(--text);
}
.addr:focus-within { box-shadow: 0 0 0 1px var(--accent); }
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
</style>
