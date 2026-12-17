import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { COCKPIT_HOME, ensureHome } from './config.js'

/**
 * Said to the agent at the moment it tries git itself.
 *
 * The rule is in its system prompt, and Opus still reached for `git add &&
 * git commit` on "Can you commit?", out of habit: the engine's own prompt
 * teaches it to. Refused by the deny rule alone, it read a bare "Permission
 * … has been denied", gave up, and told the person to run it by hand. The
 * refusal is the one thing it always reads, so the refusal says what to do.
 */
export const REFUSAL =
  'Not run: in Cockpit you never stage, commit or push from the shell. If the person asked for it, ' +
  'put it in mcp__cockpit__wrap_up as `git` (files, a commit message, push when they said push), ' +
  'and Cockpit shows it as a button and runs it when they press it. ' +
  'Do not try another way and do not tell them to run it themselves; say it is ready on the card.'

/**
 * Said to the agent when it tries to make a git worktree.
 *
 * Asked to try a few things and show them in a screenshot, an agent on the
 * project's main checkout made itself a "throwaway" worktree
 * (`../worktrees/header-gap-variants`, branch `preview/header-gap-variants`)
 * to run a dev server in. Cockpit lists every worktree on a branch no topic
 * owns as a topic, so the experiment sat in the topic list as if the person
 * had started a piece of work. A separate checkout is a Topic here, and only
 * the person creates one; a change in the checkout the agent is in is what
 * the restore point and Undo exist for.
 */
export const WORKTREE_REFUSAL =
  'Not run: in Cockpit an agent never makes a git worktree; a separate checkout is a Topic, and only the person creates one. ' +
  'To try or preview something, change the checkout you are in (Cockpit keeps a restore point, so the person can Undo it) ' +
  'and run its dev server there; take a preview-only switch out again once the person has chosen. ' +
  'If it truly needs its own checkout, ask the person to create a topic for it.'

/**
 * `git` at the start of a command (after ; & | ( { $( ` or an escaped
 * newline), with its own options (-C dir, -c k=v, --no-pager), then `rest`.
 */
const gitCommand = (rest: string) =>
  '(^|[;&|({]|\\\\n|\\$\\(|`)[[:space:]]*(sudo[[:space:]]+)?git([[:space:]]+-[^[:space:]]+([[:space:]]+[^-[:space:]][^[:space:]]*)?)*[[:space:]]+' +
  rest +
  '([^[:alnum:]_-]|$)'

const deny = (reason: string) => {
  const out = JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  })
  if (out.includes("'")) throw new Error('a refusal cannot hold a single quote')
  return "  printf '%s' '" + out + "'"
}

/**
 * A `PreToolUse` hook that refuses a shell `git add`, `git commit` or `git push`
 * with `REFUSAL`, and a `git worktree add` with `WORKTREE_REFUSAL`. Hooks run
 * before the permission rules, so the agent hears the sentence; `DEFAULT_DENY`
 * stays behind it as the wall, for a command the pattern misses. Plain `sh`,
 * `sed` and `grep`, written into Cockpit's home: a packaged app has no `node`
 * on its PATH to give it.
 */
export function refusalHook(): string {
  ensureHome()
  const dir = join(COCKPIT_HOME, 'hooks')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'git-refusal.sh')
  const script = [
    '#!/bin/sh',
    '# Written by Cockpit (core gitHook.ts) at every launch; edits do not last.',
    // The command as JSON-escaped text: a newline in it is the two characters \n.
    "cmd=$(sed -E 's/.*\"command\":\"(([^\"\\\\]|\\\\.)*)\".*/\\1/')",
    "if printf '%s' \"$cmd\" | grep -Eq '" + gitCommand('(add|commit|push|stage)') + "'; then",
    deny(REFUSAL),
    "elif printf '%s' \"$cmd\" | grep -Eq '" + gitCommand('worktree[[:space:]]+add') + "'; then",
    deny(WORKTREE_REFUSAL),
    'fi',
    'exit 0',
    '',
  ].join('\n')
  writeFileSync(file, script)
  chmodSync(file, 0o755)
  return file
}
