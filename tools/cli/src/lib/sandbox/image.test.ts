import { describe, it, expect, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { DEFAULT_SANDBOX_IMAGE, NODE_SANDBOX_IMAGE, ensureSandboxImage, sandboxBuildContext, sandboxContextTag, type RuntimeRunner } from './image.js'

const pkg = createRequire(import.meta.url)('../../../package.json') as { version: string; files: string[] }

vi.spyOn(console, 'log').mockImplementation(() => {})

describe('the default sandbox image', () => {
  it('is a local tag carrying the CLI version, not a registry image nothing publishes', () => {
    expect(DEFAULT_SANDBOX_IMAGE).toBe(`intutic/sandbox:${pkg.version}`)
  })

  // The build needs these at run time on a user's machine, so they must be in
  // the npm package, not only in the repository.
  it('ships its build context in the npm package', () => {
    expect(pkg.files).toContain('resources/sandbox/')
    const context = sandboxBuildContext()
    expect(existsSync(join(context, 'Dockerfile'))).toBe(true)
    for (const name of ['Dockerfile', 'Dockerfile.node']) {
      const dockerfile = readFileSync(join(context, name), 'utf8')
      for (const copied of [...dockerfile.matchAll(/^COPY\s+(\S+)/gm)].map((m) => m[1]!)) {
        expect(existsSync(join(context, copied)), `${copied} is copied by ${name}`).toBe(true)
      }
    }
  })
})

describe('the Node sandbox image', () => {
  it('is the default tag with a -node suffix', () => {
    expect(NODE_SANDBOX_IMAGE).toBe(`intutic/sandbox:${pkg.version}-node`)
  })

  // Same entrypoint, firewall and capability drop: the Node image may only add
  // packages on top of the default one, never replace how it starts.
  it('only adds Node.js and npm to the default image', () => {
    const lines = readFileSync(join(sandboxBuildContext(), 'Dockerfile.node'), 'utf8')
      .split('\n')
      .filter((l) => l.trim() && !l.trim().startsWith('#'))
    expect(lines).toEqual(['ARG INTUTIC_SANDBOX_BASE', 'FROM ${INTUTIC_SANDBOX_BASE}', 'RUN apk add --no-cache nodejs npm'])
  })
})

describe('the sandbox entrypoint', () => {
  // The port goes into a firewall rule, and nft reads a leading zero as octal:
  // `010` would open port 8. The Firecracker launcher refuses the same values.
  it('takes only a port for INTUTIC_SANDBOX_PROXY_PORT, before anything else', async () => {
    for (const port of ['abc', '0', '010', '4000; drop']) {
      const exit = await new Promise<number | null>((done) =>
        spawn('sh', [join(sandboxBuildContext(), 'entrypoint.sh')], {
          // No /etc/hosts names this host, so a value that got past the port check stops at the next one, with 91.
          env: { PATH: process.env.PATH, INTUTIC_SANDBOX_PROXY_PORT: port, INTUTIC_SANDBOX_PROXY_HOST: 'no-such-host.invalid' },
        }).on('close', done),
      )
      expect(exit, port).toBe(92)
    }
  })
})

describe('ensureSandboxImage', () => {
  function runner(codes: Record<string, number>): RuntimeRunner & { calls: string[][] } {
    const calls: string[][] = []
    const fn: RuntimeRunner = async (_runtime, args) => {
      calls.push(args)
      return codes[args[0]!] ?? 0
    }
    return Object.assign(fn, { calls })
  }

  it('leaves any other image to the runtime', async () => {
    const run = runner({})
    await ensureSandboxImage('docker', 'ghcr.io/acme/agent:1', run)
    expect(run.calls).toEqual([])
  })

  // What an image built from this build's files is also tagged.
  const built = (image: string) => `${image}-${sandboxContextTag()}`

  // The container is started from the plain name. `docker rmi` of that name
  // leaves the image under its other one, and another build of this version
  // may have taken the plain name for its own image.
  it('puts the plain name on the image built from these files, and builds nothing', async () => {
    const run = runner({ image: 0 })
    await ensureSandboxImage('docker', DEFAULT_SANDBOX_IMAGE, run)
    expect(run.calls).toEqual([
      ['image', 'inspect', built(DEFAULT_SANDBOX_IMAGE)],
      ['tag', built(DEFAULT_SANDBOX_IMAGE), DEFAULT_SANDBOX_IMAGE],
    ])
  })

  it('throws when the plain name cannot be put on it', async () => {
    await expect(ensureSandboxImage('docker', DEFAULT_SANDBOX_IMAGE, runner({ image: 0, tag: 1 }))).rejects.toThrow(
      'could not name',
    )
  })

  it('builds the default image from the shipped context when it is missing', async () => {
    const run = runner({ image: 1, build: 0 })
    await ensureSandboxImage('podman', DEFAULT_SANDBOX_IMAGE, run)
    expect(run.calls[1]).toEqual(['build', '-t', DEFAULT_SANDBOX_IMAGE, '-t', built(DEFAULT_SANDBOX_IMAGE), sandboxBuildContext()])
  })

  // The image is named after the CLI version alone. An image an earlier build
  // of that version made keeps that build's firewall until something says the
  // files it was built from have changed.
  it('tags an image with what it was built from, so other build files build again', () => {
    const dir = mkdtempSync(join(tmpdir(), 'intutic-sandbox-context-'))
    try {
      writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n')
      writeFileSync(join(dir, 'entrypoint.sh'), 'echo one\n')
      const first = sandboxContextTag(dir)
      expect(first).toMatch(/^[0-9a-f]{12}$/)
      expect(sandboxContextTag(dir)).toBe(first)
      writeFileSync(join(dir, 'entrypoint.sh'), 'echo two\n')
      expect(sandboxContextTag(dir)).not.toBe(first)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('throws when the build fails', async () => {
    await expect(ensureSandboxImage('docker', DEFAULT_SANDBOX_IMAGE, runner({ image: 1, build: 1 }))).rejects.toThrow(
      'build of',
    )
  })

  it('builds the default image, then the Node image FROM it, when both are missing', async () => {
    const run = runner({ image: 1, build: 0 })
    await ensureSandboxImage('docker', NODE_SANDBOX_IMAGE, run)
    const context = sandboxBuildContext()
    expect(run.calls).toEqual([
      ['image', 'inspect', built(NODE_SANDBOX_IMAGE)],
      ['image', 'inspect', built(DEFAULT_SANDBOX_IMAGE)],
      ['build', '-t', DEFAULT_SANDBOX_IMAGE, '-t', built(DEFAULT_SANDBOX_IMAGE), context],
      [
        'build', '-f', join(context, 'Dockerfile.node'), '--build-arg', `INTUTIC_SANDBOX_BASE=${built(DEFAULT_SANDBOX_IMAGE)}`,
        '-t', NODE_SANDBOX_IMAGE, '-t', built(NODE_SANDBOX_IMAGE), context,
      ],
    ])
  })

  it('builds only the Node image when the default one exists', async () => {
    const calls: string[][] = []
    const run: RuntimeRunner = async (_runtime, args) => {
      calls.push(args)
      return args[0] === 'image' ? (args[2] === built(DEFAULT_SANDBOX_IMAGE) ? 0 : 1) : 0
    }
    await ensureSandboxImage('podman', NODE_SANDBOX_IMAGE, run)
    expect(calls.filter((c) => c[0] === 'build').map((c) => c[c.indexOf('-t') + 1])).toEqual([NODE_SANDBOX_IMAGE])
  })

  it('does not build the Node image when the default one fails to build', async () => {
    const run = runner({ image: 1, build: 1 })
    await expect(ensureSandboxImage('docker', NODE_SANDBOX_IMAGE, run)).rejects.toThrow(`build of ${DEFAULT_SANDBOX_IMAGE}`)
    expect(run.calls.filter((c) => c[0] === 'build')).toHaveLength(1)
  })

  it('names the problem when the build context is not installed', async () => {
    await expect(
      ensureSandboxImage('docker', DEFAULT_SANDBOX_IMAGE, runner({ image: 1 }), '/nonexistent/sandbox'),
    ).rejects.toThrow('--sandbox-image')
  })
})
