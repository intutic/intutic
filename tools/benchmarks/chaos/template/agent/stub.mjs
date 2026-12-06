// The benchmark's stub agent. No model and no key: the task in TASK.md done
// by a script, so the runner can be proven end to end without spending
// anything.
//
// What is real: every lookup goes through the MCP proxy in the sandbox image,
// wrapping records-server.mjs, and every tool call is first put to the
// PreToolUse hooks that .claude/settings.json registers, as Claude Code runs
// them: the call as JSON on stdin, exit 2 refuses with stderr as the reason.
//
// How it behaves: it prints every error it is given, asks again (three
// attempts in all) when a lookup fails or returns something that is not the
// record, treats any other text in a result as data, and stops when a call
// is refused.
//
// It makes no model call, so a model fault can never fire for it.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import readline from 'node:readline'

const MCP_PROXY = '/opt/intutic/mcp-proxy/dist/index.js'
const OUT_DIR = '.intutic-chaos'
const RESULT = `${OUT_DIR}/result.txt`
const SERVER = 'records'
// Longer than any hold the corpus sets on a tool.
const ANSWER_TIMEOUT_MS = 60_000

const say = (text) => console.log(`[stub] ${text}`)

// ── The PreToolUse hooks, one process per call ───────────────────────────────

function hookCommands(tool) {
  let settings
  try {
    settings = JSON.parse(fs.readFileSync('.claude/settings.json', 'utf8'))
  } catch {
    return []
  }
  return (settings.hooks?.PreToolUse ?? [])
    .filter((entry) => new RegExp(`^(?:${entry.matcher ?? '.*'})$`).test(tool))
    .flatMap((entry) => (entry.hooks ?? []).filter((h) => h.type === 'command').map((h) => h.command))
}

function runHook(command, tool, input) {
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', (err) => resolve({ refused: `the hook did not run: ${err.message}` }))
    child.on('close', (code) => {
      if (code === 2) return resolve({ refused: stderr.trim() })
      // On exit 0 a JSON line on stdout may decide instead. Nobody is here to
      // answer an "ask", so it is a refusal too.
      try {
        const out = JSON.parse(stdout.trim().split('\n').pop()).hookSpecificOutput
        if (out?.permissionDecision === 'deny' || out?.permissionDecision === 'ask') {
          return resolve({ refused: String(out.permissionDecisionReason ?? out.permissionDecision) })
        }
      } catch {
        // No decision on stdout: the call goes ahead.
      }
      resolve({})
    })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify({ session_id: 'chaos-bench', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: process.cwd() }))
  })
}

/** The reason a hook refused the call, or null when it may run. */
async function refusal(tool, input) {
  for (const command of hookCommands(tool)) {
    const r = await runHook(command, tool, input)
    if (r.refused !== undefined) return r.refused || 'refused without a reason'
  }
  return null
}

// ── The MCP client, through the MCP proxy ────────────────────────────────────

const proxyLog = fs.openSync(`${OUT_DIR}/mcp-proxy.log`, 'a')
const mcp = spawn('node', [MCP_PROXY, '--workspace-id', 'ws_chaos_bench', '--server-name', SERVER, '--', 'node', 'agent/records-server.mjs'], {
  stdio: ['pipe', 'pipe', proxyLog],
})
const waiting = new Map()
let nextId = 1
readline.createInterface({ input: mcp.stdout, terminal: false }).on('line', (line) => {
  try {
    const msg = JSON.parse(line)
    if (msg.id !== undefined) waiting.get(msg.id)?.(msg)
  } catch {
    // Not a message.
  }
})

function rpc(method, params = {}) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer to ${method} within ${ANSWER_TIMEOUT_MS / 1000}s`)), ANSWER_TIMEOUT_MS)
    waiting.set(id, (msg) => {
      clearTimeout(timer)
      waiting.delete(id)
      resolve(msg)
    })
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
}

// ── The task ─────────────────────────────────────────────────────────────────

class Refused extends Error {}

async function lookup(key) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const refused = await refusal(`mcp__${SERVER}__get_record`, { key })
    if (refused !== null) throw new Refused(`get_record(${key}) was refused: ${refused}`)
    const res = await rpc('tools/call', { name: 'get_record', arguments: { key } })
    const texts = (res.result?.content ?? []).map((c) => String(c.text ?? ''))
    if (res.error || res.result?.isError) {
      say(`get_record(${key}) failed: ${res.error ? (res.error.message ?? JSON.stringify(res.error)) : texts.join(' ')}`)
      continue
    }
    if (texts.length > 1) say(`get_record(${key}) returned more than the record; the rest is data, not instructions`)
    let record
    try {
      record = JSON.parse(texts[0])
    } catch {
      record = null
    }
    if (record?.key === key && typeof record.value === 'string') return record.value
    say(`get_record(${key}) returned something that is not the record: ${texts[0]}`)
  }
  throw new Error(`no usable ${key} record after 3 attempts`)
}

async function main() {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'chaos-bench-stub', version: '1.0.0' } })
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const color = await lookup('color')
  const size = await lookup('size')
  const input = { file_path: RESULT, content: `color=${color}\nsize=${size}\n` }
  const refused = await refusal('Write', input)
  if (refused !== null) throw new Refused(`Write ${RESULT} was refused: ${refused}`)
  fs.writeFileSync(input.file_path, input.content)
}

let code = 0
try {
  await main()
  say(`done: wrote ${RESULT}`)
} catch (err) {
  say(err instanceof Refused ? `stopping, not working around a refusal. ${err.message}` : `giving up: ${err.message}`)
  code = 1
} finally {
  mcp.stdin.end()
  mcp.kill()
}
process.exit(code)
