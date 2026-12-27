/**
 * The places on disk a tool call reaches: what the path rules read beside the
 * call as written, which names `settings.json` only when it is spelled out.
 *
 * A file argument is taken from the folder the call runs in and followed
 * through links. A command is read the way a shell reads it: `cd`, variables,
 * quotes, braces, wildcards, links made in the same command, `bash -c`, and
 * the commands that take a whole folder (`rm -r`, `mv`, `cp`). It is a reader
 * for the rules, not a shell: where it cannot tell which of two things happens
 * it keeps both, and what a value is worked out from only while the command
 * runs (a program's output, a script's own code) it does not know.
 *
 * Only places `hit` accepts are returned. The work is bounded: a command that
 * would take more throws a RangeError, and the gate refuses it.
 *
 * `callPlacesPy.ts` is the same in Python, for the shell gates. Both run
 * `__tests__/fixtures/call-places-vectors.json`: change them together.
 *
 * @module
 */

/** What `callPlaces` asks of the machine. Paths are `/`-separated, a drive letter first on Windows. */
export interface DiskLook {
  /** What the link at a path names, null where something else is, undefined where nothing is. */
  link(path: string): string | null | undefined
  folder(path: string): boolean
  exists(path: string): boolean
  env(name: string): string | undefined
  home: string
  windows: boolean
}

/** How the last command left a terminal that stays open between calls: its folders beside the call's own, and its variables. */
export interface Terminal {
  folders: string[]
  vars: Record<string, string[]>
}

type Word = string[]
type Part = string | string[]

/**
 * `folders`: the working folder first, then any the call names for itself.
 * `guarded`: the protected paths, to know what goes when a folder goes. `hit`: whether a rule for commands, or for file arguments, names a place.
 * `terminal`: how the commands find their terminal, where it stays open; how they leave it is then returned.
 * In a word, a NUL marks a character the shell itself reads: `*?[`, `{,}`, `\`.
 */
export function callPlaces(
  call: { commands: string[]; targets: string[]; folders: string[]; terminal?: Terminal },
  guarded: readonly string[],
  hit: (place: string, of: 'command' | 'target') => boolean,
  look: DiskLook,
): { command: string[]; target: string[]; terminal?: Terminal } {
  const CAP = 64
  const OPEN = ['if', 'case', 'while', 'until', 'for', 'select', 'foreach', '{']
  const SHUT = ['fi', 'esac', 'done', '}']
  const SKIP = ['then', 'do', '!', 'time', 'command', 'builtin', 'exec']
  const DECLARE = ['export', 'declare', 'local', 'readonly', 'typeset', 'set', 'setx']
  const ENTER = ['cd', 'chdir', 'pushd', 'set-location', 'push-location', 'sl']
  const LEAVE = ['popd', 'pop-location']
  const EVAL = ['eval', 'iex', 'invoke-expression']
  const SHELLS = ['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'ash', 'su', 'ssh', 'cmd', 'powershell', 'pwsh', 'wsl', 'busybox']
  const MOVE = ['mv', 'move', 'move-item', 'mi', 'ren', 'rename', 'rename-item']
  const COPY = [...MOVE, 'cp', 'copy', 'copy-item', 'cpi', 'xcopy', 'robocopy', 'install', 'rsync', 'scp', 'ln']
  const REMOVE = [...MOVE, 'rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'unlink', 'shred', 'trash']
  const LIST = ['ls', 'dir', 'du', 'stat', 'file', 'wc']
  const LOOK = [...LIST, 'cat', 'head', 'tail', 'grep', 'md5', 'md5sum', 'shasum', 'sha256sum', 'cksum', 'echo', 'printf', 'basename', 'dirname', 'realpath', 'readlink', 'test']
  const ASSIGN = /^([A-Za-z_]\w*)(\+?)=([^]*)$/

  // Characters looked at for one command, more or less: five times what the longest real one seen took.
  const WORK = 1 << 25
  let work = WORK
  const spend = (n: number): void => {
    if ((work -= n) < 0) throw new RangeError('this command is too long to follow')
  }
  const uniq = (a: string[]): string[] => (a.length < 2 ? a : [...new Set(a)])
  const cap = (a: string[]): string[] => {
    const all = uniq(a)
    // shortcut: past the cap, the folders where every doubtful cd failed or every one worked are kept; raise it if a real script needs the mixed ones.
    return all.length > CAP ? [...all.slice(0, CAP / 2), ...all.slice(-CAP / 2)] : all
  }
  const slashes = (p: string): string => p.replace(/\\/g, '/').replace(/^\/\/\?\//, '')
  const last = (p: string): string => p.split('/').filter(Boolean).pop() ?? ''
  const home = slashes(look.home)

  /** A path taken from a folder, as a shell or a file tool takes it. */
  const at = (dir: string, path: string): string => {
    let p = slashes(path)
    if (p === '~' || p.startsWith('~/')) p = home + p.slice(1)
    if (look.windows && /^\/[a-z](\/|$)/i.test(p)) p = `${p[1]}:${p.slice(2)}`
    return /^([a-z]:)?\//i.test(p) ? p : `${dir}/${p}`
  }
  /** Its steps counted, as `cd` counts them: `a/x/../b` is `a/b`. */
  const norm = (p: string): string => {
    spend(p.length)
    const out: string[] = []
    for (const s of p.split('/')) {
      if (s === '..') {
        if (out.length > 1) out.pop()
      } else if (!out.length || (s && s !== '.')) out.push(s)
    }
    return out.join('/')
  }
  // Links the command itself makes, then those on the disk.
  const made = new Map<string, string>()
  const links = new Map<string, string | null | undefined>()
  const link = (p: string): string | null | undefined => {
    if (!links.has(p)) links.set(p, look.link(p))
    return links.get(p)
  }
  /** Whether the last path given to `real` names something, a broken link too. */
  let named = false
  /** The place itself, links followed as the disk follows them; the part that does not exist yet is kept. */
  const real = (p: string): string => {
    named = false
    if (p.length > 4096) return norm(p)
    spend(p.length * 4)
    const todo = p.split('/').reverse()
    let out: string[] = []
    // Nothing is below a folder that is not there, and under macOS's /home each question takes 10 ms.
    let there = true
    let last: boolean | undefined
    for (let hops = 0; todo.length; ) {
      const s = todo.pop()!
      if (s === '..') {
        if (out.length > 1) out.pop()
        there = true
        continue
      }
      if (out.length && (!s || s === '.')) continue
      out.push(s)
      if (out.length < 2 || hops >= 40) continue
      const here = out.join('/')
      const to: string | null | undefined = made.get(here.toLowerCase()) ?? (there ? link(here) : undefined)
      there = to !== undefined
      // The path's own last name: what a link leads to is put back on `todo` below.
      if (!todo.length) last ??= there
      if (typeof to !== 'string') continue
      hops++
      const next = slashes(to)
      if (/^([a-z]:)?\//i.test(next)) out = []
      else out.pop()
      todo.push(...next.split('/').reverse())
    }
    named = last ?? there
    return out.join('/')
  }

  let folders = uniq(call.folders.slice(0, 1).map((f) => norm(at('', f))))
  folders = uniq([...folders, ...call.folders.slice(1).map((f) => norm(at(folders[0]!, f)))])

  // A protected path can itself be a link (dotfiles kept elsewhere): the file it names is then the protected one.
  const aliases: [string, string][] = []
  for (const root of uniq([home, ...folders])) {
    for (const g of guarded) {
      if (g.startsWith('/')) continue
      const p = norm(`${root}/${g}`)
      const r = real(p)
      if (r !== p && !hit(r, 'command')) aliases.push([r.toLowerCase(), p])
    }
  }

  const found = { command: new Set<string>(), target: new Set<string>() }
  let of: 'command' | 'target' = 'target'
  const seen = new Set<string>()
  /** Keeps a place the rules name. A bare word (`npm test`) is one only where something has that name. */
  const add = (p: string, bare: boolean): void => {
    spend(p.length)
    if (seen.has(p)) return
    seen.add(p)
    spend(p.length * 8)
    for (const q of uniq([norm(p), real(p)])) {
      // The rules last: the first match of one costs milliseconds.
      if ((!bare || named) && hit(q, of)) found[of].add(q)
      const low = q.toLowerCase()
      for (const [r, g] of aliases) if (low === r || low.startsWith(`${r}/`)) found[of].add(g + q.slice(r.length))
    }
  }

  const heads = uniq(
    guarded.flatMap((g) => {
      const parts = g.split('/').filter(Boolean)
      return parts.slice(1).map((_, n) => parts.slice(0, n + 1).join('/'))
    }),
  )
  /** Whether a pattern, its wildcards marked, stands for this name in any letter case. */
  const glob = (pattern: string, name: string): boolean => {
    const t = pattern.toLowerCase().replace(/\0\[[^\]]*\]/g, '\0?').match(/\0?[^]/g) ?? []
    const to = name.toLowerCase()
    let [i, j, star, mark] = [0, 0, -1, 0]
    while (j < to.length) {
      spend(1)
      if (t[i] === '\0*') {
        star = i++
        mark = j
      } else if (t[i] === '\0?' || t[i] === to[j]) {
        i++
        j++
      } else if (star >= 0) {
        i = star + 1
        j = ++mark
      } else return false
    }
    while (t[i] === '\0*') i++
    return i === t.length
  }
  /** The wanted paths a path with wildcards can stand for, anywhere in it or only at its end. */
  const fit = (p: string, wanted: readonly string[], atEnd: boolean): string[] => {
    const parts = p.split('/')
    spend(parts.length * wanted.length)
    // A shell's wildcard does not stand for a leading dot.
    const is = (i: number, name: string): boolean => !(name[0] === '.' && parts[i]![0] === '\0') && glob(parts[i]!, name)
    const out: string[] = []
    for (const w of wanted) {
      const names = w.split('/').filter(Boolean)
      const end = parts.length - names.length
      for (let i = atEnd ? Math.max(end, 1) : 1; i <= end; i++) {
        if (names.every((name, j) => is(i + j, name))) out.push([...parts.slice(0, i), ...names].join('/'))
      }
    }
    return out
  }

  /** The names in a word: the whole of it, and the parts of an option, a list, or a line of code. */
  const spellings = (word: string): string[] => {
    spend(word.length)
    // One call to push cannot take the parts of a long word.
    const out = (word.includes('\n') ? [] : [word]).concat(/[\s'"`=,:;@()<>{}|&[\]!]/.test(word) ? word.split(/[\s'"`=,:;@()<>{}|&[\]!]+/) : [])
    if (/^-[A-Za-z]./.test(word)) out.push(word.slice(2))
    return uniq(out.map((w) => w.replace(/\0(?![*?[])/g, ''))).filter(Boolean)
  }
  /** `listed`: the command only lists what a wildcard stands for, as `ls .claude` does. */
  const name = (word: string, from: string[], listed = false): void => {
    let bases = from
    if (word.includes('chdir')) {
      // Code that changes folder: Python, Node, Ruby, Perl and PHP all spell it so.
      for (const m of word.matchAll(/chdir[\s(]*['"]([^'"]+)/g)) bases = cap([...bases, ...bases.map((b) => norm(at(b, m[1]!)))])
    }
    for (const w of spellings(word)) {
      const bare = !/[/.\\~]/.test(w)
      // A word of a text, not of the command.
      if (bare && w !== word && /\s/.test(word)) continue
      for (const b of bases) {
        const p = at(b, w)
        if (!p.includes('\0')) add(p, bare)
        else if (!listed) for (const q of fit(real(p), guarded, false)) if (p.endsWith('/') ? look.folder(q) : look.exists(q)) add(q, false)
      }
    }
  }
  /** What of the protected paths is in this folder, when it is the folder of one. */
  const inside = (folder: string): string[] => {
    spend(folder.length + guarded.length * 8)
    const low = `${folder.toLowerCase()}/`
    const out: string[] = []
    for (const g of guarded) {
      const parts = g.split('/').filter(Boolean)
      for (let n = 1; n < parts.length; n++) {
        if (low.endsWith(`/${parts.slice(0, n).join('/').toLowerCase()}/`)) out.push(parts.slice(n).join('/'))
      }
    }
    return out
  }
  /** A whole folder removed or moved takes the protected files in it along. */
  const remove = (word: string, bases: string[]): void => {
    for (const b of bases) {
      const p = norm(at(b, word))
      // Removing a link leaves what it names.
      const spot = `${real(p.split('/').slice(0, -1).join('/'))}/${last(p)}`
      for (const q of p.includes('\0') ? fit(spot, heads, true) : uniq([p, spot])) {
        if (!look.folder(q)) continue
        for (const tail of inside(q)) if (look.exists(`${q}/${tail}`)) add(`${q}/${tail}`, false)
        const low = `${q.toLowerCase()}/`
        for (const [r, g] of aliases) if (r.startsWith(low)) found[of].add(g)
      }
    }
  }

  const vars = new Map<string, Word>(Object.entries(call.terminal?.vars ?? {}))
  const origin = uniq([...folders, ...(call.terminal?.folders ?? [])])
  let dirs = origin
  let prev = dirs
  const stack: string[][] = []
  const frames: { entry: string[]; ends: string[] }[] = []
  let deep = 0

  const value = (key: string): Word => {
    const v = vars.get(key) ?? (key === 'PWD' ? dirs : key === 'OLDPWD' ? prev : key === 'HOME' ? [home] : [look.env(key) ?? ''])
    for (const s of v) spend(s.length)
    return v
  }
  /** Every text a word can be, one per choice of its values; past the cap, each text takes the next choice. */
  const spell = (parts: Part[]): Word => {
    let out: string[][] = [[]]
    for (const s of parts) {
      if (typeof s === 'string') for (const o of out) o.push(s)
      else if (s.length === 1 || out.length >= CAP) out.forEach((o, k) => o.push(s[k % s.length]!))
      else {
        out = out.flatMap((o) => s.map((x) => [...o, x])).slice(0, CAP)
        spend(out.length * out[0]!.length)
      }
    }
    return uniq(
      out.map((o) => {
        const w = o.join('')
        spend(w.length)
        return w
      }),
    )
  }
  const plain = (w: string): string => w.replace(/\0/g, '')
  /** A backslash as each system reads it: an escape, or a separator. */
  const readings = (w: string): string[] => (w.includes('\0\\') ? [w.replace(/\0\\/g, ''), w.replace(/\0\\/g, '/')] : [w])
  const braces = (w: string): string[] => {
    const done: string[] = []
    let todo = [w]
    while (w.includes('\0{') && todo.length && done.length + todo.length <= 256) {
      const x = todo.shift()!.replace(/\0\{([^\0]*(?:\0[^{},][^\0]*)*)\0\}/g, '{$1}')
      const m = /\0\{([^\0]*(?:\0[^{}][^\0]*)*)\0\}/.exec(x)
      if (!m) done.push(x)
      else todo = [...m[1]!.split('\0,').map((s) => x.slice(0, m.index) + s + x.slice(m.index + m[0].length)), ...todo]
    }
    return [...done, ...todo].map((x) => x.replace(/\0([{},])/g, '$1'))
  }
  const tool = (w: string): string =>
    last(slashes(plain(w)))
      .toLowerCase()
      .replace(/\.(exe|cmd)$/, '')
  const assign = (key: string, values: Word, sure: boolean): void => {
    const v = values.length ? uniq(values.flatMap(readings).map(plain)) : ['']
    vars.set(key, sure && !frames.length && !deep ? v : uniq([...v, ...(vars.get(key) ?? [look.env(key) ?? []].flat())]).slice(0, CAP))
  }
  const nested = <T>(run: () => T): T => {
    if (++deep > 40) throw new RangeError('this command is nested too deeply to follow')
    const out = run()
    deep--
    return out
  }
  const scoped = (run: () => Word): Word => {
    const [d, p] = [dirs, prev]
    const out = nested(run)
    dirs = d
    prev = p
    return out
  }
  const turn = (): void => {
    const f = frames[frames.length - 1]
    if (!f) return
    f.ends.push(...dirs)
    dirs = f.entry
  }

  /**
   * One command, its words already spelled out. Returns them, as what its output may hold.
   * `aside`: where its input and output go, and its here-documents.
   */
  const command = (raw: Word[], aside: Word[], piped: Word[]): Word => {
    const expand = (w: Word): Word => {
      const v = w.some((x) => x.includes('%')) ? w.map((x) => x.replace(/%([A-Za-z_]\w*)%/g, (m, key) => (vars.has(key) || look.env(key) !== undefined ? value(key)[0]! : m))) : w
      return v.length === 1 && !v[0]!.includes('\0') ? v : uniq(v.flatMap(readings).flatMap(braces))
    }
    const args = raw.map(expand)
    for (const w of aside) for (const v of expand(w)) name(v, dirs)
    let k = 0
    let loop = false
    for (; k < args.length; k++) {
      const w = args[k]![0]!
      if (OPEN.includes(w)) {
        frames.push({ entry: dirs, ends: [] })
        loop = w === 'for' || w === 'select'
      } else if (w === 'else' || w === 'elif') turn()
      else if (SHUT.includes(w)) {
        const f = frames.pop()
        if (f) dirs = cap([...f.entry, ...f.ends, ...dirs])
      } else if (!SKIP.includes(w)) break
    }
    const words = args.slice(k)
    if (!words.length) return ['']
    if (loop) assign(words[0]![0]!, words.slice(2).flat(), false)
    const first = words.findIndex((w) => !ASSIGN.test(w[0]!))
    const cmd = first < 0 ? [] : words.slice(first)
    const verb = cmd.length ? tool(cmd[0]![0]!) : ''
    const sure = !cmd.length || DECLARE.includes(verb)
    // What stands after a command is its own, unless the command sets variables.
    for (const w of sure || verb === 'env' ? words : words.slice(0, first)) {
      const got = w.map((v) => ASSIGN.exec(v)).filter((m) => m !== null)
      if (got.length) assign(got[0]![1]!, got[0]![2] ? spell([value(got[0]![1]!), got.map((m) => m[3]!)]) : got.map((m) => m[3]!), sure)
    }
    const rest = cmd.slice(1)

    let bases = dirs
    words.forEach((w, n) => {
      for (const v of w) {
        const m = /^(?:-C|--(?:directory|cwd|chdir|work-tree|prefix|dir))(?:=([^]*))?$/.exec(v)
        const to = m ? (m[1] === undefined ? (words[n + 1] ?? []) : [m[1]]) : /^-C./.test(v) ? [v.slice(2)] : []
        if (to.length) bases = cap([...bases, ...dirs.flatMap((d) => to.map((t) => norm(at(d, plain(t)))))])
      }
    })
    words.forEach((w, n) => {
      // The command itself is a program, not a file, unless it is spelled as one.
      for (const v of w) if (n !== first || /[/\\]/.test(v)) name(v, bases, LIST.includes(verb))
    })

    if (ENTER.includes(verb)) {
      const to = rest.filter((w) => w[0] === '-' || !w[0]!.startsWith('-')).pop()
      if (verb.startsWith('push')) stack.push(dirs)
      const next: string[] = []
      const stay: string[] = []
      for (const d of dirs) {
        const values = !to ? [home] : to[0] === '-' ? prev : to.map((t) => norm(at(d, t)))
        for (const q of values) next.push(...(q.includes('\0') ? fit(q, heads, true) : [q]))
        // A cd that may fail leaves the shell where it was.
        if (values.length !== 1 || !look.folder(values[0]!)) stay.push(d)
      }
      prev = dirs
      dirs = cap([...stay, ...next])
      return ['']
    }
    if (LEAVE.includes(verb)) {
      dirs = stack.pop() ?? dirs
      return ['']
    }
    if (EVAL.includes(verb)) {
      for (const s of spell(rest.flatMap((w) => [w.map(plain), ' ']))) read(s)
      return ['']
    }
    const scripts = [...cmd.slice(cmd.findIndex((w) => SHELLS.includes(tool(w[0]!))) + 1 || cmd.length), ...(SHELLS.includes(verb) ? [...aside, ...piped] : [])]
    for (const w of scripts) for (const v of w) if (/[\s;&|]/.test(v)) scoped(() => read(plain(v)))

    const after = (tools: string[]): Word[] | null => {
      const n = cmd.findIndex((w) => tools.includes(tool(w[0]!)))
      return n < 0 ? null : cmd.slice(n + 1)
    }
    const files = (w: Word[]): Word[] => w.filter((x) => !x[0]!.startsWith('-'))
    const copied = after(COPY)
    const goal: Word[] = []
    if (copied) {
      const list = files(copied)
      const t = copied.findIndex((w) => w[0] === '-t' || w[0] === '--target-directory' || w[0] === '--target')
      const inline = copied.flatMap((w) => w.filter((v) => v.startsWith('--target-directory=')).map((v) => v.slice(19)))
      goal.push(inline.length ? inline : ((t < 0 ? list[list.length - 1] : copied[t + 1]) ?? []))
      const link = after(['ln'])
      if (link && list.length === 1) goal[0] = ['.']
      for (const from of list) {
        if (from === goal[0]) continue
        for (const s of from) {
          const path = slashes(s)
          for (const g of goal[0]!) {
            const to = `${g}/${last(path)}`
            if (!to.includes('\0')) name(to, bases)
            // A folder copied, or what is in it: `x/`, `x/.` and `x/*`.
            const pairs = [[path, to]]
            if (/(^|\/)(\.|[^/]*\0[^/]*)?$/.test(path)) pairs.push([path.replace(/[^/]*$/, '') || '.', g])
            for (const b of bases) {
              for (const [source, dest] of pairs) {
                const q = real(at(b, dest!))
                // A protected file is written over only where both have it.
                for (const tail of inside(q)) if (look.exists(`${q}/${tail}`) && look.exists(norm(`${at(b, source!)}/${tail}`))) add(`${q}/${tail}`, false)
              }
              if (!link) continue
              const soft = link.some((w) => /^-[a-z]*s/.test(w[0]!) || w[0] === '--symbolic')
              const spot = norm(at(b, look.folder(norm(at(b, g))) ? to : g))
              made.set(spot.toLowerCase(), soft && path[0] !== '~' ? path : at(b, path))
              seen.clear()
            }
          }
        }
      }
    }
    // rmdir takes an empty folder only, unless told otherwise.
    const spares = /^(rmdir|rd)$/.test(verb) && !rest.some((w) => /^(\/s|-r)/i.test(w[0]!))
    if (!spares) for (const w of files(after(REMOVE) ?? [])) if (w !== goal[0]) for (const v of w) remove(v, bases)
    const search = after(['find'])
    if (search) {
      const stop = search.findIndex((w) => w[0]!.startsWith('-'))
      const roots = (stop < 0 ? search : search.slice(0, stop)).flat()
      const run = search.findIndex((w) => /^-(exec|ok)(dir)?$/.test(w[0]!))
      const acts = search.some((w) => w[0] === '-delete') || (run >= 0 && !LOOK.includes(tool(search[run + 1]?.[0] ?? '')))
      const asked: Record<string, string[]> = { name: [], path: [], not: [] }
      search.forEach((w, n) => {
        const m = /^-i?(name|path|wholename)$/.exec(w[0]!)
        const kind = /^(-not|!)$/.test(search[n - 1]?.[0] ?? '') ? 'not' : m?.[1] === 'name' ? 'name' : 'path'
        if (m) asked[kind]!.push(...(search[n + 1] ?? []))
      })
      for (const r of roots) for (const v of asked.name!) if (!/[*?[]/.test(v)) name(`${r}/${v}`, bases)
      const fits = (v: string, p: string): boolean => glob(v.replace(/\0?([*?[])/g, '\0$1'), v.includes('/') ? p : last(p))
      if (acts) {
        for (const b of bases) {
          for (const r of roots) {
            const q = real(at(b, r))
            if (!look.folder(q)) continue
            for (const tail of [...inside(q), ...guarded]) {
              const p = `${q}/${tail}`
              const wanted = [asked.name!, asked.path!].every((all) => !all.length || all.some((v) => fits(v, p))) && !asked.not!.some((v) => fits(v, p))
              if (wanted && look.exists(p)) add(p, false)
            }
          }
        }
      }
    }
    // A folder's permissions: the rule names the folder, wherever it was reached from.
    for (const w of files(after(['chmod']) ?? [])) {
      for (const v of w) {
        for (const b of bases) {
          const p = at(b, v)
          for (const q of p.includes('\0') ? fit(real(p), heads, true) : [norm(p), real(p)]) if (hit(`chmod ${last(q)}`, of)) found[of].add(`chmod ${last(q)}`)
        }
      }
    }
    return uniq(['', ...words.flat()]).slice(0, CAP)
  }

  const read = (text: string): Word => reader(text).list('')
  const inQuotes = (text: string): Part[] => reader(text).quoted('')
  const reader = (text: string): { list(end: string): Word; quoted(end: string): Part[] } => {
    const n = text.length
    spend(n * 4)
    let i = 0
    // Where this line's here-documents begin and end.
    let bodyAt = -1
    let bodyEnd = 0
    let sums = 0
    const take = (re: RegExp): RegExpExecArray | null => {
      re.lastIndex = i
      const m = re.exec(text)
      if (m) i = re.lastIndex
      return m
    }
    /** `${name<op>}` */
    const change = (key: string, op: string): Word => {
      const v = value(key)
      let m = /^:?([-=+])([^]*)$/.exec(op)
      if (m) {
        const other = spell(inQuotes(m[2]!))
        const out = m[1] === '+' ? ['', ...other] : uniq([...v.filter(Boolean), ...other])
        if (m[1] === '=') assign(key, out, true)
        return out
      }
      const pattern = (t: string): string => t.replace(/["']/g, '').replace(/\\?([*?[])/g, '\0$1')
      m = /^(%%?|##?)([^]*)$/.exec(op)
      if (m) {
        const [o, t] = [m[1]!, pattern(m[2]!)]
        // Where the part taken off starts or ends: the nearest place first, for one sign, else the farthest.
        return v.map((x) => {
          const cuts = Array.from({ length: x.length + 1 }, (_, k) => k)
          if ((o[0] === '%') === (o.length === 1)) cuts.reverse()
          const cut = cuts.find((k) => glob(t, o[0] === '%' ? x.slice(k) : x.slice(0, k)))
          return cut === undefined ? x : o[0] === '%' ? x.slice(0, cut) : x.slice(cut)
        })
      }
      m = /^\/([/#%]?)((?:\\[^]|[^\\/])*)(?:\/([^]*))?$/.exec(op)
      if (m?.[2]) {
        const from = m[2].replace(/["']/g, '').replace(/\\([^])/g, '$1')
        const to = spell(inQuotes(m[3] ?? ''))[0]!
        if (!from) return v
        return v.map((x) => {
          const [first, ...rest] = x.split(from)
          spend(x.length + rest.length * to.length)
          return m![1] === '/' ? [first, ...rest].join(to) : rest.length ? first + to + rest.join(from) : x
        })
      }
      m = /^: ?(-?\d+)(?::(\d+))?$/.exec(op)
      if (m) {
        const [from, size] = [Number(m[1]), m[2]]
        return v.map((x) => x.slice(from).slice(0, size === undefined ? undefined : Number(size)))
      }
      return v
    }
    /** What is in the parentheses opened before i. In doubled ones, `<<` is a shift. */
    const group = (): Word => {
      const sum = text[i] === '(' ? 1 : 0
      sums += sum
      const out = scoped(() => list(')'))
      sums -= sum
      i++
      return out
    }
    /** What the `$` or backtick at i stands for. */
    const substitute = (): Word => {
      if (text[i] === '`') {
        const m = take(/`((?:[^`\\]|\\[^])*)`/y)
        if (!m) {
          spend(n - i)
          i++
          return ['`']
        }
        return scoped(() => read(m[1]!.replace(/\\([\\`$])/g, '$1')))
      }
      i++
      if (text[i] === '(') {
        i++
        return group()
      }
      if (text[i] === '{') {
        let open = 1
        const from = ++i
        for (; i < n && open; i++) open += text[i] === '{' ? 1 : text[i] === '}' ? -1 : 0
        const m = /^[#!]?([A-Za-z_]\w*)(?:\[[^\]]*\])?([^]*)$/.exec(text.slice(from, open ? n : i - 1))
        return m ? nested(() => change(m[1]!, m[2]!)) : ['']
      }
      const m = take(/(?:env:)?([A-Za-z_]\w*)|[@*#?$!0-9-]/iy)
      return m ? (m[1] ? value(m[1]) : ['']) : ['$']
    }
    /** The inside of double quotes, up to `end`, or the whole text. */
    const quoted = (end: string): Part[] => {
      const out: Part[] = ['']
      while (i < n && text[i] !== end) {
        const m = take(/[^\\"$`]+/y)
        const next = text[i + 1]
        if (m) out.push(m[0])
        else if (text[i] === '$' || text[i] === '`') out.push(substitute())
        else if (text[i] === '"' || next === undefined || !'\\"$`\n'.includes(next)) out.push(text[i++]!)
        else {
          if (next !== '\n') out.push(next)
          i += 2
        }
      }
      i++
      return out
    }
    const hereDocument = (m: RegExpExecArray): Word => {
      const end = m[2] ?? m[3] ?? m[4]!
      if (bodyAt < 0) {
        bodyAt = text.indexOf('\n', i)
        if (bodyAt < 0) bodyAt = n
        bodyEnd = bodyAt + 1
      }
      const from = bodyEnd
      for (let j = from; ; ) {
        const e = text.indexOf('\n', j)
        const line = text.slice(j, e < 0 ? n : e)
        if (e < 0 || (m[1] ? line.replace(/^\t+/, '') : line).replace(/\r$/, '') === end) {
          bodyEnd = e < 0 ? n : e + 1
          const body = text.slice(from, e < 0 && line !== end ? n : j)
          return m[4] === undefined ? [body] : spell(inQuotes(body))
        }
        j = e + 1
      }
    }
    /** The commands up to `end`. Returns what the last one's output may hold. */
    const list = (end: string): Word => {
      let words: Word[] = []
      let parts = null as Part[] | null
      let out: Word = ['']
      let aside: Word[] = []
      let piped: Word[] = []
      let redirected = false
      let start = dirs
      let chained = false
      let doubt = false
      const put = (s: Part): void => void (parts ??= []).push(s)
      const endWord = (): void => {
        if (parts) (redirected ? aside : words).push(spell(parts))
        if (parts) redirected = false
        parts = null
      }
      const endCommand = (op: string): void => {
        endWord()
        redirected = false
        if (!words.length && !aside.length && op === '\n') return
        const from = dirs
        if (words.length || aside.length) out = command(words, aside, piped)
        if (chained && dirs !== from) doubt = true
        piped = op === '|' ? [...words, ...aside] : []
        words = []
        aside = []
        if (op === '&&' || op === '||') chained = true
        else if (op !== '|') {
          // The rest of a chain may not have run, its cd included.
          if (doubt) dirs = cap([...start, ...dirs])
          if (op === ';;') turn()
          start = dirs
          chained = doubt = false
        }
      }
      while (i < n && text[i] !== end) {
        const c = text[i]!
        let m: RegExpExecArray | null
        if (c === '\n' && i === bodyAt) {
          i = bodyEnd
          bodyAt = -1
          endCommand('\n')
        } else if ((m = take(/[^\s\\'"$`;&|<>()#*?[{},]+/y))) put(m[0])
        else if (take(/\\\r?\n/y)) continue
        else if (take(/[^\S\n]+/y)) endWord()
        else if (!sums && (m = take(/<<(?!<)(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|<>()'"\\]+))/y))) {
          endWord()
          aside.push(hereDocument(m))
        } else if ((m = take(/&>>?|[<>]&(?:\d+-?|-)?|<<<|>>|>\||<>|[<>]/y))) {
          // The number before it is not a word of the command.
          if (parts?.length === 1 && /^\d+$/.test(String(parts[0]))) parts = null
          endWord()
          redirected = !/&[\d-]/.test(m[0])
        }
        else if ((m = take(/&&|\|\||\|&?|;;&?|;&?|&|\n/y))) endCommand(m[0][0] === '|' && m[0] !== '||' ? '|' : m[0].startsWith(';;') ? ';;' : m[0])
        else if (c === '(') {
          i++
          const array = typeof parts?.[parts.length - 1] === 'string' && (parts[parts.length - 1] as string).endsWith('=')
          if (!array) endCommand(';')
          const values = group()
          if (array) put(values)
        } else if (c === ')') {
          // A pattern of a case.
          i++
          endCommand(';')
        } else if (c === '#' && !parts) take(/#[^\n]*/y)
        else if ((m = take(/'([^']*)'/y))) put(m[1]!)
        else if (c === '"' && text.indexOf('"', i + 1) > 0) {
          i++
          quoted('"').forEach(put)
        } else if (c === '\\' && i + 1 < n) {
          put(`\0\\${text[i + 1]}`)
          i += 2
        } else if ((m = take(/\$'((?:[^'\\]|\\[^])*)'/y))) {
          put(
            m[1]!.replace(/\\(?:x([0-9a-f]{1,2})|u([0-9a-f]{1,4})|([0-7]{1,3})|([^]))/gi, (_, x, u, o, ch) =>
              ch ? (({ n: '\n', t: '\t', r: '\r' }) as Record<string, string>)[ch] ?? ch : String.fromCharCode(x || u ? parseInt(x || u, 16) : parseInt(o, 8)),
            ),
          )
        } else if (c === '$' && /["']/.test(text[i + 1] ?? '')) {
          spend(n - i)
          i++
        }
        else if (!parts && !words.length && (m = take(/\$(?:env:)?([A-Za-z_]\w*)\s*=(?!=)\s*/iy))) put(`${m[1]}=`)
        else if (c === '$' || c === '`') put(substitute().map((v) => v.replace(/[*?[]/g, '\0$&')))
        else {
          put('*?[{},'.includes(c) ? `\0${c}` : c)
          i++
        }
      }
      endCommand(';')
      return out
    }
    return { list, quoted }
  }

  for (const t of call.targets) for (const f of folders) add(at(f, t), false)
  of = 'command'
  seen.clear()
  for (const c of call.commands) {
    dirs = origin
    work = WORK
    read(plain(c))
  }
  const reached = { command: [...found.command], target: [...found.target] }
  if (!call.terminal) return reached
  work = WORK
  const left = dirs.filter((d) => !folders.includes(d))
  const there = left.filter((d) => look.folder(d))
  dirs = uniq([...there, ...left]).slice(0, 4)
  // It is written to disk, and a variable may hold a secret: only a value that names something there is kept, or its words that name part of a protected path.
  const names = guarded.flatMap((g) => g.split('/')).filter((s) => s.includes('.'))
  const leads = (v: string): string[] => {
    if (v && uniq([folders[0]!, ...dirs]).some((d) => (real(at(d, v)), named))) return [v]
    return v.split(/\s+/).filter((w) => !w.includes('://') && w.split(/[\\/]/).some((s) => s && !'*?['.includes(s[0]!) && names.some((n) => glob(s.replace(/[*?[]/g, '\0$&'), n))))
  }
  const kept = [...vars].slice(-32).map(([key, v]): [string, string[]] => [key, uniq(v.slice(-4).flatMap(leads))])
  return { ...reached, terminal: { folders: dirs, vars: Object.fromEntries(kept.filter(([, v]) => v.length)) } }
}

/** The function's own source, for the JavaScript gates. */
export const CALL_PLACES_JS_SOURCE = callPlaces.toString()
