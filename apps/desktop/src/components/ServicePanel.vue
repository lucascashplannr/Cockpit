<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { Check, ChevronRight, FolderOpen, FolderUp, Laptop, Pencil, Plus, RefreshCw, Server, Trash2 } from '@lucide/vue'
import { HISTORY_DAYS } from '@cockpit/shared'
import {
  RELEASES, coreTarget, forgetServer, hostName, openLink, openMove, readLogs, refreshEverything, refreshStatus, remoteCore, restartCore, revealLabel, revealLogs, saveServer,
  savedServers, saveSettings, serviceStale, state, useServer,
} from '../core/store.js'
import type { LogTail, SavedServer } from '../core/store.js'
import { unsavedEdits } from './tabs/CodeTab.vue'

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
 * Where the service runs: this machine, or one of the servers saved here
 * (stage 3 of "Cockpit on a server"). Saved by the app, not the service; a
 * click on a row switches, which reloads the window onto that core. A token is
 * never shown again, only replaced.
 */
const listOpen = ref(false)
const servers = ref<SavedServer[]>(savedServers())
/** The form: a new server (`id` null) or a saved one being changed. */
const form = ref<{ id: string | null; name: string; url: string; token: string; ssh: string } | null>(null)
const hostError = ref('')
const hostBusy = ref(false)

/** The row in use: a saved server's id, 'here' for this machine, null when COCKPIT_URL chose it. */
const inUse = coreTarget.fromEnv ? null : remoteCore ? (coreTarget.active ?? null) : 'here'

const hostOf = (url: string) => url.replace(/^wss?:\/\//, '').replace(/\/.*$/, '')

function addServer() {
  hostError.value = ''
  form.value = { id: null, name: '', url: '', token: '', ssh: '' }
}

function editServer(sv: SavedServer) {
  hostError.value = ''
  form.value = { id: sv.id, name: sv.name === hostOf(sv.url) ? '' : sv.name, url: sv.url, token: '', ssh: sv.sshHost ?? '' }
}

/**
 * Switching reloads the window, and an edit typed in a Code tab lives nowhere
 * else: it is asked about first, the way closing its tab asks.
 */
function guarded(act: () => Promise<void>, where: string) {
  const lost = unsavedEdits()
  if (!lost.length) return void act()
  const names = lost.map((p) => p.split('/').pop()).slice(0, 3).join(', ') + (lost.length > 3 ? ' and ' + (lost.length - 3) + ' more' : '')
  state.pendingConfirm = {
    title: lost.length === 1 ? 'Drop your edit?' : 'Drop your edits?',
    body: ['Switching to ' + where + ' reloads the window, and what you typed in ' + names + ' is not saved.'],
    verb: 'Switch anyway',
    cancel: 'Keep editing',
    done: 'Switched to ' + where,
    danger: true,
    run: async () => {
      await act()
      return true
    },
  }
}

async function run(f: () => Promise<string | null>) {
  hostBusy.value = true
  hostError.value = ''
  const err = await f()
  hostBusy.value = false
  // On a switch the window reloads; nothing more happens here.
  if (err) hostError.value = err
  return !err
}

function switchTo(id: string | null) {
  if (hostBusy.value || id === inUse) return
  const where = id === null ? 'this machine' : (servers.value.find((x) => x.id === id)?.name ?? 'that server')
  guarded(async () => void (await run(() => useServer(id))), where)
}

async function submit(use: boolean) {
  const f = form.value
  if (!f) return
  const send = () => run(() => saveServer({ id: f.id ?? undefined, name: f.name, url: f.url, token: f.token, sshHost: f.ssh, use }))
  // Saving the one in use at a new address or token reloads the window as well.
  const reloads = use || f.id === inUse
  if (reloads) guarded(async () => void (await send()), f.name.trim() || hostOf(f.url))
  else if (await send()) {
    servers.value = savedServers()
    form.value = null
  }
}

function removeServer(sv: SavedServer) {
  const here = sv.id === inUse
  state.pendingConfirm = {
    title: 'Remove ' + sv.name + '?',
    body: [
      'Its address and token are forgotten on this machine. The server keeps running.' +
        (here ? ' This window goes back to this machine.' : ''),
    ],
    verb: 'Remove',
    done: sv.name + ' removed',
    danger: true,
    run: async () => {
      const go = async () => void (await run(() => forgetServer(sv.id)))
      if (here) guarded(go, 'this machine')
      else {
        await go()
        servers.value = savedServers()
      }
      return true
    },
  }
}

async function restart() {
  await restartCore()
  await load()
}

const rereading = ref(false)
async function reread(): Promise<void> {
  if (rereading.value) return
  rereading.value = true
  try {
    await refreshEverything()
  } finally {
    rereading.value = false
  }
}
</script>

<template>
  <div class="svc">
    <!-- Where it runs: this machine, or a saved server. -->
    <div class="row" :class="{ stack: listOpen }">
      <div class="head-row">
        <div class="txt">
          <span class="t">Runs on</span>
        </div>
        <span class="grow" />
        <span class="val" :title="coreTarget.url">
          <Server v-if="remoteCore" class="ic" />{{ remoteCore ? (coreTarget.name ?? hostName()) : 'This machine' }}
        </span>
        <button class="btn" @click="listOpen = !listOpen; form = null">{{ listOpen ? 'Done' : 'Change' }}</button>
      </div>
      <div v-if="listOpen" class="host">
        <p v-if="coreTarget.fromEnv" class="d warn">COCKPIT_URL chooses it for this launch; the list applies without it.</p>
        <template v-if="!form">
          <div class="servers">
            <div class="srv-row">
              <button class="srv" :class="{ on: inUse === 'here' }" :disabled="hostBusy" @click="switchTo(null)">
                <Laptop class="ic" />
                <span class="nm">This machine</span>
                <span class="grow" />
                <Check v-if="inUse === 'here'" class="ic in" />
              </button>
            </div>
            <div v-for="sv in servers" :key="sv.id" class="srv-row">
              <button class="srv" :class="{ on: inUse === sv.id }" :disabled="hostBusy" :title="sv.url" @click="switchTo(sv.id)">
                <Server class="ic" />
                <span class="nm">{{ sv.name }}</span>
                <span v-if="sv.name !== hostOf(sv.url)" class="sub mono">{{ hostOf(sv.url) }}</span>
                <span class="grow" />
                <Check v-if="inUse === sv.id" class="ic in" />
              </button>
              <button
                v-if="inUse === 'here'"
                class="icon-btn"
                title="Move projects there"
                aria-label="Move projects there"
                :disabled="hostBusy"
                @click="openMove(sv.id)"
              >
                <FolderUp class="sm" />
              </button>
              <button class="icon-btn" title="Edit" aria-label="Edit" :disabled="hostBusy" @click="editServer(sv)"><Pencil class="sm" /></button>
              <button class="icon-btn" title="Remove" aria-label="Remove" :disabled="hostBusy" @click="removeServer(sv)"><Trash2 class="sm" /></button>
            </div>
          </div>
          <p v-if="hostError" class="d bad">{{ hostError }}</p>
          <div class="acts">
            <button class="btn" :disabled="hostBusy" @click="addServer"><Plus class="sm" />Add a server</button>
          </div>
        </template>
        <template v-else>
          <div class="pair">
            <div class="field">
              <label class="lbl" for="svc-name">Name</label>
              <input id="svc-name" v-model="form.name" class="input" spellcheck="false" :placeholder="hostOf(form.url) || 'Home server'" />
            </div>
            <div class="field wide">
              <label class="lbl" for="svc-url">Address</label>
              <input id="svc-url" v-model="form.url" class="input mono" spellcheck="false" placeholder="wss://cockpit.example.org" />
            </div>
          </div>
          <div class="pair">
            <div class="field">
              <label class="lbl" for="svc-token" title="COCKPIT_TOKEN on the server">Token</label>
              <input
                id="svc-token"
                v-model="form.token"
                class="input mono"
                type="password"
                autocomplete="off"
                :placeholder="form.id ? 'Saved' : ''"
              />
            </div>
            <div class="field">
              <label class="lbl" for="svc-ssh" title="For Open in IDE over Remote-SSH: a name from ~/.ssh/config, or user@host">SSH host</label>
              <input id="svc-ssh" v-model="form.ssh" class="input mono" spellcheck="false" placeholder="homeserver" />
            </div>
          </div>
          <p v-if="hostError" class="d bad">{{ hostError }}</p>
          <div class="acts">
            <span class="grow" />
            <button class="btn" :disabled="hostBusy" @click="form = null; hostError = ''">Cancel</button>
            <button v-if="form.id !== inUse" class="btn" :disabled="hostBusy || !form.url.trim()" @click="submit(false)">Save</button>
            <button class="btn primary" :disabled="hostBusy || !form.url.trim()" @click="submit(form.id !== inUse)">
              {{ form.id === inUse ? 'Save' : 'Save and use' }}
            </button>
          </div>
        </template>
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
          Nothing answers at {{ hostName() }}. Check the network and Tailscale, then Restart to try again.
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
        <span v-if="h?.intelOnArm" class="d warn" title="The Apple Silicon build runs it and its browser 2 to 3 times faster">
          Intel build, running under Rosetta.
          <a href="#" @click.prevent="openLink(RELEASES)">Get the Apple Silicon one</a>
        </span>
      </div>
      <button v-if="!reachable && remoteCore && !coreTarget.fromEnv" class="btn" :disabled="hostBusy" @click="switchTo(null)">
        Use this machine
      </button>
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

    <!-- Off the rail, where it sat among the window's acts: rare, and the
         service's own work. -->
    <div v-if="reachable" class="row">
      <div class="txt">
        <span class="t" title="Fetch from origin and check every repository again">Repositories</span>
      </div>
      <button class="btn" :disabled="rereading" @click="reread">
        <RefreshCw :class="{ spin: rereading }" />{{ rereading ? 'Re-reading…' : 'Re-read all' }}
      </button>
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
.d a { color: inherit; text-decoration: underline; }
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
.pair .field.wide { flex: 1.6; }

/* The list: one row per place the service can run, the one in use ticked. */
.servers { display: flex; flex-direction: column; gap: 2px; }
.srv-row { display: flex; align-items: center; gap: 2px; height: 36px; }
.srv {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 9px;
  height: 34px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  font-size: var(--fs-sm);
  color: var(--text-muted);
  text-align: left;
}
.srv:hover:not(:disabled) { background: var(--hover); color: var(--text); }
.srv.on { color: var(--text); cursor: default; }
.srv.on:hover { background: none; }
.srv .ic { width: 14px; height: 14px; flex: none; color: var(--text-dim); }
.srv .ic.in { color: var(--accent); }
.srv .nm { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.srv .sub { font-size: var(--fs-xs); color: var(--text-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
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
