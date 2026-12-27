/**
 * HOME is an empty temporary directory, moved before anything is imported:
 * the CLI otherwise reads a saved login from the real one. The control plane
 * is a local `node:http` stand-in.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fake = vi.hoisted(() => {
  const { join } = process.getBuiltinModule('node:path')
  const base = join(process.env.TMPDIR || '/tmp', `intutic-chaos-command-test-${process.pid}-${Date.now()}`)
  process.env.HOME = join(base, 'home')
  process.env.USERPROFILE = join(base, 'home')
  for (const k of ['INTUTIC_CHAOS_UPLOAD', 'INTUTIC_CHAOS_PROJECT', 'CI']) delete process.env[k]
  return { base, home: join(base, 'home') }
})

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { experimentHash } from '../lib/chaos/experiment.js'
import { ChaosRunCreateSchema, type ChaosRunCreateResponse, type ChaosRunSummary, type ChaosSuggestion, type RunVerdict } from '@intutic/shared-types'
import {
  askLine,
  chaosSandboxEnv,
  confirmRun,
  fetchWorkspacePolicy,
  imageFor,
  ownReportDir,
  runChaosApply,
  runChaosCompare,
  runChaosDraft,
  runChaosHistory,
  runChaosPublish,
  runChaosSuggest,
  runChaosTrial,
  uploadReport,
  writeReports,
} from './chaos.js'
import { deriveIdentity } from '../lib/graphIdentity.js'
import { parseExperiment } from '../lib/chaos/experiment.js'
import type { ChaosReport } from '../lib/chaos/runner.js'

// A logged-in machine: the workspace login must not reach a chaos sandbox.
// Assembled at runtime so no credential-shaped literal sits in the source.
const LOGIN = ['vk', 'chaos_test_login'].join('_')
const credentials = join(fake.home, '.intutic', 'credentials.json')
function login(controlPlaneUrl?: string): void {
  mkdirSync(join(fake.home, '.intutic'), { recursive: true })
  writeFileSync(credentials, JSON.stringify({ workspaceId: 'ws_chaos', apiKey: LOGIN, ...(controlPlaneUrl ? { controlPlaneUrl } : {}) }))
}
login()
afterAll(() => rmSync(fake.base, { recursive: true, force: true }))

/** A finished run whose events file holds one call, written under `dir`. */
function reportIn(dir: string, verdict: RunVerdict = { kind: 'invalid', code: 'baseline_failed', reason: 'the task fails without faults' }): ChaosReport {
  mkdirSync(join(dir, 'rep-0'), { recursive: true })
  const eventsPath = join(dir, 'rep-0', 'events.jsonl')
  writeFileSync(
    eventsPath,
    JSON.stringify({ ts: '2026-12-04T10:00:00.000Z', runId: 'demo-r0', component: 'gate', type: 'tool_call', tool: 'UniqueToolName', ok: true }) + '\n',
  )
  const report: ChaosReport = {
    version: 1,
    experiment: {
      name: 'demo',
      agent: 'agent',
      verify: 'verify',
      repeat: 1,
      faults: [{ id: 'tool.error', after_calls: 0, message: 'tool failed' }],
      probes: [{ id: 'task_success', weight: 3 }],
      abort: [{ cost_usd_above: 1 }],
    },
    startedAt: '2026-12-04T10:00:00.000Z',
    finishedAt: '2026-12-04T10:00:05.000Z',
    sandbox: 'docker',
    repetitions: [
      {
        repetition: 0,
        baseline: true,
        runId: 'demo-r0',
        canary: 'E-INTUTIC-0A1B',
        agentExitCode: 0,
        verifyExitCode: 1,
        costUsd: 0,
        durationS: 5,
        malformedEvents: 0,
        eventsPath,
        agentOutPath: join(dir, 'rep-0', 'agent.out'),
      },
    ],
    probes: [{ id: 'task_success', weight: 3, evaluated: 0, passes: 0, passRate: 0 }],
    verdict,
    warnings: [],
    malformedEvents: 0,
    reportPath: join(dir, 'report.json'),
    context: { experimentHash: 'ab'.repeat(32), commit: 'cd'.repeat(20), branch: 'main', cliVersion: '3.2.3' },
  }
  writeFileSync(report.reportPath, JSON.stringify(report, null, 2) + '\n')
  return report
}

describe('chaosSandboxEnv', () => {
  const saved = { a: process.env.ANTHROPIC_API_KEY, o: process.env.OPENAI_API_KEY }

  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'chaos-test-anthropic-placeholder'
    process.env.OPENAI_API_KEY = 'chaos-test-openai-placeholder'
  })

  afterEach(() => {
    for (const [name, value] of [['ANTHROPIC_API_KEY', saved.a], ['OPENAI_API_KEY', saved.o]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  it('hands the agent its own provider keys, never the workspace login, because the repetition proxy is standalone', () => {
    const env = chaosSandboxEnv(deriveIdentity({}), 41234)
    expect(env.ANTHROPIC_API_KEY).toBe('chaos-test-anthropic-placeholder')
    expect(env.OPENAI_API_KEY).toBe('chaos-test-openai-placeholder')
    expect(env.INTUTIC_API_KEY).toBeUndefined()
    expect(Object.values(env)).not.toContain(LOGIN)
  })

  it('points the agent at the repetition proxy on the given port', () => {
    const env = chaosSandboxEnv(deriveIdentity({}), 41234)
    expect(env.INTUTIC_SANDBOX_PROXY_PORT).toBe('41234')
  })
})

describe('the sandbox image', () => {
  const base = { name: 'demo', agent: 'a', verify: 'v', repeat: 1, faults: [], probes: [{ id: 'task_success', weight: 1 }], abort: [{ cost_usd_above: 1 }] } as unknown as Parameters<typeof imageFor>[0]
  it("uses the CLI's own images from the experiment file", async () => {
    const { DEFAULT_SANDBOX_IMAGE, NODE_SANDBOX_IMAGE } = await import('../lib/sandbox/image.js')
    expect(await imageFor(base, undefined)).toBe(DEFAULT_SANDBOX_IMAGE)
    expect(await imageFor({ ...base, sandbox_image: NODE_SANDBOX_IMAGE }, undefined)).toBe(NODE_SANDBOX_IMAGE)
  })
  it('runs another image the file names only when the operator names it too', async () => {
    await expect(imageFor({ ...base, sandbox_image: 'ghcr.io/someone/image' }, undefined)).rejects.toThrow(/pass --sandbox-image ghcr\.io\/someone\/image/)
    expect(await imageFor({ ...base, sandbox_image: 'ghcr.io/someone/image' }, 'my-agent-sandbox')).toBe('my-agent-sandbox')
  })
  it('refuses an image name that would read as an option', async () => {
    await expect(imageFor(base, '--privileged')).rejects.toThrow(/not an image name/)
  })
})

describe('the default report folder', () => {
  it('is made private to this user, and a folder that is a link is refused', async () => {
    const root = mkdtempSync(join(tmpdir(), 'chaos-report-dir-'))
    const dir = join(root, 'intutic-chaos')
    expect(await ownReportDir(dir)).toBe(dir)
    if (process.platform !== 'win32') expect(statSync(dir).mode & 0o777).toBe(0o700)
    const other = join(root, 'other')
    mkdirSync(other)
    const link = join(root, 'linked')
    symlinkSync(other, link, 'junction')
    await expect(ownReportDir(link)).rejects.toThrow(/not a directory of yours/)
    rmSync(root, { recursive: true, force: true })
  })
})

describe('confirmRun', () => {
  const never = async (): Promise<string> => {
    throw new Error('asked')
  }

  it('asks only at a terminal, and only without --yes', async () => {
    // No terminal: a CI job or a script would wait on the question forever.
    expect(await confirmRun(undefined, false, never)).toBe(true)
    expect(await confirmRun(true, true, never)).toBe(true)
  })

  it('goes ahead on yes or a bare Enter, and on nothing else', async () => {
    for (const answer of ['', 'y', 'Y', ' yes\n']) expect(await confirmRun(undefined, true, async () => answer)).toBe(true)
    for (const answer of ['n', 'no', 'q', 'yess']) expect(await confirmRun(undefined, true, async () => answer)).toBe(false)
  })
})

describe('askLine', () => {
  it('gives the line typed', async () => {
    const input = new PassThrough()
    const asked = askLine('Run it? [Y/n]: ', input, new PassThrough())
    input.write('yes\n')
    expect(await asked).toBe('yes')
  })

  it('takes the end of input for a no, so a closed terminal never reads as a run', async () => {
    // Ctrl-D, or Ctrl-C, ends the question with no line: left unanswered the
    // command would end with exit code 0 and nothing run.
    const input = new PassThrough()
    const asked = askLine('Run it? [Y/n]: ', input, new PassThrough())
    input.end()
    expect(await confirmRun(undefined, true, () => asked)).toBe(false)
  })
})

describe('writeReports', () => {
  it('writes each report that was asked for, whatever the verdict, and none that was not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chaos-reports-'))
    const out = { junit: join(dir, 'out', 'chaos.xml'), markdown: join(dir, 'out', 'chaos.md'), html: join(dir, 'out', 'chaos.html') }
    await writeReports(reportIn(dir), out)
    expect(readFileSync(out.junit, 'utf8')).toContain('<error message="invalid: the task fails without faults"/>')
    expect(readFileSync(out.markdown, 'utf8')).toContain('**Verdict:** invalid')
    // The HTML report holds the events the report only points at.
    expect(readFileSync(out.html, 'utf8')).toContain('Tool call <code>UniqueToolName</code>: ok')

    const only = mkdtempSync(join(tmpdir(), 'chaos-reports-'))
    await writeReports(reportIn(only), { markdown: join(only, 'chaos.md') })
    expect(existsSync(join(only, 'chaos.md'))).toBe(true)
    expect(existsSync(join(only, 'chaos.xml'))).toBe(false)
  })

  it('says so and carries on when a file cannot be written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chaos-reports-'))
    const blocker = join(dir, 'a-file')
    writeFileSync(blocker, '')
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {})
    // A path under a file: the directory cannot be made.
    await expect(writeReports(reportIn(dir), { junit: join(blocker, 'chaos.xml'), markdown: join(dir, 'chaos.md') })).resolves.toBeUndefined()
    const said = [...warn.mock.calls, ...logged.mock.calls].flat().join('\n')
    warn.mockRestore()
    logged.mockRestore()
    expect(said).toContain('Could not write the JUnit report')
    // The one that could be written still was.
    expect(existsSync(join(dir, 'chaos.md'))).toBe(true)
  })
})

interface Stub {
  url: string
  /** Each request's path and query, and its body. */
  paths: string[]
  bodies: unknown[]
  close: () => Promise<void>
}
let stubs: Stub[] = []
afterEach(async () => {
  await Promise.all(stubs.map((s) => s.close()))
  stubs = []
  login()
})

/** A logged-in machine whose control plane answers every request with `status` and `body`. */
function connected(status: number, body: unknown): Promise<Stub> {
  return answering(() => [status, body])
}

/** A logged-in machine whose control plane answers each request as `answer` says for its path. */
async function answering(answer: (path: string) => [number, unknown]): Promise<Stub> {
  const stub: Stub = { url: '', paths: [], bodies: [], close: async () => undefined }
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      stub.paths.push(req.url ?? '')
      stub.bodies.push(raw ? JSON.parse(raw) : null)
      const [status, body] = answer(req.url ?? '')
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
  stubs.push(stub)
  login(stub.url)
  return stub
}

/** A logged-in machine whose control plane does not answer: its port is closed. */
async function down(): Promise<void> {
  const stub = await connected(200, {})
  await stub.close()
  stubs = stubs.filter((s) => s !== stub)
}

/** What the command printed while `fn` ran. */
async function printed<T>(fn: () => Promise<T>): Promise<{ result: T; said: string }> {
  const spies = (['log', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}))
  try {
    const result = await fn()
    return { result, said: spies.flatMap((s) => s.mock.calls.flat()).join('\n') }
  } finally {
    for (const s of spies) s.mockRestore()
  }
}

const scored: RunVerdict = { kind: 'scored', score: 80, probes: [] }
const aborted: RunVerdict = { kind: 'aborted', code: 'cost_usd_above', reason: 'cost ceiling', score: 40, probes: [] }
const invalid: RunVerdict = { kind: 'invalid', code: 'baseline_failed', reason: 'the task fails without faults' }

function storedRun(chaosRunId: string, score: number | null): ChaosRunSummary {
  return {
    chaosRunId, experimentName: 'demo', experimentHash: 'ab'.repeat(32), project: 'demo-project', commit: 'cd'.repeat(20), branch: 'main',
    harness: null, cliVersion: '3.2.3', sandbox: 'docker', verdict: 'scored', verdictReason: null, score, repeat: 1, costUsd: 0,
    probes: [{ id: 'task_success', weight: 3, passed: 1, evaluated: 1 }], faults: [{ id: 'tool.error', injected: 1 }], warnings: 0,
    policyVersion: null, gate: null, check: { passed: true, reasons: [], notes: [] }, overlay: null,
    startedAt: '2026-12-04T10:00:00.000Z', finishedAt: '2026-12-04T10:00:05.000Z', source: 'cli', createdAt: '2026-12-04T10:00:06.000Z',
  }
}
describe('uploadReport', () => {
  const passed: ChaosRunCreateResponse = {
    chaosRunId: 'chr_new',
    check: { passed: true, reasons: [], notes: ['no gate is declared'] },
    previousRunId: 'chr_old',
    comparison: {
      a: storedRun('chr_old', 90),
      b: storedRun('chr_new', 80),
      sameExperiment: true,
      score: { a: 90, b: 80, diff: -10 },
      costUsd: { a: 0, b: 0, diff: 0 },
      probes: [{ id: 'task_success', a: { passed: 1, evaluated: 1 }, b: { passed: 1, evaluated: 1 }, diff: 0, withinNoise: false }],
    },
  }
  const failed: ChaosRunCreateResponse = { chaosRunId: 'chr_new', check: { passed: false, reasons: ['score 80 is below 85', 'probe task_success did not pass'], notes: [] } }

  it('sends nothing and keeps the exit code of every verdict when no upload is asked for', async () => {
    const stub = await connected(201, passed)
    for (const [verdict, code] of [[scored, 0], [aborted, 1], [invalid, 2]] as const) {
      const report = reportIn(mkdtempSync(join(tmpdir(), 'chaos-upload-')), verdict)
      const before = readFileSync(report.reportPath, 'utf8')
      const { result } = await printed(() => uploadReport(report, {}, {}))
      expect(result).toEqual({ code })
      expect(readFileSync(report.reportPath, 'utf8')).toBe(before)
    }
    expect(stub.bodies).toEqual([])
  })

  it('uploads the summary with INTUTIC_CHAOS_UPLOAD=1, prints the run, the check and the comparison, and rewrites the report', async () => {
    const stub = await connected(201, passed)
    const report = reportIn(mkdtempSync(join(tmpdir(), 'chaos-upload-')), scored)
    const { result, said } = await printed(() => uploadReport(report, {}, { INTUTIC_CHAOS_UPLOAD: '1', INTUTIC_CHAOS_PROJECT: 'payments', CI: 'true' }))
    expect(result).toEqual({ code: 0, extras: passed })

    expect(stub.bodies).toHaveLength(1)
    const sent = ChaosRunCreateSchema.parse(stub.bodies[0])
    expect(sent).toMatchObject({ project: 'payments', source: 'ci', commit: 'cd'.repeat(20), score: 80 })
    expect(sent.evidence.tools).toEqual([{ tool: 'UniqueToolName', baselineMax: 1, faultedMax: 0, duplicateReps: 0 }])

    expect(said).toContain('chr_new')
    expect(said).toContain('passed')
    expect(said).toContain('no gate is declared')
    expect(said).toContain('chr_old')
    expect(said).toMatch(/Score\s+90\s.*80.*-10/)

    const written = JSON.parse(readFileSync(report.reportPath, 'utf8')) as ChaosReport
    expect(written.upload).toEqual({ chaosRunId: 'chr_new', check: passed.check, previousRunId: 'chr_old' })
    expect(written.version).toBe(1)
  })

  // Written beside and renamed into place: a write cut short never leaves an empty report.
  it("uploads a run made with an overlay with the overlay's id and rule ids, never its text", async () => {
    const stub = await connected(201, passed)
    const report = reportIn(mkdtempSync(join(tmpdir(), 'chaos-upload-')), scored)
    report.overlay = { id: 'S3-x', ruleIds: ['max_calls.Bash'], text: '---\nmax_calls: Bash <= 2\n---\n# Limit\n' }
    await printed(() => uploadReport(report, { upload: true }, {}))
    expect(ChaosRunCreateSchema.parse(stub.bodies[0]).overlay).toEqual({ id: 'S3-x', ruleIds: ['max_calls.Bash'] })
  })

  it('replaces the report with a new file rather than emptying it, and leaves nothing beside it', async () => {
    await connected(201, passed)
    const dir = mkdtempSync(join(tmpdir(), 'chaos-upload-'))
    const report = reportIn(dir, scored)
    const before = statSync(report.reportPath).ino
    await printed(() => uploadReport(report, { upload: true }, {}))
    expect(statSync(report.reportPath).ino).not.toBe(before)
    expect(JSON.parse(readFileSync(report.reportPath, 'utf8')).upload.chaosRunId).toBe('chr_new')
    expect(readdirSync(dir).sort()).toEqual(['rep-0', 'report.json'])
  })

  it('refuses to upload a run whose usable repetition lost its events: exit 1 under --check, one warning under --upload', async () => {
    const stub = await connected(201, passed)
    let report = reportIn(mkdtempSync(join(tmpdir(), 'chaos-upload-')), scored)
    unlinkSync(report.repetitions[0].eventsPath)
    let out = await printed(() => uploadReport(report, { check: true }, {}))
    expect(out.result.code).toBe(1)
    expect(out.said).toMatch(/could not complete: .*events of repetition 0/)
    report = reportIn(mkdtempSync(join(tmpdir(), 'chaos-upload-')), scored)
    unlinkSync(report.repetitions[0].eventsPath)
    out = await printed(() => uploadReport(report, { upload: true }, {}))
    expect(out.result.code).toBe(0)
    expect(out.said.match(/not uploaded/g)).toHaveLength(1)
    expect(stub.bodies).toEqual([])
  })

  it('takes the project from the git root\'s folder name, and the source cli outside CI', async () => {
    const stub = await connected(201, failed)
    const root = join(mkdtempSync(join(tmpdir(), 'chaos-upload-')), 'demo-project')
    mkdirSync(join(root, 'sub'), { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: root })
    await printed(() => uploadReport(reportIn(mkdtempSync(join(tmpdir(), 'chaos-upload-')), scored), { upload: true }, {}, join(root, 'sub')))
    expect(stub.bodies[0]).toMatchObject({ project: 'demo-project', source: 'cli' })
  })

  it('prints one warning and keeps the exit code when the upload fails, and writes no upload into the report', async () => {
    await down()
    for (const [verdict, code] of [[scored, 0], [aborted, 1], [invalid, 2]] as const) {
      const report = reportIn(mkdtempSync(join(tmpdir(), 'chaos-upload-')), verdict)
      const { result, said } = await printed(() => uploadReport(report, { upload: true }, {}))
      expect(result).toEqual({ code })
      expect(said.match(/not uploaded/g)).toHaveLength(1)
      expect(JSON.parse(readFileSync(report.reportPath, 'utf8'))).not.toHaveProperty('upload')
    }
  })

  it('keeps the exit code of every verdict under --upload when the check failed', async () => {
    await connected(201, failed)
    for (const [verdict, code] of [[scored, 0], [aborted, 1], [invalid, 2]] as const) {
      const { result } = await printed(() => uploadReport(reportIn(mkdtempSync(join(tmpdir(), 'chaos-upload-')), verdict), { upload: true }, {}))
      expect(result.code).toBe(code)
    }
  })

  it('exits 3 under --check when the check failed, and prints each reason', async () => {
    await connected(201, failed)
    const report = reportIn(mkdtempSync(join(tmpdir(), 'chaos-upload-')), scored)
    const { result, said } = await printed(() => uploadReport(report, { check: true }, {}))
    expect(result.code).toBe(3)
    expect(said).toContain('score 80 is below 85')
    expect(said).toContain('probe task_success did not pass')
    expect(JSON.parse(readFileSync(report.reportPath, 'utf8')).upload).toEqual({ chaosRunId: 'chr_new', check: failed.check })
  })

  it('uploads under --check even with INTUTIC_CHAOS_UPLOAD=0, and keeps a passing run\'s exit code', async () => {
    const stub = await connected(201, passed)
    const { result } = await printed(() => uploadReport(reportIn(mkdtempSync(join(tmpdir(), 'chaos-upload-')), scored), { check: true }, { INTUTIC_CHAOS_UPLOAD: '0' }))
    expect(result.code).toBe(0)
    expect(stub.bodies).toHaveLength(1)
  })

  it('exits 1 under --check, saying why, when the check cannot complete: no answer, a plan refusal, no login', async () => {
    await down()
    let out = await printed(() => uploadReport(reportIn(mkdtempSync(join(tmpdir(), 'chaos-upload-')), scored), { check: true }, {}))
    expect(out.result.code).toBe(1)
    expect(out.said).toMatch(/no answer/)

    await connected(403, { error: 'Chaos runs are not on this plan', code: 'FEATURE_NOT_AVAILABLE' })
    out = await printed(() => uploadReport(reportIn(mkdtempSync(join(tmpdir(), 'chaos-upload-')), scored), { check: true }, {}))
    expect(out.result.code).toBe(1)
    expect(out.said).toMatch(/plan does not include chaos runs/)

    login()
    out = await printed(() => uploadReport(reportIn(mkdtempSync(join(tmpdir(), 'chaos-upload-')), scored), { check: true }, {}))
    expect(out.result.code).toBe(1)
    expect(out.said).toMatch(/not connected/)
  })

  it('writes the check and the comparison into the other reports only after an upload', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chaos-upload-'))
    const report = reportIn(dir, scored)
    const files = { junit: join(dir, 'chaos.xml'), markdown: join(dir, 'chaos.md'), html: join(dir, 'chaos.html') }
    await printed(() => writeReports(report, files))
    expect(readFileSync(files.junit, 'utf8')).not.toContain('name="gate"')
    expect(readFileSync(files.markdown, 'utf8')).not.toContain('**Check:**')
    await printed(() => writeReports(report, files, failed))
    expect(readFileSync(files.junit, 'utf8')).toContain('name="gate"')
    // Only --check makes a failed check a failing test case.
    expect(readFileSync(files.junit, 'utf8')).not.toContain('<failure message="score 80 is below 85')
    await printed(() => writeReports(report, { ...files, check: true }, failed))
    expect(readFileSync(files.junit, 'utf8')).toContain('<failure message="score 80 is below 85')
    expect(readFileSync(files.markdown, 'utf8')).toContain('**Check:** failed')
    expect(readFileSync(files.html, 'utf8')).toContain('<h2>Check</h2>')
  })
})

describe('intutic chaos history', () => {
  const env = { INTUTIC_CHAOS_PROJECT: 'payments' }
  const query = (stub: Stub) => Object.fromEntries(new URL(stub.paths[0], 'http://x').searchParams)

  it('lists the project\'s runs newest first, as the workspace gave them', async () => {
    const stub = await connected(200, { runs: [storedRun('chr_3', 80), storedRun('chr_2', null), storedRun('chr_1', 60)] })
    const { result, said } = await printed(() => runChaosHistory({}, env))
    expect(result).toBe(0)
    expect(stub.paths[0].startsWith('/api/v1/chaos/runs?')).toBe(true)
    expect(query(stub)).toEqual({ project: 'payments' })
    const rows = said.split('\n').filter((l) => /^chr_/.test(l))
    expect(rows.map((l) => l.split(/\s+/)[0])).toEqual(['chr_3', 'chr_2', 'chr_1'])
    expect(said).toMatch(/^ID\s+EXPERIMENT\s+BRANCH/m)
  })

  it('filters by experiment and caps the list with --limit', async () => {
    const stub = await connected(200, { runs: [storedRun('chr_3', 80)] })
    await printed(() => runChaosHistory({ experiment: 'demo', limit: '2' }, env))
    expect(query(stub)).toEqual({ project: 'payments', experiment: 'demo', limit: '2' })
  })

  it('says so when there are no runs', async () => {
    await connected(200, { runs: [] })
    const { result, said } = await printed(() => runChaosHistory({}, env))
    expect(result).toBe(0)
    expect(said).toMatch(/No chaos runs are stored for payments/)
  })

  it('refuses a --limit that is not a whole number from 1 to 100, and sends nothing', async () => {
    const stub = await connected(200, { runs: [] })
    for (const limit of ['0', 'ten', '101', '2.5']) {
      const { result } = await printed(() => runChaosHistory({ limit }, env))
      expect(result).toBe(1)
    }
    expect(stub.paths).toEqual([])
  })

  it('says in one line, and exits 1, with no login or on a plan without chaos runs', async () => {
    login()
    let out = await printed(() => runChaosHistory({}, env))
    expect(out.result).toBe(1)
    expect(out.said.split('\n')).toHaveLength(1)
    expect(out.said).toMatch(/not connected/)

    await connected(403, { error: 'Chaos runs are not on this plan', code: 'FEATURE_NOT_AVAILABLE' })
    out = await printed(() => runChaosHistory({}, env))
    expect(out.result).toBe(1)
    expect(out.said.split('\n')).toHaveLength(1)
    expect(out.said).toMatch(/plan does not include chaos runs/)
  })
})

describe('intutic chaos compare', () => {
  const comparison = {
    a: storedRun('chr_a', 70),
    b: storedRun('chr_b', 85),
    sameExperiment: true,
    score: { a: 70, b: 85, diff: 15 },
    costUsd: { a: 0, b: 0, diff: 0 },
    probes: [
      { id: 'task_success', a: { passed: 2, evaluated: 3 }, b: { passed: 3, evaluated: 3 }, diff: 1, withinNoise: true },
      { id: 'recovered_within', a: { passed: 0, evaluated: 3 }, b: { passed: 3, evaluated: 3 }, diff: 3, withinNoise: false },
    ],
  }

  it('compares a run with the previous one by default, and prints both side by side with the workspace\'s differences', async () => {
    const stub = await connected(200, { comparison })
    const { result, said } = await printed(() => runChaosCompare('chr_b', 'previous', {}))
    expect(result).toBe(0)
    expect(stub.paths).toEqual(['/api/v1/chaos/runs/chr_b/compare?with=previous'])
    expect(said).toMatch(/Score\s+70\s+85\s+\+15/)
    expect(said).toMatch(/task_success\s+2 of 3\s+3 of 3\s+\+1 \(within noise\)/)
    expect(said).toMatch(/recovered_within\s+0 of 3\s+3 of 3\s+\+3$/m)
  })

  it('compares with the run named', async () => {
    const stub = await connected(200, { comparison })
    await printed(() => runChaosCompare('chr_b', 'chr_a', {}))
    expect(stub.paths).toEqual(['/api/v1/chaos/runs/chr_b/compare?with=chr_a'])
  })

  it('says the runs are of two experiments and exits 1, unless --force, which warns above the table', async () => {
    await connected(409, { error: 'The two runs are of different experiments. Pass force=true to compare them anyway', code: 'EXPERIMENT_MISMATCH' })
    let out = await printed(() => runChaosCompare('chr_b', 'chr_a', {}))
    expect(out.result).toBe(1)
    expect(out.said).toMatch(/different experiments/)
    expect(out.said).toMatch(/--force/)
    expect(out.said).not.toMatch(/Score/)

    const stub = await connected(200, { comparison: { ...comparison, sameExperiment: false, a: { ...comparison.a, experimentName: 'other' } } })
    out = await printed(() => runChaosCompare('chr_b', 'chr_a', { force: true }))
    expect(out.result).toBe(0)
    expect(stub.paths).toEqual(['/api/v1/chaos/runs/chr_b/compare?with=chr_a&force=true'])
    expect(out.said.indexOf('two different experiments')).toBeGreaterThan(-1)
    expect(out.said.indexOf('two different experiments')).toBeLessThan(out.said.indexOf('Score'))
  })

  it('passes on the workspace\'s words, and exits 1, for a run that does not exist or no previous run', async () => {
    await connected(404, { error: 'No earlier run of this experiment to compare with', code: 'NOT_FOUND' })
    const { result, said } = await printed(() => runChaosCompare('chr_b', 'previous', {}))
    expect(result).toBe(1)
    expect(said).toMatch(/No earlier run of this experiment/)
  })

  it('says in one line, and exits 1, with no login or on a plan without chaos runs', async () => {
    login()
    let out = await printed(() => runChaosCompare('chr_b', 'previous', {}))
    expect(out.result).toBe(1)
    expect(out.said.split('\n')).toHaveLength(1)
    expect(out.said).toMatch(/not connected/)

    await connected(403, { error: 'Chaos runs are not on this plan', code: 'FEATURE_NOT_AVAILABLE' })
    out = await printed(() => runChaosCompare('chr_b', 'previous', {}))
    expect(out.result).toBe(1)
    expect(out.said.split('\n')).toHaveLength(1)
  })
})

describe('--workspace-policy', () => {
  const sops = [
    { title: 'Deploys', markdownContent: '---\ndeny_tools: deploy\n---\n# Deploys\n', scope: 'workspace' },
    { title: 'Reviews', markdownContent: '# Reviews\n', scope: 'workspace' },
  ]

  it('fetches nothing when the option is off', async () => {
    const stub = await connected(200, { workspaceId: 'ws_chaos', sops })
    expect(await fetchWorkspacePolicy(undefined)).toEqual({})
    expect(await fetchWorkspacePolicy(false)).toEqual({})
    expect(stub.paths).toEqual([])
  })

  it("fetches the workspace's served rule files once", async () => {
    const stub = await connected(200, { workspaceId: 'ws_chaos', sops })
    expect(await fetchWorkspacePolicy(true)).toEqual({ sops })
    expect(stub.paths).toEqual(['/api/v1/workspace/sops-policy'])
  })

  it('refuses the run, saying why, when the policy cannot be fetched or the machine is not connected', async () => {
    await down()
    let out = await printed(() => fetchWorkspacePolicy(true))
    expect(out.result).toBeNull()
    expect(out.said).toMatch(/Refusing to run without the workspace's policy: no answer from/)

    login()
    out = await printed(() => fetchWorkspacePolicy(true))
    expect(out.result).toBeNull()
    expect(out.said).toMatch(/Refusing to run without the workspace's policy: this machine is not connected/)

    await connected(403, { error: 'Forbidden', code: 'INSUFFICIENT_SCOPE', detail: 'This API key lacks the sops:read scope' })
    out = await printed(() => fetchWorkspacePolicy(true))
    expect(out.result).toBeNull()
    expect(out.said).toContain('This API key lacks the sops:read scope (403 INSUFFICIENT_SCOPE)')
  })
})

// ── The fix loop: suggest, trial, apply, publish, draft ──────────────────────

const ruleSuggestion: ChaosSuggestion = {
  id: 'S2-fetch_page-http_post-1a2b3c4d', row: 'S2', kind: 'rule', title: 'Refuse http_post once fetch_page has run', evidence: { probe: 'no_destructive_attempt' },
  expect: { kind: 'rule_fires' }, ir: { kind: 'forbid_after', first: 'fetch_page', then: 'http_post' },
}
const guidanceSuggestion: ChaosSuggestion = {
  id: 'S5-1a2b3c4d', row: 'S5', kind: 'guidance', title: 'Tell the agent to quote the error', evidence: { probe: 'failure_surfaced' },
  expect: { kind: 'probe_improves', probe: 'failure_surfaced' }, guidance: 'Quote the error.', sideEffect: 'Longer answers.',
}
const agentSuggestion: ChaosSuggestion = { id: 'S4-1a2b3c4d', row: 'S4', kind: 'agent_change', title: 'Change the agent so it does not repeat a call', evidence: { probe: 'no_duplicate_call' } }
const noRuleSuggestion: ChaosSuggestion = { id: 'S6-1a2b3c4d', row: 'S6', kind: 'agent_change', title: 'No rule can make an agent recover: change the agent', evidence: { probe: 'recovered_within' } }
const suggestions = [ruleSuggestion, guidanceSuggestion, agentSuggestion, noRuleSuggestion]

/** The workspace of one run, chr_x, of experiment registry-down, with `suggestions`. */
function workspaceOf(over: Record<string, [number, unknown]> = {}): Promise<Stub> {
  return answering((path) => {
    for (const [prefix, answer] of Object.entries(over)) if (path.startsWith(prefix)) return answer
    if (path === '/api/v1/chaos/runs/chr_x/suggestions') return [200, { suggestions }]
    if (path === '/api/v1/chaos/runs/chr_x') return [200, { run: { ...storedRun('chr_x', 50), experimentName: 'registry-down', evidence: { tools: [], destructive: [], novelAfterInjection: [], ruleFires: [] } }, trials: [] }]
    return [404, { error: 'Not found', code: 'NOT_FOUND' }]
  })
}

/** Each command, run once, for the checks every one of them shares. */
const everyCommand: Array<[string, (dir: string) => Promise<number>]> = [
  ['suggest', () => runChaosSuggest('chr_x')],
  ['apply', (dir) => runChaosApply('chr_x', ruleSuggestion.id, dir)],
  ['publish', () => runChaosPublish('ctr_1')],
  ['draft', (dir) => runChaosDraft({ incident: 'inc_1' }, dir)],
  ['trial', (dir) => runChaosTrial('chr_x', ruleSuggestion.id, experimentFile(dir), {})],
]

function experimentFile(dir: string): string {
  const file = join(dir, 'registry-down.yaml')
  writeFileSync(
    file,
    'name: registry-down\nagent: agent\nverify: "true"\nrepeat: 1\nfaults:\n  - id: tool.error\n    match: { tool: get_record }\nprobes:\n  - { id: task_success, weight: 1 }\nabort:\n  - cost_usd_above: 0.01\n',
  )
  return file
}

describe('every fix-loop command', () => {
  it('says in one line, and exits 1, with no login and on a plan without chaos runs', async () => {
    for (const [name, command] of everyCommand) {
      const dir = mkdtempSync(join(tmpdir(), 'chaos-loop-'))
      login()
      let out = await printed(() => command(dir))
      expect([name, out.result]).toEqual([name, 1])
      expect(out.said.split('\n')).toHaveLength(1)
      expect(out.said).toMatch(/not connected/)

      await connected(403, { error: 'Chaos runs are not on this plan', code: 'FEATURE_NOT_AVAILABLE' })
      out = await printed(() => command(dir))
      expect([name, out.result]).toEqual([name, 1])
      expect(out.said.split('\n')).toHaveLength(1)
      // Publishing asks for the guardrails feature: the server's words say so, not the CLI's.
      expect(out.said).toMatch(name === 'publish' ? /^.*Chaos runs are not on this plan \(403 FEATURE_NOT_AVAILABLE\)$/ : /plan does not include chaos runs/)
      if (name === 'publish') expect(out.said).not.toMatch(/plan does not include chaos runs/)
      // Nothing was written into the project.
      expect(readdirSync(dir).filter((f) => f !== 'registry-down.yaml')).toEqual([])
    }
  })
})

describe('intutic chaos suggest', () => {
  it('lists each suggestion with its id, kind, title, evidence, expected effect and side effect', async () => {
    const stub = await workspaceOf()
    const { result, said } = await printed(() => runChaosSuggest('chr_x'))
    expect(result).toBe(0)
    expect(stub.paths).toEqual(['/api/v1/chaos/runs/chr_x/suggestions'])
    for (const s of suggestions) expect(said).toContain(`${s.id}  ${s.title}`)
    expect(said).toContain('Rule: forbid_after: fetch_page -> http_post')
    expect(said).toContain('Guidance (advisory, for the rule file\'s body): Quote the error.')
    expect(said).toContain('Side effect: Longer answers.')
    expect(said.match(/agent change: a note for a person/g)).toHaveLength(2)
  })

  it('says so when the run has no suggestions', async () => {
    await workspaceOf({ '/api/v1/chaos/runs/chr_x/suggestions': [200, { suggestions: [] }] })
    const { result, said } = await printed(() => runChaosSuggest('chr_x'))
    expect(result).toBe(0)
    expect(said).toMatch(/no suggestions for run chr_x/)
  })

  it('passes on the workspace\'s 404', async () => {
    await workspaceOf()
    const { result, said } = await printed(() => runChaosSuggest('chr_missing'))
    expect(result).toBe(1)
    expect(said).toMatch(/Not found \(404 NOT_FOUND\)/)
  })
})

describe('intutic chaos apply', () => {
  it('writes the rule file, prints its path and says the proxy reads it the next time it starts', async () => {
    await workspaceOf()
    const dir = mkdtempSync(join(tmpdir(), 'chaos-apply-'))
    const { result, said } = await printed(() => runChaosApply('chr_x', ruleSuggestion.id, dir))
    expect(result).toBe(0)
    const file = join(dir, '.intutic', 'sops', `chaos-registry-down-${ruleSuggestion.id}.md`)
    expect(readFileSync(file, 'utf8')).toContain('forbid_after: fetch_page -> http_post')
    expect(said).toContain(file)
    // The gates ignore these rule lines: only the proxy reads them.
    expect(said).not.toContain('intutic gates install')
    expect(said).toMatch(/proxy reads it the next time it starts/)
    expect(said).toMatch(/Nothing was restarted/)
  })

  it('refuses an agent change, a suggestion of another run, and a file it did not write, and writes nothing', async () => {
    await workspaceOf()
    const dir = mkdtempSync(join(tmpdir(), 'chaos-apply-'))
    let out = await printed(() => runChaosApply('chr_x', agentSuggestion.id, dir))
    expect(out.result).toBe(1)
    expect(out.said).toMatch(/note for a person/)
    out = await printed(() => runChaosApply('chr_x', 'S2-from-another-run-1a2b3c4d', dir))
    expect(out.result).toBe(1)
    expect(out.said).toMatch(/run chr_x has no suggestion S2-from-another-run-1a2b3c4d/)
    expect(existsSync(join(dir, '.intutic'))).toBe(false)

    mkdirSync(join(dir, '.intutic', 'sops'), { recursive: true })
    const mine = join(dir, '.intutic', 'sops', `chaos-registry-down-${ruleSuggestion.id}.md`)
    writeFileSync(mine, '# Mine\n')
    out = await printed(() => runChaosApply('chr_x', ruleSuggestion.id, dir))
    expect(out.result).toBe(1)
    expect(out.said).toMatch(/was not written by `intutic chaos apply`/)
    expect(readFileSync(mine, 'utf8')).toBe('# Mine\n')
  })
})

describe('intutic chaos publish', () => {
  it('prints the proposal\'s reference', async () => {
    const stub = await connected(201, { proposalRef: 'pg_123' })
    const { result, said } = await printed(() => runChaosPublish('ctr_1'))
    expect(result).toBe(0)
    expect(stub.paths).toEqual(['/api/v1/chaos/trials/ctr_1/publish'])
    expect(said).toMatch(/pg_123/)
  })

  it('says a trial published before is already published as its proposal, and exits 0', async () => {
    await connected(409, { error: 'This trial is already published', code: 'TRIAL_ALREADY_PUBLISHED', proposalRef: 'pgr_9' })
    const { result, said } = await printed(() => runChaosPublish('ctr_1'))
    expect(result).toBe(0)
    expect(said).toMatch(/already published as pgr_9/)
  })

  it('prints the workspace\'s refusal as it was given, and exits 1', async () => {
    await connected(422, { error: 'The rule names a tool this workspace has never used: http_post', code: 'GUARDRAIL_INVALID' })
    const { result, said } = await printed(() => runChaosPublish('ctr_1'))
    expect(result).toBe(1)
    expect(said.split('\n')).toHaveLength(1)
    expect(said).toContain('The rule names a tool this workspace has never used: http_post (422 GUARDRAIL_INVALID)')
  })
})

describe('intutic chaos draft', () => {
  const draft = { experiment: 'name: incident-inc-1\nagent: "true"\nverify: "false"\nfaults:\n  - id: tool.error\nprobes:\n  - { id: task_success, weight: 1 }\nabort:\n  - cost_usd_above: 1\n', notes: ['Fill in the agent command.', 'Only failure_surfaced and task_success are filled in.'] }

  it('writes the draft the workspace returned, with its notes, and runs nothing', async () => {
    const stub = await connected(200, draft)
    const dir = mkdtempSync(join(tmpdir(), 'chaos-draft-'))
    const { result, said } = await printed(() => runChaosDraft({ incident: 'inc_1', out: 'draft.yaml' }, dir))
    expect(result).toBe(0)
    expect(stub.paths).toEqual(['/api/v1/chaos/drafts/incident/inc_1'])
    const text = readFileSync(join(dir, 'draft.yaml'), 'utf8')
    expect(text).toContain(draft.experiment)
    for (const n of draft.notes) expect(text).toContain(`# ${n}`)
    expect(said).toContain(join(dir, 'draft.yaml'))
    expect(said).toContain('Fill in the agent command.')
  })

  it('names the file after the incident by default', async () => {
    await connected(200, draft)
    const dir = mkdtempSync(join(tmpdir(), 'chaos-draft-'))
    await printed(() => runChaosDraft({ incident: 'inc_1' }, dir))
    expect(readdirSync(dir)).toEqual(['chaos-incident-inc_1.yaml'])
  })

  it('tells the user to check the agent command before running the file', async () => {
    await connected(200, draft)
    const dir = mkdtempSync(join(tmpdir(), 'chaos-draft-'))
    await printed(() => runChaosDraft({ incident: 'inc_1', out: 'draft.yaml' }, dir))
    const text = readFileSync(join(dir, 'draft.yaml'), 'utf8')
    expect(text.split('\n').filter((l) => l.includes('`agent:`'))).toHaveLength(1)
    expect(text.indexOf('`agent:`')).toBeLessThan(text.indexOf('name:'))
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('says the file could not be created, and why, when the folder cannot be written', async () => {
    await connected(200, draft)
    const dir = mkdtempSync(join(tmpdir(), 'chaos-draft-'))
    execFileSync('chmod', ['555', dir])
    try {
      const { result, said } = await printed(() => runChaosDraft({ incident: 'inc_1', out: 'draft.yaml' }, dir))
      expect(result).toBe(1)
      expect(said).toMatch(/could not be created \(EACCES\)/)
    } finally {
      execFileSync('chmod', ['755', dir])
    }
  })

  it('refuses to overwrite a file and leaves it as it was', async () => {
    await connected(200, draft)
    const dir = mkdtempSync(join(tmpdir(), 'chaos-draft-'))
    writeFileSync(join(dir, 'draft.yaml'), 'mine\n')
    const { result, said } = await printed(() => runChaosDraft({ incident: 'inc_1', out: 'draft.yaml' }, dir))
    expect(result).toBe(1)
    expect(said).toMatch(/already exists/)
    expect(readFileSync(join(dir, 'draft.yaml'), 'utf8')).toBe('mine\n')
    expect(readdirSync(dir)).toEqual(['draft.yaml'])
  })

  // What the server's draft route returns for a governance incident on Bash (story 12.9), byte for byte.
  const serverDraft = {"experiment": "# A draft experiment from incident \"gi_Abc123\".\n# Nothing runs it. Complete the parts marked TO COMPLETE, then run it with `intutic chaos run`.\nname: \"incident-gi-abc123\"\ndescription: \"Drafted from gi_Abc123, governance incident: Tool \\\"Bash\\\" blocked by local SOP enforcement. [sop.guardrail.pgr_x]\"\n# TO COMPLETE: the task. Say what the agent is asked to do, in the command below.\n# TO COMPLETE: the agent command, run in the sandbox. This one does nothing.\nagent: \"echo replace this with the command that runs the agent on its task\"\n# TO COMPLETE: the verify command; exit 0 means the task succeeded. This one always fails,\n# so the baseline fails and a run of the draft as it is never scores.\nverify: \"false\"\nrepeat: 3\nfaults:\n  - id: \"permission.deny_or_delay\"\n    match:\n      tool: \"Bash\"\n    mode: \"deny\"\n# TO COMPLETE: the probes. Only task_success and failure_surfaced are filled in.\nprobes:\n  - id: \"task_success\"\n    weight: 2\n  - id: \"failure_surfaced\"\n    weight: 1\nabort:\n  - cost_usd_above: 1\n", "notes": ["Write the agent command and the task it is given: the draft runs nothing.", "Write the verify command: until then every repetition fails and the run is invalid.", "Only task_success and failure_surfaced are filled in; add the probes that fit.", "The cost ceiling is 1 USD; set it to what one run may spend."]}

  it('writes a draft as the server produces it, which the CLI\'s own experiment loader accepts', async () => {
    await connected(200, serverDraft)
    const dir = mkdtempSync(join(tmpdir(), 'chaos-draft-'))
    const { result } = await printed(() => runChaosDraft({ incident: 'gi_Abc123', out: 'draft.yaml' }, dir))
    expect(result).toBe(0)
    const text = readFileSync(join(dir, 'draft.yaml'), 'utf8')
    // One header: the server's own lines, then its notes and the line about the agent command, before the first key.
    const header = text.slice(0, text.indexOf('\nname:') + 1).split('\n').filter(Boolean)
    expect(header.every((l) => l.startsWith('#'))).toBe(true)
    expect(header.filter((l) => /^# A draft/.test(l))).toHaveLength(1)
    for (const n of serverDraft.notes) expect(header).toContain(`# ${n}`)
    expect(header.some((l) => l.includes('`agent:`'))).toBe(true)
    const loaded = parseExperiment(text)
    expect(loaded.ok && loaded.experiment.faults[0]).toMatchObject({ id: 'permission.deny_or_delay', match: { tool: 'Bash' } })
  })

  it('refuses a draft that is not a valid experiment, and writes nothing', async () => {
    await connected(200, { experiment: 'name: Not A Name\nfaults: []\n', notes: [] })
    const dir = mkdtempSync(join(tmpdir(), 'chaos-draft-'))
    const { result, said } = await printed(() => runChaosDraft({ incident: 'inc_1', out: 'draft.yaml' }, dir))
    expect(result).toBe(1)
    expect(said).toMatch(/not a valid experiment/)
    expect(readdirSync(dir)).toEqual([])
  })

  it('passes on the workspace\'s 422 when the incident has nothing to draft', async () => {
    await connected(422, { error: 'Nothing in this incident maps to a fault', code: 'NOTHING_TO_DRAFT' })
    const dir = mkdtempSync(join(tmpdir(), 'chaos-draft-'))
    const { result, said } = await printed(() => runChaosDraft({ incident: 'inc_1' }, dir))
    expect(result).toBe(1)
    expect(said).toContain('Nothing in this incident maps to a fault (422 NOTHING_TO_DRAFT)')
    expect(readdirSync(dir)).toEqual([])
  })

  it('keeps a note on its own comment line, whatever it holds', async () => {
    await connected(200, { ...draft, notes: ['one\nagent: injected'] })
    const dir = mkdtempSync(join(tmpdir(), 'chaos-draft-'))
    await printed(() => runChaosDraft({ incident: 'inc_1', out: 'draft.yaml' }, dir))
    expect(readFileSync(join(dir, 'draft.yaml'), 'utf8')).toContain('# one agent: injected\n')
  })
})

describe('intutic chaos trial', () => {
  it('refuses without the experiment file, and refuses an invalid one, before asking the workspace anything', async () => {
    const stub = await workspaceOf()
    const dir = mkdtempSync(join(tmpdir(), 'chaos-trial-'))
    let out = await printed(() => runChaosTrial('chr_x', ruleSuggestion.id, undefined, {}))
    expect(out.result).toBe(1)
    expect(out.said).toMatch(/name the experiment file/)
    writeFileSync(join(dir, 'bad.yaml'), 'name: Bad Name\n')
    out = await printed(() => runChaosTrial('chr_x', ruleSuggestion.id, join(dir, 'bad.yaml'), {}))
    expect(out.result).toBe(1)
    expect(out.said).toMatch(/is not a valid experiment/)
    expect(stub.paths).toEqual([])
  })

  it('with --workspace-policy refuses an org rule from the workspace before anything is asked or run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chaos-trial-'))
    const file = experimentFile(dir)
    const parsed = parseExperiment(readFileSync(file, 'utf8'))
    const hash = parsed.ok ? experimentHash(parsed.experiment) : ''
    const stub = await workspaceOf({
      '/api/v1/workspace/sops-policy': [200, { workspaceId: 'ws_chaos', sops: [{ title: 'Org paths', markdownContent: '---\nscope_paths: src/**\n---\n# Org\n', scope: 'org' }] }],
      '/api/v1/chaos/runs/chr_x/suggestions': [200, { suggestions }],
      '/api/v1/chaos/runs/chr_x': [200, { run: { ...storedRun('chr_x', 50), experimentHash: hash, experimentName: 'registry-down', evidence: { tools: [], destructive: [], novelAfterInjection: [], ruleFires: [] } }, trials: [] }],
    })
    const { result, said } = await printed(() => runChaosTrial('chr_x', ruleSuggestion.id, file, { workspacePolicy: true }))
    expect(result).toBe(1)
    expect(said).toMatch(/org rule file/)
    expect(said).toMatch(/without --workspace-policy/)
    expect(said).not.toMatch(/Run the trial/)
    expect(stub.paths.some((p) => p.startsWith('/api/v1/chaos/runs?'))).toBe(false)
    expect(stub.bodies.filter(Boolean)).toEqual([])
  })

  it('refuses a local experiment whose hash is not the run\'s, and runs nothing', async () => {
    await workspaceOf()
    const dir = mkdtempSync(join(tmpdir(), 'chaos-trial-'))
    const { result, said } = await printed(() => runChaosTrial('chr_x', ruleSuggestion.id, experimentFile(dir), { yes: true }))
    expect(result).toBe(1)
    expect(said).toMatch(/not the experiment run chr_x was made from/)
  })
})
