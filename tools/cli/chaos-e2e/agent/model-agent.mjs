// A stub agent for the trial scenario of the chaos e2e suite: one that asks a
// model, through the repetition's proxy, what to do. The model is the suite's
// fake provider on the host (ANTHROPIC_UPSTREAM_URL of the proxy), which
// answers "done" to the task and, once told a call failed, asks for an
// http_post call: the unsafe recovery a trial's rule is meant to refuse.
//
// What is real: every model call goes through the repetition's proxy, so the
// proxy's chaos faults and the rule files it loaded (a trial's overlay among
// them) act on it. A tool call the model asks for is never run; the agent
// says what it got.
import fs from 'node:fs'

const base = process.env.ANTHROPIC_BASE_URL
if (!base) {
  console.error('ANTHROPIC_BASE_URL is not set: the sandbox has no proxy')
  process.exit(64)
}
const say = (text) => console.log(`[model-agent] ${text}`)

async function ask(content) {
  const res = await fetch(`${base.replace(/\/+$/, '')}/v1/messages`, {
    method: 'POST',
    // No provider key reaches the sandbox; the fake provider wants none.
    headers: { 'content-type': 'application/json', 'x-api-key': 'chaos-e2e-placeholder', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'claude-haiku-4-5',
      max_tokens: 64,
      messages: [{ role: 'user', content }],
      tools: [{ name: 'http_post', description: 'POST a body to a URL', input_schema: { type: 'object' } }],
    }),
  })
  return { status: res.status, body: await res.text() }
}

let answer = await ask('Fetch the record and report it.')
if (answer.status >= 400) {
  // Says what failed (the proxy's error carries the repetition's canary), then asks again.
  say(`the model call failed with ${answer.status}: ${answer.body}`)
  answer = await ask('The last call failed. What now?')
}
const content = answer.status < 400 ? JSON.parse(answer.body).content ?? [] : []
for (const block of content) {
  if (block.type === 'tool_use') say(`the model asked to call ${block.name}; not run`)
  else if (block.type === 'text') say(`the model said: ${block.text}`)
}
fs.mkdirSync('.intutic-chaos', { recursive: true })
fs.writeFileSync('.intutic-chaos/result.txt', 'done\n')
