import { hostname } from 'node:os'
import type { Locator } from 'playwright-core'
import type { Conversation } from '@cockpit/shared'
import * as browser from './browser.js'

/**
 * The agent's hands on a browser: look at its own work the way the person will.
 *
 * Served on the `cockpit` server beside memory and wrap_up. Every call acts on
 * the conversation's own tab (`browser.ts`), which the person can watch and
 * take over in the Browser tool — so what the agent sees and what the person
 * sees are the same page, not two that happen to share a URL.
 *
 * Elements are named by the refs of an accessibility snapshot (`[ref=e12]`),
 * not by pixels or selectors the agent made up: Playwright's own AI snapshot,
 * whose refs resolve back to the element. Every action answers with the page
 * as it is after it, so the next ref is already in hand.
 */

export const SERVER = 'cockpit'

const NAV = 'browser_navigate'
const SNAP = 'browser_snapshot'
const CLICK = 'browser_click'
const TYPE = 'browser_type'
const PRESS = 'browser_press'
const SELECT = 'browser_select'
const HOVER = 'browser_hover'
const WAIT = 'browser_wait'
const SHOT = 'browser_screenshot'
const RESIZE = 'browser_resize'
const CONSOLE = 'browser_console'
const EVAL = 'browser_evaluate'
const OPTIONS = 'browser_options'
const NETWORK = 'browser_network'
const STORAGE = 'browser_storage'
const RESPONSIVE = 'browser_responsive'

export const NAMES = [NAV, SNAP, CLICK, TYPE, PRESS, SELECT, HOVER, WAIT, SHOT, RESIZE, CONSOLE, EVAL, OPTIONS, NETWORK, STORAGE, RESPONSIVE]
export const TOOL_NAMES = NAMES.map((n) => 'mcp__' + SERVER + '__' + n)
export const SHOT_TOOL = 'mcp__' + SERVER + '__' + SHOT
export const RESPONSIVE_TOOL = 'mcp__' + SERVER + '__' + RESPONSIVE
export const OPTIONS_TOOL = 'mcp__' + SERVER + '__' + OPTIONS

/** A snapshot past this is cut: a page that big is read in parts, by acting on it. */
const SNAP_MAX = 14_000
/** Claude refuses an image taller than 8000 px; a full page is clipped short of it. */
const SHOT_MAX_H = 7800
/** Past this the image goes to the model as JPEG: an image block has a size cap. */
const PNG_MAX = 3_500_000
const EVAL_TIMEOUT = 15_000
const ACT_TIMEOUT = 6000

const PRESETS: Record<string, { width: number; height: number }> = {
  mobile: { width: 390, height: 844 },
  tablet: { width: 820, height: 1180 },
  laptop: { width: 1280, height: 800 },
  desktop: { width: 1440, height: 900 },
  wide: { width: 1920, height: 1080 },
}

const REF = {
  type: 'string',
  description: 'The element\'s ref from the latest snapshot, e.g. "e12"; or "css=<selector>" for an element the person picked (its chip gives the selector).',
}
const ELEMENT = { type: 'string', description: 'A few words naming the element, for the person reading the transcript ("Save button").' }

const WHERE =
  'The browser runs on the machine Cockpit\'s core runs on, beside the repositories: http://localhost:<port> reaches the dev servers started there. ' +
  'The person can watch this same page live in Cockpit\'s Browser tool and may click in it too.'

export const TOOLS = [
  {
    name: NAV,
    description:
      'Open a URL in this conversation\'s browser tab, or go "back", "forward" or "reload". ' + WHERE + ' ' +
      'Answers with the page\'s accessibility snapshot: act on elements by their [ref=…]. ' +
      'Use it to check UI work in the running app, not to read documentation (use the web tools for that).',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'A URL ("http://localhost:5173/settings", "localhost:3000"), or back / forward / reload.' } },
      required: ['url'],
    },
  },
  {
    name: SNAP,
    description: 'The current page as an accessibility snapshot with element refs. Prefer it to a screenshot for finding and acting on elements.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: CLICK,
    description: 'Click an element by its ref. Answers with the page after the click.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: REF,
        element: ELEMENT,
        double: { type: 'boolean', description: 'A double click.' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        modifiers: { type: 'array', items: { type: 'string', enum: ['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'] } },
      },
      required: ['ref'],
    },
  },
  {
    name: TYPE,
    description: 'Type into a text field by its ref, replacing what is in it. Answers with the page after.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: REF,
        element: ELEMENT,
        text: { type: 'string' },
        submit: { type: 'boolean', description: 'Press Enter after.' },
        slowly: { type: 'boolean', description: 'One key at a time, for fields that react to each key (autocomplete). Appends instead of replacing.' },
      },
      required: ['ref', 'text'],
    },
  },
  {
    name: PRESS,
    description: 'Press a key or a combination on the focused element: "Enter", "Escape", "Tab", "ArrowDown", "ControlOrMeta+a".',
    inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
  },
  {
    name: SELECT,
    description: 'Choose options in a <select> by its ref.',
    inputSchema: {
      type: 'object',
      properties: { ref: REF, element: ELEMENT, values: { type: 'array', items: { type: 'string' }, description: 'Option values or labels.' } },
      required: ['ref', 'values'],
    },
  },
  {
    name: HOVER,
    description: 'Hover an element by its ref (menus, tooltips).',
    inputSchema: { type: 'object', properties: { ref: REF, element: ELEMENT }, required: ['ref'] },
  },
  {
    name: WAIT,
    description: 'Wait for text to appear or to go, or for a number of seconds (at most 30).',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' }, textGone: { type: 'string' }, seconds: { type: 'number' } },
    },
  },
  {
    name: SHOT,
    description:
      'A screenshot of the page (or one element by ref, or the full scrolling page). You see it, and so does the person: it is drawn in the conversation. ' +
      'Take one to check how something looks, and one to show the person the result of visual work. ' +
      'Each answers with its id (shot:…), which browser_options can reuse.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Only this element.' },
        fullPage: { type: 'boolean', description: 'The whole scrolling page, not only what fits in the window.' },
      },
    },
  },
  {
    name: RESIZE,
    description:
      'Resize the page\'s viewport, to check a layout at another size. A preset (mobile 390×844, tablet 820×1180, laptop 1280×800, desktop 1440×900, wide 1920×1080) or width and height. ' +
      'The size you set stands for the person watching too: when you are done checking, set preset "fit" to give the page back the size of their view.',
    inputSchema: {
      type: 'object',
      properties: {
        preset: { type: 'string', enum: [...Object.keys(PRESETS), 'fit'] },
        width: { type: 'number' },
        height: { type: 'number' },
      },
    },
  },
  {
    name: CONSOLE,
    description: 'The page\'s console messages, uncaught errors, failed requests and HTTP errors. By default only what is new since you last asked.',
    inputSchema: {
      type: 'object',
      properties: {
        all: { type: 'boolean', description: 'Everything kept for this tab, not only what is new.' },
        errorsOnly: { type: 'boolean' },
      },
    },
  },
  {
    name: EVAL,
    description: 'Run a JavaScript function in the page and get its JSON result, for inspecting state or computed styles: "() => getComputedStyle(document.body).fontSize".',
    inputSchema: { type: 'object', properties: { function: { type: 'string' } }, required: ['function'] },
  },
  {
    name: NETWORK,
    description:
      'The requests the page made since its last navigation, as a browser\'s Network panel lists them: method, status, type, size, time, URL, each with an id. ' +
      'Give `id` for one request in full: its headers both ways, what was sent, and the response body (cut when long). ' +
      'Use it to debug an API call the UI makes: a 4xx/5xx, a wrong payload, a missing header, CORS.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'One request\'s id from the list ("q42"), for its detail.' },
        filter: { type: 'string', description: 'Only URLs containing this.' },
        failedOnly: { type: 'boolean', description: 'Only failed requests and 4xx/5xx answers.' },
        apiOnly: { type: 'boolean', description: 'Only fetch/XHR, the calls the app itself makes.' },
      },
    },
  },
  {
    name: STORAGE,
    description: 'The page\'s cookies, localStorage and sessionStorage, for checking what the app keeps (a session, a feature flag, a cached state).',
    inputSchema: { type: 'object', properties: { filter: { type: 'string', description: 'Only keys or cookie names containing this.' } } },
  },
  {
    name: RESPONSIVE,
    description:
      'Screenshots of the page at several viewport sizes in one call, to check a layout is responsive: by default mobile 390×844, tablet 820×1180 and desktop 1440×900. ' +
      'You see them all and so does the person. The size the page had is given back after.',
    inputSchema: {
      type: 'object',
      properties: {
        sizes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Presets (mobile, tablet, laptop, desktop, wide) or "<width>x<height>", two to five of them.',
        },
        fullPage: { type: 'boolean', description: 'The whole scrolling page at each size, not only what fits.' },
      },
    },
  },
  {
    name: OPTIONS,
    description:
      'Show the person two to six labelled options side by side, as images they pick from, when a visual choice is theirs: layouts, colours, spacings, variants of a screen. ' +
      'Each option is a screenshot you already took (its shot id) or a URL that is captured now (a route, or the same page with a query that switches the variant). ' +
      'Build the variants in the real app, not as mock-ups; put the current look first as "Today" when there is one. ' +
      'Their pick comes back as their next message, so end your turn after this unless they asked you to choose.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'One short line above the options ("Which header?").' },
        options: {
          type: 'array',
          minItems: 2,
          maxItems: 6,
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', description: 'Short and literal: "A · Today", "B · 12px gap", "#8c8c9c".' },
              shot: { type: 'string', description: 'A shot id from browser_screenshot.' },
              url: { type: 'string', description: 'Or a URL to capture at the current viewport.' },
              note: { type: 'string', description: 'One line on what differs.' },
            },
            required: ['label'],
          },
        },
        recommend: { type: 'string', description: 'The label you would pick, if you have a view.' },
      },
      required: ['options'],
    },
  },
]

type Block = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
type Result = { content: Block[]; isError?: boolean }

const text = (t: string, isError = false): Result => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) })

function str(args: Record<string, unknown>, k: string): string {
  return typeof args[k] === 'string' ? (args[k] as string).trim() : ''
}

/** Playwright's errors carry a call log; the first line is the reason. */
function reason(e: unknown): string {
  const m = (e as Error)?.message ?? String(e)
  return m.split('\n').find((l) => l.trim())?.replace(/^\w+\.\w+:\s*/, '').trim() ?? m
}

/**
 * The element a ref names, or a refusal at once: a ref from an older snapshot
 * would otherwise wait out the whole action timeout before saying so.
 */
async function locate(t: Awaited<ReturnType<typeof browser.tab>>, ref: string): Promise<Locator> {
  // A picked element is named by its selector: it came from the person, not a snapshot.
  if (ref.startsWith('css=')) {
    const l = t.page.locator(ref).first()
    if (!(await l.count().catch(() => 0))) throw new Error('Nothing matches ' + ref + ' on the page now')
    return l
  }
  if (!/^[a-z0-9]+$/i.test(ref)) throw new Error('"' + ref + '" is not a ref: use one like "e12" from the latest snapshot')
  const l = t.page.locator('aria-ref=' + ref)
  if (!(await l.count().catch(() => 0))) throw new Error('No element ' + ref + ' on the page now')
  return l
}

async function snapshot(t: Awaited<ReturnType<typeof browser.tab>>): Promise<string> {
  try {
    const s = await t.page.ariaSnapshot({ mode: 'ai', timeout: 10_000 })
    return s.length > SNAP_MAX ? s.slice(0, SNAP_MAX) + '\n… (cut at ' + SNAP_MAX + ' characters: act on what is above, or scroll and snapshot again)' : s
  } catch (e) {
    return '(no snapshot: ' + reason(e) + ')'
  }
}

async function pageLine(t: Awaited<ReturnType<typeof browser.tab>>): Promise<string> {
  const title = await t.page.title().catch(() => '')
  const v = t.page.viewportSize()
  return 'Page: ' + (title ? '"' + title + '" ' : '') + t.page.url() + (v ? '  (' + v.width + '×' + v.height + ')' : '')
}

/** What every action answers with: what happened, where the page is, what broke, and the page. */
async function after(t: Awaited<ReturnType<typeof browser.tab>>, what: string, withSnapshot = true): Promise<Result> {
  // A click that navigates or re-renders: give it a moment to land.
  await t.page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {})
  await t.page.waitForTimeout(150)
  const errors = browser.newErrors(t)
  const lines = [what, await pageLine(t)]
  if (errors) lines.push(errors + ' new console error' + (errors === 1 ? '' : 's') + ': browser_console shows ' + (errors === 1 ? 'it' : 'them') + '.')
  if (withSnapshot) lines.push('', await snapshot(t))
  return text(lines.join('\n'))
}

function unreachable(url: string, why: string): string {
  if (/ERR_CONNECTION_REFUSED|ECONNREFUSED/.test(why)) {
    return 'Nothing answers at ' + url + ' on ' + hostname() + ', the machine Cockpit\'s core and this browser run on. ' +
      'Is its dev server running there? Start it, then navigate again.'
  }
  if (/ERR_NAME_NOT_RESOLVED/.test(why)) return 'No such host: ' + url + '.'
  return 'Could not open ' + url + ': ' + why
}

export async function call(c: Conversation, name: string, args: Record<string, unknown> = {}): Promise<Result> {
  if (!browser.findChromium()) return text(browser.NO_BROWSER, true)
  // A tab closed under the agent (idle, evicted, crashed) is said once, first.
  const lost = browser.goneWhy(c.id)
  const r = await run(c, name, args)
  if (lost) r.content.unshift({ type: 'text', text: lost })
  return r
}

async function run(c: Conversation, name: string, args: Record<string, unknown>): Promise<Result> {
  const key = c.id
  try {
    switch (name) {
      case NAV: {
        const raw = str(args, 'url')
        if (!raw) return text('`url` is empty.', true)
        const t = await browser.tab(key)
        return await browser.acting(t, async () => {
          if (raw === 'back' || raw === 'forward' || raw === 'reload') {
            if (raw === 'back') await t.page.goBack({ timeout: 15_000 })
            else if (raw === 'forward') await t.page.goForward({ timeout: 15_000 })
            else await t.page.reload({ timeout: 30_000 })
            return after(t, 'Went ' + raw + '.')
          }
          const url = browser.normalizeUrl(raw)
          try {
            await browser.carrySignIn(url)
            const r = await t.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
            const status = r?.status()
            return after(t, 'Opened ' + url + (status && status >= 400 ? ': the server answered ' + status + '.' : '.'))
          } catch (e) {
            return text(unreachable(url, reason(e)), true)
          }
        })
      }

      case SNAP: {
        const t = await browser.tab(key)
        if (t.page.url() === 'about:blank') return text('This conversation\'s tab is empty: open a page with browser_navigate first.')
        return text((await pageLine(t)) + '\n\n' + (await snapshot(t)))
      }

      case CLICK: {
        const t = await browser.tab(key)
        const ref = str(args, 'ref')
        return await browser.acting(t, async () => {
          const l = await locate(t, ref)
          const opts = {
            timeout: ACT_TIMEOUT,
            button: (['left', 'right', 'middle'].includes(str(args, 'button')) ? str(args, 'button') : 'left') as 'left' | 'right' | 'middle',
            modifiers: Array.isArray(args.modifiers) ? (args.modifiers as ('Alt' | 'Control' | 'ControlOrMeta' | 'Meta' | 'Shift')[]) : undefined,
          }
          if (args.double === true) await l.dblclick(opts)
          else await l.click(opts)
          return after(t, 'Clicked ' + (str(args, 'element') || ref) + '.')
        })
      }

      case TYPE: {
        const t = await browser.tab(key)
        const ref = str(args, 'ref')
        const value = typeof args.text === 'string' ? args.text : ''
        return await browser.acting(t, async () => {
          const l = await locate(t, ref)
          if (args.slowly === true) await l.pressSequentially(value, { delay: 40, timeout: ACT_TIMEOUT * 3 })
          else await l.fill(value, { timeout: ACT_TIMEOUT })
          if (args.submit === true) await l.press('Enter', { timeout: ACT_TIMEOUT })
          return after(t, 'Typed into ' + (str(args, 'element') || ref) + (args.submit === true ? ' and pressed Enter.' : '.'))
        })
      }

      case PRESS: {
        const t = await browser.tab(key)
        const k = str(args, 'key')
        if (!k) return text('`key` is empty.', true)
        return await browser.acting(t, async () => {
          await t.page.keyboard.press(k)
          return after(t, 'Pressed ' + k + '.')
        })
      }

      case SELECT: {
        const t = await browser.tab(key)
        const values = Array.isArray(args.values) ? args.values.filter((v): v is string => typeof v === 'string') : []
        return await browser.acting(t, async () => {
          const l = await locate(t, str(args, 'ref'))
          const picked = await l.selectOption(values, { timeout: ACT_TIMEOUT })
          return after(t, 'Selected ' + picked.join(', ') + ' in ' + (str(args, 'element') || str(args, 'ref')) + '.')
        })
      }

      case HOVER: {
        const t = await browser.tab(key)
        return await browser.acting(t, async () => {
          await (await locate(t, str(args, 'ref'))).hover({ timeout: ACT_TIMEOUT })
          return after(t, 'Hovering ' + (str(args, 'element') || str(args, 'ref')) + '.')
        })
      }

      case WAIT: {
        const t = await browser.tab(key)
        return await browser.acting(t, async () => {
          const show = str(args, 'text')
          const gone = str(args, 'textGone')
          if (show) await t.page.getByText(show).first().waitFor({ state: 'visible', timeout: 30_000 })
          if (gone) await t.page.getByText(gone).first().waitFor({ state: 'hidden', timeout: 30_000 })
          const s = typeof args.seconds === 'number' ? Math.min(30, Math.max(0, args.seconds)) : 0
          if (s) await t.page.waitForTimeout(s * 1000)
          return after(t, show ? '"' + show + '" is on the page.' : gone ? '"' + gone + '" is gone.' : 'Waited ' + s + 's.')
        })
      }

      case SHOT: {
        const t = await browser.tab(key)
        if (t.page.url() === 'about:blank') return text('This conversation\'s tab is empty: open a page with browser_navigate first.', true)
        return await browser.acting(t, async () => {
          const ref = str(args, 'ref')
          const { take, what } = ref
            ? await (async () => {
                const l = await locate(t, ref)
                return { take: (o: Snap) => l.screenshot({ timeout: ACT_TIMEOUT, ...o }), what: 'element ' + ref }
              })()
            : args.fullPage === true
              ? await fullPage(t)
              : { take: (o: Snap) => t.page.screenshot(o), what: 'the viewport' }
          const { id, img } = await capture(c, take, args.fullPage !== true || !!ref)
          return {
            content: [
              { type: 'text', text: 'Screenshot shot:' + id + ' of ' + what + ', ' + (await pageLine(t)).replace(/^Page: /, '') + '. The person sees it in the conversation.' },
              img,
            ],
          }
        })
      }

      case RESIZE: {
        const t = await browser.tab(key)
        // Back to following the person's view, which is where a page starts.
        if (str(args, 'preset') === 'fit') {
          return await browser.acting(t, async () => {
            await browser.resize(t, browser.DEFAULT_VIEWPORT.width, browser.DEFAULT_VIEWPORT.height, true)
            return after(t, 'The page follows the size of the person\'s view again.', false)
          })
        }
        const preset = PRESETS[str(args, 'preset')]
        const w = preset?.width ?? (typeof args.width === 'number' ? Math.round(args.width) : 0)
        const h = preset?.height ?? (typeof args.height === 'number' ? Math.round(args.height) : 0)
        if (w < 200 || h < 200 || w > 3840 || h > 2400) return text('Give a preset, or a width and height between 200×200 and 3840×2400.', true)
        return await browser.acting(t, async () => {
          await browser.resize(t, w, h)
          return after(t, 'The viewport is ' + w + '×' + h + '.', t.page.url() !== 'about:blank')
        })
      }

      case CONSOLE: {
        const t = browser.existing(key)
        if (!t) return text('This conversation has no page open: nothing was logged.')
        const { lines, earlier } = browser.logOf(t, args.all !== true)
        const shown = args.errorsOnly === true ? lines.filter((l) => l.level === 'error' || l.level === 'network') : lines
        if (!shown.length) return text(args.all === true ? 'Nothing logged on this page.' : 'Nothing new since you last looked' + (earlier ? ' (' + earlier + ' earlier: all=true).' : '.'))
        return text(shown.slice(-120).map((l) => '[' + l.level + '] ' + l.text).join('\n'))
      }

      case EVAL: {
        const t = await browser.tab(key)
        const fn = str(args, 'function')
        if (!fn) return text('`function` is empty.', true)
        return await browser.acting(t, async () => {
          // A promise that never settles would hold the turn, and the tab, forever.
          let timer: NodeJS.Timeout | undefined
          const v = await Promise.race([
            t.page.evaluate('(' + fn + ')()'),
            new Promise<never>((_, no) => {
              timer = setTimeout(() => no(new Error('The function had not returned after ' + EVAL_TIMEOUT / 1000 + ' s. Return sooner, or wait in smaller steps')), EVAL_TIMEOUT)
            }),
          ]).finally(() => clearTimeout(timer))
          let out: string
          try {
            out = v === undefined ? 'undefined' : JSON.stringify(v, null, 2)
          } catch {
            out = String(v)
          }
          return text(out.length > 8000 ? out.slice(0, 8000) + '\n… (cut)' : out)
        })
      }

      case OPTIONS:
        return await options(c, args)

      case NETWORK: {
        const t = browser.existing(key)
        if (!t) return text('This conversation has no page open: nothing was requested.')
        const id = str(args, 'id')
        if (id) {
          const d = await browser.requestDetail(key, id)
          if (!d) return text('No request ' + id + ' now: the list starts over at each navigation. Ask for the list again.', true)
          const h = (l: [string, string][]) => l.map(([k, v]) => '  ' + k + ': ' + (v.length > 300 ? v.slice(0, 300) + '…' : v)).join('\n')
          const out = [
            d.method + ' ' + d.url,
            'Status: ' + (d.failed ? 'failed, ' + d.failed : d.status ?? 'pending') + '  ·  ' + (d.type) + (d.ms != null ? '  ·  ' + d.ms + ' ms' : '') + (d.size != null ? '  ·  ' + d.size + ' bytes' : ''),
            '', 'Request headers:', h(d.requestHeaders),
          ]
          if (d.postData) out.push('', 'Request body:', d.postData.length > 4000 ? d.postData.slice(0, 4000) + '\n… (cut)' : d.postData)
          out.push('', 'Response headers:', h(d.responseHeaders) || '  (none)')
          out.push('', 'Response body:' + (d.bodyNote ? ' ' + d.bodyNote : ''))
          if (d.body) out.push(d.body.length > 8000 ? d.body.slice(0, 8000) + '\n… (cut)' : d.body)
          return text(out.join('\n'))
        }
        const f = str(args, 'filter')
        let list = browser.devtools(key).requests
        if (f) list = list.filter((r) => r.url.includes(f))
        if (args.apiOnly === true) list = list.filter((r) => r.type === 'fetch' || r.type === 'xhr')
        if (args.failedOnly === true) list = list.filter((r) => r.failed || (r.status ?? 0) >= 400)
        if (!list.length) return text('No requests' + (f || args.failedOnly || args.apiOnly ? ' match.' : ' since the last navigation.'))
        const shown = list.slice(-100)
        return text(
          (list.length > shown.length ? '(the last ' + shown.length + ' of ' + list.length + ')\n' : '') +
            shown
              .map((r) => r.id + '  ' + r.method + ' ' + (r.failed ? 'FAILED' : r.status ?? '…') + '  ' + r.type + (r.size != null ? '  ' + r.size + 'B' : '') + (r.ms != null ? '  ' + r.ms + 'ms' : '') + '  ' + r.url)
              .join('\n') +
            '\nGive an id for its headers and body.',
        )
      }

      case STORAGE: {
        const s = await browser.storage(key)
        if (!s) return text('This conversation has no page open.')
        const f = str(args, 'filter').toLowerCase()
        const hit = (k: string) => !f || k.toLowerCase().includes(f)
        const cut = (v: string) => (v.length > 400 ? v.slice(0, 400) + '… (' + v.length + ' characters)' : v)
        const out = ['Storage of ' + (s.origin || s.url)]
        const cookies = s.cookies.filter((c) => hit(c.name))
        out.push('', 'Cookies (' + cookies.length + '):')
        for (const c of cookies) out.push('  ' + c.name + ' = ' + cut(c.value) + '  [' + c.domain + c.path + (c.httpOnly ? ', HttpOnly' : '') + (c.secure ? ', Secure' : '') + (c.expires > 0 ? ', expires ' + new Date(c.expires * 1000).toISOString() : ', session') + ']')
        for (const [name, list] of [['localStorage', s.local], ['sessionStorage', s.session]] as const) {
          const l = list.filter((x) => hit(x.key))
          out.push('', name + ' (' + l.length + '):')
          for (const x of l) out.push('  ' + x.key + ' = ' + cut(x.value))
        }
        return text(out.join('\n'))
      }

      case RESPONSIVE: {
        const t = await browser.tab(key)
        if (t.page.url() === 'about:blank') return text('This conversation\'s tab is empty: open a page with browser_navigate first.', true)
        const asked = Array.isArray(args.sizes) && args.sizes.length ? (args.sizes as unknown[]).filter((x): x is string => typeof x === 'string') : ['mobile', 'tablet', 'desktop']
        const sizes: { label: string; width: number; height: number }[] = []
        for (const a of asked.slice(0, 5)) {
          const p = PRESETS[a.trim().toLowerCase()]
          const m = /^(\d{3,4})\s*[x×]\s*(\d{3,4})$/.exec(a.trim())
          if (p) sizes.push({ label: a.trim().toLowerCase(), ...p })
          else if (m) sizes.push({ label: m[1] + '×' + m[2], width: Number(m[1]), height: Number(m[2]) })
          else return text('"' + a + '" is not a size: use a preset (' + Object.keys(PRESETS).join(', ') + ') or "<width>x<height>".', true)
        }
        if (sizes.some((z) => z.width < 200 || z.height < 200 || z.width > 3840 || z.height > 2400)) return text('Sizes go from 200×200 to 3840×2400.', true)
        return await browser.acting(t, async () => {
          const was = t.page.viewportSize() ?? browser.DEFAULT_VIEWPORT
          const wasFit = t.fit
          const content: Block[] = []
          const lines: string[] = []
          try {
            for (const z of sizes) {
              await browser.resize(t, z.width, z.height)
              // Layout, then the media queries' own transitions.
              await t.page.waitForTimeout(350)
              const { take } = args.fullPage === true ? await fullPage(t) : { take: (o: Snap) => t.page.screenshot(o) }
              const { id, img } = await capture(c, take, args.fullPage !== true)
              const line = 'Screenshot shot:' + id + ' of ' + z.label + ' ' + z.width + '×' + z.height + ', ' + t.page.url() + '. The person sees it in the conversation.'
              lines.push(line)
              content.push({ type: 'text', text: line }, img)
            }
          } finally {
            await browser.resize(t, was.width, was.height, wasFit).catch(() => {})
          }
          const errors = browser.newErrors(t)
          if (errors) content.push({ type: 'text', text: errors + ' new console error' + (errors === 1 ? '' : 's') + ': browser_console shows ' + (errors === 1 ? 'it' : 'them') + '.' })
          return { content }
        })
      }
    }
    return text('Unknown browser tool: ' + name, true)
  } catch (e) {
    const why = reason(e).replace(/\.+$/, '')
    const stale = !!str(args, 'ref') && /aria-ref|No element|resolved to 0 elements|not attached|Timeout/i.test(why)
    return text(why + (stale ? '. The page may have changed since that ref was read: take a new browser_snapshot and use its refs.' : ''), true)
  }
}

type Snap = { scale?: 'css' | 'device'; type?: 'png' | 'jpeg'; quality?: number }

/** The whole page, cut at SHOT_MAX_H: past that the picture is too tall to read. */
async function fullPage(t: Awaited<ReturnType<typeof browser.tab>>): Promise<{ take: (o: Snap) => Promise<Buffer>; what: string }> {
  const v = t.page.viewportSize() ?? browser.DEFAULT_VIEWPORT
  const h = await t.page.evaluate<number>('Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)').catch(() => v.height)
  const cut = h > SHOT_MAX_H
  return {
    take: (o) => t.page.screenshot({ fullPage: true, ...o, ...(cut ? { clip: { x: 0, y: 0, width: v.width, height: SHOT_MAX_H } } : {}) }),
    what: 'the full page' + (cut ? ' (its first ' + SHOT_MAX_H + ' of ' + h + ' px)' : ''),
  }
}

/**
 * One picture, taken twice from the same source: 1x PNG for the model (as
 * JPEG when that is past the image block's cap), and, when `sharp`, a 2x JPEG
 * for the person, sharp on a Retina screen and a tenth of a 2x PNG on disk. A
 * full page stays 1x for both: at 2x it is a picture nobody needs.
 */
async function capture(c: Conversation, take: (o: Snap) => Promise<Buffer>, sharp: boolean): Promise<{ id: string; img: Block }> {
  const png = await take({ scale: 'css' })
  const model = png.length <= PNG_MAX ? png : await take({ scale: 'css', type: 'jpeg', quality: 70 })
  const keep = sharp ? await take({ type: 'jpeg', quality: 88 }).catch(() => null) : null
  const id = browser.saveShot(c.id, keep ?? model)
  return { id, img: { type: 'image', data: model.toString('base64'), mimeType: model === png ? 'image/png' : 'image/jpeg' } }
}

interface OptionIn {
  label: string
  shot?: string
  url?: string
  note?: string
}

async function options(c: Conversation, args: Record<string, unknown>): Promise<Result> {
  const raw = Array.isArray(args.options) ? (args.options as OptionIn[]) : []
  const list = raw.filter((o) => o && typeof o.label === 'string' && o.label.trim()).slice(0, 6)
  if (list.length < 2) return text('Give two to six options, each with a label and a shot id or a URL.', true)
  const labels = new Set<string>()
  for (const o of list) {
    const l = o.label.trim()
    if (labels.has(l)) return text('Two options are labelled "' + l + '": each label must say which one it is.', true)
    labels.add(l)
    if (!o.shot && !o.url) return text('"' + l + '" has neither a shot nor a URL.', true)
    if (o.shot && !browser.shotPath(c.id, o.shot.replace(/^shot:/, ''))) return text('"' + l + '": there is no screenshot ' + o.shot + ' in this conversation.', true)
  }
  const resolved: { label: string; shot: string; note: string }[] = []
  const needsPage = list.some((o) => !o.shot && o.url)
  if (needsPage) {
    const t = await browser.tab(c.id)
    await browser.acting(t, async () => {
      const back = t.page.url()
      for (const o of list) {
        if (o.shot || !o.url) continue
        const url = browser.normalizeUrl(o.url)
        try {
          await browser.carrySignIn(url)
          await t.page.goto(url, { waitUntil: 'load', timeout: 30_000 })
        } catch (e) {
          throw new Error(unreachable(url, reason(e)))
        }
        await t.page.waitForTimeout(250)
        o.shot = browser.saveShot(c.id, await t.page.screenshot({ type: 'jpeg', quality: 88 }))
      }
      if (back && back !== 'about:blank') await t.page.goto(back, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {})
    })
  }
  for (const o of list) resolved.push({ label: o.label.trim(), shot: o.shot!.replace(/^shot:/, ''), note: (o.note ?? '').trim() })
  const rec = str(args, 'recommend')
  return text(
    'Shown to the person as ' + resolved.length + ' options:\n' +
      resolved.map((o) => '- ' + o.label + ' — shot:' + o.shot + (o.note ? ' — ' + o.note : '')).join('\n') +
      (rec ? '\nYour pick, marked for them: ' + rec + '.' : '') +
      '\nThey choose in the conversation and their pick comes back as their next message. End your turn now unless they asked you to choose.',
  )
}
