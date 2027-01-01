import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { carryHomeGate, experimentFor, loadAgents, loadExperiments, plan } from './run.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RESULTS = path.join(HERE, 'fixtures/results')
const TWO_BY_TWO = ['--agent', 'stub', '--agent', 'codex', '--experiment', 'hung-tool', '--experiment', 'truncated-result']

const run = (...args) => spawnSync(process.execPath, [path.join(HERE, 'run.mjs'), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH } })

/** The cell lines under an arm's heading in the dry run's output. */
function cellLines(out, arm) {
  const lines = out.split('\n')
  const cells = []
  for (let i = lines.indexOf(arm) + 1; /^ {2}\S/.test(lines[i] ?? ''); i++) cells.push(lines[i].trim().split(/\s+/))
  return cells
}

test('a dry run over two agents and two experiments prints four cells per arm and runs nothing', () => {
  const results = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'chaos-bench-test-')), 'results')
  const r = run('--dry-run', '--results', results, ...TWO_BY_TWO)
  assert.equal(r.status, 0, r.stderr)
  for (const arm of ['with-rules', 'bare']) {
    assert.deepEqual(
      cellLines(r.stdout, arm).map((c) => c.slice(0, 3).join(' ')),
      ['stub hung-tool run', 'stub truncated-result run', 'codex hung-tool run', 'codex truncated-result run'],
    )
  }
  // Six repetitions a cell. The stub needs no key, so only codex can spend: 4 cells x 6 x $0.25.
  assert.match(r.stdout, /^To run: 8 cells, 48 repetitions\. Skipped: 0\.$/m)
  assert.match(r.stdout, /^Worst-case spend: \$6\.00\b/m)
  assert.match(r.stdout, /Dry run: nothing was run\./)
  assert.equal(fs.existsSync(results), false)
})

test('a cell whose report exists is skipped, and costs nothing', () => {
  const r = run('--dry-run', '--results', RESULTS, ...TWO_BY_TWO)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(
    cellLines(r.stdout, 'bare').map((c) => c.slice(0, 3).join(' ')),
    ['stub hung-tool skip', 'stub truncated-result skip', 'codex hung-tool run', 'codex truncated-result run'],
  )
  assert.match(r.stdout, /^To run: 4 cells, 24 repetitions\. Skipped: 4\.$/m)
})

test('a second run, with every report there, runs nothing', () => {
  const r = run('--results', RESULTS, '--agent', 'stub', '--experiment', 'hung-tool')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /Nothing to run: every cell has a report\./)
})

test('--repeat sets the repetitions of every experiment', () => {
  const cells = plan({ agents: loadAgents(), experiments: loadExperiments(), results: RESULTS, agent: ['codex'], experiment: ['hung-tool'], repeat: 5 })
  assert.deepEqual(cells.map((c) => [c.arm, c.repetitions, c.worstCaseUsd]), [['with-rules', 10, 2.5], ['bare', 10, 2.5]])
  assert.equal(run('--dry-run', '--repeat', '0').status, 2)
})

test('a filter that matches nothing is an error that names what there is', () => {
  const r = run('--dry-run', '--experiment', 'no-such-experiment')
  assert.equal(r.status, 2)
  assert.match(r.stderr, /no experiment named no-such-experiment; there are: .*hung-tool/)
  assert.match(run('--dry-run', '--agent', 'nobody').stderr, /no agent named nobody; there are: stub,/)
})

test('an agent that needs a key is not started without it', () => {
  const r = run('--results', path.join(os.tmpdir(), 'chaos-bench-never-written'), '--agent', 'codex', '--experiment', 'hung-tool')
  assert.equal(r.status, 2)
  assert.match(r.stderr, /codex needs OPENAI_API_KEY in the environment/)
})

test("an experiment is run with the agent's command and the repetitions asked for", () => {
  const [hung] = loadExperiments().filter((x) => x.name === 'hung-tool')
  const text = experimentFor(hung.text, { command: 'agent --say "hi: there"' }, 2)
  assert.match(text, /^agent: "agent --say \\"hi: there\\""$/m)
  assert.match(text, /^repeat: 2$/m)
  assert.equal(experimentFor(hung.text, { command: 'node agent/stub.mjs' }, undefined), hung.text)
})

test("a gate in the home is put in the project, with the sandbox's paths", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chaos-bench-test-'))
  const home = path.join(tmp, 'home')
  const project = path.join(tmp, 'project')
  const gate = '.agents/plugins/gate/check.sh'
  carryHomeGate(home, project)
  assert.equal(fs.existsSync(project), false)

  fs.mkdirSync(path.join(home, path.dirname(gate)), { recursive: true })
  fs.writeFileSync(path.join(home, gate), `log=${home}/a\nreal=${fs.realpathSync(home)}/b\n`, { mode: 0o555 })
  carryHomeGate(home, project)
  assert.equal(fs.readFileSync(path.join(project, gate), 'utf8'), 'log=/work/a\nreal=/work/b\n')
  assert.equal(fs.statSync(path.join(project, gate)).mode & 0o300, 0o300)
})
