import type { Conversation, Workspace } from '@cockpit/shared'
import { run } from './exec.js'
import { recordTouch } from './journal.js'
import * as remote from './remote.js'
import { getWorkspace } from './registry.js'

/**
 * §7 — an agent's hands in a repository on another machine (remote.ts).
 *
 * The engine's own Read, Edit and Bash reach the disk it runs on and nothing
 * else, so a project-wide conversation over two repositories here and one on
 * a VPS gets these beside them: the same verbs, each naming the repository,
 * each going over the core's SSH connection and confined to that folder.
 * Hosted on Cockpit's own MCP server, like the memory tools: the core is the
 * one process that knows which conversation is asking and where its
 * repositories are.
 *
 * Reading, searching and editing are allowed outright, as Edit is: Undo takes
 * an edit back, there as here. A command is asked as Bash is (`autoAllow`).
 */

const READ = 'remote_read'
const WRITE = 'remote_write'
const EDIT = 'remote_edit'
const FILES = 'remote_files'
const GREP = 'remote_grep'
const RUN = 'remote_run'

export const NAMES = [READ, WRITE, EDIT, FILES, GREP, RUN]
export const TOOL_NAMES = NAMES.map((n) => 'mcp__cockpit__' + n)
/** The one that may be asked, so the one left out of `--allowedTools`. */
export const RUN_TOOL = 'mcp__cockpit__' + RUN

const OUT_MAX = 30_000

const repoArg = {
  type: 'string',
  description: 'The repository, by its name in the project (as the system prompt lists it).',
}

export const TOOLS = [
  {
    name: READ,
    description:
      'Read a file of a repository on another machine (your Read tool cannot see it). Lines come back numbered like Read. ' +
      'Read before you edit: remote_edit needs the exact text.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: repoArg,
        path: { type: 'string', description: 'Path relative to the repository root.' },
        offset: { type: 'number', description: 'First line to read, from 1.' },
        limit: { type: 'number', description: 'How many lines (default 2000).' },
      },
      required: ['repo', 'path'],
    },
  },
  {
    name: EDIT,
    description:
      'Replace exact text in a file of a repository on another machine, like Edit. old_string must match the file exactly and only once, ' +
      'unless replace_all is true. Refused if the file changed since it was read here.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: repoArg,
        path: { type: 'string' },
        old_string: { type: 'string' },
        new_string: { type: 'string' },
        replace_all: { type: 'boolean' },
      },
      required: ['repo', 'path', 'old_string', 'new_string'],
    },
  },
  {
    name: WRITE,
    description: 'Write a whole file in a repository on another machine, like Write: creates it, or replaces it entirely. Prefer remote_edit for a change.',
    inputSchema: {
      type: 'object',
      properties: { repo: repoArg, path: { type: 'string' }, content: { type: 'string' } },
      required: ['repo', 'path', 'content'],
    },
  },
  {
    name: FILES,
    description:
      'List the files of a repository on another machine, tracked or not (ignored ones left out), like Glob. ' +
      'pattern is a glob such as "src/**/*.ts"; without it, every file.',
    inputSchema: {
      type: 'object',
      properties: { repo: repoArg, pattern: { type: 'string' } },
      required: ['repo'],
    },
  },
  {
    name: GREP,
    description:
      'Search the files of a repository on another machine with git grep (extended regex), like Grep. Returns path:line:text.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: repoArg,
        pattern: { type: 'string', description: 'An extended regular expression.' },
        path: { type: 'string', description: 'Only under this path or glob, relative to the root.' },
        ignore_case: { type: 'boolean' },
      },
      required: ['repo', 'pattern'],
    },
  },
  {
    name: RUN,
    description:
      'Run a shell command in a repository on another machine, in its root folder, like Bash. A login shell, so the PATH is the one a person there has. ' +
      'Never git add, commit or push: the person does those.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: repoArg,
        command: { type: 'string' },
        timeout_ms: { type: 'number', description: 'Default 120000, at most 600000.' },
      },
      required: ['repo', 'command'],
    },
  },
]

/** The conversation's repositories that are on another machine. */
export function reposOf(c: Pick<Conversation, 'workspaceIds'>): Workspace[] {
  return c.workspaceIds.map((id) => getWorkspace(id)).filter((w): w is Workspace => !!w?.remote)
}

export function available(c: Pick<Conversation, 'workspaceIds'>): boolean {
  return reposOf(c).length > 0
}

/** By name; the only one when there is only one and none was named. */
function pick(c: Conversation, name: unknown): Workspace | string {
  const all = reposOf(c)
  const n = typeof name === 'string' ? name.trim() : ''
  const hit = all.find((w) => w.name === n) ?? all.find((w) => w.name.toLowerCase() === n.toLowerCase())
  if (hit) return hit
  if (!n && all.length === 1) return all[0]!
  return 'No repository on another machine is called "' + n + '" in this conversation. It has: ' + (all.map((w) => w.name).join(', ') || 'none') + '.'
}

/**
 * Whether a command there may run without the person. As Bash here would in
 * the same mode: only when they chose not to be asked (bypassPermissions).
 * Every other mode asks, as Bash does for anything but a plain read, and the
 * reads have tools of their own that never ask.
 */
export function autoAllow(c: Conversation, tool: string, input: Record<string, unknown>, mode: string | undefined): boolean {
  if (tool !== RUN_TOOL || mode !== 'bypassPermissions') return false
  return typeof pick(c, input.repo) !== 'string'
}

/**
 * The person's git steps, wherever they sit in a command line: after `;`,
 * `&&`, `|` or a new line, behind options (`git -C x commit`) or inside a
 * `sh -c '…'`. Loose on purpose (`git log --grep push` is caught too): a
 * guard so the agent is told no, not the boundary. The approval is that.
 */
const PERSON_GIT = /\bgit\b[^;&|\n]*?\s(add|commit|push)(?=$|[\s;&|'")])/m

export function personGit(command: string): boolean {
  return PERSON_GIT.test(command)
}

/** What the engine is told about them, in its system prompt. */
/**
 * How long a launch waits for a repository's instruction files over SSH. Past
 * it the engine starts with the repository named and its files unread: they
 * are a help, and the remote tools can still read them.
 */
const INSTRUCTIONS_WAIT = 6_000

export async function rules(c: Pick<Conversation, 'workspaceIds'>): Promise<string> {
  const all = reposOf(c)
  if (!all.length) return ''
  const lines = await Promise.all(
    all.map(async (w) => {
      const r = w.remote!
      const notes = await Promise.race([
        remote.instructions(w.path).catch(() => ''),
        new Promise<string>((done) => setTimeout(() => done(''), INSTRUCTIONS_WAIT).unref?.()),
      ])
      return (
        '- "' + w.name + '": ' + r.target + ':' + r.path +
        (w.off?.includes('git') ? ' (git is switched off for it in Cockpit: it has no branch map)' : '') +
        (notes ? '\n  Its instruction files:\n' + notes.split('\n').map((l) => '  ' + l).join('\n') : '')
      )
    }),
  )
  return [
    'Some repositories of this conversation are on another machine, reached over SSH:',
    ...lines,
    'Your Read, Edit, Write, Glob, Grep and Bash tools cannot see them: the local folder each one has is empty and stands in for it. ' +
      'Work in them only with the remote_read, remote_edit, remote_write, remote_files, remote_grep and remote_run tools, naming the repository. ' +
      'Never write into a stand-in folder, with Write, Edit or Bash: nothing written there reaches the server. ' +
      'Their git state appears in the branch map like any other repository.',
  ].join('\n')
}

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean }
const text = (t: string, isError = false): Result => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) })

/** `**`, `*` and `?` as a regular expression over `/`-separated paths. */
function globRe(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!
    if (ch === '*' && glob[i + 1] === '*') {
      re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'
      i += glob[i + 2] === '/' ? 2 : 1
    } else if (ch === '*') re += '[^/]*'
    else if (ch === '?') re += '[^/]'
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp('^' + re + '$')
}

function cut(s: string): string {
  return s.length > OUT_MAX ? s.slice(0, OUT_MAX) + '\n… cut at ' + OUT_MAX + ' characters' : s
}

/**
 * §16 — the snapshot of a conversation's repositories on another machine,
 * taken before its turn. The engine starts without waiting for it (over SSH
 * it is seconds), and since these tools are its only way in to those
 * repositories, they are what waits: nothing reaches one before its
 * checkpoint exists. Reads wait too, which costs nothing past the first.
 */
const snapshots = new Map<string, Promise<unknown>>()

export function holdUntil(sessionId: string, snapshot: Promise<unknown>): void {
  const p = snapshot.catch(() => {})
  snapshots.set(sessionId, p)
  void p.then(() => {
    if (snapshots.get(sessionId) === p) snapshots.delete(sessionId)
  })
}

export async function call(c: Conversation, name: string, args: Record<string, unknown>): Promise<Result> {
  await snapshots.get(c.id)
  const w = pick(c, args.repo)
  if (typeof w === 'string') return text(w, true)
  const str = (k: string) => (typeof args[k] === 'string' ? (args[k] as string) : '')
  const path = str('path').replace(/^\.?\/+/, '')
  const touched = () => {
    recordTouch(w.id, path, { kind: 'agent', engine: c.engine, sessionId: c.id }, c.id)
    remote.nudge()
  }
  try {
    switch (name) {
      case READ: {
        if (!path) return text('Name a file: `path` is empty.', true)
        const r = await remote.read(w.path, path)
        if (r.binary) return text('That file is binary.')
        const from = Math.max(1, Math.floor(Number(args.offset) || 1))
        const count = Math.max(1, Math.floor(Number(args.limit) || 2000))
        const lines = r.content.split('\n')
        const out = lines
          .slice(from - 1, from - 1 + count)
          .map((l, i) => String(from + i).padStart(6) + '\t' + (l.length > 2000 ? l.slice(0, 2000) + '…' : l))
          .join('\n')
        return text((out || '(empty)') + (r.truncated ? '\n… the file is larger than 2 MB; the rest was not read.' : ''))
      }
      case WRITE: {
        if (!path) return text('Name a file: `path` is empty.', true)
        await remote.write(w.path, path, str('content'), null)
        touched()
        return text('Wrote ' + path + ' in ' + w.name + '.')
      }
      case EDIT: {
        if (!path) return text('Name a file: `path` is empty.', true)
        const old = str('old_string')
        if (!old) return text('old_string is empty.', true)
        const r = await remote.read(w.path, path)
        if (r.binary || r.truncated) return text('That file cannot be edited this way (binary or over 2 MB).', true)
        const n = r.content.split(old).length - 1
        if (!n) return text('old_string is not in ' + path + '. Read the file again and copy the text exactly.', true)
        if (n > 1 && args.replace_all !== true) {
          return text('old_string is in ' + path + ' ' + n + ' times. Give more of the surrounding text, or set replace_all.', true)
        }
        const next = args.replace_all === true ? r.content.split(old).join(str('new_string')) : r.content.replace(old, () => str('new_string'))
        const done = await remote.write(w.path, path, next, r.mtimeMs)
        if (!done.ok) return text(path + ' changed on that machine while this edit was made. Read it again.', true)
        touched()
        return text('Edited ' + path + ' in ' + w.name + (n > 1 ? ' (' + n + ' places).' : '.'))
      }
      case FILES: {
        const all = await remote.files(w.path)
        const pat = str('pattern').trim()
        const re = pat ? globRe(pat.replace(/^\.?\/+/, '')) : null
        const hits = re ? all.filter((f) => re.test(f) || (!pat.includes('/') && re.test(f.split('/').pop()!))) : all
        if (!hits.length) return text('No files match.')
        return text(cut(hits.slice(0, 1000).join('\n') + (hits.length > 1000 ? '\n… and ' + (hits.length - 1000) + ' more' : '')))
      }
      case GREP: {
        const pattern = str('pattern')
        if (!pattern) return text('pattern is empty.', true)
        const gargs = ['grep', '-n', '-I', '--untracked', '-E', ...(args.ignore_case === true ? ['-i'] : []), '-e', pattern]
        if (path) gargs.push('--', path)
        const r = await run('git', gargs, { cwd: w.path, timeoutMs: 30_000 })
        if (r.code === 1 && !r.stderr.trim()) return text('No matches.')
        if (!r.ok) return text(r.stderr.trim() || 'git grep failed.', true)
        const lines = r.stdout.split('\n').filter(Boolean)
        return text(cut(lines.slice(0, 400).join('\n') + (lines.length > 400 ? '\n… and ' + (lines.length - 400) + ' more lines' : '')))
      }
      case RUN: {
        const command = str('command').trim()
        if (!command) return text('command is empty.', true)
        if (personGit(command)) {
          return text('git add, commit and push are the person\'s to do. Say in your recap what is ready to commit.', true)
        }
        const ms = Math.min(600_000, Math.max(1_000, Number(args.timeout_ms) || 120_000))
        const r = await remote.shell(w.path, command, ms)
        remote.nudge()
        const out = [r.stdout.trimEnd(), r.stderr.trimEnd()].filter(Boolean).join('\n')
        const tail = r.code === 124 ? '\n(timed out after ' + ms + ' ms)' : r.ok ? '' : '\n(exit ' + r.code + ')'
        return text(cut(out || '(no output)') + tail, !r.ok)
      }
      default:
        return text('Unknown tool: ' + name, true)
    }
  } catch (e) {
    return text((e as Error).message, true)
  }
}
