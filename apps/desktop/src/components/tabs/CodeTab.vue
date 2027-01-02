<script lang="ts">
import { Compartment, type EditorState as CMState } from '@codemirror/state'
import type { BlameCommit } from '@cockpit/shared'
import { blameGutter } from '../../core/blame.js'

/**
 * One open file. Off screen it keeps the editor as it was left — text, caret,
 * undo — and how far down it was, so coming back to it is coming back, not
 * opening it again. Only a tab with an edit not saved trusts what it kept; a
 * clean one reads the disk again on the way back, since an agent may have
 * written there meanwhile.
 */
interface OpenFile {
  path: string
  /** When the disk's copy was read: a save refuses if the file moved since. */
  mtime: number | null
  dirty: boolean
  es: CMState | null
  scroll: number
}

/**
 * Per workspace: the files open in the Code tab, in the order of their tabs,
 * and the one on screen. Leaving the tab or the workspace is looking
 * elsewhere, not closing them. Kept for as long as the window, not past it.
 */
const opened = new Map<string, { files: OpenFile[]; active: string | null }>()

/**
 * A kept editor outlives the mount that made it — the Code tab closes when
 * the Diff is looked at — so its keys and its gutter reach whichever mount is
 * on screen now, not the one they were built in.
 */
const live: {
  save?: () => void
  edited?: () => void
  blamed?: (c: BlameCommit) => void
  /** The tabs of the workspace on screen, which `opened` only holds once it is left. */
  files?: () => OpenFile[]
} = {}

/**
 * The files with an edit typed and not saved, in every workspace. Nothing
 * else keeps a copy, so whatever reloads the window (switching service) asks
 * about these first.
 */
export function unsavedEdits(): string[] {
  const all = [...(live.files?.() ?? []), ...[...opened.values()].flatMap((o) => o.files)]
  return [...new Set(all.filter((f) => f.dirty).map((f) => f.path))]
}
const langCompartment = new Compartment()
const blameCompartment = new Compartment()
const blameExt = blameGutter((c) => live.blamed?.(c))

/** Per workspace: which folders of the tree were open, and how far down it was. */
const trees = new Map<string, { open: Set<string>; scroll: number }>()
</script>

<script setup lang="ts">
import { computed, markRaw, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, toRaw, watch, type Ref } from 'vue'
import { EditorView, keymap, lineNumbers, highlightActiveLine } from '@codemirror/view'
import { EditorState } from '@codemirror/state'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import type { FileEntry, Workspace } from '@cockpit/shared'
import {
  ChevronDown, ChevronRight, Code, Copy, CopyX, Eye, FileCode, FilePlus, Folder, FolderOpen, FolderPlus, FolderTree, GitCommitVertical,
  PenLine, Save, Search, Trash2, UserPen, X,
} from '@lucide/vue'
import MarkdownPreview from '../MarkdownPreview.vue'
import Splitter from '../Splitter.vue'
import {
  LAYOUT_DEFAULTS, LAYOUT_LIMITS, changeCount, client, goTo, guard, layout, openCommits, openContextMenu, pickSpanRepo, repoOfFile, revealLabel,
  resetPlaceWidth, savePlaceWidth, setColumnWidth, state, stopFilesOnProtected, stopSaveOnProtected, toast, openIn as openWith, remoteCore,
} from '../../core/store.js'
import type { MenuItem } from '../../core/store.js'
import { buildMarks, changeMarks, noMarks, setMarks } from '../../core/changeMarks.js'
import { cockpitTheme, languageFor } from '../../core/editor.js'
import { editorFind, findInEditor, useFindKey } from '../../core/find.js'
import { blameMarks, blameOn } from '../../core/blame.js'
import FileIcon from '../FileIcon.vue'

/**
 * §12 — "Périmètre assumé : voir, naviguer, éditer manuellement. Pas de
 * complétion, pas de navigation sémantique."
 * §12 — "l'arbre de fichiers n'est pas la navigation principale" — it is here
 * for occasional exploration; ⇧⇧ and search do the real work.
 */

const props = defineProps<{ workspace: Workspace }>()

/* ── the tree against the editor ──────────────────────────────────────────
 *
 * Beside it when there is room, with a handle between them whose place
 * belongs to the place (see `savePlaceWidth`). Under 620px there is no beside
 * left, and the tree becomes one more tab, pinned before the open files: the
 * screen is the files, or one of them. Stacking them instead left the file a
 * few clipped lines under a tree you were done with.
 *
 * Measured here rather than by a container query: opening a file has to know
 * which of the two it is doing.
 */
const root = ref<HTMLElement | null>(null)
const narrow = ref(false)
/** Narrow only: the file is open over the tree. */
const drilled = ref(false)
/** Narrow, with files open: the tree's own tab is the one on screen. */
const treeOut = computed(() => narrow.value && !drilled.value && files.value.length > 0)
const panelW = ref(0)
const treeMax = computed(() => Math.max(LAYOUT_LIMITS.tree.min, Math.min(LAYOUT_LIMITS.tree.max, panelW.value - 320)))
const treeW = computed(() => Math.min(layout.tree, treeMax.value))
/** Where the line holds on the way past: half, and the default. */
const treeSnaps = computed(() => [Math.round(panelW.value / 2), LAYOUT_DEFAULTS.tree])

let ro: ResizeObserver | null = null
onMounted(() => {
  ro = new ResizeObserver(([e]) => {
    if (!e) return
    narrow.value = e.contentRect.width < 620
    panelW.value = e.contentRect.width
  })
  if (root.value) ro.observe(root.value)
})
onBeforeUnmount(() => ro?.disconnect())

interface Node {
  entry: FileEntry
  depth: number
  expanded: boolean
  children: Node[] | null
}

const roots = ref<Node[]>([])
/**
 * The tree each workspace last showed, drawn again the moment it is switched
 * back to and read afresh behind it. Waiting for the read left the previous
 * repository's files on screen, which looked like the switch had not happened.
 */
const shown = new Map<string, Node[]>()
const treeScroll = ref<HTMLElement | null>(null)
/** The workspace `roots` was read for — none until the first read lands. */
let treeFor: string | null = null
/** The tabs of this workspace, in order. */
// Cast: the kept editor is marked raw, so it is not unwrapped as the type says.
const files = ref<OpenFile[]>([]) as Ref<OpenFile[]>
/** The one on screen. */
const openPath = ref<string | null>(null)
/**
 * The repository the open file is in, and its path there. The workspace itself
 * when it is one; at a topic's, a group's or the project's folder, the
 * checkout under it holding the file — what git, blame and protection ask.
 */
const owner = computed(() => (openPath.value ? repoOfFile(props.workspace, openPath.value) : null))
const cur = computed(() => files.value.find((f) => f.path === openPath.value) ?? null)
const dirty = computed({
  get: () => cur.value?.dirty ?? false,
  set: (v) => cur.value && (cur.value.dirty = v),
})
const host = ref<HTMLElement | null>(null)
const view = shallowRef<EditorView | null>(null)
useFindKey(() => editorFind(view.value))
/** Bumped on every edit and every open, so what reads the document follows it. */
const docTick = ref(0)


async function loadDir(rel: string): Promise<FileEntry[]> {
  const r = await guard(() => client.call('fs.list', { workspaceId: props.workspace.id, rel }))
  return r ?? []
}

/** Where this workspace's tree and tabs were left, kept for the way back. */
/** The folders open in a tree, by path. */
function openIn(nodes: Node[]): Set<string> {
  const open = new Set<string>()
  const walk = (list: Node[]) => {
    for (const n of list) {
      if (!n.expanded) continue
      open.add(n.entry.path)
      if (n.children) walk(n.children)
    }
  }
  walk(nodes)
  return open
}

function leave(workspaceId: string) {
  const open = openIn(roots.value)
  // Left before the tree came in: what was kept still stands.
  if (treeFor === workspaceId) {
    trees.set(workspaceId, { open, scroll: treeScroll.value?.scrollTop ?? 0 })
    shown.set(workspaceId, roots.value)
  }
  if (filesFor !== workspaceId) return
  stash()
  opened.set(workspaceId, { files: toRaw(files.value).map((f) => toRaw(f)), active: openPath.value })
}

/** The workspace `files` belongs to — none while another one's are coming in. */
let filesFor: string | null = null

async function loadRoot() {
  treeFor = null
  filesFor = null
  openPath.value = null
  image.value = null
  view.value?.destroy()
  view.value = null
  const id = props.workspace.id
  const kept = opened.get(id)
  files.value = kept?.files ?? []
  filesFor = id
  drilled.value = false
  // Back where it was left, while the tree is still being read — once
  // mounted: on the way into the tool the editor has nowhere to go yet.
  const active = kept?.active
  if (active) {
    drilled.value = true
    void nextTick(() => show(active))
  }
  const tree = trees.get(id)
  const before = shown.get(id)
  roots.value = before ?? []
  if (before) {
    treeFor = id
    if (tree) void nextTick(() => treeScroll.value && (treeScroll.value.scrollTop = tree.scroll))
  }
  const entries = await loadDir('.')
  const nodes = entries.map((e): Node => ({ entry: e, depth: 0, expanded: false, children: null }))
  // Over a tree already drawn, what is open is what is open on screen now: a
  // folder clicked while this was being read stays the way it was clicked.
  const open = before && props.workspace.id === id ? openIn(roots.value) : tree?.open
  if (open?.size) await reopen(nodes, open)
  if (props.workspace.id !== id) return
  roots.value = nodes
  treeFor = props.workspace.id
  if (tree && !before) void nextTick(() => treeScroll.value && (treeScroll.value.scrollTop = tree.scroll))
  takeRequest()
}

/** A file the palette asked for, once this is the workspace it is in. */
function takeRequest() {
  const r = state.codeRequest
  if (!r || r.workspaceId !== props.workspace.id || filesFor !== props.workspace.id) return
  state.codeRequest = null
  goToFile(r.path, r.line)
}

/**
 * Every way of opening a file comes through here. A file already open is
 * turned to, not read again — that would put the disk's copy over what was
 * typed; any other gets a tab of its own at the end, as a browser does.
 */
function goToFile(path: string, line: number | null = null) {
  drill(true)
  if (path === openPath.value && view.value) {
    if (line) toLine(view.value, line)
    return
  }
  if (!files.value.some((f) => f.path === path)) {
    files.value.push({ path, mtime: null, dirty: false, es: null, scroll: 0 })
  }
  void show(path, line)
}

/** A tab is the same tab once its file is renamed. */
const tabKeys = new WeakMap<OpenFile, number>()
let tabCount = 0
function tabKey(f: OpenFile): number {
  const raw = toRaw(f)
  if (!tabKeys.has(raw)) tabKeys.set(raw, ++tabCount)
  return tabKeys.get(raw)!
}

/** What is on screen, kept in its tab while another one is looked at. */
function stash() {
  const v = view.value
  const f = cur.value
  if (!v || !f) return
  f.es = markRaw(v.state)
  f.scroll = v.scrollDOM.scrollTop
}

/** A tab, closed. An edit not saved in it is asked for first: nothing else
 *  keeps it, as the Diff's question says. */
function closeFile(path: string) {
  const f = files.value.find((x) => x.path === path)
  if (!f) return
  if (!f.dirty) return drop(path)
  state.pendingConfirm = {
    title: 'Drop your edit?',
    body: ['What you typed in ' + baseName(path) + ' is not saved, and nothing keeps a copy of it.'],
    verb: 'Drop the edit',
    cancel: 'Keep editing',
    done: 'Edit dropped',
    danger: true,
    run: async () => {
      drop(path)
      return true
    },
  }
}

/** Gone from the bar; the one on screen gives way to its right-hand
 *  neighbour, or its left when it was the last. */
function drop(path: string) {
  const i = files.value.findIndex((x) => x.path === path)
  if (i < 0) return
  if (naming.value?.tab && naming.value.path === path) naming.value = null
  files.value.splice(i, 1)
  if (openPath.value !== path) return
  const next = files.value[i] ?? files.value[i - 1]
  if (next) return void show(next.path)
  openPath.value = null
  image.value = null
  view.value?.destroy()
  view.value = null
  drill(false)
}

/** Over the tree, or back to it. Hidden, the editor measured nothing; shown
 *  again, it has to find its size. */
function drill(on: boolean) {
  drilled.value = on
  if (on) requestAnimationFrame(() => view.value?.requestMeasure())
}
/** The tree's tab: opened at the file that was on screen. */
async function showTree() {
  const path = openPath.value
  drill(false)
  if (!path) return
  await unfold(path)
  await nextTick()
  treeScroll.value?.querySelector('.node.on')?.scrollIntoView({ block: 'nearest' })
}
// Narrowed with a file on screen, that file stays the screen.
watch(narrow, (n) => {
  if (n) drill(!!openPath.value)
})

/** A search hit is a line, not a file: land on it, in the middle of the
 *  screen, where the eye is already going. */
function toLine(v: EditorView, line: number) {
  const at = v.state.doc.line(Math.min(Math.max(line, 1), v.state.doc.lines))
  v.dispatch({ selection: { anchor: at.from }, effects: EditorView.scrollIntoView(at.from, { y: 'center' }) })
  v.focus()
}

async function toggle(node: Node) {
  if (node.entry.kind !== 'dir') {
    goToFile(node.entry.path)
    return
  }
  node.expanded = !node.expanded
  if (node.expanded && !node.children) {
    const entries = await loadDir(node.entry.path)
    node.children = entries.map((e) => ({ entry: e, depth: node.depth + 1, expanded: false, children: null }))
  }
}

/** The folders that were open, open again — gone ones are simply not there. */
async function reopen(nodes: Node[], open: Set<string>): Promise<void> {
  await Promise.all(
    nodes.map(async (n) => {
      if (n.entry.kind !== 'dir' || !open.has(n.entry.path)) return
      const entries = await loadDir(n.entry.path)
      n.children = entries.map((e) => ({ entry: e, depth: n.depth + 1, expanded: false, children: null }))
      n.expanded = true
      await reopen(n.children, open)
    }),
  )
}

/**
 * The tree read again after something in it moved, with the same folders open
 * (`now` says where one of them went, or null when it is gone).
 */
async function reread(now: (path: string) => string | null = (p) => p) {
  const id = props.workspace.id
  const nodes = (await loadDir('.')).map((e): Node => ({ entry: e, depth: 0, expanded: false, children: null }))
  const open = new Set([...openIn(roots.value)].map(now).filter((p): p is string => p !== null))
  await reopen(nodes, open)
  if (props.workspace.id === id) roots.value = nodes
}

function flatten(nodes: Node[]): Node[] {
  const out: Node[] = []
  for (const n of nodes) {
    out.push(n)
    if (n.expanded && n.children) out.push(...flatten(n.children))
  }
  return out
}

/**
 * An image is looked at, not edited: its bytes come over as they are and it
 * opens straight into the same stage an SVG's preview uses, with no editor
 * behind it and nothing to save.
 */
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico'])
const image = ref<{ url: string | null; bytes: number } | null>(null)

function isImage(path: string): boolean {
  return IMAGE_EXT.has(path.split('.').pop()?.toLowerCase() ?? '')
}

/** Everything an editor of `path` is made of. */
function extensionsFor(path: string) {
  return [
    // Before the numbers: who, then which line, then the line.
    blameCompartment.of(blameOn.value ? blameExt : []),
    lineNumbers(),
    history(),
    highlightActiveLine(),
    keymap.of([
      ...defaultKeymap,
      ...historyKeymap,
      indentWithTab,
      { key: 'Mod-s', preventDefault: true, run: () => (live.save?.(), true) },
    ]),
    langCompartment.of(languageFor(path)),
    cockpitTheme,
    findInEditor,
    changeMarks,
    EditorView.updateListener.of((u) => {
      if (u.docChanged) live.edited?.()
    }),
  ]
}

/**
 * A tab, put on screen. The one it replaces stays on screen until this one is
 * ready, and is kept in its own tab only then — so a quick second click wins
 * over a slow first one, and nothing typed meanwhile is lost.
 */
let showSeq = 0
async function show(path: string, line: number | null = null) {
  const id = props.workspace.id
  const seq = ++showSeq
  const f = files.value.find((x) => x.path === path)
  if (!f) return
  const ready = () => seq === showSeq && props.workspace.id === id && f.path === path && files.value.includes(f)

  if (isImage(path)) {
    const r = await guard(() => client.call('fs.readImage', { workspaceId: id, rel: path }))
    if (!ready()) return
    if (!r) return void drop(path)
    stash()
    openPath.value = path
    f.mtime = r.mtimeMs
    view.value?.destroy()
    view.value = null
    image.value = { url: r.data ? 'data:' + r.mediaType + ';base64,' + r.data : null, bytes: r.bytes }
    return
  }

  // An edit not saved comes back as it was left, with the mtime it was
  // opened at — so a save still refuses if the file moved since.
  let es = f.dirty ? f.es : null
  if (!es) {
    const r = await guard(() => client.call('fs.read', { workspaceId: id, rel: path }))
    if (!ready()) return
    if (!r) return void drop(path)
    const doc = r.binary ? '' : r.content
    f.mtime = r.mtimeMs
    // The disk as it was left: the same editor, its undo with it.
    if (f.es && f.es.doc.toString() === doc) es = f.es
    else {
      const anchor = Math.min(f.es?.selection.main.head ?? 0, doc.length)
      es = EditorState.create({ doc, selection: { anchor }, extensions: extensionsFor(path) })
    }
  }
  const el = host.value
  if (!el) return
  stash()
  openPath.value = path
  image.value = null
  view.value?.destroy()
  const v = new EditorView({ parent: el, state: es })
  view.value = v
  // Authors may have been switched while this one was off screen.
  v.dispatch({ effects: blameCompartment.reconfigure(blameOn.value ? blameExt : []) })
  docTick.value++
  // Blame reads the disk; over a kept edit its lines would be off by what was typed.
  if (!f.dirty) {
    if (blameOn.value) void loadBlame()
    void loadMarks()
  }
  if (line) toLine(v, line)
  else {
    const top = f.scroll
    requestAnimationFrame(() => {
      if (view.value === v) v.scrollDOM.scrollTop = top
    })
  }
}

/** §16 — the mtime check is what stops a manual edit and an agent edit from
 *  silently overwriting one another. */
async function save() {
  const v = view.value
  const f = cur.value
  if (!v || !f) return
  const path = f.path
  // §16 — asked before the write, so the edit is still in the editor after.
  // Of the repository the file is in: a folder above it protects nothing.
  const own = repoOfFile(props.workspace, path)
  if (own && stopSaveOnProtected(own.ws)) return
  const res = await guard(() =>
    client.call('fs.write', {
      workspaceId: props.workspace.id,
      rel: path,
      content: v.state.doc.toString(),
      expectMtimeMs: f.mtime,
    }),
  )
  if (!res) return
  if (res.conflict) {
    toast('error', 'File changed on disk since it was opened — reload before saving')
    return
  }
  f.mtime = res.mtimeMs
  f.dirty = false
  toast('ok', 'saved ' + path, { icon: 'save' })
  if (view.value !== v) return
  // What was saved is what the next blame reads: the edited lines become
  // not committed, and the ones around them find their commits again.
  if (blameOn.value) void loadBlame()
  void loadMarks()
}

live.save = save
// Only the editor on screen is typed in. Asked for by its tab, not by the path
// it was opened at: a rename moves that from under it.
live.edited = () => {
  if (cur.value) cur.value.dirty = true
  docTick.value++
}
live.blamed = (c) => openBlamed(c)
live.files = () => files.value

/* ── what changed ──────────────────────────────────────────────────────────
 *
 * The file is read as the Diff's File view reads it: what is not committed is
 * marked on it — added lines tinted, removed ones drawn back in where they
 * were. The marks come from the same diff, so the two agree. They are laid
 * only on the disk's copy: over an edit, or over a file that moved on disk
 * since it was opened, the lines would not be the diff's lines.
 */
let marksSeq = 0
async function loadMarks() {
  const path = openPath.value
  const v = view.value
  if (!path || !v || image.value) return
  const mine = ++marksSeq
  const own = owner.value
  if (!own) {
    v.dispatch({ effects: setMarks.of(noMarks) })
    return
  }
  const [d, r] = await Promise.all([
    guard(() => client.call('diff.file', { workspaceId: own.ws.id, path: own.path })),
    guard(() => client.call('fs.read', { workspaceId: props.workspace.id, rel: path })),
  ])
  if (mine !== marksSeq || view.value !== v || openPath.value !== path || dirty.value || !d || !r) return
  if (d.binary || r.binary || r.content !== v.state.doc.toString()) return
  v.dispatch({ effects: setMarks.of(buildMarks(v.state.doc, d.lines).marks) })
}

/* ── who wrote it ──────────────────────────────────────────────────────────
 *
 * §2 — git's answer, beside each line: the commit that last touched it. A
 * click on it opens this file's commits on that one, where the change it made
 * can be read; on a line not committed yet, the changes themselves.
 */
/** False when git knows nothing of the file — the toggle says so and draws nothing. */
const blameTracked = ref(true)

let blameSeq = 0
async function loadBlame() {
  const path = openPath.value
  const v = view.value
  if (!path || !v || image.value) return
  const mine = ++blameSeq
  const own = owner.value
  if (!own) return
  const r = await guard(() => client.call('git.blame', { workspaceId: own.ws.id, path: own.path }))
  if (mine !== blameSeq || view.value !== v || openPath.value !== path || !r) return
  blameTracked.value = r.tracked
  blameMarks(v, r)
}

function setBlame(on: boolean) {
  if (blameOn.value === on) return
  blameOn.value = on
  view.value?.dispatch({ effects: blameCompartment.reconfigure(on ? blameExt : []) })
  if (on) void loadBlame()
}

/**
 * One switch for the three ways a file is read: as code, as code with who
 * wrote each line beside it, and drawn. Authors is code with a column more,
 * so it takes Preview's place when chosen and gives it back to Code.
 */
type Reading = 'code' | 'authors' | 'preview'
const reading = computed<Reading>(() => (previewing.value ? 'preview' : blameOn.value ? 'authors' : 'code'))
function read(r: Reading) {
  if (r === 'preview') return setPreviewView('preview')
  if (previewKind.value) setPreviewView('code')
  setBlame(r === 'authors')
}

function openBlamed(c: BlameCommit) {
  if (!c.committed) {
    goTo('diff')
    return
  }
  commitsOf(c.hash)
}

/** The file's commits, in the Diff of its own repository — turned to it, from a folder. */
function commitsOf(hash: string | null, own = owner.value) {
  if (!own) return
  if (own.ws.id !== props.workspace.id) pickSpanRepo(own.ws.id, 'diff')
  openCommits(hash, own.path)
}

// A commit moves the lines it took from not committed to its own; a switch
// of branch can move every one of them.
// Both keyed by the workspace too: another workspace is not a commit here.
// Its file is not open yet, and asking it for this one's fails — `loadRoot`
// reads what belongs there.
const ownerKey = () => props.workspace.id + '|' + (owner.value?.ws.id ?? '')
const ownGit = () => owner.value?.ws.git
watch(
  [ownerKey, () => [ownGit()?.lastCommit?.hash, ownGit()?.branch].join('|')],
  ([id], [was]) => {
    if (id === was && blameOn.value && !dirty.value) void loadBlame()
  },
)
// A commit, a discard or an agent's edit moves what is marked.
watch(
  [
    ownerKey,
    () => {
      const g = ownGit()
      return [g?.lastCommit?.hash, g?.branch, owner.value ? changeCount(owner.value.ws) : 0].join('|')
    },
  ],
  ([id], [was]) => {
    if (id === was && !dirty.value) void loadMarks()
  },
)

watch(
  () => props.workspace.id,
  (_id, old) => {
    if (old) leave(old)
    void loadRoot()
  },
  { immediate: true },
)
watch(() => state.codeRequest, takeRequest)

/* ── a file that is drawn, read as it is drawn ───────────────────────────
 *
 * The same switch the Diff has, for the same reason: a doc or an image is
 * written as source and read rendered. Here the preview is the editor's own
 * document, unsaved edits included — what you would save is what you see.
 * Code is the default because this is an editor first; Preview is remembered,
 * apart from the Diff's, since the two are asked for different things.
 */
type PreviewView = 'code' | 'preview'
const PREVIEW_KEY = 'cockpit.codePreviewView'
function readPreviewView(): PreviewView {
  try {
    return localStorage.getItem(PREVIEW_KEY) === 'preview' ? 'preview' : 'code'
  } catch {
    return 'code'
  }
}
const previewView = ref<PreviewView>(readPreviewView())
function setPreviewView(v: PreviewView): void {
  previewView.value = v
  try {
    localStorage.setItem(PREVIEW_KEY, v)
  } catch {
    /* remembered for this session only */
  }
  // Hidden, the editor measured nothing; it has to find its size again.
  if (v === 'code') requestAnimationFrame(() => view.value?.requestMeasure())
}

/** What the open file can be previewed as, if anything. */
const previewKind = computed<'markdown' | 'svg' | null>(() => {
  const ext = openPath.value?.split('.').pop()?.toLowerCase()
  if (ext === 'md' || ext === 'markdown') return 'markdown'
  if (ext === 'svg') return 'svg'
  return null
})
const previewing = computed(() => previewKind.value !== null && previewView.value === 'preview')
const docSource = computed(() => {
  void docTick.value
  return view.value?.state.doc.toString() ?? ''
})

/**
 * An SVG goes through an <img>, never into the page: as an image it cannot run
 * a script or fetch anything, whatever the file holds. Sized to fit — it is a
 * vector, so a 24px icon is as sharp at the size it can be looked at — with
 * the size it asks for said underneath.
 */
const svgUrl = computed(() =>
  previewKind.value === 'svg' && previewing.value
    ? 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(docSource.value)
    : '',
)
/** What the stage draws: an image as it is, or an SVG's preview. */
const drawUrl = computed(() => image.value?.url ?? svgUrl.value)
const drawSize = ref<{ w: number; h: number } | null>(null)
const drawBroken = ref(false)
watch(drawUrl, () => {
  drawSize.value = null
  drawBroken.value = false
})
function onDrawLoad(e: Event) {
  const img = e.target as HTMLImageElement
  drawSize.value = { w: img.naturalWidth, h: img.naturalHeight }
}

/** Last separator in a tree path — `\` on a Windows core, `/` elsewhere. */
function lastSep(path: string): number {
  return Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
}

function baseName(path: string): string {
  return path.slice(lastSep(path) + 1)
}

function bytes(n: number): string {
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
  return (n / 1024 / 1024).toFixed(1) + ' MB'
}

function since(ts: number): string {
  const m = Math.max(0, Math.round((Date.now() - ts) / 60_000))
  if (m < 1) return 'just now'
  if (m < 60) return m + 'm ago'
  const h = Math.round(m / 60)
  if (h < 24) return h + 'h ago'
  return Math.round(h / 24) + 'd ago'
}

/* ── the tabs ──────────────────────────────────────────────────────────────
 *
 * The agents' bar, without the pairs: one tab per open file, the newest at
 * the end, the one on screen in the selected tint. Two of the same name say
 * which folder each is in. A file with an edit not saved carries the dot
 * where its × will be, as every editor's tab does.
 */
const tabsEl = ref<HTMLElement | null>(null)

/** The name, and the folder it is in only when another tab has the same name. */
function tabLabel(path: string): { name: string; dir: string } {
  const name = baseName(path)
  const twin = files.value.some((f) => f.path !== path && baseName(f.path) === name)
  if (!twin) return { name, dir: '' }
  const cut = lastSep(path)
  return { name, dir: cut > 0 ? baseName(path.slice(0, cut)) : '' }
}

function pick(path: string) {
  if (fileDrag.ended) return
  goToFile(path)
}

// The tab on screen is always in sight, however many there are.
watch(openPath, (p) => {
  if (!p) return
  void nextTick(() => {
    const el = tabsEl.value?.querySelector<HTMLElement>('[data-path="' + CSS.escape(p) + '"]')
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  })
})

/**
 * Grabbed and moved along the bar, as the agents' tabs are: the tab follows
 * the cursor and a caret marks the gap it will land in.
 */
const fileDrag = reactive({
  path: null as string | null,
  moved: false,
  ended: false,
  dx: 0,
  /** The index it would land at, in the bar without it; null when nowhere new. */
  to: null as number | null,
  caret: 0,
})
let dragX = 0
let dragRects: { path: string; left: number; right: number }[] = []

function tabDown(ev: PointerEvent, path: string) {
  if (ev.button !== 0 || (ev.target as HTMLElement).closest('.fx')) return
  dragX = ev.clientX
  fileDrag.path = path
  fileDrag.moved = false
  fileDrag.dx = 0
  fileDrag.to = null
  window.addEventListener('pointermove', tabMove)
  window.addEventListener('pointerup', tabUp)
}

function tabMove(ev: PointerEvent) {
  const dx = ev.clientX - dragX
  if (!fileDrag.moved) {
    if (Math.abs(dx) < 4) return
    fileDrag.moved = true
    dragRects = [...(tabsEl.value?.querySelectorAll<HTMLElement>('[data-path]') ?? [])].map((el) => {
      const r = el.getBoundingClientRect()
      return { path: el.dataset.path!, left: r.left, right: r.right }
    })
  }
  fileDrag.dx = dx
  const from = dragRects.findIndex((r) => r.path === fileDrag.path)
  const x = ev.clientX
  // The gap it is over: before the first tab whose middle is past the cursor.
  let gap = dragRects.findIndex((r) => x < (r.left + r.right) / 2)
  if (gap < 0) gap = dragRects.length
  if (gap === from || gap === from + 1 || !dragRects.length) {
    fileDrag.to = null
    return
  }
  fileDrag.to = gap > from ? gap - 1 : gap
  const bar = tabsEl.value?.getBoundingClientRect().left ?? 0
  const scroll = tabsEl.value?.scrollLeft ?? 0
  const edge = gap < dragRects.length ? dragRects[gap]!.left - 2 : dragRects[dragRects.length - 1]!.right + 2
  fileDrag.caret = edge - bar + scroll
}

function tabUp() {
  window.removeEventListener('pointermove', tabMove)
  window.removeEventListener('pointerup', tabUp)
  if (fileDrag.moved && fileDrag.to !== null) {
    const i = files.value.findIndex((f) => f.path === fileDrag.path)
    if (i >= 0) {
      const [f] = files.value.splice(i, 1)
      files.value.splice(fileDrag.to, 0, f!)
    }
  }
  if (fileDrag.moved) {
    // The click a drag ends on is the end of the drag, not a choice of tab.
    fileDrag.ended = true
    setTimeout(() => (fileDrag.ended = false), 0)
  }
  fileDrag.path = null
  fileDrag.moved = false
  fileDrag.dx = 0
  fileDrag.to = null
}
onBeforeUnmount(() => {
  window.removeEventListener('pointermove', tabMove)
  window.removeEventListener('pointerup', tabUp)
})

/* ── the right-click menu ──────────────────────────────────────────────────
 *
 * On a file or a folder of the tree, on a tab, and on the tree's empty space
 * (the top folder). The name is typed where it was read: in the tree's row,
 * or in the tab when the rename was asked for there.
 */
/** The name being typed: of `path` (a rename), or of something new in `dir`. */
const naming = ref<{ path: string | null; dir: string; kind: 'file' | 'dir'; value: string; tab?: boolean } | null>(null)
// The same path may exist in the workspace turned to: a name left half typed
// is given up, never applied there.
watch(() => props.workspace.id, () => { naming.value = null })
const nameInput = ref<HTMLInputElement[] | HTMLInputElement | null>(null)
let nameBusy = false

const dirName = (path: string) => (lastSep(path) > 0 ? path.slice(0, lastSep(path)) : '')
const fullPath = (path: string) => {
  const top = props.workspace.remote?.path ?? props.workspace.path
  return path ? top + (top.includes('\\') ? '\\' : '/') + path : top
}
/** `path` is `dir`, or somewhere under it. */
const under = (path: string, dir: string) => path === dir || (path.startsWith(dir) && '/\\'.includes(path.charAt(dir.length)))

function nodeAt(path: string): Node | null {
  return flatten(roots.value).find((n) => n.entry.path === path) ?? null
}

/** What the tree draws: its nodes, with the name being typed in its place. */
const rows = computed(() => {
  const n = naming.value
  const out = flatten(roots.value).map((node) => ({
    key: node.entry.path, node, depth: node.depth, typing: !n?.tab && n?.path === node.entry.path,
  }))
  if (n && n.path === null) {
    const at = n.dir ? out.findIndex((r) => r.key === n.dir) : -1
    const depth = n.dir ? (out[at]?.depth ?? 0) + 1 : 0
    out.splice(at + 1, 0, { key: ' new', node: null as never, depth, typing: true })
  }
  return out
})

/** Why the name typed cannot be used, said before Enter is pressed. */
const nameProblem = computed(() => {
  const n = naming.value
  const name = n?.value.trim()
  if (!n || !name) return ''
  if (/[\\/]/.test(name)) return 'No slash in a name'
  const beside = n.dir ? (nodeAt(n.dir)?.children ?? []) : roots.value
  return beside.some((x) => x.entry.name === name && x.entry.path !== n.path) ? 'Already exists here' : ''
})

/** Every folder above `path` opened, so its row is drawn. */
async function unfold(path: string): Promise<void> {
  for (let i = 0; i < path.length; i++) {
    if (!'/\\'.includes(path[i]!)) continue
    const n = nodeAt(path.slice(0, i))
    if (n && !n.expanded) await toggle(n)
  }
}

/** The branch the file is on is protected: asked about, and nothing done. */
function stopped(path: string): boolean {
  const own = repoOfFile(props.workspace, path)
  return !!own && stopFilesOnProtected(own.ws)
}

async function typeName(n: NonNullable<typeof naming.value>) {
  naming.value = n
  await nextTick()
  const el = Array.isArray(nameInput.value) ? nameInput.value[0] : nameInput.value
  if (!el) return
  el.focus()
  el.scrollIntoView({ block: 'nearest' })
  // The name without its extension: that is the part being changed.
  const dot = n.kind === 'file' ? n.value.lastIndexOf('.') : -1
  el.setSelectionRange(0, dot > 0 ? dot : n.value.length)
}

async function startRename(path: string, tab = false) {
  if (stopped(path)) return
  if (tab) {
    await typeName({ path, dir: dirName(path), kind: 'file', value: baseName(path), tab })
    return
  }
  drill(false)
  await unfold(path)
  const n = nodeAt(path)
  if (!n) {
    toast('info', baseName(path) + ' is not shown in the tree', { lines: [path] })
    return
  }
  await typeName({ path, dir: dirName(path), kind: n.entry.kind === 'dir' ? 'dir' : 'file', value: n.entry.name })
}

async function startCreate(dir: string, kind: 'file' | 'dir') {
  if (stopped(dir ? dir + '/new' : 'new')) return
  const n = dir ? nodeAt(dir) : null
  if (n && !n.expanded) await toggle(n)
  await typeName({ path: null, dir, kind, value: '' })
}

/** Enter keeps the field when the name is refused; leaving it gives up instead. */
async function commitName(leaving = false) {
  const n = naming.value
  if (!n || nameBusy) return
  // Another app in front is not leaving the field.
  if (leaving && !document.hasFocus()) return
  const name = n.value.trim()
  if (!name || (n.path && name === baseName(n.path)) || (leaving && nameProblem.value)) {
    naming.value = null
    return
  }
  if (nameProblem.value) return
  const id = props.workspace.id
  nameBusy = true
  const from = n.path
  const r = await guard(() =>
    from
      ? client.call('fs.rename', { workspaceId: id, rel: from, name })
      : client.call('fs.create', { workspaceId: id, dir: n.dir, name, kind: n.kind }),
  )
  nameBusy = false
  if (!r) {
    if (leaving) naming.value = null
    return
  }
  if (props.workspace.id !== id) return
  const now = (p: string) => (from && under(p, from) ? r.path + p.slice(from.length) : p)
  // In a tab the name is the tab's own, right at once; the tree's row keeps
  // the field until the list is read again.
  if (n.tab) naming.value = null
  if (from) moveTabs(now)
  await reread(now)
  if (!n.tab) naming.value = null
  if (!from && n.kind === 'file') goToFile(r.path)
}

/** The open files follow a rename, with what was typed in them and their undo. */
function moveTabs(now: (path: string) => string) {
  for (const f of files.value) {
    const was = f.path
    const path = now(was)
    if (path === was) continue
    const onScreen = was === openPath.value
    const effects = langCompartment.reconfigure(languageFor(path))
    f.path = path
    if (f.es) f.es = markRaw(f.es.update({ effects }).state)
    if (!onScreen) continue
    openPath.value = path
    if (isImage(path) !== isImage(was) && !f.dirty) {
      void show(path)
      continue
    }
    view.value?.dispatch({ effects })
    if (f.dirty) continue
    if (blameOn.value) void loadBlame()
    void loadMarks()
  }
}

function askTrash(path: string) {
  if (stopped(path)) return
  const name = baseName(path)
  const id = props.workspace.id
  const edits = files.value.filter((f) => f.dirty && under(f.path, path)).map((f) => baseName(f.path))
  // The title has the name; the folder tells it from another file called the same.
  const folder = path.slice(0, -name.length - 1)
  const body = [(folder ? 'It is in ' + folder + '. ' : '') + 'You can put it back from the Trash.']
  if (edits.length) body.unshift('What you typed in ' + edits.join(', ') + ' is not saved, and nothing keeps a copy of it.')
  state.pendingConfirm = {
    title: 'Move ' + name + ' to the Trash?',
    body,
    verb: 'Move to Trash',
    done: name + ' moved to the Trash',
    danger: true,
    run: async () => {
      if (!(await guard(() => client.call('fs.trash', { workspaceId: id, rel: path })))) return false
      if (props.workspace.id !== id) return true
      // The one on screen last: it gives way to a tab that is staying.
      const gone = files.value.map((f) => f.path).filter((p) => under(p, path))
      for (const p of gone.sort((a, b) => Number(a === openPath.value) - Number(b === openPath.value))) drop(p)
      await reread((p) => (under(p, path) ? null : p))
      return true
    },
  }
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast('info', 'Path copied', { icon: 'copy', lines: [text] })
  } catch {
    toast('error', 'could not copy the path')
  }
}

/** Every other tab closed; one with an edit not saved stays. */
function closeOthers(path: string) {
  if (path !== openPath.value) goToFile(path)
  files.value = files.value.filter((f) => f.path === path || f.path === openPath.value || f.dirty)
}

/**
 * What is known of a file without asking for it: read off the editor when it
 * has one, so an edit not saved counts, else off the tree's own listing.
 */
function aboutFile(path: string): string[] {
  const f = files.value.find((x) => x.path === path)
  const entry = nodeAt(path)?.entry
  const onScreen = path === openPath.value
  const doc = isImage(path) ? null : ((onScreen ? view.value?.state : f?.es)?.doc ?? null)
  const size = doc
    ? new TextEncoder().encode(doc.toString()).length
    : ((onScreen ? image.value?.bytes : null) ?? entry?.size ?? null)
  // The listing may be older than a save made here.
  const at = Math.max(f?.mtime ?? 0, entry?.mtimeMs ?? 0)
  const facts: string[] = []
  if (doc) facts.push(doc.lines + (doc.lines === 1 ? ' line' : ' lines'))
  if (size !== null) facts.push(bytes(size))
  if (at) facts.push('modified ' + since(at))
  return facts
}

/** A file's tab and its row share a path: which of the two was right-clicked. */
const menuOnTab = ref(false)
/** The one the open menu is about, kept lit while it is open. */
const menued = computed(() => (state.contextMenu?.target.kind === 'items' ? state.contextMenu.target.id : null))

/** `path` empty is the top of the tree. */
function fileMenu(e: MouseEvent, path: string, isDir: boolean, tab = false) {
  const ws = props.workspace
  const full = fullPath(path)
  const own = !isDir ? repoOfFile(ws, path) : null
  // A repository or a branch under it is moved from the list, which carries
  // what Cockpit keeps about it (the core refuses it here).
  const fixed = !path || state.workspaces.some((w) => under(w.path, full))
  const open: MenuItem[] = []
  // On another machine: nothing of it is on this disk to open.
  if (!ws.remote) {
    open.push({ icon: FileCode, label: 'Open in the editor', run: () => openWith(ws.id, 'ide', path || undefined) })
    if (!remoteCore) open.push({ icon: FolderOpen, label: revealLabel, run: () => openWith(ws.id, 'finder', path || undefined) })
  }
  // The top folder has no relative path, so nothing to choose between.
  open.push(
    path
      ? {
          icon: Copy,
          label: 'Copy path',
          sub: [
            { label: 'Copy full path', title: full, run: () => copyText(full) },
            { label: 'Copy relative path', title: path, run: () => copyText(path) },
          ],
        }
      : { icon: Copy, label: 'Copy full path', run: () => copyText(full) },
  )
  const change: MenuItem[] = []
  if (!fixed) {
    change.push({ icon: PenLine, label: 'Rename…', run: () => startRename(path, tab) })
    // A machine over SSH has no Trash, and nothing here deletes for good.
    if (!ws.remote) change.push({ icon: Trash2, label: 'Move to the Trash…', warn: true, run: () => askTrash(path) })
  }
  const groups: MenuItem[][] = [
    // Closing this one is the × on the tab itself.
    tab && files.value.length > 1 ? [{ icon: CopyX, label: 'Close the others', run: () => closeOthers(path) }] : [],
    isDir
      ? [
          { icon: FilePlus, label: 'New file…', run: () => startCreate(path, 'file') },
          { icon: FolderPlus, label: 'New folder…', run: () => startCreate(path, 'dir') },
        ]
      : [],
    open,
    own ? [{ icon: GitCommitVertical, label: 'Commits', run: () => commitsOf(null, own) }] : [],
    change,
  ]
  menuOnTab.value = tab
  openContextMenu(e, { kind: 'items', id: path, about: isDir ? undefined : aboutFile(path), groups: markRaw(groups) })
}

/** The palette, opened on files — the button says what ⌘P does. */
function openFinder() {
  state.paletteSeed = '/'
  state.paletteOpen = true
}
onBeforeUnmount(() => {
  leave(props.workspace.id)
  view.value?.destroy()
  if (live.save === save) {
    live.save = undefined
    live.edited = undefined
    live.blamed = undefined
    live.files = undefined
  }
})
</script>

<template>
  <div
    ref="root"
    class="code"
    :class="{ narrow, drilled: narrow && drilled, tabbed: narrow && files.length }"
    :style="{ '--tree-w': treeW + 'px' }"
  >
    <aside class="tree">
      <div class="ttop">
        <span class="section-label">files</span>
        <!-- At the top of the tree, whatever is under the cursor: a long one
             leaves no empty space to right-click. -->
        <span class="tacts">
          <button class="icon-btn small" title="New file" aria-label="New file" @click="startCreate('', 'file')">
            <FilePlus class="sm" />
          </button>
          <button class="icon-btn small" title="New folder" aria-label="New folder" @click="startCreate('', 'dir')">
            <FolderPlus class="sm" />
          </button>
          <button class="icon-btn small" title="Open a file (⌘P)" aria-label="Open a file" @click="openFinder">
            <Search class="sm" />
          </button>
        </span>
      </div>
      <div ref="treeScroll" class="scroll" @contextmenu.prevent.self="fileMenu($event, '', true)">
        <template v-for="{ key, node: n, depth, typing } in rows" :key="key">
        <!-- Its name being typed, in the row it has or will have. -->
        <div v-if="typing && naming" class="node typing" :style="{ paddingLeft: 6 + depth * 13 + 'px' }">
          <span class="tw" />
          <Folder v-if="naming.kind === 'dir'" class="fi sm" />
          <FileIcon v-else class="fi" :name="naming.value" />
          <input
            ref="nameInput"
            v-model="naming.value"
            class="nin"
            :class="{ bad: nameProblem }"
            :aria-label="naming.path ? 'New name' : naming.kind === 'dir' ? 'Name of the folder' : 'Name of the file'"
            spellcheck="false"
            @keydown.enter.prevent="commitName()"
            @keydown.esc.stop.prevent="naming = null"
            @blur="commitName(true)"
          />
          <span v-if="nameProblem" class="nprob">{{ nameProblem }}</span>
        </div>
        <button
          v-else
          class="node"
          :class="{ on: n.entry.path === openPath, dir: n.entry.kind === 'dir', menued: !menuOnTab && n.entry.path === menued }"
          :style="{ paddingLeft: 6 + depth * 13 + 'px' }"
          @click="toggle(n)"
          @contextmenu.prevent="fileMenu($event, n.entry.path, n.entry.kind === 'dir')"
        >
          <span class="tw">
            <component
              v-if="n.entry.kind === 'dir'"
              :is="n.expanded ? ChevronDown : ChevronRight"
              class="sm"
            />
          </span>
          <Folder v-if="n.entry.kind === 'dir'" class="fi sm" />
          <!-- The open file keeps the accent; every other wears its language. -->
          <FileIcon v-else class="fi" :name="n.entry.name" :plain="n.entry.path === openPath" />
          <span class="nm">{{ n.entry.name }}</span>
          <span v-if="n.entry.gitStatus" class="gs" :class="n.entry.gitStatus">{{ n.entry.gitStatus }}</span>
        </button>
        </template>
      </div>
    </aside>

    <Splitter
      v-if="!narrow"
      :style="{ left: treeW - 4 + 'px' }"
      :size="treeW"
      :min="LAYOUT_LIMITS.tree.min"
      :max="treeMax"
      grows="right"
      :snap="treeSnaps"
      label="Width of the file tree"
      @resize="setColumnWidth('tree', $event)"
      @done="savePlaceWidth('tree')"
      @reset="resetPlaceWidth('tree')"
    />

    <div class="editor">
      <div class="ehead" v-if="files.length">
        <button v-if="narrow" class="ftab treetab" :class="{ on: treeOut }" title="Files" aria-label="Files" :aria-pressed="treeOut" @click="showTree">
          <FolderTree class="fi sm" />
        </button>
        <!-- One tab per open file, as the agents' bar has them: the newest at
             the end, the one on screen tinted. -->
        <div ref="tabsEl" class="ftabs" role="tablist" aria-label="Open files" :class="{ dragging: fileDrag.moved }">
          <span v-if="fileDrag.moved && fileDrag.to !== null" class="caret" :style="{ left: fileDrag.caret + 'px' }" />
          <TransitionGroup name="ftab">
            <div
              v-for="f in files"
              :key="tabKey(f)"
              class="ftab"
              role="tab"
              :data-path="f.path"
              :aria-selected="f.path === openPath && !treeOut"
              :class="{ on: f.path === openPath && !treeOut, dirty: f.dirty, typing: naming?.tab && naming.path === f.path, menued: menuOnTab && f.path === menued, lifted: fileDrag.moved && fileDrag.path === f.path }"
              :style="fileDrag.moved && fileDrag.path === f.path ? { transform: 'translateX(' + fileDrag.dx + 'px)' } : undefined"
              :title="f.path + (f.dirty ? ' — not saved' : '')"
              @pointerdown="tabDown($event, f.path)"
              @click="pick(f.path)"
              @mousedown.middle.prevent="closeFile(f.path)"
              @contextmenu.prevent="fileMenu($event, f.path, false, true)"
            >
              <template v-if="naming?.tab && naming.path === f.path">
                <FileIcon class="fi" :name="naming.value" :plain="f.path === openPath" />
                <input
                  ref="nameInput"
                  v-model="naming.value"
                  class="nin"
                  :class="{ bad: nameProblem }"
                  aria-label="New name"
                  spellcheck="false"
                  @pointerdown.stop
                  @click.stop
                  @contextmenu.stop
                  @keydown.enter.prevent="commitName()"
                  @keydown.esc.stop.prevent="naming = null"
                  @blur="commitName(true)"
                />
                <span v-if="nameProblem" class="nprob">{{ nameProblem }}</span>
              </template>
              <template v-else>
              <FileIcon class="fi" :name="baseName(f.path)" :plain="f.path === openPath && !treeOut" />
              <span class="pt">
                {{ tabLabel(f.path).name }}<span v-if="tabLabel(f.path).dir" class="pd">{{ tabLabel(f.path).dir }}</span>
              </span>
              <!-- Unsaved is a mark on the tab it is about, where its × is. -->
              <button class="fx" :title="f.dirty ? 'Close — not saved' : 'Close tab'" aria-label="Close tab" @click.stop="closeFile(f.path)">
                <span class="fdot" /><X class="xs" />
              </button>
              </template>
            </div>
          </TransitionGroup>
        </div>
        <div v-show="!treeOut" class="etools">
        <div v-if="openPath && !image && (previewKind || owner)" class="seg" role="group" aria-label="File view">
          <button :class="{ on: reading === 'code' }" title="Code" aria-label="Code" @click="read('code')">
            <Code /><span class="vlabel">Code</span>
          </button>
          <button
            v-if="owner"
            :class="{ on: reading === 'authors' }"
            :title="reading === 'authors' && !blameTracked ? 'Not committed yet — git has no history for it' : 'Who wrote each line'"
            aria-label="Authors"
            @click="read('authors')"
          >
            <UserPen /><span class="vlabel">Authors</span>
          </button>
          <button v-if="previewKind" :class="{ on: reading === 'preview' }" title="Preview" aria-label="Preview" @click="read('preview')">
            <Eye /><span class="vlabel">Preview</span>
          </button>
        </div>
        <!-- Only when there is something to write: the dot on the tab already
             says so, and ⌘S works either way. -->
        <button
          v-if="!image && dirty"
          class="icon-btn esave due"
          title="Save (⌘S)"
          aria-label="Save"
          @click="save"
        >
          <Save />
        </button>
        </div>
      </div>
      <div v-show="openPath && !previewing && !image" ref="host" class="cm" />
      <div v-if="openPath && previewing && previewKind === 'markdown' && !image" class="preview">
        <MarkdownPreview :source="docSource" />
      </div>
      <div v-else-if="openPath && (image || (previewing && previewKind === 'svg'))" class="preview drawview">
        <p v-if="image && !image.url" class="drawnote">
          Too large to show here ({{ bytes(image.bytes) }}). Right-click its tab to open it elsewhere.
        </p>
        <p v-else-if="drawBroken" class="drawnote bad">
          {{ image ? 'This image does not draw — the file may be damaged.' : 'This SVG does not draw — the source has an error in it.' }}
        </p>
        <template v-else>
          <div class="drawstage">
            <img :src="drawUrl" alt="" @load="onDrawLoad" @error="drawBroken = true" />
          </div>
          <span v-if="drawSize" class="drawsize num">{{ drawSize.w }} × {{ drawSize.h }}</span>
        </template>
      </div>
      <div v-if="!files.length" class="empty">
        <FileCode />
        <strong>No file open</strong>
        <span>Pick one on the left, or press <span class="kbd">⌘P</span> to jump straight to it.</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.code { position: relative; display: flex; height: 100%; }
/* Narrow, one of the two is the screen: the tree, or the file opened over it.
   With files open, their tabs stay above either. */
/* `min-width`, or the longest file name sets the width and the header runs off the panel. */
.code.narrow .tree { flex: 1; width: auto; min-width: 0; border-right: none; }
.code.narrow .editor { display: none; }
.code.narrow.drilled .tree { display: none; }
.code.narrow.drilled .editor, .code.narrow.tabbed .editor { display: flex; }
.code.narrow.tabbed .tree { position: absolute; z-index: 2; inset: 40px 0 0; }

.tree {
  flex: none;
  width: var(--tree-w, 272px);
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--line);
  background: var(--surface-review);
  min-height: 0;
}
.ttop {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 8px 8px 14px;
}
.tacts { display: flex; align-items: center; gap: 2px; }
.icon-btn.small { width: 24px; height: 24px; }
/* Room under the last row, to right-click the top folder itself. */
.scroll { flex: 1; overflow: auto; padding: 0 8px 44px; }

.node {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  height: 28px;
  padding-right: 9px;
  border-radius: var(--radius-sm);
  text-align: left;
  font-size: var(--fs-sm);
  color: var(--text-muted);
  white-space: nowrap;
  transition: background var(--dur-1) var(--ease-soft), color var(--dur-1) var(--ease-soft);
}
.node:hover, .node.menued { background: var(--hover); }
.node.on { background: var(--selected); color: var(--text); }
.node.typing, .node.typing:hover { background: none; }
.nin {
  flex: 1;
  min-width: 0;
  height: 22px;
  margin-left: -3px;
  padding: 0 4px;
  border: 1px solid var(--accent);
  border-radius: 4px;
  outline: none;
  background: var(--bg-sunken);
  color: var(--text);
  font: inherit;
}
.nin.bad { border-color: var(--danger); }
.nprob { flex: none; font-size: var(--fs-xs); color: var(--danger); }
.tw {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 13px;
  color: var(--text-dim);
}
.tw .lucide { width: 12px; height: 12px; }
.fi { color: var(--text-dim); }
.node.dir .fi { color: var(--text-muted); }
.node.on .fi { color: var(--accent); }
.nm { flex: 1; overflow: hidden; text-overflow: ellipsis; }
.gs { flex: none; font-size: 11px; font-weight: 700; color: var(--warn); }
.gs\?\? { color: var(--text-dim); }

.editor { flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; container: editor / inline-size; }
.ehead {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  height: 40px;
  /* The right edge matches the tree's header, so Save and the file search
     line up across the two. */
  padding: 0 8px 0 6px;
  border-bottom: 1px solid var(--line);
}

/* ── the tabs — the agents' bar, one box per file ───────────────────────── */
.ftabs {
  position: relative;
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 4px;
  height: 100%;
  overflow-x: auto;
  scrollbar-width: none;
}
.ftabs::-webkit-scrollbar { display: none; }
/* Equal widths that give way together, down to a name still readable; past
   that the bar scrolls, and the one on screen is kept in sight. */
.ftab {
  position: relative;
  flex: 0 1 184px;
  width: 184px;
  min-width: 108px;
  display: flex;
  align-items: center;
  gap: 7px;
  height: 30px;
  padding: 0 6px 0 10px;
  border-radius: var(--radius-sm);
  background: var(--tab-rest);
  color: var(--text-muted);
  font-size: var(--fs-xs);
  cursor: default;
  user-select: none;
  touch-action: none;
  transition: background var(--dur-1) var(--ease-soft), color var(--dur-1) var(--ease-soft);
}
.ftab:hover, .ftab.menued { background: var(--tab-rest-hover); color: var(--text); }
.ftab.on, .ftab.on:hover { background: var(--selected); color: var(--text); font-weight: 600; }
.ftab .fi { flex: none; }
/* Its name being typed: never squeezed, and wider when it says what is wrong. */
.ftab.typing { flex: none; width: auto; min-width: 184px; }
.ftab.typing .nin { flex: 1 0 auto; width: 124px; font-weight: 400; }
.ftab.on .fi { color: var(--accent); }
/* The tree, as a tab: pinned, so it stays put while the others scroll. */
.ftab.treetab { flex: none; width: 36px; min-width: 0; justify-content: center; margin-right: -6px; padding: 0; }
.pt { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* Which folder, only when two tabs share a name. */
.pd { margin-left: 6px; font-weight: 400; color: var(--text-dim); }
/* Always there, seen only on the tab on screen or under the cursor — or as
   the dot of an edit not saved, which the × takes the place of on hover. */
.fx {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 5px;
  color: var(--text-dim);
  visibility: hidden;
}
.ftab:hover .fx, .ftab.on .fx, .ftab.dirty .fx { visibility: visible; }
.fx:hover { background: var(--active); color: var(--text); }
.fx .xs { width: 11px; height: 11px; }
.fdot { display: none; width: 7px; height: 7px; border-radius: 50%; background: var(--warn); }
.ftab.dirty .fdot { display: block; }
.ftab.dirty .fx .xs { display: none; }
.ftab.dirty .fx:hover .fdot { display: none; }
.ftab.dirty .fx:hover .xs { display: block; }
/* Grabbed: it lifts and follows the cursor. */
.ftab.lifted {
  z-index: 3;
  background: var(--tab-on);
  color: var(--text);
  box-shadow: var(--shadow-md), inset 0 0 0 1px var(--line);
  cursor: grabbing;
  transition: none;
}
/* Dropped here, it goes in this gap. */
.caret {
  position: absolute;
  z-index: 4;
  top: 10px;
  bottom: 10px;
  width: 2px;
  margin-left: -1px;
  border-radius: 1px;
  background: var(--accent);
  pointer-events: none;
}
/* A tab arriving or leaving, and the others closing up — short, and only
   about the tab itself. */
.ftab-enter-active, .ftab-leave-active { transition: opacity 140ms var(--ease-soft), transform 140ms var(--ease-soft); }
.ftab-enter-from, .ftab-leave-to { opacity: 0; transform: translateY(3px); }
.ftab-leave-active { position: absolute; }
.ftab-move { transition: transform 160ms var(--ease-soft); }
.ftabs.dragging .ftab-move { transition: none; }

/* The switch and Save are one set, closer to each other than to the name. */
.etools { flex: none; display: flex; align-items: center; gap: 4px; }
.esave { width: 26px; height: 26px; }
.esave .lucide { width: 14px; height: 14px; }
/* Shown only when there is something to write, and then it says so. */
.esave.due { color: var(--accent); }
.cm { flex: 1; min-height: 0; overflow: hidden; }
.preview { flex: 1; min-height: 0; overflow: auto; }

.drawview {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 24px;
}
/* A checkerboard behind it, so what is transparent reads as transparent and
   not as the panel's own colour. */
.drawstage {
  display: flex;
  width: 100%;
  max-width: 720px;
  height: min(480px, calc(100% - 30px));
  min-height: 120px;
  padding: 24px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background-color: var(--bg-sunken);
  background-image:
    linear-gradient(45deg, var(--hover) 25%, transparent 25%, transparent 75%, var(--hover) 75%),
    linear-gradient(45deg, var(--hover) 25%, transparent 25%, transparent 75%, var(--hover) 75%);
  background-size: 16px 16px;
  background-position: 0 0, 8px 8px;
}
.drawstage img { width: 100%; height: 100%; object-fit: contain; }
.drawsize, .drawnote { font-size: var(--fs-xs); color: var(--text-dim); }
.drawnote.bad { color: var(--warn); }

.ehead .seg { flex: none; }
.ehead .seg > button { height: 20px; padding: 0 8px; }
.ehead .seg .lucide { width: 12px; height: 12px; flex: none; }
/* As in the Diff: the words come back only when the editor is wide enough
   that they cost nothing. */
@container editor (max-width: 1100px) {
  .vlabel { display: none; }
  .ehead .seg > button { padding: 0 6px; }
}
</style>
