// Checks how a chaos run stops its proxy: a stream fault cuts a call short, the
// proxy is told to stop, and its events file must hold the cut call's llm_usage.
// It matters on Windows, which has no SIGTERM. `new` closes the proxy's stdin, as
// `intutic chaos run` does, and must pass. `old` only sends SIGTERM, which Windows
// turns into a kill: there it must fail, or this check no longer checks anything.
// usage: node chaos-stop-check.mjs <path to intutic-proxy> old|new
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const [exe, mode] = [path.resolve(process.argv[2]), process.argv[3]]
const ANSWER_TAKES = 5000
const sse = (evs) => evs.map(([n, d]) => `event: ${n}\ndata: ${JSON.stringify(d)}\n\n`).join('')
const chunk = (b) => `${Buffer.byteLength(b).toString(16)}\r\n${b}\r\n`
const delta = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'one ' } }

const provider = net.createServer((sock) => {
  let seen = ''
  sock.on('data', (d) => {
    seen += d
    const end = seen.indexOf('\r\n\r\n')
    if (end < 0) return
    const len = Number(/content-length:\s*(\d+)/i.exec(seen.slice(0, end))?.[1] ?? 0)
    if (Buffer.byteLength(seen) < end + 4 + len) return
    sock.removeAllListeners('data')
    const head = sse([
      ['message_start', { type: 'message_start', message: { id: 'msg_slow', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], usage: { input_tokens: 9, output_tokens: 1 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', delta], ['content_block_delta', delta], ['content_block_delta', delta],
    ])
    sock.write(`HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n${chunk(head)}`)
    setTimeout(() => sock.write(chunk(sse([['content_block_delta', delta]]))), 300)
    setTimeout(() => {
      const tail = sse([['content_block_delta', delta], ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }], ['message_stop', { type: 'message_stop' }]])
      sock.end(`${chunk(tail)}0\r\n\r\n`)
    }, 300 + ANSWER_TAKES)
  })
  sock.on('error', () => {})
})
await new Promise((r) => provider.listen(0, '127.0.0.1', r))
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)) }) })
const port = await freePort()

const home = fs.mkdtempSync(path.join(os.tmpdir(), `chaos-stop-${mode}-`))
const events = path.join(home, 'events.jsonl')
const plan = { v: 1, runId: 'run_stop_win', repetition: 1, canary: 'E-INTUTIC-C0FFEE', faults: [{ id: 'llm.upstream_5xx', stream_cut_after_chunks: 2 }] }
const env = {
  SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, USERPROFILE: home, HOME: home, TEMP: process.env.TEMP, TMP: process.env.TMP,
  CONFIG_PATH: path.join(home, 'none.yaml'), INTUTIC_STANDALONE: '1', PORT: String(port),
  ANTHROPIC_UPSTREAM_URL: `http://127.0.0.1:${provider.address().port}`,
  INTUTIC_CHAOS_PLAN: Buffer.from(JSON.stringify(plan)).toString('base64url'), INTUTIC_CHAOS_EVENTS: events,
  ...(mode === 'new' ? { INTUTIC_CHAOS_STOP_ON_STDIN_CLOSE: '1' } : {}),
}
const err = fs.openSync(path.join(home, 'err.log'), 'a')
const child = spawn(exe, [], { cwd: home, env, stdio: ['pipe', 'ignore', err] })
child.stdin.on('error', () => {})
const exited = new Promise((r) => child.on('exit', (code, sig) => r(sig ? `signal ${sig}` : `exit ${code}`)))

let up = false
for (let i = 0; i < 2400 && !up; i++) {
  up = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false)
  if (!up) await new Promise((r) => setTimeout(r, 250))
}
if (!up) { console.log('FAIL the proxy did not come up:', fs.readFileSync(path.join(home, 'err.log'), 'utf8').slice(-2000)); process.exit(2) }

const asked = Date.now()
const body = await (await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': 'local-model', 'anthropic-version': '2023-06-01' },
  body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'count' }] }) })).text()
const cutAt = Date.now() - asked

// The runner's stop(), as it was (old) and as it is (new).
const told = Date.now()
if (mode === 'new') { child.stdin.end(); if (process.platform !== 'win32') child.kill('SIGTERM') } else child.kill('SIGTERM')
const how = await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 15000))])
if (how === 'timeout') child.kill('SIGKILL')
const stoppedIn = Date.now() - told
const usage = (fs.existsSync(events) ? fs.readFileSync(events, 'utf8') : '').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === 'llm_usage')

const ok = body.includes('event: error') && usage.length === 1 && usage[0].inputTokens === 9 && stoppedIn < ANSWER_TAKES / 2
console.log(JSON.stringify({ platform: `${process.platform}-${process.arch}`, mode, cut: body.includes('event: error'), cutAfterMs: cutAt, stoppedBy: how, stoppedInMs: stoppedIn, usageRecords: usage.map((u) => ({ in: u.inputTokens, out: u.outputTokens })), result: ok ? 'PASS' : 'FAIL' }))
provider.close()
process.exit(ok ? 0 : 1)
