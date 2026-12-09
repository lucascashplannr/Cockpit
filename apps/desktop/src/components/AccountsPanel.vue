<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ChevronRight, ExternalLink, GitPullRequest, Pencil, Plus, RefreshCw, Sparkles, SquareTerminal, Star, Ticket, Trash2 } from '@lucide/vue'
import type { Account, AccountKind, AccountSignIn } from '@cockpit/shared'
import { client, loadAccounts, openLink, remoteCore, state, useAccount } from '../core/store.js'

/**
 * Settings › Accounts: every account Cockpit works as, in one list.
 *
 * Agents run conversations, and there can be several of each: a personal
 * Claude and a work one, a Codex beside them. Code hosts answer pull
 * requests, Jira answers tickets. Who each project and topic starts its
 * conversations as is chosen at the foot.
 *
 * Tokens go to the service and never come back: a saved one is only ever
 * replaced. An agent's sign-in is the engine's own, run by the service in the
 * account's folder, so it works the same when the service is on a server.
 */

const accounts = computed(() => state.accounts?.accounts ?? [])
const uses = computed(() => state.accounts?.uses ?? { default: null, projects: {}, topics: {} })
const agents = computed(() => accounts.value.filter((a) => a.kind === 'claude' || a.kind === 'codex'))
const hosts = computed(() => accounts.value.filter((a) => a.kind === 'github' || a.kind === 'bitbucket'))
const trackers = computed(() => accounts.value.filter((a) => a.kind === 'jira'))
const boards = computed(() => accounts.value.filter((a) => a.kind === 'trello'))
const codexThere = computed(() => agents.value.some((a) => a.kind === 'codex' && !a.missing))

const KIND: Record<AccountKind, string> = { claude: 'Claude', codex: 'Codex', github: 'GitHub', bitbucket: 'Bitbucket', jira: 'Jira', trello: 'Trello' }
const ICON = { claude: Sparkles, codex: SquareTerminal, github: GitPullRequest, bitbucket: GitPullRequest, jira: Ticket, trello: Ticket }

const refreshing = ref(false)
async function refresh() {
  refreshing.value = true
  await loadAccounts(true)
  refreshing.value = false
}
onMounted(() => void refresh())

/** The default agent account: the one set, or the machine's Claude login. */
const defaultId = computed(() => uses.value.default ?? 'claude')

function sub(a: Account): string {
  if (a.missing) return 'Not installed where the service runs'
  if (!a.signedIn) return a.problem ?? 'Signed out'
  return [a.identity, a.plan, a.kind === 'github' || a.kind === 'bitbucket' || a.kind === 'jira' ? a.host?.replace(/^https?:\/\//, '') : null]
    .filter(Boolean)
    .join(' · ')
}

/* ── the form: one at a time, in place of the list it belongs to ──────── */

type Form =
  | { mode: 'agent'; kind: 'claude' | 'codex'; accountId: string | null; name: string; machine: boolean }
  | { mode: 'token'; kind: 'github' | 'bitbucket' | 'jira' | 'trello'; accountId: string | null; name: string; host: string; user: string; token: string }

const form = ref<Form | null>(null)
const error = ref('')
const busy = ref(false)

function addAgent(kind: 'claude' | 'codex') {
  stopFlow()
  error.value = ''
  form.value = { mode: 'agent', kind, accountId: null, name: '', machine: false }
}

function addToken(kind: 'github' | 'bitbucket' | 'jira' | 'trello') {
  stopFlow()
  error.value = ''
  form.value = {
    mode: 'token',
    kind,
    accountId: null,
    name: '',
    host: kind === 'github' ? 'github.com' : kind === 'bitbucket' ? 'bitbucket.org/' : kind === 'trello' ? 'trello.com' : '',
    user: '',
    token: '',
  }
}

function edit(a: Account) {
  stopFlow()
  error.value = ''
  if (a.kind === 'claude' || a.kind === 'codex') {
    form.value = { mode: 'agent', kind: a.kind, accountId: a.id, name: a.name, machine: a.machine }
  } else {
    form.value = {
      mode: 'token',
      kind: a.kind,
      accountId: a.id,
      name: a.name,
      host: a.host?.replace(/^https?:\/\//, '') ?? '',
      // Trello's `user` is the API key, which the window is never sent: empty keeps it.
      user: a.kind === 'github' || a.kind === 'trello' ? '' : (a.identity ?? ''),
      token: '',
    }
  }
}

function close() {
  stopFlow()
  form.value = null
  error.value = ''
}

/** Where each service makes the token it wants. */
const TOKEN_PAGE: Record<'github' | 'bitbucket' | 'jira' | 'trello', string> = {
  github: 'https://github.com/settings/tokens/new?scopes=repo&description=Cockpit',
  bitbucket: 'https://id.atlassian.com/manage-profile/security/api-tokens',
  jira: 'https://id.atlassian.com/manage-profile/security/api-tokens',
  /** Trello's API keys live with a Power-Up of yours; its page links the token. */
  trello: 'https://trello.com/power-ups/admin',
}

/** The page that makes a Trello token for the key typed, read and write, never expiring. */
function trelloTokenPage(key: string): string {
  return 'https://trello.com/1/authorize?expiration=never&scope=read,write&response_type=token&name=Cockpit&key=' + encodeURIComponent(key.trim())
}

async function saveToken() {
  const f = form.value
  if (!f || f.mode !== 'token') return
  busy.value = true
  error.value = ''
  const r = await client
    .call('accounts.saveToken', {
      kind: f.kind,
      accountId: f.accountId ?? undefined,
      name: f.name,
      host: f.host,
      user: f.user,
      token: f.token,
    })
    .catch((e: Error) => ({ ok: false as const, reason: e.message }))
  busy.value = false
  if (!r.ok) {
    error.value = r.reason
    return
  }
  state.accounts = r.state
  close()
}

async function renameOnly() {
  const f = form.value
  if (!f || !f.accountId) return
  busy.value = true
  const r = await client.call('accounts.rename', { accountId: f.accountId, name: f.name }).catch(() => null)
  busy.value = false
  if (r) state.accounts = r
  close()
}

/* ── signing an agent in ──────────────────────────────────────────────── */

const flow = ref<AccountSignIn | null>(null)
const code = ref('')
let poll: ReturnType<typeof setInterval> | null = null

function stopFlow() {
  if (poll) clearInterval(poll)
  poll = null
  if (flow.value && (flow.value.state === 'starting' || flow.value.state === 'waiting')) {
    void client.call('accounts.signInCancel', { id: flow.value.id }).catch(() => {})
  }
  flow.value = null
  code.value = ''
}
onBeforeUnmount(stopFlow)

async function signIn() {
  const f = form.value
  if (!f || f.mode !== 'agent') return
  busy.value = true
  error.value = ''
  // A new account's name, or a renamed one's, is kept before the sign-in.
  if (f.accountId && f.name.trim()) await client.call('accounts.rename', { accountId: f.accountId, name: f.name }).catch(() => null)
  const r = await client
    .call('accounts.signIn', {
      kind: f.kind,
      name: f.name,
      accountId: f.accountId ?? undefined,
      // On the window's own machine the engine opens the browser itself and
      // catches the answer, so no code needs pasting.
      openHere: !remoteCore,
    })
    .catch((e: Error) => ({ ok: false as const, reason: e.message }))
  busy.value = false
  if (!r.ok) {
    error.value = r.reason
    return
  }
  flow.value = r.signIn
  // On a server nothing opens a browser: the window does.
  if (remoteCore && r.signIn.url) openLink(r.signIn.url)
  poll = setInterval(() => void follow(), 1000)
}

async function follow() {
  if (!flow.value) return
  const s = await client.call('accounts.signInState', { id: flow.value.id }).catch(() => null)
  if (!s) return
  const hadUrl = !!flow.value.url
  flow.value = s
  if (remoteCore && !hadUrl && s.url) openLink(s.url)
  if (s.state === 'done') {
    if (poll) clearInterval(poll)
    poll = null
    await loadAccounts(true)
    flow.value = null
    form.value = null
  } else if (s.state === 'failed') {
    if (poll) clearInterval(poll)
    poll = null
    error.value = s.error ?? 'The sign-in did not finish.'
    flow.value = null
    await loadAccounts()
  }
}

async function sendCode() {
  if (!flow.value || !code.value.trim()) return
  const r = await client.call('accounts.signInCode', { id: flow.value.id, code: code.value }).catch((e: Error) => ({ ok: false as const, reason: e.message }))
  if (!r.ok) error.value = r.reason
  else code.value = ''
}

/* ── the rest of a row ────────────────────────────────────────────────── */

function remove(a: Account) {
  state.pendingConfirm = {
    title: 'Remove ' + a.name + '?',
    body: [
      a.kind === 'claude' || a.kind === 'codex'
        ? 'It is signed out and its folder removed. Conversations that ran as it go on as the default account.'
        : 'Its token is removed from this machine. The ' + KIND[a.kind] + ' account itself is not touched.',
    ],
    verb: 'Remove',
    done: a.name + ' removed',
    danger: true,
    run: async () => {
      const r = await client.call('accounts.remove', { accountId: a.id }).catch((e: Error) => ({ ok: false as const, reason: e.message }))
      if (!r.ok) {
        error.value = r.reason
        return false
      }
      state.accounts = r.state
      return true
    },
  }
}

async function makeDefault(a: Account) {
  if (a.id === defaultId.value) return
  await useAccount('default', undefined, a.machine && a.kind === 'claude' ? null : a.id)
}

/* ── who each project and topic starts as ─────────────────────────────── */

/** Worth asking only once there is more than one account to be. */
const choosing = computed(() => agents.value.filter((a) => !a.missing).length > 1)
const usable = computed(() => agents.value.filter((a) => !a.missing))
const projects = computed(() => state.projects)
function topicsOf(projectId: string) {
  return state.topics.filter((t) => t.projectId === projectId && !t.derived && t.state !== 'closed')
}
function nameOf(id: string | null | undefined): string {
  return agents.value.find((a) => a.id === id)?.name ?? 'the default'
}
/** A project's topics are folded; one with its own account always shows. */
const openProjects = ref(new Set<string>())
function toggleTopics(id: string) {
  const next = new Set(openProjects.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  openProjects.value = next
}
function shownTopics(projectId: string) {
  const all = topicsOf(projectId)
  return openProjects.value.has(projectId) ? all : all.filter((t) => uses.value.topics[t.id])
}

/** Straight to the engine's sign-in, from the row. */
async function signInRow(a: Account) {
  edit(a)
  await signIn()
}

async function pick(scope: 'project' | 'topic', id: string, value: string) {
  await useAccount(scope, id, value || null)
}

// The Tickets picker's Connect row lands here with the tracker's form open. Last in
// the script: an immediate watch runs at once, and `addToken` reads refs declared above.
watch(
  () => state.accountsAdd,
  (k) => {
    if (!k) return
    state.accountsAdd = null
    addToken(k)
  },
  { immediate: true },
)
</script>

<template>
  <div class="acc">
    <!-- Agents -->
    <div class="row stack">
      <div class="head-row">
        <span class="t">Agents</span>
        <span class="grow" />
        <button class="icon-btn" :title="refreshing ? 'Asking…' : 'Ask again who is signed in'" @click="refresh">
          <RefreshCw class="sm" :class="{ spin: refreshing }" />
        </button>
        <button class="btn" :disabled="busy" @click="addAgent('claude')"><Plus class="sm" />Claude</button>
        <button v-if="codexThere" class="btn" :disabled="busy" @click="addAgent('codex')"><Plus class="sm" />Codex</button>
      </div>

      <div v-if="form?.mode === 'agent'" class="well">
        <div class="field">
          <label class="lbl" for="acc-name">Name</label>
          <input
            id="acc-name"
            v-model="form.name"
            class="input"
            spellcheck="false"
            :placeholder="form.machine ? 'This machine' : form.kind === 'claude' ? 'Personal, Work…' : 'Codex'"
            :disabled="!!flow"
          />
        </div>
        <template v-if="flow">
          <p class="d">
            {{ flow.state === 'starting' ? 'Starting the sign-in…' : remoteCore ? 'Sign in on the page that opened, then paste the code it shows.' : 'Sign in on the page that opened. If it shows a code, paste it here.' }}
          </p>
          <div v-if="flow.userCode" class="code mono">{{ flow.userCode }}</div>
          <div class="acts">
            <button v-if="flow.url" class="btn" @click="openLink(flow.url)"><ExternalLink class="sm" />Open the page</button>
            <template v-if="form.kind === 'claude'">
              <input v-model="code" class="input mono grow" spellcheck="false" autocomplete="off" placeholder="Code" @keydown.enter="sendCode" />
              <button class="btn" :disabled="!code.trim()" @click="sendCode">Send</button>
            </template>
          </div>
        </template>
        <p v-if="error" class="d bad">{{ error }}</p>
        <div class="acts">
          <span class="grow" />
          <button class="btn" @click="close">Cancel</button>
          <button v-if="form.accountId && !flow" class="btn" :disabled="busy || !form.name.trim()" @click="renameOnly">Save</button>
          <button v-if="!flow" class="btn primary" :disabled="busy" @click="signIn">
            {{ form.accountId ? 'Sign in again' : 'Sign in' }}
          </button>
        </div>
      </div>

      <div class="list">
        <div v-for="a in agents" :key="a.id" class="acc-row">
          <component :is="ICON[a.kind]" class="ic kind" />
          <div class="who">
            <span class="nm">{{ a.name }}<span v-if="codexThere" class="kd"> · {{ KIND[a.kind] }}</span></span>
            <span class="sub" :class="{ bad: !a.signedIn }">{{ sub(a) }}</span>
          </div>
          <button v-if="!a.signedIn && !a.missing" class="btn" :disabled="busy || !!flow" @click="signInRow(a)">Sign in</button>
          <button
            class="icon-btn"
            :class="{ on: a.id === defaultId }"
            :title="a.id === defaultId ? 'The default for new conversations' : 'Make it the default for new conversations'"
            :disabled="!a.signedIn && a.id !== defaultId"
            @click="makeDefault(a)"
          >
            <Star class="sm" />
          </button>
          <button class="icon-btn" title="Edit" aria-label="Edit" @click="edit(a)"><Pencil class="sm" /></button>
          <button v-if="!a.machine" class="icon-btn" title="Remove" aria-label="Remove" @click="remove(a)"><Trash2 class="sm" /></button>
          <span v-else class="icon-btn ghost" />
        </div>
      </div>
    </div>

    <!-- Code hosts -->
    <div class="row stack">
      <div class="head-row">
        <span class="t" title="For pull requests: opening, reading and merging them">Code hosts</span>
        <span class="grow" />
        <button class="btn" :disabled="busy" @click="addToken('github')"><Plus class="sm" />GitHub</button>
        <button class="btn" :disabled="busy" @click="addToken('bitbucket')"><Plus class="sm" />Bitbucket</button>
      </div>
      <div v-if="form?.mode === 'token' && (form.kind === 'github' || form.kind === 'bitbucket')" class="well">
        <div class="pair">
          <div class="field">
            <label class="lbl" for="acc-tname">Name</label>
            <input id="acc-tname" v-model="form.name" class="input" spellcheck="false" :placeholder="KIND[form.kind]" />
          </div>
          <div class="field wide">
            <label class="lbl" for="acc-host" title="A workspace or owner, or the whole host">For</label>
            <input
              id="acc-host"
              v-model="form.host"
              class="input mono"
              spellcheck="false"
              :placeholder="form.kind === 'github' ? 'github.com/owner' : 'bitbucket.org/workspace'"
            />
          </div>
        </div>
        <div class="pair">
          <div v-if="form.kind === 'bitbucket'" class="field">
            <label class="lbl" for="acc-user">Atlassian email</label>
            <input id="acc-user" v-model="form.user" class="input" spellcheck="false" autocomplete="off" />
          </div>
          <div class="field" :class="{ wide: form.kind === 'bitbucket' }">
            <label class="lbl" for="acc-token">Token</label>
            <input id="acc-token" v-model="form.token" class="input mono" type="password" autocomplete="off" :placeholder="form.accountId ? 'Saved' : ''" />
          </div>
        </div>
        <p v-if="error" class="d bad">{{ error }}</p>
        <div class="acts">
          <button class="btn" @click="openLink(TOKEN_PAGE[form.kind])"><ExternalLink class="sm" />Make a token</button>
          <span class="grow" />
          <button class="btn" @click="close">Cancel</button>
          <button class="btn primary" :disabled="busy || (!form.token.trim() && !form.accountId)" @click="saveToken">
            {{ busy ? 'Checking…' : 'Save' }}
          </button>
        </div>
      </div>
      <div class="list">
        <div v-for="a in hosts" :key="a.id" class="acc-row">
          <component :is="ICON[a.kind]" class="ic kind" />
          <div class="who">
            <span class="nm">{{ a.name }}</span>
            <span class="sub" :class="{ bad: !a.signedIn }">{{ sub(a) }}</span>
          </div>
          <button class="icon-btn" title="Edit" aria-label="Edit" @click="edit(a)"><Pencil class="sm" /></button>
          <button class="icon-btn" title="Remove" aria-label="Remove" @click="remove(a)"><Trash2 class="sm" /></button>
        </div>
        <p v-if="!hosts.length && !(form?.mode === 'token' && (form.kind === 'github' || form.kind === 'bitbucket'))" class="d">None. Pull requests use the token git pushes with.</p>
      </div>
    </div>

    <!-- Jira -->
    <div class="row stack">
      <div class="head-row">
        <span class="t">Jira</span>
        <span class="grow" />
        <button class="btn" :disabled="busy" @click="addToken('jira')"><Plus class="sm" />Jira</button>
      </div>
      <div v-if="form?.mode === 'token' && form.kind === 'jira'" class="well">
        <div class="pair">
          <div class="field wide">
            <label class="lbl" for="acc-site">Site</label>
            <input id="acc-site" v-model="form.host" class="input mono" spellcheck="false" placeholder="yourteam.atlassian.net" :disabled="!!form.accountId" />
          </div>
          <div class="field">
            <label class="lbl" for="acc-jname">Name</label>
            <input id="acc-jname" v-model="form.name" class="input" spellcheck="false" />
          </div>
        </div>
        <div class="pair">
          <div class="field">
            <label class="lbl" for="acc-jemail">Atlassian email</label>
            <input id="acc-jemail" v-model="form.user" class="input" spellcheck="false" autocomplete="off" />
          </div>
          <div class="field wide">
            <label class="lbl" for="acc-jtoken">Token</label>
            <input id="acc-jtoken" v-model="form.token" class="input mono" type="password" autocomplete="off" :placeholder="form.accountId ? 'Saved' : ''" />
          </div>
        </div>
        <p v-if="error" class="d bad">{{ error }}</p>
        <div class="acts">
          <button class="btn" @click="openLink(TOKEN_PAGE.jira)"><ExternalLink class="sm" />Make a token</button>
          <span class="grow" />
          <button class="btn" @click="close">Cancel</button>
          <button class="btn primary" :disabled="busy" @click="saveToken">{{ busy ? 'Checking…' : 'Save' }}</button>
        </div>
      </div>
      <div class="list">
        <div v-for="a in trackers" :key="a.id" class="acc-row">
          <component :is="ICON[a.kind]" class="ic kind" />
          <div class="who">
            <span class="nm">{{ a.name }}</span>
            <span class="sub">{{ sub(a) }}</span>
          </div>
          <button class="icon-btn" title="Edit" aria-label="Edit" @click="edit(a)"><Pencil class="sm" /></button>
          <button class="icon-btn" title="Remove" aria-label="Remove" @click="remove(a)"><Trash2 class="sm" /></button>
        </div>
        <p v-if="!trackers.length && !(form?.mode === 'token' && form.kind === 'jira')" class="d">None.</p>
      </div>
    </div>

    <!-- Trello: one account for every board -->
    <div class="row stack">
      <div class="head-row">
        <span class="t">Trello</span>
        <span class="grow" />
        <button v-if="!boards.length" class="btn" :disabled="busy" @click="addToken('trello')"><Plus class="sm" />Trello</button>
      </div>
      <div v-if="form?.mode === 'token' && form.kind === 'trello'" class="well">
        <div class="pair">
          <div class="field wide">
            <label class="lbl" for="acc-tkey">API key</label>
            <input
              id="acc-tkey"
              v-model="form.user"
              class="input mono"
              spellcheck="false"
              autocomplete="off"
              :placeholder="form.accountId ? 'Saved' : ''"
            />
          </div>
          <div class="field">
            <label class="lbl" for="acc-tname">Name</label>
            <input id="acc-tname" v-model="form.name" class="input" spellcheck="false" />
          </div>
        </div>
        <div class="field">
          <label class="lbl" for="acc-ttoken">Token</label>
          <input id="acc-ttoken" v-model="form.token" class="input mono" type="password" autocomplete="off" :placeholder="form.accountId ? 'Saved' : ''" />
        </div>
        <p v-if="error" class="d bad">{{ error }}</p>
        <div class="acts">
          <button class="btn" title="Under a Power-Up of yours" @click="openLink(TOKEN_PAGE.trello)"><ExternalLink class="sm" />Get a key</button>
          <button class="btn" :disabled="!form.user.trim()" title="For the API key above" @click="openLink(trelloTokenPage(form.user))">
            <ExternalLink class="sm" />Make a token
          </button>
          <span class="grow" />
          <button class="btn" @click="close">Cancel</button>
          <button class="btn primary" :disabled="busy" @click="saveToken">{{ busy ? 'Checking…' : 'Save' }}</button>
        </div>
      </div>
      <div class="list">
        <div v-for="a in boards" :key="a.id" class="acc-row">
          <component :is="ICON[a.kind]" class="ic kind" />
          <div class="who">
            <span class="nm">{{ a.name }}</span>
            <span class="sub">{{ sub(a) }}</span>
          </div>
          <button class="icon-btn" title="Edit" aria-label="Edit" @click="edit(a)"><Pencil class="sm" /></button>
          <button class="icon-btn" title="Remove" aria-label="Remove" @click="remove(a)"><Trash2 class="sm" /></button>
        </div>
        <p v-if="!boards.length && !(form?.mode === 'token' && form.kind === 'trello')" class="d">None.</p>
      </div>
    </div>

    <!-- Who each project and topic starts as -->
    <div v-if="choosing" class="row stack last">
      <div class="head-row">
        <span class="t" title="What a new conversation runs as there. The composer can still pick another.">Used for</span>
      </div>
      <div class="list">
        <template v-for="p in projects" :key="p.id">
          <div class="use-row">
            <button v-if="topicsOf(p.id).length" class="fold" :class="{ open: openProjects.has(p.id) }" :title="openProjects.has(p.id) ? 'Hide its topics' : 'Its topics'" @click="toggleTopics(p.id)">
              <ChevronRight class="sm" /><span class="nm">{{ p.name }}</span><span class="cnt">{{ topicsOf(p.id).length }}</span>
            </button>
            <span v-else class="nm">{{ p.name }}</span>
            <span class="grow" />
            <select class="input sel" :value="uses.projects[p.id] ?? ''" @change="pick('project', p.id, ($event.target as HTMLSelectElement).value)">
              <option value="">Default ({{ nameOf(defaultId) }})</option>
              <option v-for="a in usable" :key="a.id" :value="a.id">{{ a.name }}{{ codexThere ? ' · ' + KIND[a.kind] : '' }}</option>
            </select>
          </div>
          <div v-for="t in shownTopics(p.id)" :key="t.id" class="use-row topic">
            <span class="nm">{{ t.name }}</span>
            <span class="grow" />
            <select class="input sel" :value="uses.topics[t.id] ?? ''" @change="pick('topic', t.id, ($event.target as HTMLSelectElement).value)">
              <option value="">As the project</option>
              <option v-for="a in usable" :key="a.id" :value="a.id">{{ a.name }}{{ codexThere ? ' · ' + KIND[a.kind] : '' }}</option>
            </select>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* Settings' own rows (SettingsDialog), so this section reads as one of them. */
.acc { display: flex; flex-direction: column; padding-bottom: 14px; }
.row { display: flex; align-items: center; gap: 16px; padding: 14px 0; border-bottom: 1px solid var(--line-overlay); }
.row:first-child { padding-top: 0; }
.row.last { border-bottom: none; }
.row.stack { flex-direction: column; align-items: stretch; gap: 8px; }
.head-row { display: flex; align-items: center; gap: 8px; }
.t { font-size: var(--fs-sm); font-weight: 600; color: var(--text); }
.d { margin: 0; font-size: var(--fs-xs); line-height: 1.5; color: var(--text-dim); }
.d.bad { color: var(--danger); }
.grow { flex: 1; }

.list { display: flex; flex-direction: column; gap: 2px; }
.acc-row, .use-row { display: flex; align-items: center; gap: 4px; min-height: 40px; padding: 0 2px 0 10px; border-radius: var(--radius-sm); }
.acc-row:hover, .use-row:hover { background: var(--hover); }
.ic.kind { width: 15px; height: 15px; flex: none; color: var(--text-dim); margin-right: 6px; }
.who { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; padding: 5px 0; }
.nm { font-size: var(--fs-sm); color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.kd { color: var(--text-dim); }
.sub { font-size: var(--fs-xs); color: var(--text-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sub.bad { color: var(--warn); }
.icon-btn.on { color: var(--accent); }
.icon-btn.on .lucide { fill: currentColor; }
.icon-btn.ghost { visibility: hidden; }

.use-row.topic { padding-left: 26px; }
.use-row .nm { color: var(--text-muted); }
.use-row.topic .nm { font-size: var(--fs-xs); }
.sel { width: 210px; flex: none; padding: 5px 10px; font-size: var(--fs-xs); line-height: 1.4; }
.fold { display: inline-flex; align-items: center; gap: 5px; margin-left: -4px; min-width: 0; color: var(--text-dim); }
.fold .lucide { flex: none; transition: transform var(--dur-1) var(--ease-soft); }
.fold.open .lucide { transform: rotate(90deg); }
.cnt { font-size: var(--fs-xs); color: var(--text-dim); }

/* A form, TopicDialog's fields in a well. */
.well {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 13px 13px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
}
.well .lbl { font-size: var(--fs-xs); color: var(--text-muted); }
.field { display: flex; flex-direction: column; gap: 7px; }
.pair { display: flex; gap: 12px; }
.pair .field { flex: 1; min-width: 0; }
.pair .field.wide { flex: 1.6; }
.acts { display: flex; align-items: center; gap: 8px; margin-top: 4px; }
.acts .input.grow { flex: 1; min-width: 0; }
.code { font-size: 20px; letter-spacing: 0.12em; color: var(--text); padding: 4px 0; user-select: text; }
</style>
