/**
 * Scope and plan semantics, ported from the proxy so every surface answers
 * "is this change inside the scope?" and "is this run on its plan?" the same
 * way.
 *
 * | Function | Port of |
 * |---|---|
 * | {@link isWithinScope} | `is_within_scope`, `plugins/anomaly/detectors.rs` |
 * | {@link collectScopePaths} | `collect_scope_paths`, `sops.rs`, the org ceiling included |
 * | {@link planOffSteps} | `PlanAdherenceDetector`, `detectors.rs`, with {@link PLAN_DEVIATION_TOLERANCE} |
 * | {@link changeTargets} | `manifest_from_invocations`, `manifest.rs`: the mutation entries of one call |
 * | {@link diffChangedPaths} | (new) the paths a unified or git diff changes |
 *
 * Beside them, what only the gates need: {@link scopeRelativePath} makes a
 * gate's target relative to its workspace root (a path outside the root is
 * out of scope), {@link isPlanExemptTool} names the calls `plan_approval:`
 * never refuses, and {@link isFileWriteCall} says whether a call changed files,
 * which makes an earlier passing test run stale (Q1).
 *
 * Self-contained but for `./phrases.ts`, so `@intutic/gate` keeps a
 * byte-identical copy and the JavaScript hook gates embed
 * {@link SCOPE_MATCH_JS_SOURCE} beside the phrase matcher's source. The
 * Python port is `intutic_clawde/gate/scope_match.py`; the proxy's Rust runs
 * the same `fixtures/scope-plan-vectors.json`. `manifestParity.test.ts`
 * holds the tool and key lists to `manifest.rs` and `actions.rs`.
 *
 * @module
 */

import { hasPhrase, phraseText } from './phrases.js'

/** The share of off-plan steps a plan forgives under `plan_steps_mode: advise` (`PLAN_DEVIATION_TOLERANCE` in detectors.rs). */
export const PLAN_DEVIATION_TOLERANCE = 0.4

/** What an org ceiling disjoint from the workspace list leaves (`NARROWED_TO_NOTHING`, sops.rs): no path is inside it. */
export const NARROWED_TO_NOTHING = '<none: workspace list disjoint from org ceiling>'

/** `WRITE_TOOLS`, manifest.rs. */
export const SCOPE_WRITE_TOOLS: readonly string[] = ['write', 'write_file', 'writefile', 'create_file', 'createfile']
/** `EDIT_TOOLS`, manifest.rs. */
export const SCOPE_EDIT_TOOLS: readonly string[] = ['edit', 'edit_file', 'editfile', 'multiedit', 'apply_patch', 'str_replace', 'notebookedit']
/** `DELETE_TOOLS`, manifest.rs. */
export const SCOPE_DELETE_TOOLS: readonly string[] = ['delete_file', 'deletefile', 'remove_file', 'rm_file']
/** `MOVE_TOOLS`, manifest.rs. */
export const SCOPE_MOVE_TOOLS: readonly string[] = ['move_file', 'movefile', 'rename_file', 'rename']
/** `EDITOR_TOOLS`, actions.rs: the text editor, whose `command` decides whether it writes. */
export const SCOPE_EDITOR_TOOLS: readonly string[] = ['str_replace_editor', 'text_editor', 'texteditor', 'str_replace_based_edit_tool']
/** `PATH_KEYS`, manifest.rs. Folded names (see {@link scopeFoldKey}), so `filePath` is `filepath`. */
export const SCOPE_PATH_KEYS: readonly string[] = ['file_path', 'filepath', 'path', 'filename', 'target_file', 'targetfile', 'notebook_path', 'notebookpath']
/** `COMMAND_KEYS`, manifest.rs. */
export const SCOPE_COMMAND_KEYS: readonly string[] = ['command', 'cmd', 'script']
/** `SHELL_TOOLS`, actions.rs. */
export const SCOPE_SHELL_TOOLS: readonly string[] = ['bash', 'shell', 'run_command', 'runcommand', 'execute_command', 'run_shell_command', 'terminal', 'execute', 'exec']
/** `READ_TOOLS`, actions.rs. */
export const SCOPE_READ_TOOLS: readonly string[] = ['read', 'readfile', 'view', 'cat', 'open_file']
/** A move's source and destination keys, manifest.rs. */
export const SCOPE_MOVE_FROM_KEYS: readonly string[] = ['source', 'source_path', 'sourcepath', 'from', 'old_path', 'oldpath']
export const SCOPE_MOVE_TO_KEYS: readonly string[] = ['destination', 'destination_path', 'destinationpath', 'to', 'new_path', 'newpath']
/** A target is cut to this many bytes, and marked with `…` when it was (`TARGET_MAX`, manifest.rs). */
export const SCOPE_TARGET_MAX_BYTES = 512

/**
 * Tools `plan_approval:` never refuses: the read tools and the search and
 * listing tools an agent needs to write a plan in the first place.
 */
export const PLAN_EXEMPT_TOOLS: readonly string[] = ['read', 'readfile', 'view', 'cat', 'open_file', 'glob', 'grep', 'ls', 'list_dir', 'search', 'todowrite', 'read_file', 'list_directory']

/**
 * Shell phrases that change files in the working tree. With the mutation
 * tools ({@link changeTargets}), a call matching one makes an earlier passing
 * test run stale ({@link isFileWriteCall}).
 */
export const FILE_WRITE_SHELL_PHRASES: readonly string[] = [
  'sed -i',
  'perl -i',
  'perl -pi',
  'git apply',
  'git am',
  'git checkout',
  'git switch',
  'git restore',
  'git reset',
  'git merge',
  'git pull',
  'git rebase',
  'git cherry-pick',
  'git revert',
  'git stash pop',
  'git stash apply',
  'patch -p',
]

/** A mutation one call makes: what it does and the path it names. */
export interface ChangeTarget {
  op: 'write' | 'edit' | 'delete' | 'move'
  target: string
}

/** ASCII lower case, as Rust's `to_ascii_lowercase`. */
function scopeAsciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase())
}

/** `tool_is`, actions.rs: the name, lower-cased, is one of `group` or ends with one. */
export function scopeToolIs(name: string, group: readonly string[]): boolean {
  const lower = name.toLowerCase()
  for (const t of group) if (lower === t || lower.slice(-t.length) === t) return true
  return false
}

/**
 * An argument key as a reader that ignores case reads it (`fold_key`,
 * manifest.rs): Go's encoding/json runs `{"Command": …}` as `command`, and
 * folds the long s into `s` and the Kelvin sign into `k`. Lower case, upper
 * case, lower case again folds every pair Go folds.
 */
export function scopeFoldKey(name: string): string {
  return name.toLowerCase().toUpperCase().toLowerCase()
}

/**
 * The values `keep` accepts of every one of `keys` (folded names) that
 * `input` names in any letter case: in the order of `keys`, one per member
 * whose name folds to the key, in order of member name, values alike as JSON
 * text once. A tool may read any of them, so a gate checks every one, each on
 * its own: no listed key hides another, whatever the letter case of either.
 */
export function scopeKeyedBy(input: unknown, keys: readonly string[], keep: (v: unknown) => boolean): unknown[] {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return []
  const o = input as Record<string, unknown>
  const names = Object.keys(o).sort()
  const folded = names.map(scopeFoldKey)
  const out = new Map<unknown, unknown>()
  for (const k of keys) {
    for (let i = 0; i < names.length; i++) {
      const v = o[names[i]!]
      if (folded[i] !== k || !keep(v)) continue
      let text: unknown = v
      try {
        text = JSON.stringify(v)
      } catch {
        // A value JSON cannot write (only from a caller, never from a parsed call) is its own.
      }
      if (!out.has(text)) out.set(text, v)
    }
  }
  return Array.from(out.values())
}

/** {@link scopeKeyedBy}, the non-empty strings. */
export function scopeKeyed(input: unknown, keys: readonly string[]): string[] {
  return scopeKeyedBy(input, keys, (v) => typeof v === 'string' && v !== '') as string[]
}

/**
 * A call as an argument pattern reads it, read once per call: the JSON as
 * written; whether an object in it names two members whose names fold alike
 * ({@link scopeFoldKey}) with different values ({@link scopeValueText}), when the tool
 * runs one of them and which one is not known here; and, for text that is one
 * JSON value, its member names, which the other readings are built from
 * ({@link scopeReadings}). Text that is not one JSON value has no other
 * reading. A reading can only add a fire ({@link scopeArgFires}).
 */
export interface ScopeArgTexts {
  json: string
  twice: boolean
  call?: ScopeCall
}

/** A JSON call's member names, and the readings built from them so far. */
export interface ScopeCall {
  /** Where each member name's quoted token starts in the text, in order. */
  starts: number[]
  /** Where each one ends: just past its closing quote. */
  ends: number[]
  /** Each member name, decoded. */
  names: string[]
  /** The indices of the names, by folded name. */
  byFolded: Map<string, number[]>
  /** Readings built so far, by the names they respell and how. */
  built: Map<string, string>
}

/**
 * A JSON value's text as JSON.stringify writes the value with each object's
 * members sorted: two texts of one value read alike, a number as an IEEE
 * double (`1` and `1.0`), a boolean never as a number, an object's members in
 * any order.
 */
function scopeValueText(text: string): string {
  return JSON.stringify(JSON.parse(text), (_k, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)))
      : v,
  )
}

/**
 * One pass over JSON text: each member name, where it is, and whether an
 * object in it names two members whose names fold alike with different
 * values ({@link scopeValueText}; a value is cut out of the text only for such a pair, each
 * first one written once, and none once a pair differs). Two values written
 * alike are one value at any depth. A pair written otherwise whose values nest
 * deeper than 100 levels (a scalar nests none, `[]` one) is two values, never
 * compared: one limit on every surface, below every engine's stack; and so is
 * a pair the comparison throws on. Values are otherwise left alone, and no
 * depth of nesting stops it. Only for text that is one JSON value.
 */
function scopeScanNames(json: string): { call: ScopeCall; twice: boolean } {
  const deepest = 100
  // Each open object: its members' values (where each starts and ends, its
  // text as scopeValueText writes it once needed, and the levels it nests) by
  // folded name, the member being read, and where its value starts. An open
  // array is null. And for each open object or array, the deepest level
  // reached inside it, which it passes up when it closes, and inside its
  // member's value since that began.
  const open: Array<{ values: Map<string, [number, number, string | null, number]>; name: string | null; from: number } | null> = []
  const peaks: Array<[number, number]> = []
  const call: ScopeCall = { starts: [], ends: [], names: [], byFolded: new Map(), built: new Map() }
  let twice = false
  const close = (at: number): void => {
    const o = open[open.length - 1]
    if (o == null || o.name === null) return
    let from = o.from
    let to = at
    while (from < to && ' \t\n\r'.indexOf(json.charAt(from)) !== -1) from++
    while (to > from && ' \t\n\r'.indexOf(json.charAt(to - 1)) !== -1) to--
    const levels = peaks[peaks.length - 1]![1] - open.length
    const seen = o.values.get(o.name)
    if (seen === undefined) o.values.set(o.name, [from, to, null, levels])
    else if (!twice && json.slice(seen[0], seen[1]) !== json.slice(from, to)) {
      if (seen[3] > deepest || levels > deepest) twice = true
      else {
        try {
          if (seen[2] === null) seen[2] = scopeValueText(json.slice(seen[0], seen[1]))
          twice = seen[2] !== scopeValueText(json.slice(from, to))
        } catch {
          twice = true // a comparison that throws (the stack) is two values: failing closed
        }
      }
    }
    o.name = null
  }
  let i = 0
  while (i < json.length) {
    const q = json.indexOf('"', i)
    const end = q === -1 ? json.length : q
    for (let g = i; g < end; g++) {
      const c = json.charAt(g)
      if (c === '{' || c === '[') {
        open.push(c === '{' ? { values: new Map(), name: null, from: 0 } : null)
        peaks.push([open.length, open.length])
      } else if (c === ',') close(g)
      else if (c === '}' || c === ']') {
        close(g)
        open.pop()
        const [peak] = peaks.pop()!
        const up = peaks[peaks.length - 1]
        if (up !== undefined) {
          up[0] = Math.max(up[0], peak)
          up[1] = Math.max(up[1], peak)
        }
      }
    }
    if (q === -1) break
    let j = q + 1
    while (j < json.length && json.charAt(j) !== '"') j += json.charAt(j) === '\\' ? 2 : 1
    let colon = j + 1
    while (colon < json.length && ' \t\n\r'.indexOf(json.charAt(colon)) !== -1) colon++
    const top = open[open.length - 1]
    if (json.charAt(colon) === ':' && top != null) {
      const name = JSON.parse(json.slice(q, j + 1)) as string
      const folded = scopeFoldKey(name)
      const at = call.byFolded.get(folded)
      if (at === undefined) call.byFolded.set(folded, [call.names.length])
      else at.push(call.names.length)
      call.starts.push(q)
      call.ends.push(j + 1)
      call.names.push(name)
      top.name = folded
      top.from = colon + 1
      peaks[peaks.length - 1]![1] = open.length
      i = colon + 1
    } else i = j + 1
  }
  return { call, twice }
}

/**
 * {@link ScopeArgTexts} of JSON text (compact, as JSON.stringify writes it).
 * Text that is not one JSON value (the QM security screen passes free text)
 * is read as written only.
 */
export function scopeArgTexts(json: string): ScopeArgTexts {
  try {
    JSON.parse(json)
  } catch {
    return { json, twice: false }
  }
  const { call, twice } = scopeScanNames(json)
  return { json, twice, call }
}

/**
 * The characters of a regex source as JavaScript reads them: each literal
 * character, and null for anything else, which ends a spelling (a class, a
 * group's opening or closing, an alternation, a quantifier, an anchor, an
 * escape such as `\s`). An escaped character that is not a letter or digit is
 * itself (`\"`, `\:`).
 */
export function scopeRegexChars(src: string): Array<string | null> {
  const out: Array<string | null> = []
  const counted = /\{\d+(?:,\d*)?\}/y
  let i = 0
  while (i < src.length) {
    const c = src.charAt(i)
    counted.lastIndex = i
    if (c === '\\') {
      const e = src.charAt(i + 1)
      out.push(e !== '' && !/[A-Za-z0-9]/.test(e) ? e : null)
      i += 2
    } else if (c === '[') {
      out.push(null)
      i = scopeClassEnd(src, i)
    } else if (c === '(') {
      out.push(null)
      i++
      // A group's opening, (?: (?= (?! (?<= (?<! (?<name>, ends at the first : = ! > or ).
      if (src.charAt(i) === '?') {
        while (i < src.length && ':=!>)'.indexOf(src.charAt(i)) === -1) i++
        i++
      }
    } else if (c === '{' && counted.test(src)) {
      out.push(null)
      i = counted.lastIndex
    } else {
      out.push('^$.*+?)|'.indexOf(c) === -1 ? c : null)
      i++
    }
  }
  return out
}

/**
 * The spellings a pattern gives each argument key it names in key position,
 * by folded name ({@link scopeFoldKey}): for each literal `"` followed by a
 * literal `:`, the whole runs of literal characters between it and the
 * literal `"` before it (`"command":`, and each branch of
 * `"(?:command|Command)":`). `chars` is the pattern's characters, null where
 * one is not literal ({@link scopeRegexChars}). A bare word is text, never a
 * key name, and a name split by a group or partly a class is no spelling of
 * the whole name.
 */
export function scopeKeySpellings(chars: ReadonlyArray<string | null>): Map<string, string[]> {
  const out = new Map<string, string[]>()
  const add = (run: string): void => {
    const f = scopeFoldKey(run)
    const list = out.get(f)
    if (list === undefined) out.set(f, [run])
    else if (list.indexOf(run) === -1) list.push(run)
  }
  let quote = -1
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] !== '"') continue
    if (chars[i + 1] === ':' && quote !== -1) {
      let run = ''
      for (let k = quote + 1; k < i; k++) {
        const c = chars[k]
        if (c != null) run += c
        else if (run !== '') {
          add(run)
          run = ''
        }
      }
      if (run !== '') add(run)
    }
    quote = i
  }
  return out
}

/**
 * The readings of a call beside the one as written, for a pattern whose key
 * spellings are `spellings` ({@link scopeKeySpellings}): the call with each
 * member name the pattern spells, and the call does not spell as the pattern
 * does, spelled as the pattern spells it; every other name and every value
 * as written. A key with several spellings gives a reading for every choice
 * of spellings while there are at most sixteen, else the first spelling of
 * each, the second of each, and so on. Each reading is built once per call
 * and kept on it, by the names it respells and how. Text that is not one JSON
 * value has none.
 */
export function scopeReadings(spellings: ReadonlyMap<string, readonly string[]>, args: ScopeArgTexts): string[] {
  const call = args.call
  if (call === undefined) return []
  // The keys to respell: each one's spellings and the names spelled otherwise.
  const respell: Array<{ folded: string; spelt: readonly string[]; at: number[] }> = []
  spellings.forEach((spelt, folded) => {
    const at = (call.byFolded.get(folded) ?? []).filter((k) => spelt.indexOf(call.names[k]!) === -1)
    if (at.length > 0) respell.push({ folded, spelt, at })
  })
  let product = 1
  let widest = 0
  for (const r of respell) {
    product = Math.min(product * r.spelt.length, 17)
    widest = Math.max(widest, r.spelt.length)
  }
  const zip = product > 16
  const out: string[] = []
  for (let n = 0; n < (respell.length === 0 ? 0 : zip ? widest : product); n++) {
    let m = n
    const chosen = respell.map((r) => {
      const w = r.spelt[(zip ? n : m) % r.spelt.length]!
      m = Math.floor(m / r.spelt.length)
      return w
    })
    const at: Array<[number, string]> = []
    respell.forEach((r, k) => {
      for (const i of r.at) at.push([i, chosen[k]!])
    })
    at.sort((a, b) => a[0] - b[0])
    // Keyed by each name respelled and its spelling: another pattern's
    // reading with these spellings may respell other names.
    const id = JSON.stringify(at)
    let text = call.built.get(id)
    if (text === undefined) {
      text = ''
      let from = 0
      for (const [i, w] of at) {
        text += args.json.slice(from, call.starts[i]) + JSON.stringify(w)
        from = call.ends[i]!
      }
      text += args.json.slice(from)
      call.built.set(id, text)
    }
    if (out.indexOf(text) === -1) out.push(text)
  }
  return out
}

/** The index just past the character class that opens at `i` (`[`), as JavaScript reads it. */
function scopeClassEnd(src: string, i: number): number {
  let j = i + 1
  while (j < src.length && src.charAt(j) !== ']') j += src.charAt(j) === '\\' ? 2 : 1
  return j + 1
}

/**
 * A regex source with its negative lookarounds (`(?!…)`, `(?<!…)`) removed,
 * each with whatever it holds: what is left matches more than the source,
 * but not always all of it (`rm(?!x){2}` leaves `rm{2}`), so
 * {@link scopeArgFires} tests both. Escapes and character classes are read as
 * JavaScript reads them, so a paren in either is no group.
 */
export function scopeWithoutExclusions(src: string): string {
  let out = ''
  let i = 0
  while (i < src.length) {
    const c = src.charAt(i)
    if (c === '\\') {
      out += src.slice(i, i + 2)
      i += 2
    } else if (c === '[') {
      const j = scopeClassEnd(src, i)
      out += src.slice(i, j)
      i = j
    } else if (src.startsWith('(?!', i) || src.startsWith('(?<!', i)) {
      let depth = 0
      while (i < src.length) {
        const d = src.charAt(i)
        if (d === '\\') i += 2
        else if (d === '[') i = scopeClassEnd(src, i)
        else {
          if (d === '(') depth++
          else if (d === ')' && --depth === 0) {
            i++
            break
          }
          i++
        }
      }
    } else {
      out += c
      i++
    }
  }
  return out
}

/**
 * Whether an argument pattern fires on a call: where it matches the call as
 * written, or the call with the keys it names in key position spelled as it
 * spells them ({@link scopeReadings}). When an object in the call names a
 * member twice with different values, it also fires where it without its
 * exclusions ({@link scopeWithoutExclusions}) matches the call or a reading,
 * so no exclusion exempts the call; a pattern that then does not compile
 * fires. Text that is not one JSON value is read as written only.
 */
export function scopeArgFires(re: RegExp, args: ScopeArgTexts): boolean {
  if (args.call === undefined) return re.test(args.json)
  let stripped: RegExp | null = re
  const source = args.twice ? scopeWithoutExclusions(re.source) : re.source
  if (source !== re.source) {
    try {
      stripped = new RegExp(source, re.flags)
    } catch {
      stripped = null
    }
  }
  const fires = (t: string): boolean => re.test(t) || (stripped !== re && (stripped === null || stripped.test(t)))
  return fires(args.json) || scopeReadings(scopeKeySpellings(scopeRegexChars(re.source)), args).some(fires)
}

/** `clip`, manifest.rs: the first {@link SCOPE_TARGET_MAX_BYTES} bytes, and `…` when cut. */
function scopeClip(s: string): string {
  let bytes = 0
  let i = 0
  while (i < s.length) {
    const c = s.charCodeAt(i)
    let n = 3
    let w = 1
    if (c < 0x80) n = 1
    else if (c < 0x800) n = 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const l = s.charCodeAt(i + 1)
      if (l >= 0xdc00 && l <= 0xdfff) {
        n = 4
        w = 2
      }
    }
    if (bytes + n > 512) return s.slice(0, i) + '…'
    bytes += n
    i += w
  }
  return s
}

/**
 * Is `target` inside any of `scopes`? Segment-prefix match: `packages/proxy`
 * covers `packages/proxy/src/main.rs`, not `packages/proxy-extras/x.rs`.
 * Leading `./` and `/` and trailing `/` are dropped, and the comparison
 * ignores ASCII case. An empty scope covers everything.
 */
export function isWithinScope(target: string, scopes: readonly string[]): boolean {
  const norm = (s: string): string => {
    let t = s
    while (t.slice(0, 2) === './') t = t.slice(2)
    let a = 0
    while (a < t.length && t.charAt(a) === '/') a++
    t = t.slice(a)
    let b = t.length
    while (b > 0 && t.charAt(b - 1) === '/') b--
    return scopeAsciiLower(t.slice(0, b))
  }
  const t = norm(target)
  for (const raw of scopes) {
    const s = norm(raw)
    if (s === '' || t === s || t.slice(0, s.length + 1) === s + '/') return true
  }
  return false
}

/** A SOP as {@link collectScopePaths} reads it. `roles` are lower case, as the parser keeps them. */
export interface ScopeSop {
  scope: 'workspace' | 'org'
  roles: readonly string[]
  scopePaths: readonly string[]
}

/** `applies_to`, sops.rs: an unscoped SOP applies to everyone; a scoped one only to its roles, and never to a caller with no role. */
export function sopAppliesToRole(roles: readonly string[], role: string): boolean {
  if (roles.length === 0) return true
  if (role === '') return false
  return roles.indexOf(scopeAsciiLower(role)) !== -1
}

/**
 * The path scope in force for `role` (`collect_scope_paths`): the workspace
 * SOPs' scopes, narrowed by the org SOPs' (a workspace scope survives when it
 * is inside an org one; none surviving is {@link NARROWED_TO_NOTHING}; no
 * workspace scope takes the org's), sorted and deduplicated. Empty means
 * unrestricted.
 */
export function collectScopePaths(sops: readonly ScopeSop[], role: string): string[] {
  const workspace: string[] = []
  const org: string[] = []
  for (const s of sops) {
    if (!sopAppliesToRole(s.roles, role)) continue
    for (const p of s.scopePaths) (s.scope === 'org' ? org : workspace).push(p)
  }
  let out: string[]
  if (org.length === 0) out = workspace
  else if (workspace.length === 0) out = org
  else {
    out = workspace.filter((w) => isWithinScope(w, org))
    if (out.length === 0) out = [NARROWED_TO_NOTHING]
  }
  return out.slice().sort().filter((p, i, all) => i === 0 || all[i - 1] !== p)
}

/** A SOP as {@link collectPlanSteps} reads it. */
export interface PlanSop {
  scope: 'workspace' | 'org'
  roles: readonly string[]
  planSteps: readonly string[]
}

/**
 * The plan in force for `role` (`collect_plan_steps`, sops.rs): the
 * workspace SOPs' steps in order, not deduplicated (a plan is a sequence),
 * narrowed by the org SOPs' steps by membership ignoring ASCII case (none
 * surviving is {@link NARROWED_TO_NOTHING}; no workspace plan takes the
 * org's). Empty means no plan.
 */
export function collectPlanSteps(sops: readonly PlanSop[], role: string): string[] {
  const workspace: string[] = []
  const org: string[] = []
  for (const s of sops) {
    if (!sopAppliesToRole(s.roles, role)) continue
    for (const p of s.planSteps) (s.scope === 'org' ? org : workspace).push(p)
  }
  if (org.length === 0) return workspace
  if (workspace.length === 0) return org
  const allowed = org.map(scopeAsciiLower)
  const out = workspace.filter((w) => allowed.indexOf(scopeAsciiLower(w)) !== -1)
  return out.length > 0 ? out : [NARROWED_TO_NOTHING]
}

/**
 * The off-plan steps of `sequence` against `planSteps` (`PlanAdherenceDetector`):
 * empty when there is no plan or no sequence, or when the off-plan share is
 * at most `tolerance`; otherwise the off-plan names, sorted and deduplicated,
 * with the share. Names compare ignoring ASCII case.
 */
export function planOffSteps(sequence: readonly string[], planSteps: readonly string[], tolerance: number): { offPlan: string[]; ratio: number } {
  if (planSteps.length === 0 || sequence.length === 0) return { offPlan: [], ratio: 0 }
  const plan = planSteps.map(scopeAsciiLower)
  const off = sequence.filter((t) => plan.indexOf(scopeAsciiLower(t)) === -1)
  if (off.length === 0) return { offPlan: [], ratio: 0 }
  const ratio = off.length / sequence.length
  if (ratio <= tolerance) return { offPlan: [], ratio }
  return { offPlan: off.slice().sort().filter((p, i, all) => i === 0 || all[i - 1] !== p), ratio: Math.min(1, ratio) }
}

/**
 * The mutations one tool call makes, as the proxy's change manifest records
 * them: a move's source and destination; a text-editor call unless it is a
 * `view`; a write, edit or delete tool's path. Every listed key is read, in
 * any letter case, and gives a target for each of its values
 * ({@link scopeKeyed}). Only path targets that are not empty, each clipped as
 * the manifest clips it. A shell command is never a path, so a shell call has
 * none.
 */
export function changeTargets(tool: string, input: unknown): ChangeTarget[] {
  if (scopeToolIs(tool, ['move_file', 'movefile', 'rename_file', 'rename'])) {
    const ends = scopeKeyed(input, ['source', 'source_path', 'sourcepath', 'from', 'old_path', 'oldpath']).concat(
      scopeKeyed(input, ['destination', 'destination_path', 'destinationpath', 'to', 'new_path', 'newpath']),
    )
    if (ends.length > 0) return ends.map((t): ChangeTarget => ({ op: 'move', target: scopeClip(t) }))
  }
  const keys = ['file_path', 'filepath', 'path', 'filename', 'target_file', 'targetfile', 'notebook_path', 'notebookpath']
  let op: ChangeTarget['op'] | null = null
  if (scopeToolIs(tool, ['str_replace_editor', 'text_editor', 'texteditor', 'str_replace_based_edit_tool'])) {
    // A view only if every spelling of `command` says view: the tool may read any of them.
    const commands = scopeKeyed(input, ['command']).map(scopeAsciiLower)
    op = commands.length > 0 && commands.every((c) => c === 'view') ? null : commands.indexOf('create') !== -1 ? 'write' : 'edit'
    if (op === null) return []
  } else if (scopeToolIs(tool, ['write', 'write_file', 'writefile', 'create_file', 'createfile'])) op = 'write'
  else if (scopeToolIs(tool, ['edit', 'edit_file', 'editfile', 'multiedit', 'apply_patch', 'str_replace', 'notebookedit'])) op = 'edit'
  else if (scopeToolIs(tool, ['delete_file', 'deletefile', 'remove_file', 'rm_file'])) op = 'delete'
  if (op === null) return []
  const kind = op
  return scopeKeyed(input, keys).map((t): ChangeTarget => ({ op: kind, target: scopeClip(t) }))
}

/** One path from a diff header, or null: quotes dropped, a `a/` or `b/` prefix dropped, `/dev/null` and empty refused, anything after a tab cut. */
function scopeDiffPath(raw: string, prefix: string): string | null {
  let p = raw
  const tab = p.indexOf('\t')
  if (tab !== -1) p = p.slice(0, tab)
  // Spaces only (not tabs), trimmed by index: a `/[ ]+$/` backtracks
  // quadratically on a long run of spaces that is not at the end.
  let start = 0
  let end = p.length
  while (start < end && p.charCodeAt(start) === 32) start++
  while (end > start && p.charCodeAt(end - 1) === 32) end--
  p = p.slice(start, end)
  if (p.length >= 2 && p.charAt(0) === '"' && p.charAt(p.length - 1) === '"') p = p.slice(1, -1)
  if (p === '/dev/null' || p === '') return null
  if (prefix !== '' && p.slice(0, prefix.length) === prefix) p = p.slice(prefix.length)
  return p === '' ? null : p
}

/**
 * The paths a diff changes, in the order first seen, each once: from
 * `diff --git a/X b/Y` (both, when it splits unambiguously), `--- a/X`,
 * `+++ b/Y`, `rename from X` and `rename to Y`. `/dev/null` is not a path.
 */
export function diffChangedPaths(diff: string): string[] {
  const out: string[] = []
  const add = (p: string | null) => {
    if (p !== null && out.indexOf(p) === -1) out.push(p)
  }
  for (const raw of diff.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (line.slice(0, 11) === 'diff --git ') {
      const rest = line.slice(11)
      if (rest.slice(0, 2) !== 'a/') continue
      const first = rest.indexOf(' b/')
      if (first === -1) continue
      if (rest.indexOf(' b/', first + 1) === -1) {
        add(scopeDiffPath(rest.slice(0, first), 'a/'))
        add(scopeDiffPath(rest.slice(first + 1), 'b/'))
      } else if ((rest.length - 5) % 2 === 0) {
        // `a/P b/P` with ` b/` inside P: the split that names one path twice.
        const n = (rest.length - 5) / 2
        const a = rest.slice(2, 2 + n)
        if (rest.slice(2 + n, 5 + n) === ' b/' && rest.slice(5 + n) === a) add(scopeDiffPath(a, ''))
      }
    } else if (line.slice(0, 4) === '--- ') add(scopeDiffPath(line.slice(4), 'a/'))
    else if (line.slice(0, 4) === '+++ ') add(scopeDiffPath(line.slice(4), 'b/'))
    else if (line.slice(0, 12) === 'rename from ') add(scopeDiffPath(line.slice(12), ''))
    else if (line.slice(0, 10) === 'rename to ') add(scopeDiffPath(line.slice(10), ''))
  }
  return out
}

/** A POSIX path with `.` and `..` resolved and slashes collapsed; `..` never climbs above `/`. */
function scopeNormalisePath(p: string): string {
  const parts: string[] = []
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return '/' + parts.join('/')
}

/**
 * A Windows path as its volume and the POSIX path on it: `C:\a` is
 * `['c:', '/a']`, `\\srv\share\a` is `['//srv/share', '/a']`. Null without a
 * volume, and for the forms that do not name one place: `C:a` (relative to
 * that drive's own working folder) and `\\?\`, `\\.\`.
 */
function scopeWindowsPath(p: string): [string, string] | null {
  const s = p.split('\\').join('/')
  const drive = scopeAsciiLower(s.charAt(0))
  if (drive >= 'a' && drive <= 'z' && s.slice(1, 3) === ':/') return [drive + ':', s.slice(2)]
  const parts = s.split('/')
  if (s.slice(0, 2) !== '//' || parts.length < 4 || parts[2] === '' || parts[2] === '?' || parts[2] === '.' || parts[3] === '') return null
  return [scopeAsciiLower(parts.slice(0, 4).join('/')), '/' + parts.slice(4).join('/')]
}

/**
 * `target` relative to the workspace `root` (both resolved against `cwd`
 * when relative), or null when it is outside the root, names a home
 * directory (`~`), or either path is not absolute after resolving. A gate
 * checks the result with {@link isWithinScope}; null is out of scope.
 *
 * With a Windows `root`, either slash separates, the root matches in any
 * ASCII case, and the result has `/`. A name of only dots and spaces is null:
 * Windows drops them from the end of a name, so it may be a parent.
 */
export function scopeRelativePath(target: string, cwd: string, root: string): string | null {
  if (target === '' || target.charAt(0) === '~') return null
  const win = scopeWindowsPath(root)
  if (win !== null) {
    const at = scopeWindowsPath(cwd)
    const named = scopeWindowsPath(target)
    const slashed = target.split('\\').join('/')
    if (at === null || (named === null ? at : named)[0] !== win[0]) return null
    if (named === null && (slashed.indexOf(':') !== -1 || slashed.slice(0, 2) === '//')) return null
    for (const seg of slashed.split('/')) if (seg !== '.' && seg !== '..' && /^[. ]+$/.test(seg)) return null
    target = named === null ? slashed : named[1]
    cwd = at[1]
    root = win[1]
  }
  if (cwd.charAt(0) !== '/' || root.charAt(0) !== '/') return null
  const abs = scopeNormalisePath(target.charAt(0) === '/' ? target : cwd + '/' + target)
  const base = scopeNormalisePath(root)
  const same = (a: string, b: string): boolean => a === b || (win !== null && scopeAsciiLower(a) === scopeAsciiLower(b))
  if (same(abs, base)) return ''
  const head = base === '/' ? '/' : base + '/'
  return same(abs.slice(0, head.length), head) ? abs.slice(head.length) : null
}

/** Whether `plan_approval:` lets `tool` run before the plan is approved: one of {@link PLAN_EXEMPT_TOOLS}, ignoring case, bare or as an MCP tool (`mcp__<server>__grep`). */
export function isPlanExemptTool(tool: string): boolean {
  const lower = tool.toLowerCase()
  for (const t of ['read', 'readfile', 'view', 'cat', 'open_file', 'glob', 'grep', 'ls', 'list_dir', 'search', 'todowrite', 'read_file', 'list_directory']) {
    if (lower === t || lower.slice(-(t.length + 2)) === '__' + t) return true
  }
  return false
}

/**
 * Whether the call changed files: a mutation ({@link changeTargets}) or a
 * shell command with one of {@link FILE_WRITE_SHELL_PHRASES} (`sed -i`,
 * `git checkout`, …). An earlier passing test run is stale after one.
 */
export function isFileWriteCall(tool: string, input: unknown): boolean {
  if (changeTargets(tool, input).length > 0) return true
  if (!scopeToolIs(tool, ['bash', 'shell', 'run_command', 'runcommand', 'execute_command', 'run_shell_command', 'terminal', 'execute', 'exec'])) return false
  for (const command of scopeKeyed(input, ['command', 'cmd', 'script'])) {
    const words = phraseText(command)
    for (const p of ['sed -i', 'perl -i', 'perl -pi', 'git apply', 'git am', 'git checkout', 'git switch', 'git restore', 'git reset', 'git merge', 'git pull', 'git rebase', 'git cherry-pick', 'git revert', 'git stash pop', 'git stash apply', 'patch -p']) {
      if (hasPhrase(words, p)) return true
    }
  }
  return false
}

/**
 * The functions above as JavaScript source, for the hook gates to embed
 * after the phrase matcher's source (`PHRASES_JS_SOURCE`), which
 * {@link isFileWriteCall} calls. The lists the functions read are written
 * into them, so the source needs nothing else; `scopeMatch.test.ts` holds
 * those copies to the exported lists.
 */
export const SCOPE_MATCH_JS_SOURCE = [
  scopeAsciiLower,
  scopeToolIs,
  scopeFoldKey,
  scopeKeyedBy,
  scopeKeyed,
  scopeValueText,
  scopeScanNames,
  scopeArgTexts,
  scopeRegexChars,
  scopeKeySpellings,
  scopeReadings,
  scopeClassEnd,
  scopeWithoutExclusions,
  scopeArgFires,
  scopeClip,
  isWithinScope,
  sopAppliesToRole,
  collectScopePaths,
  collectPlanSteps,
  planOffSteps,
  changeTargets,
  scopeDiffPath,
  diffChangedPaths,
  scopeNormalisePath,
  scopeWindowsPath,
  scopeRelativePath,
  isPlanExemptTool,
  isFileWriteCall,
]
  .map((fn) =>
    fn
      .toString()
      .replace(/\(0,\s*(?:[\w$]+_js_\d+|__vite_ssr_import_\d+__)\.([\w$]+)\)/g, '$1')
      .replace(/\b(?:[\w$]+_js_\d+|__vite_ssr_import_\d+__)\.([\w$]+)/g, '$1')
      .replace(/\bexports\./g, ''),
  )
  .join('\n')
  .replace(/\bNARROWED_TO_NOTHING\b/g, JSON.stringify(NARROWED_TO_NOTHING))
