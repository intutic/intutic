/**
 * placeholders.ts — a settings file that is not there can be neither mounted
 * read-only nor locked, and making it can switch a gate off as well as changing
 * it can. So the sandbox and `--lock-gates` first put an empty one in its
 * place, and take it away again when the agent has ended.
 *
 * @module
 */

import { access, mkdir, readFile, realpath, rmdir, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { hookSwitches } from '@intutic/sync-daemon'

const exists = (file: string) => access(file).then(() => true, () => false)

/** Whether nothing between `base` and `file` is a link, as far as the path is there. */
async function withoutLinks(file: string, base: string): Promise<boolean> {
  let dir = dirname(file)
  while (!(await exists(dir)) && dir.length > base.length) dir = dirname(dir)
  return (await realpath(dir)) === join(await realpath(base), relative(base, dir))
}

/**
 * The settings files that are not there and would switch off a gate that is:
 * those in the project, and with `home` those of the person whose folder is
 * there already.
 */
export async function missingSwitches(root: string, home = false): Promise<string[]> {
  const missing: string[] = []
  for (const { file, gate } of hookSwitches(root)) {
    const inside = file.startsWith(root + sep)
    if (!inside && !(home && (await exists(dirname(file))))) continue
    if (!(await exists(gate)) || (await exists(file))) continue
    if (await withoutLinks(file, inside ? root : homedir())) missing.push(file)
  }
  return missing
}

/** Docker Desktop holds a folder it had mounted for some 50 ms after the container is gone. */
async function removeFolder(dir: string): Promise<void> {
  for (let tries = 20; ; tries--) {
    try {
      return await rmdir(dir)
    } catch (err) {
      if (tries === 0 || !['EACCES', 'EBUSY'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err
      await sleep(100)
    }
  }
}

/**
 * Puts a file that says nothing in each place that has none: `text`, or an
 * empty document of its kind. With `text` null, only the folder for it. The
 * function it returns takes away what is still as it was made.
 *
 * shortcut: two agents in one project share the first one's files, and lose
 * them when it ends; count the holders if that is run often.
 */
export async function holdPlaces(files: readonly string[], text?: string | null): Promise<() => Promise<void>> {
  const undo: (() => Promise<void>)[] = []
  const release = async (): Promise<void> => {
    for (const step of undo) await step().catch(() => undefined)
  }
  for (const file of files) {
    try {
      // Windows: Node returns the path with `\\?\` before it.
      const made = (await mkdir(dirname(file), { recursive: true }))?.replace(/^\\\\\?\\/, '')
      if (made) {
        undo.unshift(async () => {
          for (let dir = dirname(file); dir.length >= made.length; dir = dirname(dir)) await removeFolder(dir)
        })
      }
      if (text === null) continue
      const own = text ?? (file.endsWith('.toml') ? '' : '{}\n')
      await writeFile(file, own, { flag: 'wx' })
      undo.unshift(async () => {
        if ((await readFile(file, 'utf8')) === own) await unlink(file)
      })
    } catch (err) {
      // There by now; or a place where the agent, too, can make nothing.
      if (['EEXIST', 'EACCES', 'EPERM', 'EROFS'].includes((err as NodeJS.ErrnoException).code ?? '')) continue
      await release()
      throw err
    }
  }
  return release
}
