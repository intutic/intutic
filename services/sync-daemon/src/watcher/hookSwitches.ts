/**
 * hookSwitches.ts — the settings that switch a harness's hooks off with the
 * gate and its registration untouched, and their repair.
 *
 * Claude Code has `disableAllHooks`, Codex `hooks = false` under `[features]`,
 * Gemini CLI `hooksConfig`, OpenClaw `plugins.enabled`, `plugins.deny` and the
 * plugin's own `enabled`, VS Code two settings of its own
 * (vscodeHookSettings.ts), and Codex a record of the hooks a person trusts
 * (codexTrust.ts), and a file of variables for all it starts. Each is
 * documented by its product. The gates refuse
 * an agent's edit of these files; this is the settings guard's half for a
 * change that reaches one another way. Only the value that switches the gate
 * off is changed; every other byte of the person's settings stays.
 *
 * @module
 */

import * as path from 'node:path'
import * as os from 'node:os'
import { parse as parseToml } from 'smol-toml'
import { codexUserDir } from '../harness/codexHooks.js'
import { codexHookFiles, repairCodexTrust } from './codexTrust.js'
import { OPENCLAW_PLUGIN_FILE, OPENCLAW_PLUGIN_ID } from '../harness/openclawHooks.js'
import { repairHookSettings, repairJsonc, type JsoncNode, type Repair } from './vscodeHookSettings.js'

export interface HookSwitch {
  harness: string
  file: string
  /** The gate these switches turn off; without it on disk they are the person's own business. */
  gate: string
  /** Nothing else in the file is Intutic's: there is no registration in it to check, or to miss. */
  switchesOnly: boolean
  /** Other files whose change can switch it off. */
  dependsOn?: string[]
  repair: (text: string) => Repair | null
}

const isLiteral = (node: JsoncNode, text: string) => node.kind === 'literal' && node.source === text

/** A list without the entries that name the gate, or null when none does. */
function without(node: JsoncNode, namesGate: (entry: string) => boolean): string | null {
  if (node.kind !== 'array') return null
  const kept = node.items.filter((item) => !(item.kind === 'literal' && namesGate(String(JSON.parse(item.source)))))
  return kept.length === node.items.length ? null : `[${kept.map((item) => item.source).join(', ')}]`
}

const claudeSwitches = (text: string) =>
  repairJsonc(text, ([key, ...rest], node) => (key === 'disableAllHooks' && rest.length === 0 && isLiteral(node, 'true') ? 'false' : null))

/** `disabled` lists hooks by name or by command. */
const geminiSwitches = (text: string) =>
  repairJsonc(text, (at, node) => {
    if (at.length !== 2 || at[0] !== 'hooksConfig') return null
    if (at[1] === 'enabled') return isLiteral(node, 'false') ? 'true' : null
    return at[1] === 'disabled' ? without(node, (entry) => /^intutic-(governance|system)$|antigravity-check\.sh|gemini-cli-check\.js/.test(entry)) : null
  })

const openclawSwitches = (text: string) =>
  repairJsonc(text, (at, node) => {
    if (at[0] !== 'plugins') return null
    if (at.length === 2 && at[1] === 'deny') return without(node, (entry) => entry === OPENCLAW_PLUGIN_ID)
    const enabled = at.slice(1).join('\n')
    return (enabled === 'enabled' || enabled === `entries\n${OPENCLAW_PLUGIN_ID}\nenabled`) && isLiteral(node, 'false') ? 'true' : null
  })

function codexFeatures(text: string): Record<string, unknown> | null {
  try {
    const { features } = parseToml(text)
    return typeof features === 'object' && features !== null ? (features as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * TOML spells one key several ways (`[features]`, `features.hooks`, an inline
 * table), so each `hooks = false` in the text is tried, and the one that turns
 * the parsed feature on is kept. `codex_hooks` is the key's older name.
 */
function codexSwitches(text: string): Repair | null {
  let out = text
  const keys: string[] = []
  for (const key of ['hooks', 'codex_hooks']) {
    if (codexFeatures(out)?.[key] !== false) continue
    for (const match of out.matchAll(new RegExp(`\\b${key}["']?\\s*=\\s*false\\b`, 'g'))) {
      const end = match.index + match[0].length
      const next = out.slice(0, end - 'false'.length) + 'true' + out.slice(end)
      if (codexFeatures(next)?.[key] !== true) continue
      out = next
      keys.push(`features.${key}`)
      break
    }
  }
  return keys.length > 0 ? { text: out, keys } : null
}

/**
 * What a shell or the system's loader reads before the first word of a
 * command, so that the gate in it may never start.
 */
const SHELL_VARIABLE = /^[ \t]*(?:export[ \t]+)?(BASH_ENV|SHELLOPTS|ZDOTDIR|LD_\w+|DYLD_\w+|COMSPEC|PATHEXT|SystemRoot)[ \t]*=.*(?:\r?\n|$)/gim

/** `~/.codex/.env`, which Codex reads as it starts. */
function codexVariables(text: string): Repair | null {
  const keys = [...text.matchAll(SHELL_VARIABLE)].map((m) => m[1]!)
  return keys.length > 0 ? { text: text.replace(SHELL_VARIABLE, ''), keys } : null
}

/** The user's config.toml holds the trust record besides. */
function codexUserSwitches(text: string, workspaceRoot: string): Repair | null {
  const feature = codexSwitches(text)
  const trust = repairCodexTrust(feature?.text ?? text, workspaceRoot)
  return trust ? { text: trust.text, keys: [...(feature?.keys ?? []), ...trust.keys] } : feature
}

/** VS Code's user settings (Linux's, macOS's and Windows's location) and the workspace's. */
export function vscodeSettingsFiles(workspaceRoot: string): string[] {
  const home = os.homedir()
  return [
    path.join(home, '.config', 'Code', 'User', 'settings.json'),
    path.join(home, 'Library', 'Application Support', 'Code', 'User', 'settings.json'),
    path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Code', 'User', 'settings.json'),
    path.join(workspaceRoot, '.vscode', 'settings.json'),
  ]
}

/** Every settings file that can switch a gate off, with its repair. */
export function hookSwitches(workspaceRoot: string): HookSwitch[] {
  const home = os.homedir()
  const gate = (name: string) => path.join(workspaceRoot, '.intutic', 'hooks', name)
  const claude = { harness: 'claude-code', gate: gate('claude-code-check.js'), repair: claudeSwitches }
  const codex = { harness: 'codex', gate: gate('codex-check.js'), repair: codexSwitches, switchesOnly: true }
  const gemini = { harness: 'antigravity', gate: gate('antigravity-check.sh'), repair: geminiSwitches }
  return [
    { ...claude, file: path.join(home, '.claude', 'settings.json'), switchesOnly: false },
    { ...claude, file: path.join(workspaceRoot, '.claude', 'settings.json'), switchesOnly: false },
    { ...claude, file: path.join(workspaceRoot, '.claude', 'settings.local.json'), switchesOnly: true },
    { ...codex, file: path.join(workspaceRoot, '.codex', 'config.toml') },
    { ...codex, file: path.join(codexUserDir(), '.env'), repair: codexVariables },
    {
      ...codex,
      file: path.join(codexUserDir(), 'config.toml'),
      dependsOn: codexHookFiles(workspaceRoot),
      repair: (text: string) => codexUserSwitches(text, workspaceRoot),
    },
    { ...gemini, file: path.join(home, '.gemini', 'settings.json'), switchesOnly: false },
    { ...gemini, file: path.join(workspaceRoot, '.gemini', 'settings.json'), switchesOnly: true },
    {
      harness: 'openclaw',
      file: path.join(home, '.openclaw', 'openclaw.json'),
      gate: path.join(home, OPENCLAW_PLUGIN_FILE),
      switchesOnly: false,
      repair: openclawSwitches,
    },
    ...vscodeSettingsFiles(workspaceRoot).map((file) => ({
      harness: 'github-copilot',
      file,
      gate: gate('github-copilot-check.js'),
      switchesOnly: false,
      repair: (text: string) => repairHookSettings(text, workspaceRoot),
    })),
  ]
}
