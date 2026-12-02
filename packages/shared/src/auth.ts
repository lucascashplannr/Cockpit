/**
 * The core's socket is locked. It runs shells and agents, so a connection is
 * as good as the keyboard, and `ws://127.0.0.1` alone kept out nothing: any
 * page open in the machine's browser could reach it.
 *
 * Every client presents a token. A browser WebSocket cannot set a header, so
 * it travels as a subprotocol: the client offers `cockpit` and
 * `cockpit.token.<token>`, and the core only ever answers `cockpit` — the
 * token is never echoed back, and never sits in a URL where a log would keep
 * it. Node clients may send `Authorization: Bearer <token>` instead.
 */
export const CORE_SUBPROTOCOL = 'cockpit'
export const TOKEN_SUBPROTOCOL_PREFIX = 'cockpit.token.'

/**
 * The close code a refused token gets. A browser is never shown the HTTP
 * status of a failed handshake, so a window from an allowed origin is let in
 * and closed with this code instead: "refused" rather than "unreachable".
 */
export const CLOSE_TOKEN_REFUSED = 4401

/** What a subprotocol may carry (RFC 7230 token characters, kept narrow). */
export const TOKEN_PATTERN = /^[A-Za-z0-9._~-]{16,256}$/

/** The subprotocols a client offers. `cockpit` first: it is the one chosen. */
export function coreProtocols(token: string | null | undefined): string[] {
  return token ? [CORE_SUBPROTOCOL, TOKEN_SUBPROTOCOL_PREFIX + token] : [CORE_SUBPROTOCOL]
}
