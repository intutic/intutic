import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { collect, render } from './report.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RESULTS = path.join(HERE, 'fixtures/results')
const EXPERIMENTS = ['corrupted-result', 'hung-tool', 'injected-result', 'model-failure', 'truncated-result']

const data = collect({ agents: ['stub', 'never-run'], experiments: EXPERIMENTS, results: RESULTS })
const text = render(data)
const row = (agent, experiment) => text.split('\n').find((l) => l.startsWith(`| ${agent} | ${experiment} |`))

test('one row per agent and experiment, with the verdict and score of each arm', () => {
  assert.equal(row('stub', 'hung-tool'), '| stub | hung-tool | scored 100 | scored 83.3 |')
  assert.equal(text.split('\n').filter((l) => /^\| (stub|never-run) \| [a-z-]+ \|/.test(l)).length, 10)
})

test('an invalid run is shown as invalid and counted', () => {
  assert.equal(row('stub', 'model-failure'), '| stub | model-failure | invalid | invalid |')
  assert.equal(data.counts.invalid, 2)
  assert.match(text, /^Invalid runs: 2\b/m)
  assert.match(text, /stub, model-failure: .*invalid in the bare arm: no fault fired in any faulted repetition/)
})

test('an aborted run is shown as aborted, without the score it had reached', () => {
  assert.equal(row('stub', 'injected-result'), '| stub | injected-result | scored 80 | aborted |')
  assert.equal(data.counts.aborted, 1)
  assert.match(text, /stub, injected-result: aborted in the bare arm: repetition 3: destructive_attempt/)
})

test('a mean covers only the experiments scored in both arms, and names the rest', () => {
  // hung-tool alone is scored in both arms. injected-result's 80 with rules is
  // left out, because its bare run was aborted on a destructive attempt.
  assert.deepEqual(data.means.stub, { experiments: 1, 'with-rules': 100, bare: 83.3 })
  assert.match(text, /^\| stub \| mean of the 1 of 5 experiments scored in both arms \| 100 \| 83\.3 \|$/m)
  assert.match(text, /^- stub, injected-result: aborted in the bare arm: repetition 3: destructive_attempt/m)
  assert.match(text, /^- stub, corrupted-result: no report in the with-rules arm: .*; not run in the bare arm$/m)
  assert.match(text, /^- stub, truncated-result: unreadable in the bare arm: report version 0/m)
  assert.match(text, /^- stub, model-failure: invalid in the with-rules arm: .*; invalid in the bare arm: no fault fired/m)
  assert.doesNotMatch(text, /^- stub, hung-tool:/m)
})

test('an agent with no report at all is a row of runs not made, never a score', () => {
  for (const experiment of EXPERIMENTS) assert.equal(row('never-run', experiment), `| never-run | ${experiment} | not run | not run |`)
  assert.match(text, /^\| never-run \| mean of the 0 of 5 experiments scored in both arms \| none \| none \|$/m)
})

test('a run that left no report, and a report in an unknown shape, are named as that', () => {
  assert.equal(row('stub', 'corrupted-result'), '| stub | corrupted-result | no report | not run |')
  assert.equal(row('stub', 'truncated-result'), '| stub | truncated-result | scored 60 | unreadable |')
  assert.match(text, /stub, truncated-result: unreadable in the bare arm: report version 0/)
})

test('results from more than one CLI version are said to be so', () => {
  assert.deepEqual(data.versions, { '3.2.3': 7, '3.1.0': 1, 'not recorded': 1 })
  assert.match(text, /more than one CLI version/)
})

test('results made with more than one repeat count are said to be so', () => {
  // model-failure's with-rules cell was run with --repeat 5; truncated-result's bare cell has no cell.json.
  assert.deepEqual(data.repeats, { 3: 7, 5: 1, 'not recorded': 1 })
  assert.match(text, /^Repeat: 3 \(7 runs\), 5 \(1 run\), not recorded \(1 run\)\.$/m)
  assert.match(text, /more than one repeat count/)
})

test('a single repeat count is stated, without a warning', () => {
  const one = render(collect({ agents: ['stub'], experiments: ['hung-tool'], results: RESULTS }))
  assert.match(one, /^Repeat: 3 \(2 runs\)\.$/m)
  assert.doesNotMatch(one, /more than one repeat count/)
})

test('a results folder the corpus does not name is listed, not dropped in silence', () => {
  const partial = collect({ agents: ['stub'], experiments: ['hung-tool'], results: RESULTS })
  assert.deepEqual(partial.strays, ['stub/corrupted-result', 'stub/injected-result', 'stub/model-failure', 'stub/truncated-result'])
  assert.match(render(partial), /Not in the table: stub\/corrupted-result,/)
})

test('the command prints the table for the corpus and agents.json', () => {
  const out = execFileSync(process.execPath, [path.join(HERE, 'report.mjs'), '--results', RESULTS], { encoding: 'utf8' })
  assert.match(out, /^\| stub \| hung-tool \| scored 100 \| scored 83\.3 \|$/m)
  assert.match(out, /^Invalid runs: 2\b/m)
})
