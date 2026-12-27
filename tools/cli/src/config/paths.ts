/**
 * Path resolution for Intutic CLI config: `~/.intutic/` on every platform.
 *
 * @module
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { CLOUD_RELEASED, HOSTED_CONTROL_PLANE_URL, NO_CONTROL_PLANE_MESSAGE } from '@intutic/shared-types'

/**
 * Returns the Intutic config directory path for a given home directory.
 *
 * Split out from {@link getIntuticDir} so an elevated (`sudo`) process can
 * resolve the REAL invoking user's config dir, via `elevation.ts`'s
 * `invokingUserHome()`. `os.homedir()` under `sudo` resolves to root's home,
 * not the real user's, which is exactly the bug the deleted
 * `enterprise-install.ts` had (it read `~/.intutic/ca.crt` under `sudo` and
 * always got ENOENT).
 */
export function getIntuticDirFor(home: string): string {
  return join(home, '.intutic')
}

/** Returns the Intutic config directory path, `~/.intutic/`. */
export function getIntuticDir(): string {
  return getIntuticDirFor(homedir())
}

/**
 * Up to 3.3.0 the CLI and the proxy kept their files in `%APPDATA%\intutic` on
 * Windows, where the gates, the sync daemon and the SDKs never looked. Moves
 * what is there to `~/.intutic`, leaving anything that already has a newer
 * namesake. The proxy does the same (`move_from_appdata` in
 * `packages/proxy/src/paths.rs`), as it also runs without the CLI.
 */
export function moveFromAppData(): void {
  if (process.platform !== 'win32' || !process.env.APPDATA) return
  const from = join(process.env.APPDATA, 'intutic')
  const to = getIntuticDir()
  try {
    const names = readdirSync(from)
    mkdirSync(to, { recursive: true })
    for (const name of names) if (!existsSync(join(to, name))) renameSync(join(from, name), join(to, name))
  } catch {
    // Nothing there (the usual case), or a file in use: it stays where it is.
  }
}

/** Path to credentials file (~/.intutic/credentials.json). */
export function getCredentialsPath(): string {
  return join(getIntuticDir(), 'credentials.json')
}

/** Path to workspace config file (~/.intutic/config.json). */
export function getConfigPath(): string {
  return join(getIntuticDir(), 'config.json')
}

/**
 * Directory the proxy writes daily-sharded trace JSONL to
 * (`~/.intutic/logs/traces-YYYY-MM-DD.jsonl`) — see
 * `packages/proxy/src/local_spend.rs`'s `log_offline_trace`.
 *
 * The proxy's `intutic_dir()` (`packages/proxy/src/paths.rs`) names the same
 * directory. Neither imports the other: change both together.
 */
export function getTracesLogDir(): string {
  return join(getIntuticDir(), 'logs')
}

/**
 * Path to local integrity store (per-workspace).
 * Located at <workspaceRoot>/.intutic/integrity.json
 */
export function getIntegrityPath(workspaceRoot: string): string {
  return join(workspaceRoot, '.intutic', 'integrity.json')
}

const LOCAL_CONTROL_PLANE_URL = 'http://localhost:3001'

/**
 * Thrown by {@link resolveControlPlaneUrl} when no control plane is named and
 * the hosted one is not released. cli.ts prints its message without a stack.
 */
export class NoControlPlaneError extends Error {
  constructor() {
    super(NO_CONTROL_PLANE_MESSAGE)
    this.name = 'NoControlPlaneError'
  }
}

/**
 * The control plane `intutic login` saved with the credentials, or undefined.
 *
 * Read straight from the credentials file rather than through
 * `loadCredentials()`: only the URL is needed, it is never a secret, and this
 * keeps resolution synchronous and free of keychain access.
 */
export function storedControlPlaneUrl(): string | undefined {
  try {
    const creds = JSON.parse(readFileSync(getCredentialsPath(), 'utf-8')) as { controlPlaneUrl?: unknown }
    return typeof creds.controlPlaneUrl === 'string' && creds.controlPlaneUrl ? creds.controlPlaneUrl : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether the workspace was initialised with `intutic init --dev`, read
 * straight from the config file for the same reasons as
 * {@link storedControlPlaneUrl}.
 */
export function workspaceDevMode(): boolean {
  try {
    return (JSON.parse(readFileSync(getConfigPath(), 'utf-8')) as { devMode?: unknown }).devMode === true
  } catch {
    return false
  }
}

/** Trims trailing `/` without a regex (see `commands/exec.ts` for why). */
function trimTrailingSlashes(s: string): string {
  let end = s.length
  while (end > 0 && s.charCodeAt(end - 1) === 47 /* '/' */) end--
  return s.slice(0, end)
}

/**
 * Resolve the control plane URL, first match wins:
 *
 * 1. a flag: `--control-plane-url` (`flagUrl`), or `--dev` (`devFlag`)
 * 2. the environment: `INTUTIC_CONTROL_PLANE_URL`, or `INTUTIC_DEV=1`
 * 3. a workspace initialised with `intutic init --dev`
 * 4. the URL `intutic login` saved with the credentials (`useStored: false`
 *    skips it, for credentials supplied on the command line instead)
 * 5. the hosted control plane, once it is released (`CLOUD_RELEASED` in
 *    @intutic/shared-types); until then, a {@link NoControlPlaneError}
 *
 * Every command resolves through here and passes only its own `--dev` flag,
 * never the workspace setting, so the precedence is the same everywhere. A
 * caller that folded `config.devMode` into the flag put the workspace ahead
 * of the environment; one that left it out ignored the workspace entirely.
 */
export function resolveControlPlaneUrl(
  devFlag?: boolean,
  opts: { flagUrl?: string; useStored?: boolean } = {},
): string {
  const url = configuredControlPlaneUrl(devFlag, opts)
  if (url === undefined) throw new NoControlPlaneError()
  return url
}

/**
 * {@link resolveControlPlaneUrl}, but undefined instead of a throw when there
 * is no control plane: for a command that reports one rather than calls it.
 */
export function configuredControlPlaneUrl(
  devFlag?: boolean,
  opts: { flagUrl?: string; useStored?: boolean } = {},
): string | undefined {
  const url =
    opts.flagUrl ||
    (devFlag ? LOCAL_CONTROL_PLANE_URL : undefined) ||
    process.env.INTUTIC_CONTROL_PLANE_URL ||
    (process.env.INTUTIC_DEV === '1' ? LOCAL_CONTROL_PLANE_URL : undefined) ||
    (workspaceDevMode() ? LOCAL_CONTROL_PLANE_URL : undefined) ||
    (opts.useStored === false ? undefined : storedControlPlaneUrl()) ||
    (CLOUD_RELEASED ? HOSTED_CONTROL_PLANE_URL : undefined)
  return url === undefined ? undefined : trimTrailingSlashes(url)
}
