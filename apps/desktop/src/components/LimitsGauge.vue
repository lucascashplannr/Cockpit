<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import type { AccountLimits } from '@cockpit/shared'
import { ArrowRight, ChartColumn, RefreshCw } from '@lucide/vue'
import { accountFor, activeAgentScope, limitsOf, loadLimits, nearestLimit, openThreadFor, state } from '../core/store.js'
import LimitBars from './LimitBars.vue'

/**
 * Usage, on the rail: a ring for the 5-hour limit of the account in use here,
 * and behind it the Claude app's "Plan usage limits" popover, every account in
 * it, ending on the way to the Usage sheet. It was two buttons, the ring and
 * Usage, and they answer the same question.
 *
 * On the rail so it is in view whatever is open. It spent a version as bars inside
 * the composer's account menu, where it was only seen while picking.
 */

const accounts = computed<AccountLimits[]>(() => state.accountLimits ?? [])
const nearest = computed(() => nearestLimit())

/**
 * The ring's account: the open conversation's, or with none open the one the
 * composer's picker shows. `accountFor` is null on a service without accounts,
 * which only ever ran the machine's own login.
 */
const accountId = computed(() => {
  const scope = activeAgentScope.value
  const thread = openThreadFor(scope)
  return thread ? (thread.account ?? thread.engine) : (accountFor(scope)?.id ?? 'claude')
})
const lead = computed(() => limitsOf(accountId.value))
/**
 * Its 5-hour window. Null, and an empty ring, when unread, when the account has
 * none (Codex), or when a kept reading is of a window that has started again since.
 */
const session = computed(() => {
  const x = lead.value?.limits.find((l) => l.kind === 'session')
  return x && (!x.resetsAt || x.resetsAt > Date.now()) ? x : null
})
const percent = computed(() => Math.round(session.value?.percent ?? 0))
const level = computed(() => (percent.value >= 90 ? 'full' : percent.value >= 75 ? 'high' : ''))

// The ring: r 7 on an 18px box.
const C = 2 * Math.PI * 7
const dash = computed(() => `${(C * Math.min(100, percent.value)) / 100} ${C}`)

const title = computed(() => {
  if (!lead.value || !session.value) return 'Usage'
  return `Usage · ${lead.value.name} at ${percent.value}% of its 5-hour limit`
})

const clockFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' })
const readAt = computed(() => {
  const t = Math.max(0, ...accounts.value.map((l) => l.readAt ?? 0))
  return t ? clockFmt.format(t) : null
})

const reading = ref(false)
async function read(refresh = false): Promise<void> {
  reading.value = true
  try {
    await loadLimits(refresh)
  } finally {
    reading.value = false
  }
}

// ── the popover ──
const open = ref(false)
const btn = ref<HTMLElement | null>(null)
const pop = ref<HTMLElement | null>(null)
const at = ref({ left: 0, bottom: 0 })

async function toggle(): Promise<void> {
  // No Claude account to read: straight to the sheet.
  if (!accounts.value.length) {
    state.usageOpen = true
    return
  }
  open.value = !open.value
  if (!open.value) return
  place()
  void read()
  await nextTick()
  place()
}

/** To the rail's right, its foot level with the button's: the button is low in the column. */
function place(): void {
  const r = btn.value?.getBoundingClientRect()
  if (!r) return
  const rail = btn.value?.closest('nav')?.getBoundingClientRect()
  at.value = {
    left: (rail?.right ?? r.right) + 8,
    bottom: Math.max(8, window.innerHeight - r.bottom - 4),
  }
}

function showUsage(): void {
  open.value = false
  state.usageOpen = true
}

function onDown(e: MouseEvent): void {
  const t = e.target as Node
  if (open.value && !pop.value?.contains(t) && !btn.value?.contains(t)) open.value = false
}
/** Innermost layer first — see OverflowMenu for why this is the immediate form. */
function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape' && open.value) {
    e.stopImmediatePropagation()
    open.value = false
  }
}

// Read with the rest of the window (store `load`), then every five minutes
// while it is in view: the service caches a reading for 90 seconds, and each
// one asks Claude once per account.
let timer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  timer = setInterval(() => { if (!document.hidden) void read() }, 5 * 60_000)
  document.addEventListener('mousedown', onDown)
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('resize', place)
})
onBeforeUnmount(() => {
  clearInterval(timer)
  document.removeEventListener('mousedown', onDown)
  window.removeEventListener('keydown', onKey, true)
  window.removeEventListener('resize', place)
})
</script>

<template>
  <button
    ref="btn"
    class="icon-btn gauge"
    :class="{ on: open }"
    :title="open ? undefined : title"
    aria-label="Usage"
    @click="toggle"
  >
    <ChartColumn v-if="!accounts.length" />
    <svg v-else class="ring" viewBox="0 0 18 18" aria-hidden="true">
      <circle class="track" cx="9" cy="9" r="7" />
      <circle v-if="percent > 0" class="arc" :class="level" cx="9" cy="9" r="7" :stroke-dasharray="dash" />
    </svg>
  </button>

  <Teleport to="body">
    <div
      v-if="open"
      ref="pop"
      class="lpop"
      :style="{ left: at.left + 'px', bottom: at.bottom + 'px' }"
    >
      <div class="lh">
        <span>Plan usage limits</span>
        <button
          class="icon-btn re"
          :class="{ spinning: reading }"
          :disabled="reading"
          :title="readAt ? 'Read again · read at ' + readAt : 'Read again'"
          @click="read(true)"
        >
          <RefreshCw />
        </button>
      </div>
      <div v-for="l in accounts" :key="l.accountId" class="acct">
        <div class="an">
          {{ l.name }}<span v-if="l.plan" class="pl">· {{ l.plan }}</span>
          <span v-if="l.accountId === nearest" class="tag" title="Closest to one of its plan limits">Nearest</span>
        </div>
        <LimitBars :limits="l" all />
      </div>
      <span class="rule" />
      <button class="usage" @click="showUsage">Usage<ArrowRight /></button>
    </div>
  </Teleport>
</template>

<style scoped>
/* Two roots (the button and the teleport), so the rail's own `.acts` rules do
   not reach this one: the size and the way out of the drag region are its own. */
.gauge { width: 28px; height: 28px; -webkit-app-region: no-drag; }
.gauge svg.ring { width: 16px; height: 16px; transform: rotate(-90deg); }
.gauge circle { fill: none; stroke-width: 2.5; }
.gauge .track { stroke: var(--line-strong); }
.gauge .arc { stroke: var(--accent); stroke-linecap: round; }
.gauge .arc.high { stroke: var(--warn); }
.gauge .arc.full { stroke: var(--danger); }
.gauge.on { background: var(--hover); }

.lpop {
  position: fixed;
  z-index: 60;
  width: 320px;
  padding: 10px 16px 14px;
  border-radius: 12px;
  border: 1px solid var(--line);
  background: var(--overlay);
  box-shadow: var(--shadow-md);
  -webkit-app-region: no-drag;
}
.lh {
  display: flex;
  align-items: center;
  height: 26px;
  margin-bottom: 8px;
  font-size: var(--fs-xs);
  color: var(--text-muted);
}
.lh .re { margin-left: auto; margin-right: -8px; width: 26px; height: 26px; color: var(--text-dim); }
.lh .re:hover { color: var(--text); }
.lh .re :deep(svg) { width: 13px; height: 13px; }
.lh .re:disabled { opacity: 1; }
.lh .spinning :deep(svg) { animation: spin 0.9s linear infinite; }

.rule { display: block; height: 1px; margin: 14px 0 6px; background: var(--line-overlay); }
.usage {
  display: flex;
  align-items: center;
  gap: 4px;
  width: calc(100% + 16px);
  margin: 0 -8px -6px;
  padding: 6px 8px;
  border-radius: 6px;
  font-size: var(--fs-xs);
  color: var(--text-muted);
}
.usage:hover { background: var(--hover); color: var(--text); }
.usage :deep(svg) { width: 12px; height: 12px; }
.acct + .acct { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--line-overlay); }
.an {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 10px;
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--text);
}
.an .pl { font-weight: 400; color: var(--text-dim); }
.tag {
  margin-left: auto;
  padding: 0 6px;
  border-radius: 4px;
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 10.5px;
  font-weight: 500;
  line-height: 17px;
}
</style>
