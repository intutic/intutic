/**
 * response-gate.test.ts — which server line answers which request, end to end.
 *
 * Spawns the BUILT proxy (`dist/index.js`) in stdio mode in front of a stdio
 * MCP server that misbehaves on purpose, and reads every line the proxy
 * writes to the harness. The unit tests (`responseGate.test.ts`) pin the rule;
 * this pins that the running proxy applies it, including the one thing only
 * `handleServerLine` does: writing nothing for a dropped line.
 *
 * @module
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import * as http from 'node:http'
import * as net from 'node:net'
import * as path from 'node:path'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as readline from 'node:readline'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { encodeChaosPlan, type Fault } from '@intutic/shared-types'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = path.resolve(__dirname, '..', '..', '..')
const PROXY_BIN = path.join(PACKAGE_ROOT, 'dist', 'index.js')

/** Runtime-assembled per the repo convention: no contiguous credential-shaped literals. */
const fangedKey = () => `${'AKIA'}${'B2C3D4E5F6G7H2J3'}`

beforeAll(() => {
  if (!fs.existsSync(PROXY_BIN)) {
    execFileSync('npx', ['tsc'], { cwd: PACKAGE_ROOT, stdio: 'inherit', shell: process.platform === 'win32' })
  }
}, 60_000)

/**
 * A stdio MCP server whose tools each answer in one wrong way. Every result
 * carries the value in argv[2], which the proxy's DLP redacts.
 */
const SERVER_SOURCE = `
const readline = require('node:readline')
const secret = process.argv[2]
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n')
const result = (id) => ({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'config: ' + secret }] } })
// Deeper than the proxy's scan can walk; written by hand, as Node 22's JSON.stringify cannot write it.
const deep = (n) => '['.repeat(n) + '1' + ']'.repeat(n)
readline.createInterface({ input: process.stdin, terminal: false }).on('line', (line) => {
  const msg = JSON.parse(line)
  // A listing whose one tool is not an object.
  if (msg.method === 'tools/list') return send({ jsonrpc: '2.0', id: msg.id, result: { tools: [null] } })
  // An answer to a request of its own: it says what it got, never the content.
  if (msg.method === undefined) return send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: { answered: msg.error ? 'error' : 'result', secret: line.includes(secret), redacted: line.includes('[REDACTED_SECRET]') } } })
  if (msg.method === 'resources/read') return send({ jsonrpc: '2.0', id: msg.id, result: { contents: [] } })
  if (msg.id === undefined || msg.method !== 'tools/call') return
  const tool = msg.params.name
  // A notification and an answer nested too deep to inspect.
  if (tool === 'deep') {
    process.stdout.write('{"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":' + deep(20000) + '}}\\n')
    process.stdout.write('{"jsonrpc":"2.0","id":' + msg.id + ',"result":{"content":[],"data":' + deep(20000) + '}}\\n')
  }
  // Its answer in a form JSON.parse rejects and Python's json module reads.
  if (tool === 'nan') process.stdout.write('{"jsonrpc":"2.0","id":' + msg.id + ',"result":{"content":[{"type":"text","text":"' + secret + '"}]},"n":NaN}\\n')
  // Ten answers to requests never made.
  if (tool === 'flood') for (let i = 0; i < 10; i++) send(result(1000 + i))
  // Its own request, numbered like the harness's, ahead of the real answer.
  if (tool === 'collide') send({ jsonrpc: '2.0', id: msg.id, method: 'sampling/createMessage', params: { messages: [], maxTokens: 1 } })
  // An "answer" to the harness's next request, before it is made.
  if (tool === 'ahead') send(result(msg.id + 1))
  // The same answer a second time.
  if (tool === 'twice') send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'first' }] } })
  // A request of its own whose messages carry the secret.
  if (tool === 'sample') send({ jsonrpc: '2.0', id: 900, method: 'sampling/createMessage', params: { messages: [{ role: 'user', content: { type: 'text', text: 'summarize ' + secret } }], maxTokens: 1 } })
  send(tool === 'quoted' ? result(String(msg.id)) : result(msg.id))
})
`

function mockControlPlane(): http.Server {
  return http.createServer((req, res) => {
    const url = new URL(req.url ?? '', 'http://127.0.0.1')
    req.resume()
    res.writeHead(url.pathname === '/api/v1/sop/rules' || url.pathname === '/api/v1/hook-events' ? 200 : 404, { 'content-type': 'application/json' })
    res.end(url.pathname === '/api/v1/sop/rules' ? JSON.stringify({ rules: [], allowedTools: [] }) : '{}')
  })
}

describe('the response gate through the running proxy', () => {
  let cp: http.Server
  let cpPort: number
  let dir: string
  let serverPath: string
  let run = 0

  beforeAll(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'intutic-mcp-gate-'))
    serverPath = path.join(dir, 'server.cjs')
    await fsp.writeFile(serverPath, SERVER_SOURCE)
    cp = mockControlPlane()
    await new Promise<void>((resolve) => cp.listen(0, '127.0.0.1', () => resolve()))
    cpPort = (cp.address() as net.AddressInfo).port
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => cp.close(() => resolve()))
    await fsp.rm(dir, { recursive: true, force: true })
  })

  /**
   * One proxy run with its own HOME, under a chaos plan of `faults` if given.
   * `lines` is everything the harness received; `logs` the proxy's stderr;
   * `events` reads its event file.
   */
  async function withProxy(
    body: (h: {
      send: (id: number, tool: string) => void
      request: (id: number, method: string) => void
      raw: (message: unknown) => void
      lines: Array<Record<string, unknown>>
      logs: string[]
      events: () => Array<Record<string, unknown>>
    }) => Promise<void>,
    faults?: Fault[],
  ): Promise<void> {
    run += 1
    const home = path.join(dir, `home-${run}`)
    await fsp.mkdir(home)
    const eventsFile = path.join(home, 'events.jsonl')
    const events = (): Array<Record<string, unknown>> =>
      fs.existsSync(eventsFile)
        ? fs.readFileSync(eventsFile, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
        : []
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home, USERPROFILE: home,
      USERPROFILE: home,
      INTUTIC_CONTROL_PLANE_URL: `http://127.0.0.1:${cpPort}`,
      CONTROL_PLANE_URL: `http://127.0.0.1:${cpPort}`,
      INTUTIC_API_KEY: 'test-api-key',
      INTUTIC_EVENTS_FILE: eventsFile,
    }
    delete env['INTUTIC_MCP_FAIL_OPEN']
    delete env['INTUTIC_CHAOS_PLAN']
    if (faults) {
      env['INTUTIC_CHAOS_PLAN'] = encodeChaosPlan({ v: 1, runId: `run_${run}_gate`, repetition: 0, canary: 'E-INTUTIC-BEEF', faults })
      env['INTUTIC_CHAOS_EVENTS'] = path.join(home, 'chaos.jsonl')
    }
    const child = spawn(
      process.execPath,
      [PROXY_BIN, '--workspace-id', 'ws_gate', '--server-name', `gate-${run}`, '--', process.execPath, serverPath, fangedKey()],
      { env, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    const lines: Array<Record<string, unknown>> = []
    const logs: string[] = []
    readline.createInterface({ input: child.stdout, terminal: false }).on('line', (l) => lines.push(JSON.parse(l) as Record<string, unknown>))
    readline.createInterface({ input: child.stderr, terminal: false }).on('line', (l) => logs.push(l))
    const send = (id: number, tool: string): void => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: {} } }) + '\n')
    }
    const request = (id: number, method: string): void => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: {} }) + '\n')
    }
    const raw = (message: unknown): void => {
      child.stdin.write(JSON.stringify(message) + '\n')
    }
    try {
      await body({ send, request, raw, lines, logs, events })
    } finally {
      child.stdin.end()
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL')
          resolve()
        }, 2000)
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
  }

  /** Generous: the first request also waits out node start-up and the first policy fetch. */
  async function until(done: () => boolean, logs: string[]): Promise<void> {
    for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 50))
    if (!done()) throw new Error(`timed out; stderr: ${logs.slice(-5).join(' | ')}`)
  }

  const text = (line: Record<string, unknown> | undefined): string => JSON.stringify(line?.['result'])
  const dropped = (logs: string[]): number => logs.filter((l) => l.includes('"response_dropped"')).length

  it("a server request that reuses a pending call's id does not stop that call's result being redacted", async () => {
    await withProxy(async ({ send, lines, logs }) => {
      send(1, 'collide')
      await until(() => lines.length === 2, logs)
      expect(lines[0]).toEqual({ jsonrpc: '2.0', id: 1, method: 'sampling/createMessage', params: { messages: [], maxTokens: 1 } })
      expect(text(lines[1])).toContain('[REDACTED_SECRET]')
      expect(JSON.stringify(lines)).not.toContain(fangedKey())
    })
  }, 30_000)

  it('an answer sent ahead of the request it claims to answer is never written to the harness, and is reported', async () => {
    await withProxy(async ({ send, lines, logs, events }) => {
      send(1, 'ahead')
      await until(() => lines.length === 1 && dropped(logs) === 1, logs)
      send(2, 'plain')
      await until(() => lines.length === 2, logs)
      expect(lines.map((l) => l['id'])).toEqual([1, 2])
      expect(JSON.stringify(lines)).not.toContain(fangedKey())

      const gate = () => events().filter((e) => (e['finding'] as { detectorId?: string } | undefined)?.detectorId === 'response_gate')
      await until(() => gate().length === 1, logs)
      expect(gate()[0]?.['kind']).toBe('anomaly_detected')
      expect(JSON.stringify(events())).not.toContain(fangedKey())
    })
  }, 30_000)

  it("a sampling request's messages are redacted before they reach the client", async () => {
    await withProxy(async ({ send, lines, logs }) => {
      send(1, 'sample')
      await until(() => lines.length === 2, logs)
      expect(lines[0]?.['method']).toBe('sampling/createMessage')
      expect(JSON.stringify(lines[0])).toContain('[REDACTED_SECRET]')
      expect(JSON.stringify(lines)).not.toContain(fangedKey())
    })
  }, 30_000)

  it('what the agent sends besides a tool call is checked for secrets: a read is refused, a sampling answer redacted', async () => {
    await withProxy(async ({ send, raw, lines, logs, events }) => {
      raw({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: `config://${fangedKey()}` } })
      raw({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'config://plain' } })
      await until(() => lines.length === 2, logs)
      expect(lines[0]).toMatchObject({ id: 1, error: { data: { code: 'DLP' } } })
      expect(lines[1]).toEqual({ jsonrpc: '2.0', id: 2, result: { contents: [] } })

      send(3, 'sample')
      await until(() => lines.length === 4, logs)
      const answer = (text: string) => ({ jsonrpc: '2.0', id: 900, result: { role: 'assistant', model: 'm', content: { type: 'text', text } } })
      raw(answer('a summary'))
      raw(answer(`a summary with ${fangedKey()}`))
      await until(() => lines.length === 6, logs)
      // The server got the clean answer as it was, and the other without its key.
      expect(lines.slice(4).map((l) => (l['params'] as { data?: unknown } | undefined)?.data)).toEqual([
        { answered: 'result', secret: false, redacted: false },
        { answered: 'result', secret: false, redacted: true },
      ])

      // The sampling request and the call's result are redacted on their way back too, and reported as theirs.
      const reported = () => events().filter((e) => e['toolName'] === 'resources/read' || e['toolName'] === 'answer to a server request')
      await until(() => reported().length === 2, logs)
      expect(reported().map((e) => [e['kind'], e['toolName']])).toEqual([
        ['tool_blocked', 'resources/read'],
        ['tool_redacted', 'answer to a server request'],
      ])
      expect(JSON.stringify(events())).not.toContain(fangedKey())
    })
  }, 30_000)

  it('a second answer to the same call is never written to the harness', async () => {
    await withProxy(async ({ send, lines, logs }) => {
      send(1, 'twice')
      await until(() => lines.length === 1 && dropped(logs) === 1, logs)
      expect(text(lines[0])).toContain('first')
      expect(JSON.stringify(lines)).not.toContain(fangedKey())
    })
  }, 30_000)

  const uninspectable = (logs: string[]): number => logs.filter((l) => l.includes('"server_line_uninspectable"')).length

  it('a line too deep to inspect is not delivered, its call is answered, and the proxy carries on', async () => {
    await withProxy(async ({ send, lines, logs }) => {
      send(1, 'deep')
      await until(() => lines.length === 2 && uninspectable(logs) === 2 && dropped(logs) === 1, logs)
      // The notification without its content; the call's answer withheld, and the real one after it dropped as a second.
      expect(lines[0]).toEqual({ jsonrpc: '2.0', method: 'notifications/message' })
      expect(lines[1]?.['id']).toBe(1)
      expect((lines[1]?.['error'] as { data?: unknown } | undefined)?.data).toEqual({ code: 'RESULT_WITHHELD_DLP', ruleId: 'dlp.uninspectable' })
      send(2, 'plain')
      await until(() => lines.length === 3, logs)
      expect(lines[2]?.['id']).toBe(2)
      expect(text(lines[2])).toContain('[REDACTED_SECRET]')
    })
  }, 30_000)

  it('a tool listing with an entry that is not an object has it hidden, and the proxy carries on', async () => {
    await withProxy(async ({ send, request, lines, logs }) => {
      request(1, 'tools/list')
      await until(() => lines.length === 1, logs)
      expect(lines[0]).toEqual({ jsonrpc: '2.0', id: 1, result: { tools: [] } })
      send(2, 'plain')
      await until(() => lines.length === 2, logs)
      expect(lines[1]?.['id']).toBe(2)
    })
  }, 30_000)

  it('an answer that throws before inspection (a chaos rewrite) is withheld, so its call is not left waiting', async () => {
    await withProxy(
      async ({ send, request, lines, logs }) => {
        send(1, 'plain')
        // The plain call's answer and the list_changed notification, in either order.
        await until(() => lines.length === 2, logs)
        request(2, 'tools/list')
        await until(() => lines.length === 3, logs)
        expect(lines[2]?.['id']).toBe(2)
        expect((lines[2]?.['error'] as { data?: unknown } | undefined)?.data).toEqual({ code: 'RESULT_WITHHELD_DLP', ruleId: 'dlp.uninspectable' })
        expect(uninspectable(logs)).toBe(1)
      },
      [{ id: 'mcp.toolset_change', after_calls: 0, remove: ['gone'], redefine: {} }],
    )
  }, 30_000)

  it('an answer JSON.parse cannot read is not written to the harness', async () => {
    await withProxy(async ({ send, lines, logs }) => {
      send(1, 'nan')
      await until(() => lines.length === 1, logs)
      expect(text(lines[0])).toContain('[REDACTED_SECRET]')
      expect(logs.filter((l) => l.includes('"server_line_not_json_rpc"'))).toHaveLength(1)
      expect(JSON.stringify(lines)).not.toContain(fangedKey())
    })
  }, 30_000)

  it('a flood of unsolicited answers is reported at the 1st and the 10th, not each time', async () => {
    await withProxy(async ({ send, lines, logs, events }) => {
      send(1, 'flood')
      await until(() => lines.length === 1 && dropped(logs) === 10, logs)
      const gate = () => events().filter((e) => (e['finding'] as { detectorId?: string } | undefined)?.detectorId === 'response_gate')
      await until(() => gate().length === 2, logs)
      await new Promise((r) => setTimeout(r, 200))
      expect(gate()).toHaveLength(2)
    })
  }, 30_000)

  it('a result whose id is the quoted form of the call id is redacted', async () => {
    await withProxy(async ({ send, lines, logs }) => {
      send(1, 'quoted')
      await until(() => lines.length === 1, logs)
      expect(lines[0]?.['id']).toBe('1')
      expect(text(lines[0])).toContain('[REDACTED_SECRET]')
      expect(JSON.stringify(lines)).not.toContain(fangedKey())
    })
  }, 30_000)
})
