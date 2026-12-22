/**
 * The portable subset of regular expressions every gate pattern is written in:
 * what `grep -E` (GNU, BSD, busybox) and JavaScript read alike. One
 * implementation, used by the sync daemon on every pattern it ships to a gate
 * and by the control plane when a rule is authored, so a rule the daemon would
 * drop, or the bash gates skip, is refused where it is written, with the same
 * reason.
 *
 * @module
 */

/**
 * Rejects any pattern that would not mean the same thing to `grep -E` and to
 * JavaScript.
 *
 * Runs at module load rather than from a test, so a non-portable pattern breaks
 * the import — every writer, every test, immediately — instead of breaking one
 * test that someone might skip. The failure this prevents is not hypothetical:
 * `cursorHooks` and `windsurfHooks` shipped `\s+` for a year.
 *
 * `\s`, `\d`, `\w` and `\b` are forbidden **even though GNU grep accepts them**,
 * because GNU grep is not the only grep — busybox and BSD do not, and a customer
 * running us in an Alpine image would get a gate that silently matches nothing.
 *
 * The same holds the other way: whatever a grep refuses, a bash gate counts as
 * a match, so a pattern only one grep compiles (`Bash|`, `[a-b-c]`) refuses
 * every call there and none in the JavaScript gates. What JavaScript compiles
 * is read token by token for those, and a pattern the scan refuses throws
 * {@link GrepReadsOtherwise}.
 */
export function assertPortableEre(source: string, id: string): void {
  const forbidden: ReadonlyArray<readonly [RegExp, string]> = [
    [/\\[sSdDwWbB]/, 'GNU-only escape class (\\s, \\d, \\w, \\b) — normalisation means you can use a literal space'],
    [
      /\\[tnrvfxu0]/,
      'escape sequence (\\t, \\n, \\x41, …) — POSIX ERE does not define these, so ' +
        'each grep decides for itself whether \\t means a tab or the letter t. ' +
        'BSD grep happens to agree with JavaScript, which is exactly why this is ' +
        'checked rather than trusted. Normalisation removes every reason to need one.',
    ],
    [/\[\[:/, 'POSIX character class [[:alpha:]] — not implemented by JavaScript'],
    [/\(\?/, 'lookaround or non-capturing group — not in POSIX ERE'],
    [/\\[1-9]/, 'backreference — not in POSIX ERE'],
    [/(^|[^\\])\{/, 'unescaped { — interval syntax differs; escape it as \\{ for a literal brace'],
    // `[^` opens a negated bracket expression, which ERE and JavaScript read alike.
    [/(^|[^\\[])[$^]/, 'anchor — patterns match a space-padded string, so use a literal space'],
    [/\t/, 'tab — the .rules snapshot projection is tab-separated'],
    [/'/, "single quote — patterns are emitted into single-quoted shell literals"],
  ]
  for (const [probe, why] of forbidden) {
    if (probe.test(source)) throw new Error(`GuardPattern ${id}: ${why} (in ${JSON.stringify(source)})`)
  }
  // Must compile as a JS RegExp at all.
  try {
    new RegExp(source)
  } catch (err) {
    throw new Error(`GuardPattern ${id}: not a valid RegExp — ${String(err)}`, { cause: err })
  }
  const refuse = (why: string): never => {
    throw new GrepReadsOtherwise(`GuardPattern ${id}: ${why} (in ${JSON.stringify(source)})`)
  }
  // A form JavaScript and Python's re also read otherwise (or one refuses):
  // no gate could enforce it as written, so it is refused outright.
  const drop = (why: string): never => {
    throw new Error(`GuardPattern ${id}: ${why}, and JavaScript and Python read it otherwise (in ${JSON.stringify(source)})`)
  }
  // 'start': at the start of the pattern, a group or an alternative.
  let last: 'start' | 'atom' | 'quantifier' = 'start'
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!
    if (c === '[') {
      let j = i + 1
      if (source[j] === '^') j += 1
      if (source[j] === ']') drop('] first in a bracket expression ([], [^], []a]) — an empty class to JavaScript, a ] or an error to grep')
      const end = source.indexOf(']', j)
      const body = source.slice(j, end)
      if (/\\[A-Za-z0-9]/.test(body)) drop('backslash before a letter or digit in a bracket expression ([\\a]) — a literal to grep, an escape to JavaScript')
      if (body.includes('\\')) refuse('backslash in a bracket expression — a literal to grep, an escape to JavaScript')
      if (/\[[.=:]/.test(body)) refuse('[. [= or [: in a bracket expression — collating elements and classes JavaScript does not implement')
      if (body.length > 1 && body.startsWith(':') && body.endsWith(':')) refuse('[:x:] — GNU grep refuses a class without its outer brackets')
      for (let k = 0; k < body.length; ) {
        if (body[k + 1] === '-' && k + 2 < body.length) {
          k += 3
          if (body[k] === '-' && k + 1 < body.length) refuse('a range followed by - ([a-b-c]) — BSD grep refuses it')
        } else k += 1
      }
      i = end
      last = 'atom'
    } else if (c === '\\') {
      // Before ASCII punctuation a backslash is a literal to both; GNU grep reads \< \> \` as anchors.
      if (/[A-Za-z0-9]/.test(source[i + 1] ?? '')) {
        drop('backslash before a letter or digit (\\a, \\q, \\1) — each grep reads it its own way')
      }
      if (!'!"#$%&()*+,-./:;=?@[\\]^_{|}~'.includes(source[i + 1]!)) {
        refuse('backslash before a character other than ASCII punctuation, or before <, > or ` (\\a, \\ , \\<) — each grep reads it its own way; write the character as it is')
      }
      i += 1
      last = 'atom'
    } else if (c === '{') {
      // The probe above takes \\{ for escaped; busybox grep refuses any { after an escaped backslash, and GNU grep \\{}.
      // Python reads {,n} and {,} as counts, JavaScript as text; Python refuses a count from 4294967295.
      const count = /^\{(\d*)(?:,(\d*))?\}/.exec(source.slice(i))
      if (count && (count[1] === '' ? count[0].includes(',') : Math.max(Number(count[1]), Number(count[2] || 0)) >= 4294967295)) {
        drop('{,n}, {,} or a count from 4294967295 — interval syntax differs')
      }
      refuse('unescaped { — interval syntax differs; escape it as \\{ for a literal brace')
    } else if (c === '(') {
      last = 'start'
    } else if (c === '|' || c === ')') {
      if (last === 'start') refuse('empty alternative or group (a|, |a, a||b, ()) — BSD grep refuses it')
      last = c === '|' ? 'start' : 'atom'
    } else if (c === '*' || c === '+' || c === '?') {
      if (last === 'quantifier') refuse('quantifier on a quantifier (a*?, a+?, a??) — lazy in JavaScript, undefined in POSIX ERE')
      last = 'quantifier'
    } else {
      last = 'atom'
    }
  }
  if (last === 'start') refuse('empty pattern or alternative (a|) — BSD grep refuses it')
}

/** A pattern JavaScript compiles that a grep refuses or reads otherwise ({@link assertPortableEre}'s token scan). */
export class GrepReadsOtherwise extends Error {}

/**
 * The pattern with each lazy quantifier (`*?`, `+?`, `??`) made greedy.
 * Lazy or greedy changes only which span matches, never whether one does,
 * and the gates only ask whether. Read as {@link assertPortableEre} reads it:
 * an escape is one atom, a bracket expression (a `]` first in it a member) is
 * one, and the `?` of `(?` is not a quantifier. A second lazy mark (`a*??`)
 * is left for the checks to refuse.
 */
export function greedyQuantifiers(source: string): string {
  let out = ''
  let last: 'start' | 'atom' | 'quantifier' | 'made-greedy' = 'start'
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!
    if (c === '\\') {
      out += source.slice(i, i + 2)
      i += 1
      last = 'atom'
    } else if (c === '[') {
      let j = i + 1
      if (source[j] === '^') j += 1
      if (source[j] === ']') j += 1
      const end = source.indexOf(']', j)
      if (end === -1) return out + source.slice(i)
      out += source.slice(i, end + 1)
      i = end
      last = 'atom'
    } else if (c === '*' || c === '+' || c === '?') {
      if (c === '?' && last === 'quantifier') {
        last = 'made-greedy'
        continue
      }
      out += c
      last = last === 'start' ? 'atom' : 'quantifier'
    } else {
      out += c
      last = c === '(' || c === '|' ? 'start' : 'atom'
    }
  }
  return out
}
