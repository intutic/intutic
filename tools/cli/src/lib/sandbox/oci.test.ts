import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { missingSwitches } from '../placeholders.js'
import { buildOciArgs, protectedInWorkdir } from './oci.js'
import type { SandboxSpec } from './types.js'

function spec(overrides: Partial<SandboxSpec> = {}): SandboxSpec {
  return {
    command: ['claude'],
    workdir: '/home/dev/project',
    image: 'intutic/sandbox:latest',
    envKeys: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY'],
    proxyHostAlias: 'host.docker.internal',
    allowCidrs: [],
    memory: '2g',
    cpus: '2',
    pidsLimit: 512,
    tty: false,
    ...overrides,
  }
}

describe('protectedInWorkdir', () => {
  it("lists the project's gates and the settings that load them, where they are real files", async () => {
    const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'intutic-oci-')))
    try {
      for (const file of ['.intutic/hooks/claude-code-check.js', '.intutic/events/hook-events.jsonl', '.claude/settings.json', '.codex/config.toml', 'shared/hooks.json', 'src/index.ts']) {
        await fs.mkdir(dirname(join(dir, file)), { recursive: true })
        await fs.writeFile(join(dir, file), '{}')
      }
      // A link: its target may be outside the sandbox, where nothing can be mounted over it.
      await fs.symlink(join(dir, 'shared'), join(dir, '.cursor'))
      expect((await protectedInWorkdir(dir)).sort()).toEqual(['.claude/settings.json', '.codex/config.toml', '.intutic/hooks'])
      expect(await protectedInWorkdir(join(dir, 'src'))).toEqual([])
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})

// A file that is not there cannot be mounted read-only, and making it can turn
// a gate off as well as changing it can.
describe('missingSwitches', () => {
  it("lists the settings files that could turn one of the project's gates off and are not there", async () => {
    const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'intutic-oci-')))
    try {
      for (const file of ['.intutic/hooks/claude-code-check.js', '.intutic/hooks/codex-check.js', '.intutic/hooks/antigravity-check.sh', '.claude/settings.json', 'shared/x']) {
        await fs.mkdir(dirname(join(dir, file)), { recursive: true })
        await fs.writeFile(join(dir, file), '{}')
      }
      await fs.symlink(join(dir, 'shared'), join(dir, '.gemini'))
      expect(await missingSwitches(dir)).toEqual([join(dir, '.claude/settings.local.json'), join(dir, '.codex/config.toml')])
      expect(await missingSwitches(join(dir, 'shared'))).toEqual([])
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})

describe('buildOciArgs', () => {
  it('starts from zero capabilities and adds back only the transition set', () => {
    const args = buildOciArgs('docker', spec())
    expect(args).toContain('--cap-drop=ALL')
    // Exactly the caps the entrypoint needs to install nft + drop privilege.
    for (const cap of ['NET_ADMIN', 'NET_RAW', 'SETPCAP', 'SETUID', 'SETGID']) {
      expect(args).toContain(`--cap-add=${cap}`)
    }
    // No other cap is added.
    const added = args.filter((a) => a.startsWith('--cap-add=')).sort()
    expect(added).toEqual(
      ['--cap-add=NET_ADMIN', '--cap-add=NET_RAW', '--cap-add=SETPCAP', '--cap-add=SETUID', '--cap-add=SETGID'].sort(),
    )
  })

  // Whatever program tries it in the sandbox, a file the gates depend on
  // cannot be written, replaced or moved aside there.
  it('mounts the files the gates depend on read-only, and pins the directories above them', () => {
    const args = buildOciArgs('docker', spec(), ['.intutic/hooks', '.claude/settings.json', '.claude/settings.local.json'])
    const mounts = args.flatMap((a, i) => (a === '-v' ? [args[i + 1]] : []))
    const host = (file: string) => join('/home/dev/project', file)
    expect(mounts).toEqual([
      '/home/dev/project:/work',
      `${host('.intutic')}:/work/.intutic`,
      `${host('.claude')}:/work/.claude`,
      `${host('.intutic/hooks')}:/work/.intutic/hooks:ro`,
      `${host('.claude/settings.json')}:/work/.claude/settings.json:ro`,
      `${host('.claude/settings.local.json')}:/work/.claude/settings.local.json:ro`,
    ])
  })

  it('pins the rest of the isolation envelope', () => {
    const args = buildOciArgs('docker', spec())
    expect(args).toContain('--security-opt=no-new-privileges')
    expect(args).toContain('--read-only')
    expect(args).toContain('--pids-limit=512')
    expect(args).toContain('--memory=2g')
    expect(args).toContain('--cpus=2')
    expect(args).toContain('--add-host=host.docker.internal:host-gateway')
    // the project is the one writable mount
    expect(args.join(' ')).toContain('-v /home/dev/project:/work')
  })

  // A plain --tmpfs is root-owned 755: the unprivileged agent could not write
  // its own home, so Claude Code (~/.claude) and the MCP proxy's pins failed.
  it('gives the agent a writable home and scratch, and nothing else', () => {
    const args = buildOciArgs('docker', spec())
    const tmpfs = args.flatMap((a, i) => (a === '--tmpfs' ? [args[i + 1]] : []))
    expect(tmpfs).toEqual(['/tmp', '/run', '/home/sandbox:mode=1777'])
  })

  it('passes env by NAME, never by value (keeps secrets out of argv)', () => {
    const args = buildOciArgs('docker', spec())
    expect(args).toContain('--env')
    expect(args).toContain('ANTHROPIC_API_KEY')
    // The literal must not appear as KEY=VALUE anywhere.
    expect(args.join(' ')).not.toMatch(/ANTHROPIC_API_KEY=/)
  })

  it('separates the agent command with -- so the entrypoint execs it', () => {
    const args = buildOciArgs('docker', spec({ command: ['python', 'agent.py'] }))
    const dashDash = args.lastIndexOf('--')
    expect(dashDash).toBeGreaterThan(-1)
    expect(args.slice(dashDash)).toEqual(['--', 'python', 'agent.py'])
    // the image comes right before the separator
    expect(args[dashDash - 1]).toBe('intutic/sandbox:latest')
  })

  it('allocates a TTY only when asked', () => {
    expect(buildOciArgs('docker', spec({ tty: true }))).toContain('-it')
    expect(buildOciArgs('docker', spec({ tty: false }))).toContain('-i')
    expect(buildOciArgs('docker', spec({ tty: false }))).not.toContain('-it')
  })
})
