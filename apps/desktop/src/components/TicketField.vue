<script lang="ts">
import type { TicketSummary } from '@cockpit/shared'

/** What the line shows of a ticket: one picked from the list, or the one a topic kept. */
export type FieldTicket = Pick<TicketSummary, 'key' | 'title' | 'status' | 'phase' | 'url'>
</script>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ChevronDown, Ticket, X } from '@lucide/vue'
import { trackerName } from '@cockpit/shared'
import type { TicketsStatus } from '@cockpit/shared'
import { client, state } from '../core/store.js'
import TicketConnect from './TicketConnect.vue'

/**
 * §5 — a topic's ticket, chosen from the project's tracker: in New topic,
 * where picking one also names the topic, and in Edit the topic, for the
 * ticket that came after.
 *
 * Drawn only where the project names a tracker, which the sheet asks first
 * (`tickets.status`): absent is invisible.
 */

const props = defineProps<{
  projectId: string
  /** The topic being edited: a ticket it has itself is not "taken". */
  topicId?: string
  /** What the cross says it does. */
  dropTitle: string
}>()
const ticket = defineModel<FieldTicket | null>({ required: true })
const status = defineModel<TicketsStatus>('status', { required: true })
const emit = defineEmits<{ pick: [ticket: TicketSummary] }>()

const isOpen = ref(false)
const q = ref('')
const rows = ref<TicketSummary[]>([])
const loading = ref(false)
const error = ref('')
/** The connect form under the line, for a tracker this machine has no way into yet. */
const connecting = ref(false)
const root = ref<HTMLElement | null>(null)
const field = ref<HTMLInputElement | null>(null)
const line = ref<HTMLElement | null>(null)
const list = ref<HTMLElement | null>(null)

/**
 * Over the sheet rather than in it: Edit the topic is short, and its footer
 * cut the list after two rows. Under the line, or above it where the window
 * ends first.
 */
const LIST_MAX = 280
const at = ref<Record<string, string>>({})
function place() {
  const r = line.value?.getBoundingClientRect()
  if (!r) return
  const below = window.innerHeight - r.bottom - 12
  const up = below < LIST_MAX && r.top > below
  at.value = {
    left: r.left + 'px',
    width: r.width + 'px',
    maxHeight: Math.min(LIST_MAX, up ? r.top - 12 : below) + 'px',
    ...(up ? { bottom: window.innerHeight - r.top + 4 + 'px' } : { top: r.bottom + 4 + 'px' }),
  }
}
/** Opened with the sheet itself, which is still rising: measured again once it is still. */
function onSettled() {
  if (isOpen.value) place()
}
/** Outside the sheet, so its Escape never sees this one. Focus goes back in for the next. */
function onEsc() {
  close()
  root.value?.querySelector('button')?.focus()
}
/** The line moved from under it. The list's own scroll is not that. */
function onScroll(e: Event) {
  if (isOpen.value && !list.value?.contains(e.target as Node)) close()
}

let token = 0
async function search() {
  if (!status.value.connected) return
  const mine = ++token
  loading.value = true
  const r = await client
    .call('tickets.search', { projectId: props.projectId, q: q.value })
    .catch((e: Error) => ({ tickets: [] as TicketSummary[], error: e.message }))
  // A slower earlier search must not overwrite a newer answer.
  if (mine !== token) return
  rows.value = r.tickets
  error.value = r.error ?? ''
  loading.value = false
}

let debounce: ReturnType<typeof setTimeout> | null = null
watch(q, () => {
  if (debounce) clearTimeout(debounce)
  debounce = setTimeout(() => void search(), 250)
})

async function toggle() {
  if (!status.value.connected) {
    connecting.value = !connecting.value
    return
  }
  isOpen.value = !isOpen.value
  if (!isOpen.value) return
  q.value = ''
  place()
  void search()
  await nextTick()
  field.value?.focus()
}

function close() {
  isOpen.value = false
}

/** An open topic of this project already has it: that topic is where its work is. */
function takenBy(key: string): string | null {
  const t = state.topics.find(
    (f) => f.projectId === props.projectId && f.id !== props.topicId && f.state !== 'closed' && f.ticket?.key === key,
  )
  return t?.name ?? null
}

function pick(t: TicketSummary) {
  ticket.value = t
  close()
  emit('pick', t)
}

async function onConnected(s: TicketsStatus) {
  status.value = s
  connecting.value = false
  await nextTick()
  await toggle()
}

function onDown(e: MouseEvent) {
  const t = e.target as Node
  if (!root.value?.contains(t) && !list.value?.contains(t)) close()
}
onMounted(() => {
  document.addEventListener('mousedown', onDown)
  document.addEventListener('scroll', onScroll, true)
  document.addEventListener('animationend', onSettled)
  window.addEventListener('resize', close)
})
onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDown)
  document.removeEventListener('scroll', onScroll, true)
  document.removeEventListener('animationend', onSettled)
  window.removeEventListener('resize', close)
  if (debounce) clearTimeout(debounce)
})

defineExpose({ isOpen, toggle, close, connect: () => (connecting.value = true) })
</script>

<template>
  <div class="field">
    <span class="lbl">Ticket <span class="dim">optional</span></span>
    <div ref="line" class="bline">
      <div ref="root" class="bpick">
        <button class="bseg" :class="{ on: isOpen || connecting, blank: !ticket }" @click="toggle">
          <Ticket class="sm" />
          <template v-if="ticket">
            <code class="mono tkey">{{ ticket.key }}</code>
            <span class="nm tname">{{ ticket.title }}</span>
            <span class="bnote" :class="ticket.phase">{{ ticket.status }}</span>
          </template>
          <span v-else class="bname">{{ status.connected ? 'Choose a ticket…' : 'Connect ' + trackerName(status.provider) + '…' }}</span>
          <ChevronDown class="ch" />
        </button>
        <button v-if="ticket" class="icon-btn tdrop" :title="dropTitle" @click="ticket = null">
          <X class="sm" />
        </button>
      </div>
    </div>
    <Teleport to="body">
      <div v-if="isOpen" ref="list" class="menu bmenu" :style="at" @keydown.esc.stop="onEsc">
        <input
          ref="field"
          v-model="q"
          class="find"
          type="text"
          spellcheck="false"
          autocomplete="off"
          placeholder="Find a ticket, or its key…"
        >
        <div class="rows">
          <p v-if="error" class="bhint bad">{{ error }}</p>
          <p v-else-if="loading && !rows.length" class="bhint">Asking {{ trackerName(status.provider) }}…</p>
          <template v-else>
            <button
              v-for="t in rows"
              :key="t.key"
              :class="{ sel: t.key === ticket?.key }"
              :disabled="!!takenBy(t.key)"
              :title="takenBy(t.key) ? 'Already the topic \u201c' + takenBy(t.key) + '\u201d' : [t.type, t.assignee ?? 'unassigned'].filter(Boolean).join(', ')"
              @click="pick(t)"
            >
              <code class="mono tkey">{{ t.key }}</code>
              <span class="nm">{{ t.title }}</span>
              <span v-if="takenBy(t.key)" class="bnote">has a topic</span>
              <span v-else class="bnote" :class="t.phase">{{ t.status }}</span>
            </button>
            <p v-if="!rows.length" class="bhint">
              {{ q.trim() ? 'Nothing matches.' : status.provider === 'trello' ? 'No open ticket on this board.' : 'No open ticket of yours.' }}
            </p>
          </template>
        </div>
      </div>
    </Teleport>
    <TicketConnect v-if="connecting && !status.connected" :project-id="projectId" :status="status" @connected="onConnected" />
  </div>
</template>

<style scoped>
/* TopicDialog's branch line and its list, to the pixel: the two lines sit one
   above the other there. The key stands where the branch name does, and the
   status is ink only once the ticket is under way. */
.field { display: flex; flex-direction: column; gap: 7px; min-width: 0; }
.lbl { font-size: var(--fs-xs); color: var(--text-muted); }
.dim { color: var(--text-dim); }
.bline {
  position: relative;
  display: flex;
  align-items: stretch;
  min-height: 38px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
  transition: border-color var(--dur-1) var(--ease-soft), box-shadow var(--dur-1) var(--ease-soft);
}
.bline:hover { border-color: var(--line-strong); }
.bline:has(.on) { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.bpick { flex: 1; min-width: 0; display: flex; }
.bseg {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 12px;
  border-radius: calc(var(--radius-sm) - 1px);
  font-size: var(--fs-sm);
  text-align: left;
  transition: background var(--dur-1) var(--ease-soft);
}
.bseg:hover, .bseg.on { background: var(--hover); }
.bseg .lucide { flex: none; color: var(--text-dim); }
.bseg .ch { width: 12px; height: 12px; opacity: 0.6; }
.bname { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-dim); }

.bmenu {
  position: fixed;
  z-index: 70;
  padding: 6px;
  animation: pop var(--dur-1) var(--ease-soft);
  transform-origin: top;
}
@keyframes pop {
  from { opacity: 0; transform: translateY(-3px) scale(0.99); }
  to { opacity: 1; transform: none; }
}
.find {
  flex: none;
  height: 30px;
  margin-bottom: 5px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: var(--panel);
  color: var(--text);
  font-size: var(--fs-sm);
  font-family: var(--font);
}
.find:focus { outline: none; border-color: var(--focus-ring); }
.find::placeholder { color: var(--text-dim); }
.rows { flex: 1; min-height: 0; overflow-x: hidden; overflow-y: auto; display: flex; flex-direction: column; gap: 1px; }
.rows > button { flex: none; width: 100%; min-width: 0; height: 26px; }
.rows > button:disabled { opacity: 0.45; cursor: default; }
.rows > button.sel { color: var(--text); background: var(--hover); }
.nm { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bnote {
  flex: 0 1 auto;
  min-width: 48px;
  max-width: 50%;
  margin-left: auto;
  padding-left: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  text-align: right;
  color: var(--text-dim);
}
.bhint { margin: 0; padding: 10px 9px; font-size: var(--fs-xs); color: var(--text-dim); }
.bhint.bad { color: var(--danger); }
.tkey { flex: none; font-size: var(--fs-xs); color: var(--text-muted); }
.tname { color: var(--text); }
.bnote.doing { color: var(--accent); }
.bnote.done { color: var(--ok); }
.tdrop { flex: none; align-self: center; margin-right: 5px; }
</style>
