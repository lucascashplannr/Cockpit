import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { FolderListing } from '@cockpit/shared'
import { PROJECTS_ROOT, loadConfig } from './config.js'

/** Past this a folder is not one anybody picks from by scrolling. */
const MAX_DIRS = 2000

/**
 * §13 rule 1, for a window that is not on this machine: the native folder
 * dialog shows the window's disk, and a path picked there means nothing to a
 * core on a server. So the core lists its own folders and the window draws
 * them. Folders only, never files: this is for choosing where things live.
 *
 * A path that does not exist yet (typed, or a Dev folder about to be made)
 * opens its nearest existing parent, so the list is never a dead end.
 */
export function browse(path?: string | null): FolderListing {
  const cfg = loadConfig()
  const home = homedir()
  const asked = path?.trim()
  const start = asked && isAbsolute(asked) ? resolve(asked) : (cfg.devRoot ?? PROJECTS_ROOT ?? home)
  let at = start
  while (!isDir(at) && dirname(at) !== at) at = dirname(at)

  const dirs: FolderListing['dirs'] = []
  let error: string | null = null
  try {
    for (const e of readdirSync(at, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue
      const full = join(at, e.name)
      // A link to a folder is a folder to whoever picks it.
      if (!(e.isDirectory() || (e.isSymbolicLink() && isDir(full)))) continue
      dirs.push({ name: e.name, repo: existsSync(join(full, '.git')) })
      if (dirs.length >= MAX_DIRS) break
    }
  } catch (e) {
    error = (e as NodeJS.ErrnoException).code === 'EACCES' ? 'no permission to read this folder' : String((e as Error).message ?? e)
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }))

  const places: FolderListing['places'] = []
  const add = (label: string, p: string | null | undefined) => {
    if (p && isDir(p) && !places.some((x) => x.path === p)) places.push({ label, path: p })
  }
  add('Projects', PROJECTS_ROOT)
  add('Dev folder', cfg.devRoot)
  add('Home', home)

  return {
    path: at,
    asked: start === at ? null : start,
    parent: dirname(at) === at ? null : dirname(at),
    dirs,
    places,
    error,
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}
