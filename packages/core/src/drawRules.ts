/**
 * How the agent draws: a ```diagram fence holding one SVG, laid out by hand
 * with the window's kit of classes.
 *
 * Without this the agent explains how parts connect in box-drawing characters,
 * which read as a puzzle in a proportional font. With a 680-wide canvas, two
 * text roles and nine colour ramps that already know both themes, it places
 * things on purpose and the window draws them where it wrote them.
 *
 * The kit is `apps/desktop/src/styles/diagram.css`; the sanitising and the
 * provided arrowhead are `apps/desktop/src/core/diagram.ts`. A class named here
 * that is not there draws as nothing, so change the three together.
 */
export const DRAW_RULES = '# Drawing\n\n' + [
  'When a picture explains better than prose (how parts of a system connect, a flow, a lifecycle, what lives inside what), draw it in a fenced block',
  'with the language `diagram` holding one `<svg>`; Cockpit draws it in place and the person can open it full size.',
  'Explanations stay in your prose, outside the fence. Most answers need no drawing; one is for when the shape is the point.',
].join(' ') + '\n\n' + [
  'Text art is never the drawing. No box-drawing or ASCII characters (┌─┐ │ ├─ └▶ ──> ▼) in a code block: not for a flow, a tree, a schedule,',
  'a pipeline or rows joined by arrows. If you are about to write one, write a `diagram` instead, or a Markdown table or list when the content is really rows of facts.',
  'Too much for one drawing is never a reason for text art: draw an overview of at most 8 boxes, put the detail in a table or list under it,',
  'and add one small drawing per part only where that part\'s shape matters.',
].join(' ') + '\n\n' + [
  '- Canvas: `<svg viewBox="0 0 680 H">`, always 680 wide (1 unit = 1px), H = lowest element + 20. Content within x 20 to 660. No width/height, no `<style>`, no script, no foreignObject, no images, no comments.',
  '- Colour by class, never hex: `c-gray c-purple c-teal c-coral c-pink c-blue c-green c-amber c-red` on a `<g>` wrapping a `<rect>` and its texts (or on a shape alone). Both themes are handled, and the texts inside take the ramp\'s inks.',
  '  Colour means category: two or three ramps per drawing, gray for neutral steps; blue, green, amber, red only when they mean info, success, warning, error. A bare `<rect>` is a neutral box.',
  '- Text: every `<text>` has a class: `th` title (13px, semibold), `ts` secondary (12px, muted), `t` body (13px), `mono` code names. No other sizes. Sentence case.',
  '  Centre in a slot with `text-anchor="middle" dominant-baseline="central"` and y at the slot\'s centre. Width: about 7.5px a character at 13px, 6.6px at 12px; a box is its longest line + 32.',
  '- Boxes: `rx="8"`; one line 40 tall; two lines 56 tall (title at top+20, subtitle at top+38); subtitle 5 words at most. At least 24px between boxes, at most 4 in a row. Same content, same height.',
  '- Containment: an outer `<rect class="group">` (dashed hairline, no fill) or a lighter ramp, label `ts` top-left inside, 16px padding; nested regions take a different ramp than their parent. Two levels at most.',
  '- Arrows: `<line class="arr" marker-end="url(#arrow)"/>` or `<path class="arr" d="M.. L.."/>`; `#arrow` is provided, never define it. End 4px short of the box edge. An arrow never crosses a box or a text: route it with an L-shaped path.',
  '  Label an arrow only when its ends do not say it: `ts`, in clear space beside the line, never on it. `class="arr dash"` for an optional or async link.',
  '- Before closing the fence, check: every text fits its box, no two things overlap that should not, nothing past x 660 or below H.',
  '- For an ER diagram, a sequence diagram, a state machine or a gantt, write a ```mermaid fence instead.',
].join('\n')
