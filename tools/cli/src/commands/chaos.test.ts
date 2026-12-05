import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A logged-in machine: the workspace login must not reach a chaos sandbox.
// Assembled at runtime so no credential-shaped literal sits in the source.
const LOGIN = ['vk', 'chaos_test_login'].join('_')
vi.mock('../config/store.js', () => ({
  loadCredentials: async () => ({ apiKey: ['vk', 'chaos_test_login'].join('_'), workspaceId: 'ws_chaos' }),
}))

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { askLine, chaosSandboxEnv, confirmRun, writeReports } from './chaos.js'
import { deriveIdentity } from '../lib/graphIdentity.js'
import type { ChaosReport } from '../lib/chaos/runner.js'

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
  function reportIn(dir: string): ChaosReport {
    mkdirSync(join(dir, 'rep-0'))
    const eventsPath = join(dir, 'rep-0', 'events.jsonl')
    writeFileSync(
      eventsPath,
      JSON.stringify({ ts: '2026-12-04T10:00:00.000Z', runId: 'demo-r0', component: 'gate', type: 'tool_call', tool: 'UniqueToolName', ok: true }) + '\n',
    )
    return {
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
      verdict: { kind: 'invalid', reason: 'the task fails without faults' },
      warnings: [],
      malformedEvents: 0,
      reportPath: join(dir, 'report.json'),
    }
  }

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
