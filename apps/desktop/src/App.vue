<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { EditorView } from '@codemirror/view'
import ProjectRail from './components/ProjectRail.vue'
import WorkspaceList from './components/WorkspaceList.vue'
import ContextPanel from './components/ContextPanel.vue'
import ScopeBar from './components/ScopeBar.vue'
import ConflictsTab from './components/tabs/ConflictsTab.vue'
import CommandPalette from './components/CommandPalette.vue'
import ConfirmDialog from './components/ConfirmDialog.vue'
import RunCommandDialog from './components/RunCommandDialog.vue'
import DeclarationsDialog from './components/DeclarationsDialog.vue'
import ContextMenu from './components/ContextMenu.vue'
import MarkMenu from './components/agent/MarkMenu.vue'
import DetailsDialog from './components/DetailsDialog.vue'
import TopicEditDialog from './components/TopicEditDialog.vue'
import AttachmentViewer from './components/AttachmentViewer.vue'
import DiagramViewer from './components/DiagramViewer.vue'
import PlanDialog from './components/PlanDialog.vue'
import ProjectDialog from './components/ProjectDialog.vue'
import NewProjectDialog from './components/NewProjectDialog.vue'
import AddRepoDialog from './components/AddRepoDialog.vue'
import SettingsDialog from './components/SettingsDialog.vue'
import FolderBrowser from './components/FolderBrowser.vue'
import UsageDialog from './components/UsageDialog.vue'
import TopicDialog from './components/TopicDialog.vue'
import MoveDialog from './components/MoveDialog.vue'
import GroupDialog from './components/GroupDialog.vue'
import MarkDialog from './components/MarkDialog.vue'
import SummaryDialog from './components/agent/SummaryDialog.vue'
import Toast from './components/Toast.vue'
import ReviewTools from './components/ReviewTools.vue'
import TrafficLights from './components/TrafficLights.vue'
import Splitter from './components/Splitter.vue'
import {
  LAYOUT_LIMITS, LIST_NARROW, activeWorkspace, client, closeDeclarations, state, goTo, guard, keyTargets, layout, listWide,
  conflictWorkspace, onProject, requestPlan, resetColumnWidth, resetPlaceWidth, saveLayout, savePlaceWidth, setColumnWidth, showsAgent, showsReview, shownReviewTool, stepAttachment,
  openPalette, searchFor, stepThread, stepView, toggleList, openIn,
} from './core/store.js'

/**
 * §12 — the three-column shell: projects, workspaces, context.
 * The keyboard owns it; the mouse is a fallback.
 */

/**
 * ⇧⇧ — the palette, as JetBrains opens Search Everywhere: two taps of Shift
 * on their own, from anywhere, typing included.
 *
 * A tap is a Shift that went down and came up with nothing pressed in
 * between, and quickly: typing a capital, a ⇧-click or a ⌘⇧F is Shift *held*
 * for something else, and must never count.
 *
 * With words selected, they are what it looks for: the palette opens on its
 * text search with them typed in, as the selection's Search button does.
 */
const TAP_MAX_MS = 300
const DOUBLE_TAP_MS = 350
let shiftDownAt = 0
let shiftClean = false
let lastTapAt = 0

function onShiftDown(e: KeyboardEvent) {
  if (e.key !== 'Shift') {
    // Anything pressed between the taps breaks the pair, not only the tap.
    shiftClean = false
    lastTapAt = 0
    return
  }
  if (e.repeat) return
  shiftDownAt = e.timeStamp
  shiftClean = !(e.metaKey || e.ctrlKey || e.altKey)
}

function onShiftUp(e: KeyboardEvent) {
  if (e.key !== 'Shift') return
  const tap = shiftClean && e.timeStamp - shiftDownAt < TAP_MAX_MS
  shiftClean = false
  if (!tap) {
    lastTapAt = 0
    return
  }
  if (lastTapAt && e.timeStamp - lastTapAt < DOUBLE_TAP_MS) {
    lastTapAt = 0
    if (state.paletteOpen) {
      state.paletteOpen = false
      return
    }
    const words = selectedWords()
    if (words) searchFor(words)
    else state.paletteOpen = true
    return
  }
  lastTapAt = e.timeStamp
}

/**
 * What is selected where focus is. A field keeps its own selection, which the
 * page's does not report; an editor knows its own better than the page does —
 * the page only holds the part of it that is drawn. Anything else is the page's.
 */
function selectedWords(): string {
  const el = document.activeElement
  const cm = el instanceof HTMLElement ? el.closest('.cm-editor') : null
  const view = cm instanceof HTMLElement ? EditorView.findFromDOM(cm) : null
  if (view) {
    const { from, to } = view.state.selection.main
    return view.state.sliceDoc(from, to).trim()
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const { selectionStart: a, selectionEnd: b } = el
    // A password, a number: no selection to read, and none worth searching.
    if (a == null || b == null || a === b) return ''
    return el.value.slice(a, b).trim()
  }
  return window.getSelection()?.toString().trim() ?? ''
}

function breakTap() {
  shiftClean = false
  lastTapAt = 0
}

function onKey(e: KeyboardEvent) {
  onShiftDown(e)
  const meta = e.metaKey || e.ctrlKey
  const target = e.target as HTMLElement | null
  const typing =
    target &&
    (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)

  // The same palette, opened on a mode: ⌘P on files, ⌘⇧F on the text of
  // every repository — both scoped to where you are standing, like ⇧⇧.
  const find = meta && !e.altKey && ((!e.shiftKey && e.key.toLowerCase() === 'p') || (e.shiftKey && e.key.toLowerCase() === 'f'))
  if (find) {
    e.preventDefault()
    // Re-opened rather than toggled, so ⌘P from inside ⇧⇧ switches to files.
    openPalette(e.key.toLowerCase() === 'p' ? '/' : '#')
    return
  }
  if (e.key === 'Escape') {
    // First, because it is on top of everything: a picture opened over a
    // dialog closes back to the dialog, not past it.
    if (state.pendingView) state.pendingView = null
    else if (state.diagramView) state.diagramView = null
    else if (state.newProjectOpen) state.newProjectOpen = false
    else if (state.addRepoProjectId) state.addRepoProjectId = null
    else if (state.summaryOf) state.summaryOf = null
    else if (state.settingsOpen) state.settingsOpen = false
    else if (state.usageOpen) state.usageOpen = false
    // Before project settings: the sheet stepped into from them sits on top,
    // and Escape takes it back to them rather than past them.
    else if (state.declareStart) state.declareStart = false
    else if (state.declareOpen) closeDeclarations(state.declareFromProject)
    else if (state.editingProjectId) state.editingProjectId = null
    else if (state.detailsFor) state.detailsFor = null
    else if (state.pendingPlan) state.pendingPlan = null
    else if (state.paletteOpen) state.paletteOpen = false
    // Layer by layer back to the conversation, which is the ground state.
    else if (state.historyOpen) state.historyOpen = false
    // The commit graph stands in the Diff's place, so it is one layer above it.
    else if (state.view !== 'agent' && shownReviewTool.value === 'diff' && state.diffMode === 'commits') {
      state.diffMode = 'changes'
    }
    // The ground state is the conversation with the whole width, so this is
    // one step and not two: Escape out of a diff you are done reading and the
    // thread is there, not a narrower diff.
    else if (state.view !== 'agent') state.view = 'agent'
    return
  }
  // ← and → step between one turn's attachments. Above the `typing` guard on
  // purpose: the composer may still hold focus behind the scrim, and there is
  // nothing to move a caret in while the viewer covers the window — unless the
  // caret is in the viewer itself, editing a paste, where arrows are arrows.
  if (
    state.pendingView &&
    (e.key === 'ArrowLeft' || e.key === 'ArrowRight') &&
    !(typing && target.closest('.viewer'))
  ) {
    e.preventDefault()
    stepAttachment(e.key === 'ArrowRight' ? 1 : -1)
    return
  }

  // Below here only while nothing is being typed — but the window's own
  // chords are above that line, because the caret is in the composer nearly
  // all the time and a shortcut that only works after clicking away from it
  // is one you stop trusting. Neither ⌘1 nor ⌘⌥← means anything to a text
  // field on a Mac, so there is nothing to take them from.
  //
  // ⌘1 is the Agent, because the Agent is what the window is for; the review
  // tools follow it. Read from the same list the strips draw, so a number can
  // never land on a tool this workspace does not have. `code` rather than
  // `key`: on an AZERTY keyboard the digit row is shifted and ⌘1 arrives as '&'.
  const digit = /^Digit([1-9])$/.exec(e.code)?.[1] ?? (/^[1-9]$/.test(e.key) ? e.key : null)
  if (meta && digit) {
    const id = keyTargets.value[Number(digit) - 1]
    if (id) {
      e.preventDefault()
      goTo(id)
    }
    return
  }

  // §12 — the ladder, walked. ⌥ rather than ⇧ because ⌘⇧← is a text selection
  // everywhere in this window, and `code` for the same AZERTY reason the
  // digits are read that way: the arrows are named by position, not by glyph.
  if (meta && e.altKey && (e.code === 'ArrowLeft' || e.code === 'ArrowRight')) {
    e.preventDefault()
    stepView(e.code === 'ArrowRight' ? 1 : -1)
    return
  }

  // §7 — the next conversation along the strip. ⌘⇧[ and ⌘⇧] are how every
  // tabbed window on a Mac walks its tabs; read by position for AZERTY.
  if (meta && e.shiftKey && !e.altKey && (e.code === 'BracketLeft' || e.code === 'BracketRight')) {
    e.preventDefault()
    stepThread(e.code === 'BracketRight' ? 1 : -1)
    return
  }

  // §12 — the list, narrowed and widened again. The chord every editor already
  // gives to its side column, and above the `typing` line with the other two:
  // the moment you want the width is the moment you are writing a prompt.
  if (meta && !e.altKey && !e.shiftKey && e.code === 'KeyB') {
    e.preventDefault()
    toggleList()
    return
  }

  if (typing) return

  const w = activeWorkspace.value
  // On the project the active row is only an anchor: r, p, o and g would act
  // on a repository that is not what is selected.
  if (!w || onProject.value) return

  // §3.7 — the same rule the verbs follow: mid-rebase, git refuses both of
  // these, so the keystroke must not fire a plan guaranteed to fail. The
  // conflict panel has the three that do apply.
  const midOperation = !!w.git?.operation
  // No git to act on (none, or switched off for it): neither verb exists.
  const noGit = !w.git

  // Single-key verbs, no modifier: the budget in §12 is one click, and a
  // keystroke is cheaper than a click.
  if (!meta && !e.altKey) {
    if (e.key === 'r' && !midOperation && !noGit) {
      e.preventDefault()
      void requestPlan(w.id, 'rebase')
    } else if (e.key === 'p' && !midOperation && !noGit) {
      e.preventDefault()
      void requestPlan(w.id, 'push')
    } else if (e.key === 'o') {
      e.preventDefault()
      void openIn(w.id, 'ide')
    } else if (e.key === 'g') {
      e.preventDefault()
      void guard(() => client.call('workspace.probe', { workspaceId: w.id }))
    }
  }
}

/**
 * The grid, from the widths the user chose. Written as an inline style rather
 * than by re-declaring `grid-template-columns` per state: the review column
 * appears and disappears, and one expression that knows both facts is easier
 * to keep true than two rules that must agree.
 */
/** What the list takes of the window: the width you dragged, or the strip (⌘B). */
const listW = computed(() => (listWide.value ? layout.list : LIST_NARROW))

const shellStyle = computed(() => ({
  gridTemplateColumns: `var(--rail-w) ${listW.value}px minmax(0, 1fr)`,
}))

/** And the split inside it, which is the only part the ladder moves. */
const panesStyle = computed(() => ({
  gridTemplateColumns: `minmax(0, 1fr)` + (splitReview.value ? ` ${splitReview.value}px` : ''),
}))

const RAIL_W = 72
/** What the conversation keeps in `split`, whatever the review asks for. */
const AGENT_MIN = 360
/** And what the review keeps when even that cannot be paid in full. */
const REVIEW_FLOOR = 240

/** The window's width: the clamp below is a fact about the window. */
const winW = ref(window.innerWidth)
const onResize = () => { winW.value = window.innerWidth }

/** What is left for the review once the rail, the list and the floor are paid. */
const room = computed(() => winW.value - RAIL_W - listW.value - AGENT_MIN)

/** The same ceiling, for the divider — it must not be draggable past it. */
const reviewMax = computed(() =>
  Math.min(LAYOUT_LIMITS.review.max, Math.max(LAYOUT_LIMITS.review.min, room.value)),
)

/**
 * Where the review's divider holds on the way past: half, and only half. The
 * default is not a stop here, unlike the file list's — a 360 column is where
 * you go on your way to narrower, and a catch there was felt as the divider
 * sticking rather than as a place to land. Double-click still goes back to it.
 */
const reviewSnaps = computed(() => [Math.round((winW.value - RAIL_W - listW.value) / 2)])

/**
 * The review column's width in the one view that has to share it — 0 when it
 * has the window to itself, or is not on screen at all.
 *
 * Clamped against the window rather than read straight off the saved layout,
 * and clamped *here* rather than in the grid because the divider has to agree
 * with it. A `1fr` beside a fixed track loses that argument outright: the
 * minimum window is 960 wide, the list goes to 620, and at that pair the two
 * fixed tracks came to more than the window — the conversation was sized to
 * zero and the review drawn off the right-hand edge. The secondary column is
 * the one that should give way, so it is the one that does.
 */
const splitReview = computed(() => {
  if (state.view !== 'split' || !activeWorkspace.value) return 0
  return Math.max(REVIEW_FLOOR, Math.min(layout.review, room.value))
})

onMounted(() => {
  window.addEventListener('keydown', onKey)
  window.addEventListener('keyup', onShiftUp)
  window.addEventListener('mousedown', breakTap)
  window.addEventListener('blur', breakTap)
  window.addEventListener('resize', onResize)
})
onUnmounted(() => {
  window.removeEventListener('keydown', onKey)
  window.removeEventListener('keyup', onShiftUp)
  window.removeEventListener('mousedown', breakTap)
  window.removeEventListener('blur', breakTap)
  window.removeEventListener('resize', onResize)
})
</script>

<template>
  <div class="shell" :style="shellStyle">
    <!-- No title band. It held the selected thing's name and its verbs, and
         both went down to the column they are about (ContextPanel); what was
         left was fifty pixels of window carrying one search field. The
         traffic lights never needed it — they are drawn, and fixed, and float
         over whatever is beneath them (TrafficLights) — so the columns run to
         the top of the window and the rail simply keeps its head down. -->
    <ProjectRail />
    <WorkspaceList />

    <!-- The right of the window: one bar, then whatever the ladder says is
         under it. The bar is outside the split on purpose — what it carries
         (the checkout's name, its branch, Start, Push, Catch up, Open in IDE)
         is true of the checkout, not of whichever of the two columns happens
         to be on screen, and when it lived inside the conversation's column
         it went off screen with it. -->
    <div class="right">
      <ScopeBar />

      <!-- §3.7 — a merge or rebase stopped on what you stand on is not one
           tool among others: until it ends, git refuses every verb below and
           an agent writing files in the middle of it is a hazard. So it takes
           the right of the window, both columns, and gives it back the moment
           Continue or Abort ends it. Other repositories and topics in the
           list are not held up. -->
      <ConflictsTab v-if="conflictWorkspace" :workspace="conflictWorkspace" class="takeover" />

      <!-- §12 — the two things the right of the window can be, and the three
           ways to divide it between them. In `split` both are here and the
           divider is real; at either end of the ladder one of them simply is
           not mounted, so the other gets the `1fr` and there is nothing to
           drag. Unmounted rather than hidden: a terminal and a diff behind a
           `display:none` are still a subscription and still a scroll position
           pretending to be a layout. -->
      <div v-else class="panes" :style="panesStyle">
        <ContextPanel v-if="showsAgent" />
        <ReviewTools
          v-if="showsReview"
          :workspace="activeWorkspace!"
          :class="{ reviewcol: state.view === 'split' }"
        />

        <Splitter
          v-if="splitReview"
          class="sp"
          :style="{ right: `${splitReview - 4}px` }"
          :size="splitReview"
          :min="LAYOUT_LIMITS.review.min"
          :max="reviewMax"
          grows="left"
          label="Width of the review column"
          :snap="reviewSnaps"
          @resize="setColumnWidth('review', $event)"
          @done="savePlaceWidth('review')"
          @reset="resetPlaceWidth('review')"
        />
      </div>
    </div>

    <!-- The lines between the columns, over the borders they thicken. Placed
         here rather than inside each column because a splitter belongs to the
         boundary, not to either side of it. -->
    <!-- Not on the strip: it has one width, like the rail. -->
    <Splitter
      v-if="listWide"
      class="sp"
      :style="{ left: `calc(var(--rail-w) + ${layout.list}px - 4px)` }"
      :size="layout.list"
      :min="LAYOUT_LIMITS.list.min"
      :max="LAYOUT_LIMITS.list.max"
      grows="right"
      label="Width of the workspace list"
      @resize="setColumnWidth('list', $event)"
      @done="saveLayout"
      @reset="resetColumnWidth('list')"
    />
    <CommandPalette v-if="state.paletteOpen" />
    <AttachmentViewer />
    <DiagramViewer />
    <PlanDialog v-if="state.pendingPlan" />
    <ConfirmDialog v-if="state.pendingConfirm" />
    <RunCommandDialog v-if="state.pendingCommand" />
    <DeclarationsDialog v-if="state.declareOpen" />
    <ProjectDialog />
    <DetailsDialog />
    <TopicEditDialog />
    <ContextMenu />
    <MarkMenu />
    <NewProjectDialog />
    <AddRepoDialog />
    <SettingsDialog />
    <UsageDialog />
    <TopicDialog />
    <MoveDialog />
    <GroupDialog />
    <MarkDialog />
    <SummaryDialog />
    <!-- After every sheet: it is opened from them, so it sits over them. -->
    <FolderBrowser v-if="state.folderPick" />
    <Toast />

    <!-- Over everything: the native buttons are drawn rather than laid out,
         so they float above whatever the window is showing (TrafficLights). -->
    <TrafficLights />
  </div>
</template>

<style scoped>
.shell {
  display: grid;
  grid-template-rows: minmax(0, 1fr);
  height: 100vh;
  background: var(--bg);
  position: relative;
}

/* The right of the window: the bar, then the panes under it. A column rather
   than a grid row, because the bar is as tall as its contents and the panes
   take everything that is left. */
.right { display: flex; flex-direction: column; min-width: 0; min-height: 0; }

/* The resolver, in place of both columns, while what you stand on is stopped. */
.takeover { flex: 1; min-height: 0; }

/* Where the ladder actually happens. `position: relative` for the drawer that
   hangs from the underside of the bar, and for the divider between the two. */
.panes {
  position: relative;
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-rows: minmax(0, 1fr);
}

/* Layer 3 beside the conversation. The conversation gives up the width, not
   the list: the list is how you got here, and it is also how a chat is
   opened. The widths themselves come from `panesStyle` — the tokens are the
   defaults a fresh install starts from, not the running values. */
.reviewcol { border-left: 1px solid var(--line); }
</style>
