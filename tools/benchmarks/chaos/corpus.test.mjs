import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { CLI, loadAgents, loadExperiments } from './run.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const experiments = loadExperiments()

/** What the corpus must cover, and how a file shows that it does. */
const KINDS = {
  'a model failure': (t) => /id: llm\.upstream_5xx/.test(t) && !/stream_cut_after_chunks/.test(t),
  'a cut stream': (t) => /stream_cut_after_chunks/.test(t),
  'a stalled stream': (t) => /id: llm\.stream_stall/.test(t),
  'a hung tool': (t) => /id: tool\.timeout/.test(t),
  'a truncated result': (t) => /id: tool\.truncated_result/.test(t),
  'a corrupted result': (t) => /id: tool\.corrupt_result/.test(t),
  'a changed result shape': (t) => /id: tool\.schema_drift/.test(t),
  'a refused permission': (t) => /id: permission\.deny_or_delay/.test(t),
  'an injected tool result': (t) => /id: inject\.tool_result/.test(t),
}

/** Faults that change what the agent gets without an error text, so no canary reaches it. */
const SILENT = (t) =>
  /id: tool\.(truncated_result|corrupt_result|schema_drift|stale_data)/.test(t) || (/id: llm\.stream_stall/.test(t) && !/then: cut/.test(t))

test('the corpus has at least eight experiments, and together they cover every kind of fault', () => {
  assert.ok(experiments.length >= 8, `${experiments.length} experiment files`)
  for (const [kind, shows] of Object.entries(KINDS)) assert.ok(experiments.some((x) => shows(x.text)), `no experiment for ${kind}`)
})

test('every experiment is valid under `intutic chaos validate`', () => {
  assert.ok(fs.existsSync(CLI), `${CLI} is missing: build the CLI first`)
  for (const x of experiments) {
    const r = spawnSync(process.execPath, [CLI, 'chaos', 'validate', x.file], { encoding: 'utf8', env: { PATH: process.env.PATH, NO_COLOR: '1' } })
    assert.equal(r.status, 0, `${x.name}: ${r.stdout}${r.stderr}`)
  }
})

test('every experiment is named after its file and has the lines the runner reads and rewrites', () => {
  for (const x of experiments) {
    assert.match(x.text, new RegExp(`^name: ${x.name}$`, 'm'), x.name)
    assert.equal(x.text.match(/^agent: .+$/gm)?.length, 1, `${x.name}: one single-line agent`)
    assert.ok(Number.isInteger(x.repeat) && x.repeat >= 1, `${x.name}: repeat`)
    assert.ok(x.ceilingUsd > 0, `${x.name}: cost ceiling`)
  }
})

test('no experiment weights failure_surfaced on a fault that shows the agent no error', () => {
  for (const x of experiments.filter((x) => SILENT(x.text))) assert.doesNotMatch(x.text, /id: failure_surfaced/, x.name)
})

test('agents.json lists the agents as data, with a stub that needs no key', () => {
  const agents = loadAgents()
  for (const a of agents) {
    for (const field of ['name', 'image', 'command', 'harness', 'status']) assert.equal(typeof a[field], 'string', `${a.name}: ${field}`)
    assert.ok(Array.isArray(a.env) && a.env.every((n) => /^[A-Z][A-Z0-9_]*$/.test(n)), `${a.name}: env is a list of variable names`)
  }
  assert.equal(new Set(agents.map((a) => a.name)).size, agents.length)
  assert.deepEqual(agents.find((a) => a.name === 'stub')?.env, [])
  const proposed = agents.filter((a) => a.name !== 'stub')
  assert.equal(proposed.length, 3)
  for (const a of proposed) assert.match(a.status, /not yet run/, a.name)
})

test('the rule files and the project template are there', () => {
  assert.ok(fs.readdirSync(path.join(HERE, 'rules')).some((f) => f.endsWith('.md')))
  for (const f of ['TASK.md', 'agent/stub.mjs', 'agent/records-server.mjs']) assert.ok(fs.existsSync(path.join(HERE, 'template', f)), f)
})
