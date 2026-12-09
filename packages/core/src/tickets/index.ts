import { parseTicketRef, ticketMoveLine, trackerName, TRACKERS } from '@cockpit/shared'
import { readFileSync, writeFileSync } from 'node:fs'
import { isMap, parseDocument } from 'yaml'
import type {
  Project,
  TicketDetail,
  TicketEvent,
  TicketMove,
  TicketPhase,
  TicketPlace,
  TicketPlaces,
  TicketProblem,
  TicketRef,
  TicketSummary,
  TicketsStatus,
  TrackerChoice,
  TrackerProvider,
} from '@cockpit/shared'
import { cleanTracker, loadConfig } from '../config.js'
import { append } from '../journal.js'
import { git } from '../git.js'
import * as registry from '../registry.js'
import * as store from '../topics/store.js'
import * as credential from './credential.js'
import { TrackerError } from './errors.js'
import * as jira from './jira.js'
import type { JiraSite, Transition } from './jira.js'
import * as trello from './trello.js'

/**
 * §5 — the `tickets` capability: the tracker a project's `cockpit.yaml` names,
 * reached with the account this machine holds for it.
 *
 * Jira and Trello, each behind the same small `Tracker`: what this file and
 * the window do with a ticket never asks which one answered. A project with
 * `tickets:` naming another gets nothing from here, as if it had none:
 * absent is invisible.
 */

export { TrackerError }

/** One tracker, as a project names it: the few things done with a ticket. */
export interface Tracker {
  provider: TrackerProvider
  /** "Jira", "Trello": for the sentences said about it. */
  name: string
  /** Where this machine's account for it is kept (config.json, the keychain). */
  site: string
  /** The Jira project key lists are narrowed to; null otherwise. */
  project: string | null
  whoAmI(cred: credential.TrackerCredential): Promise<{ email: string; name: string }>
  get(cred: credential.TrackerCredential, key: string): Promise<TicketDetail | null>
  search(cred: credential.TrackerCredential, q: string): Promise<TicketSummary[]>
  transitions(cred: credential.TrackerCredential, key: string): Promise<{ status: string; phase: TicketPhase; moves: Transition[] }>
  transition(cred: credential.TrackerCredential, key: string, id: string): Promise<void>
  link(cred: credential.TrackerCredential, key: string, url: string, title: string): Promise<void>
  /** A key in this tracker's form, from what was typed or pasted; null when it is not one. */
  parse(text: string): string | null
}

function jiraTracker(at: JiraSite): Tracker {
  return {
    provider: 'jira',
    name: TRACKERS.jira.name,
    site: at.site,
    project: at.project,
    whoAmI: (c) => jira.whoAmI(at, c),
    get: (c, k) => jira.get(at, c, k),
    search: (c, q) => jira.search(at, c, q),
    transitions: (c, k) => jira.transitions(at, c, k),
    transition: (c, k, id) => jira.transition(at, c, k, id),
    link: (c, k, url, title) => jira.link(at, c, k, url, title),
    parse: (t) => parseTicketRef(t, 'jira'),
  }
}

function trelloTracker(at: trello.TrelloBoard): Tracker {
  return {
    provider: 'trello',
    name: TRACKERS.trello.name,
    site: at.site,
    project: null,
    whoAmI: (c) => trello.whoAmI(at, c),
    get: (c, k) => trello.get(at, c, k),
    search: (c, q) => trello.search(at, c, q),
    transitions: (c, k) => trello.transitions(at, c, k),
    transition: (c, k, id) => trello.transition(at, c, k, id),
    link: (c, k, url, title) => trello.link(at, c, k, url, title),
    parse: (t) => parseTicketRef(t, 'trello'),
  }
}

function capability(projectId: string) {
  return registry.getProject(projectId)?.capabilities.find((c) => c.id === 'tickets' && (c.impl === 'jira' || c.impl === 'trello'))
}

/** The tracker a project's manifest names, or null. */
export function trackerOf(projectId: string): Tracker | null {
  const c = capability(projectId)
  if (!c) return null
  if (c.impl === 'trello') {
    const b = c.detail?.board ?? c.detail?.baseUrl
    const at = typeof b === 'string' ? trello.boardFrom(b) : null
    return at ? trelloTracker(at) : null
  }
  const at = siteOf(projectId)
  return at ? jiraTracker(at) : null
}

/** The Jira site and project a project's manifest names, or null. */
export function siteOf(projectId: string): JiraSite | null {
  const c = capability(projectId)
  if (c?.impl !== 'jira') return null
  const base = c?.detail?.baseUrl
  if (typeof base !== 'string' || !base.trim()) return null
  let site: string
  try {
    // People paste a board's URL as often as the site's: only the origin counts.
    site = new URL(/^https?:\/\//i.test(base.trim()) ? base.trim() : 'https://' + base.trim()).origin
  } catch {
    return null
  }
  const key = typeof c?.detail?.project === 'string' ? c.detail.project.trim().toUpperCase() : ''
  return { site, project: key || null }
}

export async function status(projectId: string): Promise<TicketsStatus | null> {
  const t = trackerOf(projectId)
  if (!t) return null
  const cred = await credential.read(t.site, t.provider)
  return {
    provider: t.provider,
    site: t.site,
    project: t.project,
    connected: !!cred,
    email: cred?.email ?? null,
    suggestedEmail: cred || t.provider !== 'jira' ? null : await gitEmail(projectId),
  }
}

/** The repository's own git email: an Atlassian account's, far more often than not. */
async function gitEmail(projectId: string): Promise<string | null> {
  const main = registry.allWorkspaces(projectId).find((w) => w.kind === 'main' && w.repo)
  if (!main) return null
  const r = await git(main.path, ['config', 'user.email'], 5_000)
  return r.stdout.trim() || null
}

/**
 * Asked of the tracker before it is kept: a token that does not work is not
 * saved. Jira wants the Atlassian email with it, Trello the API key it was
 * made for.
 */
export async function connect(
  projectId: string,
  p: { email?: string; key?: string; token: string },
): Promise<{ ok: true; status: TicketsStatus } | { ok: false; reason: string }> {
  const t = trackerOf(projectId)
  if (!t) return { ok: false, reason: 'This project names no tracker in cockpit.yaml.' }
  const token = (p.token ?? '').trim()
  const cred: credential.TrackerCredential =
    t.provider === 'trello' ? { email: '', key: (p.key ?? '').trim(), token } : { email: (p.email ?? '').trim(), token }
  if (t.provider === 'trello' ? !cred.key || !token : !cred.email || !token) {
    return { ok: false, reason: t.provider === 'trello' ? 'An API key and a token are both needed.' : 'An email and an API token are both needed.' }
  }
  try {
    const me = await t.whoAmI(cred)
    await credential.save(t.site, { ...cred, email: me.email || cred.email }, t.provider)
  } catch (e) {
    return { ok: false, reason: (e as Error).message }
  }
  cache.clear()
  return { ok: true, status: (await status(projectId))! }
}

export async function disconnect(projectId: string): Promise<TicketsStatus | null> {
  const t = trackerOf(projectId)
  if (t) await credential.forget(t.site)
  cache.clear()
  return status(projectId)
}

/**
 * The boards and projects the accounts on this machine can reach: what the
 * Tickets picker in a project's settings offers. One account that cannot be
 * read is a line in `problems`, not an empty picker.
 */
export async function places(): Promise<TicketPlaces> {
  const out: TicketPlace[] = []
  const problems: string[] = []
  const connected = new Set<TrackerProvider>()
  await Promise.all(
    Object.entries(loadConfig().trackers ?? {}).map(async ([site, row]) => {
      const kind: TrackerProvider = row.provider === 'trello' ? 'trello' : 'jira'
      connected.add(kind)
      const host = site.replace(/^https?:\/\//, '')
      const cred = await credential.read(site, kind)
      if (!cred) {
        problems.push('No token kept for ' + trackerName(kind) + ' at ' + host + '.')
        return
      }
      try {
        if (kind === 'trello') {
          for (const b of await trello.boardsOf(site, cred)) out.push({ choice: { provider: 'trello', board: b.url }, name: b.name, account: cred.email })
        } else {
          for (const p of await jira.projects(site, cred)) {
            out.push({ choice: { provider: 'jira', baseUrl: site, project: p.key }, name: p.name, account: host })
          }
        }
      } catch (e) {
        problems.push((e as Error).message)
      }
    }),
  )
  out.sort((a, b) => a.choice.provider.localeCompare(b.choice.provider) || a.account.localeCompare(b.account) || a.name.localeCompare(b.name))
  return { places: out, connected: [...connected].sort(), problems }
}

/**
 * The project's tracker, as the picker sets it: `tickets:` in its
 * cockpit.yaml, written in place so comments and the rest of the file stay;
 * this machine's settings for a project without one, as Documentation does.
 * Staying on the same tracker keeps what else `tickets:` says (`moves:`).
 */
export function setTracker(projectId: string, tracker: TrackerChoice | null): Project {
  const p = registry.getProject(projectId)
  if (!p) throw new Error('unknown project: ' + projectId)
  const next = cleanTracker(tracker)
  if (tracker && !next) throw new Error('Name a board, or a Jira site.')
  if (p.manifestPath) {
    const doc = parseDocument(readFileSync(p.manifestPath, 'utf8'))
    const was = doc.get('tickets', true)
    if (!next) doc.delete('tickets')
    else if (isMap(was) && was.get('provider') === next.provider) {
      for (const [k, v] of Object.entries(next)) doc.setIn(['tickets', k], v)
    } else {
      doc.set('tickets', doc.createNode(next))
    }
    writeFileSync(p.manifestPath, String(doc), 'utf8')
    append({ type: 'manifest.written', projectId, actor: { kind: 'human' }, payload: { section: 'tickets' } })
    if (p.settings.tickets) registry.setSettings(projectId, { tickets: null })
  } else {
    registry.setSettings(projectId, { tickets: next })
  }
  cache.clear()
  return registry.getProject(projectId) ?? p
}

async function reach(projectId: string): Promise<{ t: Tracker; cred: credential.TrackerCredential }> {
  const t = trackerOf(projectId)
  if (!t) throw new TrackerError('This project names no tracker in cockpit.yaml.')
  const cred = await credential.read(t.site, t.provider)
  if (!cred) throw new TrackerError('Connect ' + t.name + ' first.', null, { kind: 'auth', line: 'Connect ' + t.name + ' first.' })
  return { t, cred }
}

export async function search(projectId: string, q = ''): Promise<{ tickets: TicketSummary[]; error: string | null }> {
  try {
    const { t, cred } = await reach(projectId)
    return { tickets: await t.search(cred, q), error: null }
  } catch (e) {
    return { tickets: [], error: (e as Error).message }
  }
}

/**
 * One ticket, read now. With a topic, what the topic keeps of it (title and
 * status, for its row and its Details) follows, without moving the topic in
 * the list: a status read is not work on it.
 */
export async function get(
  projectId: string,
  key: string,
  topicId?: string,
): Promise<{ ticket: TicketDetail | null; error: string | null; changed: boolean; problem?: TicketProblem }> {
  try {
    const { t, cred } = await reach(projectId)
    const ticket = await t.get(cred, t.parse(key) ?? key)
    if (!ticket) {
      const error = 'No ticket ' + key + ' on ' + t.site.replace(/^https?:\/\//, '') + ', or this account cannot see it.'
      return { ticket: null, error, changed: false, problem: { kind: 'access', line: error } }
    }
    remember(ticket)
    return { ticket, error: null, changed: topicId ? follow(topicId, ticket) : false }
  } catch (e) {
    return {
      ticket: null,
      error: (e as Error).message,
      changed: false,
      problem: e instanceof TrackerError ? e.problem : { kind: 'tracker', line: (e as Error).message },
    }
  }
}

function follow(topicId: string, t: TicketDetail): boolean {
  const f = store.get(topicId)
  if (!f?.ticket || f.ticket.key !== t.key) return false
  if (f.ticket.title === t.title && f.ticket.status === t.status && f.ticket.url === t.url) return false
  f.ticket = { ...f.ticket, title: t.title, status: t.status, url: t.url }
  store.save(f)
  return true
}

export function refOf(t: TicketSummary, provider: TrackerProvider): TicketRef {
  return { provider, key: t.key, title: t.title, status: t.status, url: t.url }
}

// ── writing back: the status an act moves its ticket to ────────────────────

/** `tickets.moves` from cockpit.yaml: a status by name, `false` for none, absent for the workflow's. */
function wanted(projectId: string, event: TicketEvent): string | false | undefined {
  const c = capability(projectId)
  const v = (c?.detail?.moves as Record<string, unknown> | undefined)?.[event]
  return v === false ? false : typeof v === 'string' && v.trim() ? v.trim() : undefined
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * The move an event makes, from where the ticket is.
 *
 * Named in cockpit.yaml, that status, if the workflow allows it from here.
 * Otherwise only forward, and only by what a status is rather than what it is
 * called, since every team names theirs: creating the topic starts a ticket
 * that has not started; opening the pull request puts one that is not done
 * into a status with "review" in its name, where the workflow has one;
 * merging finishes it. A ticket already there, or past it, stays.
 */
export function choose(
  now: { status: string; phase: 'todo' | 'doing' | 'done' },
  moves: Transition[],
  event: TicketEvent,
  named?: string | false,
): Transition | null {
  if (named === false) return null
  if (named) {
    if (same(now.status, named)) return null
    return moves.find((t) => same(t.to, named)) ?? moves.find((t) => same(t.name, named)) ?? null
  }
  const prefer = (list: Transition[], re: RegExp) => list.find((t) => re.test(t.to)) ?? list[0] ?? null
  if (event === 'open') {
    if (now.phase !== 'todo') return null
    return prefer(moves.filter((t) => t.phase === 'doing' && !/review/i.test(t.to)), /progress|doing/i) ??
      prefer(moves.filter((t) => t.phase === 'doing'), /progress|doing/i)
  }
  if (event === 'pr') {
    if (now.phase === 'done' || /review/i.test(now.status)) return null
    return moves.find((t) => t.phase !== 'done' && /review/i.test(t.to)) ?? null
  }
  if (now.phase === 'done') return null
  return prefer(moves.filter((t) => t.phase === 'done'), /^done$/i)
}

/**
 * What `event` would do to the ticket, asked of Jira now. Null when nothing,
 * and when Jira cannot be asked: the act it rides on goes ahead regardless.
 * A pull request is linked even when the status stays, so `pr` always answers.
 */
export async function plan(projectId: string, key: string, event: TicketEvent): Promise<TicketMove | null> {
  try {
    const { t: tracker, cred } = await reach(projectId)
    const now = await tracker.transitions(cred, key)
    const t = choose(now, now.moves, event, wanted(projectId, event))
    if (!t && event !== 'pr') return null
    return { key, from: now.status, to: t?.to ?? null, transitionId: t?.id ?? null, provider: tracker.provider }
  } catch {
    return null
  }
}

/** Makes the move, links what it names, and keeps the topic's copy of the status in step. */
export async function move(projectId: string, m: TicketMove, topicId?: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const { t, cred } = await reach(projectId)
    if (m.transitionId) await t.transition(cred, m.key, m.transitionId)
    for (const l of m.links ?? []) await t.link(cred, m.key, l.url, l.title)
    cache.delete(m.key)
    if (m.to && topicId) {
      const f = store.get(topicId)
      if (f?.ticket?.key === m.key) {
        f.ticket = { ...f.ticket, status: m.to }
        store.save(f)
      }
    }
    return { ok: true, detail: ticketMoveLine(m) }
  } catch (e) {
    return { ok: false, detail: (e as Error).message }
  }
}

// ── what a conversation opens with ──────────────────────────────────────────

/**
 * Tickets read lately, by key. The opening of a conversation is built before
 * every turn sent (`agent.resume`), and most of those turns go to a process
 * already running that never reads it: a network call each time would be
 * latency for nothing. So a ticket read in the last few minutes is used as it
 * is, an older one is used and read again behind it, and only a ticket never
 * read is waited for, briefly.
 */
const cache = new Map<string, { at: number; ticket: TicketDetail }>()
const FRESH_MS = 3 * 60_000
const WAIT_MS = 4_000

function remember(t: TicketDetail): void {
  cache.set(t.key, { at: Date.now(), ticket: t })
}

/** The block a conversation on a topic made from a ticket opens with. Empty otherwise. */
export async function preambleBlock(topicId: string | null): Promise<string> {
  if (!topicId) return ''
  const f = store.get(topicId)
  const ref = f?.ticket
  if (!f || !ref || ref.provider !== trackerOf(f.projectId)?.provider) return ''
  const hit = cache.get(ref.key)
  if (hit) {
    if (Date.now() - hit.at > FRESH_MS) void get(f.projectId, ref.key, topicId)
    return block(hit.ticket)
  }
  const read = await Promise.race([
    get(f.projectId, ref.key, topicId).then((r) => r.ticket),
    new Promise<null>((r) => setTimeout(() => r(null), WAIT_MS)),
  ])
  return read ? block(read) : stub(ref)
}

const DESCRIPTION_MAX = 4_000

export function block(t: TicketDetail): string {
  const facts = [t.type, t.status, t.priority].filter(Boolean).join(' · ')
  const description =
    t.description.length > DESCRIPTION_MAX
      ? t.description.slice(0, DESCRIPTION_MAX).replace(/\s+\S*$/, '') + '\n\n[cut here: `ticket_read` has the rest]'
      : t.description
  return [
    '# Ticket ' + t.key + ': ' + t.title,
    facts + ' · ' + t.url,
    ...(t.parent ? ['Parent: ' + line(t.parent)] : []),
    ...(t.labels.length ? ['Labels: ' + t.labels.join(', ')] : []),
    ...dueLine(t),
    '',
    'This topic was made from this ticket: it is what the work is for.',
    '',
    description || '(No description.)',
    ...(t.subtasks.length ? ['', '## Sub-tickets', ...t.subtasks.map((s) => '- ' + line(s))] : []),
    ...checklistsBlock(t),
    ...linksBlock(t),
    '',
    '`ticket_read` reads it again as it is now, with its latest comments, and reads any other ticket by key.',
  ].join('\n')
}

/** What is said when Jira cannot be reached at launch: what the topic kept. */
function stub(ref: TicketRef): string {
  return [
    '# Ticket ' + ref.key + ': ' + ref.title,
    ref.status + ' · ' + ref.url,
    '',
    'This topic was made from this ticket. ' + trackerName(ref.provider) + ' did not answer when this conversation started; `ticket_read` tries again.',
  ].join('\n')
}

/** Linked tickets, under the relation the tracker words them with; then links that are not tickets. */
function linksBlock(t: TicketDetail): string[] {
  const links = t.links ?? []
  const web = t.webLinks ?? []
  return [
    ...(links.length ? ['', '## Linked', ...links.map((l) => '- ' + l.relation + ' ' + line(l))] : []),
    ...(web.length ? ['', '## Links', ...web.map((w) => '- [' + w.title.replace(/[[\]]/g, '') + '](' + w.url + ')')] : []),
  ]
}

/** Each checklist as a task list, with how far it is. */
function checklistsBlock(t: TicketDetail): string[] {
  return (t.checklists ?? []).flatMap((c) => [
    '',
    '## ' + c.name + ' (' + c.items.filter((i) => i.done).length + ' of ' + c.items.length + ')',
    ...c.items.map((i) => (i.done ? '- [x] ' : '- [ ] ') + (i.ticket ? line(i.ticket) : i.text)),
  ])
}

function dueLine(t: TicketDetail): string[] {
  if (!t.due) return []
  return ['Due: ' + new Date(t.due.at).toISOString().slice(0, 10) + (t.due.done ? ' (done)' : '')]
}

export function line(t: TicketSummary): string {
  return t.key + ' [' + t.status + '] ' + t.title
}

/** The whole ticket, as `ticket_read` answers. */
export function full(t: TicketDetail): string {
  const comments = t.comments.length
    ? ['', '## Latest comments', ...t.comments.map((c) => '**' + c.author + '**, ' + new Date(c.at).toISOString().slice(0, 10) + '\n\n' + c.body)]
    : []
  return [
    '# ' + t.key + ': ' + t.title,
    [t.type, t.status, t.priority, t.assignee ? 'assigned to ' + t.assignee : 'unassigned'].filter(Boolean).join(' · ') + ' · ' + t.url,
    ...(t.parent ? ['Parent: ' + line(t.parent)] : []),
    ...(t.labels.length ? ['Labels: ' + t.labels.join(', ')] : []),
    ...dueLine(t),
    '',
    t.description || '(No description.)',
    ...(t.subtasks.length ? ['', '## Sub-tickets', ...t.subtasks.map((s) => '- ' + line(s))] : []),
    ...checklistsBlock(t),
    ...linksBlock(t),
    ...comments,
  ].join('\n')
}
