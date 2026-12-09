import type { TicketProblem } from '@cockpit/shared'

/** A tracker refusing or failing, with the window's way of saying why. */
export class TrackerError extends Error {
  readonly problem: TicketProblem
  constructor(message: string, readonly status: number | null = null, problem?: TicketProblem) {
    super(message)
    this.problem = problem ?? {
      kind: status === 401 ? 'auth' : status === 403 ? 'access' : 'tracker',
      line: message,
    }
  }
}

/**
 * A request that never got an answer, in words: how long, or no way there.
 * The raw error (an address tried, a code) is kept as the detail.
 */
export function unreachable(name: string, host: string, e: Error): TrackerError {
  const cause = (e.cause as (Error & { code?: string }) | undefined) ?? undefined
  const code = cause?.code ?? ''
  const raw = cause?.message ?? e.message
  const line =
    e.name === 'TimeoutError' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT'
      ? host + ' took too long'
      : code === 'ENOTFOUND' || code === 'EAI_AGAIN'
        ? host + ' not found. Offline?'
        : 'No connection to ' + host
  return new TrackerError(name + ' did not answer: ' + line + (/[.?]$/.test(line) ? '' : '.'), null, { kind: 'network', line, detail: raw })
}
