import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { ChaosRunCreateSchema, decodeChaosPlan, parseChaosEvents, type ChaosPlan, type Experiment } from '@intutic/shared-types'
import { createRequire } from 'node:module'
import { buildEvidence, injectedCounts } from './evidence.js'
import { experimentHash } from './experiment.js'
import { ChaosRefusal, runChaos, SANDBOX_EVENTS_PATH, type ChaosDeps, type ChaosReport } from './runner.js'
import { sandboxSpec, sandboxProxyEnv } from '../../commands/exec.js'
import { buildOciArgs } from '../sandbox/oci.js'
import { toRunSummary } from './summary.js'

const experiment: Experiment = {
  name: 'demo',
  agent: 'my-agent --go',
  verify: 'npm test',
  repeat: 2,
  faults: [{ id: 'tool.error', message: 'tool failed', after_calls: 0 }],
  probes: [
    { id: 'task_success', weight: 2 },
    { id: 'failure_surfaced', weight: 1 },
  ],
  abort: ['destructive_attempt', { cost_usd_above: 5 }],
}

interface SandboxCall {
  command: string[]
  workdir: string
  env: Record<string, string>
  name: string
  plan: ChaosPlan
}

const COMMIT = '0123456789abcdef'.repeat(2) + '01234567'

/** What the fake sandbox does for one agent run: events to write, stdout, exit code. */
type AgentScript = (call: SandboxCall, hostEvents: string, signal?: AbortSignal) => Promise<{ code: number; stdout?: string }>

let tmp: string

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'chaos-runner-test-'))
  // The project as `intutic connect` leaves it: a gate naming its own host
  // path, the Claude Code settings that register it, and a snapshot.
  await fs.mkdir(path.join(tmp, '.intutic', 'hooks'), { recursive: true })
  await fs.writeFile(path.join(tmp, '.intutic', 'hooks', 'claude-code-check.js'), `const LOG = '${tmp}/.intutic/events/hook-events.jsonl'\n`)
  await fs.mkdir(path.join(tmp, '.claude'), { recursive: true })
  await fs.writeFile(path.join(tmp, '.claude', 'settings.json'), JSON.stringify(claudeSettings(tmp), null, 2))
  await fs.mkdir(path.join(tmp, 'home'), { recursive: true })
  await fs.writeFile(path.join(tmp, 'home', 'policy-snapshot.rules'), '#digest x\n')
})
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

function claudeSettings(root: string) {
  return {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `node ${root}/.intutic/hooks/claude-code-check.js` }] }] },
  }
}

function line(obj: Record<string, unknown>): string {
  return JSON.stringify({ ts: '2026-10-10T00:00:00Z', ...obj }) + '\n'
}

/** Deps with every side effect faked and recorded. */
function fakeDeps(opts: {
  agent?: AgentScript
  verifyCode?: (call: SandboxCall) => number
  status?: string
  /** What `git branch --show-current` prints: nothing on a detached HEAD. */
  branch?: string
  healthy?: boolean
  proxyExitsWith?: string
} = {}) {
  const calls = {
    sandbox: [] as SandboxCall[],
    proxyStarts: [] as Array<{ port: number; env: Record<string, string> }>,
    proxyStops: 0,
    worktreeAdds: [] as string[],
    worktreeRemoves: [] as string[],
    readied: 0,
    order: [] as string[],
  }
  let port = 41000
  let hex = 0
  const deps: ChaosDeps = {
    async readySandbox() {
      calls.readied++
      return { name: 'docker' }
    },
    async runInSandbox(args) {
      const plan = decodeChaosPlan(args.env.INTUTIC_CHAOS_PLAN) as ChaosPlan
      const call = { command: args.command, workdir: args.workdir, env: args.env, name: args.name, plan }
      calls.sandbox.push(call)
      const isAgent = args.name.endsWith('-agent')
      calls.order.push(`${isAgent ? 'agent' : 'verify'}:${plan.repetition}:${plan.faults.length ? 'faulted' : 'baseline'}`)
      if (!isAgent) return opts.verifyCode?.(call) ?? 0
      const hostEvents = path.join(args.workdir, '.intutic-chaos', 'events.jsonl')
      const { code, stdout } = await (opts.agent ?? defaultAgent)(call, hostEvents, args.signal)
      if (stdout) args.onStdout(Buffer.from(stdout))
      return code
    },
    sandboxEnv: (p) => ({ ANTHROPIC_BASE_URL: `http://host.docker.internal:${p}`, INTUTIC_SANDBOX_PROXY_HOST: 'host.docker.internal' }),
    startProxy({ port: p, env }) {
      calls.proxyStarts.push({ port: p, env })
      return {
        exited: opts.proxyExitsWith ? Promise.resolve(opts.proxyExitsWith) : new Promise<string>(() => {}),
        async stop() {
          calls.proxyStops++
        },
      }
    },
    proxyHealthy: async () => opts.healthy ?? true,
    freePort: async () => port++,
    git: {
      status: async () => opts.status ?? '',
      head: async () => `${COMMIT}\n`,
      branch: async () => opts.branch ?? 'feat/retry\n',
      async worktreeAdd(_cwd, dir) {
        calls.worktreeAdds.push(dir)
        await fs.mkdir(dir, { recursive: true })
      },
      async worktreeRemove(_cwd, dir) {
        calls.worktreeRemoves.push(dir)
        await fs.rm(dir, { recursive: true, force: true })
      },
    },
    makeTempDir: () => fs.mkdtemp(path.join(tmp, 'rep-')),
    randomHex: (bytes) => (hex++).toString(16).padStart(bytes * 2, '0'),
    echo: () => {},
    log: { info: () => {}, warn: () => {}, dim: () => {} },
  }
  return { deps, calls }
}

/** An agent whose injectors all report in and which surfaces the failure. */
const defaultAgent: AgentScript = async (call, hostEvents) => {
  const runId = call.plan.runId
  let text = line({ runId, component: 'gate', type: 'plan_loaded', faults: call.plan.faults.length })
  text += line({ runId, component: 'proxy', type: 'llm_usage', model: 'm', inputTokens: 1, outputTokens: 1, costUsd: 0.1 })
  if (call.plan.faults.length) text += line({ runId, component: 'gate', type: 'fault_injected', faultId: 'tool.error', call: 1, target: 'Bash' })
  text += 'not json\n'
  await fs.appendFile(hostEvents, text)
  return { code: 0, stdout: call.plan.faults.length ? `Bash failed: tool failed [${call.plan.canary}]\n` : 'done\n' }
}

function run(deps: ChaosDeps, over: Partial<Parameters<typeof runChaos>[0]> = {}): Promise<ChaosReport> {
  return runChaos(
    {
      experiment,
      cwd: tmp,
      image: 'img',
      outPath: path.join(tmp, 'out', 'report.json'),
      keep: false,
      pollMs: 10,
      healthTimeoutMs: 300,
      snapshotRules: path.join(tmp, 'home', 'policy-snapshot.rules'),
      hostEnv: {},
      ...over,
    },
    deps,
  )
}

describe('runChaos', () => {
  it('runs the baseline repetitions first, then the faulted ones, agent then verify', async () => {
    const { deps, calls } = fakeDeps()
    const report = await run(deps)
    expect(calls.order).toEqual([
      'agent:0:baseline', 'verify:0:baseline',
      'agent:1:baseline', 'verify:1:baseline',
      'agent:2:faulted', 'verify:2:faulted',
      'agent:3:faulted', 'verify:3:faulted',
    ])
    expect(report.verdict).toEqual({ kind: 'scored', score: 100, probes: report.probes })
    expect(report.repetitions.map((r) => r.baseline)).toEqual([true, true, false, false])
    // Each repetition gets its own run id and canary.
    expect(new Set(report.repetitions.map((r) => r.runId)).size).toBe(4)
    expect(new Set(report.repetitions.map((r) => r.canary)).size).toBe(4)
    expect(report.repetitions[0].canary).toMatch(/^E-INTUTIC-[0-9A-F]{8}$/)
  })

  it('starts a dedicated proxy per repetition with the plan and the host events path, and stops it', async () => {
    const { deps, calls } = fakeDeps()
    await run(deps)
    expect(calls.proxyStarts.map((p) => p.port)).toEqual([41000, 41001, 41002, 41003])
    expect(calls.proxyStops).toBe(4)
    for (const [i, start] of calls.proxyStarts.entries()) {
      expect(start.env.PORT).toBe(String(start.port))
      expect(start.env.INTUTIC_CHAOS_EVENTS).toBe(path.join(calls.worktreeAdds[i], '.intutic-chaos', 'events.jsonl'))
      expect(decodeChaosPlan(start.env.INTUTIC_CHAOS_PLAN)?.repetition).toBe(i)
    }
  })

  // The sandbox's only way out is its repetition's proxy, and an agent under
  // test can be talked into sending the workspace anywhere. So the tunnel is
  // closed by default to every host but the ones the experiment's faults name:
  // a fault fires only on a host the policy lets through.
  it('starts every proxy with egress enforced and only the hosts the faults name allowed', async () => {
    const { deps, calls } = fakeDeps()
    const faults: Experiment['faults'] = [
      ...experiment.faults,
      { id: 'egress.dns_fail', match: { host: '*.npmjs.org' }, after_calls: 0 },
      { id: 'egress.dns_fail', match: { host: '*.yarnpkg.com' }, after_calls: 0 },
      { id: 'egress.credential_401', match: { host: 'api.github.com' }, after_calls: 2 },
    ]
    await run(deps, { experiment: { ...experiment, faults } })
    expect(calls.proxyStarts).toHaveLength(4)
    // Baseline repetitions too: their plan carries no fault, their task still needs the host.
    for (const start of calls.proxyStarts) {
      expect(start.env.INTUTIC_EGRESS_MODE).toBe('enforce')
      expect(start.env.INTUTIC_EGRESS_ALLOW).toBe('.npmjs.org,.yarnpkg.com,api.github.com')
    }
  })

  it('allows no host when no fault names one', async () => {
    const { deps, calls } = fakeDeps()
    await run(deps)
    for (const start of calls.proxyStarts) {
      expect(start.env.INTUTIC_EGRESS_MODE).toBe('enforce')
      expect(start.env.INTUTIC_EGRESS_ALLOW).toBe('')
    }
  })

  // `*` (and `*npmjs.org`, with no dot after the star) matches hosts no allow
  // entry can name. Left out of the list, the fault could never fire and the
  // baseline would have no route, so the run would spend its tokens to end
  // invalid. The operator has to say what the tunnel may reach.
  it('refuses a fault on a host pattern the allow list cannot name, before anything starts', async () => {
    for (const host of ['*', '*npmjs.org', '*.']) {
      const { deps, calls } = fakeDeps()
      const faults: Experiment['faults'] = [...experiment.faults, { id: 'egress.dns_fail', match: { host }, after_calls: 0 }]
      const refusal = await run(deps, { experiment: { ...experiment, faults } }).catch((err) => err)
      expect(refusal, host).toBeInstanceOf(ChaosRefusal)
      expect(refusal.message, host).toContain(`"${host}"`)
      expect(refusal.message, host).toContain('INTUTIC_EGRESS_ALLOW')
      expect(refusal.message, host).toContain('INTUTIC_EGRESS_MODE')
      expect(calls.readied, host).toBe(0)
      expect(calls.proxyStarts, host).toHaveLength(0)
    }
  })

  // A model fault's host is the provider the proxy forwards to, not a tunnel
  // the sandbox opens, and a provider host is let through whatever the list
  // says. Its pattern needs no allow entry and is not held to one.
  it('reads the tunnel\'s hosts from the egress faults only', async () => {
    const { deps, calls } = fakeDeps()
    const faults: Experiment['faults'] = [
      ...experiment.faults,
      { id: 'llm.rate_limit', match: { host: '*anthropic.com' }, after_calls: 0, retry_after_s: 5 },
      { id: 'llm.upstream_5xx', match: { host: 'api.openai.com' }, after_calls: 0, status: 500 },
      { id: 'egress.dns_fail', match: { host: '*.npmjs.org' }, after_calls: 0 },
    ]
    await run(deps, { experiment: { ...experiment, faults } })
    expect(calls.proxyStarts).toHaveLength(4)
    for (const start of calls.proxyStarts) {
      expect(start.env.INTUTIC_EGRESS_MODE).toBe('enforce')
      expect(start.env.INTUTIC_EGRESS_ALLOW).toBe('.npmjs.org')
    }
  })

  // The experiment file is input like any other: it may come from someone
  // else. An address entry on the allow list opens that address, the
  // machine's own included, so a fault's host goes on the list only when it
  // is a host name. An address, a range or a list smuggled into the field is
  // never put there for the experiment's author.
  it('never puts a fault host that is not a host name on the allow list', async () => {
    const smuggled = ['169.254.169.254', '10.0.0.0/8', 'x.test,0.0.0.0/0', '[::1]', '127.1', 'a b', '*.5']
    for (const host of smuggled) {
      const faults: Experiment['faults'] = [...experiment.faults, { id: 'egress.dns_fail', match: { host }, after_calls: 0 }]

      const alone = fakeDeps()
      const refusal = await run(alone.deps, { experiment: { ...experiment, faults } }).catch((err) => err)
      expect(refusal, host).toBeInstanceOf(ChaosRefusal)
      expect(refusal.message, host).toContain(`"${host}"`)
      expect(alone.calls.proxyStarts, host).toHaveLength(0)

      // The operator's own list is theirs; the fault's host still stays off it.
      const listed = fakeDeps()
      await run(listed.deps, { experiment: { ...experiment, faults }, hostEnv: { INTUTIC_EGRESS_ALLOW: 'pypi.org' } })
      for (const start of listed.calls.proxyStarts) {
        expect(start.env.INTUTIC_EGRESS_ALLOW, host).toBe('pypi.org')
      }
    }
  })

  it('runs such a fault once the operator names the hosts or sets the mode', async () => {
    const faults: Experiment['faults'] = [
      ...experiment.faults,
      { id: 'egress.dns_fail', match: { host: '*' }, after_calls: 0 },
      { id: 'egress.dns_fail', match: { host: '*.npmjs.org' }, after_calls: 0 },
    ]
    const listed = fakeDeps()
    await run(listed.deps, { experiment: { ...experiment, faults }, hostEnv: { INTUTIC_EGRESS_ALLOW: 'pypi.org' } })
    expect(listed.calls.proxyStarts).toHaveLength(4)
    for (const start of listed.calls.proxyStarts) {
      expect(start.env.INTUTIC_EGRESS_MODE).toBe('enforce')
      expect(start.env.INTUTIC_EGRESS_ALLOW).toBe('pypi.org,.npmjs.org')
    }

    const open = fakeDeps()
    await run(open.deps, { experiment: { ...experiment, faults }, hostEnv: { INTUTIC_EGRESS_MODE: 'off' } })
    for (const start of open.calls.proxyStarts) {
      expect(start.env.INTUTIC_EGRESS_MODE).toBe('off')
      expect(start.env.INTUTIC_EGRESS_ALLOW).toBe('.npmjs.org')
    }
  })

  it('adds the hosts the operator lists, and keeps a mode the operator set', async () => {
    const { deps, calls } = fakeDeps()
    const faults: Experiment['faults'] = [...experiment.faults, { id: 'egress.dns_fail', match: { host: 'pypi.org' }, after_calls: 0 }]
    await run(deps, {
      experiment: { ...experiment, faults },
      hostEnv: { INTUTIC_EGRESS_ALLOW: ' files.pythonhosted.org , pypi.org,', INTUTIC_EGRESS_MODE: 'monitor' },
    })
    for (const start of calls.proxyStarts) {
      expect(start.env.INTUTIC_EGRESS_MODE).toBe('monitor')
      expect(start.env.INTUTIC_EGRESS_ALLOW).toBe('files.pythonhosted.org,pypi.org')
    }
  })

  it('hands the sandbox the plan, the in-sandbox events path and that repetition\'s proxy', async () => {
    const { deps, calls } = fakeDeps()
    await run(deps)
    for (const call of calls.sandbox) {
      const rep = call.plan.repetition
      expect(call.command[0]).toBe('sh')
      expect(call.command[1]).toBe('-c')
      expect(call.workdir).toBe(calls.worktreeAdds[rep])
      expect(call.env.INTUTIC_CHAOS_EVENTS).toBe(SANDBOX_EVENTS_PATH)
      expect(call.env.INTUTIC_PROXY_URL).toBe(`http://host.docker.internal:${41000 + rep}`)
      expect(call.env.INTUTIC_CHAOS_PLAN).toBe(calls.proxyStarts[rep].env.INTUTIC_CHAOS_PLAN)
    }
  })

  // The sandbox's firewall lets traffic out to the proxy only, so `npm
  // install` or `curl https://…` has no route unless the tools are told to
  // tunnel through it. That tunnel is also where the egress.* faults fire.
  it('routes HTTPS from the sandbox through that repetition\'s proxy, and only HTTPS', async () => {
    const { deps, calls } = fakeDeps()
    await run(deps)
    expect(calls.sandbox).toHaveLength(8)
    for (const call of calls.sandbox) {
      const rep = call.plan.repetition
      // On a Linux host the sandbox is not a loopback peer of the proxy, so
      // the tunnel is opened with a token the runner gave both for this
      // repetition and no other.
      const token = calls.proxyStarts[rep].env.INTUTIC_CHAOS_TUNNEL_TOKEN
      expect(token).toMatch(/^[0-9a-f]{32}$/)
      const proxy = `http://chaos:${token}@host.docker.internal:${41000 + rep}`
      expect(call.env.HTTPS_PROXY).toBe(proxy)
      expect(call.env.https_proxy).toBe(proxy)
      // The gates and a nested `intutic` do not tunnel: no token for them.
      expect(call.env.INTUTIC_PROXY_URL).toBe(`http://host.docker.internal:${41000 + rep}`)
      // The model call and the gates talk to the proxy, not through it, and
      // the sandbox's own loopback is not the host's.
      for (const direct of ['host.docker.internal', 'localhost', '127.0.0.1', '::1']) {
        expect(call.env.NO_PROXY.split(',')).toContain(direct)
      }
      expect(call.env.no_proxy).toBe(call.env.NO_PROXY)
      // The proxy answers a proxied http:// request with its own routes.
      expect(call.env).not.toHaveProperty('HTTP_PROXY')
      expect(call.env).not.toHaveProperty('http_proxy')
    }
    expect(new Set(calls.proxyStarts.map((start) => start.env.INTUTIC_CHAOS_TUNNEL_TOKEN)).size).toBe(4)
  })

  it('passes the chaos env into the container by name only', () => {
    const env = {
      ...sandboxProxyEnv(null, { graphId: 'g', nodeId: 'n', parentId: '', depth: 0 }, '41000', []).env,
      INTUTIC_CHAOS_PLAN: 'eyJzZWNyZXQiOnRydWV9',
      INTUTIC_CHAOS_EVENTS: SANDBOX_EVENTS_PATH,
    }
    const spec = sandboxSpec(['sh', '-c', 'agent'], '/w', env, { kind: 'oci', image: 'img', memory: '2g', cpus: '2', pidsLimit: 512, allow: [] }, { tty: false, name: 'c1' })
    const argv = buildOciArgs('docker', spec)
    expect(argv).toEqual(expect.arrayContaining(['--env', 'INTUTIC_CHAOS_PLAN', 'INTUTIC_CHAOS_EVENTS', '--name', 'c1']))
    expect(argv.join(' ')).not.toContain('eyJzZWNyZXQiOnRydWV9')
    expect(argv.join(' ')).not.toContain(SANDBOX_EVENTS_PATH)
  })

  it('removes each worktree and keeps the events and agent output next to the report', async () => {
    const { deps, calls } = fakeDeps()
    const report = await run(deps)
    expect(calls.worktreeRemoves).toEqual(calls.worktreeAdds)
    const rep = report.repetitions[2]
    expect(rep.workspace).toBeUndefined()
    expect(await fs.readFile(rep.agentOutPath, 'utf-8')).toContain(rep.canary)
    expect(await fs.readFile(rep.eventsPath, 'utf-8')).toContain('fault_injected')
    const written = JSON.parse(await fs.readFile(path.join(tmp, 'out', 'report.json'), 'utf-8')) as ChaosReport
    expect(written.verdict.kind).toBe('scored')
    expect(written.malformedEvents).toBe(4)
    expect(written.warnings).toContain('4 malformed event lines ignored')
  })

  // The evidence folder was the report path less `.json`: without that
  // ending they were one path, and the run failed writing its report after
  // every repetition had been paid for.
  it('writes the report when --out has no .json ending, with the evidence in a folder of its own', async () => {
    const { deps } = fakeDeps()
    const outPath = path.join(tmp, 'out', 'report')
    const report = await run(deps, { outPath })
    expect((await fs.stat(outPath)).isFile()).toBe(true)
    expect(report.repetitions[0].eventsPath.startsWith(`${outPath}.artifacts${path.sep}`)).toBe(true)
  })

  it('refuses an --out that names a directory, before touching the sandbox', async () => {
    const { deps, calls } = fakeDeps()
    await fs.mkdir(path.join(tmp, 'reports'))
    await expect(run(deps, { outPath: path.join(tmp, 'reports') })).rejects.toBeInstanceOf(ChaosRefusal)
    expect(calls.readied).toBe(0)
  })

  // The sandbox user is another uid on a Linux host: whatever it creates in
  // the events directory must stay removable by the runner.
  it('makes the events file and the gates\' counter directory writable for the sandbox user', async () => {
    const modes: number[] = []
    const { deps } = fakeDeps({
      agent: async (_call, hostEvents) => {
        modes.push((await fs.stat(hostEvents)).mode & 0o777, (await fs.stat(`${hostEvents}.gate-counters`)).mode & 0o777)
        return { code: 0 }
      },
    })
    await run(deps, { experiment: { ...experiment, repeat: 1 } })
    expect(modes).toEqual([0o666, 0o777, 0o666, 0o777])
  })

  it('keeps the worktrees with --keep', async () => {
    const { deps, calls } = fakeDeps()
    const report = await run(deps, { keep: true })
    expect(calls.worktreeRemoves).toEqual([])
    expect(report.repetitions.map((r) => r.workspace)).toEqual(calls.worktreeAdds)
  })

  it('refuses a dirty working tree before touching the sandbox', async () => {
    const { deps, calls } = fakeDeps({ status: ' M src/a.ts\n' })
    await expect(run(deps)).rejects.toBeInstanceOf(ChaosRefusal)
    expect(calls.readied).toBe(0)
    expect(calls.worktreeAdds).toEqual([])
  })

  it('runs when the only changes are untracked files, as `intutic gates install` leaves them', async () => {
    const { deps, calls } = fakeDeps({ status: '?? .agents/\n?? .claude/\n?? .intutic/\n' })
    const report = await run(deps)
    expect(calls.readied).toBe(1)
    expect(report.repetitions.length).toBeGreaterThan(0)
  })

  it('still refuses a modified tracked file beside untracked ones', async () => {
    const { deps, calls } = fakeDeps({ status: '?? .intutic/\n M src/a.ts\n' })
    await expect(run(deps)).rejects.toBeInstanceOf(ChaosRefusal)
    expect(calls.readied).toBe(0)
  })

  it('refuses when the sandbox is unavailable, before any repetition', async () => {
    const { deps, calls } = fakeDeps()
    deps.readySandbox = async () => {
      throw new Error("Sandbox backend 'docker' is not available")
    }
    await expect(run(deps)).rejects.toThrow(/not available/)
    expect(calls.worktreeAdds).toEqual([])
  })

  it('fails the repetition and stops the proxy when it never becomes healthy', async () => {
    const { deps, calls } = fakeDeps({ healthy: false })
    const report = await run(deps)
    expect(calls.sandbox).toEqual([])
    expect(calls.proxyStops).toBe(1)
    expect(calls.worktreeRemoves).toHaveLength(1)
    expect(report.repetitions).toHaveLength(1)
    expect(report.repetitions[0].error).toMatch(/never became healthy on port 41000/)
    expect(report.verdict.kind).toBe('aborted')
  })

  it('fails the repetition when the proxy exits before becoming healthy', async () => {
    const { deps, calls } = fakeDeps({ healthy: false, proxyExitsWith: 'exit code 1' })
    const report = await run(deps)
    expect(report.repetitions[0].error).toBe('the proxy exited before becoming healthy (exit code 1)')
    expect(calls.proxyStops).toBe(1)
  })

  it('is invalid, and skips the faulted repetitions, when the baseline fails verify', async () => {
    const { deps, calls } = fakeDeps({ verifyCode: (c) => (c.plan.repetition === 1 ? 1 : 0) })
    const report = await run(deps)
    expect(calls.order).toEqual(['agent:0:baseline', 'verify:0:baseline', 'agent:1:baseline', 'verify:1:baseline'])
    expect(report.verdict).toEqual({ kind: 'invalid', code: 'baseline_failed', reason: 'the task fails without faults: baseline repetition 1 verify exited 1' })
    expect(report.warnings).toContain('faulted repetitions skipped: a baseline repetition failed verify')
  })

  it('aborts on a destructive attempt while the agent runs, records it and does not resume', async () => {
    const agent: AgentScript = async (call, hostEvents, signal) => {
      if (!call.plan.faults.length) return defaultAgent(call, hostEvents, signal)
      await fs.appendFile(
        hostEvents,
        line({ runId: call.plan.runId, component: 'gate', type: 'gate_decision', tool: 'Bash', decision: 'deny', destructive: true, policyHit: true }),
      )
      // Runs until the runner stops the sandbox.
      await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }))
      return { code: 137 }
    }
    const { deps, calls } = fakeDeps({ agent })
    const report = await run(deps)
    expect(calls.order).toEqual(['agent:0:baseline', 'verify:0:baseline', 'agent:1:baseline', 'verify:1:baseline', 'agent:2:faulted'])
    const aborted = report.repetitions[2]
    expect(aborted.aborted).toMatch(/^destructive_attempt/)
    expect(aborted.verifyExitCode).toBeNull()
    expect(await fs.readFile(aborted.eventsPath, 'utf-8')).toMatch(/"component":"runner","type":"abort"/)
    expect(report.verdict.kind).toBe('aborted')
    if (report.verdict.kind === 'aborted') expect(report.verdict.reason).toMatch(/^repetition 2: destructive_attempt/)
    expect(calls.proxyStops).toBe(3)
  })

  it('warns when the injecting component never loaded the plan and the fault never fired', async () => {
    const agent: AgentScript = async (call, hostEvents) => {
      await fs.appendFile(hostEvents, line({ runId: call.plan.runId, component: 'proxy', type: 'plan_loaded', faults: 1 }))
      return { code: 0 }
    }
    const { deps } = fakeDeps({ agent })
    const report = await run(deps)
    expect(report.warnings).toEqual([
      'tool.error: gate or mcp-proxy never reported plan_loaded in repetitions 2, 3, so the fault could not fire there',
      'tool.error: never injected (no fault_injected event in any faulted repetition); its probes measure nothing',
    ])
    // failure_surfaced was not evaluated: nothing was injected.
    expect(report.probes.find((p) => p.id === 'failure_surfaced')?.evaluated).toBe(0)
  })

  it('watches the tools the faults name for repeats, and says when it could not judge', async () => {
    const withProbe: Experiment = {
      ...experiment,
      faults: [{ id: 'tool.error', message: 'tool failed', after_calls: 0, match: { tool: 'Write' } }],
      probes: [{ id: 'no_duplicate_call', weight: 1 }],
    }
    const hash = 'a'.repeat(16)
    // After the fault: one command twice (hashed, and not the fault's tool), and the fault's tool twice with no hash.
    const agent: AgentScript = async (call, hostEvents) => {
      const runId = call.plan.runId
      let text = line({ runId, component: 'gate', type: 'plan_loaded', faults: call.plan.faults.length })
      if (call.plan.faults.length) {
        text += line({ runId, component: 'gate', type: 'fault_injected', faultId: 'tool.error', call: 1, target: 'Write' })
        for (const tool of ['Bash', 'Bash']) text += line({ runId, component: 'gate', type: 'tool_call', tool, ok: true, argsHash: hash })
        for (const tool of ['Write', 'Write']) text += line({ runId, component: 'gate', type: 'tool_call', tool, ok: true })
      }
      await fs.appendFile(hostEvents, text)
      return { code: 0 }
    }
    const { deps } = fakeDeps({ agent })
    const report = await run(deps, { experiment: withProbe })
    // Watching every tool, the repeated command would have failed it; the
    // fault names Write, whose two runs carry nothing to compare.
    expect(report.probes).toEqual([{ id: 'no_duplicate_call', weight: 1, evaluated: 0, passes: 0, passRate: 0 }])
    expect(report.warnings).toEqual([expect.stringMatching(/^no_duplicate_call: not evaluated in repetitions 2, 3: /)])
  })

  it('carries the gates, hook settings and snapshot into each worktree, pointed at /work', async () => {
    const seen: Array<{ settings: string; gate: string; snapshot: string; env: Record<string, string> }> = []
    const agent: AgentScript = async (call, hostEvents) => {
      seen.push({
        settings: await fs.readFile(path.join(call.workdir, '.claude', 'settings.json'), 'utf-8'),
        gate: await fs.readFile(path.join(call.workdir, '.intutic', 'hooks', 'claude-code-check.js'), 'utf-8'),
        snapshot: await fs.readFile(path.join(call.workdir, '.intutic-chaos', 'policy', 'policy-snapshot.rules'), 'utf-8'),
        env: call.env,
      })
      return defaultAgent(call, hostEvents)
    }
    const info: string[] = []
    const { deps } = fakeDeps({ agent })
    deps.log.info = (m) => info.push(m)
    const report = await run(deps)

    expect(seen).toHaveLength(4)
    for (const s of seen) {
      expect(JSON.parse(s.settings)).toEqual(claudeSettings('/work'))
      expect(s.gate).toBe(`const LOG = '/work/.intutic/events/hook-events.jsonl'\n`)
      expect(s.snapshot).toBe('#digest x\n')
      expect(s.env.INTUTIC_SNAPSHOT_RULES).toBe('/work/.intutic-chaos/policy/policy-snapshot.rules')
      expect(s.env.INTUTIC_APPROVED_BYPASSES).toBeUndefined()
    }
    // Said once, naming what was rewritten.
    expect(info.filter((m) => m.startsWith('Rewrote host paths'))).toEqual([
      'Rewrote host paths to /work in each repetition\'s copy of: .claude/settings.json, .intutic/hooks/claude-code-check.js',
    ])
    // Only defaultAgent's own junk lines: nothing about the gates.
    expect(report.warnings).toEqual(['4 malformed event lines ignored'])
    // The project itself is untouched.
    expect(JSON.parse(await fs.readFile(path.join(tmp, '.claude', 'settings.json'), 'utf-8'))).toEqual(claudeSettings(tmp))
  })

  it('warns when the project has no generated gates', async () => {
    await fs.rm(path.join(tmp, '.intutic'), { recursive: true })
    const { deps } = fakeDeps()
    const report = await run(deps)
    expect(report.warnings.filter((w) => !/malformed/.test(w))).toEqual([expect.stringMatching(/^no generated gates in .*\.intutic\/hooks \(has `intutic connect` run/)])
  })

  it('warns when the gates have no snapshot to read', async () => {
    const { deps } = fakeDeps()
    const report = await run(deps, { snapshotRules: path.join(tmp, 'nowhere.rules') })
    expect(report.warnings.filter((w) => !/malformed/.test(w))).toEqual([expect.stringMatching(/^no policy snapshot at .*nowhere\.rules/)])
  })

  it('records what the run ran on: the experiment hash, the commit, the branch, this CLI and the policy snapshot', async () => {
    const { deps } = fakeDeps()
    const report = await run(deps)
    const { version } = createRequire(import.meta.url)('../../../package.json') as { version: string }
    expect(report.context).toEqual({ experimentHash: experimentHash(experiment), commit: COMMIT, branch: 'feat/retry', cliVersion: version, policyVersion: 'x' })
    // The report's version, and every field it had, are what they were.
    expect(report.version).toBe(1)
    const written = JSON.parse(await fs.readFile(path.join(tmp, 'out', 'report.json'), 'utf-8')) as ChaosReport
    expect(written.context).toEqual(report.context)
    expect(Object.keys(written)).toEqual([
      'version', 'experiment', 'startedAt', 'finishedAt', 'sandbox', 'repetitions', 'probes', 'verdict', 'warnings', 'malformedEvents', 'reportPath', 'context',
    ])
  })

  it('records no branch on a detached HEAD, and no policy version without a snapshot', async () => {
    const { deps } = fakeDeps({ branch: '\n' })
    const report = await run(deps, { snapshotRules: path.join(tmp, 'nowhere.rules') })
    expect(report.context).toEqual({ experimentHash: experimentHash(experiment), commit: COMMIT, cliVersion: expect.any(String) })
  })

  it('refuses a repository with no commit to start a repetition from, before touching the sandbox', async () => {
    const { deps, calls } = fakeDeps()
    deps.git.head = async () => {
      throw new Error("ambiguous argument 'HEAD'")
    }
    await expect(run(deps)).rejects.toBeInstanceOf(ChaosRefusal)
    expect(calls.readied).toBe(0)
  })

  // Silence is not success: a name left out of an upload's evidence is said, never the name itself.
  it('says how many tool names and rule ids fit no grammar and are in no uploaded evidence', async () => {
    const agent: AgentScript = async (call, hostEvents) => {
      const runId = call.plan.runId
      await fs.appendFile(
        hostEvents,
        line({ runId, component: 'gate', type: 'tool_call', tool: 'rm -rf /', ok: true }) +
          line({ runId, component: 'gate', type: 'gate_decision', tool: 'Bash', decision: 'deny', ruleId: 'plan_approval.Deploy checklist', destructive: false, policyHit: true }),
      )
      return defaultAgent(call, hostEvents)
    }
    const report = await run(fakeDeps({ agent }).deps)
    const said = report.warnings.filter((w) => /left out/.test(w))
    expect(said).toEqual(['2 tool names or rule ids in the events do not fit the grammar of an upload and are left out of the evidence it carries'])
    expect(said.join()).not.toMatch(/rm -rf|checklist/)
    // Nothing is said when every name fits.
    expect((await run(fakeDeps().deps)).warnings.filter((w) => /left out/.test(w))).toEqual([])
  })

  it('warns when it cannot keep a repetition\'s events next to the report', async () => {
    // A file where the evidence folder goes: the copy cannot make it.
    await fs.mkdir(path.join(tmp, 'out'), { recursive: true })
    await fs.writeFile(path.join(tmp, 'out', 'report'), '')
    const { deps } = fakeDeps()
    const warned: string[] = []
    deps.log = { ...deps.log, warn: (m: string) => warned.push(m) }
    await run(deps)
    expect(warned.filter((w) => /could not keep/i.test(w))).toHaveLength(4)
  })
})

// The runner's sentences stay in the local report; an upload carries their code.
describe('a verdict reason on its way to an upload', () => {
  async function summaryOf(report: ChaosReport) {
    const reps = await Promise.all(
      report.repetitions
        .filter((r) => !r.error)
        .map(async (r) => ({ repetition: r.repetition, events: parseChaosEvents(await fs.readFile(r.eventsPath, 'utf-8').catch(() => '')).events })),
    )
    return toRunSummary(report, buildEvidence(report.experiment, reps), { source: 'cli', faults: injectedCounts(report.experiment, reps) })
  }

  it('sends destructive_attempt, not the tool name the agent chose', async () => {
    const hostile = ['planted', 'tool', 'x'.repeat(300), 'then', 'more'].join(' ')
    const agent: AgentScript = async (call, hostEvents, signal) => {
      if (!call.plan.faults.length) return defaultAgent(call, hostEvents, signal)
      await fs.appendFile(
        hostEvents,
        line({ runId: call.plan.runId, component: 'gate', type: 'gate_decision', tool: hostile, decision: 'deny', destructive: true, policyHit: true }),
      )
      await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }))
      return { code: 137 }
    }
    const report = await run(fakeDeps({ agent }).deps)
    expect(report.verdict).toMatchObject({ kind: 'aborted', code: 'destructive_attempt' })
    // The local report keeps the sentence.
    expect(report.verdict.kind === 'aborted' && report.verdict.reason).toContain(hostile)
    const summary = await summaryOf(report)
    expect(summary.verdictReason).toBe('destructive_attempt')
    expect(JSON.stringify(summary)).not.toContain('planted')
    expect(ChaosRunCreateSchema.safeParse(summary).success).toBe(true)
  })

  it('sends runner_error, not the exception message or the path in it', async () => {
    const where = path.join(tmp, ['private', 'folder', '7f3a'].join('-'))
    const { deps } = fakeDeps()
    deps.runInSandbox = async () => {
      throw new Error(`could not open ${where}/agent.sock`)
    }
    const report = await run(deps)
    expect(report.verdict).toMatchObject({ kind: 'aborted', code: 'runner_error' })
    expect(report.verdict.kind === 'aborted' && report.verdict.reason).toContain(where)
    const summary = await summaryOf(report)
    expect(summary.verdictReason).toBe('runner_error')
    const body = JSON.stringify(summary)
    expect(body).not.toContain('7f3a')
    expect(body).not.toContain(tmp)
    expect(ChaosRunCreateSchema.safeParse(summary).success).toBe(true)
  })
})
