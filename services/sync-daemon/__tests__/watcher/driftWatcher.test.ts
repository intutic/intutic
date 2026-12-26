/**
 * driftWatcher.test.ts — Unit tests for real-time file watcher.
 *
 * Verifies that the filesystem watcher correctly detects mutations and deletions
 * of governed files and invokes the change callback.
 *
 * @module
 */

import { describe, it, expect } from 'vitest'
import * as node_fs from 'node:fs/promises'
import * as node_path from 'node:path'
import * as node_os from 'node:os'
import { startWatcher } from '../../src/watcher/driftWatcher.js'
import { HarnessType } from '@intutic/shared-types'

describe('Drift Filesystem Watcher', () => {
  it('correctly detects modifications and deletions on watched files', async () => {
    // 1. Setup a temporary workspace directory
    const tempDir = await node_fs.mkdtemp(node_path.join(node_os.tmpdir(), 'intutic-watch-test-'))
    const cursorRulesPath = node_path.join(tempDir, '.cursor', 'rules', 'intutic-governance.mdc')
    await node_fs.mkdir(node_path.dirname(cursorRulesPath), { recursive: true })

    // Write initial mock file
    await node_fs.writeFile(cursorRulesPath, 'governance: initial rules', 'utf-8')

    const changedFiles: string[] = []
    const onChange = async (filePath: string) => {
      changedFiles.push(filePath)
    }

    // 2. Start watcher on CURSOR harness file
    const watcher = startWatcher(tempDir, [HarnessType.CURSOR], onChange)

    // Wait for chokidar ready
    await new Promise((resolve) => setTimeout(resolve, 300))

    // 3. Mutate file
    await node_fs.writeFile(cursorRulesPath, 'governance: drifted rules', 'utf-8')

    // Wait for write finish stability threshold
    await new Promise((resolve) => setTimeout(resolve, 500))

    expect(changedFiles.length).toBeGreaterThanOrEqual(1)
    // Use .some() because the watcher also watches ~/.claude/settings.json
    // (privilege escalation guard), which may fire before the rules file if
    // the global settings file already exists and gets a spurious event.
    expect(changedFiles.some((f) => f.includes('intutic-governance.mdc'))).toBe(true)

    // 4. Test delete / unlink detection
    changedFiles.length = 0 // clear
    await node_fs.unlink(cursorRulesPath)

    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(changedFiles.length).toBeGreaterThanOrEqual(1)
    expect(changedFiles.some((f) => f.includes('intutic-governance.mdc'))).toBe(true)

    // Cleanup. Await the watcher's shutdown BEFORE removing the directory:
    // rm fires unlink events on every watched file, and if chokidar is still
    // open those invoke the change callback against a path that no longer
    // exists. In this suite that surfaced as an unhandled ENOENT from the
    // callback's appendFile, failing the run intermittently on CI.
    await watcher.stop()
    await node_fs.rm(tempDir, { recursive: true, force: true })
  })

  it('reacts to a guarded file that is new, and goes on watching one whose directory was removed and made again', async () => {
    const tempDir = await node_fs.realpath(await node_fs.mkdtemp(node_path.join(node_os.tmpdir(), 'intutic-watch-new-')))
    const local = node_path.join(tempDir, '.claude', 'settings.local.json')
    const gate = node_path.join(tempDir, '.intutic', 'hooks', 'claude-code-check.js')
    await node_fs.mkdir(node_path.dirname(gate), { recursive: true })
    await node_fs.writeFile(gate, 'gate')
    // Each report with what the file held, since a file is reported again a little later.
    const seen: string[] = []
    const watcher = startWatcher(tempDir, [], async (file) => {
      seen.push(`${file} ${await node_fs.readFile(file, 'utf-8').catch(() => 'missing')}`)
    })
    const reported = async (file: string, content: string) => {
      for (let i = 0; i < 50 && !seen.includes(`${file} ${content}`); i++) await new Promise((r) => setTimeout(r, 100))
      expect(seen).toContain(`${file} ${content}`)
      seen.length = 0
    }
    try {
      await new Promise((r) => setTimeout(r, 500))
      await node_fs.mkdir(node_path.dirname(local), { recursive: true })
      await node_fs.writeFile(local, '{}')
      await reported(local, '{}')
      for (const round of ['first', 'second', 'third']) {
        await node_fs.rm(node_path.join(tempDir, '.intutic'), { recursive: true, force: true })
        await reported(gate, 'missing')
        await node_fs.mkdir(node_path.dirname(gate), { recursive: true })
        await node_fs.writeFile(gate, `gate ${round}`)
        await reported(gate, `gate ${round}`)
        await node_fs.writeFile(gate, `edited ${round}`)
        await reported(gate, `edited ${round}`)
      }
    } finally {
      await watcher.stop()
      await node_fs.rm(tempDir, { recursive: true, force: true })
    }
  }, 60_000)

  it('looks again after a report, so a file put back and deleted again in between is never missed', async () => {
    const tempDir = await node_fs.realpath(await node_fs.mkdtemp(node_path.join(node_os.tmpdir(), 'intutic-watch-again-')))
    const gate = node_path.join(tempDir, '.intutic', 'hooks', 'claude-code-check.js')
    await node_fs.mkdir(node_path.dirname(gate), { recursive: true })
    await node_fs.writeFile(gate, 'gate')
    let restores = 0
    const watcher = startWatcher(tempDir, [], async (file) => {
      if (file !== gate || (await node_fs.stat(gate).catch(() => null))) return
      restores++
      await node_fs.writeFile(gate, 'gate')
      // Whatever deleted it does so again: once before the restore is even
      // reported done, then five times right after.
      if (restores === 1) await node_fs.rm(gate)
      else if (restores < 7) setTimeout(() => void node_fs.rm(gate), 20)
    })
    try {
      await new Promise((r) => setTimeout(r, 500))
      await node_fs.rm(gate)
      for (let i = 0; i < 150 && restores < 7; i++) await new Promise((r) => setTimeout(r, 100))
      expect(await node_fs.readFile(gate, 'utf-8').catch(() => 'missing')).toBe('gate')
    } finally {
      await watcher.stop()
      await node_fs.rm(tempDir, { recursive: true, force: true })
    }
  }, 30_000)

  it('reacts to the dsh profiles ROOT directory being CREATED — addDir, not just change/unlink', async () => {
    const dshHome = await node_fs.mkdtemp(node_path.join(node_os.tmpdir(), 'intutic-dsh-watch-'))
    const workspaceRoot = await node_fs.mkdtemp(node_path.join(node_os.tmpdir(), 'intutic-dsh-watch-ws-'))
    const prevDshHomeEnv = process.env.DSH_HOME
    process.env.DSH_HOME = dshHome

    try {
      const changedPaths: string[] = []
      const onChange = async (filePath: string) => {
        changedPaths.push(filePath)
      }

      // No harnesses need to be passed for dsh — buildProtectedPaths (used
      // internally by startWatcher) always includes $DSH_HOME/profiles,
      // resolved from $DSH_HOME at call time, regardless of the `harnesses`
      // argument.
      const watcher = startWatcher(workspaceRoot, [], onChange)
      await new Promise((resolve) => setTimeout(resolve, 300))

      // Every other assertion in this suite mutates a file that already
      // exists; this one creates the directory chokidar was watching before
      // it existed at all — the exact case that used to go unnoticed,
      // because the only events this watcher forwarded were `change` and
      // `unlink`, and a brand-new directory fires neither.
      await node_fs.mkdir(node_path.join(dshHome, 'profiles'), { recursive: true })
      await new Promise((resolve) => setTimeout(resolve, 500))

      expect(changedPaths.some((p) => p === node_path.join(dshHome, 'profiles'))).toBe(true)

      await watcher.stop()
    } finally {
      if (prevDshHomeEnv === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHomeEnv
      await node_fs.rm(dshHome, { recursive: true, force: true })
      await node_fs.rm(workspaceRoot, { recursive: true, force: true })
    }
  })

  it('onDriftDetected fires within 1s and appends a config_tamper event to the JSONL log', async () => {
    // 1. Setup temporary workspace and events log path
    const tempDir = await node_fs.mkdtemp(node_path.join(node_os.tmpdir(), 'intutic-tamper-test-'))
    const cursorRulesPath = node_path.join(tempDir, '.cursor', 'rules', 'intutic-governance.mdc')
    await node_fs.mkdir(node_path.dirname(cursorRulesPath), { recursive: true })
    const testEventsLog = node_path.join(tempDir, '.intutic', 'events', 'hook-events.jsonl')
    await node_fs.mkdir(node_path.dirname(testEventsLog), { recursive: true })
    // Pre-create the log. Only the directory existed before, so any path where
    // the callback's appendFile had not yet landed turned the later readFile
    // into an ENOENT crash rather than a legible assertion failure. The
    // assertions below already ignore empty lines, so an empty file changes
    // nothing about what is being tested — it just makes the failure mode
    // "expected >= 1 events, got 0" instead of a stack trace.
    await node_fs.writeFile(testEventsLog, '', 'utf-8')

    // Write initial mock file
    await node_fs.writeFile(cursorRulesPath, 'governance: initial rules', 'utf-8')

    let callbackFired = false
    const startTime = Date.now()

    const onDriftDetected = async (changedPath: string) => {
      callbackFired = true
      // Append config_tamper event to the temp log file
      const tamperEntry = JSON.stringify({
        event: 'config_tamper',
        toolName: 'config_file',
        reason: 'Harness config file modified outside sync-daemon',
        workspaceId: 'ws-test-123',
        filePath: changedPath,
        timestamp: new Date().toISOString(),
        incidentId: 'test-tamper-id',
      }) + '\n'
      await node_fs.appendFile(testEventsLog, tamperEntry, 'utf-8')
    }

    // 2. Start watcher on CURSOR harness
    const watcher = startWatcher(tempDir, [HarnessType.CURSOR], onDriftDetected)

    // Wait for chokidar to initialize
    await new Promise((resolve) => setTimeout(resolve, 300))

    // 3. Mutate file to trigger watch event
    await node_fs.writeFile(cursorRulesPath, 'governance: modified rules', 'utf-8')

    // Wait up to 1 second for the event
    await new Promise((resolve) => {
      const interval = setInterval(() => {
        if (callbackFired || Date.now() - startTime > 1000) {
          clearInterval(interval)
          resolve(null)
        }
      }, 50)
    })

    const duration = Date.now() - startTime
    expect(callbackFired).toBe(true)
    expect(duration).toBeLessThan(1000) // Fires within 1s

    // 4. Verify config_tamper event was written to JSONL
    const content = await node_fs.readFile(testEventsLog, 'utf-8')
    const lines = content.trim().split('\n').filter(Boolean)
    expect(lines.length).toBeGreaterThanOrEqual(1)

    const events = lines.map(l => JSON.parse(l))
    const event = events.find(e => e.filePath === cursorRulesPath)
    expect(event).toBeDefined()
    expect(event).toHaveProperty('event', 'config_tamper')
    expect(event).toHaveProperty('toolName', 'config_file')
    expect(event).toHaveProperty('workspaceId', 'ws-test-123')

    // Cleanup. Await the watcher's shutdown BEFORE removing the directory:
    // rm fires unlink events on every watched file, and if chokidar is still
    // open those invoke the change callback against a path that no longer
    // exists. In this suite that surfaced as an unhandled ENOENT from the
    // callback's appendFile, failing the run intermittently on CI.
    await watcher.stop()
    await node_fs.rm(tempDir, { recursive: true, force: true })
  })

  it('still reports a change made just before it stops', async () => {
    const dir = await node_fs.mkdtemp(node_path.join(node_os.tmpdir(), 'intutic-watch-stop-'))
    const gate = node_path.join(dir, '.intutic', 'hooks', 'claude-code-check.js')
    await node_fs.mkdir(node_path.dirname(gate), { recursive: true })
    await node_fs.writeFile(gate, 'gate')
    const seen: string[] = []
    const watcher = startWatcher(dir, [], async (file) => { seen.push(file) })
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(seen).not.toContain(gate)
    await node_fs.writeFile(gate, 'changed')
    await watcher.stop()
    expect(seen).toContain(gate)
    await node_fs.rm(dir, { recursive: true, force: true })
  })
})
