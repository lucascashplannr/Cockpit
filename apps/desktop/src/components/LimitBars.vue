<script setup lang="ts">
import { computed } from 'vue'
import type { AccountLimits, PlanLimit } from '@cockpit/shared'

/**
 * An account's plan limits as thin bars, as the Claude app shows them: the
 * 5-hour window and the week. `all` adds the per-model weeks.
 */
const props = defineProps<{ limits: AccountLimits | null; all?: boolean }>()

const shown = computed<PlanLimit[]>(() => {
  const l = props.limits?.limits ?? []
  return props.all ? l : l.filter((x) => x.kind === 'session' || x.kind === 'weekly_all')
})

/** Read earlier and not again since: when, and why in the title. */
const stale = computed(() => {
  const l = props.limits
  if (!l?.problem || !l.readAt) return null
  return 'as of ' + clock(l.readAt)
})

// Words in English like the rest of the window (the Usage sheet does the same).
const clockFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' })
const dayFmt = new Intl.DateTimeFormat('en-GB', { weekday: 'short' })
const dateFmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' })

function clock(ms: number): string {
  return clockFmt.format(ms)
}

function resets(ms: number | null): string {
  if (!ms) return ''
  const d = new Date(ms)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return 'Resets at ' + clock(ms)
  if (ms - now.getTime() < 6 * 86_400_000) return 'Resets ' + dayFmt.format(ms) + ' ' + clock(ms)
  return 'Resets ' + dateFmt.format(ms)
}

function level(p: number): string {
  return p >= 90 ? 'full' : p >= 75 ? 'high' : ''
}
</script>

<template>
  <div class="lb">
    <div v-for="x in shown" :key="x.kind + x.label" class="lim">
      <div class="line">
        <span class="lbl">{{ x.label }}</span>
        <span class="rs">{{ resets(x.resetsAt) }}</span>
        <span class="pc">{{ Math.round(x.percent) }}%</span>
      </div>
      <div class="bar"><span :class="level(x.percent)" :style="{ width: x.percent + '%' }" /></div>
    </div>
    <div v-if="!shown.length && limits?.problem" class="none" :title="limits.problem">Limits unread for now</div>
    <div v-else-if="stale" class="none" :title="limits?.problem ?? ''">{{ stale }}</div>
  </div>
</template>

<style scoped>
.lb { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.lim { display: flex; flex-direction: column; gap: 5px; }
.line { display: flex; align-items: baseline; gap: 8px; font-size: var(--fs-xs); white-space: nowrap; }
.lbl { color: var(--text); overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.rs { margin-left: auto; font-size: 11.5px; color: var(--text-dim); }
.pc { min-width: 30px; text-align: right; font-variant-numeric: tabular-nums; color: var(--text-muted); }
.bar { height: 4px; border-radius: 3px; background: var(--line-overlay); overflow: hidden; }
.bar > span { display: block; height: 100%; border-radius: 3px; background: var(--accent); }
.bar > span.high { background: var(--warn); }
.bar > span.full { background: var(--danger); }
.none { font-size: 11.5px; color: var(--text-dim); }
</style>
