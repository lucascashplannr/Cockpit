<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import type { TicketPlace, TicketPlaces, TrackerChoice, TrackerProvider } from '@cockpit/shared'
import { trackerName } from '@cockpit/shared'
import { Check, ChevronDown, Plus } from '@lucide/vue'
import { connectTrackerAccount, loadTicketPlaces } from '../core/store.js'

/**
 * §5 — where a project's tickets come from, picked rather than typed: the
 * Trello boards and Jira projects the accounts on this machine can reach,
 * then None, then a way to connect a tracker that has no account yet. Lucas,
 * 2026-12-08: "configure on project level which board". The choice is a
 * draft until the project sheet's Save, like every other field there.
 */

const props = defineProps<{ modelValue: TrackerChoice | null; where: string }>()
const emit = defineEmits<{ 'update:modelValue': [v: TrackerChoice | null] }>()

const open = ref(false)
const loading = ref(false)
const q = ref('')
const root = ref<HTMLElement | null>(null)
const trigger = ref<HTMLElement | null>(null)
const field = ref<HTMLInputElement | null>(null)
const place = ref<Record<string, string>>({})

// Kept for the window's life: the trigger names the board from it, and a
// second sheet opened later should not start from "Reading…".
const got = known
async function read() {
  loading.value = !got.value
  got.value = (await loadTicketPlaces()) ?? got.value
  loading.value = false
}
onMounted(() => void read())

/** The board's short link, or the Jira site and key: what makes two choices the same one. */
function idOf(c: TrackerChoice | null): string {
  if (!c) return ''
  if (c.provider === 'trello') return 'trello:' + (/\/b\/([A-Za-z0-9]+)/.exec(c.board)?.[1] ?? c.board.trim())
  return 'jira:' + c.baseUrl.replace(/\/+$/, '').toLowerCase() + ':' + (c.project ?? '').toUpperCase()
}
const current = computed(() => idOf(props.modelValue))

/** The picked one by name; before the accounts answer, what its link says. */
const label = computed(() => {
  const c = props.modelValue
  if (!c) return null
  const hit = got.value?.places.find((p) => idOf(p.choice) === current.value)
  if (hit) return hit.name
  if (c.provider === 'jira') return c.project || c.baseUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '')
  const slug = /\/b\/[A-Za-z0-9]+\/([^/?#]+)/.exec(c.board)?.[1]
  return slug ? decodeURIComponent(slug).replace(/-/g, ' ') : c.board
})

const groups = computed(() => {
  const t = q.value.trim().toLowerCase()
  const out: { key: string; head: string; rows: TicketPlace[] }[] = []
  for (const p of got.value?.places ?? []) {
    if (t && !p.name.toLowerCase().includes(t) && !(p.choice.provider === 'jira' && (p.choice.project ?? '').toLowerCase().includes(t))) continue
    const key = p.choice.provider + ':' + p.account
    let g = out.find((x) => x.key === key)
    if (!g) out.push((g = { key, head: trackerName(p.choice.provider) + ' · ' + p.account, rows: [] }))
    g.rows.push(p)
  }
  return out
})
/** The one in cockpit.yaml when no account here reaches it: still shown, still checked. */
const stray = computed(() => !!props.modelValue && !!got.value && !got.value.places.some((p) => idOf(p.choice) === current.value))
/** What the stray row is: every project of a site, or a board no account here reaches. */
const strayNote = computed(() => {
  const c = props.modelValue
  if (c?.provider === 'jira' && !c.project) return 'Jira, every project'
  return trackerName(c?.provider) + ', not connected'
})
const missing = computed(() => (['trello', 'jira'] as TrackerProvider[]).filter((k) => got.value && !got.value.connected.includes(k)))
const many = computed(() => (got.value?.places.length ?? 0) > 8)

async function toggle() {
  open.value = !open.value
  if (!open.value) return
  q.value = ''
  if (trigger.value) {
    const r = trigger.value.getBoundingClientRect()
    const below = window.innerHeight - r.bottom - 12
    const up = below < 240
    place.value = {
      position: 'fixed',
      ...(up ? { bottom: window.innerHeight - r.top + 4 + 'px' } : { top: r.bottom + 4 + 'px' }),
      left: r.left + 'px',
      width: r.width + 'px',
      maxHeight: Math.max(180, Math.min(380, up ? r.top - 12 : below)) + 'px',
    }
  }
  // Asked again on every open: a board made a minute ago belongs in it.
  void read()
  await nextTick()
  field.value?.focus()
}

function pick(c: TrackerChoice | null) {
  emit('update:modelValue', c)
  open.value = false
}
function connect(k: TrackerProvider) {
  open.value = false
  connectTrackerAccount(k)
}

function onDown(e: MouseEvent) {
  if (root.value && !root.value.contains(e.target as Node)) open.value = false
}
/** Innermost layer first: the list closes before the sheet it is in. */
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape' && open.value) {
    e.stopImmediatePropagation()
    open.value = false
  }
}
function onMove(e: Event) {
  if (e.type === 'scroll' && root.value?.contains(e.target as Node)) return
  open.value = false
}
onMounted(() => {
  document.addEventListener('mousedown', onDown)
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('resize', onMove)
  document.addEventListener('scroll', onMove, true)
})
onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDown)
  window.removeEventListener('keydown', onKey, true)
  window.removeEventListener('resize', onMove)
  document.removeEventListener('scroll', onMove, true)
})
</script>

<script lang="ts">
import { ref as plainRef } from 'vue'
const known = plainRef<TicketPlaces | null>(null)
</script>

<template>
  <span ref="root" class="tp">
    <button ref="trigger" class="input pick" :class="{ on: open }" :title="where" @click="toggle">
      <span v-if="label" class="nm">{{ label }}</span>
      <span v-else class="nm none">None</span>
      <span v-if="modelValue" class="tag">{{ trackerName(modelValue.provider) }}</span>
      <ChevronDown class="chev" />
    </button>

    <div v-if="open" class="menu tmenu" :style="place">
      <input
        v-if="many"
        ref="field"
        v-model="q"
        class="find"
        type="text"
        spellcheck="false"
        autocomplete="off"
        placeholder="Find a board or project…"
      >
      <div class="rows">
        <p v-if="loading" class="hint">Reading your boards…</p>
        <template v-else>
          <button v-if="stray && modelValue" class="row" @click="pick(modelValue)">
            <Check />
            <span class="nm">{{ label }}</span>
            <span class="note">{{ strayNote }}</span>
          </button>
          <template v-for="g in groups" :key="g.key">
            <p class="head">{{ g.head }}</p>
            <button v-for="p in g.rows" :key="idOf(p.choice)" class="row" @click="pick(p.choice)">
              <Check :class="{ off: idOf(p.choice) !== current }" />
              <span class="nm">{{ p.name }}</span>
              <span v-if="p.choice.provider === 'jira'" class="note mono">{{ p.choice.project }}</span>
            </button>
          </template>
          <p v-if="q.trim() && !groups.length" class="hint">Nothing matches.</p>
          <p v-for="line in got?.problems ?? []" :key="line" class="hint warn">{{ line }}</p>
          <div class="rule" />
          <button class="row" @click="pick(null)">
            <Check :class="{ off: !!modelValue }" />
            <span class="nm">None</span>
          </button>
          <div class="rule" />
          <button v-for="k in missing" :key="k" class="row" @click="connect(k)">
            <Plus />
            <span class="nm">Connect {{ trackerName(k) }}…</span>
          </button>
        </template>
      </div>
    </div>
  </span>
</template>

<style scoped>
.tp { position: relative; display: block; min-width: 0; }
.pick {
  display: flex;
  align-items: center;
  gap: 8px;
  text-align: left;
  cursor: pointer;
}
.pick.on { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.pick .nm { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pick .none { color: var(--text-dim); }
.pick .tag { flex: none; font-size: var(--fs-xs); color: var(--text-dim); }
.pick .chev { flex: none; width: 14px; height: 14px; color: var(--text-dim); }

.tmenu {
  z-index: 80;
  padding: 6px;
  animation: pop var(--dur-1) var(--ease-soft);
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
.rows > .row { flex: none; width: 100%; min-width: 0; height: 28px; }
.rows .lucide.off { visibility: hidden; }
.head { margin: 6px 0 2px; padding: 0 9px; font-size: 11px; color: var(--text-dim); }
.head:first-child { margin-top: 2px; }
.nm { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.note { flex: none; margin-left: auto; padding-left: 12px; font-size: 11px; color: var(--text-dim); }
.hint { margin: 0; padding: 8px 9px; font-size: var(--fs-xs); color: var(--text-dim); white-space: normal; }
.hint.warn { color: var(--warn); }
.rows .rule { margin: 4px -6px; }
</style>
