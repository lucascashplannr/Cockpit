<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { Lock, RefreshCw } from '@lucide/vue'
import type { HostedRepo } from '@cockpit/shared'
import { client, remoteCore, state } from '../core/store.js'

/**
 * Under a clone's Repository field: what the GitHub and Bitbucket accounts in
 * Settings › Accounts can see, so a repository is picked rather than its
 * address looked up. The field itself is the search: typing narrows the list,
 * picking fills in the address. A typed address hides the list.
 *
 * SSH or HTTPS is asked once and remembered. A server usually clones over
 * SSH, with its own key; a Mac usually over HTTPS, with git's keychain.
 */

const props = defineProps<{ modelValue: string }>()
const emit = defineEmits<{ 'update:modelValue': [string] }>()

const repos = ref<HostedRepo[] | null>(null)
const errors = ref<string[]>([])
const loading = ref(false)

async function load(refresh = false) {
  loading.value = true
  try {
    const r = await client.call('accounts.repos', { refresh })
    repos.value = r.repos
    errors.value = r.errors
  } catch {
    // An older service has no list: the address is typed as before.
    repos.value = null
  }
  loading.value = false
}
onMounted(() => void load())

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
/** An address typed by hand: nothing to search for. */
const isAddress = computed(() => !picked.value && /:\/\/|@|\.git$/.test(typed.value))

const shown = computed(() => {
  if (!repos.value || isAddress.value) return []
  if (picked.value) return [picked.value]
  const q = typed.value.toLowerCase()
  const list = q ? repos.value.filter((r) => r.fullName.toLowerCase().includes(q)) : repos.value
  return list.slice(0, 60)
})

function pick(r: HostedRepo) {
  emit('update:modelValue', picked.value === r ? '' : addressOf(r))
}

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
  <div v-if="repos && (repos.length || errors.length)" class="rp" :class="{ hidden: isAddress }">
    <div v-if="!isAddress" class="head">
      <span class="lbl">{{ picked ? 'Picked' : typed ? shown.length + ' found' : 'Your repositories' }}</span>
      <span class="grow" />
      <div class="seg">
        <button :class="{ on: proto === 'ssh' }" title="Clone with this machine's SSH key" @click="proto = 'ssh'">SSH</button>
        <button :class="{ on: proto === 'https' }" title="Clone with git's stored credential" @click="proto = 'https'">HTTPS</button>
      </div>
      <button class="icon-btn" title="Fetch the list again" @click="load(true)"><RefreshCw class="sm" :class="{ spin: loading }" /></button>
    </div>
    <div v-if="!isAddress && shown.length" class="list">
      <button v-for="r in shown" :key="r.host + r.fullName" class="repo" :class="{ on: picked === r }" :title="r.description ?? addressOf(r)" @click="pick(r)">
        <span class="nm mono">{{ r.fullName }}</span>
        <Lock v-if="r.private" class="ic" />
        <span class="grow" />
        <span class="host">{{ r.host === 'github' ? 'GitHub' : 'Bitbucket' }}</span>
        <span class="when">{{ ago(r.updatedAt) }}</span>
      </button>
    </div>
    <p v-for="e in errors" :key="e" class="err">{{ e }}</p>
  </div>
  <p v-else-if="repos" class="none">
    <button class="link" @click="openAccounts">Add GitHub or Bitbucket</button> to pick from your repositories.
  </p>
</template>

<style scoped>
.rp { display: flex; flex-direction: column; gap: 6px; }
.rp.hidden { display: none; }
.head { display: flex; align-items: center; gap: 8px; }
.lbl { font-size: var(--fs-xs); color: var(--text-dim); }
.grow { flex: 1; }
.seg button { font-size: var(--fs-xs); }
.list {
  display: flex;
  flex-direction: column;
  max-height: 196px;
  overflow: auto;
  padding: 3px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
}
.repo {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 30px;
  padding: 0 9px;
  border-radius: var(--radius-sm);
  text-align: left;
  color: var(--text-muted);
}
.repo:hover { background: var(--hover); color: var(--text); }
.repo.on { color: var(--text); background: var(--hover); }
.nm { font-size: var(--fs-sm); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.ic { width: 12px; height: 12px; flex: none; color: var(--text-dim); }
.host, .when { flex: none; font-size: var(--fs-xs); color: var(--text-dim); }
.when { width: 38px; text-align: right; font-variant-numeric: tabular-nums; }
.err { margin: 0; font-size: var(--fs-xs); color: var(--warn); }
.none { margin: 0; font-size: var(--fs-xs); color: var(--text-dim); }
.link { color: var(--accent); font-size: inherit; }
.link:hover { text-decoration: underline; }
</style>
