import { parseTicketRef, phaseOfStatus, trelloLink } from '@cockpit/shared'
import type { TicketChecklist, TicketDetail, TicketLink, TicketPhase, TicketSummary } from '@cockpit/shared'
import type { TrackerCredential } from './credential.js'
import { TrackerError, unreachable } from './errors.js'
import type { Transition } from './jira.js'

/**
 * Trello over its REST API: a board as a project's tracker, a card as a
 * ticket.
 *
 * How a card maps onto a ticket:
 * - **key**: its number on the board, `#142` (in every card's link, after the
 *   short link). A card on another board, reached through an attachment, is
 *   named by its short link instead, which is the same everywhere.
 * - **status**: the list it is in. Where it stands (`phase`) is read off the
 *   list's name, since Trello has no categories: Done, Doing, else to do.
 *   Moving it is moving it to another list.
 * - **assignee**: its members, by name. **labels**: by name, or colour when
 *   unnamed. **description**: already Markdown.
 * - **checklists**: as they are; an item that is a card's link is that card.
 * - **links**: attached cards. **webLinks**: other attached links, where a
 *   pull request is attached on Open PR. Uploaded files are not read here.
 * - no priority, no type, no parent, no sub-tickets: absent, not empty rows.
 *
 * The key and token go in the `Authorization` header Trello documents, never
 * in the URL, so they are not in a log line or a proxy's history.
 */

export interface TrelloBoard {
  /** Where the account is kept: `https://trello.com`, or a stand-in's origin. */
  site: string
  /** The API's origin: `https://api.trello.com`, or the stand-in's own. */
  api: string
  /** The board as its link names it: a short link or an id. Empty for the account alone. */
  board: string
}

/** `https://trello.com/b/AbCd1234/web` → the board; a bare short link or id is taken as is. */
export function boardFrom(text: string): TrelloBoard | null {
  const t = text.trim()
  if (!t) return null
  if (/^[A-Za-z0-9]{8}$|^[a-f0-9]{24}$/.test(t)) return { site: TRELLO, api: TRELLO_API, board: t }
  let u: URL
  try {
    u = new URL(/^https?:\/\//i.test(t) ? t : 'https://' + t)
  } catch {
    return null
  }
  const m = /\/b\/([A-Za-z0-9]+)/.exec(u.pathname)
  if (!m) return null
  const real = /(^|\.)trello\.com$/i.test(u.hostname)
  return { site: real ? TRELLO : u.origin, api: real ? TRELLO_API : u.origin, board: m[1]! }
}

export const TRELLO = 'https://trello.com'
const TRELLO_API = 'https://api.trello.com'

const CARD_FIELDS = 'name,desc,idList,idBoard,idShort,shortLink,url,due,dueComplete,closed,labels,idMembers,dateLastActivity'
const COMMENTS = 5

function host(at: TrelloBoard): string {
  return at.site.replace(/^https?:\/\//, '')
}

async function call(at: TrelloBoard, cred: TrackerCredential, method: string, path: string, body?: unknown): Promise<any> {
  let res: Response
  try {
    res = await fetch(at.api + path, {
      method,
      headers: {
        Authorization: 'OAuth oauth_consumer_key="' + (cred.key ?? '') + '", oauth_token="' + cred.token + '"',
        Accept: 'application/json',
        'User-Agent': 'cockpit',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    })
  } catch (e) {
    throw unreachable('Trello', host(at), e as Error)
  }
  const text = await res.text()
  let data: any = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null
  }
  if (res.ok) return data
  const said = (typeof data?.message === 'string' ? data.message : text).trim().slice(0, 200)
  if (res.status === 401) {
    const line = /invalid key/i.test(said)
      ? 'Trello does not know this API key. Connect again with the key the token was made for.'
      : 'Connect again with a current Trello token' + (cred.email ? ' for ' + cred.email : '') + '.'
    throw new TrackerError('Trello refused the token. ' + line, 401, { kind: 'auth', line })
  }
  if (res.status === 403) throw new TrackerError((cred.email || 'This account') + ' may not read this on Trello.', 403)
  throw new TrackerError('Trello: ' + (said || 'answered ' + res.status), res.status)
}

/** Who the token answers to: the check before a credential is kept. */
export async function whoAmI(at: TrelloBoard, cred: TrackerCredential): Promise<{ email: string; name: string; id: string }> {
  const me = await call(at, cred, 'GET', '/1/members/me?fields=username,fullName')
  const id = String(me?.id ?? '')
  if (id) meIds.set(cred.token, id)
  return { email: String(me?.username ?? ''), name: String(me?.fullName ?? me?.username ?? ''), id }
}

const meIds = new Map<string, string>()

/** The open boards an account can see, for the Tickets picker. `site` is where the account is kept. */
export async function boardsOf(site: string, cred: TrackerCredential): Promise<{ name: string; url: string }[]> {
  const at: TrelloBoard = { site, api: site === TRELLO ? TRELLO_API : site, board: '' }
  const raw = await call(at, cred, 'GET', '/1/members/me/boards?filter=open&fields=name,url,shortLink')
  return (Array.isArray(raw) ? raw : [])
    .map((b: any) => ({ name: String(b?.name ?? '').trim(), url: String(b?.url ?? '') || (b?.shortLink ? site + '/b/' + b.shortLink : '') }))
    .filter((b) => b.name && b.url)
}

// ── the board: its lists and members, read once in a while ─────────────────

interface BoardInfo {
  id: string
  name: string
  lists: { id: string; name: string }[]
  members: Map<string, string>
}

const boards = new Map<string, { at: number; info: BoardInfo }>()
const BOARD_MS = 5 * 60_000

export async function board(at: TrelloBoard, cred: TrackerCredential, fresh = false): Promise<BoardInfo> {
  const k = at.api + '|' + at.board + '|' + cred.email
  const hit = boards.get(k)
  if (hit && !fresh && Date.now() - hit.at < BOARD_MS) return hit.info
  let raw: any
  try {
    raw = await call(
      at,
      cred,
      'GET',
      '/1/boards/' + encodeURIComponent(at.board) + '?fields=name,url,shortLink&lists=open&list_fields=name,pos&members=all&member_fields=fullName,username',
    )
  } catch (e) {
    if (e instanceof TrackerError && (e.status === 404 || e.status === 400)) {
      throw new TrackerError('No board ' + at.board + ' on Trello, or this account cannot see it.', e.status, {
        kind: 'access',
        line: 'No board ' + at.board + ' on Trello, or this account cannot see it.',
      })
    }
    throw e
  }
  const lists = ((raw?.lists ?? []) as any[])
    .slice()
    .sort((a, b) => (Number(a.pos) || 0) - (Number(b.pos) || 0))
    .map((l) => ({ id: String(l.id), name: String(l.name ?? '') }))
  const members = new Map<string, string>(((raw?.members ?? []) as any[]).map((m) => [String(m.id), String(m.fullName || m.username || '')]))
  const info = { id: String(raw?.id ?? ''), name: String(raw?.name ?? ''), lists, members }
  boards.set(k, { at: Date.now(), info })
  return info
}

/** Where a list stands, by its name: Trello has no status categories. */
export function phaseOf(list: string): TicketPhase {
  return phaseOfStatus(list, 'trello')
}

function keyOf(info: BoardInfo, card: any): string {
  return card?.idBoard === info.id && card?.idShort != null ? '#' + card.idShort : String(card?.shortLink ?? card?.id ?? '')
}

function summary(info: BoardInfo, card: any): TicketSummary {
  const status = String(card?.list?.name ?? info.lists.find((l) => l.id === card?.idList)?.name ?? '')
  const names = ((card?.members as any[] | undefined)?.map((m) => String(m.fullName || m.username || '')) ??
    ((card?.idMembers ?? []) as string[]).map((id) => info.members.get(id) ?? '')).filter(Boolean)
  return {
    key: keyOf(info, card),
    title: String(card?.name ?? ''),
    status,
    phase: card?.closed ? 'done' : phaseOf(status),
    type: '',
    assignee: names.length ? names.join(', ') : null,
    url: String(card?.url ?? ''),
  }
}

/**
 * The card's own id for a key: `#142` is asked of the board; a short link
 * already is one, as far as `/1/cards/` is concerned. Null when no such card.
 */
async function cardId(at: TrelloBoard, cred: TrackerCredential, info: BoardInfo, key: string): Promise<string | null> {
  const n = /^#(\d+)$/.exec(key)
  if (!n) return key
  try {
    const c = await call(at, cred, 'GET', '/1/boards/' + info.id + '/cards/' + n[1] + '?fields=id')
    return c?.id ? String(c.id) : null
  } catch (e) {
    if (e instanceof TrackerError && (e.status === 404 || e.status === 400)) return null
    throw e
  }
}

export async function get(at: TrelloBoard, cred: TrackerCredential, key: string): Promise<TicketDetail | null> {
  const info = await board(at, cred)
  const id = await cardId(at, cred, info, key)
  if (!id) return null
  let card: any
  try {
    card = await call(
      at,
      cred,
      'GET',
      '/1/cards/' + encodeURIComponent(id) +
        '?fields=' + CARD_FIELDS +
        '&list=true&list_fields=name&members=true&member_fields=fullName,username' +
        '&checklists=all&checklist_fields=name,pos&attachments=true&attachment_fields=name,url,isUpload,date',
    )
  } catch (e) {
    if (e instanceof TrackerError && (e.status === 404 || e.status === 400)) return null
    throw e
  }
  const actions: any[] = await call(at, cred, 'GET', '/1/cards/' + encodeURIComponent(card.id) + '/actions?filter=commentCard&limit=' + COMMENTS).catch(
    () => [],
  )

  const attachments = ((card.attachments ?? []) as any[]).filter((a) => !a.isUpload && typeof a.url === 'string')
  const checklists = ((card.checklists ?? []) as any[]).slice().sort((a, b) => (Number(a.pos) || 0) - (Number(b.pos) || 0))
  // The cards it points at, read together: an attachment, or a checklist item
  // that is nothing but a card's link.
  const wanted = new Set<string>()
  for (const a of attachments) {
    const s = trelloLink(a.url)
    if (s && s !== card.shortLink) wanted.add(s)
  }
  for (const cl of checklists) for (const i of cl.checkItems ?? []) {
    const s = trelloLink(String(i.name ?? ''))
    if (s) wanted.add(s)
  }
  const others = await cards(at, cred, info, [...wanted])

  const links: TicketLink[] = []
  const webLinks: { title: string; url: string }[] = []
  for (const a of attachments) {
    const s = trelloLink(a.url)
    if (s && s === card.shortLink) continue
    const other = s ? others.get(s) : null
    if (other) links.push({ ...other, relation: 'attached' })
    else webLinks.push({ title: String(a.name && a.name !== a.url ? a.name : a.url), url: String(a.url) })
  }

  const lists: TicketChecklist[] = checklists.map((cl) => ({
    name: String(cl.name ?? 'Checklist'),
    items: ((cl.checkItems ?? []) as any[])
      .slice()
      .sort((a, b) => (Number(a.pos) || 0) - (Number(b.pos) || 0))
      .map((i) => {
        const s = trelloLink(String(i.name ?? ''))
        const ticket = s ? others.get(s) : undefined
        return { text: ticket?.title ?? String(i.name ?? ''), done: i.state === 'complete', ...(ticket ? { ticket } : {}) }
      }),
  }))

  return {
    ...summary(info, card),
    priority: null,
    labels: ((card.labels ?? []) as any[]).map((l) => String(l.name || l.color || '')).filter(Boolean),
    description: String(card.desc ?? '').trim(),
    parent: null,
    subtasks: [],
    links,
    comments: actions.map((a) => ({
      author: String(a.memberCreator?.fullName || a.memberCreator?.username || 'someone'),
      at: Date.parse(a.date) || 0,
      body: String(a.data?.text ?? ''),
    })),
    due: card.due ? { at: Date.parse(card.due) || 0, done: !!card.dueComplete } : null,
    checklists: lists,
    webLinks,
  }
}

/** Several cards by short link, ten to a request as Trello's batch allows. A card not found is left out. */
async function cards(at: TrelloBoard, cred: TrackerCredential, info: BoardInfo, shortLinks: string[]): Promise<Map<string, TicketSummary>> {
  const out = new Map<string, TicketSummary>()
  for (let i = 0; i < shortLinks.length; i += 10) {
    const part = shortLinks.slice(i, i + 10)
    const routes = part.map((s) => encodeURIComponent('/cards/' + s + '?list=true'))
    const r: any[] = await call(at, cred, 'GET', '/1/batch?urls=' + routes.join(',')).catch(() => [])
    r.forEach((x, j) => {
      const c = x?.['200']
      if (c?.id) out.set(part[j]!, summary(info, c))
    })
  }
  return out
}

/**
 * Your open cards when `q` is empty, then the board's other open ones, by
 * latest activity; a card's number or link goes to that card; anything else
 * is Trello's own search on this board, by word prefix.
 */
export async function search(at: TrelloBoard, cred: TrackerCredential, q: string): Promise<TicketSummary[]> {
  const info = await board(at, cred)
  const typed = q.trim()
  if (!typed) {
    const me = meIds.get(cred.token) ?? (await whoAmI(at, cred)).id
    const raw: any[] = await call(at, cred, 'GET', '/1/boards/' + info.id + '/cards/open?fields=' + CARD_FIELDS)
    const open = (raw ?? []).filter((c) => summary(info, c).phase !== 'done')
    const when = (c: any) => Date.parse(c.dateLastActivity) || 0
    const mine = (c: any) => (((c.idMembers ?? []) as string[]).includes(me) ? 1 : 0)
    return open
      .sort((a, b) => mine(b) - mine(a) || when(b) - when(a))
      .slice(0, 50)
      .map((c) => summary(info, c))
  }
  const ref = parseTicketRef(typed, 'trello')
  // Trello's search answers nothing under three letters: `Ma` is matched here,
  // on the board's open cards, a word that starts with it first.
  if (!ref && typed.length < 3) {
    const raw: any[] = await call(at, cred, 'GET', '/1/boards/' + info.id + '/cards/open?fields=' + CARD_FIELDS)
    const t = typed.toLowerCase()
    const starts = (c: any) => (String(c.name ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).some((w) => w.startsWith(t)) ? 1 : 0)
    const when = (c: any) => Date.parse(c.dateLastActivity) || 0
    return (raw ?? [])
      .filter((c) => String(c.name ?? '').toLowerCase().includes(t))
      .sort((a, b) => starts(b) - starts(a) || when(b) - when(a))
      .slice(0, 50)
      .map((c) => summary(info, c))
  }
  const [one, found] = await Promise.all([
    ref ? get(at, cred, ref).catch(() => null) : Promise.resolve(null),
    call(
      at,
      cred,
      'GET',
      '/1/search?query=' + encodeURIComponent(typed) + '&idBoards=' + info.id + '&modelTypes=cards&card_fields=' + CARD_FIELDS + '&cards_limit=50&partial=true',
    ).then((r) => ((r?.cards ?? []) as any[]).map((c) => summary(info, c))),
  ])
  const head: TicketSummary[] = one ? [{ key: one.key, title: one.title, status: one.status, phase: one.phase, type: one.type, assignee: one.assignee, url: one.url }] : []
  return [...head, ...found.filter((t) => !head.some((h) => h.key === t.key))]
}

// ── writing back: a list, and a link ────────────────────────────────────────

/** The list it is in, and every other open list of its board, each a move. */
export async function transitions(
  at: TrelloBoard,
  cred: TrackerCredential,
  key: string,
): Promise<{ status: string; phase: TicketPhase; moves: Transition[] }> {
  const info = await board(at, cred, true)
  const id = await cardId(at, cred, info, key)
  if (!id) throw new TrackerError('No ticket ' + key + ' on Trello.', 404)
  const c = await call(at, cred, 'GET', '/1/cards/' + encodeURIComponent(id) + '?fields=idList,closed')
  const now = info.lists.find((l) => l.id === c?.idList)?.name ?? ''
  return {
    status: now,
    phase: c?.closed ? 'done' : phaseOf(now),
    moves: info.lists.filter((l) => l.id !== c?.idList).map((l) => ({ id: l.id, name: l.name, to: l.name, phase: phaseOf(l.name) })),
  }
}

/** To the top of the list, where a card just moved there is looked for. */
export async function transition(at: TrelloBoard, cred: TrackerCredential, key: string, listId: string): Promise<void> {
  const info = await board(at, cred)
  const id = await cardId(at, cred, info, key)
  if (!id) throw new TrackerError('No ticket ' + key + ' on Trello.', 404)
  await call(at, cred, 'PUT', '/1/cards/' + encodeURIComponent(id), { idList: listId, pos: 'top' })
}

/** Attached as a link, once: a second Open PR on the same pull request adds nothing. */
export async function link(at: TrelloBoard, cred: TrackerCredential, key: string, url: string, title: string): Promise<void> {
  const info = await board(at, cred)
  const id = await cardId(at, cred, info, key)
  if (!id) throw new TrackerError('No ticket ' + key + ' on Trello.', 404)
  const path = '/1/cards/' + encodeURIComponent(id) + '/attachments'
  const had: any[] = await call(at, cred, 'GET', path + '?fields=url').catch(() => [])
  if ((had ?? []).some((a) => a?.url === url)) return
  await call(at, cred, 'POST', path, { url, name: title })
}
