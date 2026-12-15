<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { Layers, Plus, Trash2 } from '@lucide/vue'
import DialogShell from './DialogShell.vue'
import { addReposToTopic, askRemoveRepoFromTopic, renameTopic, state, topicAddable } from '../core/store.js'

/**
 * A topic Cockpit holds a record of: its name, and which repositories it
 * spans. GroupDialog's form, since the two sit side by side in the list.
 *
 * Adding and removing are plans of their own, asked in the confirm on top of
 * this sheet, so they act at once. Only the name waits for Save.
 */

const topic = computed(() => {
  const d = state.detailsFor
  if (d?.kind !== 'topic') return null
  return state.topics.find((f) => f.id === d.id && !f.derived) ?? null
})

const name = ref('')
const busy = ref(false)
const nameInput = ref<HTMLInputElement | null>(null)

watch(
  () => topic.value?.id,
  async (id) => {
    if (!id) return
    name.value = topic.value!.name
    busy.value = false
    await nextTick()
    nameInput.value?.focus()
  },
  { immediate: true },
)

const open = computed(() => !!topic.value && topic.value.state !== 'closed')
/** One switched in place has no folder to put a repository in. */
const editable = computed(() => open.value && !!topic.value?.rootPath)

const repos = computed(() =>
  topic.value
    ? state.workspaces
        .filter((w) => topic.value!.workspaceIds.includes(w.id) && w.kind !== 'group')
        .sort((a, b) => a.name.localeCompare(b.name))
    : [],
)

const addable = ref<{ id: string; name: string }[]>([])
/** The last row opens into the repositories it could take, one Add each. */
const picking = ref(false)
watch(
  () => (editable.value ? topic.value!.id + ':' + topic.value!.workspaceIds.join(',') : ''),
  async (key) => {
    picking.value = false
    addable.value = key ? await topicAddable(topic.value!.id) : []
  },
  { immediate: true },
)

const trimmed = computed(() => name.value.trim())
const canSave = computed(() => open.value && !!trimmed.value && trimmed.value !== topic.value?.name && !busy.value)

function close(): void {
  if (busy.value) return
  state.detailsFor = null
}

async function submit(): Promise<void> {
  const f = topic.value
  if (!f || !canSave.value) return
  busy.value = true
  try {
    if (await renameTopic(f.id, trimmed.value)) state.detailsFor = null
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <DialogShell
    v-if="topic"
    :title="topic.name"
    :dismissible="!busy"
    @close="close"
  >
    <template #lead><Layers class="sm gi" /></template>

    <div class="form">
      <div class="field">
        <div class="lblrow">
          <label class="lbl" for="topic-edit-name">Name</label>
          <code class="mono made" title="The branch in every repository. Renaming keeps it">{{ topic.slug }}</code>
        </div>
        <input
          id="topic-edit-name"
          ref="nameInput"
          v-model="name"
          class="input hero"
          spellcheck="false"
          :disabled="!open"
          @keydown.enter="submit"
        />
      </div>

      <div class="field">
        <span class="lbl">Repositories</span>
        <div class="list">
          <div v-for="w in repos" :key="w.id" class="lrow" :title="w.path">
            <span class="rn mono">{{ w.name }}</span>
            <button
              v-if="editable"
              class="icon-btn rowact del"
              :class="{ ghost: repos.length < 2 }"
              :disabled="repos.length < 2"
              :title="repos.length < 2 ? '' : 'Remove from this topic. Its checkout goes to the Trash'"
              @click="askRemoveRepoFromTopic(topic.id, w.id)"
            >
              <Trash2 />
            </button>
          </div>
          <template v-if="picking">
            <div v-for="r in addable" :key="r.id" class="lrow off">
              <span class="rn mono">{{ r.name }}</span>
              <button
                class="btn sm"
                :title="'Check out ' + topic.slug + ' in ' + r.name + ', beside the others'"
                @click="addReposToTopic(topic.id, [r.id])"
              >
                Add
              </button>
            </div>
          </template>
          <button v-else-if="editable && addable.length" class="lrow addrow" @click="picking = true">
            <Plus />Add a repository
          </button>
        </div>
      </div>
    </div>

    <template #foot>
      <span class="grow" />
      <button class="btn ghost" :disabled="busy" @click="close">Close</button>
      <button class="btn primary" :disabled="!canSave" @click="submit">
        {{ busy ? 'Saving…' : 'Save' }}
      </button>
    </template>
  </DialogShell>
</template>

<style scoped>
/* ProjectDialog's sheet and form, with its row actions. */
.gi { color: var(--text-dim); }
.grow { flex: 1; }
.form { display: flex; flex-direction: column; gap: 20px; padding: 2px 0 16px; }
.field { display: flex; flex-direction: column; gap: 7px; min-width: 0; }
.lbl { font-size: var(--fs-xs); color: var(--text-muted); }
.lbl[for] { cursor: text; }
.lblrow { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.made {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-xs);
  color: var(--accent);
}
.input.hero { padding: 10px 12px; font-size: var(--fs-md); font-weight: 520; letter-spacing: -0.005em; }
.list {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
  overflow: hidden;
}
.lrow {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 40px;
  padding: 0 6px 0 12px;
  font-size: var(--fs-sm);
  color: var(--text);
}
.lrow + .lrow { border-top: 1px solid var(--line-soft); }
.lrow .rn { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rowact .lucide { width: 14px; height: 14px; }
.rowact.ghost { visibility: hidden; }
.rowact.del:not(:disabled):hover { color: var(--danger); }
.lrow.off .rn { color: var(--text-dim); }
.lrow .btn.sm { height: 26px; padding: 0 10px; font-size: var(--fs-xs); }
.addrow { width: 100%; gap: 8px; color: var(--text-muted); text-align: left; }
.addrow .lucide { width: 14px; height: 14px; }
.addrow:hover { background: var(--hover); color: var(--text); }
</style>
