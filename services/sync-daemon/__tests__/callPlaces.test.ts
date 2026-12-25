/**
 * The places a call reaches, read the same way by the JavaScript gates
 * (callPlaces.ts) and the shell gates (callPlacesPy.ts).
 */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { callPlaces, type DiskLook, type Terminal } from '../src/lib/callPlaces.js'
import { CALL_PLACES_PY_SOURCE } from '../src/lib/callPlacesPy.js'
import { CALL_PLACE_PATHS, CALL_PLACE_RULES, PLACES_PY_LIB } from '../src/harness/gateBody.js'

interface Case {
  name: string
  commands?: string[]
  targets?: string[]
  folders?: string[]
  windows?: boolean
  reaches: string[]
}
interface TerminalCase {
  name: string
  commands: string[]
  reaches: string[]
  terminal: Terminal
}
interface Disk {
  home: string
  windows: boolean
  env: Record<string, string>
  folders: string[]
  files: string[]
  links: Record<string, string>
}
const fixture = join(__dirname, 'fixtures/call-places-vectors.json')
const { disk, cases, terminals } = JSON.parse(readFileSync(fixture, 'utf8')) as { disk: Disk; cases: Case[]; terminals: TerminalCase[] }

const look: DiskLook = {
  link: (p) => disk.links[p] ?? (disk.folders.includes(p) || disk.files.includes(p) ? null : undefined),
  folder: (p) => disk.folders.includes(p),
  exists: (p) => disk.folders.includes(p) || disk.files.includes(p),
  env: (name) => disk.env[name],
  home: disk.home,
  windows: disk.windows,
}
/** The same disk as drive C. */
const drive = (p: string): string => p.replace(/^c:/i, '')
const driveLook: DiskLook = { ...look, link: (p) => look.link(drive(p)), folder: (p) => look.folder(drive(p)), exists: (p) => look.exists(drive(p)), windows: true }
const rules = { command: new RegExp(CALL_PLACE_RULES.command, 'i'), target: new RegExp(CALL_PLACE_RULES.target, 'i') }
const js = (c: Case): string[] => {
  const got = callPlaces({ commands: c.commands ?? [], targets: c.targets ?? [], folders: c.folders ?? ['/w'] }, CALL_PLACE_PATHS, (p, of) => rules[of].test(` ${p} `), c.windows ? driveLook : look)
  return [...new Set([...got.target, ...got.command])].sort()
}

/** The commands one after another, each in the terminal as the one before left it: what the last reaches, and the terminal after it. */
const jsTerminal = (c: TerminalCase): [string[], Terminal | undefined] => {
  let got: ReturnType<typeof callPlaces> = { command: [], target: [], terminal: { folders: [], vars: {} } }
  for (const command of c.commands) got = callPlaces({ commands: [command], targets: [], folders: ['/w'], terminal: got.terminal }, CALL_PLACE_PATHS, (p, of) => rules[of].test(` ${p} `), look)
  return [got.command.sort(), got.terminal]
}

/** A command that would take minutes to follow. */
const ENDLESS = 'cd *;'.repeat(25_000)

/**
 * Every case in one run of Python, with the disk of the fixture: the cases, the terminals, what it says of {@link ENDLESS}.
 * The program goes through stdin: a command line on Windows holds 32,767 characters.
 */
const py = JSON.parse(
  execFileSync(
    'python3',
    ['-I', '-S', '-', fixture, JSON.stringify(CALL_PLACE_RULES), JSON.stringify(CALL_PLACE_PATHS)],
    {
      encoding: 'utf8',
      input: `import json, re, sys
${CALL_PLACES_PY_SOURCE}
rules = {k: re.compile(v, re.I) for k, v in json.loads(sys.argv[2]).items()}
d = json.load(open(sys.argv[1], encoding="utf-8"))
disk = d["disk"]
class Look:
    home = disk["home"]
    windows = disk["windows"]
    env = staticmethod(disk["env"].get)
    folder = staticmethod(lambda p: p in disk["folders"])
    exists = staticmethod(lambda p: p in disk["folders"] or p in disk["files"])
    link = staticmethod(lambda p: disk["links"].get(p, None if p in disk["folders"] or p in disk["files"] else False))
drive = lambda p: p[2:] if p[:2].lower() == "c:" else p
class DriveLook(Look):
    windows = True
    folder = staticmethod(lambda p: Look.folder(drive(p)))
    exists = staticmethod(lambda p: Look.exists(drive(p)))
    link = staticmethod(lambda p: Look.link(drive(p)))
def places(commands, targets, folders, terminal=None, look=Look):
    return call_places(commands, targets, folders, json.loads(sys.argv[3]), lambda p, of: rules[of].search(" " + p + " "), look, terminal)
out = {"cases": [], "terminals": [], "endless": ""}
for c in d["cases"]:
    got = places(c.get("commands", []), c.get("targets", []), c.get("folders", ["/w"]), look=DriveLook if c.get("windows") else Look)
    out["cases"].append(sorted(set(got[0] + got[1])))
for c in d["terminals"]:
    terminal = {"folders": [], "vars": {}}
    for command in c["commands"]:
        got = places([command], [], ["/w"], terminal)
        terminal = got[2]
    out["terminals"].append([sorted(got[0]), terminal])
try:
    places(["cd *;" * 25000], [], ["/w"])
except ValueError as e:
    out["endless"] = str(e)
json.dump(out, sys.stdout)
`,
    },
  ),
) as { cases: string[][]; terminals: Array<[string[], Terminal]>; endless: string }

describe('the places a call reaches', () => {
  it.each(cases.map((c, n) => ({ ...c, n })))('$name', (c) => {
    const reaches = [...c.reaches].sort()
    expect(js(c)).toEqual(reaches)
    expect(py.cases[c.n]).toEqual(reaches)
  })

  it.each(terminals.map((c, n) => ({ ...c, n })))('in a terminal that stays open: $name', (c) => {
    expect(jsTerminal(c)).toEqual([c.reaches, c.terminal])
    expect(py.terminals[c.n]).toEqual([c.reaches, c.terminal])
  })

  it('stops at a command that would take minutes to follow', () => {
    expect(() => js({ name: '', commands: [ENDLESS], reaches: [] })).toThrow(new RangeError('this command is too long to follow'))
    expect(py.endless).toBe('this command is too long to follow')
  })
})

it('reads a link as Windows gives it to Python, with the prefix for long paths', () => {
  const read = (target: string): string =>
    execFileSync('python3', ['-I', '-S', '-c', 'import os, re, sys\nlib = {"re": re}\nexec(sys.stdin.buffer.read(), lib)\nos.readlink = lambda p: sys.argv[1]\nsys.stdout.write(lib["DiskLook"].link("l"))', target], { encoding: 'utf8', input: PLACES_PY_LIB })
  expect(read('\\\\?\\C:\\w\\.claude')).toBe('C:\\w\\.claude')
  for (const plain of ['..\\.claude', '\\\\server\\share', '../.claude']) expect(read(plain)).toBe(plain)
})

describe('every protected path', () => {
  it.each(CALL_PLACE_PATHS)('%s is found by steps, a link, a cd and a variable', (path) => {
    const at = `/w/${path}`
    const [folder, name] = [at.slice(0, at.lastIndexOf('/')), at.slice(at.lastIndexOf('/') + 1)]
    const plain: DiskLook = { ...look, link: (p) => (p === '/w/l' ? folder : null), folder: (p) => p === folder, exists: (p) => p === at }
    const reached = (commands: string[], targets: string[]): boolean => {
      const got = callPlaces({ commands, targets, folders: ['/w'] }, CALL_PLACE_PATHS, (p, of) => rules[of].test(` ${p} `), plain)
      return got.command.length + got.target.length > 0
    }
    for (const call of [
      `rm "${folder}/x/../${name}"`,
      `rm "${folder}/./y/..//../${folder.split('/').at(-1)}/${name}"`,
      `rm "l/${name}"`,
      `cd "${folder}"\nrm "${name}"`,
      `D="${folder}"; rm "$D/${name}"`,
    ])
      expect(reached([call], []), call).toBe(true)
    for (const target of [`${folder}/x/../${name}`, `l/${name}`]) expect(reached([], [target]), target).toBe(true)
    expect(reached([`rm "/w/${path}/${'../'.repeat(path.split('/').length)}src/a.txt"`], []), 'a path that leaves again').toBe(false)
  })
})
