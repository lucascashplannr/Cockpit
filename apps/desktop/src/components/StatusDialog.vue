<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { ListChecks } from '@lucide/vue'
import { MARK_COLORS, MARK_ICONS } from '@cockpit/shared'
import type { MarkColor, MarkIcon, MarkStatus } from '@cockpit/shared'
import DialogShell from './DialogShell.vue'
import { MARK_ICON_COMPONENTS } from './agent/mark.js'

/**
 * One status, made or changed: its name, its icon, its ink. Opened from
 * Settings › Statuses, over it. Nothing is kept until Add or Save; the list
 * itself saves as it changes, like the rest of Settings.
 */

const props = defineProps<{
  /** The status to change; null makes a new one. */
  status: MarkStatus | null
  /** The inks the other statuses wear, so a new one starts on a free one. */
  taken: MarkColor[]
}>()
const emit = defineEmits<{ close: []; save: [MarkStatus] }>()

const INK: Record<MarkColor, string> = {
  dim: 'Quiet', accent: 'Accent', info: 'Blue', ok: 'Green', warn: 'Amber', danger: 'Red', agent: 'Violet',
}
const inkVar = (c: MarkColor) => (c === 'dim' ? 'var(--text-muted)' : 'var(--' + c + ')')

const name = ref(props.status?.label ?? '')
const icon = ref<MarkIcon>(props.status?.icon ?? 'flag')
const color = ref<MarkColor>(props.status?.color ?? MARK_COLORS.find((c) => c !== 'dim' && !props.taken.includes(c)) ?? 'dim')

const clean = computed(() => name.value.replace(/\s+/g, ' ').trim())
const dirty = computed(
  () => !props.status || clean.value !== props.status.label || icon.value !== props.status.icon || color.value !== props.status.color,
)
const canSave = computed(() => !!clean.value && dirty.value)

const nameEl = ref<HTMLInputElement | null>(null)
onMounted(async () => {
  await nextTick()
  nameEl.value?.focus()
  nameEl.value?.select()
})

function save(): void {
  if (!canSave.value) return
  emit('save', {
    id: props.status?.id ?? 's' + Date.now().toString(36),
    label: clean.value,
    icon: icon.value,
    color: color.value,
  })
}
</script>

<template>
  <Teleport to="body">
    <DialogShell :title="status ? status.label : 'New status'" @close="emit('close')">
      <template #lead><ListChecks class="sm gi" /></template>
      <div class="form">
        <div class="field">
          <label class="lbl" for="status-name">Name</label>
          <input
            id="status-name"
            ref="nameEl"
            v-model="name"
            class="input hero"
            maxlength="24"
            spellcheck="false"
            placeholder="Waiting on QA"
            @keydown.enter="save"
          />
        </div>

        <div class="field">
          <span class="lbl">Icon</span>
          <div class="well icons" role="radiogroup" aria-label="Icon">
            <button
              v-for="i in MARK_ICONS"
              :key="i"
              class="ib"
              role="radio"
              :aria-checked="icon === i"
              :class="{ on: icon === i }"
              :style="icon === i ? { color: inkVar(color) } : undefined"
              :title="i.replace(/-/g, ' ')"
              @click="icon = i"
            >
              <component :is="MARK_ICON_COMPONENTS[i]" class="sm" />
            </button>
          </div>
        </div>

        <div class="field">
          <span class="lbl">Colour</span>
          <div class="inks" role="radiogroup" aria-label="Colour">
            <button
              v-for="c in MARK_COLORS"
              :key="c"
              class="ink"
              role="radio"
              :aria-checked="color === c"
              :class="{ on: color === c }"
              :style="{ '--c': inkVar(c) }"
              :title="INK[c]"
              @click="color = c"
            />
          </div>
        </div>
      </div>

      <template #foot>
        <span class="grow" />
        <button class="btn ghost" @click="emit('close')">Cancel</button>
        <button class="btn primary" :disabled="!canSave" @click="save">{{ status ? 'Save' : 'Add' }}</button>
      </template>
    </DialogShell>
  </Teleport>
</template>

<style scoped>
/* TopicDialog's form, to the pixel. */
.gi { color: var(--text-dim); }
.grow { flex: 1; }
.form { display: flex; flex-direction: column; gap: 20px; padding: 2px 0 16px; }
.field { display: flex; flex-direction: column; gap: 7px; min-width: 0; }
.lbl { font-size: var(--fs-xs); color: var(--text-muted); }
.lbl[for] { cursor: text; }
.input.hero { padding: 10px 12px; font-size: var(--fs-md); font-weight: 520; letter-spacing: -0.005em; }
.input.hero::placeholder { font-weight: 400; }

/* The icons in the input's own well. */
.well {
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
  border: 1px solid var(--line);
}
.icons { display: grid; grid-template-columns: repeat(9, 1fr); gap: 2px; padding: 6px; }
.ib {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 32px;
  border-radius: var(--radius-sm);
  color: var(--text-dim);
}
.ib:hover { background: var(--hover); color: var(--text); }
.ib.on { background: var(--selected); box-shadow: inset 0 0 0 1px var(--line-strong); }

.inks { display: flex; gap: 10px; padding: 2px 3px; }
.ink {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: var(--c);
  box-shadow: 0 0 0 2px var(--overlay), 0 0 0 3px transparent;
}
.ink:hover { box-shadow: 0 0 0 2px var(--overlay), 0 0 0 3.5px var(--line-strong); }
.ink.on { box-shadow: 0 0 0 2px var(--overlay), 0 0 0 3.5px var(--c); }
</style>
