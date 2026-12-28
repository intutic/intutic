/**
 * lockGates.ts — `intutic exec --lock-gates`: runs the agent where the system
 * itself refuses a change to the files its gates depend on, so there is nothing
 * to put back. What the guard keeps in force (keepGates.ts) is what is locked,
 * and what the guard itself goes by.
 *
 * macOS does it with sandbox-exec, Linux with bubblewrap, Windows with a
 * process that holds the files (lockWindows.ts). Everything else stays as it
 * is: the agent has the person's files, network and programs. The lock holds
 * for the agent and all it starts, and on Windows for everybody; elsewhere not
 * for a program already running that the agent asks to act for it.
 *
 * @module
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { access, constants, mkdir, readlink, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { HarnessType } from '@intutic/shared-types'
import { buildProtectedPaths, findGateFile } from '@intutic/sync-daemon'
import { getServicePaths } from '../commands/install-daemon.js'
import { getConfigPath, getCredentialsPath } from '../config/paths.js'
import { log } from './logger.js'
import { everythingIn, hold, type Held } from './lockWindows.js'
import { holdPlaces, missingSwitches } from './placeholders.js'

/**
 * Variables that keep a gate from starting, or have it start with other rules.
 * Some agents take what is not set from a `.env` file, which is the project's
 * and stays the agent's to change; they leave alone what is set, to nothing too.
 */
const UNSET = [
  'BASH_ENV', 'NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'LD_AUDIT', 'LD_LIBRARY_PATH',
  'INTUTIC_GUARD_DISABLE', 'INTUTIC_SNAPSHOT_RULES', 'INTUTIC_APPROVED_BYPASSES', 'INTUTIC_APPROVED_PLANS', 'INTUTIC_OUTCOME_STATE_DIR', 'INTUTIC_CHAOS_PLAN',
]

const env = Object.fromEntries(UNSET.map((name) => [name, '']))

export interface GateLock {
  /** Variables the agent starts with, unless they have a value. */
  env: Record<string, string>
  /** What to run in place of `exe` with `args`. */
  command(exe: string, args: string[]): [exe: string, args: string[]]
  /** Links on the way to a locked file that this system could not lock. */
  openLinks: string[]
  /** Linux: to be called with the process id of what {@link command} says to run, once it runs. */
  started?(pid: number): void
  /** Takes away what the lock put in the project. */
  release(): Promise<void>
}

/** `above` a locked file: a folder that may change, but not be moved aside. */
type Kind = 'locked' | 'link' | 'above'

/** `file` with every link on the way to it followed, whether or not it is there. */
const real = (file: string): Promise<string> =>
  realpath(file).catch(async () => (dirname(file) === file ? file : join(await real(dirname(file)), basename(file))))

/** Adds every name that leads to `file`: the folders above it, the links on the way and what they lead to. */
async function trace(file: string, found: Map<string, Kind>, kind: Kind = 'locked', seen = new Set<string>()): Promise<void> {
  if (dirname(file) === file || seen.has(`${kind} ${file}`)) return
  seen.add(`${kind} ${file}`)
  await trace(dirname(file), found, 'above', seen)
  const name = join(await real(dirname(file)), basename(file))
  const target = await readlink(name).catch(() => null)
  if (target !== null) {
    found.set(name, 'link')
    await trace(resolve(dirname(name), target), found, kind, seen)
  } else {
    const on = await real(file)
    if (found.get(on) !== 'locked') found.set(on, kind)
  }
}

/** What no program under it may do, in sandbox-exec's own language. */
function macProfile(found: Map<string, Kind>, state: string): string {
  const rules = [...found].map(([name, kind]) =>
    kind === 'above'
      ? `(deny file-write-unlink (literal ${JSON.stringify(name)}))`
      : `(deny file-write* file-link (subpath ${JSON.stringify(name)}))`,
  )
  return [
    '(version 1)',
    '(allow default)',
    ...rules,
    `(allow file-write* (subpath ${JSON.stringify(state)}))`,
    // Another program would do it for the agent, outside the lock.
    '(deny job-creation)',
    '(deny lsopen)',
    '(deny appleevent-send)',
    // Set-user-ID programs do not start under a lock, and agents use this one.
    '(allow process-exec (with no-sandbox) (literal "/bin/ps"))',
  ].join('\n')
}

/** Read-only mounts, and each folder above them mounted on itself: a mount point cannot be moved or removed. */
async function linuxMounts(found: Map<string, Kind>, state: string): Promise<string[]> {
  const of = (kind: Kind) => [...found].flatMap(([name, k]) => (k === kind ? [name] : [])).sort((a, b) => a.length - b.length)
  const args = ['--dev-bind', '/', '/']
  for (const dir of of('above')) if (await writable(dirname(dir))) args.push('--bind', dir, dir)
  for (const file of of('locked')) args.push('--ro-bind', file, file)
  return [...args, '--bind', state, state, '--die-with-parent']
}

/**
 * Perl, run by bubblewrap before the agent: mounts each link on itself, which
 * bubblewrap cannot (it follows links), so that it cannot be moved, removed or
 * replaced. Then it gives up the rights it did that with, for good, and becomes
 * the agent. `open_tree` 428 and `move_mount` 429 are the same everywhere
 * (Linux 5.2); 24 is PR_CAPBSET_DROP, for CAP_SYS_ADMIN 21 and CAP_SETPCAP 8.
 */
const HOLD_LINKS = `
my %n = \`uname -m\` =~ /x86_64/ ? (prctl => 157, capset => 126) : (prctl => 167, capset => 91);
my $none = "";
while (defined(my $link = shift @ARGV)) {
  last if $link eq "--";
  my $fd = syscall(428, -100, $link, 0x80101);
  die "$link: $!\\n" if $fd < 0 or syscall(429, $fd, $none, -100, $link, 4) < 0;
}
syscall($n{prctl}, 24, $_, 0, 0, 0) and die "prctl: $!\\n" for 21, 8;
my ($head, $caps) = (pack("LL", 0x20080522, 0), pack("L6", (0) x 6));
syscall($n{capset}, $head, $caps) and die "capset: $!\\n";
exec { $ARGV[0] } @ARGV or die "$ARGV[0]: $!\\n";
`

/**
 * Perl again, outside: enters the agent's own view of the files (`setns` 308 or
 * 268) and mounts each name on itself there. `mount_setattr` 442 (Linux 5.12)
 * makes it read-only first, so the agent never sees it writable.
 */
const MOUNT_AGAIN = `
my $setns = \`uname -m\` =~ /x86_64/ ? 308 : 268;
my ($none, $pid, $state, @names) = ("", @ARGV);
for my $ns ("user", "mnt") {
  open my $f, "<", "/proc/$pid/ns/$ns" or exit 1;
  exit 1 if syscall($setns, fileno $f, 0);
}
for my $name (@names) {
  my $fd = syscall(428, -100, $name, 0x80101);
  my $attr = pack("Q4", $name eq $state ? 0 : 1, 0, 0, 0);
  syscall(429, $fd, $none, -100, $name, 4) if $fd >= 0 and syscall(442, $fd, $none, 0x1000, $attr, 32) == 0;
}
`

/**
 * Linux takes a mount away when something outside the lock replaces what is
 * mounted, as most editors do on saving. Looks for that in what bubblewrap,
 * process `pid`, runs, and mounts it again, until the function it returns is called.
 */
function keepMounted(pid: number, names: string[], state: string): () => void {
  const timer = setInterval(() => {
    try {
      const agent = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').split(' ')[0]!
      const mounted = new Set(readFileSync(`/proc/${agent}/mountinfo`, 'utf8').split('\n').map((line) => line.split(' ')[4]?.replace(/\\(\d{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)))))
      const open = names.filter((name) => !mounted.has(name) && existsSync(name))
      // None of them there: bubblewrap is still at it.
      if (open.length > 0 && open.length < names.length) spawnSync('perl', ['-e', MOUNT_AGAIN, agent, state, ...open], { stdio: 'ignore' })
    } catch {
      // The agent has ended.
    }
  }, 200)
  return () => clearInterval(timer)
}

const writable = (dir: string) => access(dir, constants.W_OK).then(() => true, () => false)

/** Locks the gates of the project at `root`. Throws, with nothing left behind, where that is not possible. */
export async function lockGates(root: string): Promise<GateLock> {
  const { platform } = process
  if (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') throw new Error(`${platform} has no program that can lock files for one agent`)
  const gates = await Promise.all(Object.values(HarnessType).map((h) => findGateFile(h, root, homedir())))
  if (!gates.some(Boolean)) throw new Error(`no gate is installed for ${root}: run \`intutic gates install\` first`)

  const own = (dir: string) => [join(dir, '.intutic', 'hooks'), join(dir, '.intutic', 'originals')]
  const state = join(homedir(), '.intutic', 'hooks', 'state')
  await mkdir(state, { recursive: true })

  // A file that is not there: macOS refuses to make it, in a folder that is;
  // Linux needs something to mount, and Windows something to hold. An empty
  // login is none.
  const missing = await missingSwitches(root, true)
  // Codex starts its gate with the user's shell, and zsh reads this first.
  const zshenv = join(process.env.ZDOTDIR || homedir(), '.zshenv')
  if (await findGateFile(HarnessType.CODEX, root, homedir()) && !(await access(zshenv).then(() => true, () => false))) missing.push(zshenv)
  const undo = [await holdPlaces(missing, platform === 'darwin' ? null : undefined)]
  const release = async (): Promise<void> => {
    for (const step of undo) await step()
  }
  try {
    if (platform !== 'darwin') undo.push(await holdPlaces([getCredentialsPath()], ''))
    const there = [...buildProtectedPaths(root), ...own(root), ...own(homedir()), getConfigPath(), getServicePaths(false, 'gates').targetPath, zshenv]
    const found = new Map<string, Kind>()
    for (const file of there) if (await access(file).then(() => true, () => false)) await trace(file, found)
    for (const file of [...missing, getCredentialsPath()]) await trace(file, found)

    if (platform === 'win32') {
      const held: Held[] = []
      for (const [name, kind] of found) held.push(...(kind === 'locked' && (await stat(name)).isDirectory() ? await everythingIn(name, await real(state)) : [[kind === 'locked' ? 'file' : kind, name] satisfies Held]))
      // Codex starts its gate with cmd, which first runs what is named there.
      if (await findGateFile(HarnessType.CODEX, root, homedir())) held.push(['key', 'Software\\Microsoft\\Command Processor'])
      undo.unshift(await hold(held, (programs) => log.warn(`The agent left ${programs} running. The gates stay locked until they end; Ctrl+C leaves them to it.`)))
      return { env, command: (exe, args) => [exe, args], openLinks: [], release }
    }

    const as =
      (...wrap: [string, ...string[]]) =>
      (exe: string, args: string[]): [string, string[]] => [wrap[0], [...wrap.slice(1), exe, ...args]]
    const trial = (command: GateLock['command']): string | null => {
      const { error, status, stderr } = spawnSync(...command('true', []), { encoding: 'utf8' })
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return 'bubblewrap (`bwrap`) is not installed'
      return error ? error.message : status === 0 ? null : stderr.trim() || `the trial run ended with ${status}`
    }

    if (platform === 'linux') {
      const stateDir = await real(state)
      const mounts = await linuxMounts(found, stateDir)
      // The folder above `state` before it.
      const files = [...found].flatMap(([name, kind]) => (kind === 'locked' ? [name] : [])).concat(stateDir).sort((a, b) => a.length - b.length)
      const started = (names: string[]) => (pid: number) => {
        const stop = keepMounted(pid, names, stateDir)
        undo.unshift(async () => stop())
      }
      const links: string[] = []
      for (const [name, kind] of found) if (kind === 'link' && (await writable(dirname(name)))) links.push(name)
      if (links.length > 0) {
        const command = as('bwrap', ...mounts, '--cap-add', 'CAP_SYS_ADMIN', '--cap-add', 'CAP_SETPCAP', '--', 'perl', '-e', HOLD_LINKS, ...links, '--')
        if (trial(command) === null) return { env, command, openLinks: [], started: started([...files, ...links]), release }
      }
      const command = as('bwrap', ...mounts, '--')
      const failed = trial(command)
      if (failed) throw new Error(failed)
      return { env, command, openLinks: links, started: started(files), release }
    }
    const command = as('/usr/bin/sandbox-exec', '-p', macProfile(found, await real(state)))
    const failed = trial(command)
    if (failed) throw new Error(failed)
    return { env, command, openLinks: [], release }
  } catch (err) {
    await release()
    throw err
  }
}
