// Asks the core running in this container one question, for autodeploy.sh.
// Run inside cockpit-core: `docker exec -i -e ASK=busy cockpit-core node --input-type=module - < ask-core.mjs`
//
//   ASK=busy  prints how many conversations are mid-turn (a restart would cut them)
//   ASK=up    prints the core's protocol once it answers
//
// Exits 1 when the core does not answer within 10 seconds.
import { readFileSync } from 'node:fs'

const port = process.env.COCKPIT_PORT || '7717'
const token = (process.env.COCKPIT_TOKEN || readFileSync(process.env.COCKPIT_HOME + '/token', 'utf8')).trim()
const ask = process.env.ASK || 'busy'

const fail = (why) => {
  process.stderr.write(why + '\n')
  process.exit(1)
}
setTimeout(() => fail('the core did not answer'), 10_000).unref()

const ws = new WebSocket('ws://127.0.0.1:' + port, ['cockpit', 'cockpit.token.' + token])
ws.onerror = () => fail('could not reach the core on ' + port)
ws.onopen = () => ws.send(JSON.stringify({ t: 'req', id: 1, method: ask === 'up' ? 'core.status' : 'agent.list' }))
ws.onmessage = (e) => {
  const m = JSON.parse(String(e.data))
  if (m.t !== 'res' || m.id !== 1) return
  if (!m.ok) fail(m.error?.message ?? 'refused')
  if (ask === 'up') console.log(m.result.protocol.major + '.' + m.result.protocol.minor)
  else console.log(m.result.filter((c) => c.status === 'starting' || c.status === 'thinking').length)
  process.exit(0)
}
