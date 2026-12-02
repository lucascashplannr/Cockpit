<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ChartColumn, Check, ChevronDown, Hammer, LayoutGrid, MessagesSquare, MousePointerClick } from '@lucide/vue'
import { modelLabel } from '@cockpit/shared'
import type { Conversation, UsageHour, UsageSlice, UsageStats } from '@cockpit/shared'
import DialogShell from './DialogShell.vue'
import OverflowMenu from './OverflowMenu.vue'
import { client, openConversation, state, toast } from '../core/store.js'

/**
 * What has been done here, counted and drawn: the conversations, what the
 * agent did in them and what a person did around them. Read on open from
 * `usage.stats`; nothing here is live.
 */

const SECTIONS = [
  { id: 'overview', label: 'Overview', icon: LayoutGrid },
  { id: 'conversations', label: 'Conversations', icon: MessagesSquare },
  { id: 'tools', label: 'Agent tools', icon: Hammer },
  { id: 'actions', label: 'Your actions', icon: MousePointerClick },
] as const
type SectionId = (typeof SECTIONS)[number]['id']

const RANGES = [
  { id: '7', label: '7 days', days: 7 },
  { id: '30', label: '30 days', days: 30 },
  { id: '90', label: '90 days', days: 90 },
  { id: 'all', label: 'All', days: 0 },
] as const

const DAY = 86_400_000

// ── formats ──────────────────────────────────────────────────────────────
const int = (n: number) => Math.round(n).toLocaleString('en-US')
function compact(n: number): string {
  const a = Math.abs(n)
  if (a >= 1e9) return (n / 1e9).toFixed(a >= 1e10 ? 0 : 1) + 'B'
  if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M'
  if (a >= 1e3) return (n / 1e3).toFixed(a >= 1e4 ? 0 : 1) + 'k'
  return String(Math.round(n))
}
function dur(ms: number): string {
  const m = ms / 60_000
  if (m < 1) return ms ? '<1 min' : '0'
  if (m < 60) return Math.round(m) + ' min'
  const h = m / 60
  return (h < 10 ? h.toFixed(1).replace(/\.0$/, '') : int(h)) + ' h'
}
function usd(n: number): string {
  if (n < 10) return '$' + n.toFixed(2)
  return '$' + int(n)
}
const dayFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' })
const longFmt = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })

// ── measures: the tiles are the chart's switch ─────────────────────────
type Measure = 'turns' | 'conversations' | 'agentMs' | 'output' | 'costUsd' | 'tools' | 'acts'
const MEASURES: { id: Measure; label: string; fmt: (n: number) => string; title: string }[] = [
  { id: 'turns', label: 'Messages', fmt: int, title: 'Messages you sent: one per turn' },
  { id: 'conversations', label: 'Conversations', fmt: int, title: 'Conversations started' },
  { id: 'agentMs', label: 'Agent time', fmt: dur, title: 'Time the agent spent working, summed over its turns' },
  { id: 'output', label: 'Tokens', fmt: compact, title: 'Tokens the model wrote' },
  { id: 'costUsd', label: 'Cost', fmt: usd, title: 'What the engine reports these tokens cost at API prices' },
  { id: 'tools', label: 'Tool calls', fmt: compact, title: 'Tools the agent called' },
  { id: 'acts', label: 'Your actions', fmt: int, title: 'Commits, pushes, servers, commands, undo…' },
]

// ── state ────────────────────────────────────────────────────────────────
const section = ref<SectionId>('overview')
const range = ref<(typeof RANGES)[number]['id']>('30')
const projectId = ref<string | null>(null)
const measure = ref<Measure>('turns')
const data = ref<UsageStats | null>(null)
const loading = ref(false)
let asked = 0

function startOfDay(t: number): number {
  const d = new Date(t)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

async function load() {
  const r = RANGES.find((x) => x.id === range.value)!
  const from = r.days ? startOfDay(Date.now()) - (r.days - 1) * DAY : undefined
  const mine = ++asked
  loading.value = true
  try {
    const s = await client.call('usage.stats', { from, ...(projectId.value ? { projectId: projectId.value } : {}) })
    if (mine === asked) data.value = s
  } catch (e) {
    if (mine === asked) toast('error', 'Usage could not be read', { lines: [e instanceof Error ? e.message : String(e)] })
  } finally {
    if (mine === asked) loading.value = false
  }
}

watch(
  () => state.usageOpen,
  (open) => {
    if (open) void load()
  },
  { immediate: true },
)
watch([range, projectId], () => {
  if (state.usageOpen) void load()
})

function close() {
  state.usageOpen = false
}

const t = computed(() => data.value?.totals ?? null)

/** The tile's figure, and one fact under it. */
const tiles = computed(() => {
  const x = t.value
  if (!x) return []
  const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) + '%' : '0%')
  const read = x.inputFresh + x.cacheRead + x.cacheCreation
  return MEASURES.map((m) => {
    switch (m.id) {
      case 'turns':
        return { ...m, value: int(x.turns), sub: x.activeDays ? Math.round(x.turns / x.activeDays) + ' per active day' : '' }
      case 'conversations':
        return { ...m, value: int(x.conversations), sub: x.conversations ? (x.turns / x.conversations).toFixed(1) + ' on average' : '', subTitle: 'Messages per conversation, on average' }
      case 'agentMs':
        return { ...m, value: dur(x.agentMs), sub: 'longest turn ' + dur(x.longestTurnMs) }
      case 'output':
        return { ...m, value: compact(x.output), sub: compact(read) + ' read', subTitle: compact(x.cacheRead) + ' from cache, ' + compact(x.cacheCreation) + ' cached, ' + compact(x.inputFresh) + ' fresh' }
      case 'costUsd':
        return { ...m, value: usd(x.costUsd), sub: x.turns ? usd(x.costUsd / x.turns) + ' a message' : '' }
      case 'tools':
        return { ...m, value: compact(x.tools), sub: pct(x.toolErrors, x.tools) + ' failed' }
      case 'acts':
        return { ...m, value: int(x.acts), sub: x.undoneTurns ? x.undoneTurns + ' turns undone' : '' }
    }
  })
})

const fmtOf = (m: Measure) => MEASURES.find((x) => x.id === m)!.fmt

// ── the activity chart: a column per day, or per week past four months ──
interface Bucket { start: number; end: number; v: Record<Measure, number> }
const zero = (): Record<Measure, number> => ({ turns: 0, conversations: 0, agentMs: 0, output: 0, costUsd: 0, tools: 0, acts: 0 })

function weekStart(t: number): number {
  const d = new Date(startOfDay(t))
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
  return d.getTime()
}

const buckets = computed<{ step: 'day' | 'week'; list: Bucket[] }>(() => {
  const s = data.value
  if (!s) return { step: 'day', list: [] }
  const first = startOfDay(s.from)
  const last = startOfDay(s.to)
  const step = (last - first) / DAY > 120 ? 'week' : 'day'
  const list: Bucket[] = []
  const index = new Map<number, Bucket>()
  for (let d = step === 'week' ? weekStart(first) : first; d <= last; ) {
    const next = new Date(d)
    next.setDate(next.getDate() + (step === 'week' ? 7 : 1))
    const b = { start: d, end: next.getTime(), v: zero() }
    list.push(b)
    index.set(d, b)
    d = next.getTime()
  }
  for (const h of s.hours) {
    const key = step === 'week' ? weekStart(h.t) : startOfDay(h.t)
    const b = index.get(key)
    if (!b) continue
    for (const k of Object.keys(b.v) as Measure[]) b.v[k] += h[k as keyof UsageHour] as number
  }
  return { step, list }
})

/** A round top for the axis: 1, 2 or 5 times a power of ten. */
function niceMax(n: number): number {
  if (n <= 0) return 1
  const p = Math.pow(10, Math.floor(Math.log10(n)))
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= n) return m * p
  return 10 * p
}
const chartMax = computed(() => niceMax(Math.max(0, ...buckets.value.list.map((b) => b.v[measure.value]))))
const xLabels = computed(() => {
  const l = buckets.value.list
  if (!l.length) return []
  const picks = l.length <= 8 ? l.map((_, i) => i) : [0, Math.floor(l.length / 3), Math.floor((2 * l.length) / 3), l.length - 1]
  return picks.map((i) => ({ i, text: dayFmt.format(l[i]!.start), left: ((i + 0.5) / l.length) * 100 }))
})

/** Which chart the card belongs to: each draws only its own. */
const hover = ref<{ plot: 'cols' | 'heat'; x: number; y: number; flip: boolean; title: string; lines: [string, string][] } | null>(null)
function hoverBucket(e: MouseEvent, b: Bucket) {
  const box = (e.currentTarget as HTMLElement).closest('.plot')!.getBoundingClientRect()
  const title =
    buckets.value.step === 'week'
      ? 'Week of ' + dayFmt.format(b.start)
      : longFmt.format(b.start)
  const lines: [string, string][] = MEASURES.filter((m) => m.id !== 'conversations').map((m) => [m.label, m.fmt(b.v[m.id])])
  const x = e.clientX - box.left
  hover.value = { plot: 'cols', x, y: e.clientY - box.top, flip: x > box.width / 2, title, lines }
}

// ── when: weekday by hour ────────────────────────────────────────────────
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const grid = computed(() => {
  const cells = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0))
  for (const h of data.value?.hours ?? []) {
    const d = new Date(h.t)
    cells[(d.getDay() + 6) % 7]![d.getHours()]! += h[measure.value as keyof UsageHour] as number
  }
  const max = Math.max(0, ...cells.flat())
  return { cells, max }
})
/** Five steps of the accent, so a cell reads as a level and not a shade. */
function level(v: number): number {
  if (!v || !grid.value.max) return 0
  return Math.min(5, Math.ceil((v / grid.value.max) * 5))
}
function hoverCell(e: MouseEvent, day: number, hour: number, v: number) {
  const box = (e.currentTarget as HTMLElement).closest('.plot')!.getBoundingClientRect()
  const m = MEASURES.find((x) => x.id === measure.value)!
  const x = e.clientX - box.left
  hover.value = {
    plot: 'heat',
    x,
    y: e.clientY - box.top,
    // past the middle the card opens to the left, so it never runs off the sheet
    flip: x > box.width / 2,
    title: WEEKDAYS[day] + ', ' + String(hour).padStart(2, '0') + ':00 to ' + String(hour + 1).padStart(2, '0') + ':00',
    lines: [[m.label, m.fmt(v)]],
  }
}

// ── tables ───────────────────────────────────────────────────────────────
type Col = 'conversations' | 'turns' | 'agentMs' | 'output' | 'costUsd'
const COLS: { id: Col; label: string; fmt: (n: number) => string }[] = [
  { id: 'conversations', label: 'Conv.', fmt: int },
  { id: 'turns', label: 'Messages', fmt: int },
  { id: 'agentMs', label: 'Agent time', fmt: dur },
  { id: 'output', label: 'Tokens', fmt: compact },
  { id: 'costUsd', label: 'Cost', fmt: usd },
]
const sortBy = ref<Col>('costUsd')
function sorted<T extends Record<Col, number>>(rows: T[]): T[] {
  return [...rows].sort((a, b) => b[sortBy.value] - a[sortBy.value])
}
function share(rows: Record<Col, number>[], row: Record<Col, number>): number {
  const max = Math.max(0, ...rows.map((r) => r[sortBy.value]))
  return max ? (row[sortBy.value] / max) * 100 : 0
}
const groups = computed<{ title: string; rows: (UsageSlice & { sub?: string })[] }[]>(() => {
  const s = data.value
  if (!s) return []
  const out: { title: string; rows: (UsageSlice & { sub?: string })[] }[] = []
  if (!projectId.value && s.projects.length > 1) out.push({ title: 'Projects', rows: s.projects })
  if (s.topics.length) out.push({ title: 'Topics', rows: s.topics.map((r) => ({ ...r, sub: projectId.value ? undefined : r.project })) })
  out.push({ title: 'Models', rows: s.models.map((r) => ({ ...r, name: r.id ? modelLabel(r.id) : 'Unknown' })) })
  return out
})

const opening = ref<string | null>(null)
async function open(id: string) {
  opening.value = id
  try {
    let c: Conversation | undefined = state.agents.find((a) => a.id === id)
    if (!c) c = (await client.call('agent.removed', undefined).catch(() => [] as Conversation[])).find((a) => a.id === id)
    if (!c) {
      toast('info', 'That conversation is no longer there')
      return
    }
    openConversation(c)
    close()
  } finally {
    opening.value = null
  }
}

// ── tools ────────────────────────────────────────────────────────────────
/** `mcp__cockpit__memory_note` → memory note, from cockpit. */
function toolName(raw: string): { name: string; from: string | null } {
  const m = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(raw)
  if (m) return { name: m[2]!.replace(/_/g, ' '), from: m[1]!.replace(/_/g, ' ') }
  return { name: raw, from: null }
}
const tools = computed(() => {
  const list = data.value?.tools ?? []
  const max = Math.max(0, ...list.map((x) => x.count))
  return list.map((x) => ({ ...x, ...toolName(x.name), raw: x.name, w: max ? (x.count / max) * 100 : 0 }))
})

// ── acts ─────────────────────────────────────────────────────────────────
const ACT: Record<string, [group: string, label: string]> = {
  'git:commit': ['Git', 'Commit'],
  'git.message_drafted': ['Git', 'Draft a commit message'],
  'git:push': ['Git', 'Push'],
  'git:topic.push': ['Git', 'Push'],
  'git:pull': ['Git', 'Pull'],
  'git:switch': ['Git', 'Switch branch'],
  'git:branch': ['Git', 'Branch'],
  'git:rebase': ['Git', 'Rebase'],
  'git:topic.rebase': ['Git', 'Rebase'],
  'git:topic.merge': ['Git', 'Merge'],
  'git:feature.land': ['Git', 'Merge'],
  'git:merge': ['Git', 'Merge'],
  'git:stash': ['Git', 'Stash'],
  'git:stash pop': ['Git', 'Stash'],
  'git:stash drop': ['Git', 'Stash'],
  'git:stash apply': ['Git', 'Stash'],
  'git.discarded': ['Git', 'Discard changes'],
  'git.conflict.resolved': ['Git', 'Resolve a conflict'],
  'git:topic.open': ['Topics', 'Create'],
  'git:feature.open': ['Topics', 'Create'],
  'git:topic.close': ['Topics', 'Close'],
  'git:feature.close': ['Topics', 'Close'],
  'git:topic.delete': ['Topics', 'Delete'],
  'topic.adopted': ['Topics', 'Adopt'],
  'topic.renamed': ['Topics', 'Rename'],
  'agent.permission': ['Conversations', 'Answer the agent'],
  'agent.reverted': ['Conversations', 'Undo'],
  'agent.forked': ['Conversations', 'Fork'],
  'agent.compacted': ['Conversations', 'Compact'],
  'runtime.up': ['Run', 'Start a server'],
  'command.run': ['Run', 'Run a command'],
  'terminal.opened': ['Run', 'Open a terminal'],
  'docs.rejected': ['Project', 'Turn down a docs change'],
  'project.repo_added': ['Project', 'Add a repository'],
}
const GROUP_ORDER = ['Git', 'Topics', 'Conversations', 'Run', 'Project', 'Other']
const acts = computed(() => {
  const by = new Map<string, Map<string, number>>()
  for (const a of data.value?.acts ?? []) {
    const [g, label] = ACT[a.name] ?? ['Other', a.name.replace(/^git:/, 'git ')]
    const m = by.get(g) ?? new Map<string, number>()
    m.set(label, (m.get(label) ?? 0) + a.count)
    by.set(g, m)
  }
  const all = [...by.values()].flatMap((m) => [...m.values()])
  const max = Math.max(0, ...all)
  return GROUP_ORDER.filter((g) => by.has(g)).map((g) => {
    const rows = [...by.get(g)!.entries()].map(([label, count]) => ({ label, count, w: max ? (count / max) * 100 : 0 }))
    rows.sort((a, b) => b.count - a.count)
    return { group: g, total: rows.reduce((n, r) => n + r.count, 0), rows }
  })
})

const countsNote = computed(() => {
  const s = data.value
  if (!s?.countsSince) return ''
  return 'Counted since ' + dayFmt.format(s.countsSince) + '. Older tool calls and actions left the journal before they were counted.'
})
const countsPartial = computed(() => {
  const s = data.value
  return !!s?.countsSince && s.countsSince > s.from + DAY
})

const empty = computed(() => !!data.value && data.value.totals.turns === 0 && data.value.totals.acts === 0)
const projectName = computed(() => state.projects.find((p) => p.id === projectId.value)?.name ?? 'All projects')
const title = computed(() => SECTIONS.find((s) => s.id === section.value)!.label)
</script>

<template>
  <DialogShell v-if="state.usageOpen" :title="title" :width="1120" :height="780" @close="close">
    <template #side>
      <span class="section-label side-h">Usage</span>
      <button
        v-for="s in SECTIONS"
        :key="s.id"
        class="nav"
        :class="{ on: section === s.id }"
        @click="section = s.id"
      >
        <component :is="s.icon" class="sm ic" />{{ s.label }}
      </button>
      <span class="grow" />
      <span v-if="data?.firstTurnAt" class="side-f" :title="countsNote">
        Since {{ dayFmt.format(data.firstTurnAt) }}
      </span>
    </template>

    <div class="usage" :class="{ dim: loading && data }">
      <div class="bar">
        <div class="seg" role="radiogroup" aria-label="Range">
          <button v-for="r in RANGES" :key="r.id" :class="{ on: range === r.id }" @click="range = r.id">
            {{ r.label }}
          </button>
        </div>
        <span class="grow" />
        <OverflowMenu v-if="state.projects.length > 1" label="Which projects to count">
          <template #trigger>{{ projectName }}<ChevronDown class="sm" /></template>
          <button @click="projectId = null">
            <Check :class="{ off: projectId !== null }" />All projects
          </button>
          <button v-for="p in state.projects" :key="p.id" :title="p.root" @click="projectId = p.id">
            <Check :class="{ off: projectId !== p.id }" />{{ p.name }}
          </button>
        </OverflowMenu>
      </div>

      <div v-if="!data" class="empty"><ChartColumn /><span>Reading…</span></div>
      <div v-else-if="empty" class="empty">
        <ChartColumn />
        <strong>Nothing in this range</strong>
        <span v-if="range !== 'all'">Try a longer one.</span>
      </div>

      <!-- Overview -->
      <template v-else-if="section === 'overview'">
        <div class="tiles">
          <button
            v-for="tile in tiles"
            :key="tile.id"
            class="tile"
            :class="{ on: measure === tile.id }"
            :title="tile.title"
            @click="measure = tile.id"
          >
            <span class="tl">{{ tile.label }}</span>
            <span class="tv">{{ tile.value }}</span>
            <span class="ts" :title="'subTitle' in tile ? tile.subTitle : undefined">{{ tile.sub }}</span>
          </button>
        </div>

        <section class="card">
          <header class="ch">
            <span class="ct">{{ MEASURES.find((m) => m.id === measure)!.label }} by {{ buckets.step }}</span>
            <span
              v-if="(measure === 'tools' || measure === 'acts') && countsPartial"
              class="cn"
              :title="countsNote"
            >since {{ dayFmt.format(data.countsSince!) }}</span>
          </header>
          <div class="plot cols" @mouseleave="hover = null">
            <div class="grid-l" style="bottom: 100%"><span>{{ fmtOf(measure)(chartMax) }}</span></div>
            <div class="grid-l" style="bottom: 50%"><span>{{ fmtOf(measure)(chartMax / 2) }}</span></div>
            <div class="grid-l base" style="bottom: 0" />
            <div class="colrow">
              <div
                v-for="b in buckets.list"
                :key="b.start"
                class="col"
                @mousemove="hoverBucket($event, b)"
              >
                <i
                  v-if="b.v[measure] > 0"
                  :style="{ height: Math.max(2, (b.v[measure] / chartMax) * 100) + '%' }"
                />
              </div>
            </div>
            <div class="xl">
              <span v-for="x in xLabels" :key="x.i" :style="{ left: x.left + '%' }">{{ x.text }}</span>
            </div>
            <div v-if="hover?.plot === 'cols'" class="tip" :class="{ flip: hover.flip }" :style="{ left: hover.x + 'px', top: hover.y + 'px' }">
              <b>{{ hover.title }}</b>
              <span v-for="[k, v] in hover.lines" :key="k" class="tr"><span>{{ k }}</span><span>{{ v }}</span></span>
            </div>
          </div>
        </section>

        <section class="card">
          <header class="ch"><span class="ct">When</span></header>
          <div class="plot heat" @mouseleave="hover = null">
            <div v-for="(row, d) in grid.cells" :key="d" class="hrow">
              <span class="hd">{{ WEEKDAYS[d] }}</span>
              <span
                v-for="(v, h) in row"
                :key="h"
                class="cell"
                :class="'l' + level(v)"
                @mousemove="hoverCell($event, d, h, v)"
              />
            </div>
            <div class="hrow hx">
              <span class="hd" />
              <span v-for="h in 24" :key="h" class="hh">{{ (h - 1) % 6 === 0 ? h - 1 : '' }}</span>
            </div>
            <div v-if="hover?.plot === 'heat'" class="tip" :class="{ flip: hover.flip }" :style="{ left: hover.x + 'px', top: hover.y + 'px' }">
              <b>{{ hover.title }}</b>
              <span v-for="[k, v] in hover.lines" :key="k" class="tr"><span>{{ k }}</span><span>{{ v }}</span></span>
            </div>
          </div>
        </section>
      </template>

      <!-- Conversations -->
      <template v-else-if="section === 'conversations'">
        <section v-for="g in groups" :key="g.title" class="card">
          <table class="tbl">
            <thead>
              <tr>
                <th class="name">{{ g.title }}</th>
                <th
                  v-for="c in COLS"
                  :key="c.id"
                  class="num sortable"
                  :class="{ on: sortBy === c.id }"
                  @click="sortBy = c.id"
                >{{ c.label }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in sorted(g.rows)" :key="r.id || r.name">
                <td class="name">
                  <span class="nm"><span class="ellip">{{ r.name }}</span><span v-if="r.sub" class="sub">{{ r.sub }}</span></span>
                  <span class="meter"><i :style="{ width: share(g.rows, r) + '%' }" /></span>
                </td>
                <td v-for="c in COLS" :key="c.id" class="num" :class="{ on: sortBy === c.id }">{{ c.fmt(r[c.id]) }}</td>
              </tr>
            </tbody>
          </table>
        </section>

        <section class="card">
          <table class="tbl">
            <thead>
              <tr>
                <th class="name">Heaviest conversations</th>
                <th
                  v-for="c in COLS.filter((c) => c.id !== 'conversations')"
                  :key="c.id"
                  class="num sortable"
                  :class="{ on: sortBy === c.id }"
                  @click="sortBy = c.id"
                >{{ c.label }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="c in sorted(data.conversations.map((x) => ({ ...x, conversations: 1 })))"
                :key="c.id"
                class="link"
                :class="{ busy: opening === c.id }"
                :title="c.removed ? 'Removed from the list; opens from the removed ones' : 'Open'"
                @click="open(c.id)"
              >
                <td class="name">
                  <span class="nm">
                    <span class="ellip">{{ c.title }}</span>
                    <span class="sub">{{ [c.topic, projectId ? null : c.project].filter(Boolean).join(' · ') }}<template v-if="c.removed"> · removed</template></span>
                  </span>
                </td>
                <td
                  v-for="col in COLS.filter((x) => x.id !== 'conversations')"
                  :key="col.id"
                  class="num"
                  :class="{ on: sortBy === col.id }"
                >{{ col.fmt(c[col.id]) }}</td>
              </tr>
            </tbody>
          </table>
        </section>
      </template>

      <!-- Agent tools -->
      <template v-else-if="section === 'tools'">
        <section class="card">
          <table class="tbl">
            <thead>
              <tr>
                <th class="name">
                  Tool
                  <span v-if="countsPartial" class="cn" :title="countsNote">since {{ dayFmt.format(data.countsSince!) }}</span>
                </th>
                <th class="num">Calls</th>
                <th class="num">Failed</th>
                <th class="num">Rate</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="x in tools" :key="x.raw" :title="x.raw">
                <td class="name">
                  <span class="nm"><span class="ellip">{{ x.name }}</span><span v-if="x.from" class="sub">{{ x.from }}</span></span>
                  <span class="meter"><i :style="{ width: x.w + '%' }" /></span>
                </td>
                <td class="num on">{{ int(x.count) }}</td>
                <td class="num">{{ x.errors ? int(x.errors) : '' }}</td>
                <td class="num" :class="{ warn: x.count >= 20 && (x.errors ?? 0) / x.count >= 0.1 }">
                  {{ x.errors ? Math.round(((x.errors ?? 0) / x.count) * 1000) / 10 + '%' : '' }}
                </td>
              </tr>
              <tr v-if="!tools.length"><td class="name dim" colspan="4">No tool calls in this range</td></tr>
            </tbody>
          </table>
        </section>
      </template>

      <!-- Your actions -->
      <template v-else-if="section === 'actions'">
        <p v-if="countsPartial" class="cn lead" :title="countsNote">Since {{ dayFmt.format(data.countsSince!) }}, except git</p>
        <section v-for="g in acts" :key="g.group" class="card">
          <table class="tbl">
            <thead>
              <tr><th class="name">{{ g.group }}</th><th class="num">{{ int(g.total) }}</th></tr>
            </thead>
            <tbody>
              <tr v-for="r in g.rows" :key="r.label">
                <td class="name">
                  <span class="nm"><span class="ellip">{{ r.label }}</span></span>
                  <span class="meter"><i :style="{ width: r.w + '%' }" /></span>
                </td>
                <td class="num on">{{ int(r.count) }}</td>
              </tr>
            </tbody>
          </table>
        </section>
        <div v-if="!acts.length" class="empty"><MousePointerClick /><span>No actions in this range</span></div>
      </template>
    </div>
  </DialogShell>
</template>

<style scoped>
.grow { flex: 1; }

/* ── the section list: Settings' own numbers ── */
.side-h { padding: 2px 10px 12px; }
.nav {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  font-size: var(--fs-sm);
  text-align: left;
  color: var(--text-muted);
  min-width: 0;
}
.nav:hover { background: var(--hover); color: var(--text); }
.nav.on { background: var(--selected); color: var(--text); }
.ic { flex: none; color: var(--text-dim); opacity: 0.8; }
.nav.on .ic { color: var(--accent); opacity: 1; }
.side-f { padding: 0 10px; font-size: var(--fs-xs); color: var(--text-dim); }
.ellip { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.usage {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding-bottom: 14px;
  transition: opacity var(--dur-2) var(--ease-soft);
}
.usage.dim { opacity: 0.55; }
.bar { display: flex; align-items: center; gap: 12px; }
.bar :deep(.btn) { gap: 6px; }
.off { visibility: hidden; }

/* ── tiles: the figures, and the chart's switch ── */
.tiles {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(112px, 1fr));
  gap: 8px;
}
.tile {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 10px 12px 11px;
  border-radius: var(--radius);
  border: 1px solid var(--line-soft);
  background: var(--panel);
  text-align: left;
  min-width: 0;
  transition: border-color var(--dur-1) var(--ease-soft), background var(--dur-1) var(--ease-soft);
}
.tile:hover { border-color: var(--line); }
.tile.on { border-color: var(--accent); background: var(--accent-soft); }
.tl { font-size: var(--fs-xs); color: var(--text-muted); }
.tv {
  font-size: var(--fs-xl);
  font-weight: 600;
  letter-spacing: var(--track-tight);
  color: var(--text);
  font-variant-numeric: tabular-nums;
}
.ts {
  font-size: 11px;
  color: var(--text-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}

/* ── a card: one chart or one table ── */
.card {
  border: 1px solid var(--line-soft);
  border-radius: var(--radius);
  background: var(--panel);
  padding: 12px 14px;
}
.ch { display: flex; align-items: baseline; gap: 8px; margin-bottom: 10px; }
.ct { font-size: var(--fs-sm); font-weight: 600; color: var(--text); }
.cn { font-size: var(--fs-xs); font-weight: 400; color: var(--text-dim); }
.lead { margin: 0; }

.plot { position: relative; }

/* columns */
.cols { height: 190px; margin: 26px 0 22px 0; }
.grid-l {
  position: absolute;
  left: 0;
  right: 0;
  border-top: 1px dashed var(--line);
}
.grid-l.base { border-top: 1px solid var(--line); }
.grid-l span {
  position: absolute;
  left: 0;
  bottom: 2px;
  font-size: 11px;
  color: var(--text-dim);
  font-variant-numeric: tabular-nums;
  background: var(--panel);
  padding-right: 6px;
}
.colrow {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: flex-end;
}
.col {
  flex: 1;
  height: 100%;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  padding: 0 1px;
}
.col i {
  display: block;
  width: 100%;
  max-width: 26px;
  background: var(--accent);
  border-radius: 3px 3px 0 0;
  opacity: 0.85;
}
.col:hover i { opacity: 1; }
.col:hover { background: var(--hover); }
.xl { position: absolute; left: 0; right: 0; top: calc(100% + 6px); height: 14px; }
.xl span {
  position: absolute;
  transform: translateX(-50%);
  font-size: 11px;
  color: var(--text-dim);
  white-space: nowrap;
}

/* heat */
.heat { display: flex; flex-direction: column; gap: 3px; }
.hrow { display: grid; grid-template-columns: 34px repeat(24, 1fr); gap: 3px; align-items: center; }
.hd { font-size: 11px; color: var(--text-dim); }
.hh { font-size: 10px; color: var(--text-dim); }
.cell { height: 18px; border-radius: 3px; background: var(--bg-sunken); }
.cell:hover { outline: 1.5px solid var(--text-muted); outline-offset: -1px; }
.cell.l1 { background: color-mix(in oklab, var(--accent) 18%, var(--panel)); }
.cell.l2 { background: color-mix(in oklab, var(--accent) 36%, var(--panel)); }
.cell.l3 { background: color-mix(in oklab, var(--accent) 56%, var(--panel)); }
.cell.l4 { background: color-mix(in oklab, var(--accent) 78%, var(--panel)); }
.cell.l5 { background: var(--accent); }

/* the hover card */
.tip {
  position: absolute;
  z-index: 3;
  transform: translate(12px, -50%);
  pointer-events: none;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 170px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--overlay);
  border: 1px solid var(--line-overlay);
  box-shadow: var(--shadow-md);
  font-size: var(--fs-xs);
  white-space: nowrap;
}
.tip.flip { transform: translate(calc(-100% - 12px), -50%); }
.tip b { font-weight: 600; color: var(--text); margin-bottom: 2px; }
.tr { display: flex; justify-content: space-between; gap: 14px; color: var(--text-muted); }
.tr span:last-child { color: var(--text); font-variant-numeric: tabular-nums; }

/* tables */
.tbl { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: var(--fs-sm); }
.tbl th {
  font-size: var(--fs-xs);
  font-weight: 500;
  color: var(--text-dim);
  text-align: left;
  padding: 0 0 8px;
  white-space: nowrap;
}
.tbl th.name { color: var(--text); font-weight: 600; font-size: var(--fs-sm); }
.tbl th.num, .tbl td.num { text-align: right; width: 92px; padding-left: 10px; }
.tbl th.sortable { cursor: pointer; }
.tbl th.sortable:hover { color: var(--text-muted); }
.tbl th.on { color: var(--text); }
.tbl td {
  padding: 6px 0;
  border-top: 1px solid var(--line-soft);
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
  vertical-align: middle;
}
.tbl td.num.on { color: var(--text); }
.tbl td.warn { color: var(--warn); }
.tbl td.dim { color: var(--text-dim); }
.tbl td.name { color: var(--text); }
.nm { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.sub { flex: none; font-size: var(--fs-xs); color: var(--text-dim); white-space: nowrap; }
.meter { display: block; height: 3px; margin-top: 5px; border-radius: 2px; background: var(--bg-sunken); overflow: hidden; }
.meter i { display: block; height: 100%; background: var(--accent); border-radius: 2px; opacity: 0.75; }
tr.link { cursor: pointer; }
tr.link:hover td { background: var(--hover); }
tr.link.busy { opacity: 0.5; }
</style>
