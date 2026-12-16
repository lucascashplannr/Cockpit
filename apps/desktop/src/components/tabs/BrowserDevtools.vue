<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { Ban, ChevronRight, MessageSquarePlus, Plus, RefreshCw, Trash2, X } from '@lucide/vue'
import type { BrowserLogLine, BrowserRequest, BrowserRequestDetail, BrowserStorage, BrowserStorageArea } from '@cockpit/shared'
import { client, onBrowserPush, referToAgent, state } from '../../core/store.js'

/**
 * The Browser tool's devtools: Console, Network, Storage.
 *
 * The page runs in the core, so what is shown here is what the core watched
 * (browser.ts keeps the console and the requests per tab and pushes what is
 * new to a watching window). The agent reads the same through browser_console
 * and browser_network, so "this request" in the person's words and in the
 * agent's are one request. Anything here goes to the conversation as a chip.
 */

const props = defineProps<{ tabKey: string | null; url: string }>()
const emit = defineEmits<{ close: [] }>()

type Panel = 'console' | 'network' | 'storage'
const panel = ref<Panel>((localStorage.getItem('cockpit.devtools.panel') as Panel) || 'console')
watch(panel, (p) => localStorage.setItem('cockpit.devtools.panel', p))

// Shallow: a busy page sends hundreds of entries, each replaced whole, never edited in place.
const lines = shallowRef<BrowserLogLine[]>([])
const requests = shallowRef<BrowserRequest[]>([])
/** The core keeps 600 (browser.ts NET_MAX). */
const NET_KEPT = 600

/* ── what the core sends ───────────────────────────────────────────────── */

let stop: (() => void) | null = null
async function load(k: string | null): Promise<void> {
  stop?.()
  stop = null
  lines.value = []
  requests.value = []
  picked.value = null
  if (!k) return
  stop = onBrowserPush(k, (m) => {
    if (m.t === 'browser-state') {
      if (!m.state.open) {
        lines.value = []
        requests.value = []
        picked.value = null
      }
      return
    }
    if (m.t !== 'browser-devtools') return
    if (m.cleared === 'console') lines.value = []
    if (m.cleared === 'network' || m.reset) {
      requests.value = []
      picked.value = null
    }
    if (m.console.length) {
      const next = lines.value.concat(m.console)
      lines.value = next.length > 1000 ? next.slice(-1000) : next
      void stickToEnd()
    }
    if (m.requests.length) {
      const list = requests.value.slice()
      const at = new Map(list.map((r, i) => [r.id, i]))
      for (const r of m.requests) {
        const i = at.get(r.id)
        if (i === undefined) {
          at.set(r.id, list.length)
          list.push(r)
        } else list[i] = r
      }
      // As many as the core keeps: a page polling for hours does not grow this.
      requests.value = list.length > NET_KEPT ? list.slice(-NET_KEPT) : list
      // The open request, once it has an answer worth reading again: not on every size or timing update.
      const now = picked.value ? m.requests.find((r) => r.id === picked.value) : undefined
      const d = detail.value
      if (now && (!d || d.status !== now.status || (d.ms == null && now.ms != null))) void readDetail(now.id)
    }
  })
  const d = await client.call('browser.devtools', { key: k }).catch(() => null)
  if (d && props.tabKey === k) {
    lines.value = d.console
    requests.value = d.requests
    void stickToEnd(true)
  }
}

async function clear(what: 'console' | 'network'): Promise<void> {
  if (!props.tabKey) return
  await client.call('browser.clearLog', { key: props.tabKey, what }).catch(() => {})
}

/* ── Console ───────────────────────────────────────────────────────────── */

type Level = 'all' | 'errors' | 'warnings' | 'logs'
const level = ref<Level>('all')
const consoleFilter = ref('')
const errors = computed(() => lines.value.filter((l) => l.level === 'error').length)
const warnings = computed(() => lines.value.filter((l) => l.level === 'warning').length)
const shownLines = computed(() => {
  const q = consoleFilter.value.trim().toLowerCase()
  return lines.value.filter((l) => {
    if (level.value === 'errors' && l.level !== 'error' && l.level !== 'network') return false
    if (level.value === 'warnings' && l.level !== 'warning') return false
    if (level.value === 'logs' && !['log', 'info', 'debug', 'input', 'result'].includes(l.level)) return false
    return !q || l.text.toLowerCase().includes(q) || (l.source ?? '').toLowerCase().includes(q)
  })
})

const scroller = ref<HTMLElement | null>(null)
/** Kept at the bottom while it is at the bottom, like a console; left alone once scrolled up. */
async function stickToEnd(force = false): Promise<void> {
  const el = scroller.value
  const near = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 40
  await nextTick()
  if ((force || near) && scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight
}

const expression = ref('')
const history: string[] = []
let back = -1
async function run(): Promise<void> {
  const expr = expression.value.trim()
  if (!expr || !props.tabKey) return
  if (history[0] !== expr) history.unshift(expr)
  back = -1
  expression.value = ''
  await client.call('browser.evaluate', { key: props.tabKey, expression: expr }).catch(() => {})
  void stickToEnd(true)
}
function walk(e: KeyboardEvent, by: 1 | -1): void {
  if (!history.length) return
  const el = e.target as HTMLTextAreaElement
  // Only from the first or last line, as a console does: the arrows move the caret otherwise.
  if (by === 1 && el.value.slice(0, el.selectionStart).includes('\n')) return
  if (by === -1 && el.value.slice(el.selectionEnd).includes('\n')) return
  e.preventDefault()
  back = Math.max(-1, Math.min(history.length - 1, back + by))
  expression.value = back < 0 ? '' : history[back]!
}

function time(at: number): string {
  const d = new Date(at)
  return d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0')
}

function referLine(l: BrowserLogLine): void {
  const word = l.level === 'network' ? 'network' : l.level === 'error' ? 'error' : 'console'
  referToAgent(
    '[' + l.level + '] ' + l.text + (l.source ? '\n  at ' + l.source : '') + '\nPage: ' + props.url + '\nAt: ' + new Date(l.at).toISOString(),
    'devtools',
    { name: 'console ' + l.level + ': ' + l.text.split('\n')[0]!.slice(0, 60), handle: word },
  )
}

/* ── Network ───────────────────────────────────────────────────────────── */

const KINDS = [
  { id: 'all', label: 'All' },
  { id: 'api', label: 'Fetch/XHR', types: ['fetch', 'xhr', 'eventsource', 'websocket'] },
  { id: 'doc', label: 'Doc', types: ['document'] },
  { id: 'js', label: 'JS', types: ['script'] },
  { id: 'css', label: 'CSS', types: ['stylesheet'] },
  { id: 'img', label: 'Img', types: ['image', 'media'] },
  { id: 'font', label: 'Font', types: ['font'] },
] as const
type Kind = (typeof KINDS)[number]['id']
const kind = ref<Kind>('all')
const netFilter = ref('')
const failedOnly = ref(false)
const failing = computed(() => requests.value.filter(bad).length)
function bad(r: BrowserRequest): boolean {
  return !!r.failed || (r.status ?? 0) >= 400
}
const shownRequests = computed(() => {
  const k = KINDS.find((x) => x.id === kind.value)
  const types = k && 'types' in k ? (k.types as readonly string[]) : null
  const q = netFilter.value.trim().toLowerCase()
  return requests.value.filter((r) => (!types || types.includes(r.type)) && (!failedOnly.value || bad(r)) && (!q || r.url.toLowerCase().includes(q)))
})
const totals = computed(() => {
  const l = shownRequests.value
  const bytes = l.reduce((n, r) => n + (r.size ?? 0), 0)
  return l.length + ' requests · ' + bytesOf(bytes)
})

function nameOf(r: BrowserRequest): string {
  try {
    const u = new URL(r.url)
    if (u.protocol === 'data:') return r.url.slice(0, 40) + '…'
    const last = u.pathname.split('/').filter(Boolean).pop() ?? u.host
    return (last || '/') + u.search
  } catch {
    return r.url
  }
}
function pathOf(r: BrowserRequest): string {
  try {
    const u = new URL(r.url)
    return u.host + u.pathname
  } catch {
    return r.url
  }
}
function bytesOf(n: number | null): string {
  if (n == null) return ''
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' kB'
  return (n / 1024 / 1024).toFixed(1) + ' MB'
}
function msOf(n: number | null): string {
  if (n == null) return '…'
  return n < 1000 ? n + ' ms' : (n / 1000).toFixed(2) + ' s'
}

const picked = ref<string | null>(null)
const detail = ref<BrowserRequestDetail | null>(null)
type DetailTab = 'headers' | 'payload' | 'response'
const detailTab = ref<DetailTab>('headers')
async function readDetail(id: string): Promise<void> {
  if (!props.tabKey) return
  const d = await client.call('browser.request', { key: props.tabKey, id }).catch(() => null)
  if (picked.value === id) detail.value = d
}
function pick(r: BrowserRequest): void {
  if (picked.value === r.id) return close()
  picked.value = r.id
  detail.value = null
  if (detailTab.value === 'payload' && !['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method)) detailTab.value = 'headers'
  void readDetail(r.id)
}
function close(): void {
  picked.value = null
  detail.value = null
}

async function referRequest(r: BrowserRequest): Promise<void> {
  const d = picked.value === r.id && detail.value ? detail.value : props.tabKey ? await client.call('browser.request', { key: props.tabKey, id: r.id }).catch(() => null) : null
  const head = r.method + ' ' + r.url + '\nStatus: ' + (r.failed ? 'failed, ' + r.failed : (r.status ?? 'pending')) + ' · ' + r.type + ' · ' + msOf(r.ms) + (r.size != null ? ' · ' + bytesOf(r.size) : '')
  const parts = [head]
  if (d) {
    const pick = (h: [string, string][]) => h.filter(([k]) => !/^(cookie|authorization|set-cookie)$/i.test(k)).map(([k, v]) => '  ' + k + ': ' + v).join('\n')
    parts.push('Request headers (cookies and authorization left out):\n' + pick(d.requestHeaders))
    if (d.postData) parts.push('Request body:\n' + cut(d.postData, 4000))
    parts.push('Response headers:\n' + pick(d.responseHeaders))
    if (d.body) parts.push('Response body' + (d.bodyNote ? ' (' + d.bodyNote + ')' : '') + ':\n' + cut(d.body, 6000))
    else if (d.bodyNote) parts.push('Response body: ' + d.bodyNote)
  }
  parts.push('Page: ' + props.url)
  referToAgent(parts.join('\n\n'), 'devtools', {
    name: r.method + ' ' + nameOf(r) + ' → ' + (r.failed ? 'failed' : (r.status ?? '…')),
    handle: 'request',
  })
}
function cut(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + '\n… (' + s.length + ' characters in all)' : s
}

/* ── Storage ───────────────────────────────────────────────────────────── */

const area = ref<BrowserStorageArea>('local')
const store = ref<BrowserStorage | null>(null)
const storeFilter = ref('')
const reading = ref(false)
async function readStorage(): Promise<void> {
  if (!props.tabKey) return
  reading.value = true
  store.value = await client.call('browser.storage', { key: props.tabKey }).catch(() => null)
  reading.value = false
}
watch([panel, () => props.url, () => props.tabKey], () => {
  if (panel.value === 'storage') void readStorage()
}, { immediate: true })

type KV = { key: string; value: string; note?: string }
const rows = computed<KV[]>(() => {
  const s = store.value
  if (!s) return []
  const all: KV[] =
    area.value === 'cookies'
      ? s.cookies.map((c) => ({
          key: c.name,
          value: c.value,
          note: [c.domain + c.path, c.httpOnly && 'HttpOnly', c.secure && 'Secure', c.sameSite, c.expires > 0 ? 'until ' + new Date(c.expires * 1000).toLocaleString() : 'session']
            .filter(Boolean)
            .join(' · '),
        }))
      : area.value === 'local'
        ? s.local
        : s.session
  const q = storeFilter.value.trim().toLowerCase()
  return q ? all.filter((r) => r.key.toLowerCase().includes(q) || r.value.toLowerCase().includes(q)) : all
})

const editing = ref<string | null>(null)
const draft = ref('')
function edit(r: KV): void {
  editing.value = r.key
  draft.value = r.value
}
async function edited(op: 'set' | 'delete' | 'clear', name = '', value = ''): Promise<void> {
  if (!props.tabKey) return
  store.value = await client.call('browser.storageEdit', { key: props.tabKey, area: area.value, op, name, value }).catch(() => store.value)
  editing.value = null
}
const newKey = ref('')
const newValue = ref('')
async function add(): Promise<void> {
  const k = newKey.value.trim()
  if (!k) return
  await edited('set', k, newValue.value)
  newKey.value = ''
  newValue.value = ''
}

/** A value as it reads best: JSON laid out, anything else as it is. */
function shown(v: string): string {
  if (!/^\s*[[{]/.test(v)) return v
  try {
    return JSON.stringify(JSON.parse(v))
  } catch {
    return v
  }
}

/* ── the drawer's height ───────────────────────────────────────────────── */

const height = ref(Number(localStorage.getItem('cockpit.devtools.h')) || 260)
function drag(e: PointerEvent): void {
  const start = e.clientY
  const from = height.value
  const el = e.currentTarget as HTMLElement
  el.setPointerCapture(e.pointerId)
  const move = (m: PointerEvent) => {
    height.value = Math.max(120, Math.min(window.innerHeight - 200, from + (start - m.clientY)))
  }
  const up = () => {
    el.removeEventListener('pointermove', move)
    el.removeEventListener('pointerup', up)
    localStorage.setItem('cockpit.devtools.h', String(Math.round(height.value)))
  }
  el.addEventListener('pointermove', move)
  el.addEventListener('pointerup', up)
}

// Last, so everything `load` touches is declared: run earlier, it threw in the
// dead zone of `picked` and the console opened empty.
watch(() => props.tabKey, (k) => void load(k), { immediate: true })
watch(() => state.connection, (c, was) => {
  if (c === 'connected' && was !== 'connected') void load(props.tabKey)
})
onBeforeUnmount(() => stop?.())

defineExpose({ errors })
</script>

<template>
  <section class="devtools" :style="{ height: height + 'px' }">
    <div class="grip" @pointerdown.prevent="drag" />
    <header class="dhead">
      <div class="tabs" role="tablist">
        <button role="tab" :class="{ on: panel === 'console' }" @click="panel = 'console'">
          Console
          <span v-if="errors" class="n bad">{{ errors }}</span>
          <span v-else-if="warnings" class="n warn">{{ warnings }}</span>
        </button>
        <button role="tab" :class="{ on: panel === 'network' }" @click="panel = 'network'">
          Network
          <span v-if="failing" class="n bad">{{ failing }}</span>
        </button>
        <button role="tab" :class="{ on: panel === 'storage' }" @click="panel = 'storage'">Storage</button>
      </div>
      <span class="grow" />
      <button class="icon-btn" title="Close the devtools" aria-label="Close the devtools" @click="emit('close')"><X class="sm" /></button>
    </header>

    <!-- Console -->
    <template v-if="panel === 'console'">
      <div class="bar">
        <input v-model="consoleFilter" class="filter" placeholder="Filter" spellcheck="false" />
        <div class="seg">
          <button :class="{ on: level === 'all' }" @click="level = 'all'">All</button>
          <button :class="{ on: level === 'errors' }" @click="level = 'errors'">Errors</button>
          <button :class="{ on: level === 'warnings' }" @click="level = 'warnings'">Warnings</button>
          <button :class="{ on: level === 'logs' }" @click="level = 'logs'">Logs</button>
        </div>
        <span class="grow" />
        <button class="icon-btn" title="Clear the console" aria-label="Clear the console" @click="clear('console')"><Ban class="sm" /></button>
      </div>
      <div ref="scroller" class="list mono">
        <div v-for="l in shownLines" :key="l.id" class="line" :class="'lv-' + l.level">
          <ChevronRight v-if="l.level === 'input'" class="lead" />
          <span v-else-if="l.level === 'result'" class="lead arrow">←</span>
          <span class="txt">{{ l.text }}</span>
          <span v-if="l.source" class="src" :title="l.source">{{ l.source.split('/').pop() }}</span>
          <span class="at">{{ time(l.at) }}</span>
          <button
            v-if="l.level !== 'input' && l.level !== 'nav'"
            class="refer"
            title="Add to the conversation"
            aria-label="Add to the conversation"
            @click="referLine(l)"
          >
            <MessageSquarePlus />
          </button>
        </div>
        <p v-if="!shownLines.length" class="none">{{ lines.length ? 'Nothing matches.' : 'Nothing logged yet.' }}</p>
      </div>
      <form class="prompt mono" @submit.prevent="run">
        <ChevronRight class="lead" />
        <textarea
          v-model="expression"
          rows="1"
          spellcheck="false"
          placeholder="Run JavaScript in the page"
          :disabled="!tabKey"
          @keydown.enter.exact.prevent="run"
          @keydown.up="walk($event, 1)"
          @keydown.down="walk($event, -1)"
        />
      </form>
    </template>

    <!-- Network -->
    <template v-else-if="panel === 'network'">
      <div class="bar">
        <input v-model="netFilter" class="filter" placeholder="Filter URLs" spellcheck="false" />
        <div class="seg kinds">
          <button v-for="k in KINDS" :key="k.id" :class="{ on: kind === k.id }" @click="kind = k.id">{{ k.label }}</button>
        </div>
        <select v-model="kind" class="kindpick" aria-label="Type">
          <option v-for="k in KINDS" :key="k.id" :value="k.id">{{ k.label }}</option>
        </select>
        <button class="chipbtn" :class="{ on: failedOnly }" title="Only failed requests and 4xx/5xx answers" @click="failedOnly = !failedOnly">Errors</button>
        <span class="grow" />
        <span class="dim totals">{{ totals }}</span>
        <button class="icon-btn" title="Clear the list" aria-label="Clear the list" @click="clear('network')"><Ban class="sm" /></button>
      </div>
      <div class="net" :class="{ split: picked }">
        <div class="list">
          <table class="grid">
            <thead>
              <tr><th class="st">Status</th><th class="me">Method</th><th>Name</th><th v-if="!picked" class="ty">Type</th><th v-if="!picked" class="sz">Size</th><th class="tm">Time</th></tr>
            </thead>
            <tbody>
              <tr
                v-for="r in shownRequests"
                :key="r.id"
                :class="{ bad: bad(r), on: picked === r.id, wait: r.status == null && !r.failed }"
                :title="r.url"
                @click="pick(r)"
              >
                <td class="st mono">{{ r.failed ? '✕' : (r.status ?? '…') }}</td>
                <td class="me mono">{{ r.method }}</td>
                <td class="nm"><span class="name">{{ nameOf(r) }}</span><span class="path">{{ pathOf(r) }}</span></td>
                <td v-if="!picked" class="ty">{{ r.type }}</td>
                <td v-if="!picked" class="sz mono">{{ bytesOf(r.size) }}</td>
                <td class="tm mono">{{ msOf(r.ms) }}</td>
              </tr>
            </tbody>
          </table>
          <p v-if="!shownRequests.length" class="none">{{ requests.length ? 'Nothing matches.' : 'No requests since the page loaded. Reload to see them all.' }}</p>
        </div>
        <aside v-if="picked" class="detail">
          <div class="bar">
            <div class="seg">
              <button :class="{ on: detailTab === 'headers' }" @click="detailTab = 'headers'">Headers</button>
              <button :class="{ on: detailTab === 'payload' }" @click="detailTab = 'payload'">Payload</button>
              <button :class="{ on: detailTab === 'response' }" @click="detailTab = 'response'">Response</button>
            </div>
            <span class="grow" />
            <button
              class="icon-btn"
              title="Add to the conversation"
              aria-label="Add to the conversation"
              @click="referRequest(requests.find((r) => r.id === picked)!)"
            >
              <MessageSquarePlus class="sm" />
            </button>
            <button class="icon-btn" title="Close" aria-label="Close" @click="close"><X class="sm" /></button>
          </div>
          <div v-if="!detail" class="none">Reading…</div>
          <div v-else-if="detailTab === 'headers'" class="body">
            <p class="url mono">{{ detail.method }} {{ detail.url }}</p>
            <p class="facts">
              <span :class="{ bad: bad(detail) }">{{ detail.failed ? 'Failed: ' + detail.failed : detail.status ?? 'Pending' }}</span>
              · {{ detail.type }} · {{ msOf(detail.ms) }}<template v-if="detail.size != null"> · {{ bytesOf(detail.size) }}</template>
            </p>
            <h4>Response headers</h4>
            <dl class="kv mono">
              <template v-for="[k, v] in detail.responseHeaders" :key="'s' + k"><dt>{{ k }}</dt><dd>{{ v }}</dd></template>
            </dl>
            <h4>Request headers</h4>
            <dl class="kv mono">
              <template v-for="[k, v] in detail.requestHeaders" :key="'q' + k"><dt>{{ k }}</dt><dd>{{ v }}</dd></template>
            </dl>
          </div>
          <div v-else-if="detailTab === 'payload'" class="body">
            <pre v-if="detail.postData" class="mono">{{ detail.postData }}</pre>
            <p v-else class="none">Nothing was sent with this request.</p>
          </div>
          <div v-else class="body">
            <p v-if="detail.bodyNote" class="facts">{{ detail.bodyNote }}</p>
            <pre v-if="detail.body !== null" class="mono">{{ detail.body }}</pre>
          </div>
        </aside>
      </div>
    </template>

    <!-- Storage -->
    <template v-else>
      <div class="bar">
        <div class="seg">
          <button :class="{ on: area === 'local' }" @click="area = 'local'">Local <span class="dim">{{ store?.local.length ?? '' }}</span></button>
          <button :class="{ on: area === 'session' }" @click="area = 'session'">Session <span class="dim">{{ store?.session.length ?? '' }}</span></button>
          <button :class="{ on: area === 'cookies' }" @click="area = 'cookies'">Cookies <span class="dim">{{ store?.cookies.length ?? '' }}</span></button>
        </div>
        <input v-model="storeFilter" class="filter" placeholder="Filter" spellcheck="false" />
        <span class="grow" />
        <span class="dim">{{ store?.origin }}</span>
        <button class="icon-btn" title="Read again" aria-label="Read again" @click="readStorage"><RefreshCw class="sm" :class="{ spin: reading }" /></button>
        <button class="icon-btn" :disabled="!rows.length" :title="'Clear all of ' + (area === 'cookies' ? 'the cookies' : area + 'Storage')" aria-label="Clear all" @click="edited('clear')"><Trash2 class="sm" /></button>
      </div>
      <div class="list">
        <table class="grid kvt">
          <thead><tr><th class="k">{{ area === 'cookies' ? 'Name' : 'Key' }}</th><th>Value</th><th class="x" /></tr></thead>
          <tbody>
            <tr v-for="r in rows" :key="r.key">
              <td class="k mono" :title="r.key">{{ r.key }}</td>
              <td class="v mono" :title="r.note ?? 'Double-click to edit'" @dblclick="edit(r)">
                <input
                  v-if="editing === r.key"
                  v-model="draft"
                  class="cell mono"
                  spellcheck="false"
                  autofocus
                  @keydown.enter.prevent="edited('set', r.key, draft)"
                  @keydown.esc.stop="editing = null"
                  @blur="editing = null"
                />
                <template v-else>
                  <span class="val">{{ shown(r.value) }}</span>
                  <span v-if="r.note" class="note">{{ r.note }}</span>
                </template>
              </td>
              <td class="x">
                <button class="icon-btn" :title="'Delete ' + r.key" :aria-label="'Delete ' + r.key" @click="edited('delete', r.key)"><X class="sm" /></button>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-if="!rows.length" class="none">{{ store ? 'Nothing stored.' : 'No page open.' }}</p>
      </div>
      <form class="addrow" @submit.prevent="add">
        <input v-model="newKey" class="cell mono" :placeholder="area === 'cookies' ? 'Name' : 'Key'" spellcheck="false" />
        <input v-model="newValue" class="cell mono" placeholder="Value" spellcheck="false" />
        <button class="icon-btn" type="submit" :disabled="!newKey.trim()" title="Add" aria-label="Add"><Plus class="sm" /></button>
      </form>
    </template>
  </section>
</template>

<style scoped>
.devtools {
  container-type: inline-size;
  position: relative;
  flex: none;
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-top: 1px solid var(--line);
  background: var(--surface-review);
  font-size: var(--fs-xs);
}
.grip {
  position: absolute;
  top: -3px;
  left: 0;
  right: 0;
  height: 6px;
  cursor: row-resize;
  z-index: 2;
}
.dhead, .bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 6px 0 8px;
}
.dhead { height: 32px; border-bottom: 1px solid var(--line-soft); }
.bar { height: 30px; border-bottom: 1px solid var(--line-soft); }
.grow { flex: 1; }
.dim { color: var(--text-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mono { font-family: var(--mono); }

.tabs { display: flex; gap: 2px; }
.tabs > button {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 8px;
  border-radius: var(--radius-sm);
  color: var(--text-muted);
  font-size: var(--fs-xs);
}
.tabs > button:hover { background: var(--hover); color: var(--text); }
.tabs > button.on { background: var(--active); color: var(--text); }
.n {
  min-width: 15px;
  padding: 0 4px;
  border-radius: 8px;
  font-size: 10px;
  line-height: 15px;
  text-align: center;
}
.n.bad { background: var(--danger-soft); color: var(--danger); }
.n.warn { background: var(--warn-soft); color: var(--warn); }

.filter, .cell {
  height: 22px;
  min-width: 0;
  padding: 0 7px;
  border: 0;
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
  color: var(--text);
  font-size: var(--fs-xs);
  outline: none;
}
.filter:focus, .cell:focus { box-shadow: 0 0 0 1px var(--accent); }
.seg > button { height: 20px; padding: 0 7px; font-size: 11px; }
.chipbtn {
  height: 20px;
  padding: 0 7px;
  border-radius: var(--radius-sm);
  color: var(--text-muted);
  font-size: 11px;
}
.chipbtn:hover { background: var(--hover); }
.chipbtn.on { background: var(--danger-soft); color: var(--danger); }

.list { flex: 1; min-height: 0; overflow: auto; }
.none { margin: 14px 12px; color: var(--text-dim); }

/* Console */
.line {
  position: relative;
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 3px 8px 3px 10px;
  border-bottom: 1px solid var(--line-soft);
  line-height: 1.45;
}
.line .txt { flex: 1; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.line .src, .line .at { flex: none; color: var(--text-dim); font-size: 10.5px; }
.line .src { max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.line .lead { flex: none; width: 12px; height: 12px; color: var(--text-dim); align-self: center; }
.line .arrow { text-align: center; }
.lv-error, .lv-network { background: var(--danger-soft); color: var(--danger); }
.lv-warning { background: var(--warn-soft); color: var(--warn); }
.lv-debug, .lv-nav { color: var(--text-dim); }
.lv-nav { font-style: italic; }
.lv-input { color: var(--accent); }
.refer {
  position: absolute;
  right: 6px;
  top: 2px;
  display: none;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-sm);
  background: var(--panel-raised);
  box-shadow: var(--shadow-xs);
  color: var(--text-muted);
}
.refer svg { width: 13px; height: 13px; }
.line:hover .refer { display: inline-flex; }
.refer:hover { color: var(--accent); }
.prompt {
  flex: none;
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 5px 8px 5px 10px;
  border-top: 1px solid var(--line-soft);
}
.prompt .lead { width: 12px; height: 12px; margin-top: 3px; color: var(--accent); flex: none; }
.prompt textarea {
  flex: 1;
  min-height: 18px;
  max-height: 120px;
  border: 0;
  outline: none;
  resize: none;
  background: none;
  color: var(--text);
  font: inherit;
  field-sizing: content;
}

/* Network */
.net { flex: 1; min-height: 0; display: flex; }
.net > .list { flex: 1; }
.net.split > .list { flex: 0 0 42%; border-right: 1px solid var(--line); }
.grid { width: 100%; border-collapse: collapse; table-layout: fixed; }
.grid th {
  position: sticky;
  top: 0;
  z-index: 1;
  height: 22px;
  padding: 0 8px;
  background: var(--surface-review);
  border-bottom: 1px solid var(--line-soft);
  color: var(--text-dim);
  font-weight: 500;
  text-align: left;
}
.grid td {
  height: 22px;
  padding: 0 8px;
  border-bottom: 1px solid var(--line-soft);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.grid tbody tr { cursor: default; }
.grid tbody tr:hover { background: var(--hover); }
.grid tbody tr.on { background: var(--selected); }
.grid tr.bad td { color: var(--danger); }
.grid tr.wait td { color: var(--text-dim); }
.st { width: 52px; }
.me { width: 60px; }
.ty { width: 80px; color: var(--text-muted); }
.sz { width: 70px; text-align: right; }
.tm { width: 64px; text-align: right; }
.nm .name { margin-right: 8px; }
.nm .path { color: var(--text-dim); }
.detail { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.detail .body { flex: 1; min-height: 0; overflow: auto; padding: 8px 10px; }
.detail .url { margin: 0 0 4px; overflow-wrap: anywhere; color: var(--text); }
.detail .facts { margin: 0 0 8px; color: var(--text-muted); }
.detail .facts .bad { color: var(--danger); }
.detail h4 { margin: 10px 0 4px; font-size: var(--fs-xs); font-weight: 600; color: var(--text-muted); }
.kv { display: grid; grid-template-columns: minmax(100px, max-content) 1fr; gap: 2px 12px; margin: 0; }
.kv dt { color: var(--text-muted); }
.kv dd { margin: 0; overflow-wrap: anywhere; }
.detail pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 11px; }

.kindpick {
  display: none;
  height: 22px;
  border: 0;
  border-radius: var(--radius-sm);
  background: var(--bg-sunken);
  color: var(--text);
  font-size: 11px;
}
.filter { flex: 0 1 150px; min-width: 70px; }
/* A narrow column: the types fold into a list, and a request's detail takes the panel. */
@container (max-width: 640px) {
  .kinds, .totals { display: none; }
  .kindpick { display: block; }
  .net.split > .list { display: none; }
  .grid .ty, .grid .sz { display: none; }
  .st { width: 48px; }
  .me { width: 58px; }
  .nm .path { display: none; }
}

/* Storage */
.kvt .k { width: 32%; }
.kvt .x { width: 30px; padding: 0 2px; }
.kvt .v { position: relative; }
.kvt .v .val { color: var(--text); }
.kvt .v .note { margin-left: 10px; color: var(--text-dim); font-family: var(--font); }
.kvt .x .icon-btn { width: 20px; height: 20px; opacity: 0; }
.kvt tr:hover .x .icon-btn { opacity: 1; }
.kvt .cell { width: 100%; }
.addrow {
  flex: none;
  display: flex;
  gap: 6px;
  padding: 5px 6px 5px 8px;
  border-top: 1px solid var(--line-soft);
}
.addrow .cell:first-child { flex: 0 0 30%; }
.addrow .cell:nth-child(2) { flex: 1; }
</style>
