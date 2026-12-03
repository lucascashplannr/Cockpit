<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { ChevronRight, FolderOpen, RefreshCw, Server } from '@lucide/vue'
import { HISTORY_DAYS } from '@cockpit/shared'
import {
  coreTarget, hostName, readLogs, refreshStatus, remoteCore, restartCore, revealLabel, revealLogs, saveSettings,
  serviceStale, setCoreHost, state,
} from '../core/store.js'
import type { LogTail } from '../core/store.js'

/**
 * §13 — the service runs apart from the window, which is what lets agents and
 * servers survive it, and also what makes it invisible: which build it is and
 * what it printed on the way to failing were questions that needed a terminal.
 * This answers them from the window, with the one fix most of them have,
 * restart it, on the first row.
 *
 * A section of Settings, drawn in its rows: one fact per row, the words on the
 * left and the value or the control on the right. The log is folded away
 * unless something is wrong, which is the only time it is read.
 */

const logs = ref<{ service: LogTail | null; app: LogTail | null }>({ service: null, app: null })
const which = ref<'service' | 'app'>('service')
const pre = ref<HTMLElement | null>(null)

const reachable = computed(() => state.connection === 'connected' || state.connection === 'outdated')
const s = computed(() => (reachable.value ? state.status : null))
const h = computed(() => state.hostInfo)
const trouble = computed(() => !reachable.value || serviceStale.value)
const logsOpen = ref(trouble.value)

async function load() {
  const [, l] = await Promise.all([refreshStatus(), readLogs()])
  logs.value = l
  await toEnd()
}
onMounted(() => void load())

/** The end of a log is the part being looked for. */
async function toEnd() {
  await nextTick()
  if (pre.value) pre.value.scrollTop = pre.value.scrollHeight
}
watch([which, logsOpen], () => void toEnd())
watch(trouble, (t) => {
  if (t) logsOpen.value = true
})

const current = computed(() => (which.value === 'service' ? logs.value.service : logs.value.app))

/** `/Users/me/.cockpit` → `~/.cockpit`: the home folder is the one part that never helps. */
function tilde(p: string): string {
  return p.replace(/^\/(Users|home)\/[^/]+/, '~')
}

/** Long paths lose their middle, never their end: the end is the folder's name. */
function short(p: string): string {
  const t = tilde(p)
  return t.length > 46 ? t.slice(0, 14) + '…' + t.slice(-31) : t
}

function build(b: string | undefined): string {
  return b === 'packaged' ? 'installed app' : b === 'source' ? 'from source' : 'unknown build'
}

function since(ts: number): string {
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (sec < 60) return sec + ' s'
  const min = Math.round(sec / 60)
  if (min < 60) return min + ' min'
  const hr = Math.floor(min / 60)
  if (hr < 48) return hr + ' h ' + (min % 60) + ' min'
  return Math.floor(hr / 24) + ' days'
}

function size(n: number): string {
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB'
  return (n / 1024 / 1024).toFixed(1) + ' MB'
}

const plural = (n: number, one: string, many: string) => n + ' ' + (n === 1 ? one : many)

/** 365 reads as a year; the rest as days. */
const HISTORY = HISTORY_DAYS.map((d) => ({ d, label: d === 365 ? '1 year' : d + ' days' }))
async function setHistory(d: number) {
  if (state.settings && d !== state.settings.journalRetentionDays) await saveSettings({ journalRetentionDays: d })
}

/*
 * Where the service runs: this machine, or a server (stage 3 of "Cockpit on a
 * server"). Saved by the app, not the service; saving reloads the window onto
 * the new one. The token is never shown again, only replaced.
 */
const hostOpen = ref(false)
const hostUrl = ref(remoteCore ? coreTarget.url : '')
const hostToken = ref('')
const hostSsh = ref(coreTarget.sshHost ?? '')
const hostError = ref('')
const hostBusy = ref(false)

async function saveHost(remote: boolean) {
  hostBusy.value = true
  hostError.value = ''
  const err = await setCoreHost(
    remote ? { url: hostUrl.value, token: hostToken.value, sshHost: hostSsh.value } : null,
  )
  hostBusy.value = false
  // On success the window reloads; nothing more happens here.
  if (err) hostError.value = err
}

async function restart() {
  await restartCore()
  await load()
}
</script>

<template>
  <div class="svc">
    <!-- Where it runs: this machine, or a server. -->
    <div class="row" :class="{ stack: hostOpen }">
      <div class="head-row">
        <div class="txt">
          <span class="t">Runs on</span>
        </div>
        <span class="grow" />
        <span class="val" :title="coreTarget.url">
          <Server v-if="remoteCore" class="ic" />{{ remoteCore ? hostName() : 'This machine' }}
        </span>
        <button v-if="!hostOpen" class="btn" @click="hostOpen = true">Change</button>
      </div>
      <div v-if="hostOpen" class="host">
        <p v-if="coreTarget.fromEnv" class="d warn">COCKPIT_URL chooses it for this launch; a saved one applies without it.</p>
        <label class="lbl" for="svc-url">Address</label>
        <input id="svc-url" v-model="hostUrl" class="input mono" spellcheck="false" placeholder="wss://cockpit.example.org" />
        <div class="pair">
          <div class="field">
            <label class="lbl" for="svc-token" title="COCKPIT_TOKEN on the server">Token</label>
            <input
              id="svc-token"
              v-model="hostToken"
              class="input mono"
              type="password"
              autocomplete="off"
              :placeholder="remoteCore ? 'Saved' : ''"
            />
          </div>
          <div class="field">
            <label class="lbl" for="svc-ssh" title="For Open in IDE over Remote-SSH: a name from ~/.ssh/config, or user@host">SSH host</label>
            <input id="svc-ssh" v-model="hostSsh" class="input mono" spellcheck="false" placeholder="homeserver" />
          </div>
        </div>
        <p v-if="hostError" class="d bad">{{ hostError }}</p>
        <div class="acts">
          <button v-if="remoteCore" class="btn" :disabled="hostBusy" @click="saveHost(false)">Use this machine</button>
          <span class="grow" />
          <button class="btn" :disabled="hostBusy" @click="hostOpen = false">Cancel</button>
          <button class="btn primary" :disabled="hostBusy || !hostUrl.trim()" @click="saveHost(true)">Connect</button>
        </div>
      </div>
    </div>

    <!-- Status: what is running, and the fix. -->
    <div class="row">
      <div class="txt">
        <span class="t">
          <i class="dot" :class="!reachable ? 'bad' : serviceStale ? 'warn' : 'ok'" />
          {{ !reachable ? 'Not answering' : serviceStale ? 'Running an older version' : 'Running' }}
        </span>
        <span v-if="!reachable && remoteCore" class="d">
          Nothing answers at {{ hostName() }}. Check the network, then Restart to try again.
        </span>
        <span v-else-if="!reachable" class="d">
          Nothing answers on port {{ h?.port ?? '?' }}. Restart starts it again.
        </span>
        <span v-else-if="serviceStale" class="d warn">
          The service is {{ s?.version }}, this window is {{ h?.version }}. Restart it to update it.
        </span>
        <span
          v-else-if="s"
          class="d"
          :title="'pid ' + s.pid + ' · protocol ' + s.protocol.major + '.' + s.protocol.minor + (s.runtime ? ' · Node ' + s.runtime : '')"
        >
          {{ s.version }}, {{ build(s.build) }}. Up {{ since(s.startedAt) }}
          {{ remoteCore ? 'on ' + hostName() : 'on port ' + (s.port ?? h?.port) }}.
        </span>
      </div>
      <button
        class="btn"
        :class="{ primary: trouble }"
        :disabled="state.restarting"
        title="Ends the conversations running now. Servers keep running."
        @click="restart"
      >
        <RefreshCw :class="{ spin: state.restarting }" />{{ state.restarting ? 'Restarting…' : 'Restart' }}
      </button>
    </div>

    <div v-if="s" class="row">
      <div class="txt"><span class="t">Running now</span></div>
      <span class="val">
        {{ plural(s.activeProcesses, 'server', 'servers') }} · {{ plural(s.activeLeases, 'agent', 'agents') }}
      </span>
    </div>

    <div class="row">
      <div class="txt">
        <span
          class="t"
          :title="'The database, attachments, Undo\'s snapshots and logs.' + (h?.build === 'source' ? ' Development keeps its own, apart from the installed app\'s.' : '')"
        >Data folder</span>
      </div>
      <code class="mono val path" :title="s?.home ?? h?.home">{{ short(s?.home ?? h?.home ?? '?') }}</code>
    </div>

    <div v-if="state.settings" class="row">
      <div class="txt">
        <span
          class="t"
          title="The journal and Undo's snapshots. Older ones are cleared once a day; the Usage counts are kept."
        >Keep history for</span>
      </div>
      <div class="seg">
        <button
          v-for="o in HISTORY"
          :key="o.d"
          :class="{ on: state.settings.journalRetentionDays === o.d }"
          @click="setHistory(o.d)"
        >{{ o.label }}</button>
      </div>
    </div>

    <!-- Logs: folded, unless the service is in trouble. -->
    <div class="row stack last">
      <div class="head-row">
        <button class="fold" :class="{ open: logsOpen }" @click="logsOpen = !logsOpen">
          <ChevronRight class="sm" /><span class="t">Logs</span>
        </button>
        <span class="grow" />
        <template v-if="logsOpen">
          <span v-if="current && !current.missing" class="size">{{ size(current.size) }}</span>
          <div class="seg">
            <button :class="{ on: which === 'service' }" @click="which = 'service'">Service</button>
            <button :class="{ on: which === 'app' }" @click="which = 'app'">App</button>
          </div>
        </template>
        <button class="icon-btn" :title="revealLabel + (remoteCore ? ': this app\'s logs folder' : ': the logs folder')" @click="revealLogs"><FolderOpen class="sm" /></button>
      </div>
      <pre v-if="logsOpen" ref="pre" class="mono log" :title="current?.path">{{
        current
          ? current.missing
            ? 'Nothing written yet.'
            : current.text || '(empty)'
          : which === 'service' && !reachable
            ? remoteCore
              ? 'The service is not answering, so it cannot send its log.'
              : 'The service is not answering, so it cannot send its log. Open the logs folder to read it.'
            : 'No log here.'
      }}</pre>
    </div>
  </div>
</template>

<style scoped>
/* Settings' own rows (SettingsDialog), so this section reads as one of them. */
.svc { display: flex; flex-direction: column; padding-bottom: 14px; }
.row {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 14px 0;
  border-bottom: 1px solid var(--line-overlay);
}
.row:first-child { padding-top: 0; }
.row.last { border-bottom: none; }
.row.stack { flex-direction: column; align-items: stretch; gap: 10px; }
.head-row { display: flex; align-items: center; gap: 10px; }
.txt { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.t { display: inline-flex; align-items: center; gap: 8px; font-size: var(--fs-sm); font-weight: 600; color: var(--text); }
.d { font-size: var(--fs-xs); line-height: 1.5; color: var(--text-dim); }
.d.warn { color: var(--warn); }
.grow { flex: 1; }
.d.bad { color: var(--danger); }
.row > .head-row { flex: 1; min-width: 0; }
.head-row > .val { display: inline-flex; align-items: center; gap: 6px; }
.val .ic { width: 13px; height: 13px; flex: none; }

/* The address form, TopicDialog's fields in a well. */
.host {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 13px 13px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
}
.host .lbl { font-size: var(--fs-xs); color: var(--text-muted); }
.host p { margin: 0; }
.pair { display: flex; gap: 12px; }
.pair .field { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 7px; }
.acts { display: flex; align-items: center; gap: 8px; margin-top: 4px; }
.row > .seg, .row > .btn { flex: none; }

.val { flex: none; font-size: var(--fs-sm); color: var(--text-muted); font-variant-numeric: tabular-nums; }
.path { font-size: var(--fs-xs); white-space: nowrap; }

.dot { width: 7px; height: 7px; border-radius: 50%; flex: none; }
.dot.ok { background: var(--ok); }
.dot.warn { background: var(--warn); }
.dot.bad { background: var(--danger); }

.fold { display: inline-flex; align-items: center; gap: 4px; margin-left: -4px; color: var(--text-dim); }
.fold .lucide { transition: transform var(--dur-1) var(--ease-soft); }
.fold.open .lucide { transform: rotate(90deg); }
.size { font-size: var(--fs-xs); color: var(--text-dim); }

.log {
  margin: 0;
  height: 200px;
  overflow: auto;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line-soft);
  background: var(--bg-sunken);
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--text-muted);
  white-space: pre-wrap;
  word-break: break-word;
  user-select: text;
}
</style>
