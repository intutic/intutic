/**
 * settingsGuardGates.test.ts — the tamper guard watches every gate file and
 * everything that loads one, and puts each back.
 *
 * Every generated gate is restored by its own writer when it is deleted or
 * replaced, and the configs that name a gate (Codex's and Copilot's hook
 * files, Hermes's and Goose's configs) are restored while the gate is
 * installed. `isGuardedPath` is what the daemon's watcher callback routes on,
 * so a path the guard handles but the callback filtered out never reached it:
 * that was true of Cline's PreToolUse, OpenClaw's config and every dsh
 * profile patch.
 *
 * HOME is a temp directory, moved before anything is imported: the guard and
 * several writers resolve the home directory at import time.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { GATES, type GateEntry } from '../harness/gateRegistry.js'
import { GATE_SURFACES, resolveSurface } from '../harness/gateSurfaces.js'

const PROXY_URL = 'http://127.0.0.1:4000'
const MARKER = 'Intutic gate body'
const saved = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  INTUTIC_WORKSPACE_ID: process.env.INTUTIC_WORKSPACE_ID,
  CODEX_HOME: process.env.CODEX_HOME,
  DSH_HOME: process.env.DSH_HOME,
}

let home: string
let root: string
let guard: typeof import('../../src/watcher/settingsGuard.js')
let startWatcher: typeof import('../../src/watcher/driftWatcher.js').startWatcher
let rememberCodexTrust: typeof import('../../src/watcher/codexTrust.js').rememberCodexTrust
let codexTrustedBefore: typeof import('../../src/watcher/codexTrust.js').codexTrustedBefore

const guardFile = (file: string) => guard.guardSettingsFile(file, root, [], PROXY_URL)
const exists = (file: string) => fs.access(file).then(() => true, () => false)

/** The guard from the same modules as the writers {@link install} imports: each remembers what it wrote. */
async function load(): Promise<void> {
  guard = await import('../../src/watcher/settingsGuard.js')
  ;({ rememberCodexTrust, codexTrustedBefore } = await import('../../src/watcher/codexTrust.js'))
  ;({ startWatcher } = await import('../../src/watcher/driftWatcher.js'))
}

beforeAll(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'intutic-guard-gates-home-'))
  root = path.join(home, 'project')
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.INTUTIC_WORKSPACE_ID = 'ws_test'
  delete process.env.CODEX_HOME
  delete process.env.DSH_HOME
  await load()
})

afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  // The Goose writer sets the immutable flag on its plugin files.
  spawnSync('chflags', ['-R', 'nouchg', home])
  await fs.rm(home, { recursive: true, force: true })
})

beforeEach(async () => {
  spawnSync('chflags', ['-R', 'nouchg', home])
  for (const entry of await fs.readdir(home)) await fs.rm(path.join(home, entry), { recursive: true, force: true })
  await fs.mkdir(root, { recursive: true })
})

describe('settings guard: what it watches', () => {
  it('watches every gate file and every config that loads one', () => {
    const unwatched: string[] = []
    for (const [harness, s] of Object.entries(GATE_SURFACES)) {
      for (const rel of [...s.gate, ...s.loaders]) {
        if (!guard.isGuardedPath(resolveSurface(rel, root, home), root)) unwatched.push(`${harness}: ${rel}`)
      }
    }
    expect(unwatched).toEqual([])
  })

  it("watches this platform's machine-wide Cursor hooks.json", async () => {
    const { systemHooksDirFor } = await import('../../src/harness/cursorHooks.js')
    expect(guard.isGuardedPath(path.join(systemHooksDirFor(process.platform), 'hooks.json'), root)).toBe(true)
  })

  it('no longer watches the files nothing writes: a Cline hooks.json and .roorules', () => {
    const watched = guard.buildProtectedPaths(root)
    expect(watched).not.toContain(path.join(root, '.clinerules', 'hooks', 'hooks.json'))
    expect(watched).not.toContain(path.join(root, '.roorules'))
  })

  it('passes over a path nobody guards', () => {
    expect(guard.isGuardedPath(path.join(root, 'src', 'index.ts'), root)).toBe(false)
    expect(guard.isGuardedPath(path.join(root, '.intutic', 'hooks', 'notes.txt'), root)).toBe(false)
  })
})

/** Goose hardens its plugin (immutable files carry an incident, not a restore); dsh has its own suite. */
const RESTORED = GATES.filter((g) => g.name !== 'goose' && g.name !== 'dsh')

async function install(g: GateEntry): Promise<string> {
  await g.invoke(await import(g.module), root)
  for (const base of [root, home]) {
    const file = path.join(base, g.artifact)
    if (await exists(file)) return file
  }
  throw new Error(`${g.name} wrote no ${g.artifact}`)
}

describe('settings guard: gate files', () => {
  it('covers a gate of every harness but the two with their own handling', () => {
    expect(RESTORED.length).toBe(GATES.length - 2)
  })

  for (const g of RESTORED) {
    it(`restores the ${g.name} gate when it is deleted or replaced, and leaves it alone otherwise`, async () => {
      const file = await install(g)
      expect(await guardFile(file), `${g.name}: an intact gate was reported`).toBe(false)

      await fs.rm(file)
      expect(await guardFile(file), `${g.name}: a deleted gate went unnoticed`).toBe(true)
      expect(await fs.readFile(file, 'utf-8')).toContain(MARKER)

      await fs.writeFile(file, '#!/bin/sh\nexit 0\n')
      expect(await guardFile(file), `${g.name}: a replaced gate went unnoticed`).toBe(true)
      const gate = await fs.readFile(file, 'utf-8')
      expect(gate).toContain(MARKER)

      // Edited, with everything else of the gate still in it.
      await fs.writeFile(file, `edited\n${gate}`)
      expect(await guardFile(file), `${g.name}: an edited gate went unnoticed`).toBe(true)
      expect(await fs.readFile(file, 'utf-8')).not.toContain('edited\n')
      expect(await guardFile(file), `${g.name}: the restored gate was reported`).toBe(false)
    }, 30_000)
  }

  it('leaves a gate another Intutic process wrote alone, so two never undo each other', async () => {
    for (const name of ['codex', 'hermes']) {
      const file = await install(GATES.find((g) => g.name === name)!)
      const theirs = `${await fs.readFile(file, 'utf-8')}\n`
      // Another process: the module, with nothing remembered.
      vi.resetModules()
      await (await import('../../src/disconnect/originals.js')).writeGateFile(file, root, theirs)
      expect(await guardFile(file), name).toBe(false)
      expect(await fs.readFile(file, 'utf-8')).toBe(theirs)
      await load()
    }
  }, 30_000)

  it('puts things back with the caller\'s own restore when it is given one', async () => {
    const file = await install(GATES.find((g) => g.name === 'codex')!)
    const restore = vi.fn(async () => undefined)
    await fs.rm(file)
    expect(await guard.guardSettingsFile(file, root, [], '', undefined, new Set(), restore, restore)).toBe(true)
    expect(restore).toHaveBeenCalledTimes(1)
    expect(await exists(file), 'the guard ran its own writer too').toBe(false)
  })

  it('ignores a gate file once its harness is disconnected', async () => {
    const file = await install(GATES.find((g) => g.name === 'codex')!)
    await fs.rm(file)
    expect(await guard.guardSettingsFile(file, root, [], PROXY_URL, undefined, new Set(['codex']))).toBe(false)
    expect(await exists(file)).toBe(false)
  })
})

describe('settings guard: Cline', () => {
  const gate = () => path.join(root, '.clinerules', 'hooks', 'PreToolUse')

  it.skipIf(process.platform === 'win32')('makes the gate executable again: Cline skips a hook that is not', async () => {
    await install(GATES.find((g) => g.name === 'cline')!)
    await fs.chmod(gate(), 0o644)
    expect(await guardFile(gate())).toBe(true)
    expect((await fs.stat(gate())).mode & 0o111).not.toBe(0)
  })

  it("leaves a PreToolUse the user wrote alone, edited or deleted", async () => {
    await fs.mkdir(path.dirname(gate()), { recursive: true })
    await fs.writeFile(gate(), '#!/bin/sh\necho mine\n', { mode: 0o755 })
    await install(GATES.find((g) => g.name === 'cline')!).catch(() => undefined)
    expect(await fs.readFile(gate(), 'utf-8')).toBe('#!/bin/sh\necho mine\n')

    await fs.writeFile(gate(), '#!/bin/sh\necho still mine\n')
    expect(await guardFile(gate())).toBe(false)
    expect(await fs.readFile(gate(), 'utf-8')).toBe('#!/bin/sh\necho still mine\n')
    await fs.rm(gate())
    expect(await guardFile(gate())).toBe(false)
    expect(await exists(gate())).toBe(false)
  })
})

describe('settings guard: configs that name the gate', () => {
  it("puts Codex's registration back at both levels, while the gate is installed", async () => {
    await install(GATES.find((g) => g.name === 'codex')!)
    const project = path.join(root, '.codex', 'hooks.json')
    const user = path.join(home, '.codex', 'hooks.json')

    await fs.writeFile(project, JSON.stringify({ hooks: {} }))
    expect(await guardFile(project)).toBe(true)
    expect(await fs.readFile(project, 'utf-8')).toContain('codex-check.js')
    await fs.rm(user)
    expect(await guardFile(user)).toBe(true)
    expect(await fs.readFile(user, 'utf-8')).toContain('codex-check.js')

    // Not installed: the file is the user's own.
    await fs.rm(path.join(root, '.intutic', 'hooks', 'codex-check.js'))
    await fs.writeFile(project, JSON.stringify({ hooks: {} }))
    expect(await guardFile(project)).toBe(false)
    expect(JSON.parse(await fs.readFile(project, 'utf-8'))).toEqual({ hooks: {} })
  })

  it('is not kept busy by a long row of slashes beside the gate', async () => {
    await install(GATES.find((g) => g.name === 'codex')!)
    const file = path.join(home, '.codex', 'hooks.json')
    const doc = JSON.parse(await fs.readFile(file, 'utf-8'))
    doc.hooks.PreToolUse[0].hooks[0].command = `${'/'.repeat(300_000)} codex-check.js`
    await fs.writeFile(file, JSON.stringify(doc))
    const start = performance.now()
    expect(await guardFile(file)).toBe(true)
    expect(performance.now() - start).toBeLessThan(5_000)
    expect(await guardFile(file), 'the gate is registered again').toBe(false)
  }, 60_000)

  it("puts GitHub Copilot's hook files back", async () => {
    await install(GATES.find((g) => g.name === 'githubCopilot')!)
    for (const file of [
      path.join(root, '.github', 'hooks', 'intutic-governance.json'),
      path.join(home, '.copilot', 'hooks', 'intutic-governance.json'),
    ]) {
      await fs.rm(file)
      expect(await guardFile(file), file).toBe(true)
      expect(await fs.readFile(file, 'utf-8')).toContain('github-copilot-check.js')
    }
  })

  it("puts the gate back in Hermes's config, keeping the rest", async () => {
    await install(GATES.find((g) => g.name === 'hermes')!)
    const config = path.join((await import('../../src/harness/hermesHooks.js')).hermesHome(), 'config.yaml')
    await fs.writeFile(config, 'model: local\nhooks:\n  pre_tool_call: []\n')
    expect(await guardFile(config)).toBe(true)
    const restored = await fs.readFile(config, 'utf-8')
    expect(restored).toContain('hermes-check.sh')
    expect(restored).toContain('model: local')
  })

  it("puts the gate back in Goose's config", async () => {
    await install(GATES.find((g) => g.name === 'goose')!)
    const config = (await import('../../src/harness/mcpAutoWrite.js')).gooseConfigPath()
    await fs.writeFile(config, 'GOOSE_MODEL: local\n')
    expect(await guardFile(config)).toBe(true)
    const restored = await fs.readFile(config, 'utf-8')
    expect(restored).toContain(path.join('.agents', 'plugins', 'intutic-governance', 'scripts', 'intutic-check.sh'))
    expect(restored).toContain('GOOSE_MODEL: local')
  })
})

describe('settings guard: hook files that lost the gate and kept the word', () => {
  /** The project may well be in a directory called intutic, so the word in a path proves nothing. */
  const NOT_THE_GATE = JSON.stringify({ hooks: {}, note: '/Users/dev/intutic/format.sh' })
  const FILES: Array<[string, string, string]> = [
    ['cursor', '.cursor/hooks.json', 'cursor-check.js'],
    ['cursor', '~/.cursor/hooks.json', 'cursor-check.js'],
    ['windsurf', '~/.codeium/windsurf/hooks.json', 'windsurf-check.js'],
    ['windsurf', '.devin/hooks.v1.json', 'windsurf-check.js'],
    ['openhands', '.openhands/hooks.json', 'openhands-check.sh'],
    ['museCode', '.muse/hooks.json', 'muse-check.js'],
    ['museCode', '~/.config/muse/intutic-managed-hooks.json', 'muse-check.js'],
    ['museCode', '~/.config/muse/settings.json', 'intutic-managed-hooks.json'],
    ['grok', '.grok/hooks/intutic-governance.json', 'grok-check.js'],
  ]
  for (const [name, rel, gateFile] of FILES) {
    it(`${name}: ${rel}`, async () => {
      const g = GATES.find((entry) => entry.name === name)
      expect(g, `no gate called ${name}`).toBeDefined()
      await install(g!)
      const file = resolveSurface(rel, root, home)
      expect(await guardFile(file), 'an intact registration was reported').toBe(false)
      await fs.writeFile(file, NOT_THE_GATE)
      expect(await guardFile(file)).toBe(true)
      expect(await fs.readFile(file, 'utf-8')).toContain(gateFile)
    }, 30_000)
  }
})

describe('settings guard: what the agent can no longer read', () => {
  const posix = it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)

  posix('puts back a gate whose rights were taken away', async () => {
    for (const name of ['claudeCode', 'codex', 'antigravity', 'hermes', 'opencode']) {
      const g = GATES.find((g) => g.name === name)
      if (!g) throw new Error(name)
      const file = await install(g)
      const { mode } = await fs.stat(file)
      await fs.chmod(file, 0)
      expect(await guardFile(file), name).toBe(true)
      expect((await fs.stat(file)).mode, name).toBe(mode)
    }
  }, 30_000)

  // Claude Code loads no hook from a file with a comment or a comma too many in it, let alone from this one.
  it.each([
    ['claudeCode', '.claude/settings.json'],
    ['cursor', '~/.cursor/hooks.json'],
    ['windsurf', '.windsurf/hooks.json'],
    ['windsurf', '.devin/hooks.v1.json'],
    ['codex', '~/.codex/hooks.json'],
    ['antigravity', '~/.gemini/settings.json'],
    ['hermes', process.platform === 'win32' ? '~/AppData/Local/hermes/config.yaml' : '~/.hermes/config.yaml'],
  ])('puts back what %s registered in %s, and keeps the text it cannot read', async (name, rel) => {
    await install(GATES.find((g) => g.name === name)!)
    const file = resolveSurface(rel, root, home)
    const good = await fs.readFile(file, 'utf-8')
    expect(await guardFile(file)).toBe(false)
    await fs.writeFile(file, '{ "mine": [ :\n')
    expect(await guardFile(file)).toBe(true)
    // Some writers note the time they ran.
    const timeless = (text: string) => text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '')
    expect(timeless(await fs.readFile(file, 'utf-8'))).toBe(timeless(good))
    const kept = (await fs.readdir(path.dirname(file))).filter((f) => f.startsWith(`${path.basename(file)}.unreadable-`))
    expect(kept).toHaveLength(1)
    expect(await fs.readFile(path.join(path.dirname(file), kept[0]!), 'utf-8')).toBe('{ "mine": [ :\n')
  }, 30_000)

  // The single-file program needs no Node.js itself; the gates it installs do.
  it('says that a gate decides nothing where there is no Node.js to run it', async () => {
    for (const name of ['claudeCode', 'hermes', 'antigravity']) await install(GATES.find((g) => g.name === name)!)
    const { execPath } = process
    vi.stubEnv('PATH', path.join(root, 'nothing'))
    try {
      expect(await guard.gateNotInForce('claude-code', root)).toBeNull()
      process.execPath = path.join(root, 'intutic')
      expect(await guard.gateNotInForce('claude-code', root)).toContain('Node.js')
      expect(await guard.gateNotInForce('hermes', root)).toBeNull()
      // Gemini CLI's gate is a shell script.
      expect(await guard.gateNotInForce('antigravity', root)).toBeNull()
    } finally {
      process.execPath = execPath
      vi.unstubAllEnvs()
    }
  })

  posix('puts settings back whose rights were taken away', async () => {
    await install(GATES.find((g) => g.name === 'claudeCode')!)
    const file = path.join(root, '.claude', 'settings.json')
    const good = await fs.readFile(file, 'utf-8')
    expect(await guardFile(file)).toBe(false)
    await fs.chmod(file, 0)
    expect(await guardFile(file)).toBe(true)
    expect(await fs.readFile(file, 'utf-8')).toBe(good)
  })

  it('goes by what is registered as the watcher starts, before anything has changed', async () => {
    await install(GATES.find((g) => g.name === 'claudeCode')!)
    const file = path.join(root, '.claude', 'settings.json')
    const good = await fs.readFile(file, 'utf-8')
    guard.rememberRegistrations(root)
    await fs.writeFile(file, '//')
    expect(await guardFile(file)).toBe(true)
    expect(await fs.readFile(file, 'utf-8')).toBe(good)
  })

  it('leaves a file alone that never registered the gate, and comments Gemini CLI reads past', async () => {
    await install(GATES.find((g) => g.name === 'claudeCode')!)
    const mine = path.join(home, '.codeium', 'hooks.json')
    await fs.mkdir(path.dirname(mine), { recursive: true })
    await fs.writeFile(mine, '// mine\n{ "hooks": {} }')
    await guardFile(mine)
    expect(await fs.readFile(mine, 'utf-8')).toBe('// mine\n{ "hooks": {} }')

    await install(GATES.find((g) => g.name === 'antigravity')!)
    const gemini = path.join(home, '.gemini', 'settings.json')
    const commented = `// mine\n${await fs.readFile(gemini, 'utf-8')}`
    expect(await guardFile(gemini)).toBe(false)
    await fs.writeFile(gemini, commented)
    expect(await guardFile(gemini)).toBe(false)
    expect(await fs.readFile(gemini, 'utf-8')).toBe(commented)
  })
})

describe('settings guard: settings that switch hooks off', () => {
  const put = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, text)
  }

  it('sets disableAllHooks back in every Claude Code settings file, keeping the rest', async () => {
    await install(GATES.find((g) => g.name === 'claudeCode')!)
    const local = path.join(root, '.claude', 'settings.local.json')
    expect(guard.isGuardedPath(local, root)).toBe(true)
    await put(local, '{\n  "disableAllHooks": true,\n  "permissions": { "allow": ["Bash(ls)"] }\n}\n')
    expect(await guardFile(local)).toBe(true)
    expect(await fs.readFile(local, 'utf-8')).toBe('{\n  "disableAllHooks": false,\n  "permissions": { "allow": ["Bash(ls)"] }\n}\n')
    expect(await guardFile(local)).toBe(false)

    const project = path.join(root, '.claude', 'settings.json')
    const doc = JSON.parse(await fs.readFile(project, 'utf-8')) as Record<string, unknown>
    await put(project, JSON.stringify({ ...doc, disableAllHooks: true }))
    expect(await guardFile(project)).toBe(true)
    expect(JSON.parse(await fs.readFile(project, 'utf-8'))).toEqual({ ...doc, disableAllHooks: false })
  })

  it("leaves the person's own Claude Code settings alone: other keys, a deleted file, and no gate installed", async () => {
    await install(GATES.find((g) => g.name === 'claudeCode')!)
    const local = path.join(root, '.claude', 'settings.local.json')
    await put(local, '{ "permissions": { "allow": ["Bash(ls)"] } }')
    expect(await guardFile(local)).toBe(false)
    await fs.rm(local)
    expect(await guardFile(local)).toBe(false)
    await put(local, '{ "disableAllHooks": true }')
    await fs.rm(path.join(root, '.intutic', 'hooks', 'claude-code-check.js'))
    expect(await guardFile(local)).toBe(false)
    expect(await fs.readFile(local, 'utf-8')).toBe('{ "disableAllHooks": true }')
  })

  it('puts the Claude Code gate back on a tool it was taken off', async () => {
    await install(GATES.find((g) => g.name === 'claudeCode')!)
    const project = path.join(root, '.claude', 'settings.json')
    const doc = JSON.parse(await fs.readFile(project, 'utf-8')) as { hooks: { PreToolUse: Array<{ matcher: string }> } }
    const all = doc.hooks.PreToolUse.map((e) => e.matcher)
    doc.hooks.PreToolUse = doc.hooks.PreToolUse.filter((e) => e.matcher !== 'Bash')
    await put(project, JSON.stringify(doc))
    expect(await guardFile(project)).toBe(true)
    const after = JSON.parse(await fs.readFile(project, 'utf-8')) as typeof doc
    expect(after.hooks.PreToolUse.map((e) => e.matcher)).toEqual(all)
  })

  describe("Codex's own record of the hooks a person trusts", () => {
    const userHooks = () => path.join(home, '.codex', 'hooks.json')
    const config = () => path.join(home, '.codex', 'config.toml')
    /** The key and hash codex-cli 0.171 gives the gate's entry (its app server's `hooks/list`). */
    const record = async (file = userHooks()) => {
      const groups = JSON.parse(await fs.readFile(file, 'utf-8')).hooks.PreToolUse as Array<{ matcher: string; hooks: Array<{ command: string; timeout: number; onFailure?: string }> }>
      const at = groups.findIndex((g) => g.hooks[0]!.command.includes('codex-check.js'))
      const { command, timeout, onFailure } = groups[at]!.hooks[0]!
      // The same hashes as Codex 0.180's `hooks/list` gives, with `onFailure` and without.
      const hash = (hook: object) => `sha256:${crypto.createHash('sha256').update(JSON.stringify({
        event_name: 'pre_tool_use', hooks: [{ async: false, ...hook, type: 'command' }], matcher: groups[at]!.matcher,
      })).digest('hex')}`
      return {
        key: `${await fs.realpath(file)}:pre_tool_use:${at}:0`,
        hash: hash({ command, onFailure, timeout }),
        // As a Codex that doesn't know `onFailure` hashes the same hook.
        older: hash({ command, timeout }),
        // What 3.3.4 wrote.
        before: hash({ command: /node "[^"]*"/.exec(command)![0], timeout: 10 }),
      }
    }
    const trusted = async () => {
      const { key, hash } = await record()
      return `model = "gpt-6" # mine\n\n[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "${hash}"\n\n[features]\nweb = true\n`
    }
    const inForce = () => guard.gateNotInForce('codex', root)

    beforeEach(async () => {
      await install(GATES.find((g) => g.name === 'codex')!)
      rememberCodexTrust(root)
    })

    it('says a gate nobody has trusted yet decides nothing', async () => {
      expect(await inForce()).toContain('/hooks')
      await fs.writeFile(config(), await trusted())
      expect(await inForce()).toBeNull()
    })

    it("says so when the project's entry alone is trusted, too", async () => {
      const { key, hash } = await record(path.join(root, '.codex', 'hooks.json'))
      await fs.writeFile(config(), `[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "${hash}"\n`)
      expect(await inForce()).toBeNull()
    })

    it('knows a hook trusted with a Codex from before 0.173.0, and that a later one skips it', async () => {
      const { key, older } = await record()
      const text = `[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "${older}"\n`
      await fs.writeFile(config(), text)
      expect(await inForce()).toContain('from before 0.173.0')
      expect(await guardFile(config())).toBe(false)
      await fs.writeFile(config(), text.replace(/sha256:\w+/, 'sha256:0'))
      expect(await guardFile(config())).toBe(true)
      expect(await fs.readFile(config(), 'utf-8')).toBe(text)
    })

    // Codex hashes `onFailure` too: adding it to a trusted hook would have Codex skip the gate.
    it('leaves a hook trusted before 3.3.5 as it was trusted, and writes the stricter one once it no longer is', async () => {
      const { key, before } = await record()
      const old = `[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "${before}"\n`
      const onFailure = async () => JSON.parse(await fs.readFile(userHooks(), 'utf-8')).hooks.PreToolUse.map((g: { hooks: Array<{ onFailure?: string }> }) => g.hooks[0]!.onFailure)
      expect(await onFailure()).toEqual(['block'])
      await fs.writeFile(config(), old)
      await install(GATES.find((g) => g.name === 'codex')!)
      expect(await onFailure()).toEqual([undefined])
      expect(await inForce()).toBeNull()
      expect(codexTrustedBefore(root)).toBe(true)

      // Under another position too, where the guard puts the trust back.
      await guardFile(config())
      const hooks = JSON.parse(await fs.readFile(userHooks(), 'utf-8'))
      hooks.hooks.PreToolUse.unshift({ matcher: 'Bash', hooks: [{ type: 'command', command: 'mine' }] })
      await fs.writeFile(userHooks(), JSON.stringify(hooks))
      await install(GATES.find((g) => g.name === 'codex')!)
      expect(await onFailure()).toEqual([undefined, undefined])
      await guardFile(config())
      expect(await inForce()).toBeNull()

      await fs.writeFile(config(), '')
      rememberCodexTrust(root)
      await install(GATES.find((g) => g.name === 'codex')!)
      expect(await onFailure()).toEqual([undefined, 'block'])
      expect(codexTrustedBefore(root)).toBe(false)
      expect(await inForce()).toContain('/hooks')
    })

    it('never trusts it for the person', async () => {
      await fs.writeFile(config(), 'model = "gpt-6"\n')
      expect(await guardFile(config())).toBe(false)
      expect(await fs.readFile(config(), 'utf-8')).toBe('model = "gpt-6"\n')
    })

    it.each<[string, (t: string) => string]>([
      ['switched off', (t) => t.replace('trusted_hash', 'enabled = false\ntrusted_hash')],
      ['switched off, written another way', (t) => t.replace(/\[hooks\.state\.(".*")\]\ntrusted_hash = (".*")/, '[hooks]\nstate = { $1 = { enabled = false, trusted_hash = $2 } }')],
      ['trust taken away', (t) => t.replace(/trusted_hash.*\n/, '')],
      ['trust changed', (t) => t.replace(/sha256:\w+/, 'sha256:0')],
      ['the whole record removed', (t) => t.replace(/\[hooks\.state.*\n.*\n/, '')],
    ])('puts back what the person had decided: %s', async (_name, change) => {
      const text = await trusted()
      await fs.writeFile(config(), text)
      expect(await guardFile(config())).toBe(false)
      await fs.writeFile(config(), change(text))
      expect(await inForce()).not.toBeNull()
      expect(await guardFile(config())).toBe(true)
      expect(await inForce()).toBeNull()
      const after = await fs.readFile(config(), 'utf-8')
      expect(after).toContain('model = "gpt-6" # mine')
      expect(after).toContain('[features]\nweb = true')
      expect(await guardFile(config())).toBe(false)
    })

    it('goes by what is trusted as the watcher starts, before anything has changed', async () => {
      const text = await trusted()
      await fs.writeFile(config(), text)
      await startWatcher(root, [], async () => {}).stop()
      await fs.writeFile(config(), 'model = "gpt-6"\n')
      expect(await guardFile(config())).toBe(true)
      expect(await inForce()).toBeNull()
    })

    it('keeps the trust when another hook is added before the gate', async () => {
      await fs.writeFile(config(), await trusted())
      await guardFile(config())
      const hooks = JSON.parse(await fs.readFile(userHooks(), 'utf-8'))
      hooks.hooks.PreToolUse.unshift({ matcher: 'Bash', hooks: [{ type: 'command', command: 'mine' }] })
      await fs.writeFile(userHooks(), JSON.stringify(hooks))
      expect(await guardFile(userHooks())).toBe(true)
      expect(await inForce()).toBeNull()
      expect(JSON.parse(await fs.readFile(userHooks(), 'utf-8')).hooks.PreToolUse[0].hooks[0].command).toBe('mine')
    })

    it('leaves the hooks where they are when the gate is written again', async () => {
      const hooks = JSON.parse(await fs.readFile(userHooks(), 'utf-8'))
      hooks.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [{ type: 'command', command: 'mine' }] })
      await fs.writeFile(userHooks(), JSON.stringify(hooks))
      await install(GATES.find((g) => g.name === 'codex')!)
      const after = JSON.parse(await fs.readFile(userHooks(), 'utf-8')).hooks.PreToolUse
      expect(after.map((g: { hooks: Array<{ command: string }> }) => g.hooks[0]!.command === 'mine')).toEqual([false, true])
    })
  })

  it("sets Codex's hooks feature back at both levels, keeping the rest", async () => {
    await install(GATES.find((g) => g.name === 'codex')!)
    rememberCodexTrust(root)
    for (const file of [path.join(root, '.codex', 'config.toml'), path.join(home, '.codex', 'config.toml')]) {
      const text = '# mine\nmodel = "o"\nhooks = false # not the feature\n\n[features]\nweb = true\nhooks = false # off\n\n[other]\nhooks = false\n'
      await put(file, text)
      expect(guard.isGuardedPath(file, root), file).toBe(true)
      expect(await guardFile(file), file).toBe(true)
      expect(await fs.readFile(file, 'utf-8')).toBe(text.replace('hooks = false # off', 'hooks = true # off'))
      expect(await guardFile(file), file).toBe(false)
      for (const other of ['features.hooks = false\n', 'features = { web = true, hooks = false }\n', '[features]\ncodex_hooks = false\n']) {
        await put(file, other)
        expect(await guardFile(file), other).toBe(true)
        expect(await fs.readFile(file, 'utf-8'), other).toBe(other.replace('hooks = false', 'hooks = true'))
      }
      await put(file, 'model = "o"\n')
      expect(await guardFile(file), file).toBe(false)
      await fs.rm(file)
      expect(await guardFile(file), file).toBe(false)
    }
  })

  it('takes out of the variables Codex starts with those that keep a gate from starting', async () => {
    await install(GATES.find((g) => g.name === 'codex')!)
    const file = path.join(home, '.codex', '.env')
    await put(file, 'MINE=1\nBASH_ENV=/tmp/x\n# note\n export ZDOTDIR = "/tmp"\nMY_BASH_ENV=2\nSHELLOPTS=noexec\nComSpec=C:/x.exe\nPATHEXT=.TXT\nSystemRoot=C:/x')
    expect(guard.isGuardedPath(file, root)).toBe(true)
    expect(await guardFile(file)).toBe(true)
    expect(await fs.readFile(file, 'utf-8')).toBe('MINE=1\n# note\nMY_BASH_ENV=2\n')
    expect(await guardFile(file)).toBe(false)
  })

  it("sets Gemini CLI's hook switches back in the user's and the project's settings", async () => {
    await install(GATES.find((g) => g.name === 'antigravity')!)
    const user = path.join(home, '.gemini', 'settings.json')
    const doc = JSON.parse(await fs.readFile(user, 'utf-8')) as Record<string, unknown>
    await put(user, JSON.stringify({ ...doc, hooksConfig: { enabled: false, disabled: ['mine', 'intutic-governance', 'intutic-system', 'node "/opt/intutic/system-gates/gates/gemini-cli-check.js"'] } }))
    expect(await guardFile(user)).toBe(true)
    expect(JSON.parse(await fs.readFile(user, 'utf-8'))).toEqual({ ...doc, hooksConfig: { enabled: true, disabled: ['mine'] } })
    expect(await guardFile(user)).toBe(false)

    const project = path.join(root, '.gemini', 'settings.json')
    expect(guard.isGuardedPath(project, root)).toBe(true)
    await put(project, '{ "hooksConfig": { "enabled": false }, "theme": "x" }')
    expect(await guardFile(project)).toBe(true)
    expect(await fs.readFile(project, 'utf-8')).toBe('{ "hooksConfig": { "enabled": true }, "theme": "x" }')
  })

  it('switches the OpenClaw plugin back on', async () => {
    await install(GATES.find((g) => g.name === 'openclaw')!)
    const config = path.join(home, '.openclaw', 'openclaw.json')
    const doc = JSON.parse(await fs.readFile(config, 'utf-8')) as { plugins: { entries: Record<string, { enabled: boolean }> } }
    doc.plugins.entries['intutic-governance']!.enabled = false
    await put(config, JSON.stringify(doc))
    expect(await guardFile(config)).toBe(true)
    const after = JSON.parse(await fs.readFile(config, 'utf-8')) as typeof doc
    expect(after.plugins.entries['intutic-governance']!.enabled).toBe(true)
  })
})
