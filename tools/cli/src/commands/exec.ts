/**
 * `intutic exec` — Subprocess wrapper with proxy env var injection.
 *
 * Spawns a child process with all Intutic proxy environment variables
 * pre-injected, routing LLM traffic through the local governance proxy.
 *
 * Covers competing SDK env var conventions:
 * - OPENAI_API_BASE    (LiteLLM, LangChain, CrewAI, ADK, Aider)
 * - OPENAI_BASE_URL    (OpenAI Python SDK v1+, Pydantic-AI, Agent SDK)
 * - OPENAI_API_BASE_URL (OpenWebUI)
 * - OPENAI_HOST         (Goose)
 * - ANTHROPIC_BASE_URL  (Claude Code, Anthropic SDK — host only)
 * - ANTHROPIC_API_KEY   (Claude Code)                 — only when logged in
 * - OPENAI_API_KEY      (all OpenAI-compatible tools) — only when logged in
 * - INTUTIC_API_KEY     (Intutic-native tools)        — only when logged in
 *
 * While the agent runs, the local gates are kept in force (lib/keepGates.ts):
 * what the agent changed is put back, and named once it has ended, because its
 * terminal is its own until then.
 *
 * @module
 */

import { spawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { loadConfig, loadCredentials } from '../config/store.js'
import type { IntuticCredentials } from '@intutic/shared-types'
import { proxyHost as normaliseProxyHost } from '@intutic/shared-types'
import { getIntuticDir, resolveControlPlaneUrl } from '../config/paths.js'
import {
  deriveIdentity,
  identityEnv,
  identityHeaders,
  identityPathPrefix,
  type GraphIdentity,
} from '../lib/graphIdentity.js'
import { log } from '../lib/logger.js'
import { selectBackend, type SandboxBackend, type SandboxKind, type SandboxSpec } from '../lib/sandbox/index.js'
import pc from 'picocolors'
import { answers, localProxyPort } from '../lib/localProxy.js'
import { dockerBridgeAddress } from '../lib/proxyBinary.js'
import { gatesNotInForce, governedHarnesses, keepLocalGates } from '../lib/keepGates.js'
import { lockGates, type GateLock } from '../lib/lockGates.js'

/** Workspace requirement for whether agents must run sandboxed. */
export type SandboxRequirement = 'off' | 'warn' | 'require'

/**
 * Resolve this workspace's sandbox requirement, resiliently. A best-effort
 * control-plane fetch (short timeout) refreshes a local cache; if the control
 * plane is unreachable we fall back to the cache, and if there is none we
 * default to `off`. This keeps an offline developer working and keeps open core
 * — which has no control plane to read this from — entirely unaffected.
 *
 * This is a client-side, advisory layer (a determined user can bypass by not
 * using `intutic exec` at all); server-side attestation is the stronger
 * follow-on. So failing open toward `off` on an unreachable, never-cached
 * control plane is the honest behaviour for what this layer is.
 */
export async function resolveSandboxRequirement(
  creds: IntuticCredentials,
): Promise<SandboxRequirement> {
  const cachePath = path.join(getIntuticDir(), 'exec-policy.json')
  const coerce = (v: unknown): SandboxRequirement =>
    v === 'warn' || v === 'require' ? v : 'off'

  try {
    const base = resolveControlPlaneUrl()
    const res = await fetch(`${base}/api/v1/workspace/settings`, {
      headers: {
        Authorization: `Bearer ${creds.apiKey}`,
        'x-workspace-id': creds.workspaceId ?? '',
      },
      signal: AbortSignal.timeout(2500),
    })
    if (res.ok) {
      const body = (await res.json()) as { settings?: { sandboxRequirement?: unknown } }
      const val = coerce(body?.settings?.sandboxRequirement)
      try {
        await fs.writeFile(cachePath, JSON.stringify({ sandboxRequirement: val, cachedAt: new Date().toISOString() }))
      } catch {
        /* cache write is best-effort */
      }
      return val
    }
  } catch {
    /* fall through to the cache */
  }

  try {
    const cached = JSON.parse(await fs.readFile(cachePath, 'utf-8')) as { sandboxRequirement?: unknown }
    return coerce(cached?.sandboxRequirement)
  } catch {
    return 'off'
  }
}

/** The hostname a container reaches the host (and so the proxy) at. */
const PROXY_HOST_ALIAS = 'host.docker.internal'

/** Options for a sandboxed `intutic exec`. */
export interface SandboxExecOptions {
  kind: SandboxKind
  image: string
  memory: string
  cpus: string
  pidsLimit: number
  /** Extra destination CIDRs the sandbox may reach beyond the proxy + DNS. */
  allow: string[]
}

/**
 * Build the proxy environment variables for a child process.
 *
 * @param apiKey   - The workspace API key, or undefined when not logged in:
 *   the key variables are then left out, so the agent keeps its own provider
 *   keys and the standalone proxy forwards them upstream.
 * @returns Record of env vars to inject
 */
export function buildProxyEnv(
  apiKey: string | undefined,
  identity?: GraphIdentity,
  proxyUrlOverride?: string,
): Record<string, string> {
  // The local proxy is the default, and for open core it is the only proxy
  // there is. This used to point at a remote host unless --dev was passed, so
  // `intutic exec` sent both the agent's traffic and OPENAI_API_KEY off the
  // machine -- to a host that does not resolve, so the command could not work
  // either. `intutic start` binds :4000; that is what these should reach.
  //
  // Set INTUTIC_PROXY_URL to point at a proxy you run somewhere else. A sandbox
  // launch overrides it with the host-gateway alias, because inside the sandbox
  // `localhost` is the sandbox, not the host the proxy runs on.
  const rawHost = normaliseProxyHost(proxyUrlOverride ?? process.env.INTUTIC_PROXY_URL)

  // Graph identity rides in the base URL. Harnesses append their own path to
  // whatever host they are given, so a prefix here reaches the proxy from every
  // one of them — including the many that offer no way to set a header. The
  // proxy strips it before routing, so upstream sees the path the harness meant.
  const proxyHost = identity ? `${rawHost}${identityPathPrefix(identity)}` : rawHost
  const proxyUrl = `${proxyHost}/v1`

  const env: Record<string, string> = {
    // OpenAI-compatible (covers LiteLLM, LangChain, CrewAI, ADK, Aider)
    OPENAI_API_BASE: proxyUrl,
    // OpenAI SDK v1+ (covers Python SDK, Pydantic-AI, Agent SDK)
    OPENAI_BASE_URL: proxyUrl,
    // OpenWebUI (uses its own unique env var name)
    OPENAI_API_BASE_URL: proxyUrl,
    // Goose (uses OPENAI_HOST, not OPENAI_API_BASE)
    OPENAI_HOST: proxyHost,
    // Anthropic SDK / Claude Code (host only — appends /v1/messages itself)
    ANTHROPIC_BASE_URL: proxyHost,
  }

  if (apiKey !== undefined) {
    // All OpenAI-compatible API keys, Claude Code, and Intutic-native tools
    // authenticate to the proxy with the workspace key.
    env.OPENAI_API_KEY = apiKey
    env.ANTHROPIC_API_KEY = apiKey
    env.INTUTIC_API_KEY = apiKey
  }

  if (identity) {
    // Passed down so a nested `intutic exec` — an agent spawning an agent —
    // derives itself as this node's child without anything tracking the graph
    // centrally.
    Object.assign(env, identityEnv(identity))

    // Claude Code is the one harness that can send arbitrary headers, and the
    // proxy prefers headers over the path. Anything already configured is kept:
    // clobbering a user's own headers to add telemetry would be a poor trade.
    const existing = process.env.ANTHROPIC_CUSTOM_HEADERS
    const ours = Object.entries(identityHeaders(identity))
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n')
    env.ANTHROPIC_CUSTOM_HEADERS = existing ? `${existing}\n${ours}` : ours
  }

  return env
}

/**
 * Execute a command with Intutic proxy environment variables injected.
 *
 * @param commandAndArgs - Array of command + arguments (e.g. ['claude'] or ['python', 'main.py'])
 * @param sandbox - when set, run the command inside an isolated runtime whose
 *   only egress is the proxy instead of directly on the host.
 * @param opts.lockGates - on the host, have the system refuse the agent any
 *   change to the files its gates depend on (lib/lockGates.ts).
 */
export async function runExec(
  commandAndArgs: string[],
  sandbox?: SandboxExecOptions,
  opts: { lockGates?: boolean } = {},
): Promise<void> {
  if (commandAndArgs.length === 0) {
    log.error('No command specified.')
    log.dim('Usage: intutic exec -- <command> [args...]')
    log.dim('Example: intutic exec -- claude')
    log.dim('Example: intutic exec -- aider --model openai/gpt-4o')
    log.dim('Example: intutic exec --sandbox -- python my_agent.py')
    process.exit(1)
  }

  // A login is optional. With one, the agent authenticates to the proxy with
  // the workspace key and the workspace's sandbox requirement applies. Without
  // one — open core, `intutic start` — only the base URLs change: the agent
  // keeps the provider keys already in its environment, and the standalone
  // proxy forwards them upstream.
  const creds = await loadCredentials()

  // Build env. A nested `intutic exec` inherits identity from its parent and
  // becomes a child node; a top-level one starts a new graph.
  const identity = deriveIdentity()

  if (sandbox) {
    await runSandboxed(commandAndArgs, creds, identity, sandbox)
    return
  }

  // Not sandboxed — honour the workspace's sandbox requirement.
  // Without a login there is no workspace to have one.
  const requirement = creds ? await resolveSandboxRequirement(creds) : 'off'
  if (requirement === 'require') {
    log.error('This workspace requires agents to run inside a sandbox.')
    log.dim(`Re-run with the sandbox:  intutic exec --sandbox -- ${commandAndArgs.join(' ')}`)
    process.exit(1)
  }
  if (requirement === 'warn') {
    log.warn('This workspace recommends running agents in a sandbox — add --sandbox.')
  }

  const proxyEnv = buildProxyEnv(creds?.apiKey, identity)
  const [exe, ...args] = commandAndArgs
  const lock = opts.lockGates ? await lockOrExit() : null
  const childEnv = { ...lock?.env, ...process.env, ...proxyEnv }

  // Print info
  log.info(`Launching: ${pc.bold(exe)} ${args.join(' ')}`)
  log.dim(`Proxy: ${proxyEnv.OPENAI_API_BASE}`)
  log.dim(
    creds
      ? `API Key: ${creds.apiKey.slice(0, 8)}...${creds.apiKey.slice(-4)}`
      : 'Not logged in: the agent uses its own provider keys, which the proxy passes through.',
  )
  log.dim(
    identity.depth === 0
      ? `Graph: ${identity.graphId} (root)`
      : `Graph: ${identity.graphId} · node ${identity.nodeId} · depth ${identity.depth}`,
  )
  if (lock) log.info('Gates: locked. This agent cannot change them, or the settings that load them.')
  for (const link of lock?.openLinks ?? []) log.warn(`Not locked: ${link}, a link that can be pointed at another file.`)
  const unguard = await keepWhileRunning(exe)
  console.log('')

  const [file, fileArgs] = lock?.command(exe, args) ?? [exe, args]
  const { pid } = launch(file, fileArgs, childEnv, async () => {
    await unguard()
    await lock?.release()
  })
  if (pid) lock?.started?.(pid)
}

/** The lock asked for, or no agent: it is never started without one. */
async function lockOrExit(): Promise<GateLock> {
  try {
    const config = loadConfig()
    if (!config) throw new Error('this machine has no project yet: run `intutic init`, then `intutic gates install`')
    return await lockGates(config.workspaceRoot)
  } catch (err) {
    log.error(`The gates could not be locked, so nothing was started: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}

/**
 * Keeps the local gates in force from now until the function it returns is
 * called with the agent gone, which then says what had to be put back.
 */
async function keepWhileRunning(exe: string): Promise<() => Promise<void>> {
  const lines: string[] = []
  const stop = await keepLocalGates({ command: 'intutic exec', guardOnly: true, warn: (line) => lines.push(line) })
  const config = loadConfig()
  if (stop && config) {
    // The agent's own gate; the others are `intutic doctor`'s to name.
    const agent = path.parse(exe).name.split('-')[0]
    for (const line of await gatesNotInForce(governedHarnesses(config).filter((h) => h.split('-')[0] === agent), config.workspaceRoot)) log.warn(line)
  }
  return async () => {
    await stop?.()
    // stderr: the agent's stdout may be read by a program.
    for (const line of lines) console.error(`${pc.yellow('⚠')} ${line}`)
  }
}

/**
 * The line that has cmd.exe run `exe` with `args` as they are: each argument is
 * quoted for the program, then every character cmd reads itself is escaped.
 */
export function cmdLine(exe: string, args: string[]): string {
  const forCmd = (s: string) => s.replace(/[()\][%!^"`<>&|;, *?]/g, '^$&')
  const quoted = args.map((a) => `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`)
  return [path.win32.normalize(exe), ...quoted].map(forCmd).join(' ')
}

/**
 * Runs the agent on this terminal and exits as it does, once `release` is
 * done. On Windows a program npm installed is a `.cmd` file, which only a
 * shell starts.
 */
function launch(
  exe: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  release: () => Promise<void>,
  viaCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe),
): ChildProcess {
  const child = viaCmd
    ? spawn(cmdLine(exe, args), { stdio: 'inherit', env, shell: true })
    : spawn(exe, args, { stdio: 'inherit', env })

  child.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') {
      if (process.platform === 'win32' && !viaCmd) return void launch(exe, args, env, release, true)
      log.error(`Command not found: ${exe}`)
      log.dim('Make sure the command is installed and in your PATH.')
    } else {
      log.error(`Failed to start: ${err.message}`)
    }
    process.exit(127)
  })

  const letGo = outliveAgent((signal) => child.kill(signal))
  child.on('exit', (code, signal) => {
    void release().finally(() => {
      letGo()
      if (signal) {
        process.kill(process.pid, signal)
      } else {
        process.exit(code ?? 0)
      }
    })
  })
  return child
}

/**
 * Has this process stay until the agent is gone, for what is to be done then.
 * The terminal sends Ctrl-C to the agent too, and what it means is the agent's
 * to decide; the others are sent to this process alone, so they are passed on.
 */
function outliveAgent(pass: (signal: NodeJS.Signals) => void): () => void {
  const ignore = () => undefined
  process.on('SIGINT', ignore)
  for (const signal of ['SIGTERM', 'SIGHUP'] as const) process.on(signal, pass)
  return () => {
    process.off('SIGINT', ignore)
    for (const signal of ['SIGTERM', 'SIGHUP'] as const) process.off(signal, pass)
  }
}

/** Why a sandbox launch was refused before anything ran. */
export class SandboxUnavailableError extends Error {
  constructor(
    message: string,
    /** `health` means the backend cannot run on this host. */
    readonly stage: 'select' | 'health' | 'image',
  ) {
    super(message)
  }
}

/**
 * The environment a sandboxed agent receives, for a proxy listening on the
 * host's `port`. Inside the sandbox `localhost` is the sandbox, not the host —
 * so the proxy env is built against the host-gateway alias. The values are
 * handed to the runtime process and referenced by *name*, so secrets never
 * appear in the container runtime's argv.
 */
export function sandboxProxyEnv(
  creds: IntuticCredentials | null,
  identity: GraphIdentity,
  port: string,
  allow: string[],
): { env: Record<string, string>; proxyUrl: string } {
  const proxyUrl = `http://${PROXY_HOST_ALIAS}:${port}`
  const proxyEnv = buildProxyEnv(creds?.apiKey, identity, proxyUrl)

  // The values the runtime will read for the `--env NAME` references.
  //
  // INTUTIC_SANDBOX_PROXY_PORT is separate from ANTHROPIC_BASE_URL/etc on
  // purpose: those carry an identity path prefix (buildProxyEnv, when
  // `identity` is set) that the proxy's /intutic/* routes don't expect —
  // building the attest URL from host+port directly, not by trimming a path
  // off an identity-bearing URL in shell, keeps entrypoint.sh simple and
  // correct regardless of whether identity is present.
  const env: Record<string, string> = {
    // Without a login the agent's own provider keys must reach it: the
    // container only receives the variables named here.
    ...(creds ? {} : ownProviderKeys()),
    ...proxyEnv,
    INTUTIC_SANDBOX_PROXY_HOST: PROXY_HOST_ALIAS,
    INTUTIC_SANDBOX_PROXY_PORT: port,
    ...(allow.length ? { INTUTIC_SANDBOX_ALLOW: allow.join(',') } : {}),
  }
  return { env, proxyUrl }
}

/**
 * Select the backend, check it can run here and get `image` ready. Throws
 * {@link SandboxUnavailableError} rather than falling back: an unavailable
 * backend is never swapped for running the agent ungoverned on the host.
 * `env` is held by reference, so variables added later still reach the run.
 */
export async function readySandbox(
  kind: SandboxKind,
  env: Record<string, string>,
  image: string,
): Promise<SandboxBackend> {
  let backend: SandboxBackend
  try {
    backend = selectBackend(kind, env)
  } catch (err) {
    throw new SandboxUnavailableError(`Sandbox unavailable: ${err instanceof Error ? err.message : String(err)}`, 'select')
  }

  const health = await backend.health()
  if (!health.available) {
    throw new SandboxUnavailableError(`Sandbox backend '${backend.name}' is not available: ${health.detail}`, 'health')
  }

  try {
    await backend.prepare?.(image)
  } catch (err) {
    throw new SandboxUnavailableError(`Sandbox image unavailable: ${err instanceof Error ? err.message : String(err)}`, 'image')
  }
  return backend
}

/**
 * What to tell the user about the proxy's egress policy before a sandboxed
 * run, given the proxy's answer at `/intutic/egress`; null when there is
 * nothing to say or the proxy could not be asked.
 *
 * The sandbox's firewall lets it reach the proxy only, but the proxy opens
 * HTTPS tunnels, and on Docker Desktop the sandbox reaches it from loopback,
 * like any program on this machine. The proxy refuses a tunnel to this
 * machine itself in every mode. Other machines on the network follow its
 * egress policy, and a policy that is not enforcing lets the sandbox through.
 */
export function sandboxEgressWarning(status: unknown): string | null {
  const mode = typeof status === 'object' && status !== null ? (status as { mode?: unknown }).mode : undefined
  if (mode !== 'off' && mode !== 'monitor') return null
  return (
    `The proxy's egress policy is ${mode}: the sandboxed agent can ask it for a tunnel to any host, ` +
    'on Docker Desktop other machines on your network included. To close that, start the proxy with INTUTIC_EGRESS_MODE=enforce ' +
    'and the hosts the agent needs in INTUTIC_EGRESS_ALLOW.'
  )
}

/**
 * The port the proxy listens on for sandboxes, from its answer at
 * `/intutic/egress`; null for a proxy that has none or did not answer.
 */
export function sandboxPort(status: unknown): number | null {
  const port = typeof status === 'object' && status !== null ? (status as { sandbox_port?: unknown }).sandbox_port : undefined
  return typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536 ? port : null
}

const NO_SANDBOX_PORT =
  "This proxy has no port for sandboxes, so the sandbox uses the proxy's own port. On Docker Desktop the proxy " +
  'takes it there for a program on this machine, and answers it /intutic/spend, /intutic/instance and ' +
  '/intutic/probes. To give the proxy the port, start it again with this CLI and the options you used before: ' +
  '`intutic start`, or `intutic daemon install --proxy` for the service, which writes the service file from ' +
  "that run's options alone. For a proxy you start without this CLI, set INTUTIC_SANDBOX_LISTEN."

/**
 * Where to point a sandbox, and what to say about it. The proxy's sandbox
 * listener when it has one: what arrives there is held to the egress allow
 * list and kept off the routes for this machine, so there is nothing to warn
 * about. Otherwise the proxy's own port (`mainPort`): a proxy started by an
 * older `intutic start`, by a service file written before it set the port, or
 * by hand without `INTUTIC_SANDBOX_LISTEN`. That is said in every egress mode,
 * because an enforcing policy closes the tunnels and not the routes for this
 * machine, with {@link sandboxEgressWarning} after it when that applies.
 *
 * Null when no proxy answered (`status` is null). The sandbox must not be
 * pointed at the proxy's own port on a guess: a proxy started a moment later
 * would take it for a program on this machine for as long as it runs.
 */
export function sandboxRoute(status: unknown, mainPort: number): { port: number; warning: string | null } | null {
  if (status === null || status === undefined) return null
  const port = sandboxPort(status)
  if (port !== null) return { port, warning: null }
  const egress = sandboxEgressWarning(status)
  return { port: mainPort, warning: egress ? `${NO_SANDBOX_PORT} ${egress}` : NO_SANDBOX_PORT }
}

/**
 * What to tell the user when the proxy does not answer on the Docker bridge,
 * where a container on Linux reaches it; null when it does, and when there is
 * nothing to ask: off Linux, without the bridge, or for a microVM, whose
 * launcher asks on its own link.
 *
 * The proxy opens its port for sandboxes on the bridge only when the bridge
 * exists as the proxy starts, which it does once Docker has started, and one
 * installed as a service never does. A warning, not a refusal: Docker can be
 * told to hand containers another address than the bridge's, and then this
 * asked the wrong one.
 */
export async function sandboxBridgeWarning(
  port: number,
  backend: string,
  platform: NodeJS.Platform = process.platform,
  bridge: () => string | undefined = dockerBridgeAddress,
  ask: (port: number, host: string) => Promise<boolean> = answers,
): Promise<string | null> {
  if (platform !== 'linux' || backend === 'firecracker') return null
  const ip = bridge()
  if (!ip || (await ask(port, ip))) return null
  return (
    `The proxy does not answer on the Docker bridge (${ip}:${port}), where a sandbox on Linux reaches it, so the ` +
    "agent's calls will not get through. The proxy opens its port for sandboxes there only when Docker has started " +
    'before the proxy does, and a proxy installed as a service does not open it there. Stop the proxy and start it ' +
    'with `intutic start` now that Docker is running. If you set INTUTIC_PROXY_BIND or INTUTIC_SANDBOX_LISTEN ' +
    'yourself, or start the proxy without this CLI, the bridge has to be named there: ' +
    `INTUTIC_SANDBOX_LISTEN=127.0.0.1:${port},${ip}:${port}.`
  )
}

/** The running proxy's egress status, or null when it does not answer. */
async function proxyEgressStatus(port: number): Promise<unknown> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/intutic/egress`, { signal: AbortSignal.timeout(1000) })
    return res.ok ? await res.json() : null
  } catch {
    return null
  }
}

/** The spec for one sandboxed command: the env goes in by name only. */
export function sandboxSpec(
  command: string[],
  workdir: string,
  env: Record<string, string>,
  opts: SandboxExecOptions,
  extra: Pick<SandboxSpec, 'tty'> & Partial<Pick<SandboxSpec, 'name' | 'onStdout' | 'signal'>>,
): SandboxSpec {
  return {
    command,
    workdir,
    image: opts.image,
    envKeys: Object.keys(env),
    proxyHostAlias: PROXY_HOST_ALIAS,
    allowCidrs: opts.allow,
    memory: opts.memory,
    cpus: opts.cpus,
    pidsLimit: opts.pidsLimit,
    ...extra,
  }
}

/**
 * Run the agent inside an isolated sandbox whose only egress is the proxy.
 *
 * The sandbox's egress firewall is opened to exactly the proxy plus DNS (and
 * any `--sandbox-allow` CIDRs).
 */
async function runSandboxed(
  commandAndArgs: string[],
  creds: IntuticCredentials | null,
  identity: GraphIdentity,
  opts: SandboxExecOptions,
): Promise<void> {
  const route = sandboxRoute(await proxyEgressStatus(localProxyPort()), localProxyPort())
  if (!route) {
    // Honesty rule again: the sandbox's only way out is the proxy, so with
    // none there is nothing to run it against, and no safe port to guess.
    log.error(`No proxy answered on port ${localProxyPort()}, so the sandbox was not started: its only way out is the proxy.`)
    // Signed in, the sandbox carries a virtual key, which only a proxy with a
    // control plane can check: `intutic start` runs one without.
    log.dim(`Start one with \`intutic ${creds ? 'connect' : 'start'}\`, then run this again.`)
    process.exit(1)
  }
  const { env, proxyUrl } = sandboxProxyEnv(creds, identity, String(route.port), opts.allow)

  let backend: SandboxBackend
  try {
    backend = await readySandbox(opts.kind, env, opts.image)
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err))
    // Honesty rule: never silently fall back to running the agent
    // ungoverned on the host — say what is unavailable and stop.
    if (err instanceof SandboxUnavailableError && err.stage === 'health') {
      log.dim('Start Docker (or Podman), or drop --sandbox to run on the host.')
    }
    process.exit(1)
  }

  log.info(`Sandbox: ${backend.name} · image ${opts.image} · egress locked to the proxy`)
  log.dim(`Proxy (from sandbox): ${proxyUrl}`)
  if (route.warning) log.warn(route.warning)
  // Only for a port of its own for sandboxes. Without one the notice above
  // already says to start the proxy again, and the variable this one names
  // cannot be given the proxy's own port.
  const offBridge = route.warning ? null : await sandboxBridgeWarning(route.port, backend.name)
  if (offBridge) log.warn(offBridge)
  const [exe, ...rest] = commandAndArgs
  log.info(`Launching in sandbox: ${pc.bold(exe)} ${rest.join(' ')}`)
  console.log('')

  // Best-effort telemetry: a SANDBOX-mode session makes "how many runs were
  // sandboxed" answerable (agent_sessions.executionMode already exists as a
  // column with no other writer for this case — reusing it needs no schema
  // change). Never blocks or fails the run: an unreachable control plane costs
  // a debug log line, not a broken `intutic exec --sandbox`.
  //
  // Opened before `spec` so the session id can ride into the container as
  // INTUTIC_SESSION_ID — the entrypoint uses it to attest itself server-side
  // once its own firewall + capability drop are in
  // effect, closing the gap where this executionMode:'SANDBOX' record was
  // the entire, self-reported, host-side claim.
  const sessionId = creds ? await openSandboxSession(creds, identity, backend.name) : null
  if (sessionId) env.INTUTIC_SESSION_ID = sessionId

  const stopping = new AbortController()
  const letGo = outliveAgent(() => stopping.abort())
  const spec = sandboxSpec(commandAndArgs, process.cwd(), env, opts, { tty: Boolean(process.stdout.isTTY), signal: stopping.signal })

  const release = await keepWhileRunning(exe)
  const code = await backend.run(spec)
  await release()
  letGo()

  if (creds && sessionId) await closeSandboxSession(creds, sessionId)
  process.exit(code)
}

/** The provider keys a standalone sandboxed agent authenticates upstream with. */
function ownProviderKeys(): Record<string, string> {
  const keys: Record<string, string> = {}
  for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) {
    const value = process.env[name]
    if (value) keys[name] = value
  }
  return keys
}

/** Opens a SANDBOX-mode session for telemetry. Returns null on any failure. */
export async function openSandboxSession(
  creds: IntuticCredentials,
  identity: GraphIdentity,
  backendName: string,
): Promise<string | null> {
  try {
    const res = await fetch(`${resolveControlPlaneUrl()}/api/v1/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${creds.apiKey}` },
      body: JSON.stringify({
        workspaceId: creds.workspaceId,
        harnessType: 'sandbox',
        executionMode: 'SANDBOX',
        envTaskContext: `sandbox-backend:${backendName};graph:${identity.graphId}`,
      }),
      signal: AbortSignal.timeout(5_000),
    })
    if (!res.ok) return null
    const body = (await res.json()) as { sessionId?: string }
    return body.sessionId ?? null
  } catch {
    return null
  }
}

/** Ends a session opened by openSandboxSession. Best-effort. */
export async function closeSandboxSession(creds: IntuticCredentials, sessionId: string): Promise<void> {
  try {
    await fetch(
      `${resolveControlPlaneUrl()}/api/v1/sessions/${sessionId}/end`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${creds.apiKey}` },
        signal: AbortSignal.timeout(5_000),
      },
    )
  } catch {
    /* best-effort */
  }
}
