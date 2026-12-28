/**
 * install-daemon.ts — System-level sync-daemon, mcp-daemon, proxy & gates persistence installer.
 *
 * Registers the Intutic sync-daemon, mcp-daemon, the standalone `intutic-proxy`
 * binary, or `intutic gates watch` as services so they auto-start on login/boot and restart
 * automatically on any exit.
 *
 * Platform support:
 *   - macOS : LaunchAgent/LaunchDaemon (LaunchDaemon requires root/system flag)
 *   - Linux : systemd user/system service (system service requires root/system flag)
 *   - Windows: `intutic gates watch` only, as a scheduled task
 *
 * WS-5 — Q3 Layer 4 (LaunchAgent / systemd persistence) & WS-5MCP
 *
 * @module
 */

import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { existsSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { gitBash } from '@intutic/sync-daemon'
import { loadConfig } from '../config/store.js'
import { resolveControlPlaneUrl } from '../config/paths.js'
import { localProxyBinary } from '../lib/proxyBinary.js'
import { localProxyPort } from '../lib/localProxy.js'
import { compile } from '../lib/lockWindows.js'
import { systemGates, type GatedUser } from '../lib/systemGates.js'
import { KEEPER } from '../lib/watchWindows.js'
import { addTask, endTask, hasTask, ownSid, removeTask, startTask, stopTask, system32, SYSTEM_SID } from '../lib/windowsTask.js'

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

/** The processes this file can supervise. */
export type ServiceTarget = 'sync' | 'mcp' | 'proxy' | 'gates'

/** The two that need no control plane. */
export type StandaloneTarget = 'proxy' | 'gates'

const SERVICE_NAMES: Record<ServiceTarget, { label: string; unitName: string; logStem: string }> = {
  sync:  { label: 'ai.intutic.sync-daemon', unitName: 'intutic-sync-daemon.service', logStem: 'sync-daemon' },
  mcp:   { label: 'ai.intutic.mcp-daemon',  unitName: 'intutic-mcp-daemon.service',  logStem: 'mcp-daemon' },
  proxy: { label: 'ai.intutic.proxy',       unitName: 'intutic-proxy.service',       logStem: 'proxy' },
  gates: { label: 'ai.intutic.gates',       unitName: 'intutic-gates.service',       logStem: 'gates' },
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
  } else if (platform === 'win32') {
    // The system's has no script: the task starts its program (lib/watchWindows.ts).
    const dir = system ? path.join(process.env.ProgramData || 'C:\\ProgramData', 'Intutic', 'system-gates') : path.join(os.homedir(), '.intutic', 'services')
    const logsDir = system ? dir : path.join(os.homedir(), '.intutic', 'logs')
    return {
      // Every user's tasks are in one list.
      label: system ? label : `${label}.${os.userInfo().username}`,
      targetDir: dir,
      targetPath: path.join(dir, system && target === 'gates' ? 'keep.exe' : `${label}.cmd`),
      logsDir,
      logPath: path.join(logsDir, `${logStem}.log`),
      errPath: path.join(logsDir, `${logStem}.log`),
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

/** What a service file needs to run one of the standalone processes. */
interface ServiceProcess {
  target: StandaloneTarget
  description: string
  docs: string
  argv: string[]
  env: Record<string, string>
  /** Further lines for the `[Service]` section of a systemd unit. */
  unit?: string[]
}

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;')

/** One word of a unit file: `%` starts a specifier there, and a space ends a word that is not quoted. */
const unitWord = (word: string) => {
  const plain = word.replace(/%/g, '%%')
  return /[\s"\\]/.test(plain) ? `"${plain.replace(/["\\]/g, '\\$&')}"` : plain
}

function servicePlist(p: ServiceProcess, system: boolean): string {
  const paths = getServicePaths(system, p.target, 'darwin')
  const runAtLoad = system ? '' : '\n  <key>RunAtLoad</key>\n  <true/>'
  const envXml = Object.entries(p.env)
    .map(([k, v]) => `    <key>${k}</key>\n    <string>${xml(v)}</string>`)
    .join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${paths.label}</string>

  <key>ProgramArguments</key>
  <array>
${p.argv.map((arg) => `    <string>${xml(arg)}</string>`).join('\n')}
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

function serviceUnit(p: ServiceProcess, system: boolean): string {
  const paths = getServicePaths(system, p.target, 'linux')
  const envLines = Object.entries(p.env)
    .map(([k, v]) => `Environment=${unitWord(`${k}=${v}`)}`)
    .join('\n')

  return `[Unit]
Description=${p.description}
Documentation=${p.docs}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${p.argv.map(unitWord).join(' ')}

Restart=always
RestartSec=5

${envLines}

StandardOutput=append:${paths.logPath}
StandardError=append:${paths.errPath}
${(p.unit ?? []).map((line) => `${line}\n`).join('')}
[Install]
WantedBy=${system ? 'multi-user.target' : 'default.target'}
`
}

/** One word of a batch file: `%` starts a variable there. */
const batchWord = (word: string) => `"${word.replace(/%/g, '%%')}"`

/** What a scheduled task of the user's runs: the process, again five seconds after it has ended. */
function serviceScript(p: ServiceProcess): string {
  const { logPath } = getServicePaths(false, p.target, 'win32')
  return [
    '@echo off',
    // This file is UTF-8, and so may a folder's name be.
    'chcp 65001 >nul',
    ...Object.entries(p.env).map(([k, v]) => `set ${batchWord(`${k}=${v}`)}`),
    ':again',
    `${p.argv.map(batchWord).join(' ')} >>${batchWord(logPath)} 2>&1`,
    `${batchWord(system32('ping.exe'))} -n 6 127.0.0.1 >nul`,
    'goto again',
    '',
  ].join('\r\n')
}

const proxyProcess = (opts: ResolvedProxyOptions): ServiceProcess => ({
  target: 'proxy',
  description: 'Intutic Proxy — Standalone governed LLM gateway',
  docs: 'https://docs.intutic.ai/integrations/standalone',
  argv: [opts.binaryPath],
  env: proxyServiceEnv(opts),
})

export const buildProxyPlist = (opts: ResolvedProxyOptions, system = false): string => servicePlist(proxyProcess(opts), system)
export const buildProxyUnit = (opts: ResolvedProxyOptions, system = false): string => serviceUnit(proxyProcess(opts), system)

/** How the gates service starts this CLI, and what it takes from the shell that installed it. */
export interface GatesServiceOptions {
  argv: string[]
  env: Record<string, string>
}

const gatesProcess = (opts: GatesServiceOptions): ServiceProcess => ({
  target: 'gates',
  description: 'Intutic — keeps the local hook gates in force',
  docs: 'https://docs.intutic.ai/reference/cli',
  argv: [...opts.argv, 'gates', 'watch'],
  env: opts.env,
})

export const buildGatesPlist = (opts: GatesServiceOptions): string => servicePlist(gatesProcess(opts), false)
export const buildGatesUnit = (opts: GatesServiceOptions): string => serviceUnit(gatesProcess(opts), false)
export const buildGatesScript = (opts: GatesServiceOptions): string => serviceScript(gatesProcess(opts))

/** The variables that say where a harness keeps the files the gates are in; a service has none of the shell's. */
const HARNESS_HOME_VARIABLES = ['CODEX_HOME', 'DSH_HOME', 'XDG_CONFIG_HOME', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCLAW_WORKSPACE_DIR']

/**
 * This CLI, as a service file can start it. The Node on PATH when it is the
 * one running: Homebrew's own path has the version in it, and the next upgrade
 * would leave the service without a program.
 */
export function thisCli(): string[] {
  const here = realpathSync(process.execPath)
  const onPath = (process.env.PATH ?? '').split(path.delimiter).map((dir) => path.join(dir, 'node'))
  const node = onPath.find((file) => {
    try {
      return path.isAbsolute(file) && realpathSync(file) === here
    } catch {
      return false
    }
  })
  return [node ?? process.execPath, path.resolve(process.argv[1]!)]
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

const TITLE: Record<StandaloneTarget, string> = { proxy: 'Proxy', gates: 'Gates' }

/**
 * `intutic daemon status|stop|start --proxy|--gates` — the same three verbs
 * the sync daemon and the MCP daemon have, for the services
 * `installProxyService` and `installGatesService` write. Both scopes are checked, as for the others:
 * a user-level LaunchAgent and a system-level LaunchDaemon can coexist.
 */
export async function standaloneServiceStatus(target: StandaloneTarget): Promise<void> {
  switch (process.platform) {
    case 'darwin': {
      for (const system of [false, true]) {
        const paths = getServicePaths(system, target, 'darwin')
        const plistExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        const scopeStr = system ? 'System-level (LaunchDaemon)' : 'User-level (LaunchAgent)'
        if (plistExists) {
          console.log(`✅ ${TITLE[target]}: ${scopeStr} installed at ${paths.targetPath}`)
          try {
            execFileSync('launchctl', ['list', paths.label], { stdio: 'inherit' })
          } catch {
            console.log(`   ⚠️  ${TITLE[target]} ${scopeStr} plist exists but is not loaded.`)
          }
        } else {
          console.log(`⬜ ${TITLE[target]}: ${scopeStr} not installed`)
        }
      }
      break
    }
    case 'linux': {
      for (const system of [false, true]) {
        const paths = getServicePaths(system, target, 'linux')
        const scopeStr = system ? 'System-level' : 'User-level'
        const cmdArgs = system ? [] : ['--user']
        try {
          console.log(`\n--- ${TITLE[target]} ${scopeStr} Status ---`)
          execFileSync('systemctl', [...cmdArgs, 'status', paths.unitName!], { stdio: 'inherit' })
        } catch {
          console.log(`⬜ ${TITLE[target]}: ${scopeStr} not running`)
        }
      }
      break
    }
    case 'win32': {
      for (const system of [false, true]) {
        const { label } = getServicePaths(system, target)
        console.log(`\n--- ${TITLE[target]} ${system ? 'System-level' : 'User-level'} Status ---`)
        if (hasTask(label)) execFileSync(system32('schtasks.exe'), ['/query', '/tn', label, '/fo', 'list'], { stdio: 'inherit' })
        else console.log(`⬜ ${TITLE[target]}: not installed`)
      }
      break
    }
  }
}

export async function standaloneServiceStop(target: StandaloneTarget): Promise<void> {
  switch (process.platform) {
    case 'darwin': {
      for (const system of [false, true]) {
        const paths = getServicePaths(system, target, 'darwin')
        const plistExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        if (plistExists) {
          console.log(`\n🛑 Stopping ${target} Launch${system ? 'Daemon' : 'Agent'}: ${paths.label}`)
          try {
            execFileSync('launchctl', ['unload', paths.targetPath], { stdio: 'ignore' })
            console.log(`✅ Successfully stopped ${target} Launch${system ? 'Daemon' : 'Agent'}.`)
          } catch (e) {
            console.log(`❌ Failed to stop ${target} Launch${system ? 'Daemon' : 'Agent'}: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      }
      break
    }
    case 'linux': {
      for (const system of [false, true]) {
        const paths = getServicePaths(system, target, 'linux')
        const unitExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        if (unitExists) {
          try {
            const cmdArgs = system ? [] : ['--user']
            execFileSync('systemctl', [...cmdArgs, 'stop', paths.unitName!], { stdio: 'ignore' })
            console.log(`✅ Successfully stopped ${target} ${system ? 'system' : 'user'} unit.`)
          } catch (e) {
            console.log(`❌ Failed to stop ${target} ${system ? 'system' : 'user'} unit: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      }
      break
    }
    case 'win32': {
      const paths = getServicePaths(false, target)
      if (!hasTask(paths.label)) break
      stopTask(paths.label, paths.targetPath)
      console.log(`✅ Successfully stopped the ${target} task.`)
      break
    }
  }
}

export async function standaloneServiceStart(target: StandaloneTarget): Promise<void> {
  switch (process.platform) {
    case 'darwin': {
      for (const system of [false, true]) {
        const paths = getServicePaths(system, target, 'darwin')
        const plistExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        if (plistExists) {
          try {
            execFileSync('launchctl', ['load', '-w', paths.targetPath], { stdio: 'ignore' })
            console.log(`✅ Successfully started ${target} Launch${system ? 'Daemon' : 'Agent'}.`)
          } catch (e) {
            console.log(`❌ Failed to start ${target} Launch${system ? 'Daemon' : 'Agent'}: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      }
      break
    }
    case 'linux': {
      for (const system of [false, true]) {
        const paths = getServicePaths(system, target, 'linux')
        const unitExists = await fs.access(paths.targetPath).then(() => true).catch(() => false)
        if (unitExists) {
          try {
            const cmdArgs = system ? [] : ['--user']
            execFileSync('systemctl', [...cmdArgs, 'start', paths.unitName!], { stdio: 'ignore' })
            console.log(`✅ Successfully started ${target} ${system ? 'system' : 'user'} unit.`)
          } catch (e) {
            console.log(`❌ Failed to start ${target} ${system ? 'system' : 'user'} unit: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
      }
      break
    }
    case 'win32': {
      const paths = getServicePaths(false, target)
      if (!hasTask(paths.label)) break
      startTask(paths.label)
      console.log(`✅ Successfully started the ${target} task.`)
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
  const mode = resolved.valkeyUrl ? `Valkey ${resolved.valkeyUrl}` : 'standalone (INTUTIC_STANDALONE=1)'
  await installStandaloneService(proxyProcess(resolved), opts, [
    `Binary : ${resolved.binaryPath}`,
    `Egress : ${egressSummary(resolved)}`,
    `Port   : ${resolved.port} — ${mode}`,
  ])
}

/**
 * `intutic daemon install --gates`: `intutic gates watch` as a service of this
 * user, so the local gates are kept in force whether or not an Intutic command
 * runs. It needs no `gates install` first, and waits for one.
 */
export async function installGatesService(opts: { dryRun?: boolean } = {}): Promise<void> {
  const env = Object.fromEntries(HARNESS_HOME_VARIABLES.flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])))
  const gates = gatesProcess({ argv: thisCli(), env })
  await installStandaloneService(gates, opts, [`Runs   : ${gates.argv.join(' ')}`])
}

/**
 * The service `sudo intutic gates install --system` leaves behind: the bundled
 * watcher (systemWatch.ts), started as root by files only root can change.
 */
export async function installSystemGatesService(opts: {
  node: string; script: string; env: Record<string, string>; user: GatedUser; workspaceRoot: string; settings: ServiceSettings
}): Promise<void> {
  const { homes } = opts.settings
  if (process.platform === 'win32') return installKeeper(opts)
  await installStandaloneService(
    {
      target: 'gates',
      description: 'Intutic — keeps the hook gates in force, for the user an administrator named',
      docs: 'https://docs.intutic.ai/reference/cli',
      argv: [opts.node, opts.script],
      // Another thread of io_uring would keep the rights the process set aside.
      env: { ...homes, ...opts.env, HOME: opts.user.home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LOG_LEVEL: 'warn', UV_USE_IO_URING: '0' },
      unit: [
        'NoNewPrivileges=yes',
        'CapabilityBoundingSet=CAP_SETUID CAP_SETGID',
        'ProtectSystem=strict',
        `ReadWritePaths=${[opts.user.home, opts.workspaceRoot, ...Object.values(homes)].map((dir) => unitWord(`-${dir}`)).join(' ')}`,
      ],
    },
    { system: true },
    [`Runs   : ${opts.script}`, `Keeps  : the gates of ${opts.workspaceRoot}, as ${opts.user.name}`],
  )
}

/** What the service needs to know of the user's own settings, read with their rights. */
export interface ServiceSettings {
  /** The folders of the agents' own files that are not where they usually are. */
  homes: Record<string, string>
  /** On Windows, what `cmd` runs before each command of the user's. */
  autoRun: string
  /** On Windows, Git's bash, which the service writes into some agents' settings. It has no PATH to find it by, and never runs it. */
  gitBash: string
}

export function serviceSettings(): ServiceSettings {
  const homes = Object.fromEntries(HARNESS_HOME_VARIABLES.flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])))
  let autoRun = ''
  try {
    const query = process.platform === 'win32' ? ['query', 'HKCU\\Software\\Microsoft\\Command Processor', '/v', 'AutoRun'] : null
    if (query) autoRun = /AutoRun\s+REG_(?:EXPAND_)?SZ\s+(.*\S)/.exec(execFileSync(system32('reg.exe'), query, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }))?.[1] ?? ''
  } catch {
    // There is none.
  }
  return { homes, autoRun, gitBash: process.platform === 'win32' ? gitBash() : '' }
}

/** The Windows service: a task of the system's that starts the watcher with the user's rights (lib/watchWindows.ts). */
async function installKeeper(opts: Parameters<typeof installSystemGatesService>[0]): Promise<void> {
  const { user, settings } = opts
  const paths = getServicePaths(true, 'gates')
  if (hasTask(paths.label)) endTask(paths.label)
  // Its last run may take a moment to end.
  await fs.rm(paths.targetPath, { recursive: true, force: true, maxRetries: 20 })
  const { SystemRoot } = await compile(KEEPER, paths.targetDir, 'keep')
  const [roaming, local] = [path.join(user.home, 'AppData', 'Roaming'), path.join(user.home, 'AppData', 'Local')]
  const env = {
    ...settings.homes, ...opts.env, SystemRoot, USERPROFILE: user.home, APPDATA: roaming, LOCALAPPDATA: local, TEMP: path.join(local, 'Temp'), LOG_LEVEL: 'warn',
    INTUTIC_GIT_BASH: settings.gitBash,
  }
  addTask({
    name: paths.label,
    description: 'Intutic - keeps the hook gates in force, for the user an administrator named',
    sid: SYSTEM_SID,
    argv: [paths.targetPath, user.sid!, paths.logPath, settings.autoRun, ...Object.entries(env).map(([k, v]) => `${k}=${v}`), '--', opts.node, opts.script],
  }, paths.targetDir)
}

async function installStandaloneService(p: ServiceProcess, opts: { dryRun?: boolean; system?: boolean }, about: string[]): Promise<void> {
  const system = !!opts.system
  switch (process.platform) {
    case 'darwin': {
      const paths = getServicePaths(system, p.target, 'darwin')
      if (!opts.dryRun) {
        checkRootPrivileges(system, paths.targetPath)
      }
      const plist = servicePlist(p, system)
      console.log(`\n📦 Installing ${p.target} macOS Launch${system ? 'Daemon' : 'Agent'}: ${paths.targetPath}`)
      for (const line of about) console.log(`   ${line}`)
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
        // Best-effort: releases a previously installed agent before its
        // plist is overwritten. Nothing is loaded on a first install, so a
        // non-zero exit here is the normal path. The `load` below is unwrapped
        // and will report a genuine failure.
      }
      await fs.writeFile(paths.targetPath, plist, 'utf-8')
      execFileSync('launchctl', ['load', '-w', paths.targetPath])
      console.log(`\n✅ ${TITLE[p.target]} Launch${system ? 'Daemon' : 'Agent'} installed and started.`)
      break
    }
    case 'linux': {
      const paths = getServicePaths(system, p.target, 'linux')
      if (!opts.dryRun) {
        checkRootPrivileges(system, paths.targetPath)
      }
      const unit = serviceUnit(p, system)
      console.log(`\n📦 Installing ${p.target} systemd ${system ? 'system' : 'user'} unit: ${paths.targetPath}`)
      for (const line of about) console.log(`   ${line}`)
      if (opts.dryRun) {
        console.log('\n[dry-run] Would write unit:')
        console.log(unit)
        return
      }
      await fs.mkdir(paths.targetDir, { recursive: true })
      await fs.mkdir(paths.logsDir, { recursive: true })
      await fs.writeFile(paths.targetPath, unit, 'utf-8')
      for (const step of proxySystemdSteps(system, paths.unitName!)) execFileSync('systemctl', step)
      console.log(`\n✅ ${TITLE[p.target]} systemd ${system ? 'system' : 'user'} unit installed and started.`)
      break
    }
    case 'win32': {
      if (p.target !== 'gates') {
        console.log(`\n⚠️  On Windows only the gates can run as a service (--gates).`)
        break
      }
      const paths = getServicePaths(system, p.target)
      console.log(`\n📦 Installing ${p.target} as the scheduled task ${paths.label}`)
      for (const line of about) console.log(`   ${line}`)
      const script = serviceScript(p)
      if (opts.dryRun) {
        console.log(`\n[dry-run] Would write ${paths.targetPath}:`)
        console.log(script)
        return
      }
      if (hasTask(paths.label)) stopTask(paths.label, paths.targetPath)
      await fs.mkdir(paths.targetDir, { recursive: true })
      await fs.mkdir(paths.logsDir, { recursive: true })
      await fs.writeFile(paths.targetPath, script, 'utf-8')
      addTask({
        name: paths.label,
        description: p.description,
        sid: ownSid(),
        // Without a window: conhost keeps the console to itself.
        argv: [system32('conhost.exe'), '--headless', system32('cmd.exe'), '/d', '/c', paths.targetPath],
      })
      console.log(`\n✅ ${TITLE[p.target]} task installed and started. It runs while you are signed in.`)
      break
    }
    default:
      console.log(`\n⚠️  Platform '${process.platform}' not supported.`)
  }
}

export async function uninstallStandaloneService(target: StandaloneTarget, opts: UninstallDaemonOptions = {}): Promise<void> {
  const system = !!opts.system
  const paths = getServicePaths(system, target)
  if (!opts.dryRun) {
    checkRootPrivileges(system, paths.targetPath)
  }

  switch (process.platform) {
    case 'darwin': {
      console.log(`\n🗑  Removing ${target} Launch${system ? 'Daemon' : 'Agent'}: ${paths.targetPath}`)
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
      console.log(`✅ ${TITLE[target]} Launch${system ? 'Daemon' : 'Agent'} removed.`)
      break
    }
    case 'linux': {
      console.log(`\n🗑  Removing ${target} systemd ${system ? 'system' : 'user'} unit: ${paths.targetPath}`)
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
      console.log(`✅ ${TITLE[target]} systemd ${system ? 'system' : 'user'} unit removed.`)
      break
    }
    case 'win32': {
      console.log(`\n🗑  Removing the ${target} task: ${paths.label}`)
      if (!opts.dryRun) {
        if (hasTask(paths.label)) {
          if (system) endTask(paths.label)
          else stopTask(paths.label, paths.targetPath)
          removeTask(paths.label)
        }
        const sid = system && systemGates()?.user?.sid
        if (sid && existsSync(paths.targetPath)) execFileSync(paths.targetPath, ['release', sid], { stdio: 'ignore', windowsHide: true })
        await fs.rm(paths.targetPath, { recursive: true, force: true, maxRetries: 20 })
      }
      console.log(`✅ ${TITLE[target]} task removed.`)
      break
    }
    default:
      console.log(`\n⚠️  Platform '${process.platform}' is not supported.`)
  }
}
