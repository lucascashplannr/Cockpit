<script setup lang="ts">
import { computed } from 'vue'
import { Zap } from '@lucide/vue'
import type { Declaration } from '@cockpit/shared'
import DialogShell from './DialogShell.vue'
import { client, guard, loadDeclarations, refreshCommands, state, toast } from '../core/store.js'

/**
 * §8 — what Start all starts: a selection over the project's servers, whatever
 * repository each is declared in. Not part of any server's own declaration, so
 * it is a sheet of its own, over the one of servers it is opened from
 * (DeclarationsDialog). Saves as you go.
 */
const props = defineProps<{ projectId: string }>()

const close = () => { state.declareStart = false }

const read = computed(() => (state.declarationsFor === props.projectId ? state.declarations : null))
const servers = computed(() => (read.value?.declarations ?? []).filter((x) => x.kind === 'server'))
const whereOf = (x: Declaration) => read.value?.scopes.find((s) => s.repo === x.repo)?.label ?? x.repo

/** On or off `start:`, the project's list, so every topic's. */
async function set(x: Declaration, wanted: boolean): Promise<void> {
  if (x.inStart === wanted) return
  // Ticked at once: the core re-reads the whole project before it answers.
  x.inStart = wanted
  const res = await guard(() =>
    client.call('declare.setStart', { projectId: props.projectId, name: x.name, inStart: wanted }),
  )
  if (!res?.ok) {
    x.inStart = !wanted
    if (res) toast('error', res.detail)
    return
  }
  await Promise.all([loadDeclarations(), refreshCommands()])
}
</script>

<template>
  <DialogShell title="Start all" :width="440" @close="close">
    <template #lead><Zap class="sm ti" /></template>
    <div v-if="servers.length">
      <div v-for="x in servers" :key="x.name" class="pick">
        <div class="txt">
          <span class="t">{{ x.name }}</span>
          <span class="d">{{ whereOf(x) }}</span>
        </div>
        <div class="seg" role="group" :aria-label="'Start all starts ' + x.name">
          <button :class="{ on: !x.inStart }" :aria-pressed="!x.inStart" @click="set(x, false)">Off</button>
          <button :class="{ on: x.inStart }" :aria-pressed="x.inStart" @click="set(x, true)">On</button>
        </div>
      </div>
    </div>
    <p v-else-if="read" class="none">No server declared yet.</p>
    <template #foot>
      <span class="grow" />
      <button class="btn ghost" @click="close">Done</button>
    </template>
  </DialogShell>
</template>

<style scoped>
.grow { flex: 1; }
.ti { flex: none; color: var(--text-dim); }
/* Settings' row: what it is, then the control (SettingsDialog). */
.pick {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 12px 0;
  border-bottom: 1px solid var(--line-overlay);
}
.pick:first-child { padding-top: 0; }
.pick:last-child { border-bottom: none; }
.pick > .seg { flex: none; }
.txt { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.t { font-size: var(--fs-sm); font-weight: 600; color: var(--text); }
.d { font-size: var(--fs-xs); line-height: 1.5; color: var(--text-dim); }
.none { margin: 0; padding: 12px 0; font-size: var(--fs-xs); color: var(--text-dim); text-align: center; }
</style>
