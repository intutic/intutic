/**
 * dsh.test.ts
 *
 * Two layers of coverage:
 *   1. `createPreExecuteListener` against a controllable fake `Gate` — event
 *      extraction, the refusal-to-decision mapping, the fail-closed default,
 *      and the waterfall next()-calling on allow. No network, no filesystem,
 *      no real Cordis context needed.
 *   2. One integration test mounting `apply()` on a REAL `@deepseek-ai/cordis`
 *      `Context` and dispatching through its real `waterfall()` — confirming
 *      this plugin's `ctx.on('tools/pre-execute', ...)` registration and
 *      return-shape actually satisfy Cordis's real waterfall mechanics, not
 *      just this test file's assumptions about them. `@deepseek-ai/cordis` is
 *      a devDependency of this package only (see dsh.ts's module doc for why
 *      it is not a runtime dependency of the plugin itself).
 */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { classify } from '../actions.js'
import { IntuticGateRefusal } from '../errors.js'
import { active, Gate, install } from '../gate.js'
import dshPlugin, {
  apply,
  createPreExecuteListener,
  inject,
  PLUGIN_NAME,
  type DshPreToolDecision,
  type DshToolExecution,
} from '../dsh.js'
import { commandsOutsideAllow } from '../shellParse.js'

// dsh declares its `tools/pre-execute` event on Cordis's `Events` interface
// from its own package (`@deepseek-ai/dsh-tools`), which this package does
// not depend on. Declaring the same signature here lets the integration test
// below dispatch through the REAL typed `ctx.waterfall()` — and lets the real
// `Context` be checked against dsh.ts's structural `CordisLikeContext` —
// without casting either side to `never`.
declare module '@deepseek-ai/cordis' {
  interface Events {
    'tools/pre-execute'(
      exec: DshToolExecution,
      next: () => Promise<DshPreToolDecision>,
    ): Promise<DshPreToolDecision>
  }
}

// Same pattern wrapTools.test.ts uses: a Gate whose guard() is fully
// controllable, so these tests exercise the plugin's plumbing rather than
// the four real tiers (already covered by gate.test.ts).
class FakeGate extends Gate {
  calls: Array<{ toolName: string; toolInput: Record<string, unknown> }> = []
  private readonly mode: 'allow' | 'refuse' | 'crash'
  constructor(mode: 'allow' | 'refuse' | 'crash' = 'allow') {
    super({ enforce: true })
    this.mode = mode
  }
  override async guard(toolName: string, toolInput: Record<string, unknown>): Promise<void> {
    this.calls.push({ toolName, toolInput })
    if (this.mode === 'refuse') throw new IntuticGateRefusal('nope', 'SNAPSHOT')
    if (this.mode === 'crash') throw new TypeError('boom')
  }
}

afterEach(() => {
  install(null)
})

describe('dsh plugin shape', () => {
  it('exports name/inject/apply consistently, both named and as the default Plugin object', () => {
    expect(PLUGIN_NAME).toBe('intutic-governance')
    expect(inject).toEqual(['tools'])
    expect(typeof apply).toBe('function')
    expect(dshPlugin).toEqual({ name: PLUGIN_NAME, inject, apply })
  })
})

describe('createPreExecuteListener: allow path', () => {
  it('calls the gate, then calls next() so the waterfall (and dsh built-ins) still run', async () => {
    const gate = new FakeGate('allow')
    const listener = createPreExecuteListener(gate)
    let builtinRan = false
    const decision = await listener({ name: 'read_file', arguments: { path: 'a.txt' } }, async () => {
      builtinRan = true
      return { kind: 'allow' }
    })
    expect(decision).toEqual({ kind: 'allow' })
    expect(builtinRan).toBe(true)
    expect(gate.calls).toEqual([{ toolName: 'read_file', toolInput: { path: 'a.txt' } }])
  })

  it('wraps a non-object arguments value as { args: [value] } so the gate still has something to evaluate', async () => {
    const gate = new FakeGate('allow')
    const listener = createPreExecuteListener(gate)
    await listener({ name: 'weird_tool', arguments: 'a bare string' }, async () => ({ kind: 'allow' }))
    expect(gate.calls).toEqual([{ toolName: 'weird_tool', toolInput: { args: ['a bare string'] } }])
  })

  it("passes a later listener's dsh 0.2 {kind:'cancel'} through unchanged on allow", async () => {
    const listener = createPreExecuteListener(new FakeGate('allow'))
    const decision = await listener({ name: 'bash', arguments: { command: 'ls' } }, async () => ({ kind: 'cancel' }))
    expect(decision).toEqual({ kind: 'cancel' })
  })
})

describe('createPreExecuteListener: apply_patch (dsh 0.3)', () => {
  it('asks the gate about every file the patch names, as dsh reads the patch', async () => {
    const gate = new FakeGate('allow')
    const input = [
      '*** Begin Patch',
      '*** Add File: new.ts  ',
      '+x',
      '\x85*** Delete File: gone.ts',
      '*** Update File: old name.ts\r',
      '*** Move to: deploy/moved.ts',
      '@@',
      '-a',
      '+*** Add File: text, not a file',
      '*** End Patch',
    ].join('\n')
    await createPreExecuteListener(gate)({ name: 'apply_patch', arguments: { input } }, async () => ({ kind: 'allow' }))
    expect(gate.calls.map((c) => c.toolInput.file_path)).toEqual(['new.ts', 'gone.ts', 'old name.ts', 'deploy/moved.ts'])
    expect(gate.calls.every((c) => c.toolName === 'apply_patch' && c.toolInput.content === input)).toBe(true)
  })

  it('asks once, with the call as it came, when no file is named', async () => {
    const gate = new FakeGate('allow')
    await createPreExecuteListener(gate)({ name: 'apply_patch', arguments: { input: 'nothing' } }, async () => ({ kind: 'allow' }))
    expect(gate.calls).toEqual([{ toolName: 'apply_patch', toolInput: { input: 'nothing' } }])
  })
})

describe('createPreExecuteListener: run_code (dsh 0.3)', () => {
  it("gives the program to the gate as the call's command", async () => {
    const gate = new FakeGate('allow')
    await createPreExecuteListener(gate)({ name: 'run_code', arguments: { code: 'inspect(1)', description: 'x' } }, async () => ({ kind: 'allow' }))
    expect(gate.calls[0]).toEqual({ toolName: 'run_code', toolInput: { code: 'inspect(1)', description: 'x', command: 'inspect(1)' } })
  })

  it('asks about the program as a shell call too, which command lists and actions are read from', async () => {
    const gate = new FakeGate('allow')
    const code = "const c = await import('node:child_process')\nc.execSync('npm publish')"
    await createPreExecuteListener(gate)({ name: 'run_code', arguments: { code } }, async () => ({ kind: 'allow' }))
    expect(gate.calls.map((c) => c.toolName)).toEqual(['run_code', 'bash'])
    const { toolInput } = gate.calls[1]!
    expect(commandsOutsideAllow(String(toolInput.command), ['git status', 'ls *'])).not.toEqual([])
    expect(commandsOutsideAllow(String(toolInput.command), ['node *'])).toEqual([])
    expect(classify('bash', toolInput)).toContain('action:publish')
  })
})

describe('createPreExecuteListener: deny path', () => {
  it('returns {kind:"deny", reason} on IntuticGateRefusal, and never calls next()', async () => {
    const gate = new FakeGate('refuse')
    const listener = createPreExecuteListener(gate)
    let builtinRan = false
    const decision = await listener({ name: 'bash', arguments: { command: 'rm -rf /' } }, async () => {
      builtinRan = true
      return { kind: 'allow' }
    })
    expect(decision).toEqual({ kind: 'deny', reason: '[Intutic Governance] BLOCKED: nope' })
    expect(builtinRan).toBe(false)
  })
})

describe('createPreExecuteListener: fail-closed on an unexpected crash', () => {
  it('denies (never throws out of the waterfall) when the gate throws something other than IntuticGateRefusal', async () => {
    const gate = new FakeGate('crash')
    const listener = createPreExecuteListener(gate)
    const decision = await listener({ name: 'write', arguments: {} }, async () => ({ kind: 'allow' }))
    expect(decision).toEqual({
      kind: 'deny',
      reason: '[Intutic Governance] BLOCKED: gate crashed (boom) — failing closed rather than allowing an unevaluated call.',
    })
  })
})

describe('apply(): real Cordis Context integration', () => {
  it('registers a tools/pre-execute listener that a real ctx.waterfall() dispatch reaches, and installs the gate process-wide', async () => {
    const ctx = new Context()
    // enforce:false short-circuits Gate.guard() to an immediate allow (see
    // gate.ts's guard()) without touching the filesystem or network — this
    // test is about the Cordis wiring, not the four tiers' own behaviour.
    apply(ctx, { enforce: false })
    expect(active()).not.toBeNull()

    let builtinRan = false
    const exec: DshToolExecution = { name: 'read_file', arguments: { path: 'a.txt' } }
    const decision: DshPreToolDecision = await ctx.waterfall('tools/pre-execute', exec, async () => {
      builtinRan = true
      return { kind: 'allow' }
    })
    expect(decision).toEqual({ kind: 'allow' })
    expect(builtinRan).toBe(true)
  })
})
