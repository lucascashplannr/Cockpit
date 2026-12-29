<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { DiffFile, Workspace } from '@cockpit/shared'
import { activeProject, changeCount, client, shortName } from '../core/store.js'

/**
 * §16 — how much there is to commit, in lines, under the Commit button while
 * the pointer is on it, and which files they are in, biggest change first. The
 * badge counts files, and thirty files are a rename or a week's work.
 *
 * Read on hover rather than kept: a line count is a `git diff` per repository,
 * and nothing else on the bar needs it. These are the Diff's own numbers, new
 * files included.
 */
const props = defineProps<{ repos: Workspace[]; disabled?: boolean }>()

interface Tally { id: string; name: string; files: DiffFile[]; add: number; del: number }

const root = ref<HTMLElement | null>(null)
const rows = ref<Tally[] | null>(null)
const at = ref({ top: 0, right: 0 })

const total = computed(() =>
  (rows.value ?? []).reduce(
    (t, r) => ({ files: t.files + r.files.length, add: t.add + r.add, del: t.del + r.del }),
    { files: 0, add: 0, del: 0 },
  ),
)

const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1)

/** Names more than one file here has: those say their folder too, or two SKILL.md are one. */
const shared = computed(() => {
  const seen = new Set<string>()
  const twice = new Set<string>()
  for (const f of (rows.value ?? []).flatMap((r) => r.files)) {
    const n = baseName(f.path)
    if (seen.has(n)) twice.add(n)
    seen.add(n)
  }
  return twice
})
const folderOf = (p: string): string => (shared.value.has(baseName(p)) ? (p.split('/').at(-2) ?? '') : '')

/** A long name in two parts, so it is cut in its middle and keeps the end that tells it apart. */
function parts(p: string): [string, string] {
  const n = baseName(p)
  return n.length > 24 ? [n.slice(0, -12), n.slice(-12)] : [n, '']
}

const num = (n: number): string => n.toLocaleString('en-US')

/** Each hover's own number: a read that comes back after the pointer left is dropped. */
let turn = 0
let timer: ReturnType<typeof setTimeout> | undefined
let closing: ReturnType<typeof setTimeout> | undefined

/** A short wait, so crossing the bar reads nothing. */
function enter(): void {
  clearTimeout(closing)
  if (props.disabled || rows.value) return
  clearTimeout(timer)
  timer = setTimeout(() => void read(), 120)
}

/** The list scrolls, so the pointer goes onto it: a moment to cross the gap under the button. */
function leave(): void {
  clearTimeout(closing)
  if (rows.value) closing = setTimeout(close, 180)
  else close()
}

function close(): void {
  clearTimeout(timer)
  clearTimeout(closing)
  turn++
  rows.value = null
}

async function read(): Promise<void> {
  const mine = ++turn
  try {
    const got = await Promise.all(
      props.repos.filter((w) => changeCount(w) > 0).map(async (w) => {
        const files = await client.call('diff.files', { workspaceId: w.id })
        return {
          id: w.id,
          name: shortName(w.name, activeProject.value?.name),
          files: [...files].sort((a, b) => b.additions + b.deletions - a.additions - a.deletions),
          add: files.reduce((n, f) => n + f.additions, 0),
          del: files.reduce((n, f) => n + f.deletions, 0),
        }
      }),
    )
    const r = root.value?.getBoundingClientRect()
    if (mine !== turn || !r) return
    const some = got.filter((t) => t.files.length)
    if (!some.length) return
    at.value = { top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) }
    rows.value = some
  } catch {
    // Nobody asked for this by a click: no toast, the button's own title stays.
  }
}

watch(() => props.disabled, (d) => { if (d) close() })
/** Another repository under the same button: the numbers were the last one's. */
watch(() => props.repos.map((w) => w.id).join(), close)
onBeforeUnmount(close)
</script>

<template>
  <div ref="root" class="tally" @mouseenter="enter" @mouseleave="leave" @mousedown="close">
    <slot :open="!!rows" />
    <Teleport to="body">
      <div
        v-if="rows"
        class="tpop"
        :style="{ top: at.top + 'px', right: at.right + 'px' }"
        @mouseenter="enter"
        @mouseleave="leave"
      >
        <div class="hd">
          <span>{{ num(total.files) }} {{ total.files === 1 ? 'file' : 'files' }}</span>
          <span class="counts"><span class="add">+{{ num(total.add) }}</span><span class="del">−{{ num(total.del) }}</span></span>
        </div>
        <div class="list">
          <template v-for="r in rows" :key="r.id">
            <div v-if="rows.length > 1" class="repo">{{ r.name }}</div>
            <div v-for="f in r.files" :key="f.path" class="file" :title="f.path">
              <span class="name" :class="{ gone: f.status === 'D' }">
                <span class="head">{{ parts(f.path)[0] }}</span><span class="tail">{{ parts(f.path)[1] }}</span>
              </span>
              <span v-if="folderOf(f.path)" class="dir">{{ folderOf(f.path) }}</span>
              <span class="counts">
                <span v-if="f.additions" class="add">+{{ num(f.additions) }}</span>
                <span v-if="f.deletions" class="del">−{{ num(f.deletions) }}</span>
              </span>
            </div>
          </template>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.tally { display: inline-flex; flex: none; }
.tpop {
  position: fixed;
  z-index: 60;
  width: 280px;
  border-radius: var(--radius);
  border: 1px solid var(--line);
  background: var(--overlay);
  box-shadow: var(--shadow-md);
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
  -webkit-app-region: no-drag;
}
.hd {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  padding: 8px 12px 7px;
  border-bottom: 1px solid var(--line-overlay);
  font-weight: 500;
  color: var(--text);
}
/* No scrollbar: its track is 11px of nothing down the right of the card. The
   last lines fade while there are more, and at the end only the padding does. */
.list {
  max-height: min(250px, calc(100vh - 120px));
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 4px 0 8px;
  scrollbar-width: none;
  mask-image: linear-gradient(to bottom, #000 calc(100% - 12px), transparent);
}
.list::-webkit-scrollbar { display: none; }
.repo { padding: 5px 12px 2px; font-size: 11.5px; color: var(--text-dim); }
/* The ink of a menu's rows and the Diff's small counts: the total is what reads first. */
.file { display: flex; align-items: baseline; gap: 8px; padding: 3px 12px; white-space: nowrap; color: var(--text-muted); }
.name { display: inline-flex; min-width: 0; }
.name.gone { color: var(--text-dim); text-decoration: line-through; }
.head { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.tail { flex: none; }
.dir { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; font-size: 11.5px; color: var(--text-dim); }
.counts { display: inline-flex; flex: none; gap: 6px; margin-left: auto; font-size: 11px; }
.hd .counts { font-size: 12px; }
.add { color: var(--ok); }
.del { color: var(--danger); }
</style>
