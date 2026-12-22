import { copyFileSync, cpSync, existsSync, lstatSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync } from 'node:fs'
import { join } from 'node:path'

/**
 * One folder seen from two places: how an account's folder shares the
 * machine's conversations.
 *
 * On Windows a symlink wants administrator rights or developer mode. A
 * junction does the same for a folder and wants neither, so folders are
 * linked with one there. A file has no such thing: it is copied, and copied
 * again when the original is newer.
 */
const IS_WIN = process.platform === 'win32'

/** What the account had of its own that the shared folder already has another of. */
const OWN = '.own'
/** A transcript the account's newer one replaced, kept beside it there. */
const OLDER = '.older'

/**
 * `at` becomes a link to the folder `target`. A real folder already there
 * (made by the engine when the link could not be) is folded into `target`
 * first: the conversations held in it are the person's.
 */
export function shareDir(target: string, at: string): void {
  const own = at + OWN
  try {
    const st = lstatSync(at, { throwIfNoEntry: false })
    if (st && !st.isSymbolicLink()) {
      if (!st.isDirectory()) return
      renameSync(at, own)
    }
    if (!st?.isSymbolicLink()) {
      try {
        symlinkSync(target, at, IS_WIN ? 'junction' : 'dir')
      } catch (e) {
        if (st) renameSync(own, at)
        throw e
      }
    }
    if (existsSync(own)) fold(own, target)
  } catch (e) {
    // In use, most likely: the next launch tries again.
    console.warn('[accounts] could not share ' + at + ': ' + (e as Error).message)
  }
}

export function shareFile(target: string, at: string): void {
  try {
    const st = lstatSync(at, { throwIfNoEntry: false })
    if (!IS_WIN) {
      if (!st) symlinkSync(target, at)
      return
    }
    if (st?.isSymbolicLink()) return
    const from = statSync(target)
    if (st && st.mtimeMs >= from.mtimeMs) return
    copyFileSync(target, at)
    utimesSync(at, from.atime, from.mtime)
  } catch (e) {
    console.warn('[accounts] could not share ' + at + ': ' + (e as Error).message)
  }
}

/** An account's folder, gone: links first and as links, so nothing behind one is touched. */
export function removeAccountDir(dir: string): void {
  if (!existsSync(dir)) return
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isSymbolicLink()) unlinkSync(join(dir, e.name))
  rmSync(dir, { recursive: true, force: true })
}

/**
 * Moves what `from` holds into `to`. Where both have a file, `to` keeps its
 * own, except a transcript: the one written last is the conversation as it
 * stands. The other stays in `from`, so nothing is lost.
 */
function fold(from: string, to: string): void {
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (e.name.endsWith(OLDER)) continue
    const a = join(from, e.name)
    const b = join(to, e.name)
    const there = lstatSync(b, { throwIfNoEntry: false })
    if (!there) move(a, b)
    else if (e.isDirectory() && statSync(b).isDirectory()) fold(a, b)
    else if (e.isFile() && there.isFile() && e.name.endsWith('.jsonl') && statSync(a).mtimeMs > there.mtimeMs) {
      const older = a + OLDER
      move(b, older)
      move(a, b)
    }
  }
  if (!readdirSync(from).length) rmdirSync(from)
}

function move(from: string, to: string): void {
  try {
    renameSync(from, to)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e
    cpSync(from, to, { recursive: true, preserveTimestamps: true })
    rmSync(from, { recursive: true, force: true })
  }
}
