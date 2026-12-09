<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { TicketsStatus } from '@cockpit/shared'
import { client } from '../core/store.js'

/**
 * §5 — the way into a project's tracker, given once per machine. Jira: the
 * Atlassian account's email and an API token. Trello: an API key and a token
 * made for it, one account for every board. Checked against the tracker
 * before it is kept; the token goes to the keychain, never into a file the
 * repository can see.
 */

const props = defineProps<{ projectId: string; status: TicketsStatus }>()
const emit = defineEmits<{ connected: [status: TicketsStatus] }>()

const trello = computed(() => props.status.provider === 'trello')
/** Jira: the email. Trello: the API key. */
const who = ref(trello.value ? '' : (props.status.email ?? props.status.suggestedEmail ?? ''))
const token = ref('')
const busy = ref(false)
const problem = ref('')
const tokenField = ref<HTMLInputElement | null>(null)
const whoField = ref<HTMLInputElement | null>(null)

const TOKENS = 'https://id.atlassian.com/manage-profile/security/api-tokens'
/** Trello's API keys live with a Power-Up of yours, in its admin page. */
const TRELLO_KEYS = 'https://trello.com/power-ups/admin'
/** The page that makes a token for that key, read and write, never expiring. */
const trelloToken = computed(
  () =>
    'https://trello.com/1/authorize?expiration=never&scope=read,write&response_type=token&name=Cockpit&key=' +
    encodeURIComponent(who.value.trim()),
)

onMounted(() => (who.value ? tokenField.value : whoField.value)?.focus())

async function connect() {
  if (busy.value || !who.value.trim() || !token.value.trim()) return
  busy.value = true
  problem.value = ''
  const r = await client.call('tickets.connect', {
    projectId: props.projectId,
    ...(trello.value ? { key: who.value } : { email: who.value }),
    token: token.value,
  })
  busy.value = false
  if (r.ok) {
    token.value = ''
    emit('connected', r.status)
  } else {
    problem.value = r.reason
  }
}
</script>

<template>
  <div class="connect">
    <div class="row">
      <input
        ref="whoField"
        v-model="who"
        class="input"
        :type="trello ? 'text' : 'email'"
        spellcheck="false"
        autocomplete="off"
        :placeholder="trello ? 'API key' : 'Atlassian email'"
        @keydown.enter="connect"
      />
      <input
        ref="tokenField"
        v-model="token"
        class="input"
        type="password"
        autocomplete="off"
        :placeholder="trello ? 'Token' : 'API token'"
        @keydown.enter="connect"
      />
      <button class="btn primary" :disabled="busy || !who.trim() || !token.trim()" @click="connect">
        {{ busy ? 'Checking…' : 'Connect' }}
      </button>
    </div>
    <p v-if="problem" class="help bad">{{ problem }}</p>
    <p v-else-if="trello" class="help">
      <a :href="TRELLO_KEYS" target="_blank" rel="noreferrer noopener" title="Under a Power-Up of yours: API key">Get an API key</a>,
      then
      <a
        v-if="who.trim()"
        :href="trelloToken"
        target="_blank"
        rel="noreferrer noopener"
        title="Kept in this Mac's keychain"
      >create a token</a>
      <span v-else title="Paste the API key first">create a token</span>
    </p>
    <p v-else class="help">
      <a :href="TOKENS" target="_blank" rel="noreferrer noopener" title="Kept in this Mac's keychain">Create a token</a>
      for {{ status.site.replace(/^https?:\/\//, '') }}
    </p>
  </div>
</template>

<style scoped>
.connect { display: flex; flex-direction: column; gap: 7px; }
.row { display: flex; gap: 6px; }
.row .input { flex: 1; min-width: 0; }
/* The fields' height, so the three read as one line. */
.row .btn { flex: none; height: auto; align-self: stretch; }
.help { margin: 0; font-size: var(--fs-xs); color: var(--text-dim); line-height: 1.55; }
.help a { color: var(--accent); text-decoration: none; }
.help a:hover { text-decoration: underline; }
.help.bad { color: var(--danger); }
</style>
