<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref } from 'vue'
import { Check } from '@lucide/vue'

/**
 * One feature switch (features.ts) in the project sheet's table. The project
 * row has two answers, On and Off. A repository row has a third, first and
 * the default: the project's, named with what it currently is, so a cell
 * never reads as unanswered.
 *
 * The word is what the repository ends up with. Its own choice is drawn in
 * full ink with a dot; following the project, in the dim ink of a default.
 */

const props = withDefaults(
  defineProps<{
    /** Undefined follows the project; only a repository row has that. */
    modelValue: boolean | undefined
    /** The project's answer, which `undefined` resolves to. */
    inherited?: boolean
    /** A repository row: offers "the project's" as a choice. */
    follows?: boolean
    /** Why it cannot be on here; the cell then reads Off and does not open. */
    blocked?: string
    label: string
  }>(),
  { inherited: true, follows: false, blocked: '' },
)
const emit = defineEmits<{ 'update:modelValue': [value: boolean | undefined] }>()

const open = ref(false)
const btn = ref<HTMLButtonElement | null>(null)
const menu = ref<HTMLElement | null>(null)
const at = ref({ top: 0, left: 0 })

const shown = () => (props.blocked ? false : (props.modelValue ?? props.inherited))
const own = () => !props.blocked && props.follows && props.modelValue !== undefined

async function toggle() {
  if (props.blocked) return
  open.value = !open.value
  if (!open.value) return
  const r = btn.value!.getBoundingClientRect()
  at.value = { top: r.bottom + 4, left: r.left }
  await nextTick()
  // Kept inside the window: the last column sits near the sheet's right edge.
  const w = menu.value?.offsetWidth ?? 0
  if (at.value.left + w > window.innerWidth - 8) at.value = { ...at.value, left: Math.max(8, r.right - w) }
}

function pick(v: boolean | undefined) {
  open.value = false
  emit('update:modelValue', v)
}

function onDown(e: MouseEvent) {
  if (!open.value) return
  const t = e.target as Node
  if (btn.value?.contains(t) || menu.value?.contains(t)) return
  open.value = false
}
function onKey(e: KeyboardEvent) {
  if (open.value && e.key === 'Escape') {
    e.stopPropagation()
    open.value = false
  }
}
document.addEventListener('mousedown', onDown)
window.addEventListener('keydown', onKey, true)
onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDown)
  window.removeEventListener('keydown', onKey, true)
})
</script>

<template>
  <button
    ref="btn"
    class="fs"
    :class="{ own: own(), off: !shown(), follow: follows && !own(), blocked: !!blocked, on: open }"
    :title="blocked || (follows && !own() ? label + ': as the project' : label)"
    :aria-label="label + ': ' + (shown() ? 'on' : 'off')"
    :disabled="!!blocked"
    @click="toggle"
  >
    <span v-if="own()" class="dot" />{{ shown() ? 'On' : 'Off' }}
  </button>
  <Teleport to="body">
    <div v-if="open" ref="menu" class="menu fsmenu" :style="{ top: at.top + 'px', left: at.left + 'px' }">
      <button v-if="follows" @click="pick(undefined)">
        <Check :style="{ visibility: modelValue === undefined ? 'visible' : 'hidden' }" />
        As the project<span class="kb">{{ inherited ? 'On' : 'Off' }}</span>
      </button>
      <button @click="pick(true)">
        <Check :style="{ visibility: modelValue === true ? 'visible' : 'hidden' }" />On
      </button>
      <button @click="pick(false)">
        <Check :style="{ visibility: modelValue === false ? 'visible' : 'hidden' }" />Off
      </button>
    </div>
  </Teleport>
</template>

<style scoped>
.fs {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 46px;
  height: 24px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--line);
  font-size: var(--fs-sm);
  color: var(--text);
}
.fs:hover:not(:disabled),
.fs.on { background: var(--hover); }
.fs.off { color: var(--text-muted); }
/* Following the project: the ink of a default, and no border of its own. */
.fs.follow { color: var(--text-dim); border-color: transparent; }
.fs.follow:hover { border-color: var(--line); }
.fs.blocked { color: var(--text-dim); border-color: transparent; opacity: 0.55; cursor: default; }
.dot { width: 5px; height: 5px; border-radius: 50%; background: currentColor; flex: none; }
</style>

<style>
/* Over the sheet, which clips what leaves it. */
.menu.fsmenu { position: fixed; z-index: 1000; min-width: 170px; }
</style>
