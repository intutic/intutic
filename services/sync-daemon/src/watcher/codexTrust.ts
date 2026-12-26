/**
 * codexTrust.ts — Codex's own record of which hooks a person trusts.
 *
 * Codex runs a hook only once the person has trusted it with `/hooks`. The
 * record is in the user's config.toml, under the hook's file and position:
 *
 *   [hooks.state."/Users/me/.codex/hooks.json:pre_tool_use:0:0"]
 *   enabled = false          # switched off
 *   trusted_hash = "sha256:…" # what was trusted: a changed hook is skipped
 *
 * So a gate can be intact and registered and still decide nothing. This says
 * when that is so, and puts back what the person had decided when something
 * else changed it. It never trusts the gate for them: a hash goes back only if
 * this process saw it in the file before.
 *
 * Read from codex-rs and checked against codex-cli 0.171's `hooks/list`.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import * as path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parse as parseToml } from 'smol-toml'
import { codexUserDir } from '../harness/codexHooks.js'
import type { Repair } from './vscodeHookSettings.js'

type Table = Record<string, unknown>

const isTable = (v: unknown): v is Table => typeof v === 'object' && v !== null && !Array.isArray(v)

/** One registration of the gate, under each name Codex may have given its file. */
interface Entry {
  keys: string[]
  hash: string
}

/** The hashes seen trusted, by the hook file's name in the record. */
const seen = new Map<string, string>()

const fileOf = (key: string) => key.slice(0, key.lastIndexOf(':pre_tool_use:'))

/** The files that register the gate, the user's first: it is the one Codex loads in every project. */
export const codexHookFiles = (workspaceRoot: string): string[] => [
  path.join(codexUserDir(), 'hooks.json'),
  path.join(workspaceRoot, '.codex', 'hooks.json'),
]

function readEntry(file: string): Entry | null {
  try {
    const groups = (JSON.parse(readFileSync(file, 'utf-8')) as { hooks: { PreToolUse: unknown[] } }).hooks.PreToolUse
    for (const [g, group] of groups.entries()) {
      if (!isTable(group) || !Array.isArray(group.hooks)) continue
      for (const [h, hook] of group.hooks.entries()) {
        if (!isTable(hook) || typeof hook.command !== 'string' || !hook.command.includes('codex-check.js')) continue
        // The keys in this order, with `async` said: what Codex hashes.
        const identity = {
          event_name: 'pre_tool_use',
          hooks: [{ async: false, command: hook.command, timeout: hook.timeout, type: 'command' }],
          matcher: group.matcher,
        }
        // Codex resolves links in CODEX_HOME, and not in the default ~/.codex.
        const files = new Set([file, path.join(realpathSync.native(path.dirname(file)), path.basename(file))])
        return {
          keys: [...files].map((f) => `${f}:pre_tool_use:${g}:${h}`),
          hash: `sha256:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`,
        }
      }
    }
  } catch {
    // Missing or not JSON: the registration's own check says so.
  }
  return null
}

const parsed = (toml: string): Table | null => {
  try {
    return parseToml(toml)
  } catch {
    return null
  }
}

const table = (v: unknown): Table => (isTable(v) ? v : {})
const recordOf = (doc: Table, key: string): Table => table(table(table(doc.hooks).state)[key])
const runs = (doc: Table, entry: Entry): boolean =>
  entry.keys.some((k) => recordOf(doc, k).trusted_hash === entry.hash && recordOf(doc, k).enabled !== false)

/** Without prototypes and key order, which the parser and a literal differ in. */
const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v))

/**
 * `toml` with one value of one record set and every other byte as it was, or
 * null. TOML can spell a record as a table, dotted keys or inline tables, so
 * each place the value could go is tried, and the one that parses to exactly
 * the wanted document is kept.
 */
function setValue(toml: string, key: string, field: 'enabled' | 'trusted_hash', value: string | boolean): string | null {
  const doc = parsed(toml)
  if (!doc) return null
  const hooks = table(doc.hooks)
  const state = table(hooks.state)
  const wanted = plain({ ...doc, hooks: { ...hooks, state: { ...state, [key]: { ...recordOf(doc, key), [field]: value } } } })
  const assign = `${field} = ${JSON.stringify(value)}`
  const splice = (at: number, end: number, text: string) => toml.slice(0, at) + text + toml.slice(end)
  function* places(): Generator<string> {
    for (const m of toml.matchAll(new RegExp(`\\b${field}\\s*=\\s*(?:true|false|"[^"\\n]*"|'[^'\\n]*')`, 'g'))) yield splice(m.index, m.index + m[0].length, assign)
    yield `${toml}${toml === '' || toml.endsWith('\n') ? '' : '\n'}\n[hooks.state.${JSON.stringify(key)}]\n${assign}\n`
    for (const m of toml.matchAll(/^[ \t]*\[.*$/gm)) yield splice(m.index + m[0].length, m.index + m[0].length, `\n${assign}`)
    for (const m of toml.matchAll(/\{/g)) for (const text of [` ${assign},`, ` ${assign} `, ` ${JSON.stringify(key)} = { ${assign} },`, ` ${JSON.stringify(key)} = { ${assign} } `]) yield splice(m.index + 1, m.index + 1, text)
  }
  for (const next of places()) {
    const result = parsed(next)
    if (result && isDeepStrictEqual(plain(result), wanted)) return next
  }
  return null
}

/**
 * Codex's config.toml with the gate's record as the person had it, or null
 * when it is: `enabled = false` goes, and a hash seen here before comes back,
 * under the gate's position now. The project's registration counts only while
 * the user's does not run.
 */
export function repairCodexTrust(toml: string, workspaceRoot: string): Repair | null {
  let out = toml
  const keys: string[] = []
  const set = (key: string, field: 'enabled' | 'trusted_hash', value: string | boolean): void => {
    const next = setValue(out, key, field, value)
    if (next === null) return
    out = next
    keys.push(`hooks.state.${JSON.stringify(key)}.${field}`)
  }
  for (const file of codexHookFiles(workspaceRoot)) {
    const entry = readEntry(file)
    if (!entry) continue
    for (const key of entry.keys) {
      const record = recordOf(parsed(out) ?? {}, key)
      if (record.trusted_hash === entry.hash) seen.set(fileOf(key), entry.hash)
      else if (seen.get(fileOf(key)) === entry.hash) set(key, 'trusted_hash', entry.hash)
      if (record.enabled === false) set(key, 'enabled', true)
    }
    if (runs(parsed(out) ?? {}, entry)) break
  }
  return keys.length > 0 ? { text: out, keys } : null
}

const userConfig = () => path.join(codexUserDir(), 'config.toml')
const readConfig = (): string => {
  try {
    return readFileSync(userConfig(), 'utf-8')
  } catch {
    return '' // No config.toml: nothing is trusted.
  }
}

/** Starts from what the person trusts now, so that it can be put back from the first change on. */
export function rememberCodexTrust(workspaceRoot: string): void {
  seen.clear()
  repairCodexTrust(readConfig(), workspaceRoot)
}

/** Why Codex skips the gate although nothing switches it off, or null: nobody has trusted it. */
export function codexUntrusted(workspaceRoot: string): string | null {
  const doc = parsed(readConfig()) ?? {}
  const entries = codexHookFiles(workspaceRoot).map(readEntry).filter((e) => e !== null)
  if (entries.length === 0 || entries.some((e) => runs(doc, e))) return null
  return `${userConfig()} does not say that you trust it, and Codex skips a hook until you do: type /hooks in Codex and trust the Intutic hook`
}
