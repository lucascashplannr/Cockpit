// temp: node _cdp.mjs eval "<expr>" | node _cdp.mjs shot out.png [clipJSON]
import WebSocket from 'ws'
import { writeFileSync } from 'node:fs'
const list = await (await fetch('http://127.0.0.1:9333/json/list')).json()
const page = list.find((t) => t.type === 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((r) => ws.on('open', r))
let id = 0
const call = (method, params) => new Promise((res) => {
  const my = ++id
  const h = (m) => { const o = JSON.parse(String(m)); if (o.id === my) { ws.off('message', h); res(o) } }
  ws.on('message', h)
  ws.send(JSON.stringify({ id: my, method, params }))
})
const [cmd, a, b] = process.argv.slice(2)
const t = setTimeout(() => { console.log('timeout'); process.exit(1) }, 20000)
if (cmd === 'eval') {
  const r = await call('Runtime.evaluate', { expression: a, returnByValue: true, awaitPromise: true })
  console.log(JSON.stringify(r.result?.result?.value ?? r.result?.exceptionDetails ?? r, null, 1))
} else if (cmd === 'shot') {
  const params = { format: 'png' }
  if (b) params.clip = { ...JSON.parse(b), scale: 2 }
  const r = await call('Page.captureScreenshot', params)
  writeFileSync(a, Buffer.from(r.result.data, 'base64')); console.log('wrote', a)
}
clearTimeout(t); ws.close(); process.exit(0)
