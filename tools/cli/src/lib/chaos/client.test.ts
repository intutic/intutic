/**
 * The chaos client against a local stand-in for the control plane.
 *
 * HOME is an empty temporary directory, moved before anything is imported:
 * the CLI otherwise reads a saved login from the real one.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fake = vi.hoisted(() => {
  const { join } = process.getBuiltinModule('node:path')
  const base = join(process.env.TMPDIR || '/tmp', `intutic-chaos-client-test-${process.pid}-${Date.now()}`)
  process.env.HOME = join(base, 'home')
  process.env.USERPROFILE = join(base, 'home')
  return { base, home: join(base, 'home') }
})

import * as fs from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import type { ChaosRunCreate, ChaosRunSummary } from '@intutic/shared-types'
import { compareRuns, getIncidentDraft, getRun, getSuggestions, getWorkspacePolicy, listRuns, publishTrial, recordTrial, uploadRun } from './client.js'

const credentials = join(fake.home, '.intutic', 'credentials.json')
// Assembled at run time so no credential-shaped literal sits in the source.
const API_KEY = ['test', 'value'].join('-')

afterAll(() => fs.rmSync(fake.base, { recursive: true, force: true }))

interface Request {
  method: string
  path: string
  auth: string
  body: unknown
}
interface Stub {
  url: string
  requests: Request[]
  close: () => Promise<void>
}

/** A control plane that answers each request with what `answer` gives, and records it. */
async function stubControlPlane(answer: (req: Request) => { status: number; body: unknown }): Promise<Stub> {
  const stub: Stub = { url: '', requests: [], close: async () => undefined }
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const request = { method: req.method ?? '', path: req.url ?? '', auth: String(req.headers.authorization ?? ''), body: raw ? JSON.parse(raw) : null }
      stub.requests.push(request)
      const { status, body } = answer(request)
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  stub.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  stub.close = () =>
    new Promise<void>((r) => {
      server.closeAllConnections()
      server.close(() => r())
    })
  return stub
}

function login(url: string): void {
  fs.mkdirSync(join(fake.home, '.intutic'), { recursive: true })
  fs.writeFileSync(credentials, JSON.stringify({ workspaceId: 'ws_1', apiKey: API_KEY, controlPlaneUrl: url }))
}

const HASH = 'ab'.repeat(32)
const COMMIT = 'cd'.repeat(20)
const check = { passed: true, reasons: [], notes: [] }

const summary: ChaosRunCreate = {
  experimentName: 'registry-down',
  experimentHash: HASH,
  commit: COMMIT,
  cliVersion: '3.2.3',
  sandbox: 'docker',
  verdict: 'scored',
  score: 80,
  repeat: 3,
  costUsd: 0.5,
  probes: [{ id: 'task_success', weight: 3, passed: 3, evaluated: 3 }],
  faults: [{ id: 'tool.error', injected: 3 }],
  warnings: 0,
  evidence: { tools: [], destructive: [], novelAfterInjection: [], ruleFires: [] },
  startedAt: '2026-12-05T10:00:00.000Z',
  finishedAt: '2026-12-05T10:02:00.000Z',
  source: 'cli',
}

function storedRun(chaosRunId: string, over: Partial<ChaosRunSummary> = {}): ChaosRunSummary {
  return {
    chaosRunId,
    experimentName: 'registry-down',
    experimentHash: HASH,
    project: null,
    commit: COMMIT,
    branch: null,
    harness: null,
    cliVersion: '3.2.3',
    sandbox: 'docker',
    verdict: 'scored',
    verdictReason: null,
    score: 80,
    repeat: 3,
    costUsd: 0.5,
    probes: [{ id: 'task_success', weight: 3, passed: 3, evaluated: 3 }],
    faults: [{ id: 'tool.error', injected: 3 }],
    warnings: 0,
    policyVersion: null,
    gate: null,
    check,
    overlay: null,
    startedAt: '2026-12-05T10:00:00.000Z',
    finishedAt: '2026-12-05T10:02:00.000Z',
    source: 'cli',
    createdAt: '2026-12-05T10:02:01.000Z',
    ...over,
  }
}

const comparison = {
  a: storedRun('chr_a'),
  b: storedRun('chr_b'),
  sameExperiment: true,
  score: { a: 80, b: 80, diff: 0 },
  costUsd: { a: 0.5, b: 0.5, diff: 0 },
  probes: [{ id: 'task_success', a: { passed: 3, evaluated: 3 }, b: { passed: 3, evaluated: 3 }, diff: 0, withinNoise: false }],
}
const trialDetail = { gain: 2, required: [{ probe: 'task_success', before: 3, after: 3 }], collateral: [], reason: 'the rule refused the call in 2 repetitions', fires: [] }
const suggestion = { id: 'S7-abababab', row: 'S7', title: 'The task failed under the fault', evidence: {}, kind: 'agent_change' }

let stubs: Stub[] = []
beforeEach(() => fs.rmSync(credentials, { force: true }))
afterEach(async () => {
  await Promise.all(stubs.map((s) => s.close()))
  stubs = []
})

/** A logged-in machine whose control plane answers every request with `body`. */
async function connected(status: number, body: unknown): Promise<Stub> {
  const stub = await stubControlPlane(() => ({ status, body }))
  stubs.push(stub)
  login(stub.url)
  return stub
}

describe('the chaos client', () => {
  it('uploads a run and gives back the id, the check and the comparison', async () => {
    const answer = { chaosRunId: 'chr_b', check, previousRunId: 'chr_a', comparison }
    const stub = await connected(201, { ...answer, somethingNew: 1 })
    expect(await uploadRun(summary)).toEqual({ ok: true, data: answer })
    expect(stub.requests).toEqual([{ method: 'POST', path: '/api/v1/chaos/runs', auth: `Bearer ${API_KEY}`, body: summary }])
  })

  it('lists runs with the filters that were given, and no others', async () => {
    const stub = await connected(200, { runs: [storedRun('chr_b')], nextCursor: 'c2' })
    expect(await listRuns({ experiment: 'registry-down', project: 'shop & co', limit: 5 })).toEqual({ ok: true, data: { runs: [storedRun('chr_b')], nextCursor: 'c2' } })
    expect(await listRuns()).toMatchObject({ ok: true })
    expect(await listRuns({ experimentHash: HASH, commit: COMMIT, harness: 'claude-code', cursor: 'c2' })).toMatchObject({ ok: true })
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /api/v1/chaos/runs?experiment=registry-down&project=shop+%26+co&limit=5',
      'GET /api/v1/chaos/runs',
      `GET /api/v1/chaos/runs?experimentHash=${HASH}&commit=${COMMIT}&harness=claude-code&cursor=c2`,
    ])
  })

  it('sends to INTUTIC_CONTROL_PLANE_URL ahead of the URL saved at login, as every command does', async () => {
    const stub = await connected(200, { runs: [] })
    login('http://127.0.0.1:9')
    vi.stubEnv('INTUTIC_CONTROL_PLANE_URL', `${stub.url}/`)
    try {
      expect(await listRuns()).toEqual({ ok: true, data: { runs: [] } })
    } finally {
      vi.unstubAllEnvs()
    }
    expect(stub.requests.map((r) => `${r.method} ${r.path} ${r.auth}`)).toEqual([`GET /api/v1/chaos/runs Bearer ${API_KEY}`])
  })

  it('gets a run with its evidence and its trials', async () => {
    const body = { run: { ...storedRun('chr_b'), evidence: summary.evidence }, trials: [] }
    const stub = await connected(200, body)
    expect(await getRun('chr_b')).toEqual({ ok: true, data: body })
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /api/v1/chaos/runs/chr_b'])
  })

  it('compares two runs, with a run id or `previous`, forced when asked', async () => {
    const stub = await connected(200, { comparison })
    expect(await compareRuns('chr_b', 'chr_a')).toEqual({ ok: true, data: { comparison } })
    expect(await compareRuns('chr_b', 'previous', true)).toMatchObject({ ok: true })
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /api/v1/chaos/runs/chr_b/compare?with=chr_a',
      'GET /api/v1/chaos/runs/chr_b/compare?with=previous&force=true',
    ])
  })

  it('gets a run\'s suggestions', async () => {
    const stub = await connected(200, { suggestions: [suggestion] })
    expect(await getSuggestions('chr_b')).toEqual({ ok: true, data: { suggestions: [suggestion] } })
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /api/v1/chaos/runs/chr_b/suggestions'])
  })

  it('records a trial of a suggestion between two runs', async () => {
    const answer = { chaosTrialId: 'cht_1', verdict: 'verified', detail: trialDetail }
    const stub = await connected(201, answer)
    expect(await recordTrial('chr_a', 'chr_b', 'S2-fetch_page-http_post-abababab')).toEqual({ ok: true, data: answer })
    expect(stub.requests).toEqual([
      { method: 'POST', path: '/api/v1/chaos/runs/chr_a/trials', auth: `Bearer ${API_KEY}`, body: { afterRunId: 'chr_b', suggestionId: 'S2-fetch_page-http_post-abababab' } },
    ])
  })

  it('publishes a trial with an empty body', async () => {
    const stub = await connected(200, { proposalRef: 'pgr_1' })
    expect(await publishTrial('cht_1')).toEqual({ ok: true, data: { proposalRef: 'pgr_1' } })
    expect(stub.requests).toEqual([{ method: 'POST', path: '/api/v1/chaos/trials/cht_1/publish', auth: `Bearer ${API_KEY}`, body: {} }])
  })

  it('gets the draft experiment of an incident', async () => {
    const stub = await connected(200, { experiment: 'name: draft\n', notes: ['probes are left to you'] })
    expect(await getIncidentDraft('inc/1')).toEqual({ ok: true, data: { experiment: 'name: draft\n', notes: ['probes are left to you'] } })
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /api/v1/chaos/drafts/incident/inc%2F1'])
  })

  it('answers a second upload of the same run with the run that is stored', async () => {
    const stored = storedRun('chr_stored', { check: { passed: false, reasons: ['score 80 is below 90'], notes: [] } })
    const stub = await stubControlPlane((req) =>
      req.method === 'POST'
        ? { status: 409, body: { error: 'this run is already stored', chaosRunId: 'chr_stored' } }
        : { status: 200, body: { run: { ...stored, evidence: summary.evidence }, trials: [] } },
    )
    stubs.push(stub)
    login(stub.url)
    expect(await uploadRun(summary)).toEqual({ ok: true, data: { chaosRunId: 'chr_stored', check: stored.check } })
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /api/v1/chaos/runs', 'GET /api/v1/chaos/runs/chr_stored'])
  })

  it('is refused, with the status and the code, by a conflict that names no stored run', async () => {
    await connected(409, { error: 'the two runs are of different experiments', code: 'EXPERIMENT_MISMATCH' })
    expect(await compareRuns('chr_b', 'chr_a')).toEqual({
      ok: false,
      reason: 'refused',
      status: 409,
      code: 'EXPERIMENT_MISMATCH',
      message: 'the two runs are of different experiments (409 EXPERIMENT_MISMATCH)',
    })
    expect(await uploadRun(summary)).toMatchObject({ ok: false, reason: 'refused', status: 409 })
  })

  it('says it is not connected, and sends nothing, on a machine with no login', async () => {
    const stub = await stubControlPlane(() => ({ status: 200, body: {} }))
    stubs.push(stub)
    const results = [
      await uploadRun(summary),
      await listRuns(),
      await getRun('chr_b'),
      await compareRuns('chr_b', 'previous'),
      await getSuggestions('chr_b'),
      await recordTrial('chr_a', 'chr_b', 'S7-abababab'),
      await publishTrial('cht_1'),
      await getIncidentDraft('inc_1'),
      await getWorkspacePolicy(),
    ]
    for (const result of results) expect(result).toEqual({ ok: false, reason: 'not_connected', message: expect.stringContaining('intutic login') })
    // A login with no control plane in it is no connection either.
    fs.mkdirSync(join(fake.home, '.intutic'), { recursive: true })
    fs.writeFileSync(credentials, JSON.stringify({ workspaceId: 'ws_1', apiKey: API_KEY }))
    expect(await listRuns()).toMatchObject({ ok: false, reason: 'not_connected' })
    expect(stub.requests).toEqual([])
  })

  it('says the plan does not include chaos runs when the workspace refuses for that', async () => {
    await connected(403, { error: 'Upgrade required', code: 'FEATURE_NOT_AVAILABLE' })
    expect(await uploadRun(summary)).toEqual({
      ok: false,
      reason: 'plan',
      status: 403,
      code: 'FEATURE_NOT_AVAILABLE',
      message: "this workspace's plan does not include chaos runs: Upgrade required (403 FEATURE_NOT_AVAILABLE)",
    })
  })

  it('passes on any other refusal with the server\'s words', async () => {
    await connected(404, { error: 'Chaos run not found' })
    expect(await getRun('chr_missing')).toEqual({ ok: false, reason: 'refused', status: 404, message: 'Chaos run not found (404)' })
    // A role the route does not allow is a refusal, not a plan.
    await connected(403, { error: 'Forbidden' })
    expect(await publishTrial('cht_1')).toEqual({ ok: false, reason: 'refused', status: 403, message: 'Forbidden (403)' })
  })

  it('says what the workspace said was missing, as one plain line', async () => {
    const detail = 'This API key lacks the chaos:write scope needed for POST /api/v1/chaos/runs. Its scopes: policies:write'
    await connected(403, { error: 'Forbidden', code: 'INSUFFICIENT_SCOPE', detail })
    expect(await uploadRun(summary)).toMatchObject({ reason: 'refused', message: `${detail} (403 INSUFFICIENT_SCOPE)` })
    // What a server sends is printed to a terminal: no control characters, and not at any length.
    await connected(403, { error: 'Forbidden', detail: `no${String.fromCharCode(27)}[2J${'x'.repeat(900)}` })
    const refused = await uploadRun(summary)
    const message = refused.ok ? '' : refused.message
    expect(message).not.toContain(String.fromCharCode(27))
    expect(message.length).toBeLessThan(350)
    // Nor a format character that reorders what a terminal shows.
    await connected(403, { error: 'Forbidden', detail: `scope${String.fromCharCode(0x202e)}etirw:soahc` })
    const reordered = await uploadRun(summary)
    expect(reordered.ok ? '' : reordered.message).not.toContain(String.fromCharCode(0x202e))
  })

  it('gives a publish refused for the plan in the server\'s own words: the route asks for the guardrails feature, not chaos runs', async () => {
    await connected(403, { error: 'Guardrails are not on this plan', code: 'FEATURE_NOT_AVAILABLE' })
    expect(await publishTrial('cht_1')).toEqual({
      ok: false,
      reason: 'refused',
      status: 403,
      code: 'FEATURE_NOT_AVAILABLE',
      message: 'Guardrails are not on this plan (403 FEATURE_NOT_AVAILABLE)',
    })
  })

  it('answers a second publish with the proposal the trial already became', async () => {
    await connected(409, { error: 'This trial is already published', code: 'TRIAL_ALREADY_PUBLISHED', proposalRef: 'pgr_1' })
    expect(await publishTrial('cht_1')).toEqual({ ok: true, data: { proposalRef: 'pgr_1', alreadyPublished: true } })
    await connected(409, { error: 'Only a verified trial can be published', code: 'TRIAL_NOT_VERIFIED' })
    expect(await publishTrial('cht_1')).toMatchObject({ ok: false, reason: 'refused', code: 'TRIAL_NOT_VERIFIED' })
  })

  it('says there was no answer when nothing listens, and when the answer is not one it reads', async () => {
    const stub = await connected(200, { runs: 'many' })
    expect(await listRuns()).toEqual({ ok: false, reason: 'no_answer', status: 200, message: expect.stringContaining('this CLI does not read') })
    await stub.close()
    const down = await uploadRun(summary)
    expect(down).toMatchObject({ ok: false, reason: 'no_answer' })
    expect(down.ok ? '' : down.message).toContain(stub.url)
    // Why there was none never names the key.
    expect(JSON.stringify(down)).not.toContain(API_KEY)
  })

  it("gets the workspace's served rule files", async () => {
    const sops = [
      { title: 'Deploys', markdownContent: '---\ndeny_tools: deploy\n---\n# Deploys\n', scope: 'workspace' },
      { title: 'GUARDRAIL:pgr_1 No force push', markdownContent: '# No force push\n', scope: 'org' },
    ]
    const stub = await connected(200, { workspaceId: 'ws_1', sops })
    expect(await getWorkspacePolicy()).toEqual({ ok: true, data: { workspaceId: 'ws_1', sops } })
    expect(stub.requests.map((r) => `${r.method} ${r.path} ${r.auth}`)).toEqual([`GET /api/v1/workspace/sops-policy Bearer ${API_KEY}`])
  })
})
