/**
 * installSystemGates.ts — the gates only an administrator can change: what
 * `intutic gates install --system` puts on this machine, and takes away again.
 *
 * The gates `intutic gates install` writes belong to the user the agents run
 * as, so any program of that user can change them. These are a second copy, in
 * a folder and in agent settings only an administrator can write, run by a
 * copy of Node.js there too: nothing they read is the user's to change
 * (@intutic/sync-daemon, systemGates.ts). The policy in them is the one that
 * was there when the command ran.
 *
 * A service comes with them (systemWatch.ts), which puts back the user's own
 * gates, for the agents that read no administrator's settings. It too takes
 * its policy from the folder.
 *
 * What is the user's is read with their rights ({@link readSystemJob}), and
 * only then is anything written with an administrator's ({@link applySystemGates}).
 *
 * @module
 */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { HarnessType, SyncSopEntry } from '@intutic/shared-types'
import { buildSystemGates, loadLocalSopEntries, localHoldTokensFor, NO_ANSWER, VERIFIED_SNAPSHOT_DIR, writeLocalPolicySnapshot, type SystemFile } from '@intutic/sync-daemon'
import { asAdministrator, HERE, MANIFEST, POLICY_DIR, sha256, systemGates, systemGatesDir, WATCH_SCRIPT, type GatedUser, type SystemGates, type SystemPlace } from './systemGates.js'
import { powershell, system32 } from './windowsTask.js'

const read = (file: string): string | null => {
  try {
    return fs.readFileSync(file, 'utf-8')
  } catch {
    return null
  }
}

/** Whether nobody but an administrator can change `file` or put another in its place. */
export function administratorOnly(file: string, place: SystemPlace = HERE): boolean {
  if (process.platform === 'win32') return othersCanChange(file) === ''
  for (const start of new Set([path.resolve(file), fs.realpathSync(file)])) {
    for (let at = start; ; at = path.dirname(at)) {
      const s = fs.lstatSync(at)
      if (s.uid !== 0 && s.uid !== place.owner) return false
      // A link has no mode of its own; in a sticky folder only the owner replaces a file.
      if (!s.isSymbolicLink() && (s.mode & 0o022) !== 0 && (at === start || (s.mode & 0o1000) === 0)) return false
      if (at === path.dirname(at)) break
    }
  }
  return true
}

/**
 * On Windows: the highest of `file` and the folders it is in that somebody
 * other than an administrator owns, can write in or, for a folder above,
 * could put another in the place of; empty when there is none. A link counts
 * as one: Windows itself has none there.
 */
function othersCanChange(file: string): string {
  return powershell(
    `$ErrorActionPreference = 'Stop'
     $safe = 'S-1-5-32-544', 'S-1-5-18', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
     $sid = [Security.Principal.SecurityIdentifier]
     $change = 0x500D0040; $found = ''; $rights = $change -bor 0x116
     for ($at = $env:FILE; $at; $at = [IO.Path]::GetDirectoryName($at)) {
       $folder = [IO.Directory]::Exists($at)
       $acl = if ($folder) { [IO.Directory]::GetAccessControl($at) } else { [IO.File]::GetAccessControl($at) }
       $others = $acl.GetAccessRules($true, $true, $sid) | Where-Object {
         $_.AccessControlType -eq 'Allow' -and $safe -notcontains $_.IdentityReference.Value -and
         -not ($_.PropagationFlags -band 2) -and ([int]$_.FileSystemRights -band $rights) }
       if ($others -or $safe -notcontains $acl.GetOwner($sid).Value -or ([IO.File]::GetAttributes($at) -band 0x400)) { $found = $at }
       $rights = $change
     }
     [Console]::Write($found)`,
    { FILE: path.resolve(file) },
  )
}

/** The folders {@link makeFolder} has found, or made, only an administrator's. */
const checked = new Set<string>()

/**
 * Makes `dir` for everyone to read, unless somebody other than an
 * administrator could change it. Adds each folder made to `made`.
 */
export function makeFolder(dir: string, place: SystemPlace = HERE, made?: Set<string>): void {
  if (process.platform === 'win32') {
    if (checked.has(dir)) return
    const above = path.dirname(dir)
    if (!fs.existsSync(above)) makeFolder(above, place, made)
    // One that is there already may be anybody's: any user can make one in ProgramData.
    const isNew = !fs.existsSync(dir)
    if (isNew) {
      fs.mkdirSync(dir)
      restrict(dir)
    }
    const theirs = isNew && checked.has(above) ? '' : othersCanChange(dir)
    if (theirs && isNew) fs.rmdirSync(dir)
    if (theirs) throw new Error(`somebody other than an administrator can change ${theirs}: remove it, or have an administrator take it over`)
    if (isNew) made?.add(dir)
    checked.add(dir)
    return
  }
  const first = fs.mkdirSync(dir, { recursive: true })
  for (let at = dir; first && at.length >= first.length; at = path.dirname(at)) {
    // Whatever the umask was: the user's agents read what is in it.
    fs.chmodSync(at, 0o755)
    made?.add(at)
  }
  if (!administratorOnly(dir, place)) throw new Error(`somebody other than an administrator can change ${dir}`)
}

/** On Windows: administrators and the system write, everyone else reads. */
function restrict(file: string): void {
  const rights = fs.statSync(file).isDirectory() ? '(OI)(CI)' : ''
  for (const args of [
    ['/setowner', '*S-1-5-32-544'],
    ['/inheritance:r', '/grant:r', `*S-1-5-32-544:${rights}F`, `*S-1-5-18:${rights}F`, `*S-1-5-32-545:${rights}RX`],
  ]) execFileSync(system32('icacls.exe'), [file, ...args], { stdio: 'ignore', windowsHide: true })
}

/** Replaces `file`, never leaving a moment without one: an agent may be running. */
function put(file: string, content: string | { copyOf: string }, mode = 0o644): void {
  const tmp = `${file}.${process.pid}.tmp`
  // Not copyFileSync: for root, macOS gives the copy its original's owner, and Homebrew's Node.js is the user's.
  fs.writeFileSync(tmp, typeof content === 'string' ? content : fs.readFileSync(content.copyOf))
  fs.chmodSync(tmp, mode)
  if (process.platform !== 'win32') return fs.renameSync(tmp, file)
  restrict(tmp)
  try {
    fs.renameSync(tmp, file)
  } catch {
    // Windows replaces no program that is running, but does rename it.
    fs.renameSync(file, `${file}.${Date.now()}${OLD}`)
    fs.renameSync(tmp, file)
  }
}

/** What {@link put} moved out of the way, for the next run to remove. */
const OLD = '.old'
const removeOld = (dir: string) => {
  for (const name of fs.readdirSync(dir)) if (name.endsWith(OLD)) fs.rmSync(path.join(dir, name), { force: true })
}

// ─── Node.js ─────────────────────────────────────────────────────────────────

/** The libraries `node` runs with, by the path each was loaded from. */
function libraries(node: string, env: Record<string, string>): string[] {
  const script = 'process.report.excludeNetwork = true; JSON.stringify(process.report.getReport().sharedObjects)'
  const loaded = JSON.parse(execFileSync(node, ['-p', script], { env, encoding: 'utf-8' })) as string[]
  // macOS's own are in its cache, not on disk.
  return loaded.filter((file) => path.isAbsolute(file) && fs.existsSync(file))
}

/** This process's Node.js, or for the single-file `intutic` the one on PATH. */
function findNode(): string {
  const names = process.platform === 'win32' ? ['node.exe'] : ['node']
  const onPath = (process.env.PATH ?? '').split(path.delimiter).flatMap((dir) => names.map((n) => path.join(dir, n)))
  const node = [process.execPath, ...onPath].find((f) => path.isAbsolute(f) && names.includes(path.basename(f)) && fs.existsSync(f))
  if (!node) throw new Error('no Node.js was found on PATH, and the gates need one to run them')
  return fs.realpathSync(node)
}

/**
 * Copies Node.js, and those of its libraries that are not an administrator's
 * (Homebrew's are the user's), into `dir`, and checks that the copy runs on
 * nothing else. Returns the environment it runs with.
 */
export function copyNode(dir: string, place: SystemPlace = HERE): Record<string, string> {
  const node = findNode()
  const [bin, lib] = [path.join(dir, 'node', 'bin'), path.join(dir, 'node', 'lib')]
  makeFolder(bin, place)
  removeOld(bin)
  const copy = path.join(bin, path.basename(node))
  // OpenSSL's settings name code to load, and Homebrew's are the user's file.
  const env: Record<string, string> = process.platform === 'win32' ? {} : { OPENSSL_CONF: '/dev/null' }
  const own = process.platform === 'win32' ? [] : libraries(node, env).filter((file) => file !== node && !administratorOnly(file, HERE))
  put(copy, { copyOf: node }, 0o755)
  if (own.length > 0) {
    makeFolder(lib, place)
    env[process.platform === 'darwin' ? 'DYLD_LIBRARY_PATH' : 'LD_LIBRARY_PATH'] = lib
    for (const file of own) {
      const real = fs.realpathSync(file)
      put(path.join(lib, path.basename(real)), { copyOf: real }, 0o755)
      // Each library names the others by one of the links beside them.
      for (const name of fs.readdirSync(path.dirname(real))) {
        const link = path.join(path.dirname(real), name)
        if (name === path.basename(real) || !fs.existsSync(link) || fs.realpathSync(link) !== real) continue
        fs.rmSync(path.join(lib, name), { force: true })
        fs.symlinkSync(path.basename(real), path.join(lib, name))
      }
    }
  }
  if (process.platform !== 'win32') {
    const others = libraries(copy, env).filter((file) => !administratorOnly(file, place))
    if (others.length > 0) throw new Error(`its copy of Node.js still loads files that are not an administrator's: ${others.join(', ')}`)
  }
  return env
}

// ─── Install ─────────────────────────────────────────────────────────────────

export interface SystemInstall {
  dir: string
  /** The agents whose administrator settings now name a gate. */
  registered: SystemFile[]
  /** Settings that were there already, and are somebody else's: left as they were. */
  notOurs: SystemFile[]
  /** The Node.js, and the environment it runs with, for the service. */
  node: string
  env: Record<string, string>
}

/** Every file under `dir`, by its path there; none when there is no `dir`. */
function filesUnder(dir: string): Map<string, string> {
  const out = new Map<string, string>()
  const names = fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true }) as string[]) : []
  for (const name of names) if (fs.statSync(path.join(dir, name)).isFile()) out.set(name, fs.readFileSync(path.join(dir, name), 'utf-8'))
  return out
}

/** The bundled watcher (scripts/build-watch.mjs), beside this module's folder or beside the single-file bundle. */
function watchScript(): string {
  const found = ['../system-watch.mjs', './system-watch.mjs', '../../dist/system-watch.mjs']
    .map((rel) => fileURLToPath(new URL(rel, import.meta.url)))
    .find((file) => fs.existsSync(file))
  if (!found) throw new Error('this build of intutic has no system-watch.mjs')
  return found
}

const MACHINE_ENVIRONMENT = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'

/** A variable every program on this Windows machine starts with, or null. */
function machineVariable(name: string): string | null {
  try {
    const said = execFileSync(system32('reg.exe'), ['query', MACHINE_ENVIRONMENT, '/v', name], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    return /\sREG_(?:EXPAND_)?SZ\s+(.*\S)/.exec(said)?.[1] ?? null
  } catch {
    return null
  }
}

/**
 * Where an organisation manages this machine's Claude Code, or null: with
 * settings there, Claude Code does not read the file the gate is registered in.
 */
export function claudePolicy(): string | null {
  if (process.platform === 'win32') {
    const key = 'HKLM\\SOFTWARE\\Policies\\ClaudeCode'
    try {
      execFileSync(system32('reg.exe'), ['query', key, '/v', 'Settings'], { stdio: 'ignore', windowsHide: true })
      return key
    } catch {
      return null
    }
  }
  const file = '/Library/Managed Preferences/com.anthropic.claudecode.plist'
  return process.platform === 'darwin' && fs.existsSync(file) ? file : null
}

/** What is installed: all of it the user's to say, and read with the user's rights. */
export interface SystemJob {
  workspaceRoot: string
  harnesses: HarnessType[]
  user: GatedUser | null
  /** Whether the service comes with them. */
  service: boolean
  sops: SyncSopEntry[]
  holds: string[]
  /** The files the policy is compiled from, by their path in {@link POLICY_DIR}. */
  policy: [name: string, text: string][]
}

/** Runs as the user ({@link becomeUser}): a link in the policy must not have an administrator read what the user cannot. */
export async function readSystemJob(opts: Pick<SystemJob, 'workspaceRoot' | 'user' | 'service'> & { harnesses: readonly HarnessType[] }): Promise<SystemJob> {
  const { workspaceRoot, user, service } = opts
  const harnesses = [...opts.harnesses]
  const under = (home: string, ...name: string[]) => [...filesUnder(path.join(home, ...name))].map(([f, text]): [string, string] => [path.join(...name, f), text])
  return {
    workspaceRoot, harnesses, user, service,
    sops: await loadLocalSopEntries(workspaceRoot, harnesses, { ignoreSelection: true }),
    holds: await localHoldTokensFor(workspaceRoot, [], undefined, harnesses),
    policy: [...under(workspaceRoot, '.intutic', 'sops'), ...under(os.homedir(), '.intutic', 'decide', 'evals')],
  }
}

/** Runs as the administrator. `watch` is the bundled watcher. */
export async function applySystemGates(job: SystemJob, { place = HERE, watch }: { place?: SystemPlace; watch?: string } = {}): Promise<SystemInstall> {
  const { workspaceRoot: root, harnesses, user, service } = job
  const dir = systemGatesDir(place)
  const before = systemGates(place)
  const folders = new Set(before?.folders)
  makeFolder(dir, place, folders)
  // An agent this run was not asked for keeps what an earlier one gave it.
  const [files, lines, variables] = [{ ...before?.files }, { ...before?.lines }, { ...before?.variables }]
  const record = (kept: boolean) => {
    const installed: SystemGates = { workspaceRoot: root, harnesses, user, service: kept, files, lines, variables, folders: [...folders] }
    put(path.join(dir, MANIFEST), JSON.stringify(installed, null, 2) + '\n')
  }
  try {
    const env = copyNode(dir, place)
    const node = path.join(dir, 'node', 'bin', process.platform === 'win32' ? 'node.exe' : 'node')

    fs.rmSync(path.join(dir, POLICY_DIR), { recursive: true, force: true })
    for (const [name, text] of job.policy) {
      const file = path.join(dir, POLICY_DIR, name)
      makeFolder(path.dirname(file), place)
      put(file, text)
    }
    await writeLocalPolicySnapshot({ localHoldTokens: job.holds, snapshotDir: dir, localSops: job.sops })
    fs.chmodSync(path.join(dir, VERIFIED_SNAPSHOT_DIR), 0o755)
    put(path.join(dir, WATCH_SCRIPT), fs.readFileSync(watch ?? watchScript(), 'utf-8'))

    const registered: SystemFile[] = []
    const notOurs: SystemFile[] = []
    for (const f of buildSystemGates({ harnesses, workspaceRoot: root, dir, interpreter: interpreter(node, env) })) {
      const file = path.relative(dir, f.file).startsWith('..') ? place.prefix + f.file : f.file
      const there = read(file)
      if (f.line) {
        makeFolder(path.dirname(file), place, folders)
        // First, so that nothing in the file keeps it from being read.
        put(file, f.content + (there ?? '').replace(lines[file] ?? f.content, ''))
        lines[file] = f.content
        continue
      }
      // Windsurf reads one of two files: ours would hide somebody else's in the older folder.
      if (f.shared && notOurs.some((n) => n.harness === f.harness)) continue
      // Another path in the variable: that file is somebody's too.
      const named = f.variable ? machineVariable(f.variable) : null
      if ((named !== null && named !== file) || (f.shared && there !== null && there !== f.content && before?.files[file] !== sha256(there))) {
        notOurs.push({ ...f, file: named ?? file })
        continue
      }
      makeFolder(path.dirname(file), place, folders)
      put(file, f.content, f.executable ? 0o755 : 0o644)
      files[file] = sha256(f.content)
      if (f.executable && process.platform !== 'win32') execFileSync(file, ['--event', 'post'], { input: '{}', stdio: ['pipe', 'ignore', 'pipe'] })
      if (f.shared) registered.push({ ...f, file })
      if (!f.variable) continue
      if (named === null) execFileSync(system32('setx.exe'), [f.variable, file, '/M'], { stdio: 'ignore', windowsHide: true })
      variables[f.variable] = file
    }
    record(service)
    return { dir, registered, notOurs, node, env }
  } catch (err) {
    // What it had written by then is known to an uninstall, and is gone again if there was none before.
    record(before?.service ?? false)
    if (!before) uninstallSystemGates(place)
    throw err
  }
}

/** {@link readSystemJob} and {@link applySystemGates}, each with the rights it needs. */
export async function installSystemGates(opts: Parameters<typeof readSystemJob>[0] & { place?: SystemPlace; watch?: string }): Promise<SystemInstall> {
  const job = await readSystemJob(opts)
  return asAdministrator(() => applySystemGates(job, opts))
}

/** What has Node.js load other code, or keeps it from starting. */
const NODE_VARIABLES = [
  'NODE_OPTIONS', 'NODE_PATH', 'NODE_V8_COVERAGE', 'NODE_COMPILE_CACHE', 'NODE_ICU_DATA', 'NODE_EXTRA_CA_CERTS', 'NODE_REDIRECT_WARNINGS',
  'NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE', 'NODE_UNIQUE_ID', 'OPENSSL_CONF', 'OPENSSL_MODULES',
]

/** On Windows, the .cmd that clears what Node.js reads and starts a gate with it. */
export function gateLauncher(node: string): string {
  const clear = NODE_VARIABLES.map((name) => `@set "${name}="\r\n`)
  // Only 0 allows the call and only 2 is the gate's own refusal. For any other code, and where Node.js does not
  // even start, it refuses and says why: Gemini CLI runs a call for a 2 without a text. Not %ERRORLEVEL%, which a
  // variable of the user's can stand in for.
  const answer = ['&& exit /b 0', '@if errorlevel 2 if not errorlevel 3 exit /b 2', `@echo ${NO_ANSWER}>&2`, '@exit /b 2']
  return `${clear.join('')}@set "SystemRoot=${process.env.SystemRoot}"\r\n@"${node}" %* ${answer.join('\r\n')}\r\n`
}

/**
 * How an agent starts a gate's script: with an environment of nothing but what the copy
 * of Node.js needs, since a variable can have Node.js or its libraries load
 * other code. The home directory is then the one the system has for the user.
 */
function interpreter(node: string, env: Record<string, string>): string {
  if (process.platform === 'win32') {
    const launcher = path.join(path.dirname(path.dirname(path.dirname(node))), 'gate.cmd')
    put(launcher, gateLauncher(node))
    return launcher.replaceAll('\\', '/')
  }
  const words = Object.entries(env).map(([k, v]) => `"${k}=${v}"`)
  return ['/usr/bin/env', '-i', ...words, `"${node}"`].join(' ')
}

// ─── Uninstall ───────────────────────────────────────────────────────────────

/**
 * Removes what {@link installSystemGates} wrote: Intutic's folder, and each
 * file outside it that still reads as it was written. Returns those that do
 * not, which somebody has changed since, as they are.
 */
export function uninstallSystemGates(place: SystemPlace = HERE): { removed: string[]; changed: string[] } {
  const installed = systemGates(place)
  const removed: string[] = []
  const changed: string[] = []
  const dir = systemGatesDir(place)
  if (!installed) return { removed, changed }
  for (const [file, digest] of Object.entries(installed.files)) {
    if (!path.relative(dir, file).startsWith('..')) continue
    const there = read(file)
    if (there === null) continue
    if (sha256(there) !== digest) {
      changed.push(file)
      continue
    }
    fs.rmSync(file)
    removed.push(file)
  }
  for (const [file, line] of Object.entries(installed.lines ?? {})) {
    const there = read(file)
    if (!there?.includes(line)) continue
    const rest = there.replace(line, '')
    if (rest) put(file, rest)
    else fs.rmSync(file)
    removed.push(file)
  }
  for (const [name, value] of Object.entries(installed.variables ?? {})) {
    if (machineVariable(name) !== value) continue
    execFileSync(system32('reg.exe'), ['delete', MACHINE_ENVIRONMENT, '/v', name, '/f'], { stdio: 'ignore', windowsHide: true })
  }
  fs.rmSync(dir, { recursive: true, force: true })
  removed.push(dir)
  checked.clear()
  // The folders made for them, deepest first, unless something else is in one now.
  for (const folder of installed.folders.sort((a, b) => b.length - a.length)) {
    try {
      fs.rmdirSync(folder)
    } catch {
      // Still in use, or gone with `dir`.
    }
  }
  return { removed, changed }
}
