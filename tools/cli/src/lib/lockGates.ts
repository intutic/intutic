/**
 * lockGates.ts — `intutic exec --lock-gates`: runs the agent where the system
 * itself refuses a change to the files its gates depend on, so there is nothing
 * to put back. What the guard keeps in force (keepGates.ts) is what is locked,
 * and what the guard itself goes by.
 *
 * macOS does it with sandbox-exec, Linux with bubblewrap. Everything else stays
 * as it is: the agent has the person's files, network and programs. The lock
 * holds for the agent and all it starts, not for a program already running that
 * it asks to act for it.
 *
 * @module
 */

import { spawnSync } from 'node:child_process'
import { access, constants, mkdir, readlink, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { HarnessType } from '@intutic/shared-types'
import { buildProtectedPaths, findGateFile } from '@intutic/sync-daemon'
import { getServicePaths } from '../commands/install-daemon.js'
import { getConfigPath, getCredentialsPath } from '../config/paths.js'
import { holdPlaces, missingSwitches } from './placeholders.js'

export interface GateLock {
  /** What to run in place of `exe` with `args`. */
  command(exe: string, args: string[]): [exe: string, args: string[]]
  /** Links on the way to a locked file, which this system cannot lock. */
  openLinks: string[]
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
  return [...args, '--bind', state, state, '--die-with-parent', '--']
}

const writable = (dir: string) => access(dir, constants.W_OK).then(() => true, () => false)

/** Locks the gates of the project at `root`. Throws, with nothing left behind, where that is not possible. */
export async function lockGates(root: string): Promise<GateLock> {
  const { platform } = process
  if (platform !== 'darwin' && platform !== 'linux') {
    throw new Error(`${platform === 'win32' ? 'Windows' : platform} has no program that can lock files for one agent`)
  }
  const gates = await Promise.all(Object.values(HarnessType).map((h) => findGateFile(h, root, homedir())))
  if (!gates.some(Boolean)) throw new Error(`no gate is installed for ${root}: run \`intutic gates install\` first`)

  const own = (dir: string) => [join(dir, '.intutic', 'hooks'), join(dir, '.intutic', 'originals')]
  const state = join(homedir(), '.intutic', 'hooks', 'state')
  await mkdir(state, { recursive: true })

  // A file that is not there: macOS refuses to make it, in a folder that is;
  // Linux needs something to mount. An empty login is none.
  const missing = await missingSwitches(root, true)
  const undo = [await holdPlaces(missing, platform === 'darwin' ? null : undefined)]
  const release = async (): Promise<void> => {
    for (const step of undo) await step()
  }
  try {
    if (platform === 'linux') undo.push(await holdPlaces([getCredentialsPath()], ''))
    const there = [...buildProtectedPaths(root), ...own(root), ...own(homedir()), getConfigPath(), getServicePaths(false, 'gates').targetPath]
    const found = new Map<string, Kind>()
    for (const file of there) if (await access(file).then(() => true, () => false)) await trace(file, found)
    for (const file of [...missing, getCredentialsPath()]) await trace(file, found)

    const wrap =
      platform === 'darwin'
        ? ['/usr/bin/sandbox-exec', '-p', macProfile(found, await real(state))]
        : ['bwrap', ...(await linuxMounts(found, await real(state)))]
    const command = (exe: string, args: string[]): [string, string[]] => [wrap[0]!, [...wrap.slice(1), exe, ...args]]

    const trial = spawnSync(...command('true', []), { encoding: 'utf8' })
    if (trial.error || trial.status !== 0) {
      const missingProgram = (trial.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
      throw new Error(missingProgram ? 'bubblewrap (`bwrap`) is not installed' : (trial.error?.message ?? trial.stderr.trim()))
    }

    const openLinks: string[] = []
    if (platform === 'linux') for (const [name, kind] of found) if (kind === 'link' && (await writable(dirname(name)))) openLinks.push(name)
    return { command, openLinks, release }
  } catch (err) {
    await release()
    throw err
  }
}
