import { reactive } from 'vue'
import { hostDictation, state, toast } from './store.js'

/**
 * Dictation: what you say, written at the caret while you say it.
 *
 * The host holds the key and the connection (electron/dictation.cjs); this is
 * the microphone, the words this project uses, and the text in the box. One at
 * a time for the whole window: there is one microphone.
 */

export interface DictationEvent {
  id: string
  kind: 'text' | 'done' | 'error'
  text?: string
  message?: string
}

export interface DictationStatus {
  hasKey: boolean
  languages: string[]
  /** One per line: `Cashplannr`, or `cash planner = Cashplannr`. */
  words: string
}

export const dictation = reactive({
  /** The box it writes in, by its draft key; null when the microphone is off. */
  key: null as string | null,
  /** `starting` until the first sound arrives: a word said before that is lost. */
  phase: 'off' as 'off' | 'starting' | 'listening' | 'finishing',
  /** How loud it hears you, 0 to 1. A button that moves without sound would lie. */
  level: 0,
  /** The last words written: in which box, where the caret belongs after them, and a count to watch. */
  wrote: { key: '', caret: 0, n: 0 },
})

/** Silence this long is a microphone somebody forgot, and it is paid by the minute. */
const FORGOTTEN_MS = 60_000

interface Run {
  id: string
  key: string
  /** The draft on either side of the words. */
  before: string
  after: string
  /** The draft as this last left it: anything else means somebody typed. */
  wrote: string
  /** What was in the box before, for Escape. */
  original: string
  /** Letters already settled in `before` because the draft was edited mid-sentence. */
  settled: number
  heard: string
  fixes: [RegExp, string][]
  mic: { stop: () => Promise<void> } | null
  quiet: ReturnType<typeof setTimeout> | null
  /** Asked to stop; the microphone may not have been open yet. */
  stopped: boolean
  finished: Promise<void>
  finish: () => void
}
let run: Run | null = null

/* ── the words ───────────────────────────────────────────────────────── */

/** `cash planner, cache planner = Cashplannr` → what to listen for, and what to put right. */
export function parseWords(words: string): { terms: string[]; fixes: [RegExp, string][] } {
  const terms: string[] = []
  const fixes: [RegExp, string][] = []
  for (const line of words.split('\n')) {
    const at = line.lastIndexOf('=')
    const term = line.slice(at + 1).trim()
    if (!term) continue
    terms.push(term)
    if (at < 0) continue
    for (const wrong of line.slice(0, at).split(',')) {
      const w = wrong.trim()
      if (!w) continue
      const body = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[\\s-]+')
      // Whole words only, accents included, which `\b` does not know.
      fixes.push([new RegExp('(?<![\\p{L}\\p{N}_])' + body + '(?![\\p{L}\\p{N}_])', 'giu'), term])
    }
  }
  return { terms, fixes }
}

export function applyFixes(text: string, fixes: [RegExp, string][]): string {
  return fixes.reduce((t, [re, to]) => t.replace(re, () => to), text)
}

/** Your own words first, then the names around this conversation. OpenAI takes hints, not a dictionary. */
export function vocabulary(terms: string[], projectId: string | null): string[] {
  const here = state.workspaces.filter((w) => w.projectId === projectId)
  const all = [
    ...terms,
    ...state.projects.map((p) => p.name),
    ...here.map((w) => w.repoName),
    ...state.topics.filter((t) => t.projectId === projectId).map((t) => t.name),
    ...here.map((w) => w.git?.branch ?? ''),
    'Cockpit', 'worktree', 'commit', 'push', 'merge', 'rebase', 'pull request',
  ]
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of all) {
    const t = raw.replace(/[<>\r\n]+/g, ' ').trim()
    if (t.length < 2 || t.length > 60 || seen.has(t.toLowerCase())) continue
    seen.add(t.toLowerCase())
    out.push(t)
  }
  return out.slice(0, 100)
}

/* ── the microphone ──────────────────────────────────────────────────── */

async function openMic(onPcm: (pcm: ArrayBuffer, level: number) => void): Promise<{ stop: () => Promise<void> }> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  })
  const ctx = new AudioContext({ sampleRate: 24000 })
  const close = () => {
    for (const t of stream.getTracks()) t.stop()
    void ctx.close()
  }
  try {
    await ctx.audioWorklet.addModule(new URL('dictation-worklet.js', document.baseURI).href)
  } catch (e) {
    close()
    throw e
  }
  const node = new AudioWorkletNode(ctx, 'pcm', { numberOfOutputs: 0 })
  let flushed = () => {}
  node.port.onmessage = (e: MessageEvent<{ pcm?: ArrayBuffer; level?: number; done?: boolean }>) => {
    if (e.data.pcm) onPcm(e.data.pcm, e.data.level ?? 0)
    if (e.data.done) flushed()
  }
  ctx.createMediaStreamSource(stream).connect(node)
  return {
    // The part-filled last block goes out before the microphone closes.
    stop: async () => {
      await new Promise<void>((done) => {
        flushed = done
        setTimeout(done, 300)
        node.port.postMessage('flush')
      })
      close()
    },
  }
}

/* ── the text in the box ─────────────────────────────────────────────── */

function write(r: Run, raw: string): void {
  const now = state.drafts[r.key] ?? ''
  if (now !== r.wrote) {
    // Typed in while speaking: what is there is theirs now, and the next words
    // go after it.
    r.settled = r.heard.length
    r.before = now
    r.after = ''
  }
  r.heard = raw
  const text = applyFixes(raw.slice(r.settled), r.fixes).trim()
  const lead = text && r.before && !/\s$/.test(r.before) ? ' ' : ''
  const tail = text && r.after && !/^\s/.test(r.after) ? ' ' : ''
  r.wrote = r.before + lead + text + tail + r.after
  state.drafts[r.key] = r.wrote
  dictation.wrote = { key: r.key, caret: (r.before + lead + text + tail).length, n: dictation.wrote.n + 1 }
}

function over(r: Run): void {
  if (run === r) {
    run = null
    dictation.key = null
    dictation.phase = 'off'
    dictation.level = 0
  }
  if (r.quiet) clearTimeout(r.quiet)
  const mic = r.mic
  r.mic = null
  void mic?.stop()
  r.finish()
}

function listenForSilence(r: Run): void {
  if (r.quiet) clearTimeout(r.quiet)
  r.quiet = setTimeout(() => void stopDictation(), FORGOTTEN_MS)
}

hostDictation?.onEvent((e) => {
  const r = run
  if (!r || e.id !== r.id) return
  // After an edit mid-sentence the final text no longer lines up with what
  // was settled, so the words already streamed stand.
  const lined = !r.settled || e.kind === 'text'
  if (e.text && lined && e.text !== r.heard) {
    write(r, e.text)
    if (dictation.phase !== 'finishing') listenForSilence(r)
  }
  if (e.kind === 'error') toast('error', 'Dictation stopped', { lines: [e.message ?? ''] })
  if (e.kind !== 'text') over(r)
})

/* ── start, stop, take back ──────────────────────────────────────────── */

export async function startDictation(at: { key: string; from: number; to: number; projectId: string | null }): Promise<void> {
  const host = hostDictation
  if (!host) return
  if (run) await stopDictation()
  if (run) return
  const draft = state.drafts[at.key] ?? ''
  let finish = () => {}
  const finished = new Promise<void>((done) => (finish = done))
  const r: Run = {
    id: crypto.randomUUID(), key: at.key, before: draft.slice(0, at.from), after: draft.slice(at.to), wrote: draft,
    original: draft, settled: 0, heard: '', fixes: [], mic: null, quiet: null, stopped: false, finished, finish,
  }
  run = r
  dictation.key = at.key
  dictation.phase = 'starting'
  /** Sound from before the connection was asked for; null once it goes straight out. */
  let early: ArrayBuffer[] | null = []
  let mic: Run['mic'] = null
  try {
    const st = await host.status()
    if (!st.hasKey) {
      over(r)
      state.settingsSection = 'dictation'
      state.settingsOpen = true
      return
    }
    const { terms, fixes } = parseWords(st.words)
    r.fixes = fixes
    // Both at once: each takes a moment, and the person is about to speak.
    const opening = openMic((pcm, level) => {
      if (early) early.push(pcm)
      else host.audio(r.id, pcm)
      if (run !== r) return
      if (dictation.phase === 'starting') dictation.phase = 'listening'
      if (dictation.phase === 'listening') dictation.level = Math.min(1, level * 6)
    })
    const [opened, started] = await Promise.allSettled([opening, host.start({ id: r.id, keywords: vocabulary(terms, at.projectId) })])
    if (opened.status === 'fulfilled') mic = opened.value
    if (started.status === 'rejected') throw started.reason
    // Its reason first: macOS refusing the microphone fails both, and only this one says so.
    if (!started.value.ok) throw new Error(started.value.error)
    if (opened.status === 'rejected') throw opened.reason
    for (const pcm of early) host.audio(r.id, pcm)
    early = null
    // Stopped or taken back before it had begun.
    if (run !== r || r.stopped) {
      host.cancel(r.id)
      void mic?.stop()
      over(r)
      return
    }
    r.mic = mic
    listenForSilence(r)
  } catch (e) {
    host.cancel(r.id)
    void mic?.stop()
    if (run !== r) return
    over(r)
    const none = e instanceof DOMException && e.name === 'NotFoundError'
    toast('error', 'Dictation did not start', { lines: [none ? 'No microphone found' : e instanceof Error ? e.message : String(e)] })
  }
}

/** Microphone off; resolves once the last words are written. */
export async function stopDictation(): Promise<void> {
  const r = run
  if (!r) return
  if (dictation.phase !== 'finishing') {
    r.stopped = true
    dictation.phase = 'finishing'
    dictation.level = 0
    if (r.quiet) clearTimeout(r.quiet)
    // Not open yet: `startDictation` sees the phase and lets go by itself.
    if (r.mic) {
      const mic = r.mic
      r.mic = null
      await mic.stop()
      hostDictation?.stop(r.id)
    }
  }
  await r.finished
}

/** Escape: the box as it was, unless it was edited since. */
export function cancelDictation(): void {
  const r = run
  if (!r) return
  hostDictation?.cancel(r.id)
  if ((state.drafts[r.key] ?? '') === r.wrote) {
    state.drafts[r.key] = r.original
    dictation.wrote = { key: r.key, caret: r.before.length, n: dictation.wrote.n + 1 }
  }
  over(r)
}
