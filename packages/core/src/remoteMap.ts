import { isAbsolute, join, relative, sep } from 'node:path'
import type { RemoteRepo } from '@cockpit/shared'
import { COCKPIT_HOME } from './config.js'

/**
 * Which local folders stand for repositories on other machines (remote.ts),
 * kept apart so the lowest modules (exec, git) can ask without importing the
 * rest. Empty until a project lists a remote repository, and then every
 * question about any other path answers null exactly as before.
 */

export interface Mount {
  /** The folder the core keeps for it: the workspace's `path`. */
  standIn: string
  projectId: string
  repo: RemoteRepo
}

const mounts = new Map<string, Mount>()

export function standInFor(repoId: string): string {
  return join(COCKPIT_HOME, 'remote', repoId.replace(/[^\w-]/g, ''))
}

export function setMount(m: Mount): void {
  mounts.set(m.standIn, m)
}

export function dropMount(standIn: string): void {
  mounts.delete(standIn)
}

export function allMounts(): Mount[] {
  return [...mounts.values()]
}

export function mountOf(standIn: string): Mount | null {
  return mounts.get(standIn) ?? null
}

/** The path on the other machine, as `/`-joined text: that machine's separator. */
export function remoteJoin(base: string, rel: string): string {
  const parts = rel.split(/[\\/]+/).filter((p) => p && p !== '.')
  return parts.length ? base.replace(/\/+$/, '') + '/' + parts.join('/') : base
}

/**
 * The mount a local path is in, and where that is on the other machine. Null
 * for any path that is not a stand-in folder or under one.
 */
export function remoteAt(path: string): { mount: Mount; rel: string; remotePath: string } | null {
  if (!mounts.size || !isAbsolute(path)) return null
  for (const m of mounts.values()) {
    if (path === m.standIn || path.startsWith(m.standIn + sep)) {
      const rel = relative(m.standIn, path).split(sep).join('/')
      if (rel.startsWith('..')) return null
      return { mount: m, rel, remotePath: remoteJoin(m.repo.path, rel) }
    }
  }
  return null
}
