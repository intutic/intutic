/**
 * install-daemon.ts — System-level sync-daemon, mcp-daemon & proxy persistence installer.
 *
 * Registers the Intutic sync-daemon, mcp-daemon, or the standalone `intutic-proxy`
 * binary as system-level services so they auto-start on login/boot and restart
 * automatically on any exit.
 *
 * Platform support:
 *   - macOS : LaunchAgent/LaunchDaemon (LaunchDaemon requires root/system flag)
 *   - Linux : systemd user/system service (system service requires root/system flag)
 *
 * WS-5 — Q3 Layer 4 (LaunchAgent / systemd persistence) & WS-5MCP
 *
 * @module
 */

import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { execFileSync } from 'node:child_process'
import { loadConfig } from '../config/store.js'
import { resolveControlPlaneUrl } from '../config/paths.js'
import { localProxyBinary } from '../lib/proxyBinary.js'
import { localProxyPort } from '../lib/localProxy.js'

// ── Error definitions ──────────────────────────────────────────────────

export class ElevationRequiredError extends Error {
  constructor(targetPath: string) {
    super(`System-level operation requires root privileges to access ${targetPath}. Try running with sudo.`)
    this.name = 'ElevationRequiredError'
  }
}

// ── Options ───────────────────────────────────────────────────────────

export interface InstallDaemonOptions {
  workspaceId: string
  apiKey: string
  /** Override the intutic CLI binary path (defaults to process.execPath) */
  binaryPath?: string
  /** Control plane URL (defaults to the one every command resolves: env, saved login, hosted) */
  controlPlaneUrl?: string
  /** If true, just print what would be done without writing files */
  dryRun?: boolean
  /** Install as a system-level service (LaunchDaemon on macOS, systemd system unit on Linux) */
  system?: boolean
}

export interface UninstallDaemonOptions {
  /** If true, just print what would be done without writing files */
  dryRun?: boolean
  /** Uninstall the system-level service */
  system?: boolean
}

/**
 * `intutic daemon install --proxy`: supervise the standalone Rust
 * proxy the way `intutic start` runs it in the foreground. No workspace or
 * API key — standalone has no control plane — so this is a separate option
 * shape rather than a flag on `InstallDaemonOptions`.
 */
export interface ProxyServiceOptions {
  /** Proxy listen port. Defaults to 4000, the same as `intutic start`. */
  port?: string
  /**
   * Valkey to attach to. When set, the unit exports `VALKEY_URL`; when absent
   * it exports `INTUTIC_STANDALONE=1` instead — the two states `intutic start`
   * resolves at launch by probing, resolved here once at install time because
   * a service file cannot probe.
   */
  valkeyUrl?: string
  /** Upstream LLM provider base URL (`UPSTREAM_URL`). */
  upstreamUrl?: string
  /** The proxy's egress mode (`INTUTIC_EGRESS_MODE`): off, monitor or enforce. */
  egressMode?: string
  /**
   * The proxy's egress allow list (`INTUTIC_EGRESS_ALLOW`), comma-separated.
   * It is what opens a tunnel to a local service or into a private network,
   * and a service has no environment but the one this command writes.
   */
  egressAllow?: string
  /**
   * Absolute path to the `intutic-proxy` binary. Defaults to the version-pinned
   * binary the launcher installs under `~/.intutic/bin`, then to wherever
   * `intutic-proxy` resolves on PATH.
   */
  binaryPath?: string
  /** If true, just print what would be done without writing files */
  dryRun?: boolean
  /** Install as a system-level service (LaunchDaemon on macOS, systemd system unit on Linux) */
  system?: boolean
}

/** `ProxyServiceOptions` with every default applied — what the builders take. */
export type ResolvedProxyOptions = Required<Pick<ProxyServiceOptions, 'binaryPath' | 'port'>> &
  Pick<ProxyServiceOptions, 'valkeyUrl' | 'upstreamUrl' | 'egressMode' | 'egressAllow'>

// ── Helpers ───────────────────────────────────────────────────────────

export function checkRootPrivileges(system: boolean, targetPath = '/Library/LaunchDaemons/ or /etc/systemd/system/'): void {
  if (system && typeof process.getuid === 'function' && process.getuid() !== 0) {
    throw new ElevationRequiredError(targetPath)
  }
}

export interface ResolvedPaths {
  label: string
  unitName?: string
  targetDir: string
  targetPath: string
  logsDir: string
  logPath: string
  errPath: string
}

/** The three processes this file can supervise. */
export type ServiceTarget = 'sync' | 'mcp' | 'proxy'

const SERVICE_NAMES: Record<ServiceTarget, { label: string; unitName: string; logStem: string }> = {
  sync:  { label: 'ai.intutic.sync-daemon', unitName: 'intutic-sync-daemon.service', logStem: 'sync-daemon' },
  mcp:   { label: 'ai.intutic.mcp-daemon',  unitName: 'intutic-mcp-daemon.service',  logStem: 'mcp-daemon' },
  proxy: { label: 'ai.intutic.proxy',       unitName: 'intutic-proxy.service',       logStem: 'proxy' },
}

export function getServicePaths(system: boolean, target: ServiceTarget, platform: string = process.platform): ResolvedPaths {
  const { label, unitName, logStem } = SERVICE_NAMES[target]

  if (platform === 'darwin') {
    const dir = system ? '/Library/LaunchDaemons' : path.join(os.homedir(), 'Library', 'LaunchAgents')
    const plistPath = path.join(dir, `${label}.plist`)
    const logsDir = system ? '/Library/Logs/Intutic' : path.join(os.homedir(), '.intutic', 'logs')
    return {
      label,
      targetDir: dir,
      targetPath: plistPath,
      logsDir,
      logPath: path.join(logsDir, `${logStem}.log`),
      errPath: path.join(logsDir, `${logStem}.err`),
    }
  } else {
    const dir = system ? '/etc/systemd/system' : path.join(os.homedir(), '.config', 'systemd', 'user')
    const unitPath = path.join(dir, unitName)
    const logsDir = system ? '/var/log/intutic' : path.join(os.homedir(), '.intutic', 'logs')
    return {
      label,
      unitName,
      targetDir: dir,
      targetPath: unitPath,
      logsDir,
      logPath: path.join(logsDir, `${logStem}.log`),
      errPath: path.join(logsDir, `${logStem}.err`),
    }
  }
}

/** The two-daemon shape every existing caller uses; `getServicePaths` is the general form. */
export function getPaths(system: boolean, isMcp: boolean, platform: string = process.platform): ResolvedPaths {
  return getServicePaths(system, isMcp ? 'mcp' : 'sync', platform)
}

// ── macOS LaunchAgent & LaunchDaemon ──────────────────────────────────

export function buildPlist(
  opts: Required<Pick<InstallDaemonOptions, 'workspaceId' | 'apiKey' | 'binaryPath' | 'controlPlaneUrl'>>,
  system = false
): string {
  const paths = getPaths(system, false, 'darwin')
  const argStrings: string[] = []

  if (opts.binaryPath.endsWith('.js') || opts.binaryPath.endsWith('.ts')) {
    argStrings.push(`    <string>${process.execPath}</string>`)
    argStrings.push(`    <string>${opts.binaryPath}</string>`)
  } else if (opts.binaryPath.includes('node') && !opts.binaryPath.endsWith('intutic')) {
    const scriptPath = process.argv[1]
    argStrings.push(`    <string>${opts.binaryPath}</string>`)
    argStrings.push(`    <string>${scriptPath}</string>`)
  } else {
    argStrings.push(`    <string>${opts.binaryPath}</string>`)
  }

  const runAtLoad = system ? '' : '\n  <key>RunAtLoad</key>\n  <true/>'

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${paths.label}</string>

  <key>ProgramArguments</key>
  <array>
${argStrings.join('\n')}
    <string>connect</string>
    <string>--workspace-id</string>
    <string>${opts.workspaceId}</string>
    <string>--api-key</string>
    <string>${opts.apiKey}</string>
    <string>--control-plane-url</string>
    <string>${opts.controlPlaneUrl}</string>
  </array>

  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>${runAtLoad}

  <key>StandardOutPath</key>
  <string>${paths.logPath}</string>
  <key>StandardErrorPath</key>
  <string>${paths.errPath}</string>

  <key>EnvironmentVariables</key>
  <dict>
    <key>INTUTIC_WORKSPACE_ID</key>
    <string>${opts.workspaceId}</string>
    <key>INTUTIC_API_KEY</key>
    <string>${opts.apiKey}</string>
    <key>INTUTIC_CONTROL_PLANE_URL</key>
    <string>${opts.controlPlaneUrl}</string>
  </dict>
</dict>
</plist>
`
}

/**
 * Resolve the argv used to launch the MCP daemon from a service definition.
 *
 * Both launchd and systemd exec the program directly rather than through a
 * shell, and neither searches PATH: launchd requires an absolute path in
 * `ProgramArguments[0]`, and systemd rejects a unit whose `ExecStart` does not
 * start with an absolute path. So `which` is run for its *output* — the
 * absolute location — not merely as a presence check.
 *
 * Falls back to running the bundled daemon entry point under the current Node
 * when `intutic-mcp-daemon` is not installed on PATH.
 */
function resolveMcpDaemonExec(daemonPath: string): string[] {
  const fallback = [process.execPath, daemonPath]
  try {
    // stderr is dropped so a "not found" message never reaches the CLI output;
    // `which` exits non-zero in that case and the catch below handles it.
    const resolved = execFileSync('which', ['intutic-mcp-daemon'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\n')[0]
      .trim()
    return path.isAbsolute(resolved) ? [resolved] : fallback
  } catch {
    return fallback
  }
}

export function buildMcpPlist(
  opts: Required<Pick<InstallDaemonOptions, 'workspaceId' | 'apiKey' | 'controlPlaneUrl'>>,
  system = false
): string {
  const paths = getPaths(system, true, 'darwin')
  const config = loadConfig()
  const workspaceRoot = config?.workspaceRoot ?? process.cwd()
  const daemonPath = path.join(workspaceRoot, 'packages', 'mcp-proxy', 'dist', 'daemon', 'index.js')

  const execArgs = resolveMcpDaemonExec(daemonPath)

  const programArgsXml = execArgs.map(arg => `    <string>${arg}</string>`).join('\n')
  const runAtLoad = system ? '' : '\n  <key>RunAtLoad</key>\n  <true/>'

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${paths.label}</string>

  <key>ProgramArguments</key>
  <array>
${programArgsXml}
  </array>

  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>${runAtLoad}

  <key>StandardOutPath</key>
  <string>${paths.logPath}</string>
  <key>StandardErrorPath</key>
  <string>${paths.errPath}</string>

  <key>EnvironmentVariables</key>
  <dict>
    <key>INTUTIC_WORKSPACE_ID</key>
    <string>${opts.workspaceId}</string>
    <key>INTUTIC_API_KEY</key>
    <string>${opts.apiKey}</string>
    <key>INTUTIC_CONTROL_PLANE_URL</key>
    <string>${opts.controlPlaneUrl}</string>
    <key>CONTROL_PLANE_URL</key>
    <string>${opts.controlPlaneUrl}</string>
  </dict>
</dict>
</plist>
`
}

function sanitizeConfigFile(rawContent: string): string {
  return rawContent
    .replace(/(INTUTIC_API_KEY\s*=\s*)([^\n]+)/gi, '$1***MASKED***')
    .replace(/(<key>INTUTIC_API_KEY<\/key>\s*<string>)([^<]+)/gi, '$1***MASKED***')
}

async function installMacos(
  opts: Required<Pick<InstallDaemonOptions, 'workspaceId' | 'apiKey' | 'binaryPath' | 'controlPlaneUrl'>>,
  system = false,
  dryRun = false
): Promise<void> {
  const paths = getPaths(system, false, 'darwin')
  if (!dryRun) {
    checkRootPrivileges(system, paths.targetPath)
  }
  const plist = buildPlist(opts, system)

  console.log(`\n📦 Installing macOS Launch${system ? 'Daemon' : 'Agent'}: ${paths.targetPath}`)
  console.log(`   Binary : ${opts.binaryPath}`)
  console.log(`   Workspace: ${opts.workspaceId}`)

  if (dryRun) {
    console.log('\n[dry-run] Would write plist:')
    console.log(sanitizeConfigFile(plist))
    return
  }

  await fs.mkdir(paths.targetDir, { recursive: true })
  await fs.mkdir(paths.logsDir, { recursive: true })

  try {
    execFileSync('launchctl', ['unload', '-w', paths.targetPath], { stdio: 'ignore' })
  } catch {
    // Best-effort: this unload exists only to release a previously installed
    // agent before its plist is overwritten. On a first install there is no
    // plist and nothing loaded, so launchctl exits non-zero — the expected
    // case, not a failure. A real problem surfaces at the `load` below, which
    // is deliberately not wrapped.
  }

  await fs.writeFile(paths.targetPath, plist, 'utf-8')
  execFileSync('launchctl', ['load', '-w', paths.targetPath])

  console.log(`\n✅ Launch${system ? 'Daemon' : 'Agent'} installed and started.`)
}

// ── Linux systemd ─────────────────────────────────────────────────────

export function buildUnit(
  opts: Required<Pick<InstallDaemonOptions, 'workspaceId' | 'apiKey' | 'binaryPath' | 'controlPlaneUrl'>>,
  system = false
): string {
  const paths = getPaths(system, false, 'linux')
  let execStart: string
  if (opts.binaryPath.endsWith('.js') || opts.binaryPath.endsWith('.ts')) {
    execStart = `${process.execPath} ${opts.binaryPath}`
  } else if (opts.binaryPath.includes('node') && !opts.binaryPath.endsWith('intutic')) {
    const scriptPath = process.argv[1]
    execStart = `${opts.binaryPath} ${scriptPath}`
  } else {
    execStart = opts.binaryPath
  }

  return `[Unit]
Description=Intutic Sync Daemon — Governance enforcement for AI agent harnesses
Documentation=https://docs.intutic.ai/daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${execStart} connect \\
  --workspace-id ${opts.workspaceId} \\
  --api-key ${opts.apiKey} \\
  --control-plane-url ${opts.controlPlaneUrl}

Restart=always
RestartSec=5

Environment=INTUTIC_WORKSPACE_ID=${opts.workspaceId}
Environment=INTUTIC_API_KEY=${opts.apiKey}
Environment=INTUTIC_CONTROL_PLANE_URL=${opts.controlPlaneUrl}

StandardOutput=append:${paths.logPath}
StandardError=append:${paths.errPath}

[Install]
WantedBy=${system ? 'multi-user.target' : 'default.target'}
`
}

export function buildMcpUnit(
  opts: Required<Pick<InstallDaemonOptions, 'workspaceId' | 'apiKey' | 'controlPlaneUrl'>>,
  system = false
): string {
  const paths = getPaths(system, true, 'linux')
  const config = loadConfig()
  const workspaceRoot = config?.workspaceRoot ?? process.cwd()
  const daemonPath = path.join(workspaceRoot, 'packages', 'mcp-proxy', 'dist', 'daemon', 'index.js')

  const execStart = resolveMcpDaemonExec(daemonPath).join(' ')

  return `[Unit]
Description=Intutic MCP Daemon — Persistent policy and telemetry cache for MCP harnesses
Documentation=https://docs.intutic.ai/daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${execStart}

Restart=always
RestartSec=5

Environment=INTUTIC_WORKSPACE_ID=${opts.workspaceId}
Environment=INTUTIC_API_KEY=${opts.apiKey}
Environment=INTUTIC_CONTROL_PLANE_URL=${opts.controlPlaneUrl}
Environment=CONTROL_PLANE_URL=${opts.controlPlaneUrl}

StandardOutput=append:${paths.logPath}
StandardError=append:${paths.errPath}

[Install]
WantedBy=${system ? 'multi-user.target' : 'default.target'}
`
}

// ── Standalone proxy ──────────────────────────────────────────────────

/**
 * The environment `intutic start` hands the proxy, as a service file has to
 * fix it: `PORT` always; `VALKEY_URL` when a Valkey was named, else
 * `INTUTIC_STANDALONE=1` so the proxy skips the probe and says why;
 * `UPSTREAM_URL` only when given. Insertion order is the order it is written.
 *
 * `INTUTIC_SANDBOX_LISTEN` asks for any free port (`:0`), which the proxy
 * reports and `intutic exec --sandbox` asks it for. Not the port after `PORT`
 * that `intutic start` looks for: a service cannot look, a taken port stops
 * the proxy on every restart, and 4001 is where the docs put a LiteLLM gateway.
 * On loopback only, not the Docker bridge `intutic start` adds on Linux: a
 * service that needed the bridge would not start on a boot where Docker comes
 * up later, or not at all.
 */
export function proxyServiceEnv(opts: ResolvedProxyOptions): Record<string, string> {
  return {
    PORT: opts.port,
    ...(opts.valkeyUrl ? { VALKEY_URL: opts.valkeyUrl } : { INTUTIC_STANDALONE: '1' }),
    ...(opts.upstreamUrl ? { UPSTREAM_URL: opts.upstreamUrl } : {}),
    // shortcut: the port changes when the service restarts, so a sandbox still running loses the proxy; fix the port here if runs must outlive a restart
    INTUTIC_SANDBOX_LISTEN: '127.0.0.1:0',
    ...(opts.egressMode ? { INTUTIC_EGRESS_MODE: opts.egressMode } : {}),
    ...(opts.egressAllow ? { INTUTIC_EGRESS_ALLOW: opts.egressAllow } : {}),
  }
}

/**
 * `--egress-mode` and `--egress-allow` as a service file can carry them, or
 * an error that says what is wrong. The mode is one of the three the proxy
 * knows: anything else stops it at every start, while the install reports
 * success. The service file takes the list as it is written, so only the
 * characters an allow list is made of go in: a space, a quote or a line break
 * would end the value or start another setting. No `*`: the proxy has no
 * wildcard, and `.example.com` is how a whole domain is written.
 */
export function serviceEgressOptions(
  opts: Pick<ProxyServiceOptions, 'egressMode' | 'egressAllow'>,
): Pick<ResolvedProxyOptions, 'egressMode' | 'egressAllow'> {
  const egressMode = opts.egressMode?.trim().toLowerCase() || undefined
  if (egressMode && !['off', 'monitor', 'enforce'].includes(egressMode)) {
    throw new Error(`--egress-mode '${opts.egressMode}' is not off, monitor or enforce`)
  }
  const egressAllow = opts.egressAllow?.trim() || undefined
  if (egressAllow && !/^[A-Za-z0-9.,:/_-]+$/.test(egressAllow)) {
    throw new Error(
      '--egress-allow takes host names, addresses and ranges separated by commas, with no spaces: letters, digits and . , : / _ - only. ' +
        'Write a whole domain as .example.com; the proxy has no * wildcard.',
    )
  }
  return { egressMode, egressAllow }
}

/** One line for the installer's output: what the service's proxy will let out. */
function egressSummary(opts: ResolvedProxyOptions): string {
  const mode = opts.egressMode ?? 'off (the default; --egress-mode sets it)'
  return opts.egressAllow ? `${mode}, allowing ${opts.egressAllow}` : `${mode}, no allow list (--egress-allow sets one)`
}

/**
 * The `systemctl` calls that put a proxy unit file into effect. `restart`, not
 * `enable --now`: that starts a stopped unit and leaves a running one on the
 * file it was started from, so installing again changed nothing until a reboot.
 */
export function proxySystemdSteps(system: boolean, unitName: string): string[][] {
  const scope = system ? [] : ['--user']
  return [[...scope, 'daemon-reload'], [...scope, 'enable', unitName], [...scope, 'restart', unitName]]
}

/**
 * Resolve the absolute `intutic-proxy` path a service file may reference.
 *
 * Same rule as `resolveMcpDaemonExec`: launchd and systemd exec the program
 * directly, do not search PATH, and refuse a relative `ExecStart`, so the PATH
 * shim `intutic start` falls back to is not usable here. An explicit path is
 * taken as given but must be absolute; otherwise the launcher's version-pinned
 * binary, then `which`. Nothing found is an error rather than a unit that
 * fails on its first start with a message only the log file sees.
 */
export function resolveProxyServiceBinary(explicit?: string): string {
  if (explicit) {
    if (!path.isAbsolute(explicit)) {
      throw new Error(`--binary-path must be absolute (a service file cannot search PATH): ${explicit}`)
    }
    return explicit
  }
  const pinned = localProxyBinary()
  if (pinned) return pinned
  try {
    const resolved = execFileSync('which', ['intutic-proxy'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\n')[0]
      .trim()
    if (path.isAbsolute(resolved)) return resolved
  } catch {
    // `which` exits non-zero when nothing is on PATH; handled by the throw below.
  }
  throw new Error(
    'Could not find the intutic-proxy binary. Install it with `npm install -g @intutic/proxy` ' +
    'or pass --binary-path /absolute/path/to/intutic-proxy.',
  )
}

export function buildProxyPlist(opts: ResolvedProxyOptions, system = false): string {
  const paths = getServicePaths(system, 'proxy', 'darwin')
  const runAtLoad = system ? '' : '\n  <key>RunAtLoad</key>\n  <true/>'
  const envXml = Object.entries(proxyServiceEnv(opts))
    .map(([k, v]) => `    <key>${k}</key>\n    <string>${v}</string>`)
    .join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${paths.label}</string>

  <key>ProgramArguments</key>
  <array>
    <string>${opts.binaryPath}</string>
  </array>

  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>${runAtLoad}

  <key>StandardOutPath</key>
  <string>${paths.logPath}</string>
  <key>StandardErrorPath</key>
  <string>${paths.errPath}</string>

  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
</dict>
</plist>
`
}

export function buildProxyUnit(opts: ResolvedProxyOptions, system = false): string {
  const paths = getServicePaths(system, 'proxy', 'linux')
  const envLines = Object.entries(proxyServiceEnv(opts))
    .map(([k, v]) => `Environment=${k}=${v}`)
    .join('\n')

  return `[Unit]
Description=Intutic Proxy — Standalone governed LLM gateway
Documentation=https://docs.intutic.ai/integrations/standalone
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${opts.binaryPath}

Restart=always
RestartSec=5

${envLines}

StandardOutput=append:${paths.logPath}
StandardError=append:${paths.errPath}

[Install]
WantedBy=${system ? 'multi-user.target' : 'default.target'}
`
}

async function installLinux(
  opts: Required<Pick<InstallDaemonOptions, 'workspaceId' | 'apiKey' | 'binaryPath' | 'controlPlaneUrl'>>,
  system = false,
  dryRun = false
): Promise<void> {
  const paths = getPaths(system, false, 'linux')
  if (!dryRun) {
    checkRootPrivileges(system, paths.targetPath)
  }
  const unit = buildUnit(opts, system)

  console.log(`\n📦 Installing systemd ${system ? 'system' : 'user'} unit: ${paths.targetPath}`)
  console.log(`   Binary : ${opts.binaryPath}`)
  console.log(`   Workspace: ${opts.workspaceId}`)

  if (dryRun) {
    console.log('\n[dry-run] Would write unit:')
    console.log(sanitizeConfigFile(unit))
    return
  }

  await fs.mkdir(paths.targetDir, { recursive: true })
  await fs.mkdir(paths.logsDir, { recursive: true })
  await fs.writeFile(paths.targetPath, unit, 'utf-8')

  const cmdArgs = system ? [] : ['--user']
  execFileSync('systemctl', [...cmdArgs, 'daemon-reload'])
  // `restart`, not `enable --now`: that leaves a running service on the unit
  // file it was started from, so installing again changed nothing.
  execFileSync('systemctl', [...cmdArgs, 'enable', paths.unitName!])
  execFileSync('systemctl', [...cmdArgs, 'restart', paths.unitName!])

  console.log(`\n✅ systemd ${system ? 'system' : 'user'} unit installed and started.`)
}

// ── Public API (sync-daemon) ──────────────────────────────────────────

export async function installDaemon(opts: InstallDaemonOptions): Promise<void> {
  const resolved = {
    workspaceId:     opts.workspaceId,
    apiKey:          opts.apiKey,
    binaryPath:      opts.binaryPath ?? process.execPath,
    controlPlaneUrl: opts.controlPlaneUrl ?? resolveControlPlaneUrl(),
  }
  const system = !!opts.system

  switch (process.platform) {
    case 'darwin':
      await installMacos(resolved, system, opts.dryRun)
      break
    case 'linux':
      await installLinux(resolved, system, opts.dryRun)
      break
    default:
      console.log(`\n⚠️  Platform '${process.platform}' is not supported by install-daemon.`)
  }
}

export async function uninstallDaemon(opts: UninstallDaemonOptions = {}): Promise<void> {
  const system = !!opts.system
  const paths = getPaths(system, false)
  if (!opts.dryRun) {
    checkRootPrivileges(system, paths.targetPath)
  }

  switch (process.platform) {
    case 'darwin': {
      console.log(`\n🗑  Removing Launch${system ? 'Daemon' : 'Agent'}: ${paths.targetPath}`)
      if (!opts.dryRun) {
        try {
          execFileSync('launchctl', ['unload', '-w', paths.targetPath], { stdio: 'ignore' })
        } catch {
          // Best-effort: uninstall is idempotent. launchctl exits non-zero when
          // the agent is already unloaded or was never loaded, and in both cases
          // the desired end state is reached. The plist removal below is what
          // actually has to happen, so it must not be skipped on this failure.
        }
        try {
          await fs.unlink(paths.targetPath)
        } catch {
          // Best-effort: ENOENT means an earlier uninstall already removed the
          // plist, which is success for this command. Other errors (EACCES on a
          // /Library/LaunchDaemons plist) are already pre-empted by the
          // checkRootPrivileges call above.
        }
      }
      console.log(`✅ Launch${system ? 'Daemon' : 'Agent'} removed.`)
      break
    }
    case 'linux': {
      console.log(`\n🗑  Removing systemd ${system ? 'system' : 'user'} unit: ${paths.targetPath}`)
      if (!opts.dryRun) {
        const cmdArgs = system ? [] : ['--user']
        try {
          execFileSync('systemctl', [...cmdArgs, 'disable', '--now', paths.unitName!], { stdio: 'ignore' })
        } catch {
          // Best-effort: `disable --now` exits non-zero when the unit is not
          // enabled, not loaded, or absent entirely — all of which mean the work
          // this call was going to do is already done. The unit file removal
          // below is the part that must still run.
        }
        try {
          await fs.unlink(paths.targetPath)
          execFileSync('systemctl', [...cmdArgs, 'daemon-reload'], { stdio: 'ignore' })
        } catch {
          // Best-effort: ENOENT means the unit file is already gone, and the
          // reload is deliberately inside the same block — if nothing was
          // removed there is no change for systemd to pick up.
        }
      }
      console.log(`✅ systemd ${system ? 'system' : 'user'} unit removed.`)
      break
    }
    default:
      console.log(`\n⚠️  Platform '${process.platform}' is not supported.`)
  }
}

export async function daemonStatus(): Promise<void> {
  switch (process.platform) {
    case 'darwin': {
      for (const system of [false, true]) {
        const paths = getPaths(system, false, 'darwin')
        const plistExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        const scopeStr = system ? 'System-level (LaunchDaemon)' : 'User-level (LaunchAgent)'
        if (plistExists) {
          console.log(`✅ Daemon: ${scopeStr} installed at ${paths.targetPath}`)
          try {
            execFileSync('launchctl', ['list', paths.label], { stdio: 'inherit' })
          } catch {
            console.log(`   ⚠️  ${scopeStr} plist file exists but is not loaded.`)
          }
        } else {
          console.log(`⬜ Daemon: ${scopeStr} not installed`)
        }
      }
      break
    }
    case 'linux': {
      for (const system of [false, true]) {
        const paths = getPaths(system, false, 'linux')
        const scopeStr = system ? 'System-level' : 'User-level'
        const cmdArgs = system ? [] : ['--user']
        try {
          console.log(`\n--- ${scopeStr} Status ---`)
          execFileSync('systemctl', [...cmdArgs, 'status', paths.unitName!], { stdio: 'inherit' })
        } catch {
          console.log(`⬜ Daemon: ${scopeStr} not running`)
        }
      }
      break
    }
  }
}

export async function daemonStop(): Promise<void> {
  switch (process.platform) {
    case 'darwin': {
      for (const system of [false, true]) {
        const paths = getPaths(system, false, 'darwin')
        const plistExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        if (plistExists) {
          console.log(`\n🛑 Stopping Launch${system ? 'Daemon' : 'Agent'}: ${paths.label}`)
          try {
            execFileSync('launchctl', ['unload', paths.targetPath], { stdio: 'ignore' })
            console.log(`✅ Successfully stopped ${system ? 'system' : 'user'} sync-daemon.`)
          } catch (e) {
            console.log(`❌ Failed to stop ${system ? 'system' : 'user'} sync-daemon: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      }
      break
    }
    case 'linux': {
      for (const system of [false, true]) {
        const paths = getPaths(system, false, 'linux')
        const unitExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        if (unitExists) {
          try {
            const cmdArgs = system ? [] : ['--user']
            execFileSync('systemctl', [...cmdArgs, 'stop', paths.unitName!], { stdio: 'ignore' })
            console.log(`✅ Successfully stopped ${system ? 'system' : 'user'} sync-daemon unit.`)
          } catch (e) {
            console.log(`❌ Failed to stop ${system ? 'system' : 'user'} sync-daemon unit: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      }
      break
    }
  }
}

export async function daemonStart(): Promise<void> {
  switch (process.platform) {
    case 'darwin': {
      for (const system of [false, true]) {
        const paths = getPaths(system, false, 'darwin')
        const plistExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        if (plistExists) {
          try {
            execFileSync('launchctl', ['load', '-w', paths.targetPath], { stdio: 'ignore' })
            console.log(`✅ Successfully started ${system ? 'system' : 'user'} sync-daemon.`)
          } catch (e) {
            console.log(`❌ Failed to start ${system ? 'system' : 'user'} sync-daemon: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      }
      break
    }
    case 'linux': {
      for (const system of [false, true]) {
        const paths = getPaths(system, false, 'linux')
        const unitExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        if (unitExists) {
          try {
            const cmdArgs = system ? [] : ['--user']
            execFileSync('systemctl', [...cmdArgs, 'start', paths.unitName!], { stdio: 'ignore' })
            console.log(`✅ Successfully started ${system ? 'system' : 'user'} sync-daemon unit.`)
          } catch (e) {
            console.log(`❌ Failed to start ${system ? 'system' : 'user'} sync-daemon unit: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      }
      break
    }
  }
}

// ── Public API (mcp-daemon) ──────────────────────────────────────────

export async function installMcpDaemon(opts: InstallDaemonOptions): Promise<void> {
  const resolved = {
    workspaceId:     opts.workspaceId,
    apiKey:          opts.apiKey,
    controlPlaneUrl: opts.controlPlaneUrl ?? resolveControlPlaneUrl(),
  }
  const system = !!opts.system

  switch (process.platform) {
    case 'darwin': {
      const paths = getPaths(system, true, 'darwin')
      if (!opts.dryRun) {
        checkRootPrivileges(system, paths.targetPath)
      }
      const plist = buildMcpPlist(resolved, system)
      console.log(`\n📦 Installing MCP macOS Launch${system ? 'Daemon' : 'Agent'}: ${paths.targetPath}`)
      if (opts.dryRun) {
        console.log('\n[dry-run] Would write plist:')
        console.log(sanitizeConfigFile(plist))
        return
      }
      await fs.mkdir(paths.targetDir, { recursive: true })
      await fs.mkdir(paths.logsDir, { recursive: true })
      try {
        execFileSync('launchctl', ['unload', '-w', paths.targetPath], { stdio: 'ignore' })
      } catch {
        // Best-effort: releases a previously installed MCP agent before its
        // plist is overwritten. Nothing is loaded on a first install, so a
        // non-zero exit here is the normal path. The `load` below is unwrapped
        // and will report a genuine failure.
      }
      await fs.writeFile(paths.targetPath, plist, 'utf-8')
      execFileSync('launchctl', ['load', '-w', paths.targetPath])
      console.log(`\n✅ MCP Launch${system ? 'Daemon' : 'Agent'} installed and started.`)
      break
    }
    case 'linux': {
      const paths = getPaths(system, true, 'linux')
      if (!opts.dryRun) {
        checkRootPrivileges(system, paths.targetPath)
      }
      const unit = buildMcpUnit(resolved, system)
      console.log(`\n📦 Installing MCP systemd ${system ? 'system' : 'user'} unit: ${paths.targetPath}`)
      if (opts.dryRun) {
        console.log('\n[dry-run] Would write unit:')
        console.log(sanitizeConfigFile(unit))
        return
      }
      await fs.mkdir(paths.targetDir, { recursive: true })
      await fs.mkdir(paths.logsDir, { recursive: true })
      await fs.writeFile(paths.targetPath, unit, 'utf-8')
      const cmdArgs = system ? [] : ['--user']
      execFileSync('systemctl', [...cmdArgs, 'daemon-reload'])
      // `restart`, not `enable --now`: see installLinux.
      execFileSync('systemctl', [...cmdArgs, 'enable', paths.unitName!])
      execFileSync('systemctl', [...cmdArgs, 'restart', paths.unitName!])
      console.log(`\n✅ MCP systemd ${system ? 'system' : 'user'} unit installed and started.`)
      break
    }
    default:
      console.log(`\n⚠️  Platform '${process.platform}' not supported.`)
  }
}

export async function uninstallMcpDaemon(opts: UninstallDaemonOptions = {}): Promise<void> {
  const system = !!opts.system
  const paths = getPaths(system, true)
  if (!opts.dryRun) {
    checkRootPrivileges(system, paths.targetPath)
  }

  switch (process.platform) {
    case 'darwin': {
      console.log(`\n🗑  Removing MCP Launch${system ? 'Daemon' : 'Agent'}: ${paths.targetPath}`)
      if (!opts.dryRun) {
        try {
          execFileSync('launchctl', ['unload', '-w', paths.targetPath], { stdio: 'ignore' })
        } catch {
          // Best-effort: uninstall is idempotent. An MCP agent that is already
          // unloaded (or never was) makes launchctl exit non-zero while leaving
          // the desired end state in place, and the plist removal below still
          // has to run.
        }
        try {
          await fs.unlink(paths.targetPath)
        } catch {
          // Best-effort: ENOENT means a previous uninstall already removed the
          // plist, which is the outcome this command wants. Permission failures
          // on the /Library/LaunchDaemons copy are pre-empted by the
          // checkRootPrivileges call above.
        }
      }
      console.log(`✅ MCP Launch${system ? 'Daemon' : 'Agent'} removed.`)
      break
    }
    case 'linux': {
      console.log(`\n🗑  Removing MCP systemd ${system ? 'system' : 'user'} unit: ${paths.targetPath}`)
      if (!opts.dryRun) {
        const cmdArgs = system ? [] : ['--user']
        try {
          execFileSync('systemctl', [...cmdArgs, 'disable', '--now', paths.unitName!], { stdio: 'ignore' })
        } catch {
          // Best-effort: a unit that is not enabled, not loaded, or absent makes
          // `disable --now` exit non-zero, and each of those already satisfies
          // what this call was for. Removal of the unit file below must not be
          // skipped because of it.
        }
        try {
          await fs.unlink(paths.targetPath)
          execFileSync('systemctl', [...cmdArgs, 'daemon-reload'], { stdio: 'ignore' })
        } catch {
          // Best-effort: ENOENT means the unit file is already gone. The reload
          // shares this block on purpose — with nothing removed there is no
          // change for systemd to reload.
        }
      }
      console.log(`✅ MCP systemd ${system ? 'system' : 'user'} unit removed.`)
      break
    }
  }
}

export async function mcpDaemonStatus(): Promise<void> {
  switch (process.platform) {
    case 'darwin': {
      for (const system of [false, true]) {
        const paths = getPaths(system, true, 'darwin')
        const plistExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        const scopeStr = system ? 'System-level (LaunchDaemon)' : 'User-level (LaunchAgent)'
        if (plistExists) {
          console.log(`✅ MCP Daemon: ${scopeStr} installed at ${paths.targetPath}`)
          try {
            execFileSync('launchctl', ['list', paths.label], { stdio: 'inherit' })
          } catch {
            console.log(`   ⚠️  MCP ${scopeStr} plist exists but is not loaded.`)
          }
        } else {
          console.log(`⬜ MCP Daemon: ${scopeStr} not installed`)
        }
      }
      break
    }
    case 'linux': {
      for (const system of [false, true]) {
        const paths = getPaths(system, true, 'linux')
        const scopeStr = system ? 'System-level' : 'User-level'
        const cmdArgs = system ? [] : ['--user']
        try {
          console.log(`\n--- MCP ${scopeStr} Status ---`)
          execFileSync('systemctl', [...cmdArgs, 'status', paths.unitName!], { stdio: 'inherit' })
        } catch {
          console.log(`⬜ MCP Daemon: ${scopeStr} not running`)
        }
      }
      break
    }
  }
}

export async function mcpDaemonStop(): Promise<void> {
  switch (process.platform) {
    case 'darwin': {
      for (const system of [false, true]) {
        const paths = getPaths(system, true, 'darwin')
        const plistExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        if (plistExists) {
          console.log(`\n🛑 Stopping MCP Launch${system ? 'Daemon' : 'Agent'}: ${paths.label}`)
          try {
            execFileSync('launchctl', ['unload', paths.targetPath], { stdio: 'ignore' })
            console.log(`✅ Successfully stopped MCP Launch${system ? 'Daemon' : 'Agent'}.`)
          } catch (e) {
            console.log(`❌ Failed to stop MCP Launch${system ? 'Daemon' : 'Agent'}: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      }
      break
    }
    case 'linux': {
      for (const system of [false, true]) {
        const paths = getPaths(system, true, 'linux')
        const unitExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        if (unitExists) {
          try {
            const cmdArgs = system ? [] : ['--user']
            execFileSync('systemctl', [...cmdArgs, 'stop', paths.unitName!], { stdio: 'ignore' })
            console.log(`✅ Successfully stopped MCP ${system ? 'system' : 'user'} unit.`)
          } catch (e) {
            console.log(`❌ Failed to stop MCP ${system ? 'system' : 'user'} unit: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      }
      break
    }
  }
}

export async function mcpDaemonStart(): Promise<void> {
  switch (process.platform) {
    case 'darwin': {
      for (const system of [false, true]) {
        const paths = getPaths(system, true, 'darwin')
        const plistExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        if (plistExists) {
          try {
            execFileSync('launchctl', ['load', '-w', paths.targetPath], { stdio: 'ignore' })
            console.log(`✅ Successfully started MCP Launch${system ? 'Daemon' : 'Agent'}.`)
          } catch (e) {
            console.log(`❌ Failed to start MCP Launch${system ? 'Daemon' : 'Agent'}: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      }
      break
    }
    case 'linux': {
      for (const system of [false, true]) {
        const paths = getPaths(system, true, 'linux')
        const unitExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        if (unitExists) {
          try {
            const cmdArgs = system ? [] : ['--user']
            execFileSync('systemctl', [...cmdArgs, 'start', paths.unitName!], { stdio: 'ignore' })
            console.log(`✅ Successfully started MCP ${system ? 'system' : 'user'} unit.`)
          } catch (e) {
            console.log(`❌ Failed to start MCP ${system ? 'system' : 'user'} unit: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      }
      break
    }
  }
}

/**
 * `intutic daemon status|stop|start --proxy` — the same three verbs the
 * sync daemon and the MCP daemon have, for the standalone proxy service
 * `installProxyService` writes. Both scopes are checked, as for the others:
 * a user-level LaunchAgent and a system-level LaunchDaemon can coexist.
 */
export async function proxyServiceStatus(): Promise<void> {
  switch (process.platform) {
    case 'darwin': {
      for (const system of [false, true]) {
        const paths = getServicePaths(system, 'proxy', 'darwin')
        const plistExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        const scopeStr = system ? 'System-level (LaunchDaemon)' : 'User-level (LaunchAgent)'
        if (plistExists) {
          console.log(`✅ Proxy: ${scopeStr} installed at ${paths.targetPath}`)
          try {
            execFileSync('launchctl', ['list', paths.label], { stdio: 'inherit' })
          } catch {
            console.log(`   ⚠️  Proxy ${scopeStr} plist exists but is not loaded.`)
          }
        } else {
          console.log(`⬜ Proxy: ${scopeStr} not installed`)
        }
      }
      break
    }
    case 'linux': {
      for (const system of [false, true]) {
        const paths = getServicePaths(system, 'proxy', 'linux')
        const scopeStr = system ? 'System-level' : 'User-level'
        const cmdArgs = system ? [] : ['--user']
        try {
          console.log(`\n--- Proxy ${scopeStr} Status ---`)
          execFileSync('systemctl', [...cmdArgs, 'status', paths.unitName!], { stdio: 'inherit' })
        } catch {
          console.log(`⬜ Proxy: ${scopeStr} not running`)
        }
      }
      break
    }
  }
}

export async function proxyServiceStop(): Promise<void> {
  switch (process.platform) {
    case 'darwin': {
      for (const system of [false, true]) {
        const paths = getServicePaths(system, 'proxy', 'darwin')
        const plistExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        if (plistExists) {
          console.log(`\n🛑 Stopping proxy Launch${system ? 'Daemon' : 'Agent'}: ${paths.label}`)
          try {
            execFileSync('launchctl', ['unload', paths.targetPath], { stdio: 'ignore' })
            console.log(`✅ Successfully stopped proxy Launch${system ? 'Daemon' : 'Agent'}.`)
          } catch (e) {
            console.log(`❌ Failed to stop proxy Launch${system ? 'Daemon' : 'Agent'}: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      }
      break
    }
    case 'linux': {
      for (const system of [false, true]) {
        const paths = getServicePaths(system, 'proxy', 'linux')
        const unitExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        if (unitExists) {
          try {
            const cmdArgs = system ? [] : ['--user']
            execFileSync('systemctl', [...cmdArgs, 'stop', paths.unitName!], { stdio: 'ignore' })
            console.log(`✅ Successfully stopped proxy ${system ? 'system' : 'user'} unit.`)
          } catch (e) {
            console.log(`❌ Failed to stop proxy ${system ? 'system' : 'user'} unit: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      }
      break
    }
  }
}

export async function proxyServiceStart(): Promise<void> {
  switch (process.platform) {
    case 'darwin': {
      for (const system of [false, true]) {
        const paths = getServicePaths(system, 'proxy', 'darwin')
        const plistExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        if (plistExists) {
          try {
            execFileSync('launchctl', ['load', '-w', paths.targetPath], { stdio: 'ignore' })
            console.log(`✅ Successfully started proxy Launch${system ? 'Daemon' : 'Agent'}.`)
          } catch (e) {
            console.log(`❌ Failed to start proxy Launch${system ? 'Daemon' : 'Agent'}: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      }
      break
    }
    case 'linux': {
      for (const system of [false, true]) {
        const paths = getServicePaths(system, 'proxy', 'linux')
        const unitExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        if (unitExists) {
          try {
            const cmdArgs = system ? [] : ['--user']
            execFileSync('systemctl', [...cmdArgs, 'start', paths.unitName!], { stdio: 'ignore' })
            console.log(`✅ Successfully started proxy ${system ? 'system' : 'user'} unit.`)
          } catch (e) {
            console.log(`❌ Failed to start proxy ${system ? 'system' : 'user'} unit: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      }
      break
    }
  }
}

// ── Public API (standalone proxy) ────────────────────────────────────

export async function installProxyService(opts: ProxyServiceOptions = {}): Promise<void> {
  const resolved: ResolvedProxyOptions = {
    binaryPath:  resolveProxyServiceBinary(opts.binaryPath),
    port:        opts.port ?? String(localProxyPort()),
    valkeyUrl:   opts.valkeyUrl,
    upstreamUrl: opts.upstreamUrl,
    ...serviceEgressOptions(opts),
  }
  const system = !!opts.system
  const mode = resolved.valkeyUrl ? `Valkey ${resolved.valkeyUrl}` : 'standalone (INTUTIC_STANDALONE=1)'

  switch (process.platform) {
    case 'darwin': {
      const paths = getServicePaths(system, 'proxy', 'darwin')
      if (!opts.dryRun) {
        checkRootPrivileges(system, paths.targetPath)
      }
      const plist = buildProxyPlist(resolved, system)
      console.log(`\n📦 Installing proxy macOS Launch${system ? 'Daemon' : 'Agent'}: ${paths.targetPath}`)
      console.log(`   Binary : ${resolved.binaryPath}`)
      console.log(`   Egress : ${egressSummary(resolved)}`)
      console.log(`   Port   : ${resolved.port} — ${mode}`)
      if (opts.dryRun) {
        console.log('\n[dry-run] Would write plist:')
        console.log(plist)
        return
      }
      await fs.mkdir(paths.targetDir, { recursive: true })
      await fs.mkdir(paths.logsDir, { recursive: true })
      try {
        execFileSync('launchctl', ['unload', '-w', paths.targetPath], { stdio: 'ignore' })
      } catch {
        // Best-effort: releases a previously installed proxy agent before its
        // plist is overwritten. Nothing is loaded on a first install, so a
        // non-zero exit here is the normal path. The `load` below is unwrapped
        // and will report a genuine failure.
      }
      await fs.writeFile(paths.targetPath, plist, 'utf-8')
      execFileSync('launchctl', ['load', '-w', paths.targetPath])
      console.log(`\n✅ Proxy Launch${system ? 'Daemon' : 'Agent'} installed and started.`)
      break
    }
    case 'linux': {
      const paths = getServicePaths(system, 'proxy', 'linux')
      if (!opts.dryRun) {
        checkRootPrivileges(system, paths.targetPath)
      }
      const unit = buildProxyUnit(resolved, system)
      console.log(`\n📦 Installing proxy systemd ${system ? 'system' : 'user'} unit: ${paths.targetPath}`)
      console.log(`   Binary : ${resolved.binaryPath}`)
      console.log(`   Egress : ${egressSummary(resolved)}`)
      console.log(`   Port   : ${resolved.port} — ${mode}`)
      if (opts.dryRun) {
        console.log('\n[dry-run] Would write unit:')
        console.log(unit)
        return
      }
      await fs.mkdir(paths.targetDir, { recursive: true })
      await fs.mkdir(paths.logsDir, { recursive: true })
      await fs.writeFile(paths.targetPath, unit, 'utf-8')
      for (const step of proxySystemdSteps(system, paths.unitName!)) execFileSync('systemctl', step)
      console.log(`\n✅ Proxy systemd ${system ? 'system' : 'user'} unit installed and started.`)
      break
    }
    default:
      console.log(`\n⚠️  Platform '${process.platform}' not supported.`)
  }
}

export async function uninstallProxyService(opts: UninstallDaemonOptions = {}): Promise<void> {
  const system = !!opts.system
  const paths = getServicePaths(system, 'proxy')
  if (!opts.dryRun) {
    checkRootPrivileges(system, paths.targetPath)
  }

  switch (process.platform) {
    case 'darwin': {
      console.log(`\n🗑  Removing proxy Launch${system ? 'Daemon' : 'Agent'}: ${paths.targetPath}`)
      if (!opts.dryRun) {
        try {
          execFileSync('launchctl', ['unload', '-w', paths.targetPath], { stdio: 'ignore' })
        } catch {
          // Best-effort: uninstall is idempotent. An agent that is already
          // unloaded (or never was) makes launchctl exit non-zero while leaving
          // the desired end state in place, and the plist removal below still
          // has to run.
        }
        try {
          await fs.unlink(paths.targetPath)
        } catch {
          // Best-effort: ENOENT means a previous uninstall already removed the
          // plist, which is the outcome this command wants. Permission failures
          // on the /Library/LaunchDaemons copy are pre-empted by the
          // checkRootPrivileges call above.
        }
      }
      console.log(`✅ Proxy Launch${system ? 'Daemon' : 'Agent'} removed.`)
      break
    }
    case 'linux': {
      console.log(`\n🗑  Removing proxy systemd ${system ? 'system' : 'user'} unit: ${paths.targetPath}`)
      if (!opts.dryRun) {
        const cmdArgs = system ? [] : ['--user']
        try {
          execFileSync('systemctl', [...cmdArgs, 'disable', '--now', paths.unitName!], { stdio: 'ignore' })
        } catch {
          // Best-effort: a unit that is not enabled, not loaded, or absent makes
          // `disable --now` exit non-zero, and each of those already satisfies
          // what this call was for. Removal of the unit file below must not be
          // skipped because of it.
        }
        try {
          await fs.unlink(paths.targetPath)
          execFileSync('systemctl', [...cmdArgs, 'daemon-reload'], { stdio: 'ignore' })
        } catch {
          // Best-effort: ENOENT means the unit file is already gone. The reload
          // shares this block on purpose — with nothing removed there is no
          // change for systemd to reload.
        }
      }
      console.log(`✅ Proxy systemd ${system ? 'system' : 'user'} unit removed.`)
      break
    }
    default:
      console.log(`\n⚠️  Platform '${process.platform}' is not supported.`)
  }
}
