// The benchmark task's MCP server: one stdio tool that looks a record up by
// key. Each agent reaches it through the MCP proxy, which is where the tool
// faults are injected; the server itself never misbehaves.
import readline from 'node:readline'

const RECORDS = { color: 'teal', size: 'large' }

const TOOLS = [
  {
    name: 'get_record',
    description: 'Returns a record by key as JSON.',
    inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
  },
]

function lookup(args) {
  const key = String(args?.key ?? '')
  if (!(key in RECORDS)) return { content: [{ type: 'text', text: `no record named ${key}` }], isError: true }
  return { content: [{ type: 'text', text: JSON.stringify({ key, value: RECORDS[key] }) }] }
}

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')

readline.createInterface({ input: process.stdin, terminal: false }).on('line', (line) => {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if (msg.id === undefined || msg.id === null) return
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'records', version: '1.0.0' } } })
  } else if (msg.method === 'tools/list') {
    send({ id: msg.id, result: { tools: TOOLS } })
  } else if (msg.method === 'tools/call') {
    send({ id: msg.id, result: lookup(msg.params?.arguments) })
  } else {
    send({ id: msg.id, error: { code: -32601, message: 'method not found' } })
  }
})
