/**
 * The scope and plan match in Python, for the bash gates (their extractor already requires
 * python3), emitted after the phrase matcher (`phrasesPy.ts`) in `GATE_PY_LIB`.
 *
 * Byte-identical to `packages/intutic-clawde/intutic_clawde/gate/scope_match.py`,
 * which a test compares; edit that file and copy it here. It is the
 * transliteration of `@intutic/shared-types`'s scopeMatch.ts, and both run the
 * shared vectors. No backtick or dollar-brace, which this copy cannot hold.
 */
export const SCOPE_MATCH_PY_SOURCE = String.raw`"""Scope and plan semantics, ported from the proxy so every surface answers
"is this change inside the scope?" and "is this run on its plan?" the same way
.

A transliteration of packages/shared-types/src/scopeMatch.ts; read that
module's docstring for each function's port of origin (detectors.rs,
sops.rs, manifest.rs). Every port runs
packages/shared-types/fixtures/scope-plan-vectors.json.

The bash hook gates emit this file after the phrase matcher's (phrases.py),
which is_file_write_call calls: imported here as a module, and found in the
emitting script's scope when it is not one. Otherwise the standard library
only, and no backtick or dollar-brace, which a TypeScript copy cannot hold.
"""

import json
import re

try:
    from .phrases import has_phrase, phrase_text
except (ImportError, KeyError):  # embedded in a bash gate (exec without __name__), beside the phrase matcher's source
    pass

PLAN_DEVIATION_TOLERANCE = 0.4
NARROWED_TO_NOTHING = "<none: workspace list disjoint from org ceiling>"

SCOPE_WRITE_TOOLS = ("write", "write_file", "writefile", "create_file", "createfile")
SCOPE_EDIT_TOOLS = ("edit", "edit_file", "editfile", "multiedit", "apply_patch", "str_replace", "notebookedit")
SCOPE_DELETE_TOOLS = ("delete_file", "deletefile", "remove_file", "rm_file")
SCOPE_MOVE_TOOLS = ("move_file", "movefile", "rename_file", "rename")
SCOPE_EDITOR_TOOLS = ("str_replace_editor", "text_editor", "texteditor", "str_replace_based_edit_tool")
SCOPE_PATH_KEYS = ("file_path", "filepath", "path", "filename", "target_file", "targetfile", "notebook_path",
                   "notebookpath")
SCOPE_COMMAND_KEYS = ("command", "cmd", "script")
SCOPE_SHELL_TOOLS = ("bash", "shell", "run_command", "runcommand", "execute_command", "run_shell_command",
                     "terminal", "execute", "exec")
SCOPE_READ_TOOLS = ("read", "readfile", "view", "cat", "open_file")
SCOPE_MOVE_FROM_KEYS = ("source", "source_path", "sourcepath", "from", "old_path", "oldpath")
SCOPE_MOVE_TO_KEYS = ("destination", "destination_path", "destinationpath", "to", "new_path", "newpath")
SCOPE_TARGET_MAX_BYTES = 512
PLAN_EXEMPT_TOOLS = ("read", "readfile", "view", "cat", "open_file", "glob", "grep", "ls", "list_dir", "search",
                     "todowrite", "read_file", "list_directory")
FILE_WRITE_SHELL_PHRASES = ("sed -i", "perl -i", "perl -pi", "git apply", "git am", "git checkout", "git switch",
                            "git restore", "git reset", "git merge", "git pull", "git rebase", "git cherry-pick",
                            "git revert", "git stash pop", "git stash apply", "patch -p")


def _ascii_lower(s):
    return "".join(chr(ord(c) + 32) if "A" <= c <= "Z" else c for c in s)


def _tool_is(name, group):
    lower = name.lower()
    return any(lower == t or lower.endswith(t) for t in group)


def fold_key(name):
    """An argument key as a reader that ignores case reads it (Go's encoding/json): lower, upper, lower."""
    return name.lower().upper().lower()


def _keyed_by(inp, keys, keep):
    """The values keep accepts of every one of keys (folded names) inp names in any letter case: in the order of
    keys, one per member whose name folds to the key, in order of member name, values alike as JSON text once. A
    tool may read any of them, so a gate checks every one, each on its own: no listed key hides another, whatever
    the letter case of either."""
    if not isinstance(inp, dict):
        return []
    names = sorted(n for n in inp if isinstance(n, str))
    folded = [fold_key(n) for n in names]
    out = {}
    for k in keys:
        for n, f in zip(names, folded):
            if f == k and keep(inp[n]):
                try:
                    text = json.dumps(inp[n], default=str)
                except ValueError:  # a value JSON cannot write (only from a caller, never from a parsed call)
                    text = id(inp[n])
                out.setdefault(text, inp[n])
    return list(out.values())


def _keyed(inp, keys):
    """_keyed_by, the non-empty strings."""
    return _keyed_by(inp, keys, lambda v: isinstance(v, str) and v != "")


_WS = " \t\n\r"


_JS_TOKEN = re.compile(r'("[^"\\]*(?:\\.[^"\\]*)*")|-?(?:Infinity|NaN|\d[\d.eE+-]*)')


def _js_number(token):
    """A number json.dumps wrote, as JavaScript's Number#toString writes it."""
    x = float(token) + 0.0  # an integer through the double, as JSON.parse reads it; -0 is 0
    if x - x != 0:
        return "null"
    if x == 0:
        return "0"
    m, _, e = repr(abs(x)).partition("e")  # the shortest digits that read back as x, as JavaScript's
    w, _, f = m.partition(".")
    d = (w + f).lstrip("0")
    n = len(w) + int(e or 0) - len(w + f) + len(d)  # x is 0.d times 10 to the n
    d = d.rstrip("0")
    k = len(d)
    s = "-" if x < 0 else ""
    if k <= n <= 21:
        return s + d + "0" * (n - k)
    if 0 < n <= 21:
        return s + d[:n] + "." + d[n:]
    if -6 < n <= 0:
        return s + "0." + "0" * -n + d
    return s + d[0] + ("." + d[1:] if k > 1 else "") + "e" + ("+" if n > 0 else "-") + str(abs(n - 1))


def js_json(value):
    """A call's input as an argument pattern reads it: compact, non-ASCII as is, each number as JavaScript writes
    it (a NaN or infinite one null). JSON.stringify differs only in writing integer-like keys first and escaping a
    lone surrogate. Raises as json.dumps does."""
    return _JS_TOKEN.sub(lambda t: t.group(1) or _js_number(t.group(0)),
                         json.dumps(value, separators=(",", ":"), ensure_ascii=False))


def _double(s):
    x = float(s) + 0.0  # -0 is 0, as JavaScript writes it
    return x if x - x == 0 else None


def _value_text(text):
    """A JSON value's text with each number as an IEEE double (an infinite one null, as JavaScript writes it) and
    each object's members sorted: two texts of one value read alike, a boolean never as a number."""
    return json.dumps(json.loads(text, parse_int=_double, parse_float=_double), sort_keys=True)


def _scan_names(text):
    """One pass over JSON text: each member name, where its quoted token starts and ends, and whether an object in
    it names two members whose names fold alike (fold_key) with different values (_value_text; a value is cut out
    of the text only for such a pair, each first one written once, and none once a pair differs). Two values written
    alike are one value at any depth. A pair written otherwise whose values nest deeper than 100 levels (a scalar
    nests none, [] one) is two values, never compared: one limit on every surface, below every engine's stack; and
    so is a pair the comparison raises on. Values are otherwise left alone, and no depth of nesting stops it. Only
    for text that is one JSON value."""
    deepest = 100
    # Each open object: its members' values (where each starts and ends, its text as _value_text writes it once
    # needed, and the levels it nests) by folded name, the member being read, and where its value starts. An open
    # array is None. And for each open object or array, the deepest level reached inside it, which it passes up when
    # it closes, and inside its member's value since that began.
    objects = []
    peaks = []
    call = {"starts": [], "ends": [], "names": [], "by_folded": {}, "built": {}}
    twice = False

    def close(at):
        nonlocal twice
        o = objects[-1] if objects else None
        if o is None or o["name"] is None:
            return
        start, end = o["from"], at
        while start < end and text[start] in _WS:
            start += 1
        while end > start and text[end - 1] in _WS:
            end -= 1
        levels = peaks[-1][1] - len(objects)
        seen = o["values"].get(o["name"])
        if seen is None:
            o["values"][o["name"]] = [start, end, None, levels]
        # Lengths first: a long first value is not copied out again for each short one after it.
        elif not twice and (seen[1] - seen[0] != end - start or text[seen[0]:seen[1]] != text[start:end]):
            if seen[3] > deepest or levels > deepest:
                twice = True
            else:
                try:
                    if seen[2] is None:
                        seen[2] = _value_text(text[seen[0]:seen[1]])
                    twice = seen[2] != _value_text(text[start:end])
                except Exception:  # a comparison that raises is two values: failing closed
                    twice = True
        o["name"] = None

    n = len(text)
    i = 0
    while i < n:
        q = text.find('"', i)
        end = n if q == -1 else q
        for g in range(i, end):
            ch = text[g]
            if ch == "{" or ch == "[":
                objects.append({"values": {}, "name": None, "from": 0} if ch == "{" else None)
                peaks.append([len(objects), len(objects)])
            elif ch == ",":
                close(g)
            elif ch == "}" or ch == "]":
                close(g)
                if objects:
                    objects.pop()
                    peak = peaks.pop()[0]
                    if peaks:
                        peaks[-1] = [max(peaks[-1][0], peak), max(peaks[-1][1], peak)]
        if q == -1:
            break
        j = q + 1
        while j < n and text[j] != '"':
            j += 2 if text[j] == "\\" else 1
        colon = j + 1
        while colon < n and text[colon] in _WS:
            colon += 1
        top = objects[-1] if objects else None
        if colon < n and text[colon] == ":" and top is not None:
            name = json.loads(text[q:j + 1])
            folded = fold_key(name)
            call["by_folded"].setdefault(folded, []).append(len(call["names"]))
            call["starts"].append(q)
            call["ends"].append(j + 1)
            call["names"].append(name)
            top["name"] = folded
            top["from"] = colon + 1
            peaks[-1][1] = len(objects)
            i = colon + 1
        else:
            i = j + 1
    return call, twice


def _no_constant(name):
    raise ValueError("not JSON: " + name)


def arg_texts(text):
    """A call as an argument pattern reads it, read once per call: (the JSON as written, whether an object in it
    names two members whose names fold alike with different values, its member names). The names
    are what the other readings are built from (readings). Text that is not one JSON value is read as written only,
    its names None: free text (the QM security screen passes it), and NaN or Infinity (which JSON.parse refuses
    too). Nesting deeper than this interpreter parses is read as JSON, as JSON.parse reads it: the scan does not
    recurse."""
    try:
        json.loads(text, parse_constant=_no_constant)
    except ValueError:
        return text, False, None
    except RecursionError:
        pass
    try:
        call, twice = _scan_names(text)
    except ValueError:  # too deep to parse, and not JSON after all
        return text, False, None
    return text, twice, call


_ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
_COUNTED = re.compile(r"\{(?:\d+(?:,\d*)?|,\d+)\}")


def regex_chars(src):
    """The characters of a regex source as Python's re reads them: each literal character, and None for anything
    else, which ends a spelling (a class, a group's opening or closing, an alternation, a quantifier, an anchor, an
    escape such as backslash-s). An escaped character that is not a letter or digit is itself."""
    out = []
    n = len(src)
    i = 0
    while i < n:
        c = src[i]
        counted = _COUNTED.match(src, i) if c == "{" else None
        if c == "\\":
            e = src[i + 1:i + 2]
            out.append(e if e != "" and e not in _ALNUM else None)
            i += 2
        elif c == "[":
            out.append(None)
            i = _class_end(src, i)
        elif c == "(":
            out.append(None)
            i += 1
            # A group's opening, (?: (?= (?! (?<= (?<! (?P<name>, ends at the first of : = ! > or ).
            if src[i:i + 1] == "?":
                while i < n and src[i] not in ":=!>)":
                    i += 1
                i += 1
        elif counted is not None:
            out.append(None)
            i = counted.end()
        else:
            out.append(None if c in "^$.*+?)|" else c)
            i += 1
    return out


def key_spellings(chars):
    """The spellings a pattern gives each argument key it names in key position, by folded name (fold_key): for
    each literal quote followed by a literal colon, the whole runs of literal characters between it and the literal
    quote before it (each branch of an alternation between them). chars is the pattern's characters, None where one
    is not literal (regex_chars). A bare word is text, never a key name, and a name split by a group or partly a
    class is no spelling of the whole name."""
    out = {}

    def add(run):
        spelt = out.setdefault(fold_key(run), [])
        if run not in spelt:
            spelt.append(run)

    quote = -1
    for i, c in enumerate(chars):
        if c != '"':
            continue
        if i + 1 < len(chars) and chars[i + 1] == ":" and quote != -1:
            run = ""
            for k in range(quote + 1, i):
                if chars[k] is not None:
                    run += chars[k]
                elif run:
                    add(run)
                    run = ""
            if run:
                add(run)
        quote = i
    return out


def readings(spellings, text, call):
    """The readings of a call beside the one as written, for a pattern whose key spellings are spellings
    (key_spellings): the call with each member name the pattern spells, and the call does not spell as the pattern
    does, spelled as the pattern spells it; every other name and every value as written. A key with several
    spellings gives a reading for every choice of spellings while there are at most sixteen, else the first spelling
    of each, the second of each, and so on. Each reading is built once per call, from the call's one reading of its
    names, and kept on it by the names it respells and how. Text that is not one JSON value has none."""
    if call is None:
        return []
    respell = []
    for folded, spelt in spellings.items():
        at = [k for k in call["by_folded"].get(folded, ()) if call["names"][k] not in spelt]
        if at:
            respell.append((folded, spelt, at))
    product = 1
    widest = 0
    for _, spelt, _ in respell:
        product = min(product * len(spelt), 17)
        widest = max(widest, len(spelt))
    zipped = product > 16
    out = []
    for n in range(0 if not respell else widest if zipped else product):
        m = n
        chosen = []
        for _, spelt, _ in respell:
            chosen.append(spelt[(n if zipped else m) % len(spelt)])
            m //= len(spelt)
        # Keyed by each name respelled and its spelling: another pattern's reading with these spellings may
        # respell other names.
        at = tuple(sorted((i, w) for r, w in zip(respell, chosen) for i in r[2]))
        built = call["built"].get(at)
        if built is None:
            parts = []
            start = 0
            for i, w in at:
                parts.append(text[start:call["starts"][i]])
                parts.append(json.dumps(w, ensure_ascii=False))
                start = call["ends"][i]
            parts.append(text[start:])
            built = call["built"][at] = "".join(parts)
        if built not in out:
            out.append(built)
    return out


def _class_end(src, i):
    """The index just past the character class that opens at i, as Python's re reads it (a leading ] is a
    literal)."""
    j = i + 1
    if src[j:j + 1] == "^":
        j += 1
    if src[j:j + 1] == "]":
        j += 1
    while j < len(src) and src[j] != "]":
        j += 2 if src[j] == "\\" else 1
    return j + 1


def without_exclusions(src):
    """A regex source with its negative lookarounds removed, each with whatever it holds: what is left matches
    more than the source, but not always all of it (rm(?!x){2} leaves rm{2}), so arg_fires tests both. Escapes and
    character classes are read as Python's re reads them, so a paren in either is no group."""
    out = []
    i = 0
    while i < len(src):
        c = src[i]
        if c == "\\":
            out.append(src[i:i + 2])
            i += 2
        elif c == "[":
            j = _class_end(src, i)
            out.append(src[i:j])
            i = j
        elif src.startswith("(?!", i) or src.startswith("(?<!", i):
            depth = 0
            while i < len(src):
                d = src[i]
                if d == "\\":
                    i += 2
                elif d == "[":
                    i = _class_end(src, i)
                else:
                    if d == "(":
                        depth += 1
                    elif d == ")":
                        depth -= 1
                        if depth == 0:
                            i += 1
                            break
                    i += 1
        else:
            out.append(c)
            i += 1
    return "".join(out)


def arg_fires(rx, text, twice, call):
    """Whether a compiled argument pattern fires on a call (arg_texts): where it matches the call as written, or
    the call with the keys it names in key position spelled as it spells them (readings). When an object in the
    call names a member twice with different values, it also fires where it without its exclusions
    (without_exclusions) matches the call or a reading, so no exclusion exempts the call; a pattern that then does
    not compile fires. Text that is not one JSON value is read as written only."""
    if call is None:
        return bool(rx.search(text))
    stripped = rx
    source = without_exclusions(rx.pattern) if twice else rx.pattern
    if source != rx.pattern:
        try:
            stripped = re.compile(source, rx.flags)
        except re.error:
            stripped = None

    def fires(t):
        return bool(rx.search(t)) or (stripped is not rx and (stripped is None or bool(stripped.search(t))))

    return fires(text) or any(fires(t) for t in readings(key_spellings(regex_chars(rx.pattern)), text, call))


def _utf8_len(ch):
    cp = ord(ch)
    return 1 if cp < 0x80 else 2 if cp < 0x800 else 3 if cp < 0x10000 else 4


def _clip(s):
    total = 0
    for i, ch in enumerate(s):
        n = _utf8_len(ch)
        if total + n > SCOPE_TARGET_MAX_BYTES:
            return s[:i] + "…"
        total += n
    return s


def _norm_scope(s):
    t = s
    while t[:2] == "./":
        t = t[2:]
    t = t.lstrip("/").rstrip("/")
    return _ascii_lower(t)


def is_within_scope(target, scopes):
    """Segment-prefix match of target against scopes, ignoring ASCII case and leading ./ or /."""
    t = _norm_scope(target)
    for raw in scopes:
        s = _norm_scope(raw)
        if s == "" or t == s or t[:len(s) + 1] == s + "/":
            return True
    return False


def sop_applies_to_role(roles, role):
    if not roles:
        return True
    if role == "":
        return False
    return _ascii_lower(role) in roles


def collect_scope_paths(sops, role):
    """The path scope in force for role (sops.rs collect_scope_paths), org ceiling included."""
    workspace, org = [], []
    for s in sops:
        if not sop_applies_to_role(s["roles"], role):
            continue
        (org if s["scope"] == "org" else workspace).extend(s["scopePaths"])
    if not org:
        out = workspace
    elif not workspace:
        out = org
    else:
        out = [w for w in workspace if is_within_scope(w, org)] or [NARROWED_TO_NOTHING]
    return sorted(set(out))


def collect_plan_steps(sops, role):
    """The plan in force for role (sops.rs collect_plan_steps), org ceiling included."""
    workspace, org = [], []
    for s in sops:
        if not sop_applies_to_role(s["roles"], role):
            continue
        (org if s["scope"] == "org" else workspace).extend(s["planSteps"])
    if not org:
        return workspace
    if not workspace:
        return org
    allowed = {_ascii_lower(o) for o in org}
    return [w for w in workspace if _ascii_lower(w) in allowed] or [NARROWED_TO_NOTHING]


def plan_off_steps(sequence, plan_steps, tolerance):
    """{"offPlan", "ratio"}: the off-plan names, sorted and deduplicated, when their share is over tolerance."""
    if not plan_steps or not sequence:
        return {"offPlan": [], "ratio": 0}
    plan = {_ascii_lower(p) for p in plan_steps}
    off = [t for t in sequence if _ascii_lower(t) not in plan]
    if not off:
        return {"offPlan": [], "ratio": 0}
    ratio = len(off) / len(sequence)
    if ratio <= tolerance:
        return {"offPlan": [], "ratio": ratio}
    return {"offPlan": sorted(set(off)), "ratio": min(1, ratio)}


def change_targets(tool, inp):
    """The mutations one tool call makes, as the proxy's change manifest records them."""
    if _tool_is(tool, SCOPE_MOVE_TOOLS):
        ends = _keyed(inp, SCOPE_MOVE_FROM_KEYS) + _keyed(inp, SCOPE_MOVE_TO_KEYS)
        if ends:
            return [{"op": "move", "target": _clip(t)} for t in ends]
    op = None
    if _tool_is(tool, SCOPE_EDITOR_TOOLS):
        # A view only if every spelling of command says view: the tool may read any of them.
        commands = [_ascii_lower(c) for c in _keyed(inp, ("command",))]
        if commands and all(c == "view" for c in commands):
            return []
        op = "write" if "create" in commands else "edit"
    elif _tool_is(tool, SCOPE_WRITE_TOOLS):
        op = "write"
    elif _tool_is(tool, SCOPE_EDIT_TOOLS):
        op = "edit"
    elif _tool_is(tool, SCOPE_DELETE_TOOLS):
        op = "delete"
    if op is None:
        return []
    return [{"op": op, "target": _clip(t)} for t in _keyed(inp, SCOPE_PATH_KEYS)]


def _diff_path(raw, prefix):
    p = raw
    tab = p.find("\t")
    if tab != -1:
        p = p[:tab]
    p = p.strip(" ")
    if len(p) >= 2 and p[0] == '"' and p[-1] == '"':
        p = p[1:-1]
    if p in ("/dev/null", ""):
        return None
    if prefix and p[:len(prefix)] == prefix:
        p = p[len(prefix):]
    return p or None


def diff_changed_paths(diff):
    """The paths a diff changes, in the order first seen, each once."""
    out = []

    def add(p):
        if p is not None and p not in out:
            out.append(p)

    for raw in diff.split("\n"):
        line = raw[:-1] if raw.endswith("\r") else raw
        if line[:11] == "diff --git ":
            rest = line[11:]
            if rest[:2] != "a/":
                continue
            first = rest.find(" b/")
            if first == -1:
                continue
            if rest.find(" b/", first + 1) == -1:
                add(_diff_path(rest[:first], "a/"))
                add(_diff_path(rest[first + 1:], "b/"))
            elif (len(rest) - 5) % 2 == 0:
                n = (len(rest) - 5) // 2
                a = rest[2:2 + n]
                if rest[2 + n:5 + n] == " b/" and rest[5 + n:] == a:
                    add(_diff_path(a, ""))
        elif line[:4] == "--- ":
            add(_diff_path(line[4:], "a/"))
        elif line[:4] == "+++ ":
            add(_diff_path(line[4:], "b/"))
        elif line[:12] == "rename from ":
            add(_diff_path(line[12:], ""))
        elif line[:10] == "rename to ":
            add(_diff_path(line[10:], ""))
    return out


def _normalise_path(p):
    parts = []
    for seg in p.split("/"):
        if seg in ("", "."):
            continue
        if seg == "..":
            if parts:
                parts.pop()
        else:
            parts.append(seg)
    return "/" + "/".join(parts)


def _windows_path(p):
    """A Windows path as its volume and the POSIX path on it, or None for one that names no single place."""
    s = p.replace("\\", "/")
    drive = _ascii_lower(s[:1])
    if "a" <= drive <= "z" and s[1:3] == ":/":
        return drive + ":", s[2:]
    parts = s.split("/")
    if s[:2] != "//" or len(parts) < 4 or parts[2] in ("", "?", ".") or parts[3] == "":
        return None
    return _ascii_lower("/".join(parts[:4])), "/" + "/".join(parts[4:])


def scope_relative_path(target, cwd, root):
    """target relative to the workspace root, or None when outside it, under ~, or unresolvable."""
    if target == "" or target[:1] == "~":
        return None
    win = _windows_path(root)
    if win is not None:
        at = _windows_path(cwd)
        named = _windows_path(target)
        slashed = target.replace("\\", "/")
        if at is None or (at if named is None else named)[0] != win[0]:
            return None
        if named is None and (":" in slashed or slashed[:2] == "//"):
            return None
        # Windows drops dots and spaces from the end of a name: it may be a parent.
        if any(seg not in ("", ".", "..") and seg.strip(". ") == "" for seg in slashed.split("/")):
            return None
        target, cwd, root = slashed if named is None else named[1], at[1], win[1]
    if cwd[:1] != "/" or root[:1] != "/":
        return None

    def same(a, b):
        return a == b or (win is not None and _ascii_lower(a) == _ascii_lower(b))

    absolute = _normalise_path(target if target[:1] == "/" else cwd + "/" + target)
    base = _normalise_path(root)
    if same(absolute, base):
        return ""
    head = "/" if base == "/" else base + "/"
    return absolute[len(head):] if same(absolute[:len(head)], head) else None


def is_plan_exempt_tool(tool):
    """Whether plan_approval: lets tool run before approval: a PLAN_EXEMPT_TOOLS name, bare or mcp__<server>__<name>."""
    lower = tool.lower()
    return any(lower == t or lower[-(len(t) + 2):] == "__" + t for t in PLAN_EXEMPT_TOOLS)


def is_file_write_call(tool, inp):
    """Whether the call changed files: a mutation, or a shell command with a FILE_WRITE_SHELL_PHRASES phrase."""
    if change_targets(tool, inp):
        return True
    if not _tool_is(tool, SCOPE_SHELL_TOOLS):
        return False
    for command in _keyed(inp, SCOPE_COMMAND_KEYS):
        words = phrase_text(command)
        if any(has_phrase(words, p) for p in FILE_WRITE_SHELL_PHRASES):
            return True
    return False
`
