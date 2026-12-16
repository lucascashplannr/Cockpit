<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { FolderGit2, Layers, MessageSquare, Settings2, X } from '@lucide/vue'
import type { ConversationMarkKind } from '@cockpit/shared'
import DialogShell from './DialogShell.vue'
import StatusChips from './StatusChips.vue'
import { markConversation, markRepo, markTopic, state } from '../core/store.js'

/**
 * Where a conversation, a topic or a repository stands, and why: set here,
 * read in the popup the pencil came from (MarkMenu), or from "Set a status…"
 * in the right-click menu of a tab, a History row, a topic or a repository.
 *
 * Nothing applies until Save. A status clicked again comes off, so a note
 * can stand alone. A conversation's is cleared by the next turn sent; a
 * topic's and a repository's stay until they are changed here.
 *
 * Unread is not here: it is the list's own mark, not a status, and the same
 * right-click menu has it.
 */

const d = computed(() => state.markDialog)
const conv = computed(() =>
  d.value?.on === 'conversation' ? ([...state.agents, ...state.keptAgents].find((c) => c.id === d.value!.id) ?? null) : null,
)
const topic = computed(() => (d.value?.on === 'topic' ? (state.topics.find((t) => t.id === d.value!.id) ?? null) : null))
const repo = computed(() => (d.value?.on === 'repo' ? (state.workspaces.find((w) => w.id === d.value!.id) ?? null) : null))
const target = computed(() =>
  conv.value
    ? { name: conv.value.title || 'Untitled', mark: conv.value.mark ?? null }
    : topic.value
      ? { name: topic.value.name, mark: topic.value.mark ?? null }
      : repo.value
        ? { name: repo.value.name, mark: repo.value.mark ?? null }
        : null,
)

/** The list is Settings': its last row goes there, and this sheet steps aside. */
function editStatuses(): void {
  state.markDialog = null
  state.settingsSection = 'statuses'
  state.settingsOpen = true
}

const kind = ref<ConversationMarkKind | null>(null)
const initial = ref<ConversationMarkKind | null>(null)
const note = ref('')
const busy = ref(false)
const noteEl = ref<HTMLTextAreaElement | null>(null)

watch(
  () => state.markDialog,
  async (v) => {
    if (!v) return
    initial.value = target.value?.mark?.kind ?? null
    kind.value = initial.value
    note.value = target.value?.mark?.note ?? ''
    busy.value = false
    await nextTick()
    noteEl.value?.focus()
  },
  { immediate: true },
)

const dirty = computed(() => kind.value !== initial.value || note.value.trim() !== (target.value?.mark?.note ?? '').trim())

function close(): void {
  if (!busy.value) state.markDialog = null
}

async function save(): Promise<void> {
  if (!dirty.value || busy.value) return
  const k = kind.value
  busy.value = true
  let ok = true
  const t = topic.value
  if (t) ok = await markTopic(t.id, { kind: k, note: note.value })
  const c = conv.value
  if (c) ok = await markConversation(c.id, { kind: k, note: note.value })
  const r = repo.value
  if (r) ok = await markRepo(r.id, { kind: k, note: note.value })
  busy.value = false
  if (ok) state.markDialog = null
}

async function clear(): Promise<void> {
  if (busy.value) return
  busy.value = true
  let ok = true
  const t = topic.value
  if (t?.mark) ok = await markTopic(t.id, null)
  const c = conv.value
  if (c?.mark) ok = await markConversation(c.id, null)
  const r = repo.value
  if (r?.mark) ok = await markRepo(r.id, null)
  busy.value = false
  if (ok) state.markDialog = null
}

function onNoteKey(e: KeyboardEvent): void {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault()
    void save()
  }
}
</script>

<template>
  <DialogShell
    v-if="target"
    :title="'Status of ' + target.name"
    :dismissible="!busy"
    @close="close"
  >
    <template #lead><component :is="topic ? Layers : repo ? FolderGit2 : MessageSquare" class="sm gi" /></template>
    <div class="form">
      <div class="field">
        <div class="lbl-row">
          <span class="lbl">Status</span>
          <button class="icon-btn edit" title="Edit the statuses" @click="editStatuses"><Settings2 class="sm" /></button>
        </div>
        <StatusChips v-model="kind" />
      </div>
      <div class="field">
        <label class="lbl" for="mark-note">Note</label>
        <textarea
          id="mark-note"
          ref="noteEl"
          v-model="note"
          class="input note-in"
          rows="4"
          maxlength="500"
          spellcheck="false"
          placeholder="A note for when you come back"
          @keydown="onNoteKey"
        />
      </div>
    </div>

    <template #foot>
      <button
        v-if="target.mark"
        class="btn ghost"
        :disabled="busy"
        title="Take the status and the note off"
        @click="clear"
      >
        <X class="sm" /> Clear
      </button>
      <span class="grow" />
      <button class="btn ghost" :disabled="busy" @click="close">Cancel</button>
      <button class="btn primary" :disabled="!dirty || busy" title="Save (⌘⏎)" @click="save">Save</button>
    </template>
  </DialogShell>
</template>

<style scoped>
/* TopicDialog's form, to the pixel. */
.grow { flex: 1; }
.gi { color: var(--text-dim); }
.lbl-row { display: flex; align-items: center; justify-content: space-between; height: 18px; }
.edit { width: 22px; height: 22px; margin-right: -4px; color: var(--text-dim); }
.form { display: flex; flex-direction: column; gap: 20px; padding: 2px 0 16px; }
.field { display: flex; flex-direction: column; gap: 7px; min-width: 0; }
.lbl { font-size: var(--fs-xs); color: var(--text-muted); }
.lbl[for] { cursor: text; }
.note-in { resize: vertical; min-height: 84px; font: inherit; font-size: var(--fs-sm); line-height: 1.45; }
</style>
