<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { COMMIT_TYPES, CONTEXT_LIMITS, CONTEXT_LIMIT_DEFAULT, PAUSE_LIMITS, PAUSE_LIMIT_DEFAULT, commitMax, normalizeCommitRules, normalizePortRange } from '@cockpit/shared'
import type { CockpitSettings, CommitRules, EngineInfo } from '@cockpit/shared'
import {
  Activity, Bell, BellOff, Bot, ChevronRight, ListChecks, Sparkles, FolderOpen, FolderTree, GitCommitHorizontal, Hand, KeyRound, LoaderCircle, Mic, MonitorCog, Moon, SlidersHorizontal, Sun,
} from '@lucide/vue'
import DialogShell from './DialogShell.vue'
import ServicePanel from './ServicePanel.vue'
import AccountsPanel from './AccountsPanel.vue'
import SkillsPanel from './SkillsPanel.vue'
import StatusesPanel from './StatusesPanel.vue'
import DictationPanel from './DictationPanel.vue'
import { client, engineUpdates, engineUpdating, hostDictation, hostNotify, pickFolder, refreshStatus, saveSettings, serviceStale, setNotifyPref, setTheme, state, updateEngine } from '../core/store.js'

/**
 * §15 — "ce qui vit sur la machine" : settings that belong to this computer and
 * this person rather than to any repository. Anything a colleague would need
 * too belongs in the manifest instead.
 *
 * The sheet every other dialog is, with a section list down its left and one
 * row per setting. Nothing waits for a Save button: a choice is kept the
 * moment it is made, a typed value when the field is left, and the rules after
 * a short pause in typing. However the sheet closes, what is pending is kept.
 */

const SECTIONS = [
  { id: 'general' as const, label: 'General', icon: SlidersHorizontal },
  { id: 'agents' as const, label: 'Agents', icon: Bot },
  { id: 'accounts' as const, label: 'Accounts', icon: KeyRound },
  { id: 'skills' as const, label: 'Skills', icon: Sparkles },
  { id: 'projects' as const, label: 'Projects', icon: FolderTree },
  { id: 'statuses' as const, label: 'Statuses', icon: ListChecks },
  { id: 'commits' as const, label: 'Commits', icon: GitCommitHorizontal },
  ...(hostDictation ? [{ id: 'dictation' as const, label: 'Dictation', icon: Mic }] : []),
  { id: 'service' as const, label: 'Service', icon: Activity },
]

const THEMES = [
  { id: 'system', label: 'System', icon: MonitorCog },
  { id: 'light', label: 'Light', icon: Sun },
  { id: 'dark', label: 'Dark', icon: Moon },
] as const

const NOTIFY = [
  { id: 'all', label: 'All', title: 'Finished turns and approvals', icon: Bell },
  { id: 'approval', label: 'Approvals', title: 'Approvals only', icon: Hand },
  { id: 'off', label: 'Off', title: 'None', icon: BellOff },
] as const

const SCOPES = [
  { id: 'required', label: 'Required' },
  { id: 'optional', label: 'Optional' },
  { id: 'none', label: 'None' },
] as const

/** 200_000 → "200k"; null is the model's whole window. */
const LIMITS = CONTEXT_LIMITS.map((n) => ({
  value: n,
  label: n === null ? 'Full' : n / 1000 + 'k',
  title:
    n === null
      ? "The model's whole window"
      : 'Summarised past ' + n / 1000 + 'k tokens' + (n === CONTEXT_LIMIT_DEFAULT ? ' (the default)' : ''),
}))

async function setContextLimit(n: number | null) {
  if (state.settings && n !== state.settings.contextLimit) await saveSettings({ contextLimit: n })
}

/** The sizes past which a pause gets a conversation summarised; null is never. */
const PAUSES = PAUSE_LIMITS.map((n) => ({
  value: n,
  label: n === null ? 'Never' : n / 1000 + 'k',
  title:
    n === null
      ? 'Left as it is, however long the pause'
      : 'Summarised when left past ' + n / 1000 + 'k tokens' + (n === PAUSE_LIMIT_DEFAULT ? ' (the default)' : ''),
}))

async function setPauseLimit(n: number | null) {
  if (state.settings && n !== state.settings.pauseLimit) await saveSettings({ pauseLimit: n })
}

/** Out of step with this window, or not answering: the rail's dot says so too. */
const serviceTrouble = computed(() => serviceStale.value || (state.booted && state.connection === 'disconnected'))

const section = computed(() => SECTIONS.find((s) => s.id === state.settingsSection) ?? SECTIONS[0]!)

const devRootInput = ref('')
const ide = ref('')
const shell = ref('')
const portLo = ref('')
const portHi = ref('')
const reserved = ref('')
/** Said under the ports only while what is typed could not be kept. */
const portProblem = ref('')

/* ── agents: what the service found, and the PATH it gives them ── */
const engines = ref<EngineInfo[] | null>(null)
const ENGINE_NAMES: Record<string, string> = { claude: 'Claude Code', codex: 'Codex' }
const pathOpen = ref(false)
/** `/Users/me/.local/bin/claude` → `~/.local/bin/claude`. */
const tilde = (p: string) => p.replace(/^\/(Users|home)\/[^/]+/, '~')
/** What the engine offers, said once: the main models by name, the rest counted. */
function modelsLine(e: EngineInfo): string {
  const all = e.models ?? []
  if (!all.length) return ''
  const main = all.filter((m) => !m.more).map((m) => m.label)
  const more = all.length - main.length
  return main.join(', ') + (more ? ' +' + more : '')
}
async function loadEngines() {
  const [eng] = await Promise.all([client.call('agent.engines', undefined).catch(() => null), refreshStatus()])
  engines.value = eng
}
watch(
  () => state.settingsOpen && state.settingsSection === 'agents',
  (on) => {
    if (on) void loadEngines()
  },
  { immediate: true },
)
watch(engineUpdates, () => {
  if (engines.value) void loadEngines()
})
const pathEntries = computed(() => (state.status?.path ? state.status.path.split(/[:;]/).filter(Boolean) : []))
const rules = reactive<CommitRules>(normalizeCommitRules(null))
/** Set while the sheet loads its values, so the rules watcher does not save them back. */
let loading = false
/** A rules save waiting for the typing to stop. Declared before the watcher
 *  below, which runs at once and may save on its way. */
let rulesTimer: ReturnType<typeof setTimeout> | null = null

watch(
  () => state.settingsOpen,
  (open) => {
    if (!open) {
      // The window's Escape closes this sheet without asking it, so pending
      // values are kept here, on the way out, rather than by a close button.
      void saveDevRoot()
      void saveIde()
      void saveShell()
      void saveRules()
      return
    }
    loading = true
    devRootInput.value = state.settings?.devRoot ?? ''
    ide.value = state.settings?.ide ?? ''
    shell.value = state.settings?.shell ?? ''
    readPorts()
    Object.assign(rules, normalizeCommitRules(state.settings?.commitRules))
    queueMicrotask(() => { loading = false })
  },
  { immediate: true },
)

/* ── saving ─────────────────────────────────────────────────────────── */

async function saveDevRoot() {
  if (!state.settings) return
  const next = devRootInput.value.trim() || null
  if (next !== (state.settings.devRoot ?? null)) await saveSettings({ devRoot: next })
}

async function saveIde() {
  if (!state.settings) return
  const next = ide.value.trim()
  // The editor cannot be nothing; emptying the field puts the last one back.
  if (!next) ide.value = state.settings.ide
  else if (next !== state.settings.ide) await saveSettings({ ide: next })
}

async function saveShell() {
  if (!state.settings) return
  const next = shell.value.trim() || null
  if (next !== (state.settings.shell ?? null)) await saveSettings({ shell: next })
}

function readPorts() {
  const st = state.settings
  portLo.value = st ? String(st.portRange[0]) : ''
  portHi.value = st ? String(st.portRange[1]) : ''
  reserved.value = st ? st.portBlocklist.join(', ') : ''
  portProblem.value = ''
}

async function savePorts() {
  const st = state.settings
  if (!st) return
  const range = normalizePortRange([portLo.value, portHi.value])
  if (!range) {
    portProblem.value = 'Two ports between 1024 and 65535, at least 10 apart'
    return
  }
  const list = reserved.value
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number)
  if (list.some((n) => !Number.isInteger(n) || n < 1 || n > 65535)) {
    portProblem.value = 'Reserved ports are whole numbers, separated by commas'
    return
  }
  portProblem.value = ''
  const patch: Partial<CockpitSettings> = {}
  if (range[0] !== st.portRange[0] || range[1] !== st.portRange[1]) patch.portRange = range
  if (list.join(',') !== st.portBlocklist.join(',')) patch.portBlocklist = list
  if (Object.keys(patch).length && (await saveSettings(patch))) readPorts()
}

async function saveRules() {
  if (rulesTimer) clearTimeout(rulesTimer)
  rulesTimer = null
  if (!state.settings) return
  const next = normalizeCommitRules(rules)
  if (JSON.stringify(next) === JSON.stringify(normalizeCommitRules(state.settings.commitRules))) return
  await saveSettings({ commitRules: next })
}

watch(rules, () => {
  if (loading) return
  if (rulesTimer) clearTimeout(rulesTimer)
  rulesTimer = setTimeout(() => void saveRules(), 500)
}, { deep: true })

/* ── commit rules ───────────────────────────────────────────────────── */

function toggleType(t: string) {
  // Never none: a rule that allows no prefix is one no message can follow.
  if (rules.types.includes(t)) {
    if (rules.types.length > 1) rules.types = rules.types.filter((x) => x !== t)
  } else {
    rules.types = COMMIT_TYPES.filter((x) => x === t || rules.types.includes(x))
  }
}

/** A message these rules would let through, rebuilt as they change. */
const example = computed(() => {
  const type = rules.types.includes('fix') ? 'fix' : rules.types[0] ?? 'fix'
  const head = rules.scope === 'none' ? type : type + '(core)'
  const tail = rules.sentences === 2 ? '. Release it only once the turn is undone' : ''
  return head + ': keep the lease when a turn fails' + tail
})

/* ── the sheet ──────────────────────────────────────────────────────── */

async function browse() {
  const picked = await pickFolder({
    title: 'Dev folder',
    message: 'Pick the folder that holds one folder per project',
    buttonLabel: 'Use this folder',
    ...(devRootInput.value ? { defaultPath: devRootInput.value } : {}),
  })
  if (picked) {
    devRootInput.value = picked
    await saveDevRoot()
  }
}

function close() {
  state.settingsOpen = false
}

function blurOnEnter(e: KeyboardEvent) {
  ;(e.target as HTMLInputElement).blur()
}
</script>

<template>
  <DialogShell v-if="state.settingsOpen" :title="section.label" :width="760" :height="560" @close="close">
    <template #side>
      <span class="section-label side-h">Settings</span>
      <button
        v-for="s in SECTIONS"
        :key="s.id"
        class="nav"
        :class="{ on: section.id === s.id }"
        @click="state.settingsSection = s.id"
      >
        <component :is="s.icon" class="sm ic" />{{ s.label }}
        <i v-if="s.id === 'service' && serviceTrouble" class="flag" />
      </button>
      <span class="grow" />
      <span class="side-f" title="Kept in this machine's Cockpit folder, never in a repository">
        On this machine only
      </span>
    </template>

    <!-- General: this window and this machine -->
    <template v-if="section.id === 'general'">
      <div class="row">
        <div class="txt"><span class="t">Theme</span></div>
        <div class="seg">
          <button
            v-for="t in THEMES"
            :key="t.id"
            :class="{ on: state.theme === t.id }"
            @click="setTheme(t.id)"
          >
            <component :is="t.icon" class="sm" />{{ t.label }}
          </button>
        </div>
      </div>

      <div v-if="hostNotify" class="row">
        <div class="txt">
          <span class="t" title="A toast in the window, a system notification when Cockpit is in the background">Notifications</span>
        </div>
        <div class="seg">
          <button
            v-for="n in NOTIFY"
            :key="n.id"
            :class="{ on: state.notifications === n.id }"
            :title="n.title"
            @click="setNotifyPref(n.id)"
          >
            <component :is="n.icon" class="sm" />{{ n.label }}
          </button>
        </div>
      </div>

      <div class="row">
        <div class="txt">
          <span class="t">Editor</span>
          <span class="d"><span class="kbd">o</span> runs this command on the folder.</span>
        </div>
        <input
          v-model="ide"
          class="input mono narrow"
          spellcheck="false"
          placeholder="code"
          @change="saveIde"
          @keydown.enter="blurOnEnter"
        />
      </div>

      <div class="row">
        <div class="txt">
          <span class="t" title="Read when a terminal opens; one already open keeps its shell">Terminal shell</span>
        </div>
        <input
          v-model="shell"
          class="input mono narrow"
          spellcheck="false"
          placeholder="Login shell"
          @change="saveShell"
          @keydown.enter="blurOnEnter"
        />
      </div>
    </template>

    <!-- Agents: how a conversation runs, and what runs it -->
    <template v-else-if="section.id === 'agents'">
      <div class="row stack">
        <div class="txt">
          <span
            class="t"
            title="Every call of a turn reads the whole context again, so a long conversation costs more with each one. Past the limit it is summarised; its memory keeps the rest."
          >Context limit</span>
          <span class="d">Past it, a conversation is summarised. Smaller costs less.</span>
        </div>
        <div class="seg wide">
          <button
            v-for="o in LIMITS"
            :key="String(o.value)"
            :class="{ on: (state.settings?.contextLimit ?? null) === o.value, def: o.value === CONTEXT_LIMIT_DEFAULT }"
            :title="o.title"
            @click="setContextLimit(o.value)"
          >
            {{ o.label }}
          </button>
        </div>
      </div>

      <div class="row stack">
        <div class="txt">
          <span
            class="t"
            title="The engine forgets a conversation it has not read for an hour, and reading it all again is the expensive part. A few minutes before that, a large one is summarised while it is still cheap. One marked Done is left alone."
          >Summarise after a pause</span>
          <span class="d">Left for almost an hour past this size, so coming back costs less.</span>
        </div>
        <div class="seg wide">
          <button
            v-for="o in PAUSES"
            :key="String(o.value)"
            :class="{ on: (state.settings?.pauseLimit ?? null) === o.value, def: o.value === PAUSE_LIMIT_DEFAULT }"
            :title="o.title"
            @click="setPauseLimit(o.value)"
          >
            {{ o.label }}
          </button>
        </div>
      </div>

      <div v-for="e in engines ?? []" :key="e.id" class="row">
        <div class="txt">
          <span class="t">{{ ENGINE_NAMES[e.id] ?? e.id }}<span v-if="e.version" class="ver">{{ e.version }}</span></span>
          <span v-if="e.available" class="d">
            <code class="mono" :title="e.bin">{{ tilde(e.bin) }}</code>
          </span>
          <span v-else class="d">Not on the search path below.</span>
          <span v-if="modelsLine(e)" class="d" :title="(e.models ?? []).map((m) => m.label).join(', ')">{{ modelsLine(e) }}</span>
        </div>
        <button
          v-if="e.updatable"
          class="btn"
          :disabled="engineUpdating"
          title="Install the latest version, with any new models"
          @click="updateEngine"
        >
          <LoaderCircle v-if="engineUpdating" class="spin" />{{ engineUpdating ? 'Updating…' : 'Update' }}
        </button>
        <span class="state" :class="{ on: e.available }"><i />{{ e.available ? 'Ready' : 'Not found' }}</span>
      </div>
      <div v-if="!engines" class="row"><span class="d">Asking the service…</span></div>

      <div v-if="pathEntries.length" class="row stack">
        <div class="head-row">
          <button class="fold" :class="{ open: pathOpen }" @click="pathOpen = !pathOpen">
            <ChevronRight class="sm" />
            <span class="t" title="Where the service looks for engines, and the PATH every agent and server it starts gets">Search path</span>
          </button>
          <span class="grow" />
          <span class="count">{{ pathEntries.length }} folders</span>
        </div>
        <div v-if="pathOpen" class="list">
          <code v-for="(p, k) in pathEntries" :key="k" class="mono lrow" :title="p">{{ tilde(p) }}</code>
        </div>
      </div>
    </template>

    <!-- Projects: where they go, and what their servers get -->
    <template v-else-if="section.id === 'projects'">
      <div class="row stack">
        <div class="txt">
          <span class="t" title="Dev/Project/repo/.git, never Dev/Project/.git">Dev folder</span>
          <span v-if="!state.settings?.devRoot && state.suggestedDevRoot" class="d">
            Suggested from where your projects already sit.
          </span>
        </div>
        <div class="pair">
          <input
            v-model="devRootInput"
            class="input mono"
            spellcheck="false"
            :placeholder="state.suggestedDevRoot ?? '/Users/you/Dev'"
            title="Where new projects are created"
            @change="saveDevRoot"
            @keydown.enter="blurOnEnter"
          />
          <button class="btn" title="Choose a folder" @click="browse"><FolderOpen />Browse</button>
        </div>
      </div>

      <div class="row" :class="{ stack: !!portProblem }">
        <div class="head-row">
          <div class="txt">
            <span class="t" title="Handed out to servers as they start. A port already given keeps its number.">Server ports</span>
          </div>
          <div class="range">
            <input v-model="portLo" class="input mono port" inputmode="numeric" @change="savePorts" @keydown.enter="blurOnEnter" />
            <span class="to">to</span>
            <input v-model="portHi" class="input mono port" inputmode="numeric" @change="savePorts" @keydown.enter="blurOnEnter" />
          </div>
        </div>
      </div>

      <div class="row" :class="{ stack: !!portProblem }">
        <div class="head-row">
          <div class="txt">
            <span class="t" title="Never handed out: something else on this machine owns them">Reserved ports</span>
          </div>
          <input
            v-model="reserved"
            class="input mono narrow"
            spellcheck="false"
            placeholder="8081, 3000"
            @change="savePorts"
            @keydown.enter="blurOnEnter"
          />
        </div>
        <span v-if="portProblem" class="problem">{{ portProblem }}</span>
      </div>
    </template>

    <!-- Service: what the window is talking to, and the one fix. -->
    <AccountsPanel v-else-if="section.id === 'accounts'" />
    <SkillsPanel v-else-if="section.id === 'skills'" />
    <StatusesPanel v-else-if="section.id === 'statuses'" />
    <DictationPanel v-else-if="section.id === 'dictation'" />
    <ServicePanel v-else-if="section.id === 'service'" />

    <!-- Commits: read by Draft only; a typed message is never checked. -->
    <template v-else>
      <div class="row" :class="{ stack: rules.on }">
        <div class="head-row">
          <div class="txt">
            <span class="t">Rules for Draft</span>
            <span class="d">
              {{ rules.on ? 'Draft follows these in every repository.' : 'Off: one line, in the style of the repository\'s recent commits.' }}
            </span>
          </div>
          <div class="seg">
            <button :class="{ on: !rules.on }" @click="rules.on = false">Off</button>
            <button :class="{ on: rules.on }" @click="rules.on = true">On</button>
          </div>
        </div>
        <code v-if="rules.on" class="ex mono" title="A message these rules allow">{{ example }}</code>
      </div>

      <template v-if="rules.on">
        <div class="row stack">
          <div class="txt"><span class="t">Types</span></div>
          <div class="chips">
            <button
              v-for="t in COMMIT_TYPES"
              :key="t"
              class="tchip mono"
              :class="{ off: !rules.types.includes(t) }"
              :title="rules.types.includes(t) ? 'Allowed. Click to leave it out' : 'Left out. Click to allow it'"
              @click="toggleType(t)"
            >{{ t }}</button>
          </div>
        </div>

        <div class="row">
          <div class="txt">
            <span class="t">Scope</span>
            <span class="d">The <code class="mono">(core)</code> after the type.</span>
          </div>
          <div class="seg">
            <button
              v-for="o in SCOPES"
              :key="o.id"
              :class="{ on: rules.scope === o.id }"
              @click="rules.scope = o.id"
            >{{ o.label }}</button>
          </div>
        </div>

        <div class="row">
          <div class="txt">
            <span class="t">Length</span>
            <span class="d">At most {{ commitMax(rules) }} characters.</span>
          </div>
          <div class="seg">
            <button :class="{ on: rules.sentences === 1 }" @click="rules.sentences = 1">1 sentence</button>
            <button :class="{ on: rules.sentences === 2 }" @click="rules.sentences = 2">2 sentences</button>
          </div>
        </div>

        <div class="row">
          <div class="txt"><span class="t">Language</span></div>
          <input v-model="rules.language" class="input narrow" spellcheck="false" placeholder="English" />
        </div>

        <div class="row">
          <div class="txt"><span class="t">Leave out</span></div>
          <div class="checks">
            <label class="check">
              <input v-model="rules.noTickets" type="checkbox" />
              <span>Ticket numbers <code class="mono">(#123)</code></span>
            </label>
            <label class="check">
              <input v-model="rules.noEmoji" type="checkbox" />
              <span>Emoji</span>
            </label>
          </div>
        </div>

        <div class="row stack">
          <div class="txt"><span class="t">Other rules</span></div>
          <textarea v-model="rules.extra" class="input ta" rows="3" spellcheck="false" placeholder="One rule per line" />
        </div>
      </template>
    </template>
  </DialogShell>
</template>

<style scoped>
.grow { flex: 1; }

/* ── the section list: the palette's rows, at the palette's numbers ── */
.side-h { padding: 2px 10px 12px; }
.nav {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  font-size: var(--fs-sm);
  text-align: left;
  color: var(--text-muted);
}
.nav:hover { background: var(--hover); color: var(--text); }
.nav.on { background: var(--selected); color: var(--text); }
.ic { flex: none; color: var(--text-dim); opacity: 0.8; }
.nav.on .ic { color: var(--accent); opacity: 1; }
.side-f { padding: 0 10px; font-size: var(--fs-xs); color: var(--text-dim); }
.flag { width: 6px; height: 6px; margin-left: auto; border-radius: 50%; background: var(--warn); }

/* ── one setting: the project sheet's row — what it is, then the control ── */
.row {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 14px 0;
  border-bottom: 1px solid var(--line-overlay);
}
.row:first-child { padding-top: 0; }
.row:last-child { border-bottom: none; }
.row > .seg, .row > .narrow, .row > .checks, .row > .btn { flex: none; }
/* The control under the words, full width: a path, a list, a box. */
.row.stack { flex-direction: column; align-items: stretch; gap: 10px; }
.head-row { display: flex; align-items: center; gap: 16px; }
.row > .head-row { flex: 1; min-width: 0; }
.txt { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.t { font-size: var(--fs-sm); font-weight: 600; color: var(--text); }
.ver { margin-left: 8px; font-size: var(--fs-xs); font-weight: 400; color: var(--text-dim); }
.d { font-size: var(--fs-xs); line-height: 1.5; color: var(--text-dim); }
.d code, .check code { color: var(--text-muted); }

.pair { display: flex; align-items: center; gap: 8px; }
.pair .input { flex: 1; min-width: 0; }
.pair .btn { flex: none; }
.narrow { width: 180px; }
.seg.wide { display: flex; }
.seg.wide > button { flex: 1; justify-content: center; padding: 0 4px; }
/* The default, marked once and quietly: a dot under its label. */
.seg.wide > button.def { position: relative; }
.seg.wide > button.def::after {
  content: '';
  position: absolute;
  bottom: 2px;
  left: 50%;
  width: 3px;
  height: 3px;
  margin-left: -1.5px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.6;
}
.range { display: flex; align-items: center; gap: 8px; flex: none; }
.port { width: 82px; text-align: center; }
.to { font-size: var(--fs-xs); color: var(--text-dim); }
.problem { font-size: var(--fs-xs); color: var(--warn); }

/* Ready or not: a dot and a word, the way Service says Running. */
.state { flex: none; display: inline-flex; align-items: center; gap: 7px; font-size: var(--fs-xs); color: var(--text-dim); }
.state i { width: 7px; height: 7px; border-radius: 50%; background: var(--line-strong); }
.state.on { color: var(--text-muted); }
.state.on i { background: var(--ok); }
.d code { font-size: var(--fs-xs); color: var(--text-muted); overflow-wrap: anywhere; }

.fold { display: inline-flex; align-items: center; gap: 4px; margin-left: -4px; color: var(--text-dim); }
.fold .lucide { transition: transform var(--dur-1) var(--ease-soft); }
.fold.open .lucide { transform: rotate(90deg); }
.count { font-size: var(--fs-xs); color: var(--text-dim); }

/* A list in a sunken well, GroupDialog's: one folder per line. */
.list {
  display: flex;
  flex-direction: column;
  max-height: 200px;
  overflow-y: auto;
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
  border: 1px solid var(--line-soft);
}
.lrow {
  display: block;
  flex: none;
  padding: 5px 11px;
  font-size: var(--fs-xs);
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lrow + .lrow { border-top: 1px solid var(--line-soft); }
.ta { resize: vertical; line-height: 1.5; }

.ex {
  padding: 9px 11px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--bg-sunken);
  font-size: var(--fs-xs);
  line-height: 1.6;
  color: var(--text-muted);
  overflow-wrap: anywhere;
}

/* Allowed or left out: the project sheet's tracked / untracked chips. Neutral
   on purpose — tokens.css spends colour on meaning, and a rule is not one. */
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.tchip {
  display: inline-flex;
  align-items: center;
  padding: 3px 9px;
  border-radius: 999px;
  background: var(--hover);
  color: var(--text-muted);
  font-size: var(--fs-xs);
}
.tchip:hover { background: var(--active); color: var(--text); }
.tchip.off { background: none; box-shadow: inset 0 0 0 1px var(--line); color: var(--text-dim); }
.tchip.off:hover { color: var(--text-muted); }

.checks { display: flex; align-items: center; gap: 16px; }
.check {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-sm);
  color: var(--text-muted);
}
</style>
