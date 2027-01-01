const { app, BrowserWindow, dialog, ipcMain, Notification, shell, nativeTheme } = require('electron')
const { execFileSync, spawn } = require('node:child_process')
const { dirname, join, resolve } = require('node:path')
const { appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs')
const { homedir } = require('node:os')
const { format } = require('node:util')
const { createConnection } = require('node:net')
const { randomBytes } = require('node:crypto')
const { startUpdater } = require('./updater.cjs')
const { startDictation } = require('./dictation.cjs')

/**
 * §13 — "Le noyau tourne en permanence, indépendamment de l'interface."
 * Electron's main process is NOT the core. It only makes sure a core exists
 * and opens a window pointed at it; closing the window kills neither the dev
 * servers nor the agents.
 *
 * CommonJS on purpose: Electron's ESM entry path is still fragile, and this
 * file is pure plumbing with nothing to gain from modules.
 */

const DEV = !app.isPackaged

/**
 * Two services, never one. `pnpm dev` and the installed app used to share
 * ~/.cockpit *and* port 7717, and since whichever window opens second adopts
 * the service already listening, the installed app could be talking to a
 * service run from the source tree — or `pnpm dev` to last week's release —
 * with nothing on screen to say so. Development gets its own port and its
 * own data. Either can still be pointed elsewhere with the two variables.
 */
const CORE_PORT = Number(process.env.COCKPIT_PORT || (DEV ? 7718 : 7717))
const HOME = process.env.COCKPIT_HOME || join(homedir(), DEV ? '.cockpit-dev' : '.cockpit')
const LOGS = join(HOME, 'logs')
const CORE_LOG = join(LOGS, 'core.log')
const APP_LOG = join(LOGS, 'app.log')

/**
 * Cores on other machines (stage 3 of "Cockpit on a server"): each one's name,
 * address and token, and which of them is in use, kept beside this app's data
 * rather than in a core's config, since none of them is this machine's. Mode
 * 0600: a token is a password to a machine's shells.
 *
 *   { "active": "a1b2c3" | null, "servers": [{ id, name, url, token, sshHost }] }
 *
 * `active: null` is this machine's own core, with the list kept. The first
 * version held one server, `{ url, token, sshHost }`, in use: read as a list
 * of that one.
 *
 * `COCKPIT_URL` (with `COCKPIT_TOKEN`) says the same for one launch, without
 * touching the file.
 */
const REMOTE_FILE = join(HOME, 'remote.json')
const TOKEN_RE = /^[A-Za-z0-9._~-]{16,256}$/
const SSH_HOST_RE = /^[A-Za-z0-9._@:-]{1,200}$/
const URL_RE = /^wss?:\/\/[^\s/]+(\/[^\s]*)?$/

/** `wss://cockpit.example.org/x` → `cockpit.example.org`: a server's name until it is given one. */
const hostOf = (url) => url.replace(/^wss?:\/\//, '').replace(/\/.*$/, '')

function readServers() {
  let r
  try {
    r = JSON.parse(readFileSync(REMOTE_FILE, 'utf8'))
  } catch {
    return { active: null, servers: [] }
  }
  const one = (x, id) =>
    x && typeof x.url === 'string' && URL_RE.test(x.url)
      ? {
          id: typeof x.id === 'string' && x.id ? x.id : id,
          name: typeof x.name === 'string' && x.name.trim() ? x.name.trim() : hostOf(x.url),
          url: x.url,
          token: typeof x.token === 'string' ? x.token : null,
          sshHost: typeof x.sshHost === 'string' && x.sshHost ? x.sshHost : null,
        }
      : null
  // The first version: one server, in use. Rewritten in the list's shape at
  // once, so its id is the same on every read after this one.
  if (r && typeof r.url === 'string') {
    const s = one(r, randomBytes(4).toString('hex'))
    const data = s ? { active: s.id, servers: [s] } : { active: null, servers: [] }
    try {
      writeServers(data)
    } catch {
      /* read-only: the next read migrates again */
    }
    return data
  }
  const servers = (Array.isArray(r?.servers) ? r.servers : []).map((x, i) => one(x, 's' + i)).filter(Boolean)
  const active = servers.some((s) => s.id === r?.active) ? r.active : null
  return { active, servers }
}

function writeServers(data) {
  mkdirSync(HOME, { recursive: true })
  const tmp = REMOTE_FILE + '.tmp'
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, REMOTE_FILE)
}

/** The server in use, or null for this machine's own core. */
function readRemoteFile() {
  const { active, servers } = readServers()
  return servers.find((s) => s.id === active) ?? null
}

/** The core this app talks to when it is not this machine's, or null. */
function remoteCore() {
  const url = (process.env.COCKPIT_URL || '').trim()
  if (url) {
    const saved = readRemoteFile()
    return {
      url,
      token: (process.env.COCKPIT_TOKEN || '').trim() || null,
      sshHost: (process.env.COCKPIT_SSH_HOST || '').trim() || (saved && saved.url === url ? saved.sshHost : null),
      fromEnv: true,
    }
  }
  const saved = readRemoteFile()
  return saved ? Object.assign(saved, { fromEnv: false }) : null
}

/**
 * A first development run starts from the installed app's list of projects
 * rather than from nothing — the config only, which is paths and settings.
 * The database is not copied: conversations and the journal are what the two
 * are being kept apart for.
 */
function seedDevHome() {
  if (!DEV || process.env.COCKPIT_HOME || existsSync(HOME)) return
  mkdirSync(HOME, { recursive: true })
  const from = join(homedir(), '.cockpit', 'config.json')
  try {
    if (existsSync(from)) copyFileSync(from, join(HOME, 'config.json'))
  } catch {
    /* an empty dev home is still a working one */
  }
}

/** Keeps one previous generation, so a file never grows without end. */
function rotate(file) {
  try {
    if (existsSync(file) && statSync(file).size > 5 * 1024 * 1024) renameSync(file, file + '.1')
  } catch {
    /* rotation is a nicety */
  }
}

/**
 * This process's own output, kept. A packaged app has no terminal to print
 * to, so without this every `console.error` below went nowhere. Still printed
 * as well: `pnpm dev` reads it in the terminal.
 */
function captureAppLog() {
  try {
    mkdirSync(LOGS, { recursive: true })
    rotate(APP_LOG)
  } catch {
    return
  }
  for (const level of ['log', 'warn', 'error']) {
    const original = console[level].bind(console)
    console[level] = (...args) => {
      original(...args)
      try {
        appendFileSync(APP_LOG, new Date().toISOString() + ' ' + level.padEnd(5) + ' ' + format(...args) + '\n')
      } catch {
        /* a full disk is not a reason to stop the app */
      }
    }
  }
}

/**
 * The token the core's socket asks for (packages/core/src/auth.ts). The core
 * makes the file, so this only reads it, and again on every connection: a
 * core started again with a new token is picked up by the next retry rather
 * than by quitting the app. `COCKPIT_TOKEN` wins, as it does in the core,
 * which inherits it from here. Null when neither exists yet, which an older
 * core that asks for nothing takes as well as any.
 */
function coreToken() {
  const remote = remoteCore()
  if (remote) return remote.token
  const fromEnv = (process.env.COCKPIT_TOKEN || '').trim()
  if (fromEnv) return fromEnv
  try {
    return readFileSync(join(HOME, 'token'), 'utf8').trim() || null
  } catch {
    return null
  }
}

/**
 * Synchronous because the renderer's socket is opened synchronously. Never
 * through argv like the port: a process's arguments are readable by every
 * user on the machine.
 */
ipcMain.on('host:coreToken', (e) => {
  e.returnValue = coreToken()
})

/**
 * Where the window's socket goes. Synchronous for the same reason as the
 * token; read once per page load, so changing it reloads the window.
 */
ipcMain.on('host:coreTarget', (e) => {
  const r = remoteCore()
  const { active, servers } = readServers()
  // Never a token: the renderer only ever replaces one.
  const list = servers.map((s) => ({ id: s.id, name: s.name, url: s.url, sshHost: s.sshHost }))
  e.returnValue = r
    ? { url: r.url, remote: true, sshHost: r.sshHost, fromEnv: r.fromEnv, name: r.fromEnv ? hostOf(r.url) : r.name, active: r.fromEnv ? null : active, servers: list }
    : { url: 'ws://127.0.0.1:' + CORE_PORT, remote: false, sshHost: null, fromEnv: false, name: null, active: null, servers: list }
})

/** Every window onto whichever core is in use now. Going back to this machine starts its core first, as launch does. */
async function switchCore() {
  if (!remoteCore()) await ensureCore()
  for (const w of BrowserWindow.getAllWindows()) w.webContents.reload()
}

/**
 * Adds a server, or with `id` changes one; `use` also switches to it. An empty
 * token keeps the saved one. Switching reloads every window, since all of a
 * window's state belongs to one core.
 */
/**
 * A saved server's address and token, handed to this machine's core when it
 * moves projects there: the core opens its own connection to the server.
 */
ipcMain.handle('host:serverAccess', (_e, id) => {
  const s = readServers().servers.find((x) => x.id === id)
  return s ? { url: s.url, token: s.token, name: s.name } : null
})

ipcMain.handle('host:saveServer', async (_e, opts) => {
  const o = opts && typeof opts === 'object' ? opts : {}
  const url = typeof o.url === 'string' ? o.url.trim().replace(/\/+$/, '') : ''
  if (!URL_RE.test(url)) return { ok: false, error: 'An address starts with wss:// (or ws://)' }
  const data = readServers()
  const prev = typeof o.id === 'string' ? data.servers.find((s) => s.id === o.id) : null
  if (typeof o.id === 'string' && !prev) return { ok: false, error: 'That server is no longer saved' }
  const token = typeof o.token === 'string' && o.token.trim() ? o.token.trim() : prev?.token
  if (!token || !TOKEN_RE.test(token)) return { ok: false, error: 'The token is 16 to 256 characters of A-Z a-z 0-9 . _ ~ -' }
  const sshHost = typeof o.sshHost === 'string' ? o.sshHost.trim() : ''
  if (sshHost && !SSH_HOST_RE.test(sshHost)) return { ok: false, error: 'The SSH host is a name from ~/.ssh/config or user@host' }
  const name = (typeof o.name === 'string' ? o.name.trim().slice(0, 60) : '') || hostOf(url)
  const server = { id: prev?.id ?? randomBytes(4).toString('hex'), name, url, token, sshHost: sshHost || null }
  data.servers = prev ? data.servers.map((s) => (s.id === prev.id ? server : s)) : [...data.servers, server]
  const was = readRemoteFile()
  if (o.use) data.active = server.id
  writeServers(data)
  const now = data.servers.find((s) => s.id === data.active) ?? null
  // Reload only when the core in use is another one, or the same one at another address or token.
  const moved = !!o.use || (now && was && now.id === was.id && (now.url !== was.url || now.token !== was.token))
  console.log('[cockpit] saved server ' + name + ' (' + url + ')' + (o.use ? ', in use' : ''))
  if (moved) await switchCore()
  return { ok: true, id: server.id }
})

/** Switches to a saved server, or with `null` to this machine's own core. */
ipcMain.handle('host:useServer', async (_e, id) => {
  const data = readServers()
  if (id !== null && !data.servers.some((s) => s.id === id)) return { ok: false, error: 'That server is no longer saved' }
  if (data.active === id) return { ok: true }
  data.active = id
  writeServers(data)
  console.log('[cockpit] service set to ' + (id === null ? 'this machine' : readRemoteFile()?.url))
  await switchCore()
  return { ok: true }
})

/** Forgets a saved server, its token with it. Forgetting the one in use goes back to this machine. */
ipcMain.handle('host:forgetServer', async (_e, id) => {
  const data = readServers()
  const gone = data.servers.find((s) => s.id === id)
  if (!gone) return { ok: true }
  data.servers = data.servers.filter((s) => s.id !== id)
  const inUse = data.active === id
  if (inUse) data.active = null
  writeServers(data)
  console.log('[cockpit] forgot server ' + gone.name)
  if (inUse) await switchCore()
  return { ok: true }
})

/** The last `bytes` of a file, starting at a whole line. */
function tailFile(file, bytes) {
  if (!existsSync(file)) return { path: file, text: '', size: 0, missing: true }
  const size = statSync(file).size
  const from = Math.max(0, size - bytes)
  const buf = Buffer.alloc(size - from)
  const fd = openSync(file, 'r')
  try {
    readSync(fd, buf, 0, buf.length, from)
  } finally {
    closeSync(fd)
  }
  let text = buf.toString('utf8')
  if (from > 0) text = text.slice(text.indexOf('\n') + 1)
  return { path: file, text, size, missing: false }
}

/**
 * The Dock tile. Generated by `pnpm --filter @cockpit/desktop icon` from the
 * same grid as the mark in the rail (apps/desktop/scripts/icon.mjs).
 *
 * A packaged app takes its icon from the bundle's Info.plist — build/icon.icns
 * beside this file. Unpackaged there is no bundle of ours to read, so macOS
 * shows Electron's own icon and there is nothing CSS can do about it: the Dock
 * is not the window. `app.dock.setIcon` is the one way to say otherwise.
 */
const ICON = resolve(__dirname, '..', 'build', 'icon.png')

function probeCore(port) {
  return new Promise((res) => {
    const sock = createConnection({ host: '127.0.0.1', port })
    const done = (v) => {
      sock.destroy()
      res(v)
    }
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
    setTimeout(() => done(false), 800)
  })
}

/**
 * How to start a core, which is two questions: what runs it, and what it runs.
 *
 * The first answer is the same in both modes and it is not a convenience —
 * `process.execPath` is Electron, and `ELECTRON_RUN_AS_NODE` makes it behave as
 * the Node it embeds. The core loads better-sqlite3, a compiled module that
 * binds to one ABI: Electron 33 embeds Node 20 (ABI 130) while a developer's
 * shell is on Node 22 (ABI 127), and a module built for either is refused by
 * the other. Running the core under the same binary that runs this file means
 * there is one ABI to build for instead of two, and a packaged app that needs
 * no Node installed on the machine at all.
 *
 * The second answer is what differs. Packaged there is no repository and no
 * TypeScript: the core is one bundled ESM file built by scripts/bundle-core.mjs.
 * Unpackaged it is still the source tree, run through tsx, so editing the core
 * stays a matter of saving a file.
 */
function coreLauncher() {
  if (!DEV) {
    // Shipped unpacked rather than inside the asar: the archive is not a
    // filesystem, and the native modules this file loads have to be real paths
    // the dynamic loader can open (electron-builder's `asarUnpack`).
    const bundle = resolve(__dirname, '..', 'resources', 'core.mjs')
    return existsSync(bundle) ? { args: [bundle], what: bundle } : null
  }
  const entry = resolve(__dirname, '..', '..', '..', 'packages', 'core', 'src', 'index.ts')
  if (!existsSync(entry)) return null
  // tsx's CLI rather than the `tsx` shim on PATH: the shim is a Node script, so
  // it would start a second runtime — the wrong one — to launch the right one.
  // Read through the package's own `bin` rather than reaching for dist/cli.mjs:
  // tsx does not export that subpath, and `require.resolve` honours `exports`.
  let tsx
  try {
    const manifest = require.resolve('tsx/package.json', { paths: [resolve(__dirname, '..')] })
    tsx = resolve(dirname(manifest), require(manifest).bin)
  } catch {
    return null
  }
  if (!existsSync(tsx)) return null
  return { args: [tsx, entry], what: entry }
}

/**
 * The PATH a terminal would have. An app opened from the Dock or Finder is
 * started by launchd with /usr/bin:/bin:/usr/sbin:/sbin and nothing else, and
 * the core hands that to every process it starts — so `claude` in
 * ~/.local/bin, `pnpm` and `node` from Homebrew or a version manager, all read
 * as missing. `npm run dev` never showed it because a terminal passes its own.
 *
 * Asked of the login shell rather than guessed, since where those binaries
 * live is the user's setup. The markers keep whatever an rc file prints out of
 * the value. Windows GUI apps get the user's PATH already.
 */
function shellPath() {
  if (process.platform === 'win32') return process.env.PATH
  const MARK = '__COCKPIT_PATH__'
  try {
    const out = execFileSync(
      process.env.SHELL || '/bin/zsh',
      ['-ilc', 'printf "' + MARK + '%s' + MARK + '" "$PATH"'],
      { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] },
    )
    const found = out.split(MARK)[1]
    if (found) return found
  } catch {
    /* a shell that hangs or fails: fall through to the usual places */
  }
  return [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH]
    .filter(Boolean)
    .join(':')
}

/**
 * Where the core writes. It is detached from this process, so its stdout has
 * nowhere else to go, and a core that fails silently is one nobody can help.
 */
function coreLog() {
  try {
    mkdirSync(LOGS, { recursive: true })
    rotate(CORE_LOG)
    return openSync(CORE_LOG, 'a')
  } catch {
    return 'ignore'
  }
}

/**
 * The core watches every workspace and spawns a git for each refresh, and on
 * macOS a process gets 10 240 descriptors unless someone says otherwise — 256
 * when launchd starts it from the Dock rather than a shell.
 *
 * Running out does not look like running out. libuv takes the `posix_spawn`
 * path and reports **EBADF** rather than EMFILE, so the symptom is every
 * `git` in the core failing at once with an error that names no resource.
 *
 * `exec` replaces the shell, so the pid below is still the core's own.
 */
const FD_FLOOR = 'ulimit -n 65536 2>/dev/null || ulimit -n 10240 2>/dev/null; exec "$@"'

async function ensureCore() {
  // A core on another machine is that machine's to start. Nothing here
  // probes, adopts or starts one: a tunnel on the port is not ours either.
  const remote = remoteCore()
  if (remote) {
    console.log('[cockpit] service on ' + remote.url + ', none started here')
    return
  }
  if (await probeCore(CORE_PORT)) {
    console.log('[cockpit] core already running on ' + CORE_PORT)
    return
  }
  const launcher = coreLauncher()
  if (!launcher) {
    console.error('[cockpit] no core to start (' + (DEV ? 'dev' : 'packaged') + ')')
    return
  }
  // Detached: the core outlives this window, and this app on quit.
  const log = coreLog()
  // Windows has no /bin/sh and no descriptor ulimit to raise: start it direct.
  const [cmd, args] =
    process.platform === 'win32'
      ? [process.execPath, launcher.args]
      : ['/bin/sh', ['-c', FD_FLOOR, 'sh', process.execPath, ...launcher.args]]
  const child = spawn(cmd, args, {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', log, log],
    env: Object.assign({}, process.env, {
      COCKPIT_PORT: String(CORE_PORT),
      COCKPIT_HOME: HOME,
      // What the service reports as its version, so a window can tell that the
      // service it adopted was started by an older app.
      COCKPIT_APP_VERSION: app.getVersion(),
      COCKPIT_BUILD: DEV ? 'source' : 'packaged',
      ELECTRON_RUN_AS_NODE: '1',
      // Packaged only: a dev launch comes from a terminal that already has it.
      ...(DEV ? {} : { PATH: shellPath() }),
    }),
  })
  child.unref()
  // The child holds its own copy of the descriptor.
  if (typeof log === 'number') closeSync(log)
  console.log('[cockpit] started a service on ' + CORE_PORT + ' (pid ' + child.pid + ', ' + HOME + ')')
  for (let i = 0; i < 40; i++) {
    if (await probeCore(CORE_PORT)) return
    await new Promise((r) => setTimeout(r, 250))
  }
  console.error('[cockpit] core did not come up in time')
}

/**
 * The three verbs behind the drawn traffic lights. Fire-and-forget on purpose:
 * a window button that awaited a round trip would feel like a button that did
 * not take.
 */
const senderWindow = (e) => BrowserWindow.fromWebContents(e.sender)
ipcMain.on('window:close', (e) => senderWindow(e)?.close())
ipcMain.on('window:minimize', (e) => senderWindow(e)?.minimize())
ipcMain.on('window:zoom', (e, alt) => {
  const win = senderWindow(e)
  if (!win) return
  // Same split as the button it replaces: green is fullscreen, ⌥-green is the
  // older zoom-to-fit.
  if (alt) (win.isMaximized() ? win.unmaximize() : win.maximize())
  else win.setFullScreen(!win.isFullScreen())
})

/**
 * A conversation that finished or is waiting on an approval, said outside the
 * window. The renderer decides *when* — it is the side that knows what a
 * conversation is — and this side only draws it and routes the click back.
 *
 * One per conversation: a newer one replaces the older, so the Notification
 * Center holds where each conversation stands now, not its history. Held in a
 * map as well because a Notification that nothing references is collected, and
 * its click handler with it.
 */
const shown = new Map()

ipcMain.on('notify:show', (e, opts) => {
  if (!Notification.isSupported()) return
  const o = opts && typeof opts === 'object' ? opts : {}
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '')
  const id = str(o.id, 200)
  if (!id) return
  shown.get(id)?.close()
  const n = new Notification({
    title: str(o.title, 200) || 'Cockpit',
    body: str(o.body, 400),
    // macOS only; elsewhere it is ignored rather than refused.
    ...(o.subtitle ? { subtitle: str(o.subtitle, 200) } : {}),
  })
  const win = senderWindow(e)
  n.on('click', () => {
    // One already cleared or replaced is not a request to go anywhere: macOS
    // can still hand over a click on a banner that is on its way out, and by
    // then the person is back in the window, working on something else.
    if (shown.get(id) !== n) return
    shown.delete(id)
    if (!win || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    win.webContents.send('notify:open', id)
  })
  n.on('close', () => shown.get(id) === n && shown.delete(id))
  shown.set(id, n)
  n.show()
})

/** Coming back to the window is having seen them: the badges say the rest. */
function clearNotifications() {
  for (const n of shown.values()) n.close()
  shown.clear()
}

/**
 * The one thing the renderer genuinely cannot do for itself. §13 rule 1 keeps
 * the bridge tiny, but `window.prompt` does not exist in Electron at all, so
 * "add a project" needs a real dialog or it is a button that throws.
 */
ipcMain.handle('dialog:pickFolder', async (event, opts) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  // Read field by field rather than spread: the renderer is the untrusted side
  // of this bridge, and `showOpenDialog` takes options that are not its business.
  const o = opts && typeof opts === 'object' ? opts : {}
  const str = (v, fallback) => (typeof v === 'string' && v ? v : fallback)
  const res = await dialog.showOpenDialog(win, {
    title: str(o.title, 'Add a project'),
    message: str(o.message, 'Pick the folder Cockpit should watch'),
    buttonLabel: str(o.buttonLabel, 'Add'),
    ...(typeof o.defaultPath === 'string' && o.defaultPath ? { defaultPath: o.defaultPath } : {}),
    // A skill also comes as a .zip: a folder or that file, nothing else.
    ...(o.zip === true ? { filters: [{ name: 'Skill', extensions: ['zip', 'skill'] }] } : {}),
    properties: o.zip === true ? ['openFile', 'openDirectory'] : ['openDirectory', 'createDirectory'],
  })
  return res.canceled ? null : (res.filePaths[0] ?? null)
})

/**
 * What the Service sheet knows that the service cannot tell it: which app this
 * window is, and where it expects the service to be. The comparison between
 * the two versions is the point — the service outlives an update.
 */
ipcMain.handle('host:info', () => ({
  version: app.getVersion(),
  build: DEV ? 'source' : 'packaged',
  port: CORE_PORT,
  remote: remoteCore()?.url ?? null,
  home: HOME,
  appLog: APP_LOG,
  coreLog: CORE_LOG,
  electron: process.versions.electron,
  platform: process.platform,
  // The Intel build on Apple Silicon: everything it runs is translated.
  intelOnArm: app.runningUnderARM64Translation === true,
}))

ipcMain.handle('host:appLog', (_e, bytes) => {
  const n = Number.isFinite(bytes) ? Math.min(Math.max(bytes, 1_000), 1_000_000) : 64_000
  return tailFile(APP_LOG, n)
})

/** Only ever the logs folder: the renderer does not get to name a path. */
ipcMain.handle('host:revealLogs', () => {
  mkdirSync(LOGS, { recursive: true })
  return shell.openPath(LOGS)
})

/**
 * §13 — `ensureCore` only ran at launch, so a core stopped mid-session stayed
 * stopped until the app was quit and reopened. That is the one thing the
 * renderer cannot do for itself: it has no child processes (rule 1).
 */
ipcMain.handle('core:restart', async () => {
  // Never on a core elsewhere: whatever listens on the port here is at best a
  // tunnel to it, and killing it only cuts this window off. The renderer
  // restarts a remote core over its socket instead.
  if (remoteCore()) return false
  // The core is asked to stop over its own socket before this point; wait for
  // the port to clear so `ensureCore` does not adopt the dying one.
  for (let i = 0; i < 40; i++) {
    if (!(await probeCore(CORE_PORT))) break
    await new Promise((r) => setTimeout(r, 250))
  }
  // Still bound: the graceful ask never landed. That is precisely the case
  // this button exists for — a core the window refuses to talk to (protocol
  // mismatch) cannot be asked to stop over the socket it just hung up, and a
  // restart that adopts the very process it was meant to replace is not a
  // restart. Fall back to the port's owner.
  if (await probeCore(CORE_PORT)) killPort(CORE_PORT)
  for (let i = 0; i < 20; i++) {
    if (!(await probeCore(CORE_PORT))) break
    await new Promise((r) => setTimeout(r, 250))
  }
  await ensureCore()
  return probeCore(CORE_PORT)
})

/**
 * Whatever is listening on the core's port, stopped. Deliberately narrow: one
 * port, ours, and SIGTERM first so the core runs its own shutdown. Best
 * effort — no lsof, no permission, nothing happens and `ensureCore` reports
 * the port still bound.
 */
function killPort(port) {
  let pids = []
  try {
    pids = execFileSync('lsof', ['-nP', '-iTCP:' + port, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' })
      .split('\n')
      .map((l) => Number(l.trim()))
      .filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid)
  } catch {
    return
  }
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      /* already gone */
    }
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    show: false,
    // Raycast-style chrome: the traffic lights float over the rail.
    titleBarStyle: 'hiddenInset',
    // Where the native buttons would sit, kept in step with the CSS that draws
    // them now (TrafficLights.vue): 10px in from the left of the 72px rail
    // (--rail-w), 19px down so the 12px buttons centre in the 50px band.
    trafficLightPosition: { x: 10, y: 19 },
    // The frame the window is painted before the renderer has anything to
    // show. Kept equal to --bg in src/styles/tokens.css, or launch flashes a
    // shade the app never uses again.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0c0c10' : '#f2f2f6',
    // Ignored on macOS, where the icon belongs to the bundle rather than to
    // the window; this is what Windows and Linux draw in the title bar.
    ...(existsSync(ICON) ? { icon: ICON } : {}),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      // The preload cannot read this process's constants, and the port is no
      // longer one number: it depends on how the app was started.
      additionalArguments: ['--cockpit-port=' + CORE_PORT],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // Chromium slows a hidden window's timers to roughly one tick a minute.
      // For a window that is mostly a view onto work happening elsewhere that
      // is the wrong trade twice over: the transcript stops streaming the
      // moment you look away, and a toast given two and a half seconds is
      // still sitting there when you come back. Nothing here spins when it is
      // idle, so there is no battery to save by freezing it.
      backgroundThrottling: false,
    },
  })

  // AppKit greys the standard window buttons whenever the window is not the
  // key window, and exposes no way to ask it not to — the state belongs to the
  // window, not to the buttons. Hiding them and drawing three of our own in the
  // renderer is the only way they stay lit, and it costs the IPC below.
  if (process.platform === 'darwin') win.setWindowButtonVisibility(false)
  // Windows and Linux draw the application menu as a File/Edit/View bar inside
  // the window. Every verb in it is already in the app, so it is only a band of
  // chrome. macOS keeps its menu: it lives in the system bar, and ⌘C/⌘V/⌘Q
  // hang off it.
  else win.removeMenu()

  win.once('ready-to-show', () => win.show())
  win.on('focus', clearNotifications)

  // §13 rule 1 — external links leave the app rather than navigating it.
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  if (DEV) {
    win.loadURL('http://127.0.0.1:5273')
  } else {
    win.loadFile(join(__dirname, '..', 'dist', 'index.html'))
  }
  return win
}

// Seeded first: it only runs when the folder does not exist yet, and opening
// the app log is what creates it.
seedDevHome()
captureAppLog()
process.on('uncaughtException', (e) => console.error('[cockpit] uncaught: ' + (e?.stack ?? e)))

// Windows attributes a toast to an AppUserModelID and shows nothing without
// one. The installer registers this one; unpackaged, Electron's own stands in.
if (process.platform === 'win32') app.setAppUserModelId(DEV ? process.execPath : 'com.cashplannr.cockpit')

app.whenReady().then(async () => {
  console.log('[cockpit] ' + app.getVersion() + ' (' + (DEV ? 'source' : 'packaged') + ') starting, service port ' + CORE_PORT)
  if (process.platform === 'darwin' && DEV && existsSync(ICON)) app.dock?.setIcon(ICON)
  await ensureCore()
  startDictation(HOME)
  createWindow()
  // Given a getter rather than the window: the one it should parent its dialog
  // to is whichever exists when an update lands, which is not this one.
  startUpdater(() => BrowserWindow.getAllWindows()[0] ?? null)
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
