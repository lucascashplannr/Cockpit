import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import type { Attachment, AttachmentInput, QuoteSource } from '@cockpit/shared'
import { newId, splitPrompt } from '@cockpit/shared'
import { COCKPIT_HOME, ensureHome } from './config.js'
import { findShot } from './browser.js'

/**
 * What the person put into the box beside the prompt.
 *
 * Two problems, and they have different answers:
 *
 *   - **An image has to be seen.** A path to a screenshot costs the engine a
 *     tool call and one round of latency before it knows what it is looking
 *     at, and costs nothing at all when the tool set has been narrowed. The
 *     four formats the API takes inline go into the message as image blocks.
 *   - **Everything else has to be *findable*.** A log, a CSV, a PDF: the
 *     engine reads those perfectly well from disk, and disk is also the only
 *     form that survives the turn. Three turns later, after a resume or a
 *     compaction, "the file you attached" is a path or it is nothing.
 *
 * So every attachment is written down, and images are *additionally* inlined.
 * The bytes live under the cockpit's own home rather than in the repository:
 * dropping a screenshot into a conversation must not put an untracked file in
 * front of the person the next time they look at their diff.
 */

/** One directory, handed to every engine as a readable one at launch. */
export function attachmentsRoot(): string {
  ensureHome()
  const dir = join(COCKPIT_HOME, 'attachments')
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * What the engine can be shown rather than told about. Exactly the four the
 * API accepts — anything else is a file, however much it looks like a picture
 * in Finder.
 */
const INLINE_IMAGE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

/**
 * Ceilings, so a mis-drop cannot wedge a conversation.
 *
 * Refused rather than truncated: half a file read as a whole one is worse than
 * no file, and the window can say which one was too big while the prompt is
 * still on screen.
 */
const MAX_BYTES = 24 * 1024 * 1024
const MAX_TOTAL = 48 * 1024 * 1024
const MAX_COUNT = 12

/** A name that is safe on disk and still recognisable as what was dropped. */
function fileSafe(name: string): string {
  const clean = name
    .normalize('NFC')
    .replace(/[/\\:*?"<>|\x00-\x1f]/g, '-')
    .replace(/^[.\-]+/, '')
    .slice(0, 80)
    .trim()
  return clean || 'attachment'
}

export class AttachmentError extends Error {}

/**
 * The bytes onto disk, once, under the conversation they belong to.
 *
 * Per conversation and not per turn: a thread that comes back to the same
 * screenshot on turn six should find it where turn one left it, and a
 * directory per turn would be a hundred directories holding one file each.
 */
export function saveAttachments(sessionId: string, inputs: AttachmentInput[]): Attachment[] {
  if (!inputs.length) return []
  if (inputs.length > MAX_COUNT) {
    throw new AttachmentError('too many files at once — ' + MAX_COUNT + ' is the limit')
  }
  const dir = join(attachmentsRoot(), sessionId)
  mkdirSync(dir, { recursive: true })

  const out: Attachment[] = []
  let total = 0
  for (const a of inputs) {
    const bytes = Buffer.from(a.data, 'base64')
    total += bytes.length
    if (bytes.length > MAX_BYTES) {
      throw new AttachmentError(a.name + ' is too big — ' + mb(MAX_BYTES) + ' is the limit')
    }
    if (total > MAX_TOTAL) {
      throw new AttachmentError('those files come to more than ' + mb(MAX_TOTAL) + ' together')
    }
    const id = newId('att_')
    const path = join(dir, id + '-' + fileSafe(a.name))
    writeFileSync(path, bytes)
    // A picked element's picture, copied beside it: the browser's screenshots
    // are pruned after a month, the conversation's attachments are not.
    let shot: string | undefined
    if (a.pasted && a.quoted === 'element' && typeof a.shot === 'string') {
      const from = findShot(a.shot)
      if (from) {
        shot = join(dir, id + '-' + fileSafe(a.handle || 'element') + (from.endsWith('.jpg') ? '.jpg' : '.png'))
        try {
          copyFileSync(from, shot)
        } catch {
          shot = undefined
        }
      }
    }
    out.push({
      id,
      name: a.name,
      mediaType: a.mediaType || 'application/octet-stream',
      path,
      handle: a.handle,
      bytes: bytes.length,
      image: !a.pasted && INLINE_IMAGE.has(a.mediaType),
      ...(a.pasted ? { pasted: true } : {}),
      // Checked rather than passed through: it ends up inside the message the
      // engine reads, and it arrives from whoever is on the socket.
      ...(a.pasted && a.quoted && a.quoted in QUOTED_FROM ? { quoted: a.quoted } : {}),
      ...(shot ? { shot } : {}),
    })
  }
  return out
}

/** An element's picture, shown to the engine right after what is said about it. */
function shotOf(file: Attachment): Attachment | null {
  if (file.quoted !== 'element' || !file.shot) return null
  if (!existsSync(file.shot)) return null
  return { ...file, path: file.shot, mediaType: file.shot.endsWith('.jpg') ? 'image/jpeg' : 'image/png', image: true, pasted: false }
}

function mb(n: number): string {
  return Math.round(n / (1024 * 1024)) + ' MB'
}

/* ── the turn, in the order it was written ─────────────────────────────── */

/**
 * One piece of the message the engine receives.
 *
 * A turn is a sequence of these rather than a string plus a bag of files,
 * because that is the only shape in which "this screenshot, at this point"
 * survives the trip. The API's content is an ordered array; so is this.
 */
export type TurnSegment =
  | { kind: 'text'; text: string }
  | { kind: 'file'; file: Attachment }

/**
 * The whole turn, anchors resolved, ready for an engine to encode.
 *
 * `preamble` goes in front and is never scanned: it is the topic memory, it
 * was not typed into the box, and a `#` inside it names nothing.
 */
export function turnSegments(
  preamble: string,
  prompt: string,
  files: Attachment[],
): TurnSegment[] {
  const byHandle = new Map(files.filter((f) => f.handle).map((f) => [f.handle, f]))
  const out: TurnSegment[] = []
  const text = (t: string): void => {
    if (!t) return
    const last = out[out.length - 1]
    if (last?.kind === 'text') last.text += t
    else out.push({ kind: 'text', text: t })
  }

  text(preamble)
  const placed = new Set<string>()
  for (const part of splitPrompt(prompt, byHandle.keys())) {
    if (part.kind === 'text') {
      text(part.text)
      continue
    }
    const file = byHandle.get(part.handle)!
    // Named again further on: one picture or file, pointed at twice. It goes
    // once, where it was first named; after that only its name, like a word.
    if (placed.has(file.id)) {
      text(' [' + file.name + ', the same one as above] ')
      continue
    }
    placed.add(file.id)
    // Folded text goes back where its tag stands. It was only folded so the
    // box stayed legible; to the engine it is part of the sentence.
    if (file.pasted) {
      text('\n' + pastedBlock(file) + '\n')
      const pic = shotOf(file)
      if (pic) out.push({ kind: 'file', file: pic })
      continue
    }
    // Named in the text as well as placed, and always with its path: the
    // engine needs a word for it in its own answer — "the second screenshot"
    // is a guess, `shot-2.png` is not — and it needs somewhere to look on a
    // later turn, when the picture is no longer in the context. The note is
    // what stops it spending a `Read` on something already in front of it.
    text(
      ' [' + file.name + ' — `' + file.path + '`' +
        (file.image ? ', shown here' : '') + '] ',
    )
    out.push({ kind: 'file', file })
  }

  // Everything nobody pointed at: about the message as a whole, which is what
  // an attachment usually is. Said in those words, so a file at the bottom is
  // not read as belonging to the last sentence above it — and then inlined
  // like any other, because unplaced is not unimportant.
  const rest = files.filter((f) => !placed.has(f.id))
  const loose = rest.filter((f) => !f.pasted)
  text(suffixFor(loose, placed.size > 0))
  for (const file of rest) {
    if (!file.pasted) continue
    text('\n\n' + pastedBlock(file) + '\n')
    const pic = shotOf(file)
    if (pic) out.push({ kind: 'file', file: pic })
  }
  for (const file of loose) out.push({ kind: 'file', file })
  return out
}

/** Whose words a reference points at, in the words the engine is told. */
const QUOTED_FROM: Record<QuoteSource, string> = {
  agent: 'your earlier answer in this conversation',
  user: "the user's earlier message in this conversation",
  thread: 'earlier in this conversation',
  conversation: 'another conversation in this project',
  terminal: "the user's terminal",
  ticket: "the project's tracker",
  element: "the page in the user's Browser tool",
  devtools: "the Browser tool's devtools",
}

/**
 * Pasted text, fenced so where it starts and stops is never a guess.
 *
 * Read back off disk rather than carried on the attachment: the core wrote it
 * a moment ago, and the disk copy is the one a later turn will point at. The
 * path is named in the fence for the same reason — "the log I pasted" three
 * turns on, after a compaction, is a path or it is nothing.
 */
function pastedBlock(file: Attachment): string {
  let body: string
  try {
    body = readFileSync(file.path, 'utf8')
  } catch {
    return '[pasted text, no longer readable — `' + file.path + '`]'
  }
  body = body.replace(/\n$/, '')
  // A reference is not something to read for the first time: it is the part of
  // what was already said that the sentence around it is about. So it says
  // whose words they are, and carries no path — the passage is in the
  // conversation already, which is the one place it cannot be lost from.
  // Another conversation, tagged: neither of the two above. It is new to this
  // engine, so it keeps its path like a paste — and it is a summary, which has
  // to be said, or what it leaves out reads as what did not happen.
  if (file.quoted === 'conversation') {
    return (
      '<conversation-summary name="' + file.handle + '" title="' + attr(file.name) +
      '" path="' + file.path + '">\n' +
      'The user tagged another conversation from this project. This is a summary of it, ' +
      'not its transcript: take it as context for what is asked here.\n\n' +
      body +
      '\n</conversation-summary>'
    )
  }
  // A command run in the Terminal from one of this conversation's code cards:
  // new to the engine — it could not watch it run — so it keeps its path, and
  // says what it is, or a log reads as something the user wrote.
  if (file.quoted === 'terminal') {
    return (
      '<terminal-output name="' + file.handle + '" path="' + file.path + '">\n' +
      'The user ran this in their terminal, from a command you gave: the command, ' +
      'what it printed, and its exit status.\n\n' +
      body +
      '\n</terminal-output>'
    )
  }
  // A ticket pointed at with `@`: read from the tracker when it was picked,
  // as `ticket_read` answers. New to the engine, so it keeps its path.
  if (file.quoted === 'ticket') {
    return (
      '<ticket key="' + attr(file.name) + '" name="' + file.handle + '" path="' + file.path + '">\n' +
      'The user pointed at this ticket from the project\'s tracker, as it was when they wrote this. ' +
      '`ticket_read` reads it again as it is now.\n\n' +
      body +
      '\n</ticket>'
    )
  }
  // An element the user pointed at in the Browser tool: the same page the
  // browser_* tools drive. Its picture follows as an image.
  if (file.quoted === 'element') {
    return (
      '<picked-element name="' + file.handle + '" label="' + attr(file.name) + '">\n' +
      'The user pointed at this element in Cockpit\'s Browser tool, on the page your browser_* tools drive' +
      (file.shot ? '; its picture follows' : '') + '. Act on it with ref "css=<its selector>".\n\n' +
      body +
      '\n</picked-element>'
    )
  }
  // A console line or a request from the Browser tool's devtools.
  if (file.quoted === 'devtools') {
    return (
      '<browser-devtools name="' + file.handle + '" label="' + attr(file.name) + '">\n' +
      'The user referred to this from the Browser tool\'s devtools, on the page your browser_* tools drive ' +
      '(browser_console and browser_network read the same).\n\n' +
      body +
      '\n</browser-devtools>'
    )
  }
  if (file.quoted) {
    return (
      '<quoted-text name="' + file.handle + '" from="' + QUOTED_FROM[file.quoted] + '">\n' +
      body +
      '\n</quoted-text>'
    )
  }
  const lines = body.split('\n').length
  return (
    '<pasted-text name="' + file.handle + '" lines="' + lines + '" path="' + file.path + '">\n' +
    body +
    '\n</pasted-text>'
  )
}

/** A title, safe between the quotes of an attribute. */
function attr(s: string): string {
  return s.replace(/[\r\n]+/g, ' ').replace(/"/g, "'").replace(/[<>]/g, '').slice(0, 120)
}

function suffixFor(items: Attachment[], someWerePlaced: boolean): string {
  if (!items.length) return ''
  const lines = items.map((a) => {
    const where = '`' + a.path + '`'
    return a.image
      ? '- ' + a.name + ' — ' + where + ' (shown to you in this message; no need to read it again)'
      : '- ' + a.name + ' — ' + a.mediaType + ' — ' + where
  })
  const heading = someWerePlaced
    ? 'Also attached, about the message as a whole rather than any one point:'
    : 'Files attached to this message by the user:'
  return (
    '\n\n---\n' +
    heading +
    '\n' +
    lines.join('\n') +
    '\nThey are outside the repository, under the cockpit’s own directory, and are readable.\n'
  )
}

/**
 * The same turn as one string, for an engine with nowhere to put a picture.
 *
 * `codex` takes its prompt as an argument and cannot be handed an image, so it
 * gets the paths — in the right places. The ordering survives even where the
 * inlining cannot.
 */
export function flatten(segs: TurnSegment[]): string {
  // Files contribute nothing of their own: every one of them is already named,
  // with its path, in the text run beside it. An engine that cannot be handed
  // a picture still gets told exactly where each one goes.
  return segs.map((s) => (s.kind === 'text' ? s.text : '')).join('')
}

/** What a conversation's bubble says when nothing was typed beside the files. */
export function summarise(items: Attachment[]): string {
  if (!items.length) return ''
  return items.length === 1 ? items[0]!.name : items.length + ' files'
}

/** The conversation is gone; so are the screenshots that only it referred to. */
export function forgetSession(sessionId: string): void {
  rmSync(join(attachmentsRoot(), sessionId), { recursive: true, force: true })
}

/**
 * One attachment's bytes, for the window's thumbnail.
 *
 * The path is checked against the root rather than trusted: this call reads a
 * file named by whoever is on the socket, and the only files it has any
 * business reading are the ones it wrote itself.
 */
export function readAttachment(path: string): string | null {
  const root = attachmentsRoot()
  const full = resolve(path)
  if (full !== root && !full.startsWith(root + sep)) return null
  try {
    return readFileSync(full).toString('base64')
  } catch {
    return null
  }
}
