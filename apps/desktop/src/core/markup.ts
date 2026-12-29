/**
 * Marks drawn over a picture before it is sent, and the picture they make.
 *
 * Everything is in the picture's own pixels, never the window's: the same
 * marks are drawn as SVG while you work and onto a canvas at full size after,
 * and a window resized in between changes neither.
 */
export type Mark =
  | { kind: 'pen'; d: string; color: string; width: number }
  | { kind: 'box'; x: number; y: number; w: number; h: number; color: string; width: number }
  /** `x`, `y` are where the baseline starts, as SVG and canvas both want it. */
  | { kind: 'text'; x: number; y: number; text: string; color: string; size: number }

/** Marks on one picture, and the way back through them. */
export interface Ink {
  /** Which file in the composer this is. */
  draftId: string
  mediaType: string
  /** Every state the drawing has been in; `at` is the one on screen. */
  steps: Mark[][]
  at: number
  /** The state the composer already holds, to tell whether anything changed. */
  saved: Mark[]
}

/** Picked up where it was left: each mark of a saved drawing is a step to undo. */
export function inkOf(draftId: string, mediaType: string, marks: Mark[]): Ink {
  const steps = [[] as Mark[], ...marks.map((_, i) => marks.slice(0, i + 1))]
  return { draftId, mediaType, steps, at: marks.length, saved: steps[marks.length]! }
}

export function inkMarks(ink: Ink): Mark[] {
  return ink.steps[ink.at] ?? []
}

export function inkDirty(ink: Ink): boolean {
  const now = inkMarks(ink)
  return now !== ink.saved && (now.length > 0 || ink.saved.length > 0)
}

/** A new state, after the one on screen: what had been undone is gone. */
export function inkPush(ink: Ink, marks: Mark[]): void {
  ink.steps = [...ink.steps.slice(0, ink.at + 1), marks]
  ink.at = ink.steps.length - 1
}

const r = (n: number): number => Math.round(n * 10) / 10

/** A hand-drawn line, curved through the midpoints so it does not show its samples. */
export function strokePath(pts: [number, number][]): string {
  const [first, ...rest] = pts
  if (!first) return ''
  let d = 'M' + r(first[0]) + ' ' + r(first[1])
  // A tap is a dot: a line with no length at all is not drawn by a canvas.
  if (!rest.length) return d + 'l0.1 0'
  for (let i = 0; i < rest.length - 1; i++) {
    const [x, y] = rest[i]!
    const [nx, ny] = rest[i + 1]!
    d += 'Q' + r(x) + ' ' + r(y) + ' ' + r((x + nx) / 2) + ' ' + r((y + ny) / 2)
  }
  const last = rest[rest.length - 1]!
  return d + 'L' + r(last[0]) + ' ' + r(last[1])
}

/** The app's own face, by name: a canvas cannot read a CSS variable. */
export function markFont(size: number): string {
  return '600 ' + size + 'px ' + getComputedStyle(document.documentElement).getPropertyValue('--font')
}

/** How much room a line of text takes, and where its baseline sits from the middle. */
export function measureMark(text: string, size: number): { width: number; drop: number } {
  const ctx = document.createElement('canvas').getContext('2d')
  if (!ctx) return { width: 0, drop: size * 0.35 }
  ctx.font = markFont(size)
  const m = ctx.measureText(text)
  return { width: m.width, drop: (m.fontBoundingBoxAscent - m.fontBoundingBoxDescent) / 2 }
}

/** The types a canvas writes back as they came; a GIF or anything else is a PNG. */
const KEPT = new Set(['image/png', 'image/jpeg', 'image/webp'])

/** The picture with its marks in it, at its own size. */
export async function bake(src: string, mediaType: string, marks: Mark[]): Promise<{ blob: Blob; mediaType: string }> {
  const img = new Image()
  img.src = src
  await img.decode()
  const canvas = document.createElement('canvas')
  canvas.width = img.naturalWidth
  canvas.height = img.naturalHeight
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('no canvas to draw on')
  ctx.drawImage(img, 0, 0)
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (const m of marks) {
    if (m.kind === 'text') {
      ctx.font = markFont(m.size)
      ctx.fillStyle = m.color
      ctx.fillText(m.text, m.x, m.y)
      continue
    }
    ctx.strokeStyle = m.color
    ctx.lineWidth = m.width
    if (m.kind === 'pen') ctx.stroke(new Path2D(m.d))
    else ctx.strokeRect(m.x, m.y, m.w, m.h)
  }
  const type = KEPT.has(mediaType) ? mediaType : 'image/png'
  const blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, type, 0.92))
  if (!blob) throw new Error('the picture could not be written')
  return { blob, mediaType: type }
}
