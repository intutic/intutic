/**
 * systemGates.ts — the gates only an administrator can change, as the other
 * commands see them: where they are, what is installed, and going on as the
 * user under `sudo`. installSystemGates.ts puts them there.
 *
 * Imports nothing of Intutic's: what does may read the home directory as it
 * loads, and under `sudo` that is root's until {@link becomeUser} has run.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ownSid } from './windowsTask.js'

/** The account the agents run as, which the administrator installs the gates for. */
export interface GatedUser {
  uid: number
  gid: number
  name: string
  home: string
  /** What Windows knows the account by; the two numbers mean nothing there. */
  sid?: string
}

/** What is installed, as `installed.json` in the folder records it. */
export interface SystemGates {
  workspaceRoot: string
  harnesses: string[]
  user: GatedUser | null
  /** Whether the service that keeps the user's own gates came with them. */
  service: boolean
  /** Each file written outside the folder, by the SHA-256 of what was written. */
  files: Record<string, string>
  /** Each file that others write in too, by the line that was added to it. */
  lines?: Record<string, string>
  /** Each variable of the machine's environment that was set to name one of them. */
  variables?: Record<string, string>
  /** Each folder that was made for them. */
  folders: string[]
}

/** Where the files go, which only a test changes. */
export interface SystemPlace {
  /** Put before every path outside the workspace. */
  prefix: string
  /** The uid that counts as an administrator's, besides root. */
  owner: number
}
export const HERE: SystemPlace = { prefix: '', owner: 0 }

export const MANIFEST = 'installed.json'
/** The part of the workspace and of ~/.intutic the policy is compiled from, kept in the folder. */
export const POLICY_DIR = 'policy'
export const WATCH_SCRIPT = 'watch.mjs'

/** Intutic's folder that only an administrator can write. */
export function systemGatesDir(place: SystemPlace = HERE): string {
  const dir =
    // No space in it: Claude Code before 2.1.139 passes the path of its gate to a shell.
    process.platform === 'darwin' ? '/Library/Intutic/system-gates'
    : process.platform === 'win32' ? path.join(process.env.ProgramData || 'C:\\ProgramData', 'Intutic', 'system-gates')
    : '/opt/intutic/system-gates'
  return place.prefix + dir
}

/** The gates an administrator installed on this machine, or null. */
export function systemGates(place: SystemPlace = HERE): SystemGates | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(systemGatesDir(place), MANIFEST), 'utf-8')) as SystemGates
  } catch {
    return null
  }
}

/** Whether the administrator's service keeps this user's own gates, with the policy it was given. */
export function keptByService(): boolean {
  const installed = systemGates()
  if (!installed?.service || !installed.user) return false
  if (process.platform === 'win32') return installed.user.home.toLowerCase() === os.userInfo().homedir.toLowerCase()
  return installed.user.uid === process.getuid!()
}

/** A command that changes them, as a person types it: Windows asks for the administrator's rights itself. */
export const systemCommand = (command: 'install' | 'uninstall') => `${process.platform === 'win32' ? '' : 'sudo '}intutic gates ${command} --system`

export const SYSTEM_REFUSAL =
  `An administrator installed the gates on this machine, with the policy there was then. Run \`${systemCommand('install')}\` ` +
  `again to use the policy there is now, or \`${systemCommand('uninstall')}\` to remove them.`

// ─── The user ────────────────────────────────────────────────────────────────

/**
 * Goes on with the rights of `user`. The process stays an administrator's to
 * the system, so the user's other programs cannot stop it, and it can go back.
 */
export function dropTo(user: Pick<GatedUser, 'uid' | 'gid' | 'name'>): void {
  // Missing from @types/node 22.
  ;(process as unknown as { initgroups(name: string, gid: number): void }).initgroups(user.name, user.gid)
  process.setegid!(user.gid)
  process.seteuid!(user.uid)
}

/**
 * Under `sudo`, goes on as the user who typed it, whose files the rest of the
 * command reads and writes, and says who that is; {@link asAdministrator} goes
 * back. Throws when this is no administrator, or there is no such user. On
 * Windows it only says who the user is: what needs an administrator there runs
 * apart (`handOver`, installSystemGates.ts).
 */
export function becomeUser(): GatedUser {
  if (process.platform === 'win32') {
    const { uid, gid, username, homedir } = os.userInfo()
    return { uid, gid, name: username, home: homedir, sid: ownSid() }
  }
  if (process.getuid!() !== 0) throw new Error('This needs an administrator: run it again with `sudo`.')
  const [uid, gid, name] = [Number(process.env.SUDO_UID), Number(process.env.SUDO_GID), process.env.SUDO_USER]
  if (!uid || !Number.isInteger(gid) || !name) throw new Error('Run it with `sudo` from the account your agents run as, not as root.')
  dropTo({ uid, gid, name })
  const home = os.userInfo().homedir
  process.env.HOME = home
  return { uid, gid, name, home }
}

/** Runs `run` with the administrator's rights that {@link becomeUser} set aside. */
export async function asAdministrator<T>(run: () => T | Promise<T>): Promise<T> {
  if (process.platform === 'win32' || process.getuid!() !== 0) return run()
  const [uid, gid] = [process.geteuid!(), process.getegid!()]
  process.seteuid!(0)
  process.setegid!(0)
  try {
    return await run()
  } finally {
    process.setegid!(gid)
    process.seteuid!(uid)
  }
}

// ─── Windows ─────────────────────────────────────────────────────────────────

export const sha256 = (content: string) => createHash('sha256').update(content).digest('hex')

/**
 * What the user's own process left for the administrator's to do. Its digest
 * is in the command the administrator agreed to, so that no other program of
 * the user's can put another in its place.
 */
export function readJob(file: string, digest: string) {
  const text = fs.readFileSync(file, 'utf-8')
  if (sha256(text) !== digest) throw new Error(`${file} is not what it was when the command started`)
  const job = JSON.parse(text)
  // Another account's, perhaps, and read as Intutic's modules load.
  process.env.USERPROFILE = process.env.HOME = job.user.home
  return job
}
