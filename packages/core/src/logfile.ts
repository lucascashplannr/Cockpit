import { appendFileSync, fstatSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { COCKPIT_HOME } from './config.js'

/**
 * Where this service's output is kept, and what the Service sheet reads over
 * the socket (`core.logs`). The desktop app opens this file as the core's
 * stdout when it starts one. A core started any other way (a container, a
 * terminal) has its stdout somewhere the sheet cannot reach, so it writes
 * the file itself as well: a window on another machine has no other way to
 * read what a server printed on the way to failing.
 */
export const LOG_PATH = join(COCKPIT_HOME, 'logs', 'core.log')

const MAX = 5 * 1024 * 1024

export function keepOwnLog(): void {
  // Started by the app: stdout already is the file. Writing it again would
  // print every line twice.
  try {
    if (fstatSync(1).isFile()) return
  } catch {
    /* no stdout at all: all the more reason to keep a file */
  }
  try {
    mkdirSync(dirname(LOG_PATH), { recursive: true })
    if ((statSync(LOG_PATH, { throwIfNoEntry: false })?.size ?? 0) > MAX) renameSync(LOG_PATH, LOG_PATH + '.1')
  } catch {
    return
  }
  let written = 0
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write.bind(stream) as (...a: unknown[]) => boolean
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      try {
        const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array)
        appendFileSync(LOG_PATH, text)
        written += text.length
        // Rotated in place, as the app does at launch: one previous generation.
        if (written > MAX) {
          written = 0
          if (statSync(LOG_PATH).size > MAX) renameSync(LOG_PATH, LOG_PATH + '.1')
        }
      } catch {
        /* a full disk is not a reason to stop the service */
      }
      return original(chunk, ...rest)
    }) as typeof stream.write
  }
}
