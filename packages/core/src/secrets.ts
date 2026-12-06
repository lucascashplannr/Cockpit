import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { COCKPIT_HOME } from './config.js'
import { run } from './exec.js'

/**
 * A token Cockpit keeps for an account: in the macOS keychain, as git's own
 * credentials usually are, and off macOS in a file only this user can read.
 * Handed to `security` on stdin, never as an argument, so it is not in `ps`
 * while the write runs. Never sent to the window.
 *
 * Jira's token predates this and keeps its own entry (`tickets/credential.ts`).
 */

const SERVICE = 'Cockpit'

export async function read(key: string): Promise<string | null> {
  if (process.platform === 'darwin') {
    const r = await run('security', ['find-generic-password', '-s', SERVICE, '-a', key, '-w'], { timeoutMs: 10_000 })
    const t = r.stdout.trim()
    return r.ok && t ? t : null
  }
  const p = filePath(key)
  return existsSync(p) ? readFileSync(p, 'utf8').trim() || null : null
}

export async function write(key: string, secret: string): Promise<void> {
  if (process.platform === 'darwin') {
    // `-U` replaces what is there instead of failing on it.
    const line = 'add-generic-password -U -s ' + quote(SERVICE) + ' -a ' + quote(key) + ' -w ' + quote(secret) + '\n'
    const r = await run('security', ['-i'], { input: line, timeoutMs: 15_000 })
    // `security -i` exits 0 even when the command inside it failed; it says so on stderr.
    if (!r.ok || /error|could not/i.test(r.stderr)) {
      throw new Error('The keychain refused the token: ' + (r.stderr.trim() || 'exit ' + r.code))
    }
    return
  }
  const dir = join(COCKPIT_HOME, 'secrets')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(filePath(key), secret, { mode: 0o600 })
  chmodSync(filePath(key), 0o600)
}

export async function remove(key: string): Promise<void> {
  if (process.platform === 'darwin') {
    await run('security', ['delete-generic-password', '-s', SERVICE, '-a', key], { timeoutMs: 10_000 })
    return
  }
  rmSync(filePath(key), { force: true })
}

/** For `security -i`'s own parser: double quotes, with `"` and `\` escaped. */
function quote(s: string): string {
  return '"' + s.replace(/(["\\])/g, '\\$1') + '"'
}

function filePath(key: string): string {
  return join(COCKPIT_HOME, 'secrets', key.replace(/[^a-z0-9.-]/gi, '_'))
}
