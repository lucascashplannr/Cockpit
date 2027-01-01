<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { hostDictation, openLink, toast } from '../core/store.js'

/**
 * Settings › Dictation: the key that pays for it, the languages it listens
 * for, and the words it would otherwise get wrong. All three stay on this
 * machine, the key in its keychain.
 */

const LANGUAGES = [
  { id: 'fr', label: 'French' },
  { id: 'en', label: 'English' },
  { id: 'nl', label: 'Dutch' },
  { id: 'de', label: 'German' },
  { id: 'es', label: 'Spanish' },
  { id: 'it', label: 'Italian' },
  { id: 'pt', label: 'Portuguese' },
]

const loaded = ref(false)
const hasKey = ref(false)
const languages = ref<string[]>([])
const words = ref('')
const key = ref('')
const checking = ref(false)
const problem = ref('')
let saved = ''

void hostDictation?.status().then((s) => {
  hasKey.value = s.hasKey
  languages.value = s.languages
  words.value = saved = s.words
  loaded.value = true
})

async function saveKey(): Promise<void> {
  if (!hostDictation || !key.value.trim() || checking.value) return
  checking.value = true
  problem.value = ''
  const r = await hostDictation.setKey(key.value)
  checking.value = false
  if (!r.ok) {
    problem.value = r.error ?? 'The key was not kept'
    return
  }
  key.value = ''
  hasKey.value = true
}

async function removeKey(): Promise<void> {
  const r = await hostDictation?.setKey('')
  if (r?.ok) hasKey.value = false
  else toast('error', 'The key was not removed', { lines: [r?.error ?? ''] })
}

function toggle(id: string): void {
  // Never none: it has to listen for something.
  if (languages.value.includes(id)) {
    if (languages.value.length === 1) return
    languages.value = languages.value.filter((l) => l !== id)
  } else languages.value = [...languages.value, id]
  void hostDictation?.save({ languages: [...languages.value] })
}

function saveWords(): void {
  if (!loaded.value || words.value === saved) return
  saved = words.value
  void hostDictation?.save({ words: words.value })
}
// Escape closes the sheet without leaving the field first.
onBeforeUnmount(saveWords)
</script>

<template>
  <template v-if="loaded">
    <div class="row stack">
      <div class="head-row">
        <div class="txt">
          <span class="t" title="Kept in this machine's keychain. Your voice goes to OpenAI while the microphone is on, and only then.">OpenAI key</span>
          <span class="d">About $0.02 a minute, on your OpenAI account.</span>
        </div>
        <template v-if="hasKey">
          <span class="state"><i />Ready</span>
          <button class="btn" @click="removeKey">Remove</button>
        </template>
        <button v-else class="btn" @click="openLink('https://platform.openai.com/api-keys')">Get a key</button>
      </div>
      <div v-if="!hasKey" class="pair">
        <input
          v-model="key"
          class="input mono"
          type="password"
          autocomplete="off"
          spellcheck="false"
          placeholder="sk-…"
          @keydown.enter="saveKey"
        />
        <button class="btn primary" :disabled="!key.trim() || checking" @click="saveKey">{{ checking ? 'Checking…' : 'Save' }}</button>
      </div>
      <span v-if="problem" class="problem">{{ problem }}</span>
    </div>

    <div class="row stack">
      <div class="txt"><span class="t" title="Mixing them in one sentence is fine">Languages</span></div>
      <div class="chips">
        <button
          v-for="l in LANGUAGES"
          :key="l.id"
          class="tchip"
          :class="{ off: !languages.includes(l.id) }"
          @click="toggle(l.id)"
        >{{ l.label }}</button>
      </div>
    </div>

    <div class="row stack">
      <div class="txt">
        <span class="t" title="Your projects, repositories, topics and branches are already known">Your words</span>
        <span class="d">One per line. <code class="mono">heard = written</code> puts a word right every time.</span>
      </div>
      <textarea v-model="words" class="input mono ta" rows="8" spellcheck="false" placeholder="cash planner = Cashplannr" @change="saveWords" />
    </div>
  </template>
</template>

<style scoped>
/* SettingsDialog's row, which its scoped styles do not reach in here. */
.row { display: flex; padding: 14px 0; border-bottom: 1px solid var(--line-overlay); }
.row:first-child { padding-top: 0; }
.row:last-child { border-bottom: none; }
.row.stack { flex-direction: column; align-items: stretch; gap: 10px; }
.head-row { display: flex; align-items: center; gap: 16px; }
.head-row > .btn { flex: none; }
.txt { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.t { font-size: var(--fs-sm); font-weight: 600; color: var(--text); }
.d { font-size: var(--fs-xs); line-height: 1.5; color: var(--text-dim); }
.d code { font-size: var(--fs-xs); color: var(--text-muted); }
.pair { display: flex; align-items: center; gap: 8px; }
.pair .input { flex: 1; min-width: 0; }
.pair .btn { flex: none; }
.problem { font-size: var(--fs-xs); color: var(--warn); }
.state { flex: none; display: inline-flex; align-items: center; gap: 7px; font-size: var(--fs-xs); color: var(--text-muted); }
.state i { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); }
.ta { resize: vertical; line-height: 1.5; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.tchip {
  padding: 3px 9px;
  border-radius: 999px;
  background: var(--hover);
  color: var(--text-muted);
  font-size: var(--fs-xs);
}
.tchip:hover { background: var(--active); color: var(--text); }
.tchip.off { background: none; box-shadow: inset 0 0 0 1px var(--line); color: var(--text-dim); }
.tchip.off:hover { color: var(--text-muted); }
</style>
