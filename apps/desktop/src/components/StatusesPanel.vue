<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { GripVertical, Plus, RotateCcw, SquarePen, Trash2 } from '@lucide/vue'
import { MARK_STATUSES_DEFAULT, MARK_STATUSES_MAX } from '@cockpit/shared'
import type { MarkColor, MarkStatus } from '@cockpit/shared'
import StatusDialog from './StatusDialog.vue'
import { MARK_ICON_COMPONENTS } from './agent/mark.js'
import { markStatuses, saveMarkStatuses, state } from '../core/store.js'

/**
 * Settings › Statuses: the list the status sheet offers on a conversation, a
 * topic or a repository. Each is a name, an icon and an ink, in the order
 * they are offered. One is made or changed in its own sheet (StatusDialog);
 * the list is kept as it changes, like every other section.
 *
 * Taking one out takes it off everything that had it (the core rewrites
 * them); a note beside it stays. When something has it, the row asks first.
 */

const draft = ref<MarkStatus[]>([])
watch(markStatuses, (v) => { draft.value = v.map((s) => ({ ...s })) }, { immediate: true })

/** The sheet over this section: a new status, or the one being changed. */
const editing = ref<{ status: MarkStatus | null } | null>(null)
/** The row asking before it goes. */
const asking = ref<string | null>(null)

/** How many conversations, topics and repositories wear each status now. */
const uses = computed(() => {
  const out: Record<string, number> = {}
  const add = (k: string | null | undefined) => { if (k) out[k] = (out[k] ?? 0) + 1 }
  for (const c of [...state.agents, ...state.keptAgents]) add(c.mark?.kind)
  for (const t of state.topics) add(t.mark?.kind)
  for (const w of state.workspaces) add(w.mark?.kind)
  return out
})

const inkVar = (c: MarkColor) => (c === 'dim' ? 'var(--text-muted)' : 'var(--' + c + ')')

const isDefault = computed(() => JSON.stringify(draft.value) === JSON.stringify(MARK_STATUSES_DEFAULT))

async function commit(): Promise<void> {
  await saveMarkStatuses(draft.value.map((s) => ({ ...s, label: s.label.trim() || 'Untitled' })))
}

function add(): void {
  if (draft.value.length < MARK_STATUSES_MAX) editing.value = { status: null }
}

function edit(s: MarkStatus): void {
  asking.value = null
  editing.value = { status: s }
}

/** From the sheet: a new one goes last, a changed one stays where it was. */
function onSave(next: MarkStatus): void {
  const i = draft.value.findIndex((x) => x.id === next.id)
  if (i >= 0) draft.value.splice(i, 1, next)
  else draft.value.push(next)
  editing.value = null
  void commit()
}

function remove(s: MarkStatus): void {
  if (uses.value[s.id] && asking.value !== s.id) {
    asking.value = s.id
    return
  }
  asking.value = null
  draft.value = draft.value.filter((x) => x.id !== s.id)
  void commit()
}

async function restore(): Promise<void> {
  draft.value = MARK_STATUSES_DEFAULT.map((s) => ({ ...s }))
  asking.value = null
  await commit()
}

/* ── order: drag a row by its grip ── */
const armed = ref<string | null>(null)
const dragging = ref<string | null>(null)
const over = ref<string | null>(null)

function onDragStart(e: DragEvent, s: MarkStatus): void {
  dragging.value = s.id
  e.dataTransfer?.setData('text/plain', s.id)
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
}
function onDragOver(e: DragEvent, s: MarkStatus): void {
  if (!dragging.value) return
  e.preventDefault()
  over.value = s.id
}
function onDrop(s: MarkStatus): void {
  const from = draft.value.findIndex((x) => x.id === dragging.value)
  const to = draft.value.findIndex((x) => x.id === s.id)
  endDrag()
  if (from < 0 || to < 0 || from === to) return
  const next = [...draft.value]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved!)
  draft.value = next
  void commit()
}
function endDrag(): void {
  dragging.value = null
  over.value = null
  armed.value = null
}
</script>

<template>
  <div class="st">
    <div class="head-row">
      <p class="d">Offered on conversations, topics and repositories, in this order.</p>
      <button v-if="!isDefault" class="link" title="Brainstorm, To review, On hold, Done" @click="restore">
        <RotateCcw class="xs" />Defaults
      </button>
    </div>

    <div v-if="draft.length" class="list">
      <div
        v-for="s in draft"
        :key="s.id"
        class="srow"
        :class="{ drag: dragging === s.id, over: over === s.id && dragging !== s.id }"
        :draggable="armed === s.id"
        @dragstart="onDragStart($event, s)"
        @dragover="onDragOver($event, s)"
        @dragleave="over === s.id && (over = null)"
        @drop.prevent="onDrop(s)"
        @dragend="endDrag"
      >
        <div class="line" @click="asking !== s.id && edit(s)">
          <span class="grip" title="Drag to reorder" @click.stop @mousedown="armed = s.id" @mouseup="armed = null">
            <GripVertical class="sm" />
          </span>
          <span class="look" :style="{ color: inkVar(s.color) }"><component :is="MARK_ICON_COMPONENTS[s.icon]" class="sm" /></span>
          <template v-if="asking === s.id">
            <span class="ask">Comes off {{ uses[s.id] }} {{ uses[s.id] === 1 ? 'place' : 'places' }}. Notes stay.</span>
            <button class="btn ghost sm-btn" @click.stop="asking = null">Keep</button>
            <button class="btn danger sm-btn" @click.stop="remove(s)">Remove</button>
          </template>
          <template v-else>
            <span class="name">{{ s.label }}</span>
            <span v-if="uses[s.id]" class="n" :title="'On ' + uses[s.id] + ' now'">{{ uses[s.id] }}</span>
            <button class="icon-btn" title="Edit" @click.stop="edit(s)"><SquarePen class="sm" /></button>
            <button class="icon-btn bad" title="Remove" @click.stop="remove(s)"><Trash2 class="sm" /></button>
          </template>
        </div>
      </div>
    </div>
    <p v-else class="d none">None: a note can still be left on its own.</p>

    <div>
      <button class="btn" :disabled="draft.length >= MARK_STATUSES_MAX" :title="draft.length >= MARK_STATUSES_MAX ? 'At most ' + MARK_STATUSES_MAX : ''" @click="add">
        <Plus />Add a status
      </button>
    </div>

    <StatusDialog
      v-if="editing"
      :status="editing.status"
      :taken="draft.filter((x) => x.id !== editing!.status?.id).map((x) => x.color)"
      @close="editing = null"
      @save="onSave"
    />
  </div>
</template>

<style scoped>
.st { display: flex; flex-direction: column; gap: 14px; padding-bottom: 14px; }
.head-row { display: flex; align-items: center; gap: 12px; }
.d { flex: 1; margin: 0; font-size: var(--fs-xs); line-height: 1.5; color: var(--text-dim); }
.none { padding: 4px 0; }
.link { flex: none; display: inline-flex; align-items: center; gap: 5px; font-size: var(--fs-xs); color: var(--text-muted); }
.link:hover { color: var(--text); }
.xs { width: 12px; height: 12px; }

/* The statuses, in the Skills section's sunken well. */
.list {
  display: flex;
  flex-direction: column;
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
  border: 1px solid var(--line-soft);
}
.srow + .srow { border-top: 1px solid var(--line-soft); }
.srow.drag { opacity: 0.4; }
.srow.over { box-shadow: inset 0 2px 0 var(--accent); }
.line { display: flex; align-items: center; gap: 6px; height: 40px; padding: 0 6px 0 4px; }
.grip { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 26px; color: var(--text-dim); opacity: 0.5; cursor: grab; }
.srow:hover .grip { opacity: 1; }
.line { cursor: default; }
.line:hover { background: var(--hover); }
.look { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; }
.name {
  flex: 1;
  min-width: 0;
  padding: 0 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-sm);
  color: var(--text);
}
.n { flex: none; min-width: 18px; font-size: 11px; text-align: right; color: var(--text-dim); font-variant-numeric: tabular-nums; }
.icon-btn.bad:hover { color: var(--danger); }
.ask { flex: 1; min-width: 0; padding-left: 8px; font-size: var(--fs-sm); color: var(--text-muted); }
.sm-btn { height: 26px; }

</style>
