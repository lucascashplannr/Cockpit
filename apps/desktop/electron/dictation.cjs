const { ipcMain, systemPreferences } = require('electron')
const { spawn } = require('node:child_process')
const { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const WebSocket = require('ws')

/**
 * Dictation: the microphone, written down by OpenAI while you speak.
 *
 * Here and not in the core, because the core may be on a server and the
 * microphone never is. Here and not in the renderer, because the key opens an
 * account: the window sends sound and gets words back, and never sees it.
 */

const MODEL = 'gpt-live-transcribe'
/** Overridden by the tests' fake server; nothing else sets it. */
const SOCKET = process.env.COCKPIT_DICTATION_URL || 'wss://api.openai.com/v1/realtime?intent=transcription'
const SERVICE = 'Cockpit'
const ACCOUNT = 'openai:dictation'
const LANGUAGES = ['fr', 'en', 'nl', 'de', 'es', 'it', 'pt']
/** How long the last words may take to come back once the microphone is off. */
const FINISH_MS = 6000
/** A connection that takes longer than this is reported, not waited on. */
const CONNECT_MS = 10000
/** Sound kept while the connection opens: 100 ms blocks. */
const MAX_WAITING = 150

let file = ''
let keyFile = ''

/* ── the key ─────────────────────────────────────────────────────────── */

/** Read once: the keychain costs a process each time. `undefined` is not read yet. */
let cachedKey

function security(args, input) {
  return new Promise((done) => {
    const p = spawn('security', args)
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('error', (e) => done({ ok: false, out: '', err: e.message }))
    p.on('close', (code) => done({ ok: code === 0, out, err }))
    p.stdin.end(input ?? '')
  })
}

async function readKey() {
  if (cachedKey !== undefined) return cachedKey
  if (process.platform === 'darwin') {
    const r = await security(['find-generic-password', '-s', SERVICE, '-a', ACCOUNT, '-w'])
    cachedKey = (r.ok && r.out.trim()) || null
  } else {
    cachedKey = existsSync(keyFile) ? readFileSync(keyFile, 'utf8').trim() || null : null
  }
  return cachedKey
}

async function writeKey(key) {
  if (process.platform === 'darwin') {
    if (!key) await security(['delete-generic-password', '-s', SERVICE, '-a', ACCOUNT])
    else {
      // On stdin, never as an argument: `ps` shows those to everybody.
      const r = await security(['-i'], `add-generic-password -U -s "${SERVICE}" -a "${ACCOUNT}" -w "${key}"\n`)
      if (!r.ok || /error|could not/i.test(r.err)) throw new Error('The keychain refused the key')
    }
  } else if (!key) rmSync(keyFile, { force: true })
  else {
    mkdirSync(join(keyFile, '..'), { recursive: true, mode: 0o700 })
    writeFileSync(keyFile, key, { mode: 0o600 })
    chmodSync(keyFile, 0o600)
  }
  cachedKey = key || null
}

/* ── languages and words ─────────────────────────────────────────────── */

function readPrefs() {
  let p = {}
  try {
    p = JSON.parse(readFileSync(file, 'utf8')) ?? {}
  } catch {
    /* never saved: the defaults */
  }
  const languages = Array.isArray(p.languages) ? p.languages.filter((l) => LANGUAGES.includes(l)) : []
  return {
    languages: languages.length ? languages : ['fr', 'en'],
    words: typeof p.words === 'string' ? p.words : 'cash planner, cache planner = Cashplannr',
  }
}

function writePrefs(patch) {
  const next = { ...readPrefs() }
  if (Array.isArray(patch?.languages)) next.languages = patch.languages.filter((l) => LANGUAGES.includes(l))
  if (typeof patch?.words === 'string') next.words = patch.words.slice(0, 20000)
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n')
  renameSync(tmp, file)
}

async function status() {
  return { ...readPrefs(), hasKey: !!(await readKey()) }
}

/* ── one dictation at a time per window ──────────────────────────────── */

const running = new Map()

/** What OpenAI said, in words worth showing. */
function plain(message, code) {
  if (code === 401) return 'OpenAI refused the key'
  if (code === 429) return 'OpenAI refused: no credit left, or too many requests'
  return message || 'OpenAI closed the connection'
}

function open(sender, key, opts) {
  const id = String(opts.id)
  const prefs = readPrefs()
  const ws = new WebSocket(SOCKET, { headers: { Authorization: 'Bearer ' + key }, handshakeTimeout: CONNECT_MS })
  const d = { id, ws, ready: false, waiting: [], stopping: false, over: false, items: [], timer: null }
  running.set(sender.id, d)

  const say = (event) => {
    if (!sender.isDestroyed()) sender.send('dictation:event', { id, ...event })
  }
  const text = () => d.items.map((i) => i.text.trim()).filter(Boolean).join(' ')
  const end = (event) => {
    if (d.over) return
    d.over = true
    clearTimeout(d.timer)
    clearTimeout(d.connecting)
    if (running.get(sender.id) === d) running.delete(sender.id)
    ws.close()
    if (event) say(event)
  }
  const fail = (message, code) => end({ kind: 'error', message: plain(message, code), text: text() })
  const send = (m) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m))
  const commit = () => {
    send({ type: 'input_audio_buffer.commit' })
    // Better the words already on screen than a microphone that never lets go.
    d.timer = setTimeout(() => end({ kind: 'done', text: text() }), FINISH_MS)
  }

  d.audio = (pcm) => {
    if (d.over || d.stopping) return
    const m = { type: 'input_audio_buffer.append', audio: Buffer.from(pcm).toString('base64') }
    if (d.ready) send(m)
    else if (d.waiting.length < MAX_WAITING) d.waiting.push(m)
  }
  d.stop = () => {
    if (d.over || d.stopping) return
    d.stopping = true
    if (d.ready) commit()
  }
  d.cancel = () => end(null)

  // Connected but never configured is as stuck as never connected.
  d.connecting = setTimeout(() => fail('OpenAI did not answer'), CONNECT_MS)

  ws.on('open', () => {
    const keywords = (Array.isArray(opts.keywords) ? opts.keywords : []).filter((k) => typeof k === 'string').slice(0, 100)
    send({
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: 24000 },
            transcription: {
              model: MODEL,
              languages: prefs.languages,
              ...(keywords.length ? { keywords } : {}),
              prompt:
                'A software developer dictating instructions to a coding agent. Technical terms, file names and commands are usually English even inside another language: keep them in English and spell them as in code.',
            },
            // The end is the person's to say: a pause to think is not one.
            turn_detection: null,
          },
        },
      },
    })
  })
  ws.on('message', (raw) => {
    let m
    try {
      m = JSON.parse(String(raw))
    } catch {
      return
    }
    if (m.type === 'session.updated' && !d.ready) {
      d.ready = true
      clearTimeout(d.connecting)
      for (const w of d.waiting) send(w)
      d.waiting = []
      if (d.stopping) commit()
      return
    }
    const item = () => {
      let i = d.items.find((x) => x.id === m.item_id)
      if (!i) d.items.push((i = { id: m.item_id, text: '' }))
      return i
    }
    if (m.type === 'conversation.item.input_audio_transcription.delta') {
      item().text += m.delta ?? ''
      if (!d.over) say({ kind: 'text', text: text() })
    } else if (m.type === 'conversation.item.input_audio_transcription.completed') {
      item().text = m.transcript ?? ''
      if (d.stopping) end({ kind: 'done', text: text() })
      else if (!d.over) say({ kind: 'text', text: text() })
    } else if (m.type === 'conversation.item.input_audio_transcription.failed') {
      fail(m.error?.message)
    } else if (m.type === 'error') {
      // Stopped before a word was said: too little sound is not a failure.
      if (d.stopping && /buffer/i.test(m.error?.code + ' ' + m.error?.message)) end({ kind: 'done', text: text() })
      else fail(m.error?.message)
    }
  })
  ws.on('unexpected-response', (_req, res) => fail('OpenAI answered ' + res.statusCode, res.statusCode))
  ws.on('error', (e) => fail(/ENOTFOUND|EAI_AGAIN|ENETUNREACH/.test(e.code) ? 'No connection to OpenAI' : e.message))
  ws.on('close', () => (d.stopping ? end({ kind: 'done', text: text() }) : fail('')))
  sender.once('destroyed', d.cancel)
}

function startDictation(home) {
  file = join(home, 'dictation.json')
  keyFile = join(home, 'secrets', 'openai-dictation')

  ipcMain.handle('dictation:status', status)
  ipcMain.handle('dictation:save', (_e, patch) => {
    writePrefs(patch)
    return status()
  })
  ipcMain.handle('dictation:key', async (_e, raw) => {
    const key = typeof raw === 'string' ? raw.trim() : ''
    if (key && !/^[A-Za-z0-9_-]{20,400}$/.test(key)) return { ok: false, error: 'An OpenAI key starts with sk-' }
    if (key) {
      // Only a flat no stops it: a restricted key may not list models, and
      // being offline says nothing about the key.
      const r = await fetch('https://api.openai.com/v1/models', {
        headers: { Authorization: 'Bearer ' + key },
        signal: AbortSignal.timeout(8000),
      }).catch(() => null)
      if (r?.status === 401) return { ok: false, error: 'OpenAI refused this key' }
    }
    try {
      await writeKey(key)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: e.message }
    }
  })
  ipcMain.handle('dictation:start', async (e, opts) => {
    const key = await readKey()
    if (!key) return { ok: false, needsKey: true }
    if (process.platform === 'darwin' && !(await systemPreferences.askForMediaAccess('microphone'))) {
      return { ok: false, error: 'macOS keeps the microphone from Cockpit. Allow it in System Settings, Privacy & Security, Microphone.' }
    }
    running.get(e.sender.id)?.cancel()
    open(e.sender, key, opts ?? {})
    return { ok: true }
  })
  const mine = (e, id) => {
    const d = running.get(e.sender.id)
    return d && d.id === String(id) ? d : null
  }
  ipcMain.on('dictation:audio', (e, id, pcm) => mine(e, id)?.audio(pcm))
  ipcMain.on('dictation:stop', (e, id) => mine(e, id)?.stop())
  ipcMain.on('dictation:cancel', (e, id) => mine(e, id)?.cancel())
}

module.exports = { startDictation }
