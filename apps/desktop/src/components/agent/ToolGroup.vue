<script setup lang="ts">
import { asLocal } from './remoteTool.js'
import { computed, ref } from 'vue'
import { ChevronRight, CircleAlert, Hand, Zap } from '@lucide/vue'
import type { PermissionMode } from '@cockpit/shared'
import ToolCall from './ToolCall.vue'
import { unaskedTitle } from './unasked.js'

/**
 * A run of calls, as one sentence — however few of them there are.
 *
 * A turn is routinely twenty calls long, and the transcript rendered every one
 * of them as a full card — so reading what an agent did meant scrolling past
 * what it did. The calls are not the work; they are how the work was done, and
 * they belong folded until someone asks.
 *
 * It used to take two calls before folding was thought worth a click, which
 * meant a turn's single `cat package.json` still landed as a card with its
 * output in it — the one shape Lucas pointed at and said he does not want to
 * see every day. One call gets the same line as twenty; the line is not a
 * saving of space, it is the level the transcript is read at.
 *
 * A refusal or a failure folds too. It used to open itself, and a turn that
 * went on to fix its own failed command was left with a red card in the middle
 * of it — the loudest thing on screen, about something already dealt with.
 * The line says so instead: it turns amber, names the count ("ran 5 commands
 * (1 failed)") and carries the badge, which is enough to know it is there.
 */
export interface Call {
  id: string
  tool: string
  input: Record<string, unknown>
  result: { stdout: string; stderr: string; isError: boolean; interrupted: boolean } | null
  denied: boolean
  unasked?: PermissionMode | null
}

const props = defineProps<{
  calls: Call[]
  /** Whether the turn is still going — see `ToolCall.live`. A group in a
   *  finished turn never says anything is running. */
  live?: boolean
  /** The screenshots are drawn on the line (BrowserShots, in the tail slot), so the words leave out their count. */
  shotsOnLine?: boolean
}>()

const failed = computed(() => props.calls.filter((c) => c.denied || c.result?.isError))
const pending = computed(() => (props.live === false ? [] : props.calls.filter((c) => !c.result)))

/**
 * What went through that Manual would have stopped, counted on the folded line
 * — the calls are folded, so a mark only on each of them would be a mark
 * nobody unfolds to find.
 */
const unasked = computed(() => props.calls.filter((c) => c.unasked && !c.denied))
const unaskedHint = computed(() => {
  const modes = [...new Set(unasked.value.map((c) => c.unasked!))]
  return unaskedTitle(modes.length === 1 ? modes[0]! : null, unasked.value.length)
})

const open = ref(false)
const shown = computed(() => (open.value ? props.calls : []))
function toggle(): void {
  open.value = !open.value
}

const str = (input: Record<string, unknown>, k: string): string => {
  const v = input[k]
  return typeof v === 'string' ? v : ''
}

/** The last path segment: the directory is the same on every row of a group. */
function name(c: Call): string {
  const p = str(c.input, 'file_path') || str(c.input, 'path') || str(c.input, 'notebook_path')
  return p.split('/').pop() ?? p
}

const isBrowser = (t: string): boolean => t.startsWith('mcp__cockpit__browser_')

/** `localhost:5173` out of whatever was navigated to; back / forward are no host. */
function hostOf(url: string): string {
  if (!url || ['back', 'forward', 'reload'].includes(url)) return ''
  try {
    return new URL(/^[a-z]+:\/\//i.test(url) ? url : 'http://' + url).host
  } catch {
    return ''
  }
}

const WRITES = new Set(['Write'])
const EDITS = new Set(['Edit', 'NotebookEdit'])
const SEARCHES = new Set(['Glob', 'Grep'])

function plural(n: number, one: string, many = one + 's'): string {
  return n + ' ' + (n === 1 ? one : many)
}

/**
 * What happened, counted rather than listed.
 *
 * It used to name the files — "edited auth.vue, router.js +3 more" — which
 * grows with the work and is the half of the line that pushes everything else
 * off the end. A count is the same length whether the turn touched two files
 * or forty, and the names are one click away in the calls themselves.
 *
 * Order: what was changed first, because that is the only part of a group that
 * touched the repository.
 */
const summary = computed(() => {
  const parts: string[] = []
  const count = (has: (t: string) => boolean): number =>
    props.calls.filter((c) => has(asLocal(c.tool))).length

  const created = count((t) => WRITES.has(t))
  if (created) parts.push('created ' + plural(created, 'file'))

  const edited = count((t) => EDITS.has(t))
  if (edited) parts.push('edited ' + plural(edited, 'file'))

  const ran = props.calls.filter((c) => asLocal(c.tool) === 'Bash')
  if (ran.length) {
    // The failure count rides on the phrase it belongs to rather than only on
    // the badge at the end: "ran 26 commands (1 failed)" says which of the
    // twenty-six is worth opening for.
    const bad = ran.filter((c) => c.denied || c.result?.isError).length
    parts.push('ran ' + plural(ran.length, 'command') + (bad ? ' (' + bad + ' failed)' : ''))
  }

  const read = count((t) => t === 'Read')
  if (read) parts.push('read ' + plural(read, 'file'))

  const searched = count((t) => SEARCHES.has(t))
  if (searched) parts.push(plural(searched, 'search', 'searches'))

  if (props.calls.some((c) => c.tool === 'TodoWrite')) parts.push('updated the plan')

  // The browser, as what was looked at: the pages, then the pictures.
  const browsing = props.calls.filter((c) => isBrowser(c.tool))
  if (browsing.length) {
    const hosts = [...new Set(browsing.map((c) => hostOf(str(c.input, 'url'))).filter(Boolean))]
    const shots = browsing.reduce(
      (n, c) => n + (c.tool.endsWith('__browser_screenshot') ? 1 : c.tool.endsWith('__browser_responsive') ? (c.result?.stdout.match(/shot:/g)?.length ?? 0) : 0),
      0,
    )
    parts.push(
      (hosts.length === 1 ? 'checked ' + hosts[0] : 'used the browser') +
        (shots && !props.shotsOnLine ? ' (' + plural(shots, 'screenshot') + ')' : ''),
    )
  }

  const rest = count(
    (t) => !WRITES.has(t) && !EDITS.has(t) && !SEARCHES.has(t) && !isBrowser(t) && !['Bash', 'Read', 'TodoWrite'].includes(t),
  )
  if (rest) parts.push('used ' + plural(rest, 'other tool'))

  if (!parts.length) return plural(props.calls.length, 'call')
  // Sentence case, once, at the front — the parts read as a list after it.
  return parts[0]!.charAt(0).toUpperCase() + parts[0]!.slice(1) + (parts.length > 1 ? ', ' + parts.slice(1).join(', ') : '')
})

/**
 * What the group did to the tree, in lines.
 *
 * Both sides of every edit are already in the call — that is what the expanded
 * card draws its diff from — so this costs nothing to know and is the one
 * number that says how big a fold is without opening it. A `Write` is all
 * addition, which is what makes "created 4 files +542 −0" read true.
 *
 * Only ever an estimate of the *edit*, never of the file: a replacement of two
 * lines by two lines counts as both, which is what a diff would say too.
 */
const stat = computed(() => {
  let add = 0
  let del = 0
  for (const c of props.calls) {
    const s = (k: string): string => (typeof c.input[k] === 'string' ? (c.input[k] as string) : '')
    if (asLocal(c.tool) === 'Write') add += s('content').split('\n').length
    else if (EDITS.has(asLocal(c.tool))) {
      const from = s('old_string')
      const to = s('new_string')
      if (from) del += from.split('\n').length
      if (to) add += to.split('\n').length
    }
  }
  return add || del ? { add, del } : null
})

/*
 * The group used to spell out the command in flight beside its summary. The
 * live line under the turn now names it — held long enough to read, which this
 * never was — so the same long command was on screen twice, one copy of it
 * changing with every call. What is left here is the three dots: this line
 * says *that* something is running, and the line below says what.
 */
</script>

<template>
  <div class="tg" :class="{ bad: failed.length }">
    <button class="line" @click="toggle">
      <ChevronRight class="xs chev" :class="{ turned: shown.length }" />
      <span class="what">{{ summary }}</span>
      <span v-if="stat" class="stat">
        <i class="add">+{{ stat.add }}</i><i class="del">−{{ stat.del }}</i>
      </span>
      <slot name="tail" />
      <span class="grow" />
      <span v-if="unasked.length" class="unasked" :title="unaskedHint"><Zap class="xs" />{{ unasked.length }}</span>
      <span v-if="failed.some((c) => c.denied)" class="tag warn"><Hand class="xs" /> refused</span>
      <span v-else-if="failed.length" class="tag bad"><CircleAlert class="xs" /> failed</span>
      <span v-else-if="pending.length" class="dots"><i /><i /><i /></span>
    </button>

    <div v-if="shown.length" class="calls">
      <ToolCall
        v-for="c in shown"
        :key="c.id"
        :tool="c.tool"
        :input="c.input"
        :result="c.result"
        :denied="c.denied"
        :unasked="c.unasked"
        :live="live"
      />
    </div>
  </div>
</template>

<style scoped>
.tg { margin: 8px 0; }

.line {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 5px 8px 5px 4px;
  border-radius: var(--radius-sm);
  font-size: var(--fs-xs);
  color: var(--text-muted);
  text-align: left;
}
.line:hover { background: var(--hover); color: var(--text); }
.tg.bad .line { color: var(--warn); }

.chev { flex: none; color: var(--text-dim); transition: transform var(--dur-1) var(--ease-soft); }
.chev.turned { transform: rotate(90deg); }
.what { flex: none; }

/* What it did to the tree, in the two colours the review pane already uses.
   Tabular figures so a column of these does not shimmer as the numbers grow. */
.stat {
  flex: none;
  display: inline-flex;
  gap: 6px;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  font-style: normal;
}
.stat i { font-style: normal; }
.stat .add { color: var(--ok); }
.stat .del { color: var(--danger); }

.grow { flex: 1; }

.tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10px;
}
.tag.warn { color: var(--warn); }
.tag.bad { color: var(--danger); }
.xs { width: 11px; height: 11px; }
/* See ToolCall's: findable on hover, never louder than the summary. */
.unasked {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  color: var(--text-dim);
  opacity: 0.8;
}
.line:hover .unasked { opacity: 1; }

.dots { display: inline-flex; gap: 3px; }
.dots i {
  width: 3px;
  height: 3px;
  border-radius: 50%;
  background: var(--agent);
  animation: pulse 1.1s var(--ease-soft) infinite;
}
.dots i:nth-child(2) { animation-delay: 0.15s; }
.dots i:nth-child(3) { animation-delay: 0.3s; }

/* Indented under the line that stands for them: they are its detail. */
.calls {
  display: flex;
  flex-direction: column;
  gap: 6px;
  /* A breath under the header, a touch less than between the calls: the calls
     are its detail, not its siblings. */
  margin-top: 4px;
  margin-left: 14px;
  padding-left: 8px;
  border-left: 1px solid var(--line-soft);
}
</style>
