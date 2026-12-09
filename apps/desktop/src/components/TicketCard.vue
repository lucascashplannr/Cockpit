<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { CloudOff, ExternalLink, KeyRound, Link, Lock, RotateCw, TriangleAlert } from '@lucide/vue'
import { isTracker, phaseOfStatus, trackerName, TRACKERS } from '@cockpit/shared'
import type { TicketDetail, TicketProblem, TicketRef, TicketSummary, Topic } from '@cockpit/shared'
import { client, openAgentOn, openLink, state } from '../core/store.js'
import MarkdownPreview from './MarkdownPreview.vue'

/**
 * §5 — the ticket a topic was made from, as the badge on the bar opens it.
 *
 * Read from its tracker each time it opens, never kept: what the topic stores
 * is only what the badge needs (the key, the title, the status), and this is
 * where those catch up. Read only: a change to the ticket is made in Jira or
 * Trello, one click away.
 *
 * Only what the tracker has is drawn: Jira's priority and type, Trello's due
 * date and checklists. A part a ticket does not have is no row at all.
 */

const props = defineProps<{ projectId: string; topicId: string; ticket: TicketRef }>()
/** A row took you somewhere else: the card has done its job. */
const emit = defineEmits<{ done: [] }>()

const detail = ref<TicketDetail | null>(null)
const problem = ref<TicketProblem | null>(null)
const loading = ref(false)

async function load() {
  loading.value = true
  problem.value = null
  const r: { ticket: TicketDetail | null; error: string | null; problem?: TicketProblem } = await client
    .call('tickets.get', { projectId: props.projectId, key: props.ticket.key, topicId: props.topicId })
    .catch((e: Error) => ({ ticket: null, error: e.message, problem: { kind: 'network', line: 'No connection to Cockpit', detail: e.message } }))
  loading.value = false
  problem.value = r.problem ?? (r.error ? { kind: 'tracker', line: r.error } : null)
  if (r.ticket) detail.value = r.ticket
}

/** Before Jira answers, where the status the topic kept stands, read off its word as the badge does. */
const keptPhase = computed(() => {
  return phaseOfStatus(props.ticket.status, props.ticket.provider)
})

const name = computed(() => trackerName(props.ticket.provider))
/** The words for the people on it: Jira's assignee, Trello's members (no row when none). */
const people = computed(() => (isTracker(props.ticket.provider) ? TRACKERS[props.ticket.provider] : TRACKERS.jira))

/** What a failed read is called, by what you can do about it. */
const FAILED = computed<Record<TicketProblem['kind'], { title: string; icon: unknown }>>(() => ({
  network: { title: name.value + " didn't answer", icon: CloudOff },
  auth: { title: name.value + ' refused the token', icon: KeyRound },
  access: { title: "Can't read this ticket", icon: Lock },
  tracker: { title: name.value + ' returned an error', icon: TriangleAlert },
}))

/** When it is due, and how that stands: done, or how late. */
const due = computed(() => {
  const d = detail.value?.due
  if (!d) return null
  const late = !d.done ? Math.floor((Date.now() - d.at) / 86_400_000) : 0
  const when = new Date(d.at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
  return {
    text: when + (d.done ? ', done' : late > 0 ? ', ' + late + (late === 1 ? ' day' : ' days') + ' late' : ''),
    tone: d.done ? 'done' : late > 0 ? 'late' : '',
  }
})
onMounted(load)

/**
 * Sub-tickets, then each relation Jira has for this ticket, in the order Jira
 * gives them. A long one shows a handful and says how many it holds back.
 */
const HANDFUL = 5
const more = ref(new Set<string>())
const groups = computed(() => {
  const d = detail.value
  if (!d) return []
  const out: { name: string; count?: string; items: Row[] }[] = []
  if (d.subtasks.length) out.push({ name: 'Sub-tickets', items: d.subtasks.map(asRow) })
  // A checklist reads like sub-tickets: the dot says done; an item that is a
  // card is that card, with its key, and opens like one.
  for (const c of d.checklists ?? []) {
    out.push({
      name: c.name,
      count: c.items.filter((i) => i.done).length + ' of ' + c.items.length,
      items: c.items.map((i, n) =>
        i.ticket ? { ...asRow(i.ticket), id: c.name + n, phase: i.done ? 'done' : i.ticket.phase } : { id: c.name + n, title: i.text, phase: i.done ? 'done' : 'todo' },
      ),
    })
  }
  for (const l of d.links ?? []) {
    const name = l.relation.charAt(0).toUpperCase() + l.relation.slice(1)
    const g = out.find((x) => x.name === name)
    if (g) g.items.push(asRow(l))
    else out.push({ name, items: [asRow(l)] })
  }
  return out.map((g) => {
    const cut = g.items.length > HANDFUL + 1 && !more.value.has(g.name)
    return { ...g, shown: cut ? g.items.slice(0, HANDFUL) : g.items, held: cut ? g.items.length - HANDFUL : 0 }
  })
})

/** A row under the ticket: another ticket, or a checklist item that is only words. */
interface Row {
  id: string
  title: string
  phase: TicketSummary['phase']
  ticket?: TicketSummary
}
function asRow(t: TicketSummary): Row {
  return { id: t.key, title: t.title, phase: t.phase, ticket: t }
}

/** The topic made from a linked ticket, which is where a click on it goes. */
function topicFor(key: string): Topic | null {
  const own = (t: Topic) => t.id !== props.topicId && t.state !== 'closed' && t.ticket?.key === key
  return state.topics.find((t) => own(t) && t.projectId === props.projectId) ?? state.topics.find(own) ?? null
}

function go(t: TicketSummary) {
  const topic = topicFor(t.key)
  if (topic) {
    openAgentOn({ kind: 'topic', topicId: topic.id }, { reveal: false })
    emit('done')
  } else openLink(t.url)
}

function tip(t: TicketSummary): string {
  const topic = topicFor(t.key)
  return [[t.type, t.status].filter(Boolean).join(' · '), t.title, topic ? 'Open the topic ' + topic.name : 'Open in ' + name.value].join('\n')
}

function day(at: number): string {
  return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}
</script>

<template>
  <div class="tk">
    <div class="th">
      <code class="mono key">{{ ticket.key }}</code>
      <span class="status" :class="detail?.phase ?? keptPhase">{{ detail?.status ?? ticket.status }}</span>
      <span v-if="detail?.type" class="type">{{ detail.type }}</span>
      <span class="grow" />
      <button class="icon-btn" :class="{ turning: loading }" title="Read it again" @click="load"><RotateCw class="sm" /></button>
      <a class="icon-btn" :href="detail?.url ?? ticket.url" target="_blank" rel="noreferrer noopener" :title="'Open in ' + name">
        <ExternalLink class="sm" />
      </a>
    </div>

    <div class="doc">
      <h1>{{ detail?.title ?? ticket.title }}</h1>

      <!-- Read before, not now: what was read stays, and says so. -->
      <p v-if="problem && detail" class="stale" :title="problem.detail">
        <component :is="FAILED[problem.kind].icon" class="xs" />Not refreshed: {{ problem.line }}
      </p>

      <template v-if="detail">
        <dl class="facts">
          <template v-if="detail.priority"><dt>Priority</dt><dd>{{ detail.priority }}</dd></template>
          <template v-if="detail.assignee || people.nobody">
            <dt>{{ people.assignee }}</dt><dd>{{ detail.assignee ?? people.nobody }}</dd>
          </template>
          <template v-if="due"><dt>Due</dt><dd :class="due.tone">{{ due.text }}</dd></template>
          <template v-if="detail.parent">
            <dt>Parent</dt>
            <dd>
              <a :href="detail.parent.url" target="_blank" rel="noreferrer noopener">
                <code class="mono">{{ detail.parent.key }}</code> {{ detail.parent.title }}
              </a>
            </dd>
          </template>
          <template v-if="detail.labels.length"><dt>Labels</dt><dd>{{ detail.labels.join(', ') }}</dd></template>
        </dl>

        <MarkdownPreview v-if="detail.description" class="desc" :source="detail.description" />

        <section v-for="g in groups" :key="g.name">
          <h3>{{ g.name }}<span v-if="g.count" class="count">{{ g.count }}</span></h3>
          <template v-for="s in g.shown" :key="s.id">
            <button
              v-if="s.ticket"
              class="sub"
              :class="[s.phase, { topic: topicFor(s.ticket.key) }]"
              :title="tip(s.ticket)"
              @click="go(s.ticket)"
            >
              <i class="pd" />
              <code class="mono">{{ s.ticket.key }}</code>
              <span class="nm">{{ s.title }}</span>
            </button>
            <div v-else class="sub item" :class="s.phase">
              <i class="pd" />
              <span class="nm">{{ s.title }}</span>
            </div>
          </template>
          <button v-if="g.held" class="held" @click="more = new Set([...more, g.name])">and {{ g.held }} more</button>
        </section>

        <section v-if="detail.webLinks?.length">
          <h3>Links</h3>
          <a
            v-for="w in detail.webLinks"
            :key="w.url"
            class="sub"
            :href="w.url"
            target="_blank"
            rel="noreferrer noopener"
            :title="w.url"
          >
            <Link class="lk" />
            <span class="nm">{{ w.title }}</span>
          </a>
        </section>

        <section v-if="detail.comments.length">
          <h2>Latest comments</h2>
          <div v-for="(c, i) in detail.comments" :key="i" class="comment">
            <div class="who"><strong>{{ c.author }}</strong><span>{{ day(c.at) }}</span></div>
            <MarkdownPreview :source="c.body" />
          </div>
        </section>
      </template>
      <div v-else-if="problem" class="empty failed" :class="problem.kind" :title="problem.detail">
        <component :is="FAILED[problem.kind].icon" />
        <strong>{{ FAILED[problem.kind].title }}</strong>
        <span>{{ problem.line }}</span>
        <button class="btn" :disabled="loading" @click="load"><RotateCw class="xs" />Try again</button>
      </div>
      <!-- Where the facts, the description and the lists will land. -->
      <div v-else-if="loading" class="skel" aria-label="Reading the ticket">
        <div class="sk-row"><i style="width: 52px" /><i style="width: 96px" /></div>
        <div class="sk-row"><i style="width: 52px" /><i style="width: 124px" /></div>
        <i class="sk-line" style="width: 96%" />
        <i class="sk-line" style="width: 88%" />
        <i class="sk-line" style="width: 62%" />
        <i class="sk-head" />
        <div v-for="w in ['60%', '48%', '55%']" :key="w" class="sk-item"><b /><i style="width: 44px" /><i :style="{ width: w }" /></div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.tk { display: flex; flex-direction: column; min-height: 0; max-height: inherit; }
.grow { flex: 1; }

.th {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 40px;
  padding: 0 6px 0 14px;
  border-bottom: 1px solid var(--line-overlay);
}
.key { font-size: var(--fs-sm); font-weight: 600; color: var(--text); }
.type { font-size: var(--fs-xs); color: var(--text-dim); }
.status { font-size: var(--fs-xs); color: var(--text-dim); white-space: nowrap; }
.status.doing { color: var(--accent); }
.status.done { color: var(--ok); }
/* The arrow turns, not the button: base.css's `.spin` turns what it is put on. */
.turning :deep(.lucide) { animation: turn 0.9s linear infinite; }
@keyframes turn { to { transform: rotate(360deg); } }

.doc { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 16px 18px 12px; }
h1 { margin: 0 0 12px; font-size: var(--fs-md); font-weight: 640; letter-spacing: -0.01em; line-height: 1.4; color: var(--text); }
h2 { margin: 20px 0 6px; font-size: var(--fs-sm); font-weight: 620; color: var(--text); }

.facts {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 3px 14px;
  margin: 0 0 14px;
  font-size: var(--fs-xs);
}
.facts dt { color: var(--text-dim); }
.facts dd { margin: 0; color: var(--text-muted); min-width: 0; }
.facts code { font-size: inherit; }
a { color: inherit; text-decoration: none; }
.facts a:hover { color: var(--accent); }

/* The preview is a page of its own elsewhere, with a page's margins; here it
   is a part of this card, on the title's edge, at the card's size. */
.doc :deep(.mdp) { max-width: none; margin: 0; padding: 0; font-size: var(--fs-sm); }

/* A list under the ticket, not a part of the page: its name is a label, the
   size and ink of the facts' names, and its rows read a step below the title. */
h3 { margin: 14px 0 2px; font-size: var(--fs-xs); font-weight: 500; color: var(--text-dim); }

.sub {
  display: flex;
  width: calc(100% + 16px);
  text-align: left;
  align-items: center;
  gap: 8px;
  /* `.menu button` (base.css) would make every row 30px. */
  height: 26px;
  padding: 0 8px;
  margin: 0 -8px;
  border-radius: var(--radius-sm);
  font-size: var(--fs-xs);
  color: var(--text-muted);
}
.sub:hover { background: var(--hover); color: var(--text); }
/* Where it stands is the dot, as on the badge; the word is in the tooltip,
   so the summary gets the row. */
.pd { flex: none; width: 6px; height: 6px; border-radius: 50%; box-shadow: inset 0 0 0 1.5px var(--text-dim); }
.sub.doing .pd { background: var(--accent); box-shadow: none; }
.sub.done .pd { background: var(--ok); box-shadow: none; }
.sub code { flex: none; font-size: 11px; color: var(--text-dim); }
.sub .nm { color: var(--text); }
/* A checklist item that is only words: a row to read, not to press. */
.sub.item { cursor: default; }
.sub.item:hover { background: none; }
.lk { flex: none; width: 12px; height: 12px; color: var(--text-dim); }
h3 .count { margin-left: 6px; opacity: 0.8; }
.facts dd.late { color: var(--warn); }
.facts dd.done { color: var(--ok); }
/* Finished work steps back, so what is still open is what you read. */
.sub.done:not(:hover) .nm { color: var(--text-dim); }
/* One of your topics: the key wears the accent, as a branch you can stand on. */
.sub.topic code { color: var(--accent); }
.held { height: 24px; padding: 0; margin-top: 2px; font-size: var(--fs-xs); color: var(--text-dim); }
.held:hover { color: var(--text); }
.nm { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); }

.comment + .comment { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--line-overlay); }
.who { display: flex; align-items: baseline; gap: 8px; margin-bottom: 4px; font-size: var(--fs-xs); color: var(--text-dim); }
.who strong { color: var(--text-muted); font-weight: 600; }

/* A read that failed, in the app's empty view, at a popover's size. Only a
   refused token is red: Jira not answering is nothing to fix here. */
.failed { height: auto; padding: 14px 8px 6px; gap: 8px; }
.failed strong { font-size: var(--fs-md); }
.failed span { font-size: var(--fs-xs); }
.failed.auth strong { color: var(--danger); }
.failed .btn { margin-top: 4px; display: inline-flex; align-items: center; gap: 6px; }
.stale { display: flex; align-items: center; gap: 6px; margin: -4px 0 12px; font-size: var(--fs-xs); color: var(--text-dim); }

/* The shape of the card while Jira is asked, breathing slowly. */
.skel i, .skel b { display: block; height: 8px; border-radius: 4px; background: var(--active); }
.skel { animation: breathe 1.6s ease-in-out infinite; }
@keyframes breathe { 50% { opacity: 0.45; } }
@media (prefers-reduced-motion: reduce) { .skel { animation: none; } }
.sk-row { display: flex; gap: 14px; margin-bottom: 7px; }
.sk-line { height: 9px !important; margin-top: 8px; }
.sk-row + .sk-line { margin-top: 18px; }
.sk-head { width: 70px; margin: 20px 0 10px; }
.sk-item { display: flex; align-items: center; gap: 8px; height: 26px; }
.sk-item b { flex: none; width: 6px !important; height: 6px !important; border-radius: 50% !important; }
.sk-item i:first-of-type { flex: none; }
</style>
