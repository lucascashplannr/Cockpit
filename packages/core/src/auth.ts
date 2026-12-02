import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { CORE_SUBPROTOCOL, TOKEN_PATTERN, TOKEN_SUBPROTOCOL_PREFIX } from '@cockpit/shared'
import { COCKPIT_HOME } from './config.js'

/**
 * Who may open the core's socket (see packages/shared/src/auth.ts for why it
 * is locked at all). Two checks, and the token is the one that holds: an
 * Origin header is only as honest as whoever sends it. The Origin check is
 * what keeps a web page from even reaching the token check.
 */

export const TOKEN_FILE = join(COCKPIT_HOME, 'token')

/**
 * The pages that are this app. `pnpm dev` serves the window from Vite on
 * 127.0.0.1:5273; the packaged window is a `file://` page, and Chromium sends
 * `Origin: file://` for its sockets. `null` is deliberately not here: it is
 * also what a sandboxed iframe on any web page sends.
 *
 * `COCKPIT_ORIGINS` (comma-separated) adds more, for a client served from
 * somewhere else once the core listens beyond this machine.
 */
const ORIGINS = new Set([
  'http://127.0.0.1:5273',
  'http://localhost:5273',
  'file://',
  ...(process.env.COCKPIT_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
])

let token: string | null = null

/**
 * `COCKPIT_TOKEN` when the environment sets it (a server deploy does), else
 * `<COCKPIT_HOME>/token`, made on first start with mode 0600. Read once, and
 * taken out of the environment: every shell, agent and dev server this
 * process starts inherits it, and none of them is a client.
 */
export function coreToken(): string {
  if (token) return token
  const fromEnv = process.env.COCKPIT_TOKEN?.trim()
  delete process.env.COCKPIT_TOKEN
  if (fromEnv) {
    if (!TOKEN_PATTERN.test(fromEnv)) {
      throw new Error('COCKPIT_TOKEN must be 16 to 256 characters of A-Z a-z 0-9 . _ ~ -')
    }
    token = fromEnv
    return token
  }
  token = readTokenFile() ?? makeTokenFile()
  return token
}

function readTokenFile(): string | null {
  if (!existsSync(TOKEN_FILE)) return null
  const t = readFileSync(TOKEN_FILE, 'utf8').trim()
  if (!TOKEN_PATTERN.test(t)) return null
  // Someone loosened it, or a copy came from elsewhere: it is a password.
  if ((statSync(TOKEN_FILE).mode & 0o077) !== 0) chmodSync(TOKEN_FILE, 0o600)
  return t
}

function makeTokenFile(): string {
  mkdirSync(COCKPIT_HOME, { recursive: true })
  const t = randomBytes(32).toString('hex')
  // Replaces an unreadable file rather than refusing to start over it.
  writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 })
  chmodSync(TOKEN_FILE, 0o600)
  return t
}

/** The token a request carries: a subprotocol, or a bearer header. */
function presented(req: IncomingMessage): string | null {
  const auth = req.headers.authorization
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim()
  const protocols = String(req.headers['sec-websocket-protocol'] ?? '').split(',')
  for (const p of protocols) {
    const s = p.trim()
    if (s.startsWith(TOKEN_SUBPROTOCOL_PREFIX)) return s.slice(TOKEN_SUBPROTOCOL_PREFIX.length)
  }
  return null
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export type Verdict =
  /** In. */
  | { kind: 'ok' }
  /** Refused at the handshake, with this HTTP status. */
  | { kind: 'refuse'; status: 401 | 403; why: string }
  /**
   * One of this app's own windows with a wrong or missing token. Let in only
   * to be closed with `CLOSE_TOKEN_REFUSED`: a browser hides the status of a
   * refused handshake, and the window would read it as "not running".
   */
  | { kind: 'close'; why: string }

export function verify(req: IncomingMessage): Verdict {
  const origin = req.headers.origin
  if (origin !== undefined && !ORIGINS.has(origin)) {
    return { kind: 'refuse', status: 403, why: 'origin ' + origin + ' is not allowed' }
  }
  const t = presented(req)
  if (t && same(t, coreToken())) return { kind: 'ok' }
  const why = t ? 'wrong token' : 'no token'
  return origin === undefined ? { kind: 'refuse', status: 401, why } : { kind: 'close', why }
}

/** The one subprotocol ever answered. Never the token. */
export function chooseProtocol(protocols: Set<string>): string | false {
  return protocols.has(CORE_SUBPROTOCOL) ? CORE_SUBPROTOCOL : false
}
