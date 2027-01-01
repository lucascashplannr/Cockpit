const { contextBridge, ipcRenderer } = require('electron')

/**
 * §13 rule 1 — deliberately tiny. The renderer talks to the core over the
 * WebSocket like any other client; this bridge exposes only window chrome.
 */
contextBridge.exposeInMainWorld('cockpitHost', {
  platform: process.platform,
  // Handed over by main.cjs, which decides it: 7717 installed, 7718 in development.
  corePort: Number(
    (process.argv.find((a) => a.startsWith('--cockpit-port=')) || '').split('=')[1] ||
      process.env.COCKPIT_PORT ||
      7717,
  ),
  isElectron: true,
  /** What the core's socket asks for. Read again on every connection. */
  coreToken: () => ipcRenderer.sendSync('host:coreToken'),
  /**
   * Where the core is, and the servers saved in Settings (never their tokens).
   * This machine's own core unless one of them is in use (or `COCKPIT_URL`).
   */
  coreTarget: () => ipcRenderer.sendSync('host:coreTarget'),
  /** Adds or changes a saved server; `use` switches to it, which reloads the window. */
  saveServer: (opts) => ipcRenderer.invoke('host:saveServer', opts),
  /** Switches to a saved server, or `null` for this machine's core, and reloads the window. */
  useServer: (id) => ipcRenderer.invoke('host:useServer', id),
  /** A saved server's address and token, for a move of projects there. */
  serverAccess: (id) => ipcRenderer.invoke('host:serverAccess', id),
  /** Forgets a saved server; forgetting the one in use goes back to this machine. */
  forgetServer: (id) => ipcRenderer.invoke('host:forgetServer', id),
  /**
   * Resolves to an absolute path, or null when the user cancels. The wording is
   * the caller's: the same dialog picks a Dev folder, a project to register and
   * a place to move one to, and a panel that says "Add a project" every time
   * is a panel nobody reads.
   */
  pickFolder: (opts) => ipcRenderer.invoke('dialog:pickFolder', opts),
  /** Spawns a core if none is listening. Resolves true once one answers. */
  restartCore: () => ipcRenderer.invoke('core:restart'),
  /** This app's version, build and paths — what the Service sheet compares. */
  info: () => ipcRenderer.invoke('host:info'),
  /** The end of this app's own log file. */
  appLog: (bytes) => ipcRenderer.invoke('host:appLog', bytes),
  /** Opens the logs folder in Finder / Explorer. */
  revealLogs: () => ipcRenderer.invoke('host:revealLogs'),
  /**
   * A native notification, one per `id` — a newer one replaces the older.
   * Clicking it brings the window forward and hands the id back.
   */
  notify: (opts) => ipcRenderer.send('notify:show', opts),
  onNotifyClick: (fn) => {
    const listener = (_e, id) => fn(id)
    ipcRenderer.on('notify:open', listener)
    return () => ipcRenderer.removeListener('notify:open', listener)
  },
  /** The microphone to words (dictation.cjs). The key goes in and never comes back. */
  dictation: {
    status: () => ipcRenderer.invoke('dictation:status'),
    save: (patch) => ipcRenderer.invoke('dictation:save', patch),
    setKey: (key) => ipcRenderer.invoke('dictation:key', key),
    start: (opts) => ipcRenderer.invoke('dictation:start', opts),
    audio: (id, pcm) => ipcRenderer.send('dictation:audio', id, pcm),
    stop: (id) => ipcRenderer.send('dictation:stop', id),
    cancel: (id) => ipcRenderer.send('dictation:cancel', id),
    onEvent: (fn) => {
      const listener = (_e, event) => fn(event)
      ipcRenderer.on('dictation:event', listener)
      return () => ipcRenderer.removeListener('dictation:event', listener)
    },
  },
  /**
   * The window's own three verbs. They exist because AppKit greys the standard
   * buttons on any window that is not the key window, so the app draws its own
   * and needs somewhere to send the clicks.
   */
  window: {
    close: () => ipcRenderer.send('window:close'),
    minimize: () => ipcRenderer.send('window:minimize'),
    /** Fullscreen, or zoom-to-fit when the option key is down. */
    zoom: (alt) => ipcRenderer.send('window:zoom', !!alt),
  },
})
