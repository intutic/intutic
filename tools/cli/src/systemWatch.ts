/**
 * systemWatch.ts — the service `intutic gates install --system` starts: it
 * puts back the user's own gates, as `intutic gates watch` does, and the
 * user's programs cannot stop it.
 *
 * On macOS and Linux it starts as root and goes on with the user's rights
 * (`dropTo`), so it can write what the user can and nothing more, while to the
 * system it stays root's process; on Windows it is started that way
 * (lib/watchWindows.ts). Everything it runs or takes a decision from is
 * therefore an administrator's: this file, bundled whole by
 * scripts/build-watch.mjs, the Node.js it runs on, the policy, and what it
 * wrote itself. It starts no program but macOS's own chflags and Windows's
 * own icacls, since one would hold root's rights too: the bundle has no other
 * way to.
 *
 * @module
 */

import { existsSync, readFileSync } from 'node:fs'
import { chmod, lstat, mkdtemp, open as openFile, realpath, rename, rm, rmdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { dropTo, MANIFEST, POLICY_DIR, systemCommand, type SystemGates } from './lib/systemGates.js'
import { system32 } from './lib/windowsTask.js'

/** Longest a look at the files, or putting them back, may take. */
const STUCK_MS = 30_000
/** No settings file comes near this. */
const MAX_BYTES = 16 * 1024 * 1024

const dir = dirname(fileURLToPath(import.meta.url))
const { user, workspaceRoot, harnesses } = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf-8')) as SystemGates
if (process.getuid?.() === 0) dropTo(user!)
// A home or a workspace on a disk that is mounted later.
while (!existsSync(homedir()) || !existsSync(workspaceRoot)) await sleep(1_000)

// Loaded only now: they read the user's files.
const [{ keepGates }, { buildProtectedPaths, trustOnlyOwnWrites }] = await Promise.all([import('./lib/keepGates.js'), import('@intutic/sync-daemon')])
trustOnlyOwnWrites()

/** The folders above `file` that the user could change, highest first. */
function foldersOf(file: string): string[] {
  const top = [workspaceRoot, homedir()].find((t) => file.startsWith(t + sep))
  const above: string[] = []
  if (top) for (let at = dirname(file); at.length > top.length; at = dirname(at)) above.unshift(at)
  return above
}

/** Whether a file can be made in `folder`: access(2) answers for root here. */
const takesFiles = (folder: string) => mkdtemp(join(folder, '.intutic-')).then(rmdir).then(() => true, () => false)

/**
 * On Windows, whether `at` can be read and changed, where it is there, if need
 * be once its access list is the one its folder gives it.
 */
async function accessible(at: string, folder: boolean): Promise<boolean> {
  const works = () =>
    (folder ? mkdtemp(join(at, '.intutic-')).then(rmdir) : openFile(at, 'r+').then((f) => f.close()))
      .then(() => true, (err: NodeJS.ErrnoException) => err.code !== 'EPERM' && err.code !== 'EACCES')
  if (await works()) return true
  const { spawnSync } = process.getBuiltinModule('node:child_process')
  // Of a link, its own list. Detached is without a console, which a program started from here cannot have; missing from @types/node.
  spawnSync(system32('icacls.exe'), [at, '/reset', '/L'], { detached: true, stdio: 'ignore' } as object)
  await chmod(at, 0o666).catch(() => undefined)
  return works()
}

/**
 * Makes the guarded files ones that can be read and replaced: a pipe or a
 * device in the place of one would keep this process waiting, and a folder, a
 * link or a flag that refuses the write would keep the change.
 */
async function open(): Promise<void> {
  // Somebody's own, perhaps: kept, under another name.
  const moveAside = async (at: string) => {
    const moved = `${at}.moved-${Date.now()}`
    await rename(at, moved).then(() => console.warn(`Moved ${at} to ${moved}: the gates cannot be kept there.`), () => undefined)
  }
  const files = buildProtectedPaths(workspaceRoot)
  const folders = new Set(files.flatMap(foldersOf))
  const all = [...folders, ...files]
  if (process.platform === 'darwin') {
    // The one program it starts: Node.js cannot clear a file's flags.
    const { spawnSync } = process.getBuiltinModule('node:child_process')
    spawnSync('/usr/bin/chflags', ['nouchg,nouappnd', ...all], { env: {}, stdio: 'ignore' })
  }
  for (const at of all) {
    // First: what a closed file is does not show either.
    const closed = process.platform === 'win32' && !(await accessible(at, folders.has(at)))
    const there = await lstat(at).catch(() => null)
    if (!there) continue
    const s = await stat(at).catch(() => null)
    const usable = !closed && (folders.has(at) ? s?.isDirectory() : s?.isFile() && s.size <= MAX_BYTES)
    if (usable && folders.has(at) && (s!.mode & 0o700) !== 0o700) await chmod(at, (s!.mode & 0o777) | 0o700).catch(() => undefined)
    if (usable && (!there.isSymbolicLink() || (await takesFiles(folders.has(at) ? at : dirname(await realpath(at)))))) continue
    if (!there.isSymbolicLink() && !there.isDirectory()) {
      // Windows can refuse this to the owner of a file too, but then not to move the folder.
      await rm(at, { force: true }).catch(() => (folders.has(dirname(at)) ? moveAside(dirname(at)) : undefined))
      continue
    }
    await moveAside(at)
  }
}

// Ended when it hangs on a file after all; the service starts it again. (On Windows 0 is this process, which may not
// look itself up by its number.)
let since = 0
const beat = new Int32Array(new SharedArrayBuffer(4))
new Worker(
  `const { workerData: beat } = require('node:worker_threads'); let last = -1
   setInterval(() => { const now = Atomics.load(beat, 0); if (now === last) process.kill(${process.platform === 'win32' ? 0 : 'process.pid'}, 'SIGKILL'); last = now }, ${STUCK_MS})`,
  { eval: true, workerData: beat },
)
setInterval(() => {
  if (since === 0 || Date.now() - since < STUCK_MS) Atomics.add(beat, 0, 1)
}, 1_000)

since = Date.now()
// Told to stop, it first finishes the file it is at.
process.on('SIGTERM', () => setInterval(() => since === 0 && process.exit(), 20))
await open()
await keepGates({
  root: workspaceRoot,
  harnesses: harnesses as Parameters<typeof keepGates>[0]['harnesses'],
  policyFrom: join(dir, POLICY_DIR),
  toChange: `run \`${systemCommand('uninstall')}\``,
  before: async () => {
    since = Date.now()
    await open()
  },
  after: () => {
    since = 0
  },
})
since = 0
console.log(`Keeping the gates of ${workspaceRoot} in force.`)
