import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { COCKPIT_HOME, ensureHome } from './config.js'

/**
 * What every summary of a conversation is asked to hold on to: `/compact`, the
 * engine's own at the context limit, and the one written after a pause.
 *
 * The engine's prompt covers the work well and the person poorly. A thread
 * here is often the same screen refined over ten rounds, and the next message
 * is "put it back like before": the rounds are what must survive, and output
 * that can be read again is what can go.
 */
const KEEP = [
  'This summary replaces the conversation for the agent that carries on. It will see the project memory, the files as they are on disk, and this. The person must never have to repeat themselves.',
  '- Keep their wishes, corrections and preferences in their own words, with what they turned down and why. For a screen or a text still being refined, keep every round of feedback, what it looked like before each change, and what it looks like now.',
  '- Keep decisions with their reasons, and approaches that were tried and dropped.',
  '- Keep exact values that are not on disk: names, numbers, commands, error messages, measured results.',
  '- Say file by file what was changed, what was checked, and what was not.',
  '- If the conversation opens with an earlier summary, carry over everything in it that still holds. Do not summarise it again.',
  '- Leave out command output and file contents that can be read again; name the file and the line instead.',
].join('\n')

/** A `PreCompact` hook whose output the engine adds to its own instructions. Plain `sh`, as in gitHook.ts. */
export function keepHook(): string {
  ensureHome()
  const dir = join(COCKPIT_HOME, 'hooks')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'compact-keep.sh')
  writeFileSync(
    file,
    ['#!/bin/sh', '# Written by Cockpit (core compactHook.ts) at every launch; edits do not last.', "cat <<'COCKPIT_KEEP'", KEEP, 'COCKPIT_KEEP', ''].join('\n'),
  )
  chmodSync(file, 0o755)
  return file
}
