import { defaultBranch, git } from './git.js'
import { allWorkspaces, getWorkspace } from './registry.js'

/**
 * §6 — the branch map: where this work lives, said by git rather than noted.
 *
 * A fresh conversation's first question is "what is this branch, and where is
 * its code?". The memory experiment (27 Nov) found that most of what the memory
 * won came from that orientation, and that an agent with no way to see it read
 * "the code we edited in this branch" as nothing at all. Agents had been noting
 * it by hand ("component X lives in Y"): a copy that went stale the moment the
 * code moved, and the largest share of what a tidy retires.
 *
 * So Cockpit says it, from git, at the opening: per repository, the branch, the
 * commits since its base, and the files changed, uncommitted ones marked.
 * Always true, costs no agent a note, and the memory is left to what git
 * cannot know: why, what was rejected, what the person asked for.
 */

/** Per repository. Past these the rest is counted, by folder. */
const MAX_FILES = 40
const MAX_COMMITS = 6
/** A subject is a title here: some are a paragraph on one line. */
const SUBJECT_MAX = 90
const TIMEOUT = 8_000

export const MAP_HEADING = '# This branch'

interface Repo {
  path: string
  name: string
  base: string | null
}

/** The map for a conversation's checkouts; empty when nothing differs from the base. */
export async function forWorkspaces(workspaceIds: string[]): Promise<string> {
  const repos: Repo[] = []
  for (const id of workspaceIds) {
    const w = getWorkspace(id)
    if (!w || w.kind === 'group' || !w.git) continue
    repos.push({ path: w.path, name: w.repoName || w.name, base: w.git.base })
  }
  return render(repos)
}

/** The same, for checkouts known only by path (the tidy's). */
export async function forPaths(paths: string[]): Promise<string> {
  const all = allWorkspaces()
  return render(
    paths.map((p) => {
      const w = all.find((x) => x.path === p)
      return { path: p, name: w?.repoName || w?.name || p.split('/').pop() || p, base: w?.git?.base ?? null }
    }),
  )
}

async function render(repos: Repo[]): Promise<string> {
  const parts = (await Promise.all(repos.map(one))).filter(Boolean)
  if (!parts.length) return ''
  return [
    MAP_HEADING,
    'What git shows, at the start of this conversation: per repository, the branch, its commits since the base and',
    'the files it changed (* = not committed yet). Cockpit keeps this; do not note it in the memory.',
    '',
    parts.join('\n\n'),
  ].join('\n')
}

async function one(r: Repo): Promise<string> {
  const branch = (await git(r.path, ['rev-parse', '--abbrev-ref', 'HEAD'], TIMEOUT)).stdout.trim()
  if (!branch) return ''
  const base = r.base || (await defaultBranch(r.path))
  const onBase = branch === base
  // Against the remote's base when there is one: a local base left behind
  // would count the whole of everyone else's work as this branch's.
  let fork = ''
  if (!onBase) {
    for (const ref of ['origin/' + base, base]) {
      const mb = await git(r.path, ['merge-base', 'HEAD', ref], TIMEOUT)
      if (mb.ok && mb.stdout.trim()) {
        fork = mb.stdout.trim()
        break
      }
    }
  }
  const [log, changed, status] = await Promise.all([
    fork ? git(r.path, ['log', '--format=%s', fork + '..HEAD'], TIMEOUT) : Promise.resolve(null),
    // Against the fork point, working tree included: committed and not, in one.
    fork ? git(r.path, ['diff', '--name-status', '--no-renames', fork], TIMEOUT) : Promise.resolve(null),
    git(r.path, ['status', '--porcelain', '--untracked-files=all'], TIMEOUT),
  ])
  const subjects = log?.ok ? log.stdout.split('\n').filter(Boolean) : []
  const files = new Map<string, string>()
  if (changed?.ok) {
    for (const l of changed.stdout.split('\n')) {
      const m = /^([AMDT])\t(.+)$/.exec(l)
      if (m) files.set(m[2]!, m[1]!)
    }
  }
  const dirty = new Set<string>()
  if (status.ok) {
    for (const l of status.stdout.split('\n')) {
      if (l.length < 4) continue
      const path = l.slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, '')
      dirty.add(path)
      if (!files.has(path)) files.set(path, l.startsWith('??') ? 'A' : l[1] === 'D' || l[0] === 'D' ? 'D' : 'M')
    }
  }
  if (!subjects.length && !files.size) return ''

  const out: string[] = [
    '## ' + r.name + ' · ' + branch +
      (onBase ? ' (the base itself)' : ', ' + subjects.length + ' commit' + (subjects.length === 1 ? '' : 's') + ' since ' + base),
  ]
  if (subjects.length) {
    const clip = (t: string) => (t.length > SUBJECT_MAX ? t.slice(0, SUBJECT_MAX - 1).replace(/[\s,;:.]+\S*$/, '') + '…' : t)
    out.push('Commits, newest first: ' + subjects.slice(0, MAX_COMMITS).map(clip).join(' · ') +
      (subjects.length > MAX_COMMITS ? ' · … ' + (subjects.length - MAX_COMMITS) + ' older' : ''))
  }
  if (files.size) out.push(...grouped(files, dirty))
  return out.join('\n')
}

/**
 * The files, one line per folder: "src/components/cp/project/: BillingMatrix.vue M*, …".
 * A path per line said the folder again on every line. A branch too big to
 * list whole lists what is not committed yet (the work in hand) and counts
 * the rest by folder: a cut-off alphabetical list kept the root's files and
 * dropped the folders the work was in.
 */
function grouped(files: Map<string, string>, dirty: Set<string>): string[] {
  const all = [...files.keys()].sort()
  const head = ['Changed (A added, M modified, D deleted):']
  if (all.length <= MAX_FILES) return [...head, ...byFolder(all, files, dirty)]
  const open = all.filter((p) => dirty.has(p)).slice(0, MAX_FILES)
  const done = all.filter((p) => !dirty.has(p))
  const counts = new Map<string, number>()
  for (const p of done) {
    const d = p.split('/').slice(0, -1).slice(0, 3).join('/') || './'
    counts.set(d, (counts.get(d) ?? 0) + 1)
  }
  const top = [...counts].sort((x, y) => y[1] - x[1])
  return [
    ...head,
    ...(open.length ? byFolder(open, files, dirty) : []),
    '- committed, ' + done.length + ' files: ' +
      top.slice(0, 20).map(([d, n]) => d + ' (' + n + ')').join(', ') +
      (top.length > 20 ? ', … ' + (top.length - 20) + ' more folders' : ''),
  ]
}

function byFolder(paths: string[], files: Map<string, string>, dirty: Set<string>): string[] {
  const byDir = new Map<string, string[]>()
  for (const p of paths) {
    const i = p.lastIndexOf('/')
    const dir = i === -1 ? '' : p.slice(0, i + 1)
    byDir.set(dir, [...(byDir.get(dir) ?? []), p.slice(i + 1) + ' ' + files.get(p) + (dirty.has(p) ? '*' : '')])
  }
  return [...byDir].map(([dir, names]) => '- ' + (dir || './') + ': ' + names.join(', '))
}
