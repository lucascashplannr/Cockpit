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
   * Where the core is: `{ url, remote, sshHost, fromEnv }`. This machine's own
   * core unless a core elsewhere was set in Settings (or `COCKPIT_URL`).
   */
  coreTarget: () => ipcRenderer.sendSync('host:coreTarget'),
  /** Saves a core elsewhere, or `null` for this machine's, and reloads the window. */
  setRemote: (opts) => ipcRenderer.invoke('host:setRemote', opts),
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
