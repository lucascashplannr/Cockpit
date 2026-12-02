import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Where the claude engine keeps its transcripts, and the one figure core reads
 * back out of them.
 */

export function engineProjectsDir(): string {
  return join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects')
}

/**
 * The engine files a transcript under its working directory, spelled with
 * every character that is not a letter or a digit as `-`. `--resume` looks
 * only there.
 */
export function engineDirFor(cwd: string): string {
  return join(engineProjectsDir(), resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-'))
}

/** Enough tail to hold the last few process exits of any transcript seen so far. */
const TAIL = 4 * 1024 * 1024

/**
 * §16 — the running cost a resumed process starts from.
 *
 * Each process writes a `cost-state` line into its transcript as it ends, and
 * `--resume` (forks too) puts the last one back: the first `total_cost_usd`
 * the new process reports is that total plus its own turn. Taken as the turn's
 * cost, every earlier turn was paid for again. 0 when there is no transcript
 * or no line, which is also what the engine restores then.
 */
export function restoredCost(cwd: string, engineSessionId: string): number {
  let fd: number
  try {
    fd = openSync(join(engineDirFor(cwd), engineSessionId + '.jsonl'), 'r')
  } catch {
    return 0
  }
  try {
    const size = fstatSync(fd).size
    // The line is written last, so the tail nearly always has it; a whole
    // read only when it does not.
    for (const span of size > TAIL ? [TAIL, size] : [size]) {
      const buf = Buffer.alloc(span)
      readSync(fd, buf, 0, span, size - span)
      const found = lastCostState(buf.toString('utf8'), engineSessionId)
      if (found !== null) return found
    }
    return 0
  } catch {
    return 0
  } finally {
    closeSync(fd)
  }
}

function lastCostState(text: string, sessionId: string): number | null {
  let end = text.length
  while (end > 0) {
    const at = text.lastIndexOf('"type":"cost-state"', end)
    if (at < 0) return null
    const start = text.lastIndexOf('\n', at) + 1
    const stop = text.indexOf('\n', at)
    try {
      const o = JSON.parse(text.slice(start, stop < 0 ? undefined : stop)) as { sessionId?: string; totalCostUSD?: unknown }
      if (o.sessionId === sessionId && typeof o.totalCostUSD === 'number' && Number.isFinite(o.totalCostUSD)) {
        return o.totalCostUSD
      }
    } catch {
      // A torn first line of the tail: keep looking further back.
    }
    end = start - 1
  }
  return null
}
