/**
 * OciBackend — a genuinely-isolating container sandbox.
 *
 * The isolation envelope, and why each piece is here:
 *   --cap-drop=ALL                 start from zero capabilities
 *   --cap-add NET_ADMIN,NET_RAW    the entrypoint needs them to install nft…
 *   --cap-add SETPCAP,SETUID,SETGID …and to drop those + switch user, after
 *                                  which the agent runs with an EMPTY cap set
 *   --security-opt no-new-privileges  no setuid-root escalation
 *   --read-only + tmpfs            immutable rootfs; scratch space in tmpfs
 *   --pids-limit/--memory/--cpus   fork-bomb / resource-exhaustion bounds
 *   --add-host host.docker.internal:host-gateway  reach the proxy on the host
 *   -v <workdir>:/work             the project, the one writable mount
 *   -v <workdir>/<file>:…:ro       except its gates and the settings that load
 *                                  them, which the host's sessions use too;
 *                                  one that is not there is held empty for the
 *                                  run (lib/placeholders.ts)
 *
 * The entrypoint (resources/sandbox/entrypoint.sh) then default-denies egress
 * to everything except the proxy + DNS and drops privilege, so the agent cannot
 * reach the network except through governance and cannot undo the firewall.
 *
 * @module
 */

import { spawn } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { join, posix, relative, sep } from 'node:path'
import { buildProtectedPaths } from '@intutic/sync-daemon'
import { log } from '../logger.js'
import { holdPlaces, missingSwitches } from '../placeholders.js'
import { ensureSandboxImage } from './image.js'
import type { SandboxBackend, SandboxHealth, SandboxSpec } from './types.js'

export type OciRuntime = 'docker' | 'podman'

/**
 * The files in `workdir` a gate on the host depends on, relative to it: the
 * gates, their registrations and the settings that can switch hooks off, those
 * that exist. A path through a symlink is left out: the runtime cannot mount
 * over a link that leads out of the sandbox.
 */
export async function protectedInWorkdir(workdir: string): Promise<string[]> {
  const hooks = '.intutic/hooks'
  const inside = buildProtectedPaths(workdir)
    .filter((p) => p.startsWith(workdir + sep))
    .map((p) => relative(workdir, p).split(sep).join('/'))
    .filter((p) => !p.startsWith(`${hooks}/`))
  const real = async (rel: string): Promise<boolean> => {
    const parts = rel.split('/')
    try {
      for (let i = 1; i <= parts.length; i++) {
        if ((await lstat(join(workdir, ...parts.slice(0, i)))).isSymbolicLink()) return false
      }
      return true
    } catch {
      return false
    }
  }
  const found = await Promise.all([hooks, ...new Set(inside)].map(async (rel) => ((await real(rel)) ? [rel] : [])))
  return found.flat()
}

/**
 * Build the container runtime argv for a spec. Pure and exported so the
 * envelope can be asserted without launching anything — the isolation flags are
 * security-load-bearing and must not silently drift. `readOnly` lists paths in
 * the project to mount read-only ({@link protectedInWorkdir}).
 */
export function buildOciArgs(runtime: OciRuntime, spec: SandboxSpec, readOnly: readonly string[] = []): string[] {
  const args: string[] = ['run', '--rm']
  if (spec.name) args.push('--name', spec.name)
  // -i always (pipe stdin); -t only when we have a real terminal.
  args.push(spec.tty ? '-it' : '-i')

  // Capability envelope: drop everything, add back only what the entrypoint
  // needs to install the firewall and drop privilege.
  args.push('--cap-drop=ALL')
  for (const cap of ['NET_ADMIN', 'NET_RAW', 'SETPCAP', 'SETUID', 'SETGID']) {
    args.push(`--cap-add=${cap}`)
  }
  args.push('--security-opt=no-new-privileges')

  // Immutable rootfs with writable scratch.
  args.push('--read-only')
  // A tmpfs is mounted root-owned, mode 755 unless told otherwise, so the
  // agent's own home would be read-only to the unprivileged user it runs as,
  // and every agent that keeps state there (Claude Code's ~/.claude, an MCP
  // proxy's pins) would fail. The entrypoint cannot chown it (no CAP_CHOWN),
  // so it is mounted writable for whichever uid the image's `sandbox` user has.
  args.push('--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', '/home/sandbox:mode=1777')

  // Resource bounds.
  args.push(`--pids-limit=${spec.pidsLimit}`)
  args.push(`--memory=${spec.memory}`)
  args.push(`--cpus=${spec.cpus}`)

  // Reach the proxy on the host.
  args.push(`--add-host=${spec.proxyHostAlias}:host-gateway`)

  // The project, read-write; nothing else from the host.
  args.push('-v', `${spec.workdir}:/work`, '-w', '/work')
  // Except what the gates depend on. The directories above those files are
  // mounted onto themselves, still writable: a mount point cannot be renamed
  // or removed, so none can be moved aside and made again.
  const above = readOnly.flatMap((rel) => {
    const parts = rel.split('/').slice(0, -1)
    return parts.map((_, i) => parts.slice(0, i + 1).join('/'))
  })
  for (const rel of new Set(above)) args.push('-v', `${join(spec.workdir, rel)}:${posix.join('/work', rel)}`)
  for (const rel of readOnly) args.push('-v', `${join(spec.workdir, rel)}:${posix.join('/work', rel)}:ro`)

  // Env by name — values come from the launcher's environment at spawn time, so
  // secrets never land in argv.
  for (const key of spec.envKeys) args.push('--env', key)

  args.push(spec.image)
  // The entrypoint consumes a leading `--` then execs the rest.
  args.push('--', ...spec.command)
  return args
}

export class OciBackend implements SandboxBackend {
  readonly name: string
  private readonly runtime: OciRuntime
  /** Env values to hand the runtime process (referenced by name in argv). */
  private readonly env: Record<string, string>

  constructor(runtime: OciRuntime, env: Record<string, string>) {
    this.runtime = runtime
    this.name = runtime
    this.env = env
  }

  async health(): Promise<SandboxHealth> {
    return new Promise((resolve) => {
      const child = spawn(this.runtime, ['info', '--format', '{{.ServerVersion}}'], {
        stdio: ['ignore', 'ignore', 'ignore'],
      })
      child.on('error', () =>
        resolve({ available: false, detail: `${this.runtime} not found on PATH` }),
      )
      child.on('exit', (code) =>
        code === 0
          ? resolve({ available: true, detail: `${this.runtime} daemon reachable` })
          : resolve({ available: false, detail: `${this.runtime} daemon not reachable` }),
      )
    })
  }

  async prepare(image: string): Promise<void> {
    await ensureSandboxImage(this.runtime, image)
  }

  async run(spec: SandboxSpec): Promise<number> {
    const release = await holdPlaces(await missingSwitches(spec.workdir))
    const args = buildOciArgs(this.runtime, spec, await protectedInWorkdir(spec.workdir))
    log.dim(`sandbox: ${this.runtime} ${args.slice(0, 12).join(' ')} …`)
    return new Promise<number>((resolve) => {
      const child = spawn(this.runtime, args, {
        stdio: spec.onStdout ? ['inherit', 'pipe', 'inherit'] : 'inherit',
        // Values for the `--env NAME` references live here, not in argv.
        env: { ...process.env, ...this.env },
      })
      if (spec.onStdout) child.stdout?.on('data', spec.onStdout)
      // Killing the `docker run` client can leave the container running, so
      // stop it by name when there is one.
      spec.signal?.addEventListener('abort', () => {
        if (spec.name) spawn(this.runtime, ['kill', spec.name], { stdio: 'ignore' }).on('error', () => {})
        child.kill('SIGTERM')
      }, { once: true })
      child.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') {
          log.error(`Sandbox runtime '${this.runtime}' not found. Install Docker or Podman.`)
        } else {
          log.error(`Sandbox failed to start: ${err.message}`)
        }
        resolve(127)
      })
      child.on('exit', (code, signal) => {
        if (signal) resolve(128)
        else resolve(code ?? 0)
      })
    }).finally(release)
  }
}
