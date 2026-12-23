/**
 * The Claude models the composer can name.
 *
 * The list comes from the installed `claude` itself: asked to `initialize`, it
 * answers with the rows of its own picker, each with its name and whether it is
 * a main row or an overflow one. The core asks (see `cliFacts` in
 * claudeCli.ts), so a new model shows up here the day the CLI that can run it
 * is installed, with nothing to edit in Cockpit.
 *
 * `CLAUDE_MODELS` below is only what is offered when it does not answer.
 */
export type ModelFamily = string

export interface EngineModel {
  /** The full id `claude --model` takes. */
  id: string
  family: ModelFamily
  label: string
  /** Under More models rather than a row of its own. */
  more?: boolean
}

/** An engine as the service finds it on its search path. */
export interface EngineInfo {
  id: string
  available: boolean
  bin: string
  version?: string
  models?: EngineModel[]
  /** The service can write where it is installed, so it can update it. */
  updatable?: boolean
}

/** How an update went. `running`: not finished yet, ask again. */
export type EngineUpdate =
  | { state: 'running' }
  | { state: 'updated'; from: string | null; to: string }
  | { state: 'current'; version: string | null }
  | { state: 'failed'; lines: string[] }

/**
 * The order of the main rows, which is the order of their digits. Kept as it
 * was before the list was read, so 2 is still Fable; a family this does not
 * know goes after these.
 */
export const FAMILY_ORDER: readonly string[] = ['opus', 'fable', 'sonnet', 'haiku']

/**
 * The fallback, for a `claude` that did not say what it offers: newest of each
 * family first, then the rest under More models. Not kept up to date on
 * purpose; the CLI is the list.
 */
export const CLAUDE_MODELS: EngineModel[] = [
  { id: 'claude-opus-5-6', family: 'opus', label: 'Opus 5.6' },
  { id: 'claude-fable-5-2', family: 'fable', label: 'Fable 5.2' },
  { id: 'claude-sonnet-5-6', family: 'sonnet', label: 'Sonnet 5.6' },
  { id: 'claude-haiku-5-5', family: 'haiku', label: 'Haiku 5.5' },
  { id: 'claude-opus-5-5', family: 'opus', label: 'Opus 5.5', more: true },
  { id: 'claude-fable-5-1', family: 'fable', label: 'Fable 5.1', more: true },
  { id: 'claude-sonnet-5-5', family: 'sonnet', label: 'Sonnet 5.5', more: true },
  { id: 'claude-sonnet-5', family: 'sonnet', label: 'Sonnet 5', more: true },
  { id: 'claude-opus-5', family: 'opus', label: 'Opus 5', more: true },
  { id: 'claude-fable-5', family: 'fable', label: 'Fable 5', more: true },
  { id: 'claude-opus-4-8', family: 'opus', label: 'Opus 4.8', more: true },
  { id: 'claude-opus-4-7', family: 'opus', label: 'Opus 4.7', more: true },
  { id: 'claude-opus-4-6', family: 'opus', label: 'Opus 4.6', more: true },
  { id: 'claude-sonnet-4-6', family: 'sonnet', label: 'Sonnet 4.6', more: true },
  { id: 'claude-haiku-4-5', family: 'haiku', label: 'Haiku 4.5', more: true },
]

/**
 * "Opus 5.5" from `claude-opus-5-5`, for an id no list names: one chosen
 * before it left the picker, or the one a turn reports. A date suffix and a
 * `[1m]` tag are dropped; anything that does not look like a model id comes
 * back without its `claude-`.
 */
export function modelLabel(id: string, models: EngineModel[] = CLAUDE_MODELS): string {
  const bare = id.replace(/\[.*\]$/, '')
  const listed = models.find((m) => m.id === bare)?.label
  if (listed) return listed
  const m = /^claude-([a-z]+)-(\d+(?:-\d{1,2})*)(?:-\d{8})?$/.exec(bare)
  if (!m) return bare.replace(/^claude-/, '')
  const version = m[2]!.split('-').join('.').replace(/\.0$/, '')
  return m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1) + ' ' + version
}
