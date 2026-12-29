<script lang="ts">
import { reactive } from 'vue'

type Tool = 'pen' | 'box' | 'text'

/** Fixed, not theme tokens: they end up inside a picture someone else reads. */
const COLORS = [
  { name: 'Red', hex: '#f0443a' },
  { name: 'Orange', hex: '#f08a24' },
  { name: 'Yellow', hex: '#f5cc2e' },
  { name: 'Green', hex: '#2fbf71' },
  { name: 'Blue', hex: '#3b82f6' },
  { name: 'White', hex: '#ffffff' },
  { name: 'Black', hex: '#111114' },
]
/** On screen, in px. The same three steps set the size of a text. */
const SIZES = [
  { name: 'Thin', width: 2, text: 15 },
  { name: 'Medium', width: 4, text: 22 },
  { name: 'Thick', width: 8, text: 34 },
]

/** What is in hand, kept from one picture to the next. */
const kit = reactive({ tool: 'pen' as Tool, color: COLORS[0]!.hex, size: 1 })
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { Pencil, Redo2, Square, Trash2, Type, Undo2 } from '@lucide/vue'
import { inkMarks, inkPush, measureMark, strokePath, type Ink, type Mark } from '../core/markup.js'

/**
 * A picture still in the composer, with something to point at it with.
 *
 * "The button on the left" is a sentence; a ring around the button is not
 * something anyone has to interpret. Only before it is sent, like a paste's
 * text: what was sent is what was said.
 *
 * The tools are there at once and the pen is already in hand, so marking a
 * screenshot is: open it, draw, close it. No Save: a trimmed paste has none
 * either, and Undo is there for a mark that should not go.
 */
const props = defineProps<{ src: string; name: string; ink: Ink }>()

const svg = ref<SVGSVGElement | null>(null)
const field = ref<HTMLInputElement | null>(null)
/** The picture's own size; until it is known there is nothing to draw on. */
const size = ref<{ w: number; h: number } | null>(null)
const pop = ref<'color' | 'size' | null>(null)

const marks = computed(() => inkMarks(props.ink))
/** The mark under the pointer, not in the drawing until it is let go. */
const live = shallowRef<Mark | null>(null)
/** The text being typed: where it was put, and its size in picture pixels. */
const typing = ref<{ x: number; y: number; text: string; size: number } | null>(null)

const canUndo = computed(() => !!typing.value || props.ink.at > 0)
const canRedo = computed(() => props.ink.at < props.ink.steps.length - 1)

function onLoad(e: Event): void {
  const img = e.target as HTMLImageElement
  if (img.naturalWidth && img.naturalHeight) size.value = { w: img.naturalWidth, h: img.naturalHeight }
}

/** How many of the picture's pixels one on screen covers. */
function scale(): number {
  const box = svg.value?.getBoundingClientRect()
  return box?.width && size.value ? size.value.w / box.width : 1
}

function at(e: PointerEvent): [number, number] {
  const box = svg.value!.getBoundingClientRect()
  const k = size.value!.w / box.width
  return [(e.clientX - box.left) * k, (e.clientY - box.top) * k]
}

/* ── pen and box ───────────────────────────────────────────────────────── */

let drag: { id: number; pts: [number, number][]; k: number } | null = null

function onDown(e: PointerEvent): void {
  if (e.button !== 0 || !size.value) return
  // The press does not move the focus itself (`mousedown.prevent`), so the
  // composer behind the scrim is made to let go of the keyboard here.
  if (document.activeElement !== field.value) (document.activeElement as HTMLElement | null)?.blur()
  if (pop.value) {
    pop.value = null
    return
  }
  const p = at(e)
  if (kit.tool === 'text') {
    // A press beside a text being written ends it; the next one starts another.
    if (typing.value?.text.trim()) commitText()
    else startText(p)
    return
  }
  drag = { id: e.pointerId, pts: [p], k: scale() }
  svg.value!.setPointerCapture(e.pointerId)
  draw()
}

function onMove(e: PointerEvent): void {
  if (drag?.id !== e.pointerId) return
  const more = e.getCoalescedEvents?.() ?? []
  for (const ev of more.length ? more : [e]) {
    const p = at(ev)
    const last = drag.pts[drag.pts.length - 1]!
    if (Math.hypot(p[0] - last[0], p[1] - last[1]) >= 1.5 * drag.k) drag.pts.push(p)
  }
  draw()
}

function draw(): void {
  if (!drag) return
  const width = SIZES[kit.size]!.width * drag.k
  const a = drag.pts[0]!
  const b = drag.pts[drag.pts.length - 1]!
  live.value =
    kit.tool === 'pen'
      ? { kind: 'pen', d: strokePath(drag.pts), color: kit.color, width }
      : {
          kind: 'box',
          x: Math.min(a[0], b[0]),
          y: Math.min(a[1], b[1]),
          w: Math.abs(a[0] - b[0]),
          h: Math.abs(a[1] - b[1]),
          color: kit.color,
          width,
        }
}

function onUp(e: PointerEvent): void {
  if (drag?.id !== e.pointerId) return
  const m = live.value
  const slip = 4 * drag.k
  drag = null
  live.value = null
  // A press with the box in hand and no drag is a slip, not a box.
  if (!m || (m.kind === 'box' && m.w < slip && m.h < slip)) return
  inkPush(props.ink, [...marks.value, m])
}

/* ── text ──────────────────────────────────────────────────────────────── */

function startText([x, y]: [number, number]): void {
  typing.value = { x, y, text: '', size: SIZES[kit.size]!.text * scale() }
  void nextTick(() => field.value?.focus())
}

/** Pulled back from the right-hand edge, so what is written is all in the picture. */
const textBox = computed(() => {
  const t = typing.value
  if (!t || !size.value) return null
  const { width, drop } = measureMark(t.text, t.size)
  return { x: Math.max(0, Math.min(t.x, size.value.w - width - t.size * 0.2)), width, drop }
})

const fieldStyle = computed(() => {
  const t = typing.value
  const b = textBox.value
  if (!t || !b || !size.value) return {}
  const k = scale()
  return {
    left: (b.x / size.value.w) * 100 + '%',
    top: (t.y / size.value.h) * 100 + '%',
    width: Math.max(b.width, t.size * 0.5) / k + 4 + 'px',
    fontSize: t.size / k + 'px',
    color: kit.color,
  }
})

function commitText(): void {
  const t = typing.value
  const b = textBox.value
  if (!t || !b) return
  typing.value = null
  const text = t.text.trim()
  if (text) inkPush(props.ink, [...marks.value, { kind: 'text', x: b.x, y: t.y + b.drop, text, color: kit.color, size: t.size }])
}

/* ── the tools ─────────────────────────────────────────────────────────── */

function take(tool: Tool): void {
  commitText()
  pop.value = null
  kit.tool = tool
}

function pickSize(i: number): void {
  kit.size = i
  pop.value = null
  if (typing.value) typing.value.size = SIZES[i]!.text * scale()
}

function pickColor(hex: string): void {
  kit.color = hex
  pop.value = null
}

function undo(): void {
  // A text still being written is the latest thing there is to take back.
  if (typing.value) typing.value = null
  else if (canUndo.value) props.ink.at--
}
function redo(): void {
  if (canRedo.value) props.ink.at++
}

/** A step like any other, so it can be undone too. */
function clear(): void {
  typing.value = null
  if (marks.value.length) inkPush(props.ink, [])
}

/**
 * Ahead of the window's own keys: ⌘Z here is about the drawing, whatever still
 * holds the focus behind the scrim, and Escape puts down the innermost thing
 * first — the menu, then the text, and only then the viewer.
 */
function onKey(e: KeyboardEvent): void {
  const key = e.key.toLowerCase()
  const meta = e.metaKey || e.ctrlKey
  let took = true
  if (key === 'escape' && pop.value) pop.value = null
  else if (key === 'escape' && typing.value) typing.value = null
  else if (key === 'enter' && typing.value && !e.isComposing) commitText()
  // In a text being written, ⌘Z is the field's own.
  else if (meta && key === 'z' && !typing.value) e.shiftKey ? redo() : undo()
  else took = false
  if (!took) return
  e.preventDefault()
  e.stopPropagation()
}
onMounted(() => window.addEventListener('keydown', onKey, true))
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey, true)
  // Stepping to the next picture ends a text the way pressing beside it does.
  commitText()
})

defineExpose({ commitText })
</script>

<template>
  <div class="canvas">
    <img class="shot" :src="src" :alt="name" draggable="false" @load="onLoad" />
    <svg
      v-if="size"
      ref="svg"
      class="ink"
      :class="kit.tool"
      :viewBox="'0 0 ' + size.w + ' ' + size.h"
      preserveAspectRatio="none"
      @mousedown.prevent
      @pointerdown="onDown"
      @pointermove="onMove"
      @pointerup="onUp"
      @pointercancel="onUp"
    >
      <template v-for="(m, i) in live ? [...marks, live] : marks" :key="i">
        <path v-if="m.kind === 'pen'" :d="m.d" :stroke="m.color" :stroke-width="m.width" />
        <rect v-else-if="m.kind === 'box'" :x="m.x" :y="m.y" :width="m.w" :height="m.h" :stroke="m.color" :stroke-width="m.width" />
        <text v-else :x="m.x" :y="m.y" :fill="m.color" :font-size="m.size">{{ m.text }}</text>
      </template>
    </svg>
    <input
      v-if="typing"
      ref="field"
      v-model="typing.text"
      class="field"
      :style="fieldStyle"
      spellcheck="false"
      aria-label="Text on the picture"
      @blur="commitText"
    />
  </div>

  <!-- `mousedown.prevent`: a color picked while a text is being written changes
       that text, so the press must not take the caret out of it. -->
  <div v-if="size" class="tools" role="toolbar" aria-label="Draw" @mousedown.prevent>
    <button class="icon-btn" :class="{ on: kit.tool === 'pen' }" title="Pen" @click="take('pen')"><Pencil /></button>
    <button class="icon-btn" :class="{ on: kit.tool === 'box' }" title="Box" @click="take('box')"><Square /></button>
    <button class="icon-btn" :class="{ on: kit.tool === 'text' }" title="Text" @click="take('text')"><Type /></button>
    <span class="rule" />
    <span class="has">
      <button class="icon-btn" title="Color" @click="pop = pop === 'color' ? null : 'color'">
        <i class="dot" :style="{ background: kit.color }" />
      </button>
      <span v-if="pop === 'color'" class="pop">
        <button v-for="c in COLORS" :key="c.hex" class="icon-btn" :class="{ on: c.hex === kit.color }" :title="c.name" @click="pickColor(c.hex)">
          <i class="dot" :style="{ background: c.hex }" />
        </button>
      </span>
    </span>
    <span class="has">
      <button class="icon-btn" title="Thickness" @click="pop = pop === 'size' ? null : 'size'">
        <i class="bar" :style="{ height: SIZES[kit.size]!.width + 'px' }" />
      </button>
      <span v-if="pop === 'size'" class="pop">
        <button v-for="(s, i) in SIZES" :key="s.name" class="icon-btn" :class="{ on: i === kit.size }" :title="s.name" @click="pickSize(i)">
          <i class="bar" :style="{ height: s.width + 'px' }" />
        </button>
      </span>
    </span>
    <span class="rule" />
    <button class="icon-btn" title="Undo (⌘Z)" :disabled="!canUndo" @click="undo"><Undo2 /></button>
    <button class="icon-btn" title="Redo (⇧⌘Z)" :disabled="!canRedo" @click="redo"><Redo2 /></button>
    <span class="rule" />
    <!-- Said in a word: a bin beside a picture could as well remove the picture. -->
    <button class="btn ghost clear" title="Take every mark off the picture" :disabled="!marks.length && !typing" @click="clear"><Trash2 />Clear</button>
  </div>
</template>

<style scoped>
.canvas {
  position: relative;
  display: flex;
  overflow: hidden;
  border-radius: var(--radius);
  background: var(--panel-raised);
  box-shadow: var(--shadow-lg);
}
.shot {
  display: block;
  /* Against the window rather than the parent, which is only as wide as this
     is. In height, clear of the caption and of the tools at the bottom. */
  max-width: calc(100vw - 150px);
  max-height: calc(100vh - 220px);
}
.ink {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  touch-action: none;
  cursor: crosshair;
}
.ink.text { cursor: text; }
.ink path, .ink rect { fill: none; stroke-linecap: round; stroke-linejoin: round; }
.ink text { font-family: var(--font); font-weight: 600; white-space: pre; user-select: none; pointer-events: none; }

/* Where the text will be, in the face it will have: committing it must not
   move it. */
.field {
  position: absolute;
  transform: translateY(-50%);
  padding: 0;
  border: none;
  outline: none;
  background: transparent;
  font-family: var(--font);
  font-weight: 600;
  line-height: 1.3;
  caret-color: currentColor;
}

/* Pinned to the window, not hung under the picture: stepping between pictures
   of different heights must not move the tools from under the hand. */
.tools {
  position: fixed;
  bottom: 18px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 3px;
  padding: 5px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-lg);
  background: var(--overlay);
  box-shadow: var(--shadow-lg);
}
.tools .icon-btn { color: var(--text-muted); }
.tools .icon-btn.on { color: var(--accent); }
.rule { width: 1px; height: 16px; margin: 0 4px; background: var(--line-overlay); }
.clear { height: 28px; padding: 0 10px 0 8px; gap: 6px; }
.clear:hover:not(:disabled) { color: var(--danger); background: var(--danger-soft); }

.has { position: relative; display: flex; }
.pop {
  position: absolute;
  bottom: calc(100% + 11px);
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  gap: 2px;
  padding: 4px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius);
  background: var(--overlay);
  box-shadow: var(--shadow-lg);
}
.dot {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  /* So white is seen on white, and black on black. */
  box-shadow: inset 0 0 0 1px light-dark(rgba(0, 0, 0, 0.18), rgba(255, 255, 255, 0.28));
}
.bar { width: 16px; border-radius: 999px; background: currentColor; }
</style>
