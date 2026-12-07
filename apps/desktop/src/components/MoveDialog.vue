<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Check, CircleAlert, FolderUp, LoaderCircle, Undo2 } from '@lucide/vue'
import type { MovedProject, MoveJob, MovePlan } from '@cockpit/shared'
import DialogShell from './DialogShell.vue'
import { bringBack, movedProjects, movePlan, moveRun, moveStatus, refreshProjects, savedServers, state } from '../core/store.js'

/**
 * §13 — this machine's projects, moved to a saved server: each is cloned
 * there with its unpushed work, memory and conversations, then leaves the
 * list here. Its folder stays on this disk, and Bring back undoes it.
 *
 * Copies TopicDialog's form: one list in a well, the facts at the end of
 * each row, the reasons in tooltips.
 */

const server = computed(() => savedServers().find((s) => s.id === state.moveServerId) ?? null)
const plans = ref<MovePlan[] | null>(null)
const picked = ref<string[]>([])
const job = ref<MoveJob | null>(null)
const moved = ref<MovedProject[]>([])
const error = ref('')
let timer: ReturnType<typeof setInterval> | null = null

const running = computed(() => !!job.value && !job.value.done)

watch(
  () => state.moveServerId,
  async (id) => {
    stopPolling()
    plans.value = null
    picked.value = []
    error.value = ''
    job.value = null
    if (!id) return
    const now = await moveStatus().catch(() => null)
    if (now && !now.done) {
      job.value = now
      poll()
    }
    moved.value = await movedProjects()
    const all = state.projects.map((p) => p.id)
    try {
      plans.value = all.length ? await movePlan(all) : []
      // Everything that can go is ticked: moving them all is the usual wish.
      picked.value = plans.value.filter((p) => !p.problems.length).map((p) => p.projectId)
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
      plans.value = []
    }
  },
  { immediate: true },
)

function poll() {
  stopPolling()
  timer = setInterval(async () => {
    const j = await moveStatus().catch(() => null)
    if (!j) return
    job.value = j
    if (j.done) {
      stopPolling()
      await refreshProjects()
      moved.value = await movedProjects()
    }
  }, 1000)
}

function stopPolling() {
  if (timer) clearInterval(timer)
  timer = null
}
onBeforeUnmount(stopPolling)

function close() {
  state.moveServerId = null
}

/** The facts of a row, short: what goes and how much. */
function summary(p: MovePlan): string {
  const parts = [p.repos.length + (p.repos.length === 1 ? ' repository' : ' repositories')]
  if (p.conversations) parts.push(p.conversations + (p.conversations === 1 ? ' conversation' : ' conversations'))
  return parts.join(' · ')
}

/** The rest, for the tooltip: what travels besides the clone. */
function detail(p: MovePlan): string {
  const lines = p.repos.map((r) => {
    const bits = [r.url ? 'cloned from ' + r.url : 'copied whole, it has no origin']
    if (r.unpushed) bits.push(r.unpushed + ' commits not on origin')
    if (r.changed) bits.push(r.changed + ' files not committed')
    return r.name + ': ' + bits.join(', ')
  })
  if (p.worktrees) lines.push(p.worktrees + ' topic checkouts')
  lines.push('Memory, docs and other files: ' + size(p.filesBytes))
  return lines.join('\n')
}

function size(n: number): string {
  if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + ' KB'
  return (n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + ' MB'
}

const canMove = computed(() => !!server.value && picked.value.length > 0 && !running.value)

async function start() {
  if (!server.value || !canMove.value) return
  error.value = ''
  const r = await moveRun(server.value.id, [...picked.value])
  if (typeof r === 'string') {
    error.value = r
    return
  }
  job.value = r
  poll()
}

async function back(m: MovedProject) {
  if (await bringBack(m)) {
    moved.value = await movedProjects()
    plans.value = await movePlan(state.projects.map((p) => p.id)).catch(() => plans.value)
  }
}
</script>

<template>
  <DialogShell v-if="state.moveServerId" :title="'Move to ' + (server?.name ?? 'a server')" :dismissible="!running" @close="close">
    <template #lead><FolderUp class="sm gi" /></template>

    <div class="form">
      <!-- Under way, or just done: each project's step, and what the server said. -->
      <div v-if="job" class="field">
        <span class="lbl">{{ job.done ? 'Moved' : 'Moving' }}</span>
        <div class="list">
          <div v-for="s in job.projects" :key="s.projectId" class="lrow col">
            <div class="line">
              <LoaderCircle v-if="!s.done" class="sm spin st" />
              <CircleAlert v-else-if="s.error" class="sm st bad" />
              <Check v-else class="sm st ok" />
              <span class="rname">{{ s.name }}</span>
              <span class="rplan" :class="{ bad: s.error }" :title="s.error ?? s.step">{{ s.error ?? s.step }}</span>
            </div>
            <ul v-if="s.report.length" class="report">
              <li v-for="(l, i) in s.report" :key="i">{{ l }}</li>
            </ul>
          </div>
        </div>
      </div>

      <div v-else class="field">
        <span class="lbl">Projects on this machine</span>
        <div v-if="plans === null" class="list pad"><span class="help"><LoaderCircle class="sm spin" /> Reading them…</span></div>
        <div v-else-if="plans.length" class="list">
          <div
            v-for="p in plans"
            :key="p.projectId"
            class="check lrow"
            :class="{ off: !picked.includes(p.projectId) }"
            :title="p.problems.length ? p.problems.join('\n') : detail(p)"
          >
            <label class="rpick">
              <input v-model="picked" type="checkbox" :value="p.projectId" :disabled="p.problems.length > 0" />
              <span class="rname">{{ p.name }}</span>
            </label>
            <span class="rplan" :class="{ held: p.problems.length }">
              <CircleAlert v-if="p.problems.length" />
              {{ p.problems.length ? p.problems[0] : summary(p) }}
            </span>
          </div>
        </div>
        <span v-else class="help">No project on this machine.</span>
      </div>

      <div v-if="moved.length && !running" class="field">
        <span class="lbl">Moved from here</span>
        <div class="list">
          <div v-for="m in moved" :key="m.root" class="check lrow">
            <span class="rname" :title="m.root">{{ m.name }}</span>
            <span class="rplan">{{ m.to }}</span>
            <button class="btn ghost sm-btn" title="Back in the list here. Its folder never left." @click="back(m)">
              <Undo2 class="sm" />Bring back
            </button>
          </div>
        </div>
      </div>

      <p v-if="error" class="help bad">{{ error }}</p>
    </div>

    <template #foot>
      <span class="grow" />
      <template v-if="job">
        <button class="btn primary" :disabled="running" @click="close">{{ running ? 'Moving…' : 'Done' }}</button>
      </template>
      <template v-else>
        <button class="btn ghost" @click="close">Cancel</button>
        <button
          class="btn primary"
          :disabled="!canMove"
          title="Cloned on the server with unpushed work, memory and conversations. It leaves this list; its folder stays here."
          @click="start"
        >
          {{ picked.length > 1 ? 'Move ' + picked.length + ' projects' : 'Move' }}
        </button>
      </template>
    </template>
  </DialogShell>
</template>

<style scoped>
.form { display: flex; flex-direction: column; gap: 20px; padding: 2px 0 16px; --well: var(--bg-sunken); --well-shadow: none; }
.field { display: flex; flex-direction: column; gap: 7px; min-width: 0; }
.lbl { font-size: var(--fs-xs); color: var(--text-muted); }
.help { display: inline-flex; align-items: center; gap: 6px; font-size: var(--fs-xs); color: var(--text-dim); }
.help.bad { color: var(--danger); margin: 0; }
.list {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--well);
  box-shadow: var(--well-shadow);
}
.list.pad { padding: 8px 12px; }
.check { display: flex; align-items: center; gap: 9px; font-size: var(--fs-sm); color: var(--text-muted); }
.lrow { padding: 0 12px; min-height: 36px; gap: 8px; transition: background var(--dur-1) var(--ease-soft); }
.lrow + .lrow { border-top: 1px solid var(--line-soft); }
.lrow:first-child { border-radius: calc(var(--radius-sm) - 1px) calc(var(--radius-sm) - 1px) 0 0; }
.lrow:last-child { border-radius: 0 0 calc(var(--radius-sm) - 1px) calc(var(--radius-sm) - 1px); }
.lrow:only-child { border-radius: calc(var(--radius-sm) - 1px); }
.check.lrow:hover { background: var(--hover); }
.lrow.col { display: flex; flex-direction: column; align-items: stretch; justify-content: center; padding: 8px 12px; gap: 6px; font-size: var(--fs-sm); }
.line { display: flex; align-items: center; gap: 8px; min-width: 0; }
.rpick { flex: 1; min-width: 0; display: flex; align-items: center; gap: 9px; align-self: stretch; }
.rname { flex: 1; min-width: 0; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; transition: color var(--dur-1) var(--ease-soft); }
.lrow.off .rname { color: var(--text-dim); }
.rplan {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 60%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-xs);
  color: var(--text-dim);
}
.rplan .lucide { width: 11px; height: 11px; flex: none; }
.rplan.held { color: var(--warn); }
.rplan.bad { color: var(--danger); }
.st { flex: none; color: var(--text-dim); }
.st.ok { color: var(--ok); }
.st.bad { color: var(--danger); }
.spin { color: var(--accent); }
.report { margin: 0; padding: 0 0 0 22px; display: flex; flex-direction: column; gap: 3px; font-size: var(--fs-xs); color: var(--text-muted); }
.report li { list-style: none; overflow-wrap: anywhere; }
.grow { flex: 1; }
.sm-btn { height: 24px; padding: 0 8px; font-size: var(--fs-xs); gap: 5px; }
</style>
