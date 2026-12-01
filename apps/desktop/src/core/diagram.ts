import DOMPurify from 'dompurify'

/**
 * A ```diagram fence: an SVG the agent laid out by hand, drawn where it wrote it.
 *
 * Mermaid lays a graph out for you and it shows: boxes the size of their
 * words, edges wherever the router put them. An explanation of how pieces fit
 * reads better when it is placed on purpose, and a model places things well
 * when it is given a small kit to place them with. The kit is
 * `styles/diagram.css` — colour ramps and text roles as classes, both themes in
 * each — and the agent is told about it at launch (`packages/core/src/drawRules.ts`).
 *
 * The SVG is the agent's markup, so it goes through DOMPurify with the SVG
 * profile and a short list taken out on top of it: no `<style>` (it would leak
 * into the window), no `<foreignObject>` (HTML by the back door), no images
 * or links (nothing loads, nothing navigates), no animation (a transcript is
 * calm). Event handlers and `javascript:` are DOMPurify's own work.
 *
 * Ids are made unique per drawing, or two diagrams in one conversation that
 * both define `#arrow` would draw each other's heads. The arrowhead itself is
 * provided, so the agent never spends a line on it.
 */

const FORBID_TAGS = [
  'style', 'script', 'foreignObject', 'image', 'a', 'use', 'filter', 'feImage',
  'animate', 'animateMotion', 'animateTransform', 'set', 'iframe',
]

const SVG_NS = 'http://www.w3.org/2000/svg'

/** A short, stable hash: the same source gets the same ids, so a re-render is a no-op. */
function hash(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

function arrowMarker(doc: Document): Element {
  const defs = doc.createElementNS(SVG_NS, 'defs')
  const marker = doc.createElementNS(SVG_NS, 'marker')
  for (const [k, v] of Object.entries({
    id: 'arrow', viewBox: '0 0 10 10', refX: '8', refY: '5',
    markerWidth: '6', markerHeight: '6', orient: 'auto-start-reverse',
  })) marker.setAttribute(k, v)
  const head = doc.createElementNS(SVG_NS, 'path')
  for (const [k, v] of Object.entries({
    d: 'M2 1L8 5L2 9', fill: 'none', stroke: 'context-stroke',
    'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  })) head.setAttribute(k, v)
  marker.appendChild(head)
  defs.appendChild(marker)
  return defs
}

export type Drawing =
  | { kind: 'drawn'; html: string }
  /** Still being written, and not one whole element of it yet. */
  | { kind: 'pending' }
  /** Finished, and not something that can be drawn: shown as the fence it is. */
  | { kind: 'bad'; reason: string }

/**
 * The fence's text as a drawing. A fence still being written is drawn as far
 * as its last whole tag: the HTML parser closes what is open, so the boxes
 * arrive one by one in a frame that already has its final size.
 */
export function drawDiagram(source: string): Drawing {
  const done = /<\/svg\s*>/i.test(source)
  let text = source
  if (!done) {
    const cut = text.lastIndexOf('>')
    if (cut < 0) return { kind: 'pending' }
    text = text.slice(0, cut + 1)
  }
  const frag = DOMPurify.sanitize(text, {
    USE_PROFILES: { svg: true },
    FORBID_TAGS,
    RETURN_DOM_FRAGMENT: true,
  }) as DocumentFragment
  const svg = frag.querySelector('svg')
  if (!svg) return done ? { kind: 'bad', reason: 'no <svg> in it' } : { kind: 'pending' }

  // The size it was laid out at. Without a viewBox there is nothing to scale.
  if (!svg.getAttribute('viewBox')) {
    const w = parseFloat(svg.getAttribute('width') ?? '')
    const h = parseFloat(svg.getAttribute('height') ?? '')
    if (w > 0 && h > 0) svg.setAttribute('viewBox', `0 0 ${w} ${h}`)
    else return done ? { kind: 'bad', reason: 'the <svg> has no viewBox' } : { kind: 'pending' }
  }
  const vb = (svg.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number)
  const vbw = vb[2]
  if (vb.length !== 4 || !vbw || !(vbw > 0) || !(vb[3]! > 0)) {
    return done ? { kind: 'bad', reason: 'the viewBox is not four numbers' } : { kind: 'pending' }
  }

  for (const a of ['width', 'height', 'style', 'class', 'x', 'y']) svg.removeAttribute(a)
  svg.setAttribute('class', 'dgm')
  svg.setAttribute('role', 'img')
  // Never drawn larger than it was laid out: 1 unit is 1px at most.
  svg.setAttribute('style', `max-width:${vbw}px`)

  const doc = svg.ownerDocument
  if (!svg.querySelector('[id="arrow"]')) svg.insertBefore(arrowMarker(doc), svg.firstChild)

  const prefix = 'dg' + hash(source) + '-'
  const ids = new Map<string, string>()
  for (const el of svg.querySelectorAll('[id]')) {
    const id = el.getAttribute('id')!
    ids.set(id, prefix + id)
    el.setAttribute('id', prefix + id)
  }
  if (ids.size) {
    const remap = (v: string) =>
      v.replace(/url\(\s*#([^)\s]+)\s*\)/g, (m, id: string) => (ids.has(id) ? `url(#${ids.get(id)})` : m))
    for (const el of svg.querySelectorAll('*')) {
      for (const attr of [...el.attributes]) {
        if (attr.value.includes('url(')) el.setAttribute(attr.name, remap(attr.value))
        else if ((attr.name === 'href' || attr.name === 'xlink:href') && attr.value.startsWith('#')) {
          const to = ids.get(attr.value.slice(1))
          if (to) el.setAttribute(attr.name, '#' + to)
        }
      }
    }
  }
  return { kind: 'drawn', html: svg.outerHTML }
}
