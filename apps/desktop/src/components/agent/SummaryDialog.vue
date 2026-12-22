<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ChevronLeft, ChevronRight, Copy, FoldVertical } from '@lucide/vue'
import type { ConversationCompaction } from '@cockpit/shared'
import DialogShell from '../DialogShell.vue'
import AgentMarkdown from './AgentMarkdown.vue'
import { client, state, toast } from '../../core/store.js'

/**
 * §6 — what the agent remembers of a conversation that was compacted: the
 * summary it restarted from, as it reads it. Opened from the context meter (the
 * one in use) or from the "Compacted" line in the thread (that one).
 */

const target = computed(() => state.summaryOf)
const all = ref<ConversationCompaction[] | null>(null)
const i = ref(0)
const one = computed(() => all.value?.[i.value] ?? null)

watch(
  target,
  async (t) => {
    all.value = null
    if (!t) return
    const list = await client.call('agent.compactions', { sessionId: t.sessionId }).catch(() => [])
    if (state.summaryOf !== t) return
    const current = list.findIndex((c) => c.current)
    let pick = current >= 0 ? current : list.length - 1
    // The line in the thread and the engine's own record are written seconds apart.
    if (t.at) {
      const gap = (c: ConversationCompaction) => Math.abs(c.at - t.at!)
      list.forEach((c, n) => {
        if (gap(c) < gap(list[pick]!)) pick = n
      })
    }
    i.value = Math.max(0, pick)
    all.value = list
  },
  { immediate: true },
)

const when = computed(() =>
  one.value ? new Date(one.value.at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '',
)

async function copy(): Promise<void> {
  if (!one.value) return
  await navigator.clipboard.writeText(one.value.text)
  toast('ok', 'Summary copied')
}
</script>

<template>
  <DialogShell v-if="target" title="Summary" :width="760" :height="640" @close="state.summaryOf = null">
    <template #lead><FoldVertical class="sm lead" /></template>
    <p v-if="!all" class="none">Reading…</p>
    <p v-else-if="!one" class="none">The engine no longer has this summary.</p>
    <template v-else>
      <div class="bar">
        <span class="say" title="Only what the agent reads changed. The thread keeps every message.">
          {{ one.current ? 'The agent works from this, and what was said since' : 'Replaced by a later summary, or undone' }}
        </span>
        <span class="when">{{ when }}</span>
        <span v-if="all.length > 1" class="step">
          <button class="icon" title="Earlier summary" :disabled="i === 0" @click="i--"><ChevronLeft class="sm" /></button>
          {{ i + 1 }} of {{ all.length }}
          <button class="icon" title="Later summary" :disabled="i === all.length - 1" @click="i++"><ChevronRight class="sm" /></button>
        </span>
        <button class="icon" title="Copy" @click="copy"><Copy class="sm" /></button>
      </div>
      <AgentMarkdown :key="i" :text="one.text" />
    </template>
  </DialogShell>
</template>

<style scoped>
.lead { flex: none; color: var(--accent); }
.when { flex: none; font-size: var(--fs-sm); color: var(--text-dim); font-variant-numeric: tabular-nums; }
.step { display: inline-flex; align-items: center; gap: 2px; font-size: var(--fs-xs); color: var(--text-dim); font-variant-numeric: tabular-nums; white-space: nowrap; }
.icon {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: var(--radius-sm);
  color: var(--text-dim);
}
.icon:hover:not(:disabled) { color: var(--text); background: var(--hover); }
.icon:disabled { opacity: 0.35; }
.bar { display: flex; align-items: center; gap: 10px; margin: -6px 0 12px; padding-bottom: 10px; border-bottom: 1px solid var(--line-soft); }
.say { flex: 1; min-width: 0; font-size: var(--fs-sm); color: var(--text-muted); }
.none { font-size: var(--fs-sm); color: var(--text-dim); }
</style>
