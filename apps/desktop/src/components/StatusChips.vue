<script setup lang="ts">
/**
 * The status in the status sheet: one chip per status in Settings' list, in
 * its ink, so a sixth simply starts the next line (a segmented control could
 * not wrap). The one picked again comes off, so a note can stand alone.
 * Chosen from four takes on 2026-12-16.
 */
import { markClass, markStatuses } from '../core/store.js'
import { markIcon } from './agent/mark.js'

const props = defineProps<{ modelValue: string | null }>()
const emit = defineEmits<{ 'update:modelValue': [v: string | null] }>()
/** The one picked again comes off: a note can stand alone. */
const pick = (id: string) => emit('update:modelValue', props.modelValue === id ? null : id)
</script>

<template>
  <div class="chips" role="radiogroup" aria-label="Status">
    <button
      v-for="s in markStatuses"
      :key="s.id"
      class="chip"
      role="radio"
      :aria-checked="modelValue === s.id"
      :class="[markClass(s.id), { on: modelValue === s.id }]"
      @click="pick(s.id)"
    >
      <component :is="markIcon(s.id)" class="ic" />{{ s.label }}
    </button>
  </div>
</template>

<style scoped>
/* One chip each, so a sixth simply starts the next line. */
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip {
  --k: var(--text-muted);
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 30px;
  padding: 0 12px 0 10px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--bg-sunken);
  font-size: var(--fs-sm);
  color: var(--text-muted);
}
.chip.tint { --k: var(--st); }
.chip:hover { color: var(--text); border-color: var(--line-strong); }
.chip .ic { width: 14px; height: 14px; color: var(--k); }
.chip.on {
  color: var(--text);
  border-color: color-mix(in srgb, var(--k) 70%, transparent);
  background: color-mix(in srgb, var(--k) 14%, transparent);
}
</style>
