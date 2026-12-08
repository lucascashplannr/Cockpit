// temp helper: node _ws.mjs <method> [jsonParams]
import WebSocket from 'ws'
import { readFileSync } from 'node:fs'
const PORT = process.env.P || '7718'
const HOME = process.env.H || process.env.HOME + '/.cockpit-dev'
const TOKEN = readFileSync(HOME + '/token', 'utf8').trim()
const [method, params] = process.argv.slice(2)
const ws = new WebSocket('ws://127.0.0.1:' + PORT, ['cockpit', 'cockpit.token.' + TOKEN])
const t = setTimeout(() => { console.log('timeout'); process.exit(1) }, 60000)
ws.on('message', (m) => {
  const o = JSON.parse(String(m))
  if (o.t === 'hello') ws.send(JSON.stringify({ t: 'req', id: 1, method, params: params ? JSON.parse(params) : undefined }))
  else if (o.t === 'res' && o.id === 1) { clearTimeout(t); ws.close(); process.stdout.write(JSON.stringify(o.ok ? o.result : o.error) + '\n', () => process.exit(0)) }
})
ws.on('error', (e) => { console.log('ERR', e.message); process.exit(1) })
