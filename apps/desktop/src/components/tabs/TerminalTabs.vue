<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { Plus, SquareTerminal, X } from '@lucide/vue'
import type { Workspace } from '@cockpit/shared'
import TerminalTab from './TerminalTab.vue'
import { closeTerminal, moveTerminal, newTerminal, showTerminal, state, termPlaceKey, terminalsAt } from '../../core/store.js'

/**
 * The Terminal tool: every shell open in this place, as tabs drawn the way the
 * Code tool draws its files (one box per tab, the one on screen tinted, moved
 * by dragging), with New terminal at the end of them.
 *
 * All of them stay mounted while the tool is on screen, the ones behind
 * hidden, so going between them is instant and nothing is drawn twice. The
 * tool closing lets go of the windows, not of the shells: those run on in the
 * core and are drawn again, with what they printed meanwhile, on the way back.
 *
 * Mounted once per place (ReviewTools keys it), so `key` is fixed.
 */
const props = defineProps<{ workspace: Workspace; wholeProject?: boolean }>()

const key = termPlaceKey(props.workspace, props.wholeProject)
terminalsAt(key)
const place = computed(() => state.terminals[key] ?? { tabs: [], active: '' })
const tabsEl = ref<HTMLElement>()
/** Where the terminal in front puts its Find and its tools: the end of this row. */
const barId = 'tbar-' + Math.random().toString(36).slice(2, 9)

function pick(id: string) {
  if (drag.ended) return
  showTerminal(key, id)
}

// The tab on screen is always in sight, however many there are.
watch(
  () => place.value.active,
  (id) =>
    void nextTick(() =>
      tabsEl.value?.querySelector<HTMLElement>('[data-id="' + id + '"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }),
    ),
)

/** As the Code tool's: the tab follows the cursor and a caret marks the gap it lands in. */
const drag = reactive({
  id: null as string | null,
  moved: false,
  ended: false,
  dx: 0,
  /** The index it would land at, in the row without it; null when nowhere new. */
  to: null as number | null,
  caret: 0,
})
let dragX = 0
let rects: { id: string; left: number; right: number }[] = []

function down(ev: PointerEvent, id: string) {
  if (ev.button !== 0 || (ev.target as HTMLElement).closest('.fx')) return
  dragX = ev.clientX
  drag.id = id
  drag.moved = false
  drag.dx = 0
  drag.to = null
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
}

function move(ev: PointerEvent) {
  const dx = ev.clientX - dragX
  if (!drag.moved) {
    if (Math.abs(dx) < 4) return
    drag.moved = true
    rects = [...(tabsEl.value?.querySelectorAll<HTMLElement>('[data-id]') ?? [])].map((el) => {
      const r = el.getBoundingClientRect()
      return { id: el.dataset.id!, left: r.left, right: r.right }
    })
  }
  drag.dx = dx
  const from = rects.findIndex((r) => r.id === drag.id)
  let gap = rects.findIndex((r) => ev.clientX < (r.left + r.right) / 2)
  if (gap < 0) gap = rects.length
  if (gap === from || gap === from + 1 || !rects.length) {
    drag.to = null
    return
  }
  drag.to = gap > from ? gap - 1 : gap
  const bar = tabsEl.value?.getBoundingClientRect().left ?? 0
  const scroll = tabsEl.value?.scrollLeft ?? 0
  const edge = gap < rects.length ? rects[gap]!.left - 2 : rects[rects.length - 1]!.right + 2
  drag.caret = edge - bar + scroll
}

function up() {
  window.removeEventListener('pointermove', move)
  window.removeEventListener('pointerup', up)
  if (drag.moved && drag.to !== null && drag.id) moveTerminal(key, drag.id, drag.to)
  if (drag.moved) {
    // The click a drag ends on is the end of the drag, not a choice of tab.
    drag.ended = true
    setTimeout(() => (drag.ended = false), 0)
  }
  drag.id = null
  drag.moved = false
  drag.dx = 0
  drag.to = null
}
onBeforeUnmount(up)
</script>

<template>
  <div class="terms">
    <div class="ehead">
      <div ref="tabsEl" class="ftabs" role="tablist" aria-label="Terminals" :class="{ dragging: drag.moved }">
        <span v-if="drag.moved && drag.to !== null" class="caret" :style="{ left: drag.caret + 'px' }" />
        <TransitionGroup name="ftab">
          <div
            v-for="t in place.tabs"
            :key="t.id"
            class="ftab"
            role="tab"
            :data-id="t.id"
            :aria-selected="place.active === t.id"
            :class="{ on: place.active === t.id, lifted: drag.moved && drag.id === t.id }"
            :style="drag.moved && drag.id === t.id ? { transform: 'translateX(' + drag.dx + 'px)' } : undefined"
            @pointerdown="down($event, t.id)"
            @click="pick(t.id)"
            @mousedown.middle.prevent="closeTerminal(key, t.id)"
          >
            <SquareTerminal class="fi" />
            <span class="pt" :title="'Terminal ' + t.n"><span class="word">Terminal </span>{{ t.n }}</span>
            <!-- The last one is not closed: Restart is how it starts over. -->
            <button
              v-if="place.tabs.length > 1"
              class="fx"
              title="Close, and end its shell"
              aria-label="Close tab"
              @click.stop="closeTerminal(key, t.id)"
            >
              <X class="xs" />
            </button>
          </div>
        </TransitionGroup>
        <button class="icon-btn add" title="New terminal" aria-label="New terminal" @click="newTerminal(key)">
          <Plus class="sm" />
        </button>
      </div>
      <div :id="barId" class="barslot" />
    </div>
    <div class="stack">
      <TerminalTab
        v-for="t in place.tabs"
        v-show="place.active === t.id"
        :key="t.id"
        :workspace="workspace"
        :whole-project="wholeProject"
        :place="key"
        :tab="t.id"
        :active="place.active === t.id"
        :bar="'#' + barId"
      />
    </div>
  </div>
</template>

<style scoped>
.terms {
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--surface-review);
}
.stack { flex: 1; min-height: 0; }
.stack > * { height: 100%; }

/* ── the tabs: CodeTab's `.ehead` and `.ftab`, kept in step with it ───────── */
.ehead {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  height: 40px;
  padding: 0 8px 0 6px;
  border-bottom: 1px solid var(--line);
}
.ftabs {
  position: relative;
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 4px;
  height: 100%;
  overflow-x: auto;
  scrollbar-width: none;
}
.ftabs::-webkit-scrollbar { display: none; }
.ftab {
  position: relative;
  flex: 0 1 160px;
  width: 160px;
  min-width: 108px;
  display: flex;
  align-items: center;
  gap: 7px;
  height: 30px;
  padding: 0 6px 0 10px;
  border-radius: var(--radius-sm);
  background: var(--tab-rest);
  color: var(--text-muted);
  font-size: var(--fs-xs);
  cursor: default;
  user-select: none;
  touch-action: none;
  transition: background var(--dur-1) var(--ease-soft), color var(--dur-1) var(--ease-soft);
}
.ftab:hover { background: var(--tab-rest-hover); color: var(--text); }
.ftab.on, .ftab.on:hover { background: var(--selected); color: var(--text); font-weight: 600; }
.fi { flex: none; width: 14px; height: 14px; color: var(--text-dim); }
.ftab.on .fi { color: var(--accent); }
.pt { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fx {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 5px;
  color: var(--text-dim);
  visibility: hidden;
}
.ftab:hover .fx, .ftab.on .fx { visibility: visible; }
.fx:hover { background: var(--active); color: var(--text); }
.fx .xs { width: 11px; height: 11px; }
.ftab.lifted {
  z-index: 3;
  background: var(--tab-on);
  color: var(--text);
  box-shadow: var(--shadow-md), inset 0 0 0 1px var(--line);
  cursor: grabbing;
  transition: none;
}
.caret {
  position: absolute;
  z-index: 4;
  top: 10px;
  bottom: 10px;
  width: 2px;
  margin-left: -1px;
  border-radius: 1px;
  background: var(--accent);
  pointer-events: none;
}
.add { flex: none; width: 26px; height: 26px; }
.barslot { flex: none; display: flex; align-items: center; }
/* A column too narrow for the names and the tools in one row: the number is the name. */
@container (max-width: 560px) {
  .word { display: none; }
  /* Just the number, centred: an icon beside it left no room and cut it. */
  .fi { display: none; }
  .ftab { flex: none; width: auto; min-width: 32px; justify-content: center; padding: 0 11px; gap: 4px; }
  /* The × only on the tab in front: hidden ones would hold its room and push the number off centre. */
  .ftab:not(.on) .fx { display: none; }
  .ftab.on:has(.fx) { padding-right: 5px; }
  .pt { flex: none; overflow: visible; }
  /* No room for the tabs and a field: while finding, Find has the row. Esc gives it back. */
  .ehead:has(.finding) .ftabs { display: none; }
  .ehead:has(.finding) .barslot { flex: 1; min-width: 0; }
  .ehead:has(.finding) :deep(.find) { flex: 1 1 auto; width: auto; }
}
.ftab-enter-active, .ftab-leave-active { transition: opacity 140ms var(--ease-soft), transform 140ms var(--ease-soft); }
.ftab-enter-from, .ftab-leave-to { opacity: 0; transform: translateY(3px); }
.ftab-leave-active { position: absolute; }
.ftab-move { transition: transform 160ms var(--ease-soft); }
.ftabs.dragging .ftab-move { transition: none; }
</style>
