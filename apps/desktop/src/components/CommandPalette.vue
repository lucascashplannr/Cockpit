<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import type { Component } from 'vue'
import type { Topic, Workspace } from '@cockpit/shared'
import { Box, FolderOpen, GitBranch, Globe, Layers, RefreshCw, Search, SquareDot, TextSearch } from '@lucide/vue'
import { fuzzyFilter, highlight } from '../core/fuzzy.js'
import type { Scored } from '../core/fuzzy.js'
import { activeProject, activeWorkspace, client, onProject, openFileAt, selectedTopicId, state } from '../core/store.js'
import FileIcon from './FileIcon.vue'

/**
 * §12 — the search box. Two things only, so it never reads as a menu:
 *   Files   git-tracked paths (⌘P)
 *   Text    full-text search (⌘⇧F)
 * and All, which is both at once and what ⇧⇧ opens on.
 *
 * And one question asked before either: *where*. It opens on the narrowest
 * thing you are standing on — a repository, the topic it belongs to, the
 * project — and searches inside it. Everywhere is one ⇥ away.
 *
 * Commands and places used to live here too; they are on the controls that
 * do them now, which is where a person looks for them.
 */

interface Item {
  id: string
  label: string
  hint?: string
  group: 'Files' | 'Text'
  /** A file: drawn with its language's icon. */
  file?: string
  run: () => void
  /** The hint *is* the result — a search hit's line — so it shows on every
   *  row rather than only on the one under the cursor. */
  always?: boolean
}

/* ── where ─────────────────────────────────────────────────────────── */

type Level = 'all' | 'project' | 'topic' | 'repo'

interface Scope {
  level: Level
  /** What the chip says. */
  name: string
  /** What it is, for the tooltip. */
  kind: string
  icon: Component
  workspaces: Workspace[]
}

const searchable = (w: Workspace) => w.kind !== 'group'

/**
 * The topic you are in: the one standing selected, or the one the selected
 * row belongs to. A topic from another project is not "here".
 */
const hereTopic = computed<Topic | null>(() => {
  const id = selectedTopicId.value ?? activeWorkspace.value?.topicId ?? null
  const t = id ? state.topics.find((x) => x.id === id) : null
  return t && t.projectId === state.activeProjectId && t.state !== 'closed' ? t : null
})

/** A topic standing selected is the narrowest thing selected: the row that
 *  stays active under it is only what the review column shows. */
const hereRepo = computed<Workspace | null>(() => (selectedTopicId.value || onProject.value ? null : activeWorkspace.value))

const scopes = computed<Scope[]>(() => {
  const out: Scope[] = [
    { level: 'all', name: 'Everywhere', kind: 'every project', icon: Globe, workspaces: state.workspaces.filter(searchable) },
  ]
  const p = activeProject.value
  if (p) {
    out.push({
      level: 'project',
      name: p.name,
      kind: 'Project',
      icon: Box,
      workspaces: state.workspaces.filter((w) => searchable(w) && w.projectId === p.id),
    })
  }
  const t = hereTopic.value
  if (t) {
    out.push({
      level: 'topic',
      name: t.name,
      kind: 'Topic',
      icon: Layers,
      workspaces: state.workspaces.filter((w) => searchable(w) && (w.topicId === t.id || t.workspaceIds.includes(w.id))),
    })
  }
  const w = hereRepo.value
  if (w && searchable(w)) {
    out.push({
      level: 'repo',
      name: w.name,
      kind: w.kind === 'worktree' ? 'Branch' : 'Repository',
      icon: w.kind === 'worktree' ? GitBranch : SquareDot,
      workspaces: [w],
    })
  }
  return out
})

// Mounted fresh on every open, so this is read once per open: the palette
// starts where you are standing, and widening is a decision you make.
const level = ref<Level>(scopes.value[scopes.value.length - 1]!.level)
const scope = computed<Scope>(() => scopes.value.find((s) => s.level === level.value) ?? scopes.value[0]!)

function stepScope(by: 1 | -1) {
  const list = scopes.value
  const i = list.findIndex((s) => s.level === scope.value.level)
  level.value = list[(i + by + list.length) % list.length]!.level
}

function pickScope(l: Level) {
  level.value = l
  void nextTick(() => input.value?.focus())
}

const where = computed(() => {
  const s = scope.value
  if (s.level === 'all') return 'everywhere'
  return s.level === 'topic' ? '“' + s.name + '”' : s.name
})

/* ── what ──────────────────────────────────────────────────────────── */

type Mode = 'all' | 'file' | 'text'

const MODES: { mode: Mode; label: string; keys: string; icon: Component }[] = [
  { mode: 'all', label: 'All', keys: '⇧⇧', icon: Search },
  { mode: 'file', label: 'Files', keys: '⌘P', icon: FolderOpen },
  { mode: 'text', label: 'Text', keys: '⌘⇧F', icon: TextSearch },
]

/** In All, the files are the first few answers, not a wall in front of the text. */
const ALL_FILES = 8

// The seed still says its mode the way the callers always have: '#' for text,
// '/' for files. Nothing at all is both.
const seed = state.paletteSeed
state.paletteSeed = ''
const mode = ref<Mode>(seed.startsWith('#') ? 'text' : seed.startsWith('/') ? 'file' : 'all')
const wantsFiles = computed(() => mode.value !== 'text')
const wantsText = computed(() => mode.value !== 'file')
const query = ref(seed.startsWith('#') || seed.startsWith('/') ? seed.slice(1) : seed)
const term = computed(() => query.value.trim())

const cursor = ref(0)
const input = ref<HTMLInputElement | null>(null)
/** Tracked files per workspace, fetched once per open and only when asked. */
const trackedFiles = ref(new Map<string, string[]>())
const loadingFiles = ref(false)
const searchHits = ref<{ workspaceId: string; path: string; line: number; text: string }[]>([])
const searching = ref(false)

function pickMode(m: Mode) {
  mode.value = m
  void nextTick(() => input.value?.focus())
}

/** ⌥⇥ — the pills in turn. What was typed rides along. */
function stepMode(by: 1 | -1) {
  const i = MODES.findIndex((m) => m.mode === mode.value)
  mode.value = MODES[(i + by + MODES.length) % MODES.length]!.mode
}

const modeIcon = computed(() => MODES.find((m) => m.mode === mode.value)!.icon)

const placeholder = computed(
  () => (mode.value === 'file' ? 'Files in ' : mode.value === 'text' ? 'Text in ' : 'Search ') + where.value,
)

function close() {
  state.paletteOpen = false
}

function open(fn: () => unknown) {
  return () => {
    close()
    void fn()
  }
}

/* ── files and text ────────────────────────────────────────────────── */

/** Several checkouts in one list need their repository in front of each
 *  path; one checkout does not, and "api/" on every row would be noise. */
const manyPlaces = computed(() => scope.value.workspaces.length > 1)

function prefixOf(w: Workspace): string {
  return (w.repoName || w.name) + '/'
}

function branchHint(w: Workspace): string {
  const bits: string[] = []
  if (scope.value.level === 'all') bits.push(state.projects.find((p) => p.id === w.projectId)?.name ?? '')
  if (w.kind === 'worktree') bits.push(w.git?.branch ?? w.name)
  return bits.filter(Boolean).join(' · ')
}

const fileItems = computed<Item[]>(() => {
  const out: Item[] = []
  for (const w of scope.value.workspaces) {
    const files = trackedFiles.value.get(w.id)
    if (!files) continue
    const prefix = manyPlaces.value ? prefixOf(w) : ''
    const hint = manyPlaces.value ? branchHint(w) : ''
    for (const f of files) {
      out.push({
        id: 'file:' + w.id + ':' + f,
        label: prefix + f,
        hint: hint || undefined,
        group: 'Files',
        file: f.slice(Math.max(f.lastIndexOf('/'), f.lastIndexOf('\\')) + 1),
        run: open(() => openFileAt(w.id, f)),
      })
    }
  }
  return out
})

const textItems = computed<Item[]>(() =>
  searchHits.value.map((h) => {
    const w = state.workspaces.find((x) => x.id === h.workspaceId)
    const prefix = w && manyPlaces.value ? prefixOf(w) : ''
    return {
      id: 'hit:' + h.workspaceId + h.path + h.line,
      label: prefix + h.path + ':' + h.line,
      hint: h.text.trim().slice(0, 90),
      always: true,
      group: 'Text' as const,
      run: open(() => openFileAt(h.workspaceId, h.path, h.line)),
    }
  }),
)

/* ── ranking ───────────────────────────────────────────────────────── */

/** A word found as typed scores in the thousands; letters picked out one by
 *  one score in the tens. Once there is a real hit, those are noise. */
const WORD_HIT = 500
const SCATTERED = 150

const fileResults = computed<Scored<Item>[]>(() => {
  if (!wantsFiles.value) return []
  const hits = fuzzyFilter(fileItems.value, term.value, (i) => i.label + ' ' + (i.hint ?? ''), Infinity)
  const strong = hits.some((h) => h.score >= WORD_HIT)
  return (strong ? hits.filter((h) => h.score >= SCATTERED) : hits).slice(0, mode.value === 'all' ? ALL_FILES : 60)
})

const textResults = computed<Scored<Item>[]>(() =>
  wantsText.value ? textItems.value.map((item) => ({ item, score: 0, positions: [] })) : [],
)

const results = computed(() => [...fileResults.value, ...textResults.value])

/** Only All mixes the two, so only All needs them labelled. */
const labelled = computed(() => mode.value === 'all' && fileResults.value.length > 0 && textResults.value.length > 0)

watch(results, () => {
  cursor.value = 0
})

/* ── fetching ──────────────────────────────────────────────────────── */

/** File lists are fetched lazily, only in their mode, once per checkout. */
watch(
  [mode, () => scope.value.workspaces.map((w) => w.id).join(',')],
  async () => {
    if (!wantsFiles.value) return
    const missing = scope.value.workspaces.filter((w) => !trackedFiles.value.has(w.id))
    if (!missing.length) return
    loadingFiles.value = true
    const got = await Promise.all(
      missing.map((w) =>
        client
          .call('fs.tracked', { workspaceId: w.id })
          .catch(() => [] as string[])
          .then((files) => [w.id, files] as const),
      ),
    )
    const next = new Map(trackedFiles.value)
    for (const [id, files] of got) next.set(id, files)
    trackedFiles.value = next
    loadingFiles.value = false
  },
  { immediate: true },
)

let searchTimer: number | null = null
let searchSeq = 0
watch(
  [mode, term, level],
  () => {
    if (searchTimer) window.clearTimeout(searchTimer)
    if (!wantsText.value || term.value.length < 2) {
      searchHits.value = []
      searching.value = false
      return
    }
    searchTimer = window.setTimeout(async () => {
      const seq = ++searchSeq
      searching.value = true
      // §12 — every repository of the scope at once, which is the point.
      const ids = scope.value.workspaces.map((w) => w.id)
      const r = await client.call('search.text', { workspaceIds: ids, query: term.value, max: 80 }).catch(() => null)
      // A slower answer to an older question must not replace a newer one.
      if (seq !== searchSeq) return
      searchHits.value = r?.hits ?? []
      searching.value = false
    }, 180)
  },
  { immediate: true },
)

/* ── keys ──────────────────────────────────────────────────────────── */

function move(delta: number) {
  const n = results.value.length
  if (!n) return
  cursor.value = (cursor.value + delta + n) % n
  void nextTick(() => {
    document.querySelector('.pal .row.on')?.scrollIntoView({ block: 'nearest' })
  })
}

function choose() {
  results.value[cursor.value]?.item.run()
}

/**
 * A path's two halves, each with its own share of the match highlighted. The
 * name is what you were looking for; the folder only tells two of them apart.
 */
function pathParts(label: string, positions: number[]) {
  const cut = label.lastIndexOf('/')
  if (cut < 0) return { name: highlight(label, positions), dir: [] }
  return {
    name: highlight(label.slice(cut + 1), positions.filter((p) => p > cut).map((p) => p - cut - 1)),
    dir: highlight(label.slice(0, cut), positions.filter((p) => p < cut)),
  }
}

/** The window's empty state (`.empty` in base.css): a glyph, a title, at most a line. */
const empty = computed<{ icon: Component; title: string; line?: string; busy?: boolean }>(() => {
  if (mode.value === 'text' && term.value.length < 2) {
    return { icon: TextSearch, title: 'Search the text', line: 'Type at least two characters.' }
  }
  if (wantsFiles.value && loadingFiles.value) return { icon: RefreshCw, title: 'Reading the file list…', busy: true }
  if (wantsText.value && searching.value) return { icon: RefreshCw, title: 'Searching…', busy: true }
  return {
    icon: modeIcon.value,
    title: 'Nothing matches',
    ...(scope.value.level === 'all' ? {} : { line: 'Nothing in ' + where.value + '.' }),
  }
})

onMounted(() => {
  void nextTick(() => input.value?.focus())
})
</script>

<template>
  <div class="scrim" @mousedown.self="close">
    <div class="pal" role="dialog" aria-label="Search">
      <div class="inputrow">
        <component :is="modeIcon" class="lead" />
        <input
          ref="input"
          v-model="query"
          class="q"
          spellcheck="false"
          :placeholder="placeholder"
          @keydown.down.prevent="move(1)"
          @keydown.up.prevent="move(-1)"
          @keydown.enter.prevent="choose"
          @keydown.tab.exact.prevent="stepScope(1)"
          @keydown.shift.tab.exact.prevent="stepScope(-1)"
          @keydown.alt.tab.exact.prevent="stepMode(1)"
          @keydown.alt.shift.tab.exact.prevent="stepMode(-1)"
        />
        <RefreshCw v-if="searching || loadingFiles" class="busy spin sm" />
      </div>

      <div class="scopebar">
        <div class="scopes" role="tablist" aria-label="Where to search">
          <button
            v-for="s in scopes"
            :key="s.level"
            class="scope"
            role="tab"
            :aria-selected="s.level === scope.level"
            :class="{ on: s.level === scope.level }"
            :title="(s.level === 'all' ? 'Every project' : s.kind + ': ' + s.name) + '  ⇥'"
            @mousedown.prevent
            @click="pickScope(s.level)"
          >
            <component :is="s.icon" class="sm" />
            <span class="sname">{{ s.name }}</span>
          </button>
        </div>
        <span class="grow" />
        <div class="modes" role="tablist" aria-label="What to search">
          <button
            v-for="m in MODES"
            :key="m.mode"
            class="mode"
            role="tab"
            :aria-selected="mode === m.mode"
            :class="{ on: mode === m.mode }"
            :title="m.keys + '  ⌥⇥'"
            @mousedown.prevent
            @click="pickMode(m.mode)"
          >
            <component :is="m.icon" class="sm" />
            <span>{{ m.label }}</span>
          </button>
        </div>
      </div>

      <div class="list">
        <template v-for="(r, i) in results" :key="r.item.id">
        <div v-if="labelled && (i === 0 || results[i - 1]!.item.group !== r.item.group)" class="glabel">
          {{ r.item.group }}
        </div>
        <button
          class="row"
          :class="{ on: i === cursor }"
          @mousemove="cursor = i"
          @click="r.item.run()"
        >
          <FileIcon v-if="r.item.file" class="icon" :name="r.item.file" />
          <TextSearch v-else class="icon sm" />
          <span class="lbl">
            <template v-for="parts in [pathParts(r.item.label, r.positions)]" :key="0">
              <span v-for="(part, j) in parts.name" :key="'n' + j" :class="{ hit: part.hit }">{{ part.text }}</span>
              <span v-if="parts.dir.length" class="dir">
                <span v-for="(part, j) in parts.dir" :key="'d' + j" :class="{ hit: part.hit }">{{ part.text }}</span>
              </span>
            </template>
          </span>
          <!-- The detail of a row is for the row you are on; ten of them at
               once is the noise, not the information. -->
          <span v-if="r.item.hint && (i === cursor || r.item.always)" class="hint">{{ r.item.hint }}</span>
        </button>
        </template>

        <div v-if="!results.length" class="empty">
          <component :is="empty.icon" :class="{ spin: empty.busy }" />
          <strong>{{ empty.title }}</strong>
          <span v-if="empty.line">{{ empty.line }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.scrim {
  position: fixed;
  inset: 0;
  z-index: 50;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding-top: 12vh;
  background: var(--scrim);
  backdrop-filter: blur(6px) saturate(1.1);
  animation: fade var(--dur-2) var(--ease-soft);
}
@keyframes fade {
  from { opacity: 0; }
  to { opacity: 1; }
}

.pal {
  width: min(680px, 92vw);
  max-height: 64vh;
  display: flex;
  flex-direction: column;
  background: var(--overlay);
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-xl);
  box-shadow: var(--shadow-lg), var(--inset-top);
  overflow: hidden;
  animation: rise var(--dur-3) var(--ease);
}
@keyframes rise {
  from { opacity: 0; transform: translateY(-10px) scale(0.985); }
  to { opacity: 1; transform: none; }
}

.inputrow {
  flex: none;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 18px;
  height: 54px;
}
.lead { flex: none; width: 18px; height: 18px; color: var(--text-dim); }
.busy { flex: none; color: var(--text-dim); }
.q {
  flex: 1;
  min-width: 0;
  background: none;
  border: none;
  color: var(--text);
  font: inherit;
  font-size: var(--fs-lg);
  letter-spacing: -0.01em;
}
.q::placeholder { color: var(--text-dim); }
/* The palette input is the whole row; a ring around it would box in nothing. */
.q:focus-visible { outline: none; }

/* Where, on the left; what kind of thing, on the right. Part of the input's
   band rather than a band of its own — one rule under both, not two. */
.scopebar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  /* Room under the question before the answers' filters, so the two read as
     a prompt and its options rather than one crowded block. */
  margin-top: 6px;
  padding: 0 12px 10px;
  border-bottom: 1px solid var(--line);
}
.scopebar .grow { flex: 1; }
.scopes, .modes { display: flex; align-items: center; gap: 2px; min-width: 0; }
.scopes { overflow: hidden; }
.scope, .mode {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: var(--fs-xs);
  color: var(--text-dim);
  white-space: nowrap;
  transition: background var(--dur-1) var(--ease-soft), color var(--dur-1) var(--ease-soft);
}
.scope { min-width: 0; }
.scope .sname { overflow: hidden; text-overflow: ellipsis; max-width: 160px; }
.scope:hover, .mode:hover { color: var(--text-muted); }
.scope.on { background: var(--accent-soft); color: var(--accent); }
.scope.on svg { opacity: 1; }
.scope svg, .mode svg { opacity: 0.8; }
.mode.on { background: var(--hover); color: var(--text); }
.mode.on svg { opacity: 1; }

.list { flex: 1; overflow-y: auto; padding: 8px; }
.glabel {
  padding: 10px 10px 4px;
  font-size: var(--fs-xs);
  font-weight: 500;
  color: var(--text-dim);
}
.glabel:first-child { padding-top: 2px; }

.row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  height: 34px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  text-align: left;
  color: var(--text-muted);
}
.row.on { background: var(--selected); color: var(--text); }
.icon { flex: none; color: var(--text-dim); opacity: 0.8; }
.row.on .icon { color: var(--accent); opacity: 1; }
.lbl {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-md);
}
.lbl .hit { color: var(--text); font-weight: 600; }
.lbl .dir { margin-left: 8px; font-size: var(--fs-xs); color: var(--text-dim); }
.lbl .dir .hit { color: var(--text-muted); }
.row.on .lbl .hit { color: var(--accent); }
.hint {
  flex: none;
  max-width: 46%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-xs);
  color: var(--text-dim);
}

/* The window's empty state, at the list's height rather than a pane's. */
.list > .empty { height: auto; min-height: min(300px, 40vh); padding: 40px 24px; }
</style>
