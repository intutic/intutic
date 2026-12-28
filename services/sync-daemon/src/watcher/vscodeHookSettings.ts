/**
 * vscodeHookSettings.ts — the two VS Code settings that can switch off the
 * GitHub Copilot gate, and their repair.
 *
 * VS Code loads hook files from `.github/hooks` (workspace) and
 * `~/.copilot/hooks` (user) by default, so the Copilot gate needs no setting,
 * and no VS Code policy locks `chat.hookFilesLocations`. What can switch the
 * gate off is `chat.useHooks: false` (no hooks at all) or an entry in
 * `chat.hookFilesLocations` mapping one of the gate's locations to `false`.
 * The gates refuse an agent's edit that sets either key
 * (`HOOK_SETTING_PATTERNS`); this is the settings guard's half for a change
 * that reaches the file another way. It flips exactly those values back to
 * `true` and leaves every other byte of the file alone, comments included:
 * VS Code reads settings as JSONC, which `JSON.parse` refuses, and rewriting
 * a person's settings file through a JSON round trip would drop them.
 *
 * @module
 */

import * as path from 'node:path'
import * as os from 'node:os'

/** A parsed JSONC value with the offsets of its text in the file. */
export type JsoncNode =
  | { kind: 'object'; start: number; end: number; source: string; members: Array<{ key: string; value: JsoncNode }> }
  | { kind: 'array'; start: number; end: number; source: string; items: JsoncNode[] }
  | { kind: 'literal'; start: number; end: number; source: string }

/** A settings file's text after a repair, and the keys it changed. */
export interface Repair {
  text: string
  keys: string[]
}

/**
 * Parses JSONC (comments and trailing commas allowed) into {@link JsoncNode}s with
 * offsets. Throws on anything else, and the caller then leaves the file alone.
 */
function parseJsonc(text: string): JsoncNode {
  let i = 0
  const skip = () => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i]!)) i++
      if (text.startsWith('//', i)) {
        const nl = text.indexOf('\n', i)
        i = nl === -1 ? text.length : nl + 1
      } else if (text.startsWith('/*', i)) {
        const close = text.indexOf('*/', i + 2)
        if (close === -1) throw new Error('unterminated comment')
        i = close + 2
      } else {
        return
      }
    }
  }
  const string = (): string => {
    const start = i++
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
    if (i >= text.length) throw new Error('unterminated string')
    i++
    return JSON.parse(text.slice(start, i)) as string
  }
  const value = (): JsoncNode => {
    skip()
    const start = i
    const c = text[i]
    if (c === '{') {
      i++
      const members: Array<{ key: string; value: JsoncNode }> = []
      for (;;) {
        skip()
        if (text[i] === '}') break
        if (text[i] !== '"') throw new Error(`expected a key at ${i}`)
        const key = string()
        skip()
        if (text[i++] !== ':') throw new Error(`expected a colon at ${i - 1}`)
        members.push({ key, value: value() })
        skip()
        if (text[i] === ',') i++
        else if (text[i] !== '}') throw new Error(`expected , or } at ${i}`)
      }
      i++
      return { kind: 'object', start, end: i, source: text.slice(start, i), members }
    }
    if (c === '[') {
      i++
      const items: JsoncNode[] = []
      for (;;) {
        skip()
        if (text[i] === ']') break
        items.push(value())
        skip()
        if (text[i] === ',') i++
        else if (text[i] !== ']') throw new Error(`expected , or ] at ${i}`)
      }
      i++
      return { kind: 'array', start, end: i, source: text.slice(start, i), items }
    }
    if (c === '"') {
      string()
      return { kind: 'literal', start, end: i, source: text.slice(start, i) }
    }
    const m = /^(?:true|false|null|-?\d[\d.eE+-]*)/.exec(text.slice(i, i + 64))
    if (!m) throw new Error(`unexpected input at ${i}`)
    i += m[0].length
    return { kind: 'literal', start, end: i, source: m[0] }
  }
  const root = value()
  skip()
  if (i !== text.length) throw new Error(`trailing input at ${i}`)
  return root
}

/** The value of a JSONC text. Throws on anything else. */
export function jsoncValue(text: string): unknown {
  const value = (node: JsoncNode): unknown =>
    node.kind === 'object' ? Object.fromEntries(node.members.map((m) => [m.key, value(m.value)]))
    : node.kind === 'array' ? node.items.map(value)
    : JSON.parse(node.source)
  return value(parseJsonc(text))
}

/** The files the Copilot gate is registered in, workspace and user level. */
export function copilotHookFiles(workspaceRoot: string): string[] {
  return [
    path.join(workspaceRoot, '.github', 'hooks', 'intutic-governance.json'),
    path.join(os.homedir(), '.copilot', 'hooks', 'intutic-governance.json'),
  ]
}

/** Whether a `chat.hookFilesLocations` key names one of the gate's files or a directory above one. */
function coversGate(location: string, workspaceRoot: string): boolean {
  const trimmed = location.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return false
  const resolved =
    trimmed === '~' || trimmed.startsWith('~/')
      ? path.join(os.homedir(), trimmed.slice(1))
      : path.resolve(workspaceRoot, trimmed)
  return copilotHookFiles(workspaceRoot).some((file) => {
    const rel = path.relative(resolved, file)
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  })
}

/**
 * The settings text with every value `replacement` returns a text for put in
 * its place, and the keys that held one; null when there is none, or the file
 * is not a JSONC object. `replacement` gets each member's key path.
 */
export function repairJsonc(
  text: string,
  replacement: (at: readonly string[], node: JsoncNode) => string | null,
): Repair | null {
  let root: JsoncNode
  try {
    root = parseJsonc(text)
  } catch {
    return null
  }
  const spans: Array<{ start: number; end: number; key: string; to: string }> = []
  const visit = (node: JsoncNode, at: readonly string[]): void => {
    if (node.kind !== 'object') return
    for (const { key, value } of node.members) {
      const here = [...at, key]
      const to = replacement(here, value)
      if (to === null) {
        visit(value, here)
      } else {
        const name = here.map((k, i) => (i === 0 ? k : /^\w+$/.test(k) ? `.${k}` : `["${k}"]`)).join('')
        spans.push({ start: value.start, end: value.end, key: name, to })
      }
    }
  }
  visit(root, [])
  if (spans.length === 0) return null
  let out = text
  for (const span of [...spans].reverse()) out = out.slice(0, span.start) + span.to + out.slice(span.end)
  return { text: out, keys: spans.map((s) => s.key) }
}

/**
 * The settings file's text with every value that switches the Copilot gate
 * off set back to `true`, and the keys it changed; null when nothing in it
 * does, or when it is not a JSONC object.
 */
export function repairHookSettings(text: string, workspaceRoot: string): Repair | null {
  return repairJsonc(text, (at, node) => {
    if (node.kind !== 'literal' || node.source !== 'false') return null
    if (at.length === 1 && at[0] === 'chat.useHooks') return 'true'
    return at.length === 2 && at[0] === 'chat.hookFilesLocations' && coversGate(at[1]!, workspaceRoot) ? 'true' : null
  })
}
