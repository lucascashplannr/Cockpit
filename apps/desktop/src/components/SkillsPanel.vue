<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { ChevronRight, Download, ExternalLink, FolderOpen, Plus, RefreshCw, Search, SquarePen, Trash2 } from '@lucide/vue'
import type { SkillInfo } from '@cockpit/shared'
import AddSkillDialog from './agent/AddSkillDialog.vue'
import { openLink, openSkill, refreshEverySkill, remoteCore, removeSkill, state } from '../core/store.js'

/**
 * §6 — Settings › Skills: every skill this machine has, in one place.
 *
 * Three homes, each its own group: yours (`~/.claude/skills`, every project),
 * your claude.ai library (synced by Claude, changed only on claude.ai), and
 * each repository's `.claude/skills` (shared with whoever clones it). A
 * conversation that starts after a change sees it; `#name` in a message makes
 * that turn use one.
 */

const LIBRARY_URL = 'https://claude.ai/settings/capabilities'

const loading = ref(false)
async function load(): Promise<void> {
  loading.value = true
  try {
    await refreshEverySkill()
  } finally {
    loading.value = false
  }
}
watch(
  () => state.settingsOpen && state.settingsSection === 'skills',
  (on) => {
    if (on) void load()
  },
  { immediate: true },
)

const query = ref('')
const all = computed(() => state.allSkills ?? [])
const shown = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return all.value
  return all.value.filter((s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q) || (s.repo ?? '').toLowerCase().includes(q))
})

/** `/Users/me/x` → `~/x`. */
const tilde = (p: string) => p.replace(/^\/(Users|home)\/[^/]+/, '~')

type Group = { key: string; label: string; title: string; skills: SkillInfo[]; library?: boolean }

function projectOf(workspaceId?: string): string | null {
  const w = state.workspaces.find((x) => x.id === workspaceId)
  return w ? state.projects.find((p) => p.id === w.projectId)?.name ?? null : null
}

const groups = computed<Group[]>(() => {
  const out: Group[] = [
    { key: 'user', label: 'Yours', title: '~/.claude/skills: every project, and Claude Code itself', skills: shown.value.filter((s) => s.where === 'user') },
    { key: 'library', label: 'claude.ai library', title: 'Synced from claude.ai. Add, change or remove them there.', skills: shown.value.filter((s) => s.where === 'library'), library: true },
  ]
  const repos = new Map<string, Group>()
  for (const s of shown.value) {
    if (s.where !== 'repo' || !s.workspaceId) continue
    let g = repos.get(s.workspaceId)
    if (!g) {
      const project = projectOf(s.workspaceId)
      const repo = s.repo ?? 'repository'
      g = {
        key: s.workspaceId,
        label: project && project !== repo ? project + ' / ' + repo : repo,
        title: tilde(s.path.replace(/\/\.claude\/skills\/[^/]+$/, '')) + '/.claude/skills: shared with the repository',
        skills: [],
      }
      repos.set(s.workspaceId, g)
    }
    g.skills.push(s)
  }
  out.push(...[...repos.values()].sort((a, b) => a.label.localeCompare(b.label)))
  // Searching: a group with nothing to show is noise. Not searching: yours always shows, to say where to add one.
  return query.value.trim() ? out.filter((g) => g.skills.length) : out.filter((g) => g.key === 'user' || g.skills.length)
})

/** The library starts folded: it is long, and changed on claude.ai rather than here. */
const folded = reactive<Record<string, boolean>>({ library: true })
const opened = ref<string | null>(null)
function toggle(s: SkillInfo): void {
  opened.value = opened.value === s.path ? null : s.path
}

/* Adding: written here or imported, into your own or a repository's. */
const adding = ref<'write' | 'import' | null>(null)
const sources = computed(() =>
  state.workspaces
    .filter((w) => w.kind === 'main' && !w.remote)
    .map((w) => {
      const project = state.projects.find((p) => p.id === w.projectId)?.name
      const repo = w.repoName || w.name
      return { workspaceId: w.id, name: project && project !== repo ? project + ' / ' + repo : repo, path: w.path }
    })
    .sort((a, b) => a.name.localeCompare(b.name)),
)
</script>

<template>
  <div class="sk">
    <div class="top">
      <label class="search">
        <Search class="sm" />
        <input v-model="query" class="bare" spellcheck="false" placeholder="Find a skill" />
      </label>
      <button class="icon-btn" :title="loading ? 'Reading…' : 'Read them again'" @click="load">
        <RefreshCw class="sm" :class="{ spin: loading }" />
      </button>
      <button class="btn" @click="adding = 'import'"><Download class="sm" />Import</button>
      <button class="btn" @click="adding = 'write'"><Plus class="sm" />New</button>
    </div>

    <p v-if="!state.allSkills" class="d none">Reading…</p>
    <p v-else-if="query.trim() && !groups.length" class="d none">No skill matches “{{ query.trim() }}”.</p>

    <section v-for="g in groups" :key="g.key" class="group">
      <div class="head-row">
        <button class="fold" :class="{ open: !folded[g.key] || !!query.trim() }" @click="folded[g.key] = !folded[g.key]">
          <ChevronRight class="sm" />
          <span class="t" :title="g.title">{{ g.label }}</span>
        </button>
        <span class="cnt">{{ g.skills.length }}</span>
        <span class="grow" />
        <button v-if="g.library" class="link" title="Opens claude.ai in your browser" @click="openLink(LIBRARY_URL)">
          Manage<ExternalLink class="xs" />
        </button>
      </div>

      <div v-if="!folded[g.key] || query.trim()" class="list">
        <p v-if="!g.skills.length" class="d empty">None yet.</p>
        <div
          v-for="s in g.skills"
          :key="s.path"
          class="srow"
          :class="{ open: opened === s.path }"
          @click="toggle(s)"
        >
          <div class="what">
            <span class="nm mono" :title="'#' + s.name + ' in a message uses it'">{{ s.name }}</span>
            <span class="desc">{{ s.description || 'No description: Claude never picks it by itself.' }}</span>
            <code v-if="opened === s.path" class="mono path" :title="s.path">{{ tilde(s.path) }}</code>
          </div>
          <div class="acts" @click.stop>
            <button v-if="!remoteCore" class="icon-btn" title="Open in the editor" @click="openSkill(s, 'ide')">
              <SquarePen class="sm" />
            </button>
            <button v-if="!remoteCore" class="icon-btn" title="Show in Finder" @click="openSkill(s, 'finder')">
              <FolderOpen class="sm" />
            </button>
            <button v-if="!g.library" class="icon-btn bad" title="Move to the Trash" @click="removeSkill(s)">
              <Trash2 class="sm" />
            </button>
          </div>
        </div>
      </div>
    </section>

    <AddSkillDialog v-if="adding" :sources="sources" :mode="adding" everywhere-first @close="adding = null" />
  </div>
</template>

<style scoped>
.sk { display: flex; flex-direction: column; gap: 18px; padding-bottom: 14px; }
.grow { flex: 1; }
.d { margin: 0; font-size: var(--fs-xs); line-height: 1.5; color: var(--text-dim); }
.none { padding: 4px 0; }

.top { display: flex; align-items: center; gap: 8px; }
.search {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 30px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--bg-sunken);
  color: var(--text-dim);
}
.search:focus-within { border-color: var(--accent); }
.bare { flex: 1; min-width: 0; border: none; outline: none; background: none; font: inherit; font-size: var(--fs-sm); color: var(--text); }
.bare::placeholder { color: var(--text-dim); }

.group { display: flex; flex-direction: column; gap: 6px; }
.head-row { display: flex; align-items: center; gap: 8px; min-height: 24px; }
.t { font-size: var(--fs-sm); font-weight: 600; color: var(--text); }
.cnt { font-size: var(--fs-xs); color: var(--text-dim); }
.fold { display: inline-flex; align-items: center; gap: 5px; margin-left: -4px; min-width: 0; color: var(--text-dim); }
.fold .lucide { flex: none; transition: transform var(--dur-1) var(--ease-soft); }
.fold.open .lucide { transform: rotate(90deg); }
.link { display: inline-flex; align-items: center; gap: 5px; font-size: var(--fs-xs); color: var(--text-muted); }
.link:hover { color: var(--text); }
.xs { width: 12px; height: 12px; }

/* The skills of a group, in GroupDialog's sunken well. */
.list {
  display: flex;
  flex-direction: column;
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
  border: 1px solid var(--line-soft);
}
.empty { padding: 9px 11px; }
.srow { display: flex; align-items: flex-start; gap: 8px; padding: 8px 6px 8px 11px; cursor: default; }
.srow + .srow { border-top: 1px solid var(--line-soft); }
.srow:hover { background: var(--hover); }
.what { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.nm { font-size: 12px; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.desc {
  font-size: var(--fs-xs);
  line-height: 1.5;
  color: var(--text-dim);
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 1;
  -webkit-box-orient: vertical;
}
.srow.open .desc { display: block; color: var(--text-muted); }
.path { margin-top: 4px; font-size: var(--fs-xs); color: var(--text-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.acts { flex: none; display: flex; align-items: center; gap: 2px; }
.icon-btn.bad:hover { color: var(--danger); }
.mono { font-family: var(--mono); }
</style>
