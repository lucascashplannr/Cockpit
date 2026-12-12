<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { Check, ChevronDown, ChevronRight } from '@lucide/vue'
import { modelLabel } from '@cockpit/shared'
import type { EngineModel } from '@cockpit/shared'
import type { Option } from './Picker.vue'

/**
 * Which model, and how hard it thinks: one chip, one menu.
 *
 * They are one decision about the next turn, so they are one control. The chip
 * says both ("Opus 5.5 High"); the menu lists the models and, under them, the
 * effort dial, open on the same sheet rather than behind a submenu, so either
 * can be changed without hunting for the other.
 *
 * Models: the newest of each family is the everyday choice, so those are the
 * list, one row each, a digit to reach them. Every older version is under More
 * models, there for the day a newer one does worse on something the previous
 * one handled. Which is which is read out of the installed CLI.
 *
 * Effort: the levels are ordered, each trading speed for thought a notch
 * further, so it is a track from Faster to Smarter rather than a list.
 */
const props = defineProps<{
  /** What the installed engine offers: main rows first, then `more`. */
  models: EngineModel[]
  modelValue?: string
  efforts: Option[]
  effort?: string
}>()
const emit = defineEmits<{ 'update:modelValue': [string]; 'update:effort': [string] }>()

const open = ref(false)
const more = ref(false)
const root = ref<HTMLElement | null>(null)
const trigger = ref<HTMLButtonElement | null>(null)
const track = ref<HTMLElement | null>(null)

/* ── model ────────────────────────────────────────────────────────────── */

const latest = computed(() => props.models.filter((m) => !m.more))
const older = computed(() => props.models.filter((m) => m.more))

/**
 * What is chosen. A bare alias (`opus`, as stored before versions were
 * offered) is that family's newest, which is what the engine resolves it to.
 */
const selected = computed(
  () =>
    props.models.find((m) => m.id === props.modelValue) ??
    latest.value.find((m) => m.family === props.modelValue),
)
const inMore = computed(() => !!selected.value && older.value.includes(selected.value))
const modelName = computed(() => selected.value?.label ?? (props.modelValue ? modelLabel(props.modelValue) : ''))

function pick(m: EngineModel): void {
  emit('update:modelValue', m.id)
  close()
}

/* ── effort ───────────────────────────────────────────────────────────── */

const index = computed(() => Math.max(0, props.efforts.findIndex((o) => o.id === props.effort)))
const current = computed(() => props.efforts[index.value])
const last = computed(() => Math.max(1, props.efforts.length - 1))
/** Percent along the rail, a stop at either end. */
const pos = (i: number): number => (i / last.value) * 100

function set(i: number): void {
  const o = props.efforts[Math.min(props.efforts.length - 1, Math.max(0, i))]
  if (o && !o.disabled && o.id !== props.effort) emit('update:effort', o.id)
}

function fromPointer(ev: PointerEvent): void {
  const rail = track.value?.firstElementChild as HTMLElement | null
  if (!rail) return
  // Measured against the rail, not the track: the end stops sit inside the
  // track's padding, where the thumb has room to be fully drawn.
  const r = rail.getBoundingClientRect()
  const t = (ev.clientX - r.left) / Math.max(1, r.width)
  set(Math.round(Math.min(1, Math.max(0, t)) * last.value))
}
function onDown(ev: PointerEvent): void {
  ;(ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId)
  fromPointer(ev)
}
function onMove(ev: PointerEvent): void {
  if ((ev.currentTarget as HTMLElement).hasPointerCapture(ev.pointerId)) fromPointer(ev)
}
function onTrackKey(ev: KeyboardEvent): void {
  const step: Record<string, number> = {
    ArrowLeft: -1, ArrowDown: -1, PageDown: -1,
    ArrowRight: 1, ArrowUp: 1, PageUp: 1,
  }
  if (ev.key in step) set(index.value + step[ev.key]!)
  else if (ev.key === 'Home') set(0)
  else if (ev.key === 'End') set(last.value)
  else if (ev.key === 'Enter') close()
  else return
  ev.preventDefault()
}

/* ── open and close, the same rules as Picker ─────────────────────────── */

function close(): void {
  open.value = false
  trigger.value?.focus()
}
function onDocDown(ev: MouseEvent): void {
  if (!root.value?.contains(ev.target as Node)) open.value = false
}
function onKey(ev: KeyboardEvent): void {
  if (ev.key === 'Escape') {
    if (more.value) more.value = false
    else close()
    return
  }
  const n = Number(ev.key)
  const m = Number.isInteger(n) && n >= 1 ? latest.value[n - 1] : undefined
  if (m && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
    ev.preventDefault()
    pick(m)
  }
}
watch(open, (isOpen) => {
  more.value = false
  if (isOpen) {
    document.addEventListener('mousedown', onDocDown)
    document.addEventListener('keydown', onKey)
    // Straight onto the dial, so the arrows move effort without a click;
    // the digits pick a model from anywhere in the menu.
    void nextTick(() => track.value?.focus({ preventScroll: true }))
  } else {
    document.removeEventListener('mousedown', onDocDown)
    document.removeEventListener('keydown', onKey)
  }
})
onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocDown)
  document.removeEventListener('keydown', onKey)
})
</script>

<template>
  <div ref="root" class="picker">
    <button
      ref="trigger"
      class="trigger"
      :class="{ open }"
      aria-haspopup="dialog"
      :aria-expanded="open"
      :title="`${modelName}, effort ${current?.label ?? ''}`"
      @click="open = !open"
    >
      <span class="val">{{ modelName }}</span>
      <span v-if="current" class="eff">{{ current.label }}</span>
      <ChevronDown class="chev" />
    </button>

    <!-- Upward: the composer sits at the foot of the window. -->
    <div v-if="open" class="menu" role="dialog" aria-label="Model and effort">
      <ul class="models" role="menu" aria-label="Model">
        <li v-for="(m, i) in latest" :key="m.id">
          <button class="item" :class="{ on: m === selected }" role="menuitemradio" :aria-checked="m === selected" @click="pick(m)" @mouseenter="more = false">
            <span class="name">{{ m.label }}</span>
            <Check v-if="m === selected" class="tick" />
            <span v-else class="key">{{ i + 1 }}</span>
          </button>
        </li>

        <li v-if="older.length" class="sub">
          <button
            class="item"
            :class="{ on: inMore, hot: more }"
            aria-haspopup="menu"
            :aria-expanded="more"
            @click="more = !more"
            @mouseenter="more = true"
          >
            <span class="name">More models</span>
            <!-- Chosen from down there, the choice still shows up here: a tick
                 on a closed submenu is otherwise a tick nobody can see. -->
            <span v-if="inMore" class="current">{{ selected?.label }}</span>
            <ChevronRight class="chev-r" />
          </button>

          <ul v-if="more" class="menu side" role="menu">
            <li v-for="m in older" :key="m.id">
              <button class="item" :class="{ on: m === selected }" role="menuitemradio" :aria-checked="m === selected" @click="pick(m)">
                <span class="name">{{ m.label }}</span>
                <Check v-if="m === selected" class="tick" />
              </button>
            </li>
          </ul>
        </li>
      </ul>

      <div class="rule" />

      <div class="effort" @mouseenter="more = false">
        <div class="head">
          <span class="lbl">Effort</span>
          <span class="val">{{ current?.label }}</span>
        </div>

        <div
          ref="track"
          class="track"
          role="slider"
          tabindex="0"
          aria-label="Effort"
          :aria-valuemin="0"
          :aria-valuemax="last"
          :aria-valuenow="index"
          :aria-valuetext="current?.label"
          @pointerdown="onDown"
          @pointermove="onMove"
          @keydown="onTrackKey"
        >
          <div class="rail">
            <div class="fill" :style="{ width: `calc(${pos(index)}% + 2 * var(--pad))` }" />
            <span
              v-for="(o, i) in efforts"
              v-show="i !== index"
              :key="o.id"
              class="dot"
              :style="{ left: `${pos(i)}%` }"
            />
            <span class="thumb" :style="{ left: `${pos(index)}%` }" />
          </div>
        </div>

        <div class="ends">
          <span>Faster</span>
          <span>Smarter</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.picker { position: relative; }

.trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 6px 0 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--inset, var(--bg));
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
}
.trigger:hover, .trigger.open { color: var(--text); border-color: var(--line-strong); background: var(--hover); }
.val { color: var(--text); font-weight: 550; }
.eff { color: var(--text-dim); }
.chev { width: 11px; height: 11px; color: var(--text-dim); }

.menu {
  position: absolute;
  left: 0;
  bottom: calc(100% + 5px);
  z-index: 60;
  margin: 0;
  padding: 4px;
  width: 232px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--panel-raised);
  box-shadow: var(--shadow-sm);
}
.models, .menu.side { list-style: none; margin: 0; }
.models { padding: 0; }

/* Beside its row, bottoms aligned: the parent opens upward, so this one grows
   upward too instead of running off the foot of the window. */
.sub { position: relative; }
.menu.side {
  left: calc(100% + 8px);
  bottom: -5px;
  width: max-content;
  min-width: 140px;
}

.item {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 5px 8px;
  border-radius: 5px;
  text-align: left;
  font-size: var(--fs-xs);
  color: var(--text-muted);
}
.item.on { color: var(--text); }
.item.hot { background: var(--hover); color: var(--text); }
.name { flex: none; }

/* The right edge is one column: a tick for what is chosen, the digit that
   chooses everything else. */
.tick, .key, .chev-r { margin-left: auto; }
/* Two classes deep, to outrank the global `.menu button .lucide` tint. */
.item .tick { width: 13px; height: 13px; flex: none; color: var(--accent); }
.key {
  padding-left: 18px;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--text-dim);
}
.current { margin-left: auto; padding-left: 18px; font-size: 11px; color: var(--text-dim); }
.current + .chev-r { margin-left: 0; }
.chev-r { width: 12px; height: 12px; flex: none; }
.item .chev-r { color: var(--text-dim); }

/* Wall to wall, through the menu's 4px padding, as every menu's rules run. */
.rule { height: 1px; margin: 4px -4px; background: var(--line); }

/* ── the effort dial, inside the same sheet ── */

.effort { padding: 6px 8px 6px; }

/* Lined up with the model rows above: label where their names start, value
   where their ticks end. */
.head {
  display: flex;
  align-items: baseline;
  font-size: var(--fs-xs);
}
.head .lbl { color: var(--text-muted); }
.head .val { margin-left: auto; font-weight: 600; }

/* The segmented control's well, with one thumb sliding along it. */
.track {
  /* Half the thumb plus its inset: at either end the thumb sits as far from
     the edge as from the top. */
  --pad: 12px;
  position: relative;
  height: 22px;
  margin-top: 8px;
  border: 1px solid var(--line-soft);
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
  overflow: hidden;
  cursor: pointer;
  touch-action: none;
}
.track:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }

.rail { position: absolute; inset: 0 var(--pad); }

.fill {
  position: absolute;
  inset: 0 auto 0 calc(-1 * var(--pad));
  border-radius: 0 5px 5px 0;
  background: var(--accent-soft);
  transition: width var(--dur-1) var(--ease-soft);
  pointer-events: none;
}

.dot {
  position: absolute;
  top: 50%;
  width: 3px;
  height: 3px;
  border-radius: 50%;
  background: var(--text-dim);
  opacity: 0.7;
  transform: translate(-50%, -50%);
  pointer-events: none;
}

.thumb {
  position: absolute;
  top: 3px;
  bottom: 3px;
  width: 18px;
  border-radius: 4px;
  /* The accent marks what is chosen, as the model tick does. */
  background: var(--accent);
  box-shadow: var(--shadow-xs);
  transform: translateX(-50%);
  transition: left var(--dur-1) var(--ease-soft);
  pointer-events: none;
}

.ends {
  display: flex;
  justify-content: space-between;
  margin-top: 5px;
  font-size: 10.5px;
  color: var(--text-dim);
}
</style>
