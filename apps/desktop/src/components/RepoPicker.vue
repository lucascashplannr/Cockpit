<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { FolderGit2, Lock } from '@lucide/vue'
import type { HostedRepo } from '@cockpit/shared'
import { parseRemote } from '@cockpit/shared'
import { client, remoteCore, state } from '../core/store.js'

/**
 * A clone's Repository field, with the repositories the GitHub and Bitbucket
 * accounts in Settings › Accounts can see offered the way every list is in
 * this app: a menu under the field (BaseSelect's), open while it has the
 * caret. What is typed narrows it; arrows and Enter pick, as a click does.
 * An address typed or pasted by hand closes it and is cloned as typed.
 *
 * Under the field, one line names what it points at, and once a listed
 * repository is picked, whether it is cloned over SSH or HTTPS. That choice
 * is remembered: a server usually clones with its own SSH key, a Mac with
 * git's keychain over HTTPS.
 */

const props = defineProps<{ modelValue: string; id?: string; placeholder?: string }>()
const emit = defineEmits<{ 'update:modelValue': [string]; enter: [] }>()

const repos = ref<HostedRepo[] | null>(null)
const errors = ref<string[]>([])

onMounted(async () => {
  try {
    const r = await client.call('accounts.repos', {})
    repos.value = r.repos
    errors.value = r.errors
  } catch {
    // An older service has no list: the address is typed as before.
    repos.value = null
  }
})

const PROTO_KEY = 'cockpit.cloneProtocol'
const proto = ref<'ssh' | 'https'>((localStorage.getItem(PROTO_KEY) as 'ssh' | 'https' | null) ?? (remoteCore ? 'ssh' : 'https'))
watch(proto, (p) => {
  localStorage.setItem(PROTO_KEY, p)
  // The one already picked follows the switch.
  if (picked.value) emit('update:modelValue', addressOf(picked.value))
})
const addressOf = (r: HostedRepo) => (proto.value === 'ssh' && r.ssh ? r.ssh : r.https)

const typed = computed(() => props.modelValue.trim())
const picked = computed(() => repos.value?.find((r) => r.https === typed.value || r.ssh === typed.value) ?? null)
const remote = computed(() => parseRemote(typed.value))
/** An address typed by hand: nothing to search for. */
const isAddress = computed(() => !picked.value && /:\/\/|@|\.git$/.test(typed.value))
/** Only worth naming the host when the list holds more than one. */
const hosts = computed(() => new Set((repos.value ?? []).map((r) => r.host)).size)

const matches = computed(() => {
  if (!repos.value || isAddress.value) return []
  // Picked: the field holds an address, so the whole list is offered again.
  const q = picked.value ? '' : typed.value.toLowerCase()
  const list = q ? repos.value.filter((r) => r.fullName.toLowerCase().includes(q)) : repos.value
  return list.slice(0, 80)
})

/* ── the menu ─────────────────────────────────────────────────────────── */

const open = ref(false)
const cur = ref(-1)
const input = ref<HTMLInputElement | null>(null)
const menu = ref<HTMLElement | null>(null)
const place = ref<Record<string, string>>({})

/** Over the page, under the field: a sheet clips what leaves it. */
function measure() {
  const r = input.value?.getBoundingClientRect()
  if (!r) return
  const top = r.bottom + 4
  place.value = {
    position: 'fixed',
    top: top + 'px',
    left: r.left + 'px',
    width: r.width + 'px',
    maxHeight: Math.max(120, Math.min(300, window.innerHeight - top - 12)) + 'px',
  }
}

function show() {
  if (!matches.value.length) return
  measure()
  open.value = true
}

function onInput(e: Event) {
  emit('update:modelValue', (e.target as HTMLInputElement).value)
  cur.value = -1
  void nextTick(() => (matches.value.length ? show() : (open.value = false)))
}

function pick(r: HostedRepo) {
  emit('update:modelValue', addressOf(r))
  open.value = false
  cur.value = -1
}

function move(by: 1 | -1) {
  if (!open.value) return show()
  const n = matches.value.length
  if (!n) return
  cur.value = (cur.value + by + n) % n
  void nextTick(() => menu.value?.querySelectorAll('button')[cur.value]?.scrollIntoView({ block: 'nearest' }))
}

function onEnter() {
  const r = open.value ? matches.value[cur.value] : undefined
  if (r) pick(r)
  else {
    open.value = false
    emit('enter')
  }
}

/** Innermost layer first: the menu closes before the sheet it is in. */
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape' && open.value) {
    e.stopImmediatePropagation()
    open.value = false
  }
}
function onResize() {
  open.value = false
}
onMounted(() => {
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('resize', onResize)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey, true)
  window.removeEventListener('resize', onResize)
})

function ago(ts: number): string {
  if (!ts) return ''
  const d = Math.floor((Date.now() - ts) / 86_400_000)
  if (d < 1) return 'today'
  if (d < 30) return d + 'd'
  if (d < 365) return Math.floor(d / 30) + 'mo'
  return Math.floor(d / 365) + 'y'
}

function openAccounts() {
  state.settingsSection = 'accounts'
  state.settingsOpen = true
}
</script>

<template>
  <input
    :id="id"
    ref="input"
    :value="modelValue"
    class="input mono"
    spellcheck="false"
    autocomplete="off"
    :placeholder="repos?.length ? 'Find a repository, or paste any git URL' : placeholder"
    role="combobox"
    :aria-expanded="open"
    @input="onInput"
    @focus="show"
    @click="show"
    @blur="open = false"
    @keydown.down.prevent="move(1)"
    @keydown.up.prevent="move(-1)"
    @keydown.enter.prevent="onEnter"
  />

  <div v-if="open" ref="menu" class="menu rpmenu" :style="place" @mousedown.prevent>
    <button
      v-for="(r, i) in matches"
      :key="r.host + r.fullName"
      :class="{ cur: i === cur, sel: r === picked }"
      :title="r.description ?? addressOf(r)"
      @mouseenter="cur = i"
      @click="pick(r)"
    >
      <FolderGit2 />
      <span class="nm">{{ r.fullName }}</span>
      <Lock v-if="r.private" class="lk" />
      <span class="note">{{ hosts > 1 ? (r.host === 'github' ? 'GitHub · ' : 'Bitbucket · ') : '' }}{{ ago(r.updatedAt) }}</span>
    </button>
  </div>

  <!-- What the field points at, and, once picked from the list, how it is cloned. -->
  <div v-if="remote" class="line">
    <FolderGit2 class="ic" />
    <code class="mono">{{ remote.owner ? remote.owner + '/' : '' }}{{ remote.repo }}</code>
    <span>on {{ remote.host }}</span>
    <span class="grow" />
    <span v-if="picked" class="proto">
      <button :class="{ on: proto === 'ssh' }" title="Clone with this machine's SSH key" @click="proto = 'ssh'">SSH</button>
      <button :class="{ on: proto === 'https' }" title="Clone with git's stored credential" @click="proto = 'https'">HTTPS</button>
    </span>
  </div>
  <p v-for="e in (typed ? [] : errors)" :key="e" class="err">{{ e }}</p>
  <p v-if="repos && !repos.length && !errors.length && !typed" class="none">
    <button class="link" @click="openAccounts">Add GitHub or Bitbucket</button> to pick from your repositories.
  </p>
</template>

<style scoped>
/* BaseSelect's menu, under the field and as wide as it. */
.rpmenu { z-index: 200; overflow-y: auto; padding: 5px; animation: pop var(--dur-1) var(--ease-soft); transform-origin: top left; }
@keyframes pop {
  from { opacity: 0; transform: translateY(-3px) scale(0.99); }
  to { opacity: 1; transform: none; }
}
.rpmenu button { flex: none; width: 100%; min-width: 0; height: 28px; }
.rpmenu button.cur { background: var(--hover); color: var(--text); }
.rpmenu button.sel { color: var(--text); }
.rpmenu button.sel .lucide:first-child { color: var(--accent); }
.rpmenu .nm { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--mono); }
.rpmenu .lk { width: 11px; height: 11px; }
.rpmenu .note { margin-left: auto; padding-left: 12px; flex: none; font-size: 11px; color: var(--text-dim); font-variant-numeric: tabular-nums; }

.line { display: flex; align-items: center; gap: 6px; font-size: var(--fs-xs); color: var(--text-dim); }
.line .ic { width: 13px; height: 13px; flex: none; }
.line code { color: var(--accent); }
.grow { flex: 1; }
/* Two words, the chosen one lit. */
.proto { display: inline-flex; gap: 2px; }
.proto button { padding: 1px 6px; border-radius: var(--radius-sm); font-size: var(--fs-xs); color: var(--text-dim); }
.proto button:hover { color: var(--text-muted); }
.proto button.on { color: var(--text); background: var(--hover); }
.err { margin: 0; font-size: var(--fs-xs); color: var(--warn); }
.none { margin: 0; font-size: var(--fs-xs); color: var(--text-dim); }
.link { color: var(--accent); font-size: inherit; }
.link:hover { text-decoration: underline; }
</style>
