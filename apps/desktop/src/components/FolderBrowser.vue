<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { ArrowUp, Folder, FolderGit2 } from '@lucide/vue'
import type { FolderListing } from '@cockpit/shared'
import { client, hostName, state } from '../core/store.js'
import DialogShell from './DialogShell.vue'

/**
 * The folder picker for a core on another machine (`pickFolder` opens it).
 * The native dialog shows this machine's disk, and a path from there means
 * nothing to a core on a server, so the core lists its own folders
 * (`host.browse`) and this draws them.
 *
 * The path field is the answer: a click on a folder goes into it, the button
 * takes the field. A path typed that does not exist yet is kept as typed, the
 * way the native dialog's New Folder is, and the list shows its parent.
 */

const pick = computed(() => state.folderPick)
const listing = ref<FolderListing | null>(null)
const path = ref('')
const loading = ref(false)
const failed = ref('')
const field = ref<HTMLInputElement | null>(null)

async function go(to?: string | null) {
  loading.value = true
  failed.value = ''
  try {
    const l = pick.value?.list ? await pick.value.list(to ?? null) : await client.call('host.browse', { path: to ?? null })
    listing.value = l
    path.value = l.asked ?? l.path
  } catch (e) {
    failed.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}

onMounted(async () => {
  await go(pick.value?.opts.defaultPath || null)
  await nextTick()
  field.value?.focus()
})

function into(name: string) {
  const at = listing.value?.path ?? ''
  void go((at === '/' ? '' : at) + '/' + name)
}

function choose() {
  const p = path.value.trim().replace(/(.)\/+$/, '$1')
  if (p) pick.value?.done(p)
}

function cancel() {
  pick.value?.done(null)
}
</script>

<template>
  <DialogShell v-if="pick" :title="pick.opts.title ?? 'Choose a folder'" :width="600" :height="560" @close="cancel">
    <template #head>
      <span class="on" title="These are that machine's folders, not this one's">on {{ pick.on ?? hostName() }}</span>
    </template>

    <div class="browse">
      <p v-if="pick.opts.message" class="msg">{{ pick.opts.message }}</p>

      <div class="row">
        <button class="icon-btn" :disabled="!listing?.parent" title="Up one folder" @click="go(listing?.parent)">
          <ArrowUp class="sm" />
        </button>
        <input
          ref="field"
          v-model="path"
          class="input mono"
          spellcheck="false"
          autocomplete="off"
          @keydown.enter.prevent="go(path)"
        />
      </div>

      <div v-if="listing?.places.length" class="places">
        <button
          v-for="p in listing.places"
          :key="p.path"
          class="chip"
          :class="{ on: listing.path === p.path }"
          :title="p.path"
          @click="go(p.path)"
        >{{ p.label }}</button>
      </div>

      <div class="well" :class="{ dim: loading }">
        <button v-for="d in listing?.dirs ?? []" :key="d.name" class="dir" @click="into(d.name)" @dblclick="choose">
          <component :is="d.repo ? FolderGit2 : Folder" />
          <span class="name">{{ d.name }}</span>
        </button>
        <p v-if="failed" class="empty bad">{{ failed }}</p>
        <p v-else-if="listing?.error" class="empty bad">{{ listing.error }}</p>
        <p v-else-if="listing?.asked" class="empty">Not there yet: {{ pick.opts.buttonLabel ?? 'Choose' }} keeps the name as typed.</p>
        <p v-else-if="listing && !listing.dirs.length" class="empty">No folders in here.</p>
      </div>
    </div>

    <template #foot>
      <span class="grow" />
      <button class="btn" @click="cancel">Cancel</button>
      <button class="btn primary" :disabled="!path.trim()" @click="choose">{{ pick.opts.buttonLabel ?? 'Choose' }}</button>
    </template>
  </DialogShell>
</template>

<style scoped>
.browse { display: flex; flex-direction: column; gap: 12px; height: 100%; padding-bottom: 14px; }
.msg { margin: 0; font-size: var(--fs-sm); color: var(--text-muted); }
.on { font-size: var(--fs-xs); color: var(--text-dim); white-space: nowrap; }
.row { display: flex; align-items: center; gap: 8px; }
.row .input { flex: 1; min-width: 0; }
.places { display: flex; flex-wrap: wrap; gap: 6px; }
.chip {
  height: 24px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: none;
  color: var(--text-muted);
  font-size: var(--fs-xs);
  cursor: pointer;
}
.chip:hover { background: var(--hover); color: var(--text); }
.chip.on { border-color: var(--accent); color: var(--accent); }

/* The list's well, as in the Project and Group sheets. */
.well {
  flex: 1;
  min-height: 160px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  padding: 6px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
}
.well.dim { opacity: 0.6; }
.dir {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 28px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--text);
  font-size: var(--fs-sm);
  text-align: left;
  cursor: pointer;
}
.dir:hover { background: var(--hover); }
.dir .lucide { width: 15px; height: 15px; flex: none; color: var(--text-dim); }
.dir .name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.empty { margin: 8px; font-size: var(--fs-xs); color: var(--text-dim); }
.empty.bad { color: var(--danger); }
.grow { flex: 1; }
</style>
