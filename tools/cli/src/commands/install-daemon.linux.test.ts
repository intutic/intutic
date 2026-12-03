import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'

// Nothing is written and no service manager is called: each test reads the
// commands the installer would have run.
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFileSync: vi.fn(() => ''),
}))
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  mkdir: vi.fn(),
  writeFile: vi.fn(),
}))

const { installDaemon, installMcpDaemon } = await import('./install-daemon.js')

const opts = {
  workspaceId: 'wk_test',
  apiKey: 'vk_test',
  binaryPath: '/usr/local/bin/intutic',
  controlPlaneUrl: 'https://api.intutic.ai',
}

/** The `systemctl` calls made, in order, as their arguments. */
const systemctl = () =>
  vi
    .mocked(execFileSync)
    .mock.calls.filter(([program]) => program === 'systemctl')
    .map(([, args]) => args)

describe('installing a service on Linux', () => {
  const platform = process.platform

  beforeEach(() => {
    vi.mocked(execFileSync).mockClear()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true })
    vi.restoreAllMocks()
  })

  // `enable --now` starts a unit that is stopped and leaves a running one on
  // the unit file it was started from. Installing again, with a new key or
  // workspace, then changed nothing until the next restart.
  it('restarts the sync daemon, so installing again takes effect', async () => {
    await installDaemon(opts)
    expect(systemctl()).toEqual([
      ['--user', 'daemon-reload'],
      ['--user', 'enable', 'intutic-sync-daemon.service'],
      ['--user', 'restart', 'intutic-sync-daemon.service'],
    ])
  })

  it('restarts the MCP daemon, so installing again takes effect', async () => {
    await installMcpDaemon(opts)
    expect(systemctl()).toEqual([
      ['--user', 'daemon-reload'],
      ['--user', 'enable', 'intutic-mcp-daemon.service'],
      ['--user', 'restart', 'intutic-mcp-daemon.service'],
    ])
  })
})
