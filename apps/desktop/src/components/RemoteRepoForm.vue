<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { Check, Copy, FolderGit2, FolderOpen, RotateCw, TriangleAlert } from '@lucide/vue'
import { addRemoteRepo, client, pickRemoteFolder } from '../core/store.js'
import type { RemoteConnInput } from '../core/store.js'

/**
 * Add repository › Over SSH: a repository that stays on another machine (a
 * VPS, a box at home) and is reached by the core over SSH. Nothing is copied
 * and nothing is installed there; the machine needs git and an SSH login.
 *
 * The key is Cockpit's own by default: made by the core on first ask, its
 * public half shown as the one line to run on the server, once. No
 * `~/.ssh/config` and no key file to find. The core machine's own ssh setup,
 * or a pasted private key, are the other two.
 *
 * As soon as there is a machine and a folder, the core goes and looks, and
 * the line under the folder says what is there. Add checks again before
 * anything is saved.
 */

const props = defineProps<{ projectId: string }>()

const target = ref('')
const port = ref('')
const keyMode = ref<'cockpit' | 'machine' | 'paste'>('cockpit')
/** Cockpit's public key, once the core has it; '' until then. */
const pubKey = ref('')
const pubError = ref('')
const copied = ref(false)
const key = ref('')
const folder = ref('')
const name = ref('')
const nameTouched = ref(false)
const live = ref(false)
const busy = ref(false)
const hostInput = ref<HTMLInputElement | null>(null)

/** What the core found at the folder: null while nothing was asked yet. */
const found = ref<{ state: 'checking' } | { state: 'ok'; repo: boolean; branch: string | null } | { state: 'bad'; reason: string } | null>(null)

const conn = computed<RemoteConnInput>(() => ({
  target: target.value.trim(),
  port: Number(port.value) > 0 ? Number(port.value) : null,
  key: keyMode.value === 'paste' && key.value.trim() ? key.value : null,
  keyId: keyMode.value === 'cockpit' ? 'cockpit' : null,
}))

/**
 * The line to run on the server: the key appended to the login's
 * authorized_keys, the folder and file made with the modes sshd insists on.
 */
const installLine = computed(() =>
  pubKey.value
    ? "mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '" + pubKey.value + "' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
    : '',
)

async function loadKey() {
  if (pubKey.value) return
  pubError.value = ''
  try {
    pubKey.value = (await client.call('remote.publicKey', {})).key
  } catch (e) {
    pubError.value = e instanceof Error ? e.message : String(e)
  }
}
watch(keyMode, (m) => m === 'cockpit' && void loadKey(), { immediate: true })

async function copyLine() {
  if (!installLine.value) return
  await navigator.clipboard.writeText(installLine.value)
  copied.value = true
  setTimeout(() => (copied.value = false), 1500)
}

const base = (p: string) => p.replace(/\/+$/, '').split('/').pop() ?? ''
const defaultName = computed(() => (folder.value.trim() === '~' ? '' : base(folder.value.trim())))
const finalName = computed(() => (nameTouched.value && name.value.trim() ? name.value.trim() : defaultName.value))

const ready = computed(() => !!conn.value.target && !!folder.value.trim() && (keyMode.value !== 'paste' || !!key.value.trim()))
const canAdd = computed(() => ready.value && !busy.value && !!finalName.value && found.value?.state === 'ok' && found.value.repo)

let seq = 0
let timer: ReturnType<typeof setTimeout> | null = null
watch([conn, folder], () => {
  if (timer) clearTimeout(timer)
  if (!ready.value) {
    found.value = null
    return
  }
  timer = setTimeout(check, 600)
})

async function check() {
  const mine = ++seq
  found.value = { state: 'checking' }
  try {
    const r = await client.call('remote.test', { ...conn.value, path: folder.value.trim() })
    if (mine !== seq) return
    found.value = r.ok ? { state: 'ok', repo: r.repo, branch: r.branch } : { state: 'bad', reason: r.reason }
  } catch (e) {
    if (mine === seq) found.value = { state: 'bad', reason: e instanceof Error ? e.message : String(e) }
  }
}

async function browse() {
  if (!conn.value.target) return
  const picked = await pickRemoteFolder(conn.value, {
    title: 'Pick the repository',
    buttonLabel: 'Choose',
    defaultPath: folder.value.trim() || '~',
  })
  if (picked) folder.value = picked
}

async function submit(): Promise<boolean> {
  if (!canAdd.value) return false
  busy.value = true
  const ok = await addRemoteRepo({
    ...conn.value,
    projectId: props.projectId,
    name: finalName.value,
    path: folder.value.trim(),
    live: live.value,
  })
  busy.value = false
  return ok
}

defineExpose({ canAdd, busy, submit })

onMounted(() => void nextTick(() => hostInput.value?.focus()))
</script>

<template>
  <div class="pair">
    <div class="field grow">
      <label class="lbl" for="ssh-host" title="user@host, or a Host from ~/.ssh/config on the machine Cockpit's service runs on">Host</label>
      <input
        id="ssh-host"
        ref="hostInput"
        v-model="target"
        class="input mono"
        spellcheck="false"
        autocomplete="off"
        placeholder="deploy@my-vps.com"
      />
    </div>
    <div class="field port">
      <label class="lbl" for="ssh-port">Port</label>
      <input id="ssh-port" v-model="port" class="input mono" inputmode="numeric" spellcheck="false" placeholder="22" />
    </div>
  </div>

  <div class="field">
    <span class="lbl">Key</span>
    <div class="seg">
      <button :class="{ on: keyMode === 'cockpit' }" title="A key Cockpit makes and keeps. You add it on the server once" @click="keyMode = 'cockpit'">Cockpit's</button>
      <button :class="{ on: keyMode === 'machine' }" title="The keys and agent ssh already uses on the machine Cockpit's service runs on" @click="keyMode = 'machine'">This machine's</button>
      <button :class="{ on: keyMode === 'paste' }" title="Saved as a file only ssh reads, never shown again" @click="keyMode = 'paste'">Paste a key</button>
    </div>
    <!-- Run once on the server, logged in however you log in today. -->
    <div v-if="keyMode === 'cockpit'" class="install">
      <span v-if="pubError" class="line bad"><TriangleAlert />{{ pubError }}</span>
      <template v-else>
        <span class="lbl">Run this once on the server</span>
        <div class="cmd">
          <code class="mono">{{ installLine || 'Making a key…' }}</code>
          <button class="icon-btn" :disabled="!installLine" :title="copied ? 'Copied' : 'Copy'" @click="copyLine">
            <Check v-if="copied" /><Copy v-else />
          </button>
        </div>
      </template>
    </div>
    <textarea
      v-if="keyMode === 'paste'"
      v-model="key"
      class="input mono key"
      spellcheck="false"
      autocomplete="off"
      rows="4"
      placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
    />
  </div>

  <div class="field">
    <label class="lbl" for="ssh-folder">Folder</label>
    <div class="row">
      <input id="ssh-folder" v-model="folder" class="input mono" spellcheck="false" autocomplete="off" placeholder="/var/www/app" @keydown.enter="submit" />
      <button class="btn" :disabled="!conn.target" @click="browse"><FolderOpen />Browse</button>
    </div>
    <span v-if="found?.state === 'checking'" class="line dim">Connecting…</span>
    <span v-else-if="found?.state === 'ok' && found.repo" class="line"><FolderGit2 class="ok" />Repository<template v-if="found.branch"> on <code class="mono">{{ found.branch }}</code></template></span>
    <span v-else-if="found?.state === 'ok'" class="line bad"><TriangleAlert />Not a git repository</span>
    <span v-else-if="found?.state === 'bad'" class="line bad">
      <TriangleAlert /><span class="why">{{ found.reason }}</span>
      <button class="retry" title="Try again" @click="check"><RotateCw />Try again</button>
    </span>
  </div>

  <div class="pair">
    <div class="field grow">
      <label class="lbl" for="ssh-name">Name</label>
      <input
        id="ssh-name"
        v-model="name"
        class="input hero mono"
        spellcheck="false"
        :placeholder="defaultName || 'api'"
        @input="nameTouched = true"
        @keydown.enter="submit"
      />
    </div>
  </div>

  <label class="opt" title="Production: the agent asks before every command it runs there, whatever the mode">
    <input v-model="live" type="checkbox" />
    <span>Live</span>
  </label>
</template>

<style scoped>
.field { display: flex; flex-direction: column; gap: 7px; min-width: 0; }
.lbl { font-size: var(--fs-xs); color: var(--text-muted); }
.lbl[for] { cursor: text; }
.pair { display: flex; gap: 12px; }
.grow { flex: 1; min-width: 0; }
.port { width: 84px; flex: none; }
.row { display: flex; align-items: center; gap: 8px; }
.row .input { flex: 1; min-width: 0; }
.row .btn { flex: none; }
.input.hero { padding: 10px 12px; font-size: var(--fs-md); font-weight: 520; letter-spacing: -0.005em; }
.input.hero::placeholder { font-weight: 400; }
.seg { display: flex; }
.seg > button { flex: 1; justify-content: center; height: 28px; font-size: var(--fs-sm); }
.key { resize: vertical; min-height: 76px; font-size: var(--fs-xs); line-height: 1.5; }
.line { display: flex; align-items: center; gap: 6px; font-size: var(--fs-xs); color: var(--text-muted); }
.line .lucide { width: 13px; height: 13px; flex: none; }
.line .ok { color: var(--accent); }
.line code { color: var(--text); }
.line.dim { color: var(--text-dim); }
.line.bad { color: var(--danger); }
.line .why { min-width: 0; }
.retry { display: inline-flex; align-items: center; gap: 4px; margin-left: auto; flex: none; font-size: var(--fs-xs); color: var(--text-muted); }
.retry:hover { color: var(--text); }
.install { display: flex; flex-direction: column; gap: 6px; }
.cmd {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 8px 6px 8px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
}
.cmd code { flex: 1; min-width: 0; font-size: var(--fs-xs); line-height: 1.5; color: var(--text); word-break: break-all; user-select: all; }
.cmd .icon-btn { flex: none; }
.opt {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 9px 11px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  font-size: var(--fs-sm);
  color: var(--text-muted);
  cursor: pointer;
  transition: background var(--dur-1) var(--ease-soft);
}
.opt:hover { background: var(--hover); }
.opt input { flex: none; }
</style>
