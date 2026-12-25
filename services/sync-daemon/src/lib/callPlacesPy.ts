/**
 * The places a tool call reaches, in Python, for the shell gates: `callPlaces.ts` line for line, which says what it
 * reads and why. Both run `__tests__/fixtures/call-places-vectors.json`: change them together.
 *
 * No backtick or dollar-brace, which this copy cannot hold, and it runs on Python 3.6. `look.link` answers None where
 * something other than a link is, and False where nothing is.
 */
export const CALL_PLACES_PY_SOURCE = String.raw`
def call_places(commands, targets, call_folders, guarded, hit, look, terminal=None):
    CAP = 64
    NUL = chr(0)
    LETTERS = frozenset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")
    OPEN = ("if", "case", "while", "until", "for", "select", "foreach", "{")
    SHUT = ("fi", "esac", "done", "}")
    SKIP = ("then", "do", "!", "time", "command", "builtin", "exec")
    DECLARE = ("export", "declare", "local", "readonly", "typeset", "set", "setx")
    ENTER = ("cd", "chdir", "pushd", "set-location", "push-location", "sl")
    LEAVE = ("popd", "pop-location")
    EVAL = ("eval", "iex", "invoke-expression")
    SHELLS = ("sh", "bash", "zsh", "dash", "ksh", "fish", "ash", "su", "ssh", "cmd", "powershell", "pwsh", "wsl", "busybox")
    MOVE = ("mv", "move", "move-item", "mi", "ren", "rename", "rename-item")
    COPY = MOVE + ("cp", "copy", "copy-item", "cpi", "xcopy", "robocopy", "install", "rsync", "scp", "ln")
    REMOVE = MOVE + ("rm", "rmdir", "rd", "del", "erase", "remove-item", "ri", "unlink", "shred", "trash")
    LIST = ("ls", "dir", "du", "stat", "file", "wc")
    LOOK = LIST + ("cat", "head", "tail", "grep", "md5", "md5sum", "shasum", "sha256sum", "cksum", "echo", "printf", "basename", "dirname", "realpath", "readlink", "test")
    patterns = {}
    WORK = 1 << 25
    work = WORK

    def rx(pattern, flags=0):
        # Compiled when first needed: most commands need few of them.
        got = patterns.get(pattern)
        if got is None:
            got = patterns[pattern] = re.compile(pattern, re.ASCII | flags)
        return got

    def assignment(word):
        return rx(r"([A-Za-z_]\w*)(\+?)=([\s\S]*)\Z").match(word) if "=" in word else None

    def spend(n):
        nonlocal work
        work -= n
        if work < 0:
            raise ValueError("this command is too long to follow")

    def uniq(a):
        return a if len(a) < 2 else list(dict.fromkeys(a))

    def cap(a):
        got = uniq(a)
        return got[: CAP // 2] + got[-(CAP // 2):] if len(got) > CAP else got

    def index(a, test):
        return next((n for n, x in enumerate(a) if test(x)), -1)

    def flat(a):
        return [x for w in a for x in w]

    def slashes(p):
        p = p.replace("\\", "/")
        return p[4:] if p.startswith("//?/") else p

    def last(p):
        return p.rstrip("/").rsplit("/", 1)[-1]

    home = slashes(look.home)

    def rooted(p):
        return p.startswith("/") or (p[1:3] == ":/" and p[0] in LETTERS)

    def at(d, path):
        p = slashes(path)
        if p == "~" or p.startswith("~/"):
            p = home + p[1:]
        if look.windows and p[:1] == "/" and p[1:2] in LETTERS and p[2:3] in ("", "/"):
            p = p[1] + ":" + p[2:]
        return p if rooted(p) else d + "/" + p

    def norm(p):
        spend(len(p))
        out = []
        for s in p.split("/"):
            if s == "..":
                if len(out) > 1:
                    out.pop()
            elif not out or (s and s != "."):
                out.append(s)
        return "/".join(out)

    made = {}
    links = {}

    def link(p):
        if p not in links:
            links[p] = look.link(p)
        return links[p]

    named = False

    def real(p):
        nonlocal named
        named = False
        if len(p) > 4096:
            return norm(p)
        spend(len(p) * 4)
        todo = p.split("/")[::-1]
        out = []
        there = True
        last = None
        hops = 0
        while todo:
            s = todo.pop()
            if s == "..":
                if len(out) > 1:
                    out.pop()
                there = True
                continue
            if out and (not s or s == "."):
                continue
            out.append(s)
            if len(out) < 2 or hops >= 40:
                continue
            here = "/".join(out)
            to = made.get(here.lower()) if made else None
            if to is None:
                to = link(here) if there else False
            there = to is not False
            if not todo and last is None:
                last = there
            if not isinstance(to, str):
                continue
            hops += 1
            to = slashes(to)
            if rooted(to):
                out = []
            else:
                out.pop()
            todo.extend(to.split("/")[::-1])
        named = there if last is None else last
        return "/".join(out)

    folders = [norm(at("", f)) for f in call_folders[:1]]
    folders = uniq(folders + [norm(at(folders[0], f)) for f in call_folders[1:]])

    aliases = []
    for root in uniq([home] + folders):
        for g in guarded:
            if g.startswith("/"):
                continue
            p = norm(root + "/" + g)
            r = real(p)
            if r != p and not hit(r, "command"):
                aliases.append((r.lower(), p))

    found = {"command": {}, "target": {}}
    of = "target"
    seen = set()

    def add(p, bare):
        spend(len(p))
        if p in seen:
            return
        seen.add(p)
        spend(len(p) * 8)
        for q in uniq([norm(p), real(p)]):
            if (named or not bare) and hit(q, of):
                found[of][q] = 1
            low = q.lower()
            for r, g in aliases:
                if low == r or low.startswith(r + "/"):
                    found[of][g + q[len(r):]] = 1

    names_of = [(g, [s for s in g.split("/") if s]) for g in guarded]
    heads = uniq(["/".join(parts[:n]) for _, parts in names_of for n in range(1, len(parts))])

    def glob(pattern, name):
        if NUL not in pattern:
            return pattern.lower() == name.lower()
        t = rx(r"\0?[\s\S]").findall(rx(r"\0\[[^\]]*\]").sub(NUL + "?", pattern.lower()))
        to = name.lower()
        i = j = mark = 0
        star = -1
        while j < len(to):
            spend(1)
            c = t[i] if i < len(t) else ""
            if c == NUL + "*":
                star = i
                i += 1
                mark = j
            elif c == NUL + "?" or c == to[j]:
                i += 1
                j += 1
            elif star >= 0:
                i = star + 1
                mark += 1
                j = mark
            else:
                return False
        while i < len(t) and t[i] == NUL + "*":
            i += 1
        return i == len(t)

    def fit(p, wanted, at_end):
        parts = p.split("/")
        spend(len(parts) * len(wanted))
        out = []
        for w in wanted:
            names = [s for s in w.split("/") if s]
            end = len(parts) - len(names)
            for i in range(max(end, 1) if at_end else 1, end + 1):
                if all(not (x[0] == "." and parts[i + j][:1] == NUL) and glob(parts[i + j], x) for j, x in enumerate(names)):
                    out.append("/".join(parts[:i] + names))
        return out

    def spellings(word):
        spend(len(word))
        out = [] if "\n" in word else [word]
        split = rx(r"[\s\x27\x22=\x60,:;@()<>{}|&\[\]!]+")
        if split.search(word):
            out += split.split(word)
        if rx(r"-[A-Za-z].").match(word):
            out.append(word[2:])
        if NUL in word:
            out = [rx(r"\0(?![*?\[])").sub("", w) for w in out]
        return [w for w in uniq(out) if w]

    def name(word, bases, listed=False):
        if "chdir" in word:
            for m in rx(r"chdir[\s(]*[\x27\x22]([^\x27\x22]+)").finditer(word):
                bases = cap(bases + [norm(at(b, m.group(1))) for b in bases])
        for w in spellings(word):
            bare = not rx(r"[/.\\~]").search(w)
            if bare and w != word and rx(r"\s").search(word):
                continue
            for b in bases:
                p = at(b, w)
                if NUL not in p:
                    add(p, bare)
                elif not listed:
                    for q in fit(real(p), guarded, False):
                        if look.folder(q) if p.endswith("/") else look.exists(q):
                            add(q, False)

    def inside(folder):
        spend(len(folder) + len(guarded) * 8)
        low = folder.lower() + "/"
        out = []
        for _, parts in names_of:
            for n in range(1, len(parts)):
                if low.endswith("/" + "/".join(parts[:n]).lower() + "/"):
                    out.append("/".join(parts[n:]))
        return out

    def remove(word, bases):
        for b in bases:
            p = norm(at(b, word))
            spot = real("/".join(p.split("/")[:-1])) + "/" + last(p)
            for q in fit(spot, heads, True) if NUL in p else uniq([p, spot]):
                if not look.folder(q):
                    continue
                for tail in inside(q):
                    if look.exists(q + "/" + tail):
                        add(q + "/" + tail, False)
                low = q.lower() + "/"
                for r, g in aliases:
                    if r.startswith(low):
                        found[of][g] = 1

    variables = dict(terminal["vars"]) if terminal else {}
    origin = uniq(folders + terminal["folders"]) if terminal else folders
    dirs = origin
    prev = dirs
    stack = []
    frames = []
    deep = 0

    def value(key):
        v = variables.get(key)
        if v is None:
            v = dirs if key == "PWD" else prev if key == "OLDPWD" else [home] if key == "HOME" else [look.env(key) or ""]
        for s in v:
            spend(len(s))
        return v

    def spell(parts):
        out = [[]]
        for s in parts:
            if isinstance(s, str):
                for o in out:
                    o.append(s)
            elif len(s) == 1 or len(out) >= CAP:
                for k, o in enumerate(out):
                    o.append(s[k % len(s)])
            else:
                out = [o + [x] for o in out for x in s][:CAP]
                spend(len(out) * len(out[0]))
        words = ["".join(o) for o in out]
        spend(sum(map(len, words)))
        return uniq(words)

    def plain(w):
        return w.replace(NUL, "")

    def readings(w):
        return [w.replace(NUL + "\\", ""), w.replace(NUL + "\\", "/")] if NUL + "\\" in w else [w]

    def braces(w):
        done = []
        todo = [w]
        while NUL + "{" in w and todo and len(done) + len(todo) <= 256:
            x = rx(r"\0\{([^\0]*(?:\0[^{},][^\0]*)*)\0\}").sub(r"{\1}", todo.pop(0))
            m = rx(r"\0\{([^\0]*(?:\0[^{}][^\0]*)*)\0\}").search(x)
            if not m:
                done.append(x)
            else:
                todo = [x[: m.start()] + s + x[m.end():] for s in m.group(1).split(NUL + ",")] + todo
        return [rx(r"\0([{},])").sub(r"\1", x) for x in done + todo]

    def tool(w):
        return rx(r"\.(exe|cmd)\Z").sub("", last(slashes(plain(w))).lower())

    def assign(key, values, sure):
        v = uniq([plain(r) for x in values for r in readings(x)]) if values else [""]
        if not (sure and not frames and not deep):
            old = variables.get(key)
            if old is None:
                old = [x for x in [look.env(key)] if x is not None]
            v = uniq(v + old)[:CAP]
        variables[key] = v

    def nested(run):
        nonlocal deep
        deep += 1
        if deep > 40:
            raise ValueError("this command is nested too deeply to follow")
        out = run()
        deep -= 1
        return out

    def scoped(run):
        nonlocal dirs, prev
        d, p = dirs, prev
        out = nested(run)
        dirs, prev = d, p
        return out

    def turn():
        nonlocal dirs
        if frames:
            frames[-1][1].extend(dirs)
            dirs = frames[-1][0]

    def known(m):
        return value(m.group(1))[0] if m.group(1) in variables or look.env(m.group(1)) is not None else m.group()

    def expand(w):
        if any("%" in x for x in w):
            w = [rx(r"%([A-Za-z_]\w*)%").sub(known, x) for x in w]
        if len(w) == 1 and NUL not in w[0]:
            return w
        return uniq([y for x in w for r in readings(x) for y in braces(r)])

    def files(words):
        return [w for w in words if not w[0].startswith("-")]

    def command(raw, aside, piped):
        nonlocal dirs, prev
        args = [expand(w) for w in raw]
        for w in aside:
            for v in expand(w):
                name(v, dirs)
        k = 0
        loop = False
        while k < len(args):
            w = args[k][0]
            if w in OPEN:
                frames.append((dirs, []))
                loop = w in ("for", "select")
            elif w in ("else", "elif"):
                turn()
            elif w in SHUT:
                if frames:
                    entry, ends = frames.pop()
                    dirs = cap(entry + ends + dirs)
            elif w not in SKIP:
                break
            k += 1
        words = args[k:]
        if not words:
            return [""]
        if loop:
            assign(words[0][0], flat(words[2:]), False)
        first = index(words, lambda w: not assignment(w[0]))
        cmd = [] if first < 0 else words[first:]
        verb = tool(cmd[0][0]) if cmd else ""
        sure = not cmd or verb in DECLARE
        for w in words if sure or verb == "env" else words[:first]:
            got = [m for m in map(assignment, w) if m]
            if got:
                key, to = got[0].group(1), [m.group(3) for m in got]
                assign(key, spell([value(key), to]) if got[0].group(2) else to, sure)
        rest = cmd[1:]

        bases = dirs
        for n, w in enumerate(words):
            for v in w:
                if v[:1] != "-":
                    continue
                m = rx(r"(?:-C|--(?:directory|cwd|chdir|work-tree|prefix|dir))(?:=([\s\S]*))?\Z").match(v)
                if m:
                    to = [m.group(1)] if m.group(1) is not None else words[n + 1] if n + 1 < len(words) else []
                else:
                    to = [v[2:]] if rx(r"-C.").match(v) else []
                if to:
                    bases = cap(bases + [norm(at(d, plain(t))) for d in dirs for t in to])
        for n, w in enumerate(words):
            for v in w:
                if n != first or "/" in v or "\\" in v:
                    name(v, bases, verb in LIST)

        if verb in ENTER:
            to = next((w for w in reversed(rest) if w[0] == "-" or not w[0].startswith("-")), None)
            if verb.startswith("push"):
                stack.append(dirs)
            after_it = []
            stay = []
            for d in dirs:
                values = [home] if not to else prev if to[0] == "-" else [norm(at(d, t)) for t in to]
                for q in values:
                    after_it.extend(fit(q, heads, True) if NUL in q else [q])
                if len(values) != 1 or not look.folder(values[0]):
                    stay.append(d)
            prev = dirs
            dirs = cap(stay + after_it)
            return [""]
        if verb in LEAVE:
            dirs = stack.pop() if stack else dirs
            return [""]
        if verb in EVAL:
            for s in spell([x for w in rest for x in ([plain(v) for v in w], " ")]):
                read(s)
            return [""]
        at_shell = index(cmd, lambda w: tool(w[0]) in SHELLS)
        for w in (cmd[at_shell + 1:] if at_shell >= 0 else []) + (aside + piped if verb in SHELLS else []):
            for v in w:
                if rx(r"[\s;&|]").search(v):
                    scoped(lambda: read(plain(v)))

        def after(tools):
            n = index(cmd, lambda w: tool(w[0]) in tools)
            return None if n < 0 else cmd[n + 1:]

        copied = after(COPY)
        goal = None
        if copied is not None:
            sources = files(copied)
            t = index(copied, lambda w: w[0] in ("-t", "--target-directory", "--target"))
            goal = [v[19:] for w in copied for v in w if v.startswith("--target-directory=")]
            if not goal:
                goal = (sources[-1] if sources else []) if t < 0 else copied[t + 1] if t + 1 < len(copied) else []
            linked = after(("ln",))
            if linked is not None and len(sources) == 1:
                goal = ["."]
            soft = any(rx(r"-[a-z]*s").match(w[0]) or w[0] == "--symbolic" for w in linked or [])
            for source in sources:
                if source is goal:
                    continue
                for s in source:
                    path = slashes(s)
                    for g in goal:
                        to = g + "/" + last(path)
                        if NUL not in to:
                            name(to, bases)
                        pairs = [(path, to)]
                        if rx(r"(^|/)(\.|[^/]*\0[^/]*)?\Z").search(path):
                            pairs.append((path[: path.rfind("/") + 1] or ".", g))
                        for b in bases:
                            for one, two in pairs:
                                q = real(at(b, two))
                                for tail in inside(q):
                                    if look.exists(q + "/" + tail) and look.exists(norm(at(b, one) + "/" + tail)):
                                        add(q + "/" + tail, False)
                            if linked is None:
                                continue
                            spot = norm(at(b, to if look.folder(norm(at(b, g))) else g))
                            made[spot.lower()] = path if soft and path[:1] != "~" else at(b, path)
                            seen.clear()
        spares = verb in ("rmdir", "rd") and not any(rx(r"(/s|-r)", re.I).match(w[0]) for w in rest)
        if not spares:
            for w in files(after(REMOVE) or []):
                if w is not goal:
                    for v in w:
                        remove(v, bases)
        search = after(("find",))
        if search is not None:
            stop = index(search, lambda w: w[0].startswith("-"))
            roots = flat(search if stop < 0 else search[:stop])
            run = index(search, lambda w: rx(r"-(exec|ok)(dir)?\Z").match(w[0]))
            acts = any(w[0] == "-delete" for w in search) or (run >= 0 and tool(search[run + 1][0] if run + 1 < len(search) else "") not in LOOK)
            asked = {"name": [], "path": [], "not": []}
            for n, w in enumerate(search):
                m = rx(r"-i?(name|path|wholename)\Z").match(w[0])
                if m and n + 1 < len(search):
                    kind = "not" if n and search[n - 1][0] in ("-not", "!") else "name" if m.group(1) == "name" else "path"
                    asked[kind] += search[n + 1]
            for r in roots:
                for v in asked["name"]:
                    if not rx(r"[*?\[]").search(v):
                        name(r + "/" + v, bases)

            def fits(v, p):
                return glob(rx(r"\0?([*?\[])").sub(NUL + r"\1", v), p if "/" in v else last(p))

            for b in bases if acts else []:
                for r in roots:
                    q = real(at(b, r))
                    if not look.folder(q):
                        continue
                    for tail in inside(q) + list(guarded):
                        p = q + "/" + tail
                        wanted = all(not asked[k] or any(fits(v, p) for v in asked[k]) for k in ("name", "path")) and not any(fits(v, p) for v in asked["not"])
                        if wanted and look.exists(p):
                            add(p, False)
        for w in files(after(("chmod",)) or []):
            for v in w:
                for b in bases:
                    p = at(b, v)
                    for q in fit(real(p), heads, True) if NUL in p else [norm(p), real(p)]:
                        if hit("chmod " + last(q), of):
                            found[of]["chmod " + last(q)] = 1
        return uniq([""] + flat(words))[:CAP]

    def read(text):
        return reader(text)[0]("")

    def in_quotes(text):
        return reader(text)[1]("")

    def reader(text):
        n = len(text)
        spend(n * 4)
        i = 0
        body_at = -1
        body_end = 0
        sums = 0
        m = None

        def take(pattern, flags=0):
            nonlocal i, m
            m = rx(pattern, flags).match(text, i)
            if m:
                i = m.end()
            return m

        def change(key, op):
            v = value(key)
            m = rx(r":?([-=+])([\s\S]*)\Z").match(op)
            if m:
                other = spell(in_quotes(m.group(2)))
                out = [""] + other if m.group(1) == "+" else uniq([x for x in v if x] + other)
                if m.group(1) == "=":
                    assign(key, out, True)
                return out
            m = rx(r"(%%?|##?)([\s\S]*)\Z").match(op)
            if m:
                o = m.group(1)
                t = rx(r"\\?([*?\[])").sub(NUL + r"\1", m.group(2).replace(chr(39), "").replace("\"", ""))

                def cut(x):
                    cuts = range(len(x) + 1)
                    if (o[0] == "%") == (len(o) == 1):
                        cuts = reversed(cuts)
                    k = next((k for k in cuts if glob(t, x[k:] if o[0] == "%" else x[:k])), None)
                    return x if k is None else x[:k] if o[0] == "%" else x[k:]

                return [cut(x) for x in v]
            m = rx(r"/([/#%]?)((?:\\[\s\S]|[^\\/])*)(?:/([\s\S]*))?\Z").match(op)
            if m and m.group(2):
                old = rx(r"\\([\s\S])").sub(r"\1", m.group(2).replace(chr(39), "").replace("\"", ""))
                new = spell(in_quotes(m.group(3) or ""))[0]
                if not old:
                    return v
                spend(sum(len(x) + x.count(old) * len(new) for x in v))
                return [x.replace(old, new) if m.group(1) == "/" else x.replace(old, new, 1) for x in v]
            m = rx(r": ?(-?\d+)(?::(\d+))?\Z").match(op)
            if m:
                return [x[int(m.group(1)):][: None if m.group(2) is None else int(m.group(2))] for x in v]
            return v

        def group():
            nonlocal i, sums
            extra = 1 if text[i: i + 1] == "(" else 0
            sums += extra
            out = scoped(lambda: commands_to(")"))
            sums -= extra
            i += 1
            return out

        def substitute():
            nonlocal i
            if text[i] == chr(96):
                inner = take(r"\x60((?:[^\x60\\]|\\[\s\S])*)\x60")
                if not inner:
                    spend(n - i)
                    i += 1
                    return [chr(96)]
                return scoped(lambda: read(rx(r"\\([\\\x60$])").sub(r"\1", inner.group(1))))
            i += 1
            c = text[i: i + 1]
            if c == "(":
                i += 1
                return group()
            if c == "{":
                i += 1
                start = i
                open_ = 1
                while i < n and open_:
                    open_ += 1 if text[i] == "{" else -1 if text[i] == "}" else 0
                    i += 1
                got = rx(r"[#!]?([A-Za-z_]\w*)(?:\[[^\]]*\])?([\s\S]*)\Z").match(text[start: n if open_ else i - 1])
                return nested(lambda: change(got.group(1), got.group(2))) if got else [""]
            if take(r"(?:env:)?([A-Za-z_]\w*)|[@*#?$!0-9-]", re.I):
                return value(m.group(1)) if m.group(1) else [""]
            return ["$"]

        def quoted(end):
            nonlocal i
            out = [""]
            while i < n and text[i] != end:
                if take(r"[^\\\x22$\x60]+"):
                    out.append(m.group())
                elif text[i] in ("$", chr(96)):
                    out.append(substitute())
                elif text[i] == "\"" or i + 1 >= n or text[i + 1] not in "\\\"$\x60\n":
                    out.append(text[i])
                    i += 1
                else:
                    if text[i + 1] != "\n":
                        out.append(text[i + 1])
                    i += 2
            i += 1
            return out

        def here_document():
            nonlocal body_at, body_end
            dash, single, double, bare = m.groups()
            end = next(x for x in (single, double, bare) if x is not None)
            if body_at < 0:
                body_at = text.find("\n", i)
                if body_at < 0:
                    body_at = n
                body_end = body_at + 1
            start = j = body_end
            while True:
                e = text.find("\n", j)
                line = text[j: n if e < 0 else e]
                if e < 0 or rx(r"\r\Z").sub("", line.lstrip("\t") if dash else line) == end:
                    body_end = n if e < 0 else e + 1
                    body = text[start: n if e < 0 and line != end else j]
                    return [body] if bare is None else spell(in_quotes(body))
                j = e + 1

        def escaped(got):
            x, u, o, ch = got.groups()
            if ch:
                return {"n": "\n", "t": "\t", "r": "\r"}.get(ch, ch)
            return chr(int(x or u, 16) if x or u else int(o, 8))

        def commands_to(end):
            nonlocal i, body_at, dirs
            words = []
            parts = None
            out = [""]
            aside = []
            piped = []
            redirected = chained = doubt = False
            start = dirs

            def end_word():
                nonlocal parts, redirected
                if parts is not None:
                    (aside if redirected else words).append(spell(parts))
                    redirected = False
                parts = None

            def end_command(op):
                nonlocal words, aside, piped, out, redirected, chained, doubt, start, dirs
                end_word()
                redirected = False
                if not words and not aside and op == "\n":
                    return
                before = dirs
                if words or aside:
                    out = command(words, aside, piped)
                if chained and dirs is not before:
                    doubt = True
                piped = words + aside if op == "|" else []
                words = []
                aside = []
                if op in ("&&", "||"):
                    chained = True
                elif op != "|":
                    if doubt:
                        dirs = cap(start + dirs)
                    if op == ";;":
                        turn()
                    start = dirs
                    chained = doubt = False

            while i < n and text[i] != end:
                c = text[i]
                if c == "\n" and i == body_at:
                    i = body_end
                    body_at = -1
                    end_command("\n")
                    continue
                if take(r"[^\s\\\x27\x22$\x60;&|<>()#*?\[{},]+"):
                    more = [m.group()]
                elif take(r"\\\r?\n"):
                    continue
                elif take(r"[^\S\n]+"):
                    end_word()
                    continue
                elif not sums and take(r"<<(?!<)(-?)[ \t]*(?:\x27([^\x27\n]*)\x27|\x22([^\x22\n]*)\x22|\\?([^\s;&|<>()\x27\x22\\]+))"):
                    end_word()
                    aside.append(here_document())
                    continue
                elif take(r"&>>?|[<>]&(?:\d+-?|-)?|<<<|>>|>\||<>|[<>]"):
                    if parts and len(parts) == 1 and rx(r"\d+\Z").match(parts[0] if isinstance(parts[0], str) else ",".join(parts[0])):
                        parts = None
                    to = m.group()
                    end_word()
                    redirected = not rx(r"&[\d-]").search(to)
                    continue
                elif take(r"&&|\|\||\|&?|;;&?|;&?|&|\n"):
                    op = m.group()
                    end_command("|" if op[0] == "|" and op != "||" else ";;" if op.startswith(";;") else op)
                    continue
                elif c == "(":
                    i += 1
                    array = bool(parts) and isinstance(parts[-1], str) and parts[-1].endswith("=")
                    if not array:
                        end_command(";")
                    values = group()
                    if not array:
                        continue
                    more = [values]
                elif c == ")":
                    i += 1
                    end_command(";")
                    continue
                elif c == "#" and parts is None:
                    take(r"#[^\n]*")
                    continue
                elif take(r"\x27([^\x27]*)\x27"):
                    more = [m.group(1)]
                elif c == "\"" and text.find("\"", i + 1) > 0:
                    i += 1
                    more = quoted("\"")
                elif c == "\\" and i + 1 < n:
                    more = [NUL + "\\" + text[i + 1]]
                    i += 2
                elif take(r"\$\x27((?:[^\x27\\]|\\[\s\S])*)\x27"):
                    more = [rx(r"\\(?:x([0-9a-f]{1,2})|u([0-9a-f]{1,4})|([0-7]{1,3})|([\s\S]))", re.I).sub(escaped, m.group(1))]
                elif c == "$" and text[i + 1: i + 2] in ("\"", chr(39)):
                    spend(n - i)
                    i += 1
                    continue
                elif parts is None and not words and take(r"\$(?:env:)?([A-Za-z_]\w*)\s*=(?!=)\s*", re.I):
                    more = [m.group(1) + "="]
                elif c in ("$", chr(96)):
                    more = [[rx(r"[*?\[]").sub(NUL + r"\g<0>", v) for v in substitute()]]
                else:
                    more = [NUL + c if c in "*?[{}," else c]
                    i += 1
                if parts is None:
                    parts = []
                parts.extend(more)
            end_command(";")
            return out

        return commands_to, quoted

    for t in targets:
        for f in folders:
            add(at(f, t), False)
    of = "command"
    seen.clear()
    for c in commands:
        dirs = origin
        work = WORK
        read(plain(c))
    if terminal is None:
        return list(found["command"]), list(found["target"]), None
    work = WORK
    left = [d for d in dirs if d not in folders]
    dirs = uniq([d for d in left if look.folder(d)] + left)[:4]
    names = [s for g in guarded for s in g.split("/") if "." in s]

    def leads(v):
        for d in uniq(folders[:1] + dirs) if v else []:
            real(at(d, v))
            if named:
                return [v]
        return [w for w in rx(r"\s+").split(v) if "://" not in w and any(s and s[0] not in "*?[" and any(glob(rx(r"[*?\[]").sub(NUL + r"\g<0>", s), n) for n in names) for s in rx(r"[\\/]").split(w))]

    kept = {key: uniq([x for one in v[-4:] for x in leads(one)]) for key, v in list(variables.items())[-32:]}
    return list(found["command"]), list(found["target"]), {"folders": dirs, "vars": {key: v for key, v in kept.items() if v}}
`
