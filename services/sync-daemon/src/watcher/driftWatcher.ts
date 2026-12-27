/**
 * driftWatcher.ts — Filesystem watcher for detecting config file drift.
 *
 * Uses chokidar to monitor active harness configuration files in real time.
 * When changes are detected, it notifies the daemon via a callback to trigger
 * validation against the integrity baseline.
 *
 * The files the settings guard restores are polled instead. chokidar stops
 * reporting a file whose directory was deleted, also once both are back, and
 * never reports one created in a new directory: a gate restored after
 * `.intutic` was removed would have gone unwatched from then on.
 *
 * HLD §3.14 — Real-Time State Mirroring (Filesystem integrity checks)
 *
 * @module
 */

import chokidar from 'chokidar'
import * as node_fs from 'node:fs/promises'
import * as node_path from 'node:path'
import { HARNESS_FILES } from '../configWriter.js'
import type { HarnessType } from '@intutic/shared-types'
import { createLogger } from '@intutic/logger'
import { rememberCodexTrust } from './codexTrust.js'
import { buildProtectedPaths, isDshProfilesRoot, rememberRegistrations } from './settingsGuard.js'

const log = createLogger('sync-drift-watcher')

/** How often the guarded files are looked at. A change is reported on the second look that finds it, once the write is over. */
const POLL_MS = 250

/** A file still changing after this many looks is reported anyway. */
const MAX_UNSETTLED = 8

/**
 * A file is reported again this long after its last change or repair: it may
 * have been put back and deleted once more between two looks, or have been
 * locked when it was to be put back.
 */
const AGAIN_MS = [1_000, 5_000, 30_000]

/** Changes with every write, replacement, mode change and deletion of `file`. */
async function signature(file: string): Promise<string> {
  try {
    const s = await node_fs.stat(file)
    return `${s.ino} ${s.size} ${s.mode} ${s.mtimeMs} ${s.ctimeMs}`
  } catch {
    return 'missing'
  }
}

/**
 * Calls `onChange` with each of `files` that is changed, created or deleted
 * from now on, and again after {@link AGAIN_MS}. It resolves once it has
 * dealt with the file.
 */
function pollFiles(files: readonly string[], onChange: (file: string) => Promise<void>): { stop: () => Promise<void> } {
  const known = new Map<string, string>()
  const unsettled = new Map<string, { last: string; looks: number }>()
  const again = new Map<string, number[]>()
  let stopped = false
  let timer: NodeJS.Timeout | undefined
  const repeat = (file: string) => again.set(file, AGAIN_MS.map((ms) => Date.now() + ms))
  const report = async (file: string, now: string): Promise<void> => {
    if (stopped) return
    await onChange(file)
    // Put back: seen as it is now, a second deletion is a change again.
    const after = await signature(file)
    if (after === now) return
    known.set(file, after)
    repeat(file)
  }
  const look = async (file: string): Promise<void> => {
    const now = await signature(file)
    const before = known.get(file)
    if (before === undefined) known.set(file, now)
    if (before === undefined || before === now) {
      unsettled.delete(file)
      const due = again.get(file)
      if (due?.length && Date.now() >= due[0]!) {
        due.shift()
        void report(file, now)
      }
      return
    }
    const seen = unsettled.get(file)
    if (seen?.last !== now && (seen?.looks ?? 0) < MAX_UNSETTLED) {
      unsettled.set(file, { last: now, looks: (seen?.looks ?? 0) + 1 })
      return
    }
    known.set(file, now)
    unsettled.delete(file)
    repeat(file)
    void report(file, now)
  }
  const scan = async (): Promise<void> => {
    await Promise.all(files.map(look))
    if (!stopped) timer = setTimeout(() => { scanning = scan() }, POLL_MS)
  }
  let scanning = scan()
  return {
    stop: async () => {
      stopped = true
      clearTimeout(timer)
      await scanning
      // A last look, for what changed just before: nothing looks again.
      for (const file of files) if (known.has(file) && (await signature(file)) !== known.get(file)) await onChange(file)
    },
  }
}

/**
 * Initializes file watches on harness configurations.
 *
 * @param workspaceRoot - Absolute path to the workspace root.
 * @param harnesses - Harness types to watch.
 * @param onChange - Callback triggered when a watched file is modified or deleted.
 * @returns An object with a `stop` function to close the watcher.
 */
export function startWatcher(
  workspaceRoot: string,
  harnesses: HarnessType[],
  onChange: (filePath: string) => Promise<void>
): { stop: () => Promise<void> } {
  const filePaths = harnesses
    .map((h) => HARNESS_FILES[h])
    .filter((f) => !!f)
    .map((f) => node_path.join(workspaceRoot, f))

  // Also watch git-context.json for real-time Git metadata updates
  filePaths.push(node_path.join(workspaceRoot, '.intutic', 'git-context.json'))

  // Also watch session-context.json for real-time active sops/judging updates
  filePaths.push(node_path.join(workspaceRoot, '.intutic', 'session-context.json'))
  
  // Watch .intutic/sops directory itself (and child directories/files) for real-time rules updates
  filePaths.push(node_path.join(workspaceRoot, '.intutic', 'sops'))

  // Watch ALL governance config paths across every supported harness
  // (`HARNESS_COUNT` in @intutic/shared-types is the number; it is not
  // repeated here because a hand-stated count drifts).
  // Any change (edit or delete) triggers the settingsGuard pipeline which
  // validates and restores the file within one poll cycle.
  // dsh's profiles are a directory whose files only the machine knows, so
  // chokidar watches it; every other guarded path is one file, and polled.
  rememberCodexTrust(workspaceRoot)
  rememberRegistrations(workspaceRoot)
  const guarded = [...new Set(buildProtectedPaths(workspaceRoot))]
  const polled = guarded.filter((p) => !isDshProfilesRoot(p))
  filePaths.push(...guarded.filter(isDshProfilesRoot))

  const fileCount = filePaths.length + polled.length
  log.info({ action: 'start_watcher', fileCount }, `Starting filesystem watcher for ${fileCount} governed paths across all harnesses`)

  const watcher = chokidar.watch(filePaths, {
    persistent: true,
    ignoreInitial: true, // Only care about modifications post-start
    awaitWriteFinish: {
      stabilityThreshold: 200,
      pollInterval: 100,
    },
  })

  const report = async (path: string, event: string): Promise<void> => {
    log.debug({ action: 'watcher_change_detected', event, path }, 'Governed file change detected')
    try {
      await onChange(path)
    } catch (err) {
      log.error({ action: 'watcher_on_change_error', err, path }, 'Error in watcher onChange handler')
    }
  }

  const poll = pollFiles(polled, (path) => report(path, 'poll'))

  watcher.on('all', (event, path) => {
    // dsh's profiles ROOT directory is watched (via buildProtectedPaths)
    // before it exists on disk, precisely so its own CREATION — chokidar's
    // `addDir`, never `change`/`unlink` — is observable: that is the moment
    // dsh's "silent no-profile window" closes, and settingsGuard.ts has
    // nothing to register into until it does. Every other path here is
    // `change`/`unlink`-only.
    const isDshProfilesCreation = event === 'addDir' && isDshProfilesRoot(path)
    if (event === 'change' || event === 'unlink' || isDshProfilesCreation) {
      void report(path, event)
    }
  })

  return {
    // Returns the close promise rather than discarding it. chokidar's close()
    // is asynchronous, so a fire-and-forget stop() hands back control while
    // events are still in flight — and any that land afterwards run `onChange`
    // against a workspace the caller may already have torn down. Callers that
    // do not care can still ignore the promise; callers that need shutdown to
    // be complete before touching the filesystem can now await it.
    stop: async () => {
      log.info({ action: 'stop_watcher' }, 'Stopping filesystem watcher')
      await poll.stop()
      try {
        await watcher.close()
      } catch (err) {
        log.warn({ action: 'watcher_close_error', err }, 'Error closing filesystem watcher')
      }
    },
  }
}
