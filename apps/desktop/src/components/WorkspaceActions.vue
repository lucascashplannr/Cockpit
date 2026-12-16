<script setup lang="ts">
import { computed } from 'vue'
import {
  AppWindow, ArrowDownToLine, ArrowUpFromLine, ChevronDown, CirclePlay, CircleStop,
  FileCode, Check, GitCommitHorizontal, GitCompareArrows, LoaderCircle, SlidersHorizontal, Terminal, Undo2,
} from '@lucide/vue'
import OverflowMenu from './OverflowMenu.vue'
import {
  activeWorkspace, askCommand, chooseCommand, chooseServer, chosenCommand, chosenServer, client,
  busyVerb, busyWord, gitBusy, guard, openCommit, openDeclarations, requestPlan, runningServers, runtimeBusy, state, stillBusy,
  pushCount, toggleWorkspaceRuntime, openIn, previewUrl,
} from '../core/store.js'

/**
 * The verbs for the selected repository, on the bar of the column it is about.
 *
 * All five of them used to be drawn at once, as bare icons on a bar that was
 * already carrying the name, the branch, the counters, the servers and the
 * conversation's own instruments — eleven controls of one shape, and the bar
 * wrapped onto a second line to fit them. Nothing there was wrong; there was
 * simply no ranking, so the eye had to hover the row to read it.
 *
 * The ranking is the state itself (§3.9, one step further): the servers'
 * switch is always the one act you came for, Push appears while there is
 * something to push, Catch up while the branch is behind. Everything this
 * repository can do is in the menu beside them, named, in a fixed order — so
 * the bar gets quieter as the work gets calmer, and nothing is ever gone.
 */

const w = computed(() => activeWorkspace.value)

/**
 * A plan is running on this repository, so none of these are verbs it has
 * right now — including Start, because a server booting out of a working tree
 * that is mid-switch reads whichever half of the branch it happens to catch.
 */
const busy = computed(() => !!(w.value && gitBusy[w.value.id]))

/**
 * Which verb is running, so its own button can say so. A commit is answered
 * the moment it is confirmed and then runs behind the window; the button that
 * started it is where you look to see it is still going, and it stays on the
 * bar for as long as it does — even once the count that put it there is gone.
 */
const op = computed(() => (w.value ? busyVerb(gitBusy[w.value.id]) : undefined))
const committing = computed(() => op.value === 'commit' || op.value === 'amend')
/** A verb with no button of its own here — the branch chip carries a switch. */
const elsewhere = computed(
  // `open` too: a topic being created is drawn in the list, where it will be.
  () => !!op.value && !['commit', 'amend', 'push', 'pull', 'rebase', 'switch', 'branch', 'worktree', 'open'].includes(op.value),
)

/**
 * The repository's own checkout, not a topic's worktree of it. Declarations
 * are written on the repository (§4: a topic is where they run, never where
 * they are written), so only here does the way into editing them appear.
 */
const isBase = computed(() => w.value?.kind === 'main')

/**
 * The declared lists are this checkout's, not the last one's or nobody's.
 *
 * Start and Run take their shape from them — a plain Start where nothing is
 * named, a split one where servers are — so drawing them before the answer
 * drew the plain Start on a repository that has named servers, and on a
 * switch drew the previous repository's commands. Absent for the moment it
 * takes the core to answer is right; the wrong button is not.
 */
const known = computed(() => !!w.value && state.declaredFor === w.value.id)

/**
 * §5 — a Start nobody wrote: the core guessed this server from the files here.
 *
 * Said on the button, because a Start over a sheet that reads "nothing
 * declared" looked like the window contradicting itself. The source is the
 * file the guess came from, so the tooltip can say what it will run.
 */
const guess = computed(() => {
  const c = w.value?.capabilities.find((x) => x.id === 'runtime')
  if (c?.source !== 'detected') return null
  const script = typeof c.detail?.script === 'string' ? c.detail.script : null
  if (c.impl === 'node' && script) return 'its ' + script + ' script in package.json'
  if (c.impl === 'laravel') return 'php artisan serve, for the artisan file'
  if (c.impl === 'compose' || c.impl === 'devcontainer') return 'the compose file'
  return c.impl
})

/** Nothing declared here yet, so no chevron carries the way in. */
const needsFirst = computed(
  () => known.value && isBase.value && !(w.value?.runtime && pickable.value) && !chosen.value,
)

/**
 * §8 — the declared one-shots, beside Start.
 *
 * They were in the Servers tool, under the board, and that was the wrong
 * place for the same reason the bar exists at all: a tool is where you look
 * at something, the bar is where you act on it. Pressing `build` is not part
 * of reading what is running — it is a verb this checkout has, like Push, and
 * it belongs with the other verbs whatever you happen to be looking at.
 */
const commands = computed(() => state.commands)

/**
 * The half of the split button that is a button: one command, pressed.
 *
 * Which one is the store's business (`chosenCommand`) — the last run here, and
 * otherwise the first declared. The chevron beside it is the other half, and
 * picking from it both runs the command and moves the button to it.
 */
const chosen = computed(() => chosenCommand.value)

/** The name as the button prints it: an ellipsis when it asks something first. */
const label = (c: { name: string; inputs: unknown[] }) => c.name + (c.inputs.length ? '…' : '')

/** What it will do and where — the folder is the part that surprises people. */
const runTitle = computed(() => {
  const c = chosen.value
  if (!c) return ''
  const where = c.repo ? 'in ' + c.repo : 'in the project folder'
  return 'Run ' + c.name + ' ' + where + (c.cmd ? ' — ' + c.cmd : '')
})
const preview = computed(() => w.value?.runtime?.preview ?? null)

/**
 * §8 — where the running servers answer, as a button beside their switch.
 *
 * It was a dot and a port in the bar's run of facts (`● :7873`), which opened
 * the output rather than the address it printed, and took a word's width to
 * say what the switch beside it already said. The core only has a preview
 * while the servers are up, so this is there exactly as long as there is
 * something to open.
 */
const openable = computed(() => (preview.value?.kind === 'url' && preview.value.value) || null)

/** Coming up rather than up — the dot's one other colour, and no pulse. */
const starting = computed(() => !target.value && w.value?.runtime?.status === 'starting')

/**
 * §3.9 — while a rebase is stopped, Catch up and Push are not verbs this
 * repository has: git refuses both, and the three that do apply are in the
 * conflict panel. Absent, not greyed out.
 */
const git = computed(() => (w.value?.git?.operation ? null : (w.value?.git ?? null)))

/**
 * `starting` counts as running: a server still coming up is one you stop, not
 * one you start again. Offering Start there is how two of the same server end
 * up fighting over one port.
 */
/**
 * The base named rather than implied — "Catch up from dev" says which way the
 * code moves, which "Rebase" never did. Falls back to the generic noun rather
 * than inventing a branch name when the probe has not answered yet.
 */
/**
 * §3.9 — the same rule the topic bar got: nothing to push, nothing to press.
 *
 * A branch with no upstream is not "nothing to push" even at zero commits
 * ahead — it has never been sent anywhere, and `git push -u` is what sends it.
 * That is the one case where the counter reads 0 and the verb still means
 * something. A repository with no remote at all is not that case: it has
 * nowhere to send anything, so it has no Push.
 */
/** The same count the list draws beside the repository — and the same rule as Push. */
const uncommitted = computed(() => {
  const g = git.value
  return g ? g.staged + g.unstaged + g.untracked : 0
})

const hasPush = computed(() => {
  const g = git.value
  // `!== false`: an older core says nothing, and nothing is not "none".
  // `published === false` is the first push: a topic branch tracks its base
  // until then, so "no upstream" alone never caught it.
  return !!g && g.hasRemote !== false && (g.ahead > 0 || !g.upstream || g.published === false)
})
/** Something to send, and nothing of somebody else's in the way of sending it. */
const canPush = computed(() => hasPush.value && !pullFirst.value)

/**
 * Behind its own remote, and which kind — see `GitState.incoming`.
 *
 *   rewritten  → origin holds the commits a Catch up replaced: force-push
 *   pullFirst  → origin holds somebody else's: nothing is pushed over them
 */
const own = computed(() => {
  const g = git.value
  return !!g && !!g.branch && g.upstream === 'origin/' + g.branch
})
const rewritten = computed(() => own.value && git.value!.behind > 0 && git.value!.incoming === 0)
const pullFirst = computed(() => own.value && git.value!.incoming > 0 && git.value!.ahead > 0)

/** What pressing it does, and when it is off, why. */
const pushTitle = computed(() => {
  const g = w.value?.git
  if (!g) return 'Push this branch'
  if (pullFirst.value) return 'Pull first — ' + g.upstream + ' has ' + g.incoming + ' commit(s) you do not have'
  if (rewritten.value && g.ahead) {
    return 'Force-push this branch — it was replayed, and ' + g.upstream + ' still holds the ' + g.behind + ' commit(s) that replaces'
  }
  if (g.ahead) return 'Push this branch — ' + g.ahead + ' commit(s) ahead'
  return 'Push this branch — no upstream yet, this would set one'
})

/**
 * §4 — which of the two "you are behind" this checkout can actually be, and
 * they are not alternatives to choose between so much as two different facts.
 *
 *   the base moved     → Catch up, `behindBase` commits
 *   your remote moved  → Pull, `behind` commits
 *
 * Both at once is a real state — a pushed branch a colleague added to, on a
 * base that also moved — and then both are offered, each with its own number.
 * What is *not* a state is being on the base and offered a Catch up: you
 * cannot replay a branch onto itself, and the commits `origin/main` has that
 * `main` does not are a pull. The core answers `behindBase: null` there, and
 * absent rather than disabled is §3.9.
 */
/** Catch up has a distance to close: a base, and one that is not this branch. */
const canCatchUp = computed(() => git.value?.behindBase != null)
const behindBase = computed(() => git.value?.behindBase ?? 0)

/**
 * §4 — the other direction of "behind", and the reason `behind` had to stop
 * being the number Catch up reads.
 *
 * Somebody else pushed to *this* branch: nothing to do with the base, and no
 * verb covered it. Offered only when there is something to pull, and only when
 * the upstream really is this branch's own remote — a topic branch tracks
 * `origin/<base>` until its first push, and pulling *that* is Catch up wearing
 * a wrong name.
 *
 * In the menu rather than on the bar because it is occasional: a branch two
 * people work on at once is the exception, and the bar is for the verbs of
 * every day.
 */
const canPull = computed(() => own.value && git.value!.incoming > 0)

const pullLabel = computed(() => {
  const g = git.value
  return 'Pull ' + (g?.branch ?? 'this branch') + ' from origin'
})

/** Only ever drawn while there is something to pull, so it says how much and
 *  from where rather than why it is not there. */
const pullTitle = computed(() => {
  const g = git.value
  if (!g) return pullLabel.value
  return pullLabel.value + ' — ' + g.incoming + ' commit(s) on ' + g.upstream + ' you do not have'
})

const catchUpTitle = computed(() => {
  const g = w.value?.git
  const from = g?.base ? 'Catch up from ' + g.base : 'Catch up with the base'
  if (!g) return from
  const n = g.behindBase ?? 0
  return n ? from + ' — ' + n + ' commit(s) behind' : from + ' — already up to date'
})

/* ── the switch (§8) ──────────────────────────────────────────────────
 *
 * The same split as the Run button, for the same reason and with one
 * difference: servers have a meaningful *all*, so that is what the button
 * points at until you pick otherwise. Picking one leaves it there, and
 * `chosenServer` falls back to all of them the moment that name stops being
 * declared. With a single server there is no *all* to point at: the button
 * is that server, by name.
 */
const servers = computed(() => state.servers)
const alive = computed(() => runningServers(w.value))
const target = computed(() => chosenServer.value)

/** Only worth a menu where there are names in it — see `runtime.servers`. */
const pickable = computed(() => servers.value.length > 0)

/**
 * `starting` counts as running: a server still coming up is one you stop, not
 * one you start again. Offering Start there is how two of the same server end
 * up fighting over one port.
 *
 * Pointed at one server, the question is that server's own process rather
 * than the workspace's status word — `up` is a statement about everything on
 * `start:`, and answering with it would draw Stop on a `worker` that is down
 * because `web` happens to be serving.
 */
const running = computed(() =>
  target.value
    ? alive.value.has(target.value)
    : w.value?.runtime?.status === 'up' || w.value?.runtime?.status === 'starting',
)

/**
 * Pressed and not answered yet — see `runtimeBusy`. The switch is off and says
 * which way it is going, instead of sitting there looking unpressed.
 */
const pending = computed(() => (w.value ? (runtimeBusy[w.value.id] ?? null) : null))

/** What the left half says: the server it is pointed at, or the plain verb. */
const switchLabel = computed(() => {
  if (pending.value) return pending.value === 'start' ? 'Starting…' : 'Stopping…'
  if (target.value) return target.value
  // "all" only where there is a menu to have picked one from: the plain
  // button has one opaque set of servers, and "all" of one thing says nothing.
  const all = pickable.value ? ' all' : ''
  return w.value?.runtime?.status === 'starting' ? 'Starting' : (running.value ? 'Stop' : 'Start') + all
})

const switchTitle = computed(() => {
  const verb = running.value ? 'Stop' : 'Start'
  if (guess.value) {
    return verb + ' the guessed server — ' + guess.value + '. Nothing is declared here: confirm or delete it under Manage servers.'
  }
  if (!target.value) return running.value ? 'Stop the servers' : 'Start the servers'
  const s = servers.value.find((x) => x.name === target.value)
  const where = s?.port ? ' — port ' + s.port : s?.url ? ' — ' + s.url : ''
  return verb + ' ' + target.value + where
})

/** The state dot in the menu, and the tail that says what it is. */
function noteOf(s: { name: string; port: number | null; inStart: boolean; unresolved: string[] }): string {
  if (s.unresolved.length) return 'nothing named ' + s.unresolved.map((u) => '{{' + u + '}}').join(', ')
  // Said only when it is false, because it is the surprising half: a server
  // off `start:` is one the plain Start will not touch, and until it could be
  // named there was no way to run it at all.
  return s.inStart ? '' : 'not on Start'
}

type Served = { name: string; port: number | null; url: string | null; open: boolean }

/** The port beside the name, while something is bound to it. */
const portOf = (s: Served) => (alive.value.has(s.name) && s.port ? s.port : null)

/** A row's own address, while it answers and is a page. */
const rowUrl = (s: Served) => (s.url && s.open && alive.value.has(s.name) ? s.url : null)

function openRow(s: Served, e?: MouseEvent) {
  const url = rowUrl(s)
  if (url) void previewUrl(url, !!e?.altKey)
}

/** One path for the bar and the row alike, so they cannot come to disagree
 *  about what starting a server means or what to say when it fails. */
async function toggleRuntime() {
  const ws = w.value
  if (ws) await toggleWorkspaceRuntime(ws, target.value)
}

async function openIde() {
  const ws = w.value
  if (!ws) return
  await openIn(ws.id, 'ide')
}

/** In the Browser tool, beside the servers; ⌥ for the system browser. */
async function openPreview(e?: MouseEvent) {
  const url = openable.value
  const ws = w.value
  if (!url) return ws ? openIn(ws.id, 'browser') : undefined
  await previewUrl(url, !!e?.altKey)
}

async function undo() {
  const ws = w.value
  if (!ws) return
  if (stillBusy([ws.id])) return
  await guard(() => client.call('git.undo', { workspaceId: ws.id }))
}
</script>

<template>
  <div v-if="w" class="verbs">
    <!-- §3.9 — only while there is something to commit, and before Push
         because that is the order they happen in. It commits nothing itself:
         the review comes first (§16), so it opens the changes with the caret
         in the message. -->
    <button
      v-if="git && (uncommitted || committing)"
      class="btn ghost nudge"
      :class="{ working: committing }"
      :disabled="busy"
      :title="committing ? busyWord(op) + '…' : 'Commit — ' + uncommitted + ' uncommitted change(s)'"
      @click="openCommit()"
    >
      <template v-if="committing">
        <LoaderCircle class="spin" /><span class="vl">{{ busyWord(op) }}…</span>
      </template>
      <template v-else>
        <GitCommitHorizontal /><span class="vl">Commit</span>
        <span class="cnt">{{ uncommitted }}</span>
      </template>
    </button>
    <!-- §3.9 — only while there is something to send. It stood here inert for
         a while, so that it would never move; a greyed verb on a clean branch
         turned out to be the loudest thing on a bar with nothing to say.

         Still drawn, and off, in the one case where there is something to
         send and it cannot go yet: origin has commits to pull first. The
         tooltip is on the wrapper because a disabled button fires no mouse
         events, so a `title` on it is a reason nobody can read. -->
    <span v-if="git && (hasPush || op === 'push')" class="verb" :title="op === 'push' ? 'Pushing…' : pushTitle">
      <button
        class="btn ghost"
        :class="{ ready: canPush, working: op === 'push' }"
        :disabled="busy || !canPush"
        @click="requestPlan(w.id, 'push')"
      >
        <template v-if="op === 'push'"><LoaderCircle class="spin" /><span class="vl">Pushing…</span></template>
        <template v-else>
          <ArrowUpFromLine /><span class="vl">Push</span>
          <span v-if="pushCount(git)" class="cnt">{{ pushCount(git) }}</span>
        </template>
      </button>
    </span>
    <button
      v-if="git && (canCatchUp || op === 'rebase')"
      class="btn ghost"
      :class="{ nudge: behindBase > 0, working: op === 'rebase' }"
      :disabled="busy"
      :title="op === 'rebase' ? 'Catching up…' : catchUpTitle"
      @click="requestPlan(w.id, 'rebase')"
    >
      <template v-if="op === 'rebase'"><LoaderCircle class="spin" /><span class="vl">Catching up…</span></template>
      <template v-else>
        <GitCompareArrows /><span class="vl">Catch up</span>
        <span v-if="behindBase" class="cnt">{{ behindBase }}</span>
      </template>
    </button>
    <!-- §3.9 — beside Catch up, and only while there is something to pull:
         nobody decides to pull, you pull *because* something arrived. Absent
         rather than inert, and its number is the whole of its reason for
         being on the bar. -->
    <button
      v-if="git && (canPull || op === 'pull')"
      class="btn ghost nudge"
      :class="{ working: op === 'pull' }"
      :disabled="busy"
      :title="op === 'pull' ? 'Pulling…' : pullTitle"
      @click="requestPlan(w.id, 'pull')"
    >
      <template v-if="op === 'pull'"><LoaderCircle class="spin" /><span class="vl">Pulling…</span></template>
      <template v-else>
        <ArrowDownToLine /><span class="vl">Pull</span>
        <span class="cnt">{{ git.incoming }}</span>
      </template>
    </button>
    <!-- The rest of what runs aside — a stash, an undo — has no button of its
         own to turn, so it says so where the buttons are. -->
    <span v-if="elsewhere" class="working-note"><LoaderCircle class="spin" />{{ busyWord(op) }}…</span>

    <!-- The tail of the git verbs, and the end of that group: everything
         this repository can do, before the separator and the things it runs.

         The four git verbs lead it, always and in one order, off while they
         have nothing to act on. That is the other half of hiding them on the
         bar: the bar says what the state calls for, this says what exists. -->
    <OverflowMenu label="Everything you can do here" :disabled="busy">
      <template v-if="git">
        <button :disabled="!uncommitted" @click="openCommit()">
          <GitCommitHorizontal /> Commit
        </button>
        <button :disabled="!canPush" @click="requestPlan(w.id, 'push')">
          <ArrowUpFromLine /> Push <span class="kb">P</span>
        </button>
        <button :disabled="!canCatchUp" @click="requestPlan(w.id, 'rebase')">
          <GitCompareArrows /> Catch up <span class="kb">R</span>
        </button>
        <button :disabled="!canPull" @click="requestPlan(w.id, 'pull')">
          <ArrowDownToLine /> Pull
        </button>
        <span class="rule" />
      </template>
      <button v-if="preview && preview.kind === 'url'" @click="openPreview">
        <AppWindow /> Open the preview
      </button>
      <button v-if="!w?.remote" @click="openIde">
        <FileCode /> Open in the editor <span class="kb">O</span>
      </button>
      <!-- Only while neither chevron above offers its own way in: a repository
           that declares nothing has no Start menu and no Run button, and that
           is exactly the repository someone is about to declare the first one
           in. Once one exists, the menu listing it is where it is managed. -->
      <button v-if="needsFirst && guess" @click="openDeclarations(w.repoName, 'server')">
        <SlidersHorizontal /> Confirm or delete the guessed server
      </button>
      <button v-if="needsFirst" @click="openDeclarations(w.repoName)">
        <SlidersHorizontal /> Manage commands &amp; servers
      </button>
      <template v-if="git">
        <span class="rule" />
        <button @click="undo">
          <Undo2 /> Undo to the last restore point
        </button>
      </template>
    </OverflowMenu>

    <!-- The things this checkout runs, after the git verbs, parted from them
         by a hairline. Each sits on a chip — the branch chip's ground — so a
         label and its chevron read as one control and not as a word with a
         stray arrow beside it. -->
    <template v-if="known && (w.runtime || chosen)">
      <i class="sep" />
      <!-- Always: it is the switch, and it is what the window is open for.

           A plain button where there is nothing to pick — a detected `node`
           project, Herd, Compose all have one opaque "the servers" and no
           handle on any part of it, so a chevron there would open onto a list
           of one thing it already says. -->
      <button
        v-if="w.runtime && !pickable && !openable"
        class="btn ghost sw solo"
        :class="{ on: running, guessed: !!guess, working: pending }"
        :disabled="busy || !!pending"
        :title="switchTitle"
        @click="toggleRuntime"
      >
        <LoaderCircle v-if="pending" class="spin" />
        <i v-else-if="running" class="live" :class="{ starting }" />
        <CirclePlay v-else />
        <span class="vl">{{ switchLabel }}</span>
      </button>
      <!-- The same switch while there is an address to open: a chip of two
           halves, the switch and the way to what it is serving. -->
      <div v-else-if="w.runtime && !pickable" class="split" :class="{ off: busy, working: pending }">
        <button
          class="btn ghost run sw"
          :disabled="busy || !!pending"
          :title="switchTitle"
          @click="toggleRuntime"
        >
          <LoaderCircle v-if="pending" class="spin" />
          <i v-else-if="running" class="live" :class="{ starting }" />
          <CirclePlay v-else />
          <span class="vl">{{ switchLabel }}</span>
        </button>
        <span class="div" />
        <button
          class="btn ghost half"
          :title="'Preview ' + openable + ' (⌥ in your browser)'"
          :aria-label="'Preview ' + openable"
          @click="openPreview"
        >
          <AppWindow />
        </button>
      </div>

      <!-- §8 — and the split one wherever the servers have names.

           Left half: whatever it is pointed at, which is every server on
           `start:` until you pick one. Right half: each of them, with its own
           dot and its own switch — including the ones off `start:`, which had
           no way in at all before this. -->
      <div v-else-if="w.runtime" class="split" :class="{ off: busy, working: pending }">
        <!-- `sw` is what drops the label first on a narrow column, and it is
             only right while the label is the word `Start`: its icon is a play
             triangle and nothing else on the bar is. Pointed at a named server
             the label is the name, and an unlabelled triangle would no longer
             say which one — so it keeps its word as long as the Run button
             beside it keeps its own. -->
        <button
          class="btn ghost run"
          :class="{ on: running, sw: !target }"
          :disabled="busy || !!pending"
          :title="switchTitle"
          @click="toggleRuntime"
        >
          <LoaderCircle v-if="pending" class="spin" />
          <i v-else-if="running" class="live" :class="{ starting }" />
          <CirclePlay v-else />
          <span class="vl">{{ switchLabel }}</span>
        </button>
        <!-- §8 — where they answer, between the switch and the list: the
             address is the tooltip, the glyph says it leaves the window. It
             was a dot and a port in the bar's run of facts, opening the
             output rather than the address it printed. -->
        <template v-if="openable">
          <span class="div" />
          <button
            class="btn ghost half"
            :title="'Preview ' + openable + ' (⌥ in your browser)'"
            :aria-label="'Preview ' + openable"
            @click="openPreview"
          >
            <AppWindow />
          </button>
        </template>
        <span class="div" />
        <OverflowMenu class="pick" label="Pick what this switch starts" :disabled="busy || !!pending">
          <template #trigger><ChevronDown /></template>
          <!-- First, and separated: it is not one of the servers, it is all of
               them, and it is what the button does by default. Only where
               there are several — all of one server is that server, and the
               button is already pointed at it by name. -->
          <template v-if="servers.length > 1">
            <button @click="chooseServer(null)">
              <component :is="running && !target ? CircleStop : CirclePlay" />
              All servers
              <Check v-if="!target" class="tick" aria-label="on the button" />
            </button>
            <span class="rule" />
          </template>
          <div v-for="s in servers" :key="s.name" class="srow">
            <button class="one" @click="chooseServer(s.name)">
              <i class="sd" :class="{ on: alive.has(s.name), bad: s.unresolved.length }" />
              {{ s.name }}
              <span v-if="portOf(s)" class="pt">({{ portOf(s) }})</span>
              <span v-if="noteOf(s)" class="sc">{{ noteOf(s) }}</span>
              <Check v-if="target === s.name" class="tick" aria-label="on the button" />
            </button>
            <!-- Where it answers, on its own row — the topic's menu does the same. -->
            <button
              v-if="rowUrl(s)"
              class="go"
              :title="'Preview ' + rowUrl(s) + ' (⌥ in your browser)'"
              :aria-label="'Preview ' + rowUrl(s)"
              @click="openRow(s, $event)"
            >
              <AppWindow />
            </button>
          </div>
          <!-- Its own half of the sheet. This menu is about servers, so the way
               out of it is about servers: the commands were a second list to
               scroll past on the way to the one thing that had been asked for.
               Only on the repository itself: a topic's worktree runs what the
               repository declares, it is not where that is written. -->
          <template v-if="isBase">
            <span class="rule" />
            <button @click="openDeclarations(w.repoName, 'server')">
              <SlidersHorizontal /> Manage servers
            </button>
          </template>
        </OverflowMenu>
      </div>

      <!-- §8 — next to the switch, because they are the same kind of act: the
           things this checkout runs. It names the command rather than the
           category: `Run` was a word that opened a list, so the command pressed
           all afternoon cost two clicks and a read every time. Now the left half
           *is* that command and the chevron is the list — and picking from the
           list leaves the button on what you picked.

           Absent when this repository declares nothing, which is the whole of
           §3.9 applied to a control that used to answer for the repository next
           door: `listCommands` scopes the list, and an empty list is no button
           rather than a button onto somebody else's build. -->
      <div v-if="chosen" class="split" :class="{ off: busy }">
        <button class="btn ghost run" :disabled="busy" :title="runTitle" @click="askCommand(chosen)">
          <Terminal /><span class="vl">{{ label(chosen) }}</span>
        </button>
        <span class="div" />
        <OverflowMenu class="pick" label="Pick the command this button runs" :disabled="busy">
          <template #trigger><ChevronDown /></template>
          <button v-for="c in commands" :key="c.name" @click="chooseCommand(c)">
            <Terminal /> {{ label(c) }}
            <Check v-if="chosen?.name === c.name" class="tick" aria-label="on the button" />
          </button>
          <!-- The list and the way to change it, in one place: the menu naming
               what exists is where anyone looks to add the next one. Commands
               only, for the same reason the Start menu offers servers only —
               and, like it, only on the repository itself. -->
          <template v-if="isBase">
            <span class="rule" />
            <button @click="openDeclarations(w.repoName, 'command')">
              <SlidersHorizontal /> Manage commands
            </button>
          </template>
        </OverflowMenu>
      </div>
    </template>
  </div>
</template>

<style scoped>
.verbs {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: none;
}
/* Carries the tooltip for the button inside it, which may be disabled and
   would then never be hovered at all. */
.verb { display: inline-flex; }
/* Sized for the column bar rather than for a 50px band: the same height as the
   instruments beside them, so the row reads as one strip of controls and not
   as verbs visiting from somewhere else. */
.verbs .btn {
  height: 26px;
  padding: 0 9px;
  font-size: var(--fs-xs);
  gap: 6px;
  border-color: transparent;
  background: transparent;
  box-shadow: none;
  color: var(--text-muted);
}
.verbs .btn:hover:not(:disabled) { background: var(--hover); color: var(--text); }
.verbs .btn .lucide { width: 14px; height: 14px; }
/* The number that is the reason the button is on the bar at all. */
.verbs .cnt {
  font-variant-numeric: tabular-nums;
  font-size: var(--fs-xs);
  color: var(--ok);
}
.verbs .nudge .cnt { color: var(--warn); }
/* A verb running aside with no button of its own to turn — see `elsewhere`. */
.working-note {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 9px;
  font-size: var(--fs-xs);
  color: var(--text-muted);
}
.working-note .lucide { width: 14px; height: 14px; color: var(--accent); }

/* Behind its base is the one state where rebasing is the next thing to do,
   and committed-and-ahead is the one where pushing is. Same two colours the
   list's counters use for the same two facts. */
.nudge { color: var(--warn); }
.ready { color: var(--ok); }

/* Running, said by one dot rather than by the whole switch.
 *
 * The switch used to turn green, label and glyph, and that made it the
 * loudest thing on the bar and the bar three colours at once. The fact is
 * worth seeing from across the room, but it is one bit: a 6px dot in the
 * glyph's slot carries it, and the label stays the ink of every other verb. */
.live { flex: none; display: inline-grid; place-items: center; width: 14px; height: 14px; }
.live::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: var(--ok); }
.live.starting::before { background: var(--warn); }

/* The way to the address, as a half of the switch's chip: a glyph, no word.
   Last in the chip when there is no list after it, so it rounds that end. */
.verbs .split .btn.half { padding: 0 6px; }
.verbs .split .btn.half:last-child { border-radius: 0 var(--radius-sm) var(--radius-sm) 0; }

/* ── the split Run (§8) ──────────────────────────────────────────────
 *
 * One control, two halves: *the command* and *which command*, on one chip.
 *
 * It carried a border once, and that made it the only outlined control on a
 * bar of ghosts — the loudest thing there for no reason of its own. Ghost on
 * its own went too far the other way: a label, a gap, a hairline and a chevron
 * read as two unrelated things. The ground under both is what makes them one,
 * and it is the ground the branch chip already has — `main ⌄` is the same
 * shape, a word and the list of its alternatives. The hairline inside says
 * there are two halves; each half's hover says which one you are on.
 *
 * No `overflow: hidden` to clip the halves to the corners, tempting as it is:
 * the chevron's menu is absolutely positioned inside this box, and clipping
 * the box clips the menu to a 26px strip. The halves round their own outer
 * corners instead. */
.split {
  display: inline-flex;
  align-items: center;
  flex: none;
  height: 26px;
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
}
/* Two chips side by side are two controls, so they must not touch. */
.split + .split, .solo + .split { margin-left: 4px; }
/* The plain switch, where there are no servers to pick between, sits on the
   same chip so the group reads as one kind of thing either way. */
.verbs .btn.solo { background: var(--bg-sunken); }
.verbs .btn.solo:hover:not(:disabled) { background: var(--hover); }
/* A Start nobody wrote down: the chip without its ground, drawn dashed — the
   way the Servers sheet draws the same guess. No word on it; the tooltip says
   where the guess came from, and the label stays one word wide. */
.verbs .btn.solo.guessed {
  background: transparent;
  border: 1px dashed var(--line-strong);
}
.verbs .btn.solo.guessed:hover:not(:disabled) { background: var(--hover); border-color: var(--line-strong); }
/* No border on a half, even hovered.
 *
 * `.btn:hover` in base.css raises `border-color` to `--line-strong`, and
 * `.btn.ghost:hover` — more specific — overrides only the background and the
 * colour, so every ghost button reveals a border when hovered. That is right
 * for a button standing on its own and wrong for a half of something: a
 * bordered half with a hairline beside it reads as one button and a stray
 * line. */
.verbs .split :deep(.btn:hover:not(:disabled)) { border-color: transparent; }
/* The whole control goes quiet together while a plan holds the repository —
   each half is disabled in its own right, but the hairline is the shape's. */
.split.off { opacity: 0.4; }
/* The halves: the bar's 26px, and their outer corners rounded so the hover
   fill of the pair reads as one rounded shape cut in two. Through
   `:deep`, because the chevron's button belongs to OverflowMenu and carries
   its scope, not this one — which is also why the Run trigger has been 32px
   tall beside a 26px Push since the day it was added. */
.verbs .split :deep(.btn) {
  height: 26px;
  border-radius: 0;
}
.verbs .split .btn.run { padding: 0 6px 0 8px; border-radius: var(--radius-sm) 0 0 var(--radius-sm); }
/* Disabled twice over: `.off` already dims the shape, so the halves must not
   dim again inside it or the pair reads as a third state. */
.split.off :deep(.btn:disabled) { opacity: 1; }
/* The hairline between them, drawn short so it parts the halves without
   cutting the chip in two. */
.split .div { flex: none; width: 1px; height: 12px; background: var(--line); }
/* The chevron is the narrowest thing on the bar that is still a target: it
   says "there are others" and nothing else, so it gets no word and no room
   for one. */
.verbs .split :deep(.pick .btn) { padding: 0 4px; border-radius: 0 var(--radius-sm) var(--radius-sm) 0; }
/* Between the git verbs and the run group: two kinds of act, parted by the
   same hairline the scope uses between its facts. */
.sep { flex: none; width: 1px; height: 16px; margin: 0 6px; background: var(--line); }
.verbs .split :deep(.pick .lucide) { width: 13px; height: 13px; }
/* A server's state in the menu, the same dot the bar uses for the workspace:
   filled when something is answering to that name, hollow when nothing is,
   and warned when the line still holds a placeholder and would refuse. It
   takes the icon slot, so it lines up with the icons on the rows around it. */
.sd {
  flex: none;
  width: var(--ic-sm);
  height: var(--ic-sm);
  border-radius: 50%;
  box-shadow: inset 0 0 0 1.5px var(--text-dim);
  transform: scale(0.5);
}
.sd.on { background: var(--ok); box-shadow: none; }
.sd.bad { background: var(--warn); box-shadow: none; }

/* What the button beside the chevron presses, on whichever row it is — the
   same tick the model picker uses for the same fact. After the note when there
   is one, at the right edge when there is not. */
.menu button .tick { margin-left: auto; width: 13px; height: 13px; color: var(--accent); }
.menu button .sc + .tick { margin-left: 8px; }

/* A server row is the pick and, while it serves a page, the way to it. */
.srow { display: flex; align-items: center; gap: 1px; }
.srow .one { flex: 1; min-width: 0; }
.menu .srow .go { flex: none; padding: 0 7px; color: var(--text-dim); }
.menu .srow .go:hover { color: var(--text); }
.menu .srow .go .lucide { width: 13px; height: 13px; }
.pt { margin-left: -4px; font-size: 11px; color: var(--text-dim); font-variant-numeric: tabular-nums; }

/* Where a project-level command runs, at the right edge of its own row. The
   menu's `.kb` slot is the same shape, and is the keystroke's — a word that is
   not one has no business borrowing it. */
.sc {
  margin-left: auto;
  padding-left: 14px;
  font-size: 11px;
  color: var(--text-dim);
}

/* Narrow column: the promoted verbs keep their labels — they are one or two,
   and a word is the whole reason they were promoted. The label the bar drops
   first is Start's, because its icon is a play triangle and nothing else here
   is. The command's name is the last to go, and it goes only because a name
   is a name: at this width there is nothing left to give. */
@container (max-width: 620px) {
  .verbs .btn.sw .vl { display: none; }
  .verbs .btn { padding: 0 6px; }
}
@container (max-width: 520px) {
  .verbs .split .btn.run .vl { display: none; }
  .verbs .split .btn.run { padding: 0 6px; }
}
/* Pressed and on its way (`runtimeBusy`): off, but not dimmed — a dimmed
   spinner reads as "not available", and this is the opposite. */
.verbs .split.working :deep(.btn:disabled),
.verbs .btn.working:disabled { opacity: 1; cursor: progress; }
.verbs .btn .spin { color: var(--accent); }
</style>
