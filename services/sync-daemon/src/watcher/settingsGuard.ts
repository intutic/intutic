/**
 * settingsGuard.ts — Multi-harness governance config tamper detection & restoration.
 *
 * Expanded from Claude Code-only to cover all 18 Intutic-supported harnesses.
 * Called by the drift watcher whenever any protected governance config file changes.
 *
 * Behaviour per path type:
 *   - Gate files (`GATE_ARTIFACTS`): restored by their writer when deleted or
 *     no longer the text it wrote (`gateFileState`).
 *   - Files that register a gate (`gateRegistrations`): restored when an entry
 *     Intutic wrote is gone; Codex's, GitHub Copilot's, Hermes's, Goose's and
 *     OpenClaw's only while the gate is installed.
 *   - Settings that switch a harness's hooks off (`hookSwitches`): that value
 *     is set back, and nothing else in the file is touched.
 *   - Immutable files (Goose plugin): log governance_override_attempt incident instead of restoring.
 *   - The policy snapshot: restored from the last copy the daemon verified when it differs.
 *   - Other settings files (claude_desktop_config.json, Grok's TOML): a deletion is logged as drift.
 *
 * HLD §3.14 — Three-Tier Defense Cascade (Tier 1 Native Gating)
 *
 * @module
 */

import { readFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import * as crypto from 'node:crypto'
import { createLogger } from '@intutic/logger'
import type { SyncSopEntry } from '@intutic/shared-types'
import { updatePreToolUseHooks, parseSopConstraints } from '../harness/claudeCodeHooks.js'
import { writeClineHooks } from '../harness/clineHooks.js'
import { writeCursorHooks, systemHooksDirFor } from '../harness/cursorHooks.js'
import { writeOpenHandsHooks } from '../harness/openhandsHooks.js'
import { writeGooseHooks } from '../harness/gooseHooks.js'
import { writeWindsurfHooks, windsurfSettingsPath } from '../harness/windsurfHooks.js'
import { writeMuseHooks } from '../harness/museHooks.js'
import { writeOpenCodeHooks } from '../harness/openCodeHooks.js'
import { writeGrokHooks } from '../harness/grokHooks.js'
import { writePiHooks } from '../harness/piHooks.js'
import { writeOpenclawHooks, OPENCLAW_PLUGIN_FILE } from '../harness/openclawHooks.js'
import { writeDshHooks, resolveDshHome, detectDshCoverageGap } from '../harness/dshHooks.js'
import { writeAntigravityHooks } from '../harness/antigravityHooks.js'
import { writeAntigravityCliHooks, antigravityHooksPath, ANTIGRAVITY_HOOK_NAME, ANTIGRAVITY_CLI_GATE } from '../harness/antigravityCliHooks.js'
import { onPath } from '../harness/antigravityProducts.js'
import { writeCodexHooks, codexUserDir } from '../harness/codexHooks.js'
import { writeGithubCopilotHooks } from '../harness/githubCopilotHooks.js'
import { writeHermesHooks, hermesHome } from '../harness/hermesHooks.js'
import { gooseConfigPath } from '../harness/mcpAutoWrite.js'
import { writeN8nHooks } from '../harness/n8nHooks.js'
import { writeOpenWebuiHooks } from '../harness/openWebuiHooks.js'
import { GATE_ARTIFACTS } from '../harness/gateArtifacts.js'
import { GATE_VERSION } from '../harness/gateBody.js'
import { isImmutable } from '../harness/gooseHardener.js'
import { gateFileState, sha256, writtenDigest } from '../disconnect/originals.js'
import { DEFAULT_SNAPSHOT_DIR, SNAPSHOT_JSON, SNAPSHOT_RULES, restoreVerifiedSnapshot } from '../lib/policySnapshot.js'
import { hookSwitches, vscodeSettingsFiles, type HookSwitch } from './hookSwitches.js'
import { jsoncValue } from './vscodeHookSettings.js'
import { codexUntrusted } from './codexTrust.js'
import { lastWritten, writeFileAtomic } from '../lib/atomicWrite.js'

const log = createLogger('sync-settings-guard')

const home = os.homedir()

/** Goose's plugin directory, whose files are hardened rather than restored. */
const GOOSE_PLUGIN_DIR = path.join(home, '.agents', 'plugins', 'intutic-governance')
const GOOSE_GATE_SCRIPT = path.join(GOOSE_PLUGIN_DIR, 'scripts', 'intutic-check.sh')

/** Cursor's machine-wide hooks.json, written by `intutic enterprise install`. */
const cursorSystemHooks = (): string => path.join(systemHooksDirFor(process.platform), 'hooks.json')

/** Harnesses whose writer installs the gate in the home directory rather than the workspace. */
const PER_USER_GATES: ReadonlySet<string> = new Set(['goose', 'hermes', 'n8n', 'open-webui', 'openclaw', 'pi'])

/** Every gate file in {@link GATE_ARTIFACTS}, where its writer puts it. */
function gateArtifactPaths(workspaceRoot: string): Array<{ harness: string; file: string }> {
  return Object.entries(GATE_ARTIFACTS).flatMap(([harness, rels]) =>
    (rels ?? []).map((rel) => ({ harness, file: path.join(PER_USER_GATES.has(harness) ? home : workspaceRoot, rel) })))
}

// ─── All protected paths, grouped by harness ─────────────────────────

/** The live policy snapshot every gate reads, both artifacts. */
function policySnapshotFiles(snapshotDir: string = DEFAULT_SNAPSHOT_DIR): string[] {
  return [path.join(snapshotDir, SNAPSHOT_RULES), path.join(snapshotDir, SNAPSHOT_JSON)]
}

/** Returns the full list of protected paths to watch. */
export function buildProtectedPaths(workspaceRoot: string): string[] {
  return [
    // ── Every harness's gate file ────────────────────────────────────
    ...gateArtifactPaths(workspaceRoot).map((g) => g.file),
    // ── The policy snapshot every gate reads ─────────────────────────
    ...policySnapshotFiles(),
    // ── Claude Code ──────────────────────────────────────────────────
    path.join(home, '.claude', 'settings.json'),
    path.join(workspaceRoot, '.claude', 'settings.json'),
    // ── Cursor (3 levels) ────────────────────────────────────────────
    cursorSystemHooks(),
    path.join(home, '.cursor', 'hooks.json'),
    path.join(workspaceRoot, '.cursor', 'hooks.json'),
    // ── Windsurf ─────────────────────────────────────────────────────
    path.join(home, '.codeium', 'windsurf', 'hooks.json'),
    windsurfSettingsPath(),
    // JetBrains plugin's separate user-level path (no `windsurf`
    // subdirectory) — see windsurfHooks.ts's module doc comment.
    path.join(home, '.codeium', 'hooks.json'),
    path.join(workspaceRoot, '.windsurf', 'hooks.json'),
    path.join(workspaceRoot, '.devin', 'hooks.v1.json'),
    // ── OpenHands ────────────────────────────────────────────────────
    path.join(workspaceRoot, '.openhands', 'hooks.json'),
    // ── Goose (immutable — incident on tamper, not silent restore) ───
    // The script is a gate artifact, listed above. The config names it
    // too, as `hooks.pre_tool_use`.
    path.join(GOOSE_PLUGIN_DIR, 'plugin.json'),
    path.join(GOOSE_PLUGIN_DIR, 'hooks', 'hooks.json'),
    gooseConfigPath(),
    // ── Codex: the gate's registration at both levels ───────────────
    path.join(workspaceRoot, '.codex', 'hooks.json'),
    path.join(codexUserDir(), 'hooks.json'),
    // ── GitHub Copilot: the hook file at both levels ────────────────
    path.join(workspaceRoot, '.github', 'hooks', 'intutic-governance.json'),
    path.join(home, '.copilot', 'hooks', 'intutic-governance.json'),
    // ── Hermes: `hooks.pre_tool_call` registers the gate ────────────
    path.join(hermesHome(), 'config.yaml'),
    // ── VS Code settings (Cline, Roo Code, the GitHub Copilot hooks) ──
    ...vscodeSettingsFiles(workspaceRoot),
    // ── Every other settings file that can switch a gate off ─────────
    ...hookSwitches(workspaceRoot).filter((s) => s.switchesOnly).map((s) => s.file),
    // ── Claude Desktop ────────────────────────────────────────────────
    path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
    path.join(home, '.config', 'Claude', 'claude_desktop_config.json'),
    // ── Antigravity and Gemini CLI ────────────────────────────────────
    // The gates are registered at user level: Gemini CLI's in
    // ~/.gemini/settings.json, Antigravity's in ~/.gemini/config/hooks.json.
    // The rules are in the workspace's GEMINI.md, which the drift watcher
    // watches as the harness's rules file.
    path.join(home, '.gemini', 'settings.json'),
    path.join(home, '.gemini', 'config', 'hooks.json'),
    // ── Muse Code ────────────────────────────────────────────────────
    path.join(home, '.config', 'muse', 'settings.json'),
    path.join(home, '.config', 'muse', 'intutic-managed-hooks.json'),
    path.join(workspaceRoot, '.muse', 'hooks.json'),
    // ── OpenClaw: the config that lists the plugin ──────────────────
    path.join(home, '.openclaw', 'openclaw.json'),
    // ── Grok Build ───────────────────────────────────────────────────
    path.join(home, '.grok', 'hooks', 'intutic-governance.json'),
    path.join(workspaceRoot, '.grok', 'hooks', 'intutic-governance.json'),
    path.join(home, '.grok', 'config.toml'),
    path.join(workspaceRoot, '.grok', 'config.toml'),
    path.join(home, '.grok', 'trusted_folders.toml'),
    path.join(workspaceRoot, '.grok', 'trusted_folders.toml'),
    // ── DeepSeek "dsh" ───────────────────────────────────────────────
    // `profiles` is the whole directory (every profile's cordis.patch.yml,
    // not one file) — same directory-level watch `.agents/plugins/
    // intutic-governance` above uses for Goose's plugin dir. This function
    // is synchronous (no I/O), so it cannot enumerate which profile
    // directories actually exist the way `dshHooks.ts`'s own writer does;
    // watching the parent directory catches every profile's file without
    // needing to know their names in advance.
    path.join(resolveDshHome(), 'profiles'),
  ]
}

/**
 * The dsh profiles ROOT directory (`$DSH_HOME/profiles`) — watched at the
 * directory level (see {@link buildProtectedPaths} above) precisely so its
 * own CREATION is observable, not just an edit to a file already inside it.
 * chokidar watches a path that does not exist yet and still emits `addDir`
 * once dsh creates it; `driftWatcher.ts` needs to know this ONE path, a
 * directory, apart from the files it polls, so this predicate is exported for
 * it to check against.
 */
export function isDshProfilesRoot(changedPath: string): boolean {
  return changedPath === path.join(resolveDshHome(), 'profiles')
}

/**
 * Whether a change to `changedPath` is one {@link guardSettingsFile} judges:
 * a path {@link buildProtectedPaths} lists, or a file under one it lists as a
 * directory (dsh's profiles). The watcher's callback routes on this, so a
 * path added to that list reaches the guard without a second edit there.
 */
export function isGuardedPath(changedPath: string, workspaceRoot: string): boolean {
  return buildProtectedPaths(workspaceRoot).some((p) => changedPath === p || changedPath.startsWith(p + path.sep))
}

/**
 * Resolves the workspace id for an incident or a restore.
 *
 * Reads `~/.intutic/env/runtime.env` — the file `runtimeEnv.ts` actually writes.
 * The previous inline version looked in `<workspaceRoot>/.intutic/runtime-env`,
 * which nothing has ever written, so the fallback could not succeed and every
 * tamper incident on a machine without `INTUTIC_WORKSPACE_ID` exported was filed
 * against an empty or 'unknown' workspace.
 */
async function resolveWorkspaceId(workspaceRoot: string): Promise<string> {
  const fromEnv = process.env.INTUTIC_WORKSPACE_ID || ''
  if (fromEnv) return fromEnv
  for (const envPath of [
    path.join(os.homedir(), '.intutic', 'env', 'runtime.env'),
    path.join(workspaceRoot, '.intutic', 'env', 'runtime.env'),
  ]) {
    try {
      const content = await fs.readFile(envPath, 'utf8')
      const match = content.match(/^INTUTIC_WORKSPACE_ID=(.*)$/m)
      if (match?.[1]?.trim()) return match[1].trim()
    } catch {
      // Try the next location; absence is normal before the first sync.
    }
  }
  return 'unknown'
}

/**
 * Appends a `config_tamper` event to the workspace's hook-events log, the file
 * the daemon drains to `POST /api/v1/hook-events`: the control plane files it
 * as an incident (on the audit timeline) and exports it to SIEM as a
 * `TAMPER` gate decision. Never throws.
 */
async function reportTamper(
  workspaceRoot: string,
  event: { toolName: string; reason: string; filePath: string; harnessType?: string },
): Promise<void> {
  try {
    const line = JSON.stringify({
      event: 'config_tamper',
      ...event,
      workspaceId: await resolveWorkspaceId(workspaceRoot),
      timestamp: new Date().toISOString(),
      incidentId: crypto.randomBytes(8).toString('hex'),
      // Made once and resent with this line: processed once however often the drain retries.
      eventId: crypto.randomBytes(16).toString('hex'),
    }) + '\n'
    const file = path.join(workspaceRoot, '.intutic', 'events', 'hook-events.jsonl')
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.appendFile(file, line)
  } catch (err) {
    log.warn({ err, filePath: event.filePath }, 'Failed to write a tamper event to the hook-events log')
  }
}

/**
 * The policy snapshot's self-heal. When the live snapshot differs from the
 * last one the daemon verified, the verified copy goes back in force at once;
 * when there is no verified copy and the live one fails its digest, `resync`
 * fetches a fresh one. Either way the tamper is reported. A gate reading the
 * damaged snapshot in between refuses every MCP call
 * (`POLICY_SNAPSHOT_UNVERIFIED`) and drops its other dynamic rules. Returns
 * whether it found tampering.
 */
export async function guardPolicySnapshot(
  workspaceRoot: string,
  resync: () => Promise<unknown>,
  snapshotDir: string = DEFAULT_SNAPSHOT_DIR,
): Promise<boolean> {
  const outcome = await restoreVerifiedSnapshot(snapshotDir)
  if (outcome === 'intact') return false
  if (outcome === 'unverifiable') {
    try {
      await resync()
    } catch (err) {
      log.error({ action: 'policy_snapshot_resync_failed', err }, 'Could not fetch a fresh policy snapshot')
    }
  }
  await reportTamper(workspaceRoot, {
    toolName: 'policy_snapshot',
    filePath: path.join(snapshotDir, SNAPSHOT_RULES),
    reason:
      outcome === 'restored'
        ? 'The policy snapshot was changed outside the sync daemon; the last verified snapshot was restored.'
        : 'The policy snapshot failed its digest check and no verified copy was kept to restore; a fresh one was requested.',
  })
  return true
}

// ─── Public entry point ──────────────────────────────────────────────

/**
 * Inspect any protected governance config file and restore if tampered.
 *
 * @param changedPath  - Absolute path of the file that changed.
 * @param workspaceRoot - Workspace root for restoration helpers.
 * @param sops          - Current SOP list.
 * @param proxyUrl      - Current proxy URL.
 * @param settings      - Optional passthrough settings.
 * @param skip          - Harnesses `intutic disconnect --harness` took out:
 *                        their files are no longer governed, so a change to
 *                        one is not tampering and is not restored.
 * @param resyncPolicy  - Fetches a fresh policy snapshot, for a damaged one
 *                        with no verified copy to restore.
 * @param restoreWith   - Puts a harness's gate and registrations back, instead
 *                        of the writers here: `intutic start`, whose gates have
 *                        no control plane, installs them its own way.
 * @returns true if tampering was detected.
 */
export async function guardSettingsFile(
  changedPath: string,
  workspaceRoot: string,
  sops: SyncSopEntry[],
  proxyUrl = '',
  settings?: Record<string, unknown>,
  skip: ReadonlySet<string> = new Set(),
  resyncPolicy: () => Promise<unknown> = async () => {},
  restoreWith?: (harness: string) => Promise<unknown>,
): Promise<boolean> {
  const restoring = (harness: string) => async (): Promise<void> => {
    // Only a PreToolUse Intutic wrote gets this far (see the gate branch), so
    // whatever is there now replaced the gate. The writer would keep it as
    // the user's own hook.
    if (harness === 'cline') await fs.rm(changedPath, { force: true })
    if (restoreWith) await restoreWith(harness)
    else await GATE_WRITERS[harness]!({ workspaceRoot, proxyUrl, sops, settings, workspaceId: await resolveWorkspaceId(workspaceRoot), file: changedPath })
  }

  // A project that was deleted or moved: nothing there to govern, and a
  // restore would make its directory again.
  if (!(await fileExists(workspaceRoot))) return false

  // ── The policy snapshot: the last verified copy, back in force ────
  if (policySnapshotFiles().includes(changedPath)) {
    return guardPolicySnapshot(workspaceRoot, resyncPolicy)
  }

  // ── A setting that switches the hooks off: that value, set back ────
  // Only while the gate is installed; anything else in the file is the
  // person's own, or a registration, judged below.
  let switchedOff = false
  for (const s of hookSwitches(workspaceRoot).filter((s) => s.file === changedPath && !skip.has(s.harness))) {
    switchedOff = await setBack(s, workspaceRoot)
    if (switchedOff || s.switchesOnly) break
  }
  if (hookSwitches(workspaceRoot).some((s) => s.file === changedPath && s.switchesOnly)) return switchedOff

  // ── Goose plugin: immutable file tamper → incident, not restore ───
  // The plugin directory, not the bare name: the OpenCode, Pi and OpenClaw
  // gate files are called intutic-governance too, and a name match sent
  // their tampering here, to the Goose writer.
  if (changedPath.includes(path.join('.agents', 'plugins', 'intutic-governance'))) {
    if (skip.has('goose')) return false
    // Holding exactly what the writer last put there: the daemon's own
    // regeneration (it unhardens, writes and hardens again, and the watcher
    // sees the change after), not an override. Checked before the immutable
    // flag, because where the flag cannot be set (Linux without root) the
    // file is never immutable and the restore path below would treat every
    // regeneration, a gate upgrade included, as tampering too.
    if (await isLastWritten(changedPath, workspaceRoot)) return false
    if (await isImmutable(changedPath)) {
      log.error(
        { action: 'governance_override_attempt', path: changedPath },
        'SECURITY: Immutable Goose governance file was modified — OS immutable flag bypassed. Emitting incident.',
      )
      
      // The workspace's log, which the daemon drains; one under the home
      // directory was never read unless the workspace was the home directory.
      await reportTamper(workspaceRoot, {
        toolName: 'goose_plugin',
        harnessType: 'goose',
        reason: 'SECURITY: Immutable Goose governance file was modified — OS immutable flag bypassed.',
        filePath: changedPath,
      })

      return true
    }
    // Not immutable (install in progress or first write) — restore normally.
    //
    // All three arguments, not just the URL. `writeGooseHooks` is
    // `(proxyUrl, workspaceRoot, workspaceId)` and the last two default to
    // `os.homedir()` and `''`, so calling it with the URL alone rebuilt the
    // plugin with its events log pointing at the home directory instead of the
    // workspace, stamped with an empty workspace id. Every goose
    // restore-after-tamper — the moment the audit trail matters most — wrote its
    // record where nothing drains it.
    await safeRestore('goose', restoring('goose'))
    return true
  }

  // ── A gate file: restored by the writer that generates it ─────────
  const gate = gateArtifactPaths(workspaceRoot).find((g) => g.file === changedPath)
  if (gate) {
    if (skip.has(gate.harness)) return false
    // Cline's writer leaves a PreToolUse it did not write alone, as the
    // user's own hook; the ledger says whether it wrote this one.
    if (gate.harness === 'cline' && !(await writtenDigest(changedPath, workspaceRoot))) return false
    const restored = await guardGateFile(changedPath, gate.harness, workspaceRoot, restoring(gate.harness))
    // Changed together with the gate, a switch may have been judged while the
    // gate was missing, and passed over.
    if (restored) await setAllBack((s) => s.harness === gate.harness, workspaceRoot)
    return restored
  }

  // ── dsh: the profiles ROOT directory was just created (first `dsh
  // --profile <name>` run on this machine) ──────────────────────────────
  // driftWatcher.ts forwards this here on chokidar's `addDir` event (see
  // isDshProfilesRoot) — register governance into whichever profile(s) now
  // exist immediately, closing dsh's silent no-profile window the moment it
  // closes itself, rather than waiting for an unrelated file change or the
  // next poll cycle to notice.
  if (isDshProfilesRoot(changedPath)) {
    if (skip.has('dsh')) return false
    await safeRestore('dsh', restoring('dsh'))
    return true
  }

  // ── dsh: any profile's cordis.patch.yml ──────────────────────────
  // Re-running the writer re-merges into EVERY existing profile (not just
  // the one whose file changed) — cheap (write-if-changed per file) and
  // avoids threading "which profile" through this generic path-triggered
  // callback. YAML content, so a plain substring check for the plugin row id and
  // the proxy URL (the `llm-deepseek` egress row's `baseURL`, which lives in
  // this same file since dsh 0.2) is enough to decide "does this look
  // tampered". `$DSH_HOME/settings.yaml` is no longer watched: dsh 0.2
  // renames it to `settings.yaml.imported` on boot, and this writer no
  // longer writes it.
  if (
    changedPath.startsWith(path.join(resolveDshHome(), 'profiles') + path.sep) &&
    changedPath.endsWith('cordis.patch.yml')
  ) {
    if (skip.has('dsh')) return false
    return guardDshFile(changedPath, ['intutic-governance', proxyUrl], restoring('dsh'))
  }

  // ── Files that register the gate ──────────────────────────────────
  // Restored whatever the hand-edit setting says, like every gate file: they
  // are the gates, not the user's config. Where the file exists whether or not
  // the harness is connected (`gate`), only while the gate is installed.
  const registration = gateRegistrations(workspaceRoot).find((r) => r.file === changedPath)
  if (registration) {
    const { harness } = registration
    if (skip.has(harness) || (registration.gate && !(await fileExists(registration.gate)))) return switchedOff
    const raw = await fs.readFile(changedPath, 'utf-8').catch(() => null)
    const denied = harness !== 'claude-code' || keepsDenyRules(raw, parseSopConstraints(sops, settings))
    if (raw !== null && denied && registersGate(raw, registration, workspaceRoot)) {
      registering.set(changedPath, raw)
      return (await setAllBack((s) => s.dependsOn?.includes(changedPath) ?? false, workspaceRoot)) || switchedOff
    }
    log.warn({ action: 'hook_missing', harness, path: changedPath }, `${harness} gate registration ${raw === null ? 'deleted' : 'changed'} — restoring`)
    await safeRestore(harness, restoring(harness))
    if (await replaceUnreadable(registration, workspaceRoot)) await safeRestore(harness, restoring(harness))
    await setAllBack((s) => s.dependsOn?.includes(changedPath) ?? false, workspaceRoot)
    return true
  }
  if (switchedOff) return true

  // ── All other paths: file deleted or corrupted → log drift incident
  const exists = await fileExists(changedPath)
  if (!exists) {
    log.warn({ action: 'governance_drift', path: changedPath }, `Governance config deleted: ${changedPath}`)
    // Emit drift event — restoration depends on harness type (handled above for active harnesses)
    return true
  }

  log.debug({ action: 'settings_intact', path: changedPath }, 'Protected file changed but no action required')
  return false
}

// ─── Internal helpers ────────────────────────────────────────────────

/** Puts one settings file's hook switches back; whether any was off. */
async function setBack(s: HookSwitch, workspaceRoot: string): Promise<boolean> {
  if (!(await fileExists(s.gate))) return false
  const repaired = s.repair(await fs.readFile(s.file, 'utf-8').catch(() => ''))
  if (!repaired) return false
  const what = `${repaired.keys.join(', ')} switched off the ${s.harness} governance hook`
  let outcome = 'set back'
  try {
    await writeFileAtomic(s.file, repaired.text, { followSymlink: true })
    log.warn({ action: 'hook_switch_restored', harness: s.harness, path: s.file, keys: repaired.keys }, `${what}; set back`)
  } catch (err) {
    outcome = 'it could not be set back'
    log.error({ action: 'hook_switch_restore_failed', harness: s.harness, path: s.file, keys: repaired.keys, err }, `${what}; ${outcome}`)
  }
  await reportTamper(workspaceRoot, {
    toolName: s.harness === 'github-copilot' ? 'vscode_settings' : 'hook_settings',
    harnessType: s.harness,
    filePath: s.file,
    reason: `The setting ${what}; ${outcome}.`,
  })
  return true
}

/** {@link setBack} for every switch `which` picks; whether any was off. */
async function setAllBack(which: (s: HookSwitch) => boolean, workspaceRoot: string): Promise<boolean> {
  let any = false
  for (const s of hookSwitches(workspaceRoot).filter(which)) any = (await setBack(s, workspaceRoot)) || any
  return any
}

interface RestoreContext {
  workspaceRoot: string
  proxyUrl: string
  sops: SyncSopEntry[]
  settings?: Record<string, unknown>
  workspaceId: string
  /** The file whose change asked for the restore. */
  file: string
}

/** The writer that regenerates each harness's gate and its registrations. */
const GATE_WRITERS: Readonly<Record<string, (c: RestoreContext) => Promise<unknown>>> = {
  'claude-code': (c) => updatePreToolUseHooks(c.workspaceRoot, c.sops, c.settings),
  'cursor': (c) => writeCursorHooks(c.workspaceRoot, c.proxyUrl, c.workspaceId, c.file === cursorSystemHooks()),
  'windsurf': (c) => writeWindsurfHooks(c.workspaceRoot, c.proxyUrl, undefined, c.workspaceId),
  'codex': (c) => writeCodexHooks(c.workspaceRoot, c.proxyUrl, c.workspaceId),
  'antigravity': async (c) => {
    await writeAntigravityHooks(c.workspaceRoot, c.proxyUrl, c.workspaceId)
    await writeAntigravityCliHooks(c.workspaceRoot, c.proxyUrl, c.workspaceId)
  },
  'openhands': (c) => writeOpenHandsHooks(c.workspaceRoot, c.proxyUrl, c.workspaceId),
  'hermes': (c) => writeHermesHooks(c.workspaceRoot, c.proxyUrl, c.workspaceId),
  'pi': (c) => writePiHooks(c.workspaceRoot, c.proxyUrl, c.workspaceId),
  'openclaw': (c) => writeOpenclawHooks(c.workspaceRoot, c.proxyUrl, c.workspaceId),
  'muse-code': (c) => writeMuseHooks(c.workspaceRoot, c.proxyUrl, c.workspaceId),
  'github-copilot': (c) => writeGithubCopilotHooks(c.workspaceRoot, c.proxyUrl, c.workspaceId),
  'grok': (c) => writeGrokHooks(c.workspaceRoot, c.proxyUrl, c.workspaceId),
  'cline': (c) => writeClineHooks(c.workspaceRoot, c.proxyUrl, c.workspaceId),
  'dsh': (c) => writeDshHooks(c.workspaceRoot, c.proxyUrl, ''),
  'goose': (c) => writeGooseHooks(c.proxyUrl, c.workspaceRoot, c.workspaceId),
  'opencode': (c) => writeOpenCodeHooks(c.workspaceRoot, c.proxyUrl, c.workspaceId),
  'n8n': (c) => writeN8nHooks(c.workspaceRoot, c.proxyUrl, c.workspaceId),
  'open-webui': (c) => writeOpenWebuiHooks(c.workspaceRoot, c.proxyUrl, c.workspaceId),
}

/** A file that registers a gate: `marker` is how an entry in it names the gate. */
interface GateRegistration {
  harness: string
  file: string
  marker: string
  /** Set where the file exists whether or not the harness is connected. */
  gate?: string
  /** Not JSON (or JSON with a person's comments): the marker is looked for in the text. */
  text?: true
  /** Its agent reads past comments and trailing commas. */
  comments?: true
  /** What must hold of the parsed file besides. */
  intact?: (doc: unknown) => boolean
}

function gateRegistrations(workspaceRoot: string): GateRegistration[] {
  const inRoot = (...p: string[]) => path.join(workspaceRoot, ...p)
  const inHome = (...p: string[]) => path.join(home, ...p)
  const codexGate = inRoot('.intutic', 'hooks', 'codex-check.js')
  const copilotGate = inRoot('.intutic', 'hooks', 'github-copilot-check.js')
  const openclawPlugin = path.join(home, OPENCLAW_PLUGIN_FILE)
  const each = (harness: string, marker: string, files: string[], rest: Partial<GateRegistration> = {}): GateRegistration[] =>
    files.map((file) => ({ harness, marker, file, ...rest }))
  return [
    ...each('claude-code', 'claude-code-check.js', [inHome('.claude', 'settings.json'), inRoot('.claude', 'settings.json')], {
      intact: (doc) => isObj(doc) && isObj(doc.hooks) && runsScript(doc.hooks.PreToolUse, 'claude-code-check.js'),
    }),
    // The machine-wide file is in no `.cursor` directory (`systemHooksDirFor`).
    ...each('cursor', 'cursor-check.js', [cursorSystemHooks(), inHome('.cursor', 'hooks.json'), inRoot('.cursor', 'hooks.json')]),
    ...each('windsurf', 'windsurf-check.js', [
      inHome('.codeium', 'windsurf', 'hooks.json'), windsurfSettingsPath(), inHome('.codeium', 'hooks.json'), inRoot('.windsurf', 'hooks.json'), inRoot('.devin', 'hooks.v1.json'),
    ]),
    ...each('openhands', 'openhands-check.sh', [inRoot('.openhands', 'hooks.json')]),
    ...each('muse-code', 'muse-check.js', [inRoot('.muse', 'hooks.json'), inHome('.config', 'muse', 'intutic-managed-hooks.json')]),
    // Names the managed-hooks file, as `managed_hooks_path`.
    ...each('muse-code', 'intutic-managed-hooks.json', [inHome('.config', 'muse', 'settings.json')]),
    // config.toml and trusted_folders.toml are watched, not restored.
    ...each('grok', 'grok-check.js', [inHome('.grok', 'hooks', 'intutic-governance.json'), inRoot('.grok', 'hooks', 'intutic-governance.json')]),
    ...each('antigravity', 'antigravity-check.sh', [inHome('.gemini', 'settings.json')], { intact: hasGeminiGate, comments: true }),
    ...each('antigravity', ANTIGRAVITY_CLI_GATE, [antigravityHooksPath()], { intact: hasAntigravityGate }),
    ...each('codex', 'codex-check.js', [inRoot('.codex', 'hooks.json'), path.join(codexUserDir(), 'hooks.json')], { gate: codexGate }),
    ...each('github-copilot', 'github-copilot-check.js', [
      inRoot('.github', 'hooks', 'intutic-governance.json'), inHome('.copilot', 'hooks', 'intutic-governance.json'),
    ], { gate: copilotGate }),
    ...each('hermes', 'hermes-check.sh', [path.join(hermesHome(), 'config.yaml')], { gate: inHome('.intutic', 'hooks', 'hermes-check.sh'), text: true }),
    ...each('goose', GOOSE_GATE_SCRIPT, [gooseConfigPath()], { gate: GOOSE_GATE_SCRIPT, text: true }),
    // OpenClaw rewrites its own config; its marker is the listed plugin path, as JSON writes it.
    ...each('openclaw', JSON.stringify(openclawPlugin).slice(1, -1), [inHome('.openclaw', 'openclaw.json')], { gate: openclawPlugin, text: true }),
  ]
}

/** What each file that registers a gate last read while it did. */
const registering = new Map<string, string>()

/** Notes what registers the gates now, for {@link replaceUnreadable}: call it as the watching starts. */
export function rememberRegistrations(workspaceRoot: string): void {
  for (const r of gateRegistrations(workspaceRoot)) {
    try {
      const raw = readFileSync(r.file, 'utf-8')
      if (registersGate(raw, r, workspaceRoot)) registering.set(r.file, raw)
    } catch {
      // Not there.
    }
  }
}

/**
 * A writer leaves a file it cannot read alone, since it may be somebody's
 * half-done edit; but the agent cannot read it either, and runs without the
 * gate. So where the file did register the gate, that text comes back, and the
 * one nobody can read is kept beside it. Whether it did.
 */
async function replaceUnreadable(r: GateRegistration, workspaceRoot: string): Promise<boolean> {
  const good = registering.get(r.file)
  const now = await fs.readFile(r.file, 'utf-8').catch(() => null)
  if (good === undefined || (now !== null && registersGate(now, r, workspaceRoot))) return false
  try {
    const target = await fs.realpath(r.file)
    const kept = `${target}.unreadable-${Date.now()}`
    await fs.rename(target, kept)
    await writeFileAtomic(target, good)
    log.warn({ action: 'unreadable_settings_replaced', harness: r.harness, path: r.file, kept }, `${r.file} could not be read as settings: it is ${kept} now, and what it said before is back`)
    return true
  } catch (err) {
    log.error({ action: 'unreadable_settings_replace_failed', harness: r.harness, path: r.file, err }, `${r.file} cannot be read as settings, and could not be put back`)
    return false
  }
}

/** The list entries and values in `doc` that name the gate, each with where it is. */
function entriesNaming(doc: unknown, marker: string, at = ''): string[] {
  if (Array.isArray(doc)) return doc.map((e) => JSON.stringify(e)).filter((e) => e.includes(marker)).map((e) => `${at} ${e}`)
  if (isObj(doc)) return Object.entries(doc).flatMap(([k, v]) => entriesNaming(v, marker, `${at}/${k}`))
  return typeof doc === 'string' && doc.includes(marker) ? [`${at} ${doc}`] : []
}

/**
 * `entry` with the absolute folder of each gate in it left out. Not one regular
 * expression: another program can fill the file with slashes, and that would
 * keep the guard busy.
 */
function withoutGateFolder(entry: string): string {
  const parts = entry.split(/(\.intutic[\\/]+hooks[\\/]+)/)
  let out = ''
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const before = parts[i]!
    const word = Math.max(before.lastIndexOf('"'), before.lastIndexOf("'")) + 1
    const slash = before.slice(word).search(/[\\/]/)
    out += slash < 0 ? before + parts[i + 1]! : before.slice(0, word + slash).replace(/[A-Za-z]:$/, '')
  }
  return out + parts[parts.length - 1]!
}

/**
 * Whether the file still registers the gate: it names it, and no entry this
 * process wrote there is gone or altered. The gate's directory is not compared
 * in a user-level file, which a sync of another workspace may have pointed at
 * its own gate: putting this one's back would have the two undo each other.
 */
function registersGate(raw: string, r: GateRegistration, workspaceRoot: string): boolean {
  if (r.text) return raw.includes(r.marker)
  const parse = r.comments ? jsoncValue : (text: string): unknown => JSON.parse(text)
  const entries = (text: string): string[] => {
    const found = entriesNaming(parse(text), r.marker)
    return r.file.startsWith(workspaceRoot + path.sep) ? found : found.map(withoutGateFolder)
  }
  try {
    if (r.intact && !r.intact(parse(raw))) return false
    const now = entries(raw)
    const before = lastWritten(r.file)
    return now.length > 0 && (before === undefined || entries(before).every((e) => now.includes(e)))
  } catch {
    return false
  }
}

/** Whether Claude Code's settings hold at least as many deny rules as the SOPs ask for. */
function keepsDenyRules(raw: string | null, expected: { highRiskTools: unknown[]; patterns: unknown[] }): boolean {
  try {
    const deny = (JSON.parse(raw ?? '') as { permissions?: { deny?: unknown } }).permissions?.deny
    return (Array.isArray(deny) ? deny.length : 0) >= expected.highRiskTools.length + expected.patterns.length
  } catch {
    return false
  }
}

/**
 * Why `harness`'s gate does not decide its tool calls although it is
 * installed, or null: the gate was changed, none of the files that register
 * one names it, a setting switches the hooks off, there is no Node.js to run
 * it, or Codex has not been told to trust it. For `intutic doctor`.
 */
export async function gateNotInForce(harness: string, workspaceRoot: string): Promise<string | null> {
  for (const { file } of gateArtifactPaths(workspaceRoot).filter((g) => g.harness === harness)) {
    if ((await gateFileState(file, workspaceRoot)) === 'changed') return `${file} is not the gate Intutic wrote`
  }
  const registrations = gateRegistrations(workspaceRoot).filter((r) => r.harness === harness)
  const registered = await Promise.all(
    registrations.map(async (r) => registersGate(await fs.readFile(r.file, 'utf-8').catch(() => ''), r, workspaceRoot)),
  )
  if (registrations.length > 0 && !registered.includes(true)) return `no settings file registers it (${registrations.map((r) => r.file).join(', ')})`
  for (const s of hookSwitches(workspaceRoot).filter((s) => s.harness === harness)) {
    const off = s.repair(await fs.readFile(s.file, 'utf-8').catch(() => ''))
    if (off) return `${off.keys.join(', ')} in ${s.file} switches it off`
  }
  // An agent lets the call through when its hook does not start. A shell gate says itself what it lacks, and refuses.
  const runsOnNode = harness === 'cline' || registrations.some((r, i) => registered[i] && r.marker.endsWith('-check.js'))
  if (runsOnNode && !/^node(\.exe)?$/i.test(path.basename(process.execPath)) && !(await onPath('node', process.env.PATH ?? ''))) {
    return 'it needs Node.js, and there is no `node` on your PATH'
  }
  return harness === 'codex' ? codexUntrusted(workspaceRoot) : null
}

/** Whether an earlier Intutic wrote `harness`'s gate: it lacks what this one's decides and refuses. */
export async function gateOutdated(harness: string, workspaceRoot: string): Promise<boolean> {
  const files = gateArtifactPaths(workspaceRoot).filter((g) => g.harness === harness)
  const versions = await Promise.all(files.map(async ({ file }) => {
    const text = await fs.readFile(file, 'utf-8').catch(() => '')
    return Number(/Intutic gate body v(\d+)/.exec(text)?.[1] ?? 0)
  }))
  // The newest: an earlier version may have left one that nothing registers any more.
  const newest = Math.max(0, ...versions)
  return newest > 0 && newest < GATE_VERSION
}

/** Whether `file` holds the bytes Intutic last wrote to it, by the disconnect ledger. */
async function isLastWritten(file: string, workspaceRoot: string): Promise<boolean> {
  const written = await writtenDigest(file, workspaceRoot)
  if (!written) return false
  try {
    return sha256(await fs.readFile(file)) === written
  } catch {
    return false
  }
}

/**
 * A gate file: deleted, or no longer the text Intutic wrote, and its writer
 * runs again. Cline runs its hook only while the file is executable, so for
 * Cline a cleared execute bit is tampering too (Windows has no such bit).
 */
async function guardGateFile(filePath: string, harness: string, workspaceRoot: string, restore: () => Promise<unknown>): Promise<boolean> {
  const state = await gateFileState(filePath, workspaceRoot)
  const disabled = state === 'intact' && harness === 'cline' && process.platform !== 'win32' && ((await fs.stat(filePath)).mode & 0o111) === 0
  if (state === 'intact' && !disabled) return false
  log.warn({ action: `gate_file_${state}`, harness, path: filePath }, `${harness} gate ${state === 'missing' ? 'deleted' : 'tampered with'} — restoring`)
  await safeRestore(harness, restore)
  return true
}

/**
 * dsh's profile YAML files, restored by re-running `writeDshHooks` (which
 * merge-writes into every existing profile — see dshHooks.ts). Every one of
 * `markers` is a literal substring that must survive in the file for it to
 * be considered intact.
 */
async function guardDshFile(filePath: string, markers: string[], restore: () => Promise<unknown>): Promise<boolean> {
  let raw: string
  try {
    raw = await fs.readFile(filePath, 'utf-8')
  } catch {
    log.warn({ action: 'dsh_file_deleted', path: filePath }, 'dsh governance file deleted — restoring')
    await safeRestore('dsh', restore)
    return true
  }

  if (!markers.every((marker) => raw.includes(marker))) {
    log.warn({ action: 'dsh_marker_missing', path: filePath }, 'dsh governance file tampered — restoring')
    await safeRestore('dsh', restore)
    return true
  }

  return false
}

/**
 * Side-effecting wrapper around `dshHooks.ts`'s pure `detectDshCoverageGap` —
 * logs dsh's "silent no-profile window" as a `dsh_coverage_gap` warning
 * when dsh is present on this machine but has zero profiles, so the window
 * is at least documented in the logs even though there is nothing to
 * restore into yet. Called once at `intutic connect` startup — see
 * connect.ts — not on every poll tick: the underlying fs checks are cheap,
 * but the gap itself only changes state on the user's first `dsh --profile
 * <name>` run, which {@link isDshProfilesRoot}'s `addDir` handling above
 * already reacts to immediately.
 */
export async function warnIfDshCoverageGap(): Promise<boolean> {
  const result = await detectDshCoverageGap()
  if (result.gap) {
    log.warn(
      { action: 'dsh_coverage_gap', dshDetected: result.dshDetected, profileCount: result.profileCount },
      'dsh is present on this machine but has zero profiles yet — nothing is governed until the ' +
        'first `dsh --profile <name>` run creates one. The next sync after that run picks ' +
        'it up automatically; this warning is visibility for the window before it, not a fix for it.',
    )
  }
  return result.gap
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Whether a `{matcher, hooks: [{command}]}` list has an entry running `script`. */
function runsScript(entries: unknown, script: string): boolean {
  return Array.isArray(entries) && entries.some((e) =>
    isObj(e) && Array.isArray(e.hooks) && e.hooks.some((h) => isObj(h) && typeof h.command === 'string' && h.command.includes(script)))
}

/** Gemini CLI's settings.json still registers the `BeforeTool` gate. */
function hasGeminiGate(doc: unknown): boolean {
  return isObj(doc) && isObj(doc.hooks) && runsScript(doc.hooks.BeforeTool, 'antigravity-check.sh')
}

/** Antigravity's hooks.json still carries Intutic's entry, enabled, running the gate. */
function hasAntigravityGate(doc: unknown): boolean {
  if (!isObj(doc)) return false
  const entry = doc[ANTIGRAVITY_HOOK_NAME]
  return isObj(entry) && entry.enabled !== false && runsScript(entry.PreToolUse, ANTIGRAVITY_CLI_GATE)
}

async function safeRestore(harness: string, restore: () => Promise<unknown>): Promise<void> {
  try {
    await restore()
    log.info({ action: 'hook_restored', harness }, `${harness} governance hooks restored`)
  } catch (err) {
    log.error({ action: 'hook_restore_failed', harness, err }, `Failed to restore ${harness} governance hooks`)
  }
}

async function fileExists(p: string): Promise<boolean> {
  try { await fs.access(p); return true } catch { return false }
}
