import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, type NetworkInterfaceInfo } from 'node:os'
import { createRequire } from 'node:module'
import { delimiter, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { getIntuticDir } from '../config/paths.js'
import { bridgeAddressFrom, dockerBridgeAddress, localProxyBinary, proxyCommand, sandboxBindEnv, sandboxListenEnv, sandboxListenIps } from './proxyBinary.js'

// `ip -4 -o addr show dev docker0`, as it answers on a Linux host whose bridge
// has no container attached. Faked so the tests say the same on every OS.
vi.mock('node:child_process', () => ({
  spawnSync: vi.fn(() => ({
    status: 0,
    stdout: '17: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\\       valid_lft forever preferred_lft forever\n',
  })),
}))

beforeEach(() => {
  vi.mocked(spawnSync).mockClear()
})

const docker0: NetworkInterfaceInfo[] = [
  { address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4', mac: '02:42:00:00:00:00', internal: false, cidr: '172.17.0.1/16' },
]

describe('sandboxBindEnv', () => {
  it('adds the docker0 bridge on Linux, so a sandbox reaches a loopback proxy', () => {
    expect(sandboxBindEnv({}, 'linux', { docker0 })).toEqual({ INTUTIC_PROXY_BIND: '127.0.0.1,172.17.0.1' })
  })

  // Node lists only interfaces that are up and running. docker0 is neither
  // until a container is attached, which is how it is when a proxy starts
  // before its sandbox: the bridge has its address and Node does not show it.
  it('adds the docker0 bridge when Node does not list it, from the kernel', () => {
    expect(sandboxBindEnv({}, 'linux', { lo: [] }, () => '172.17.0.1')).toEqual({ INTUTIC_PROXY_BIND: '127.0.0.1,172.17.0.1' })
  })

  it('adds nothing on Linux without Docker', () => {
    expect(sandboxBindEnv({}, 'linux', { lo: [] }, () => undefined)).toEqual({})
  })

  // A proxy on the bridge answers every container on the host, with the
  // developer's own provider key. `intutic start` runs for hours and may
  // serve no sandbox at all, so it does not go looking for the bridge: only a
  // caller that starts a proxy for a sandbox passes the lookup.
  it('does not ask the kernel unless the caller passes the lookup', () => {
    expect(sandboxBindEnv({}, 'linux', { lo: [] })).toEqual({})
    expect(spawnSync).not.toHaveBeenCalled()

    expect(sandboxBindEnv({}, 'linux', { lo: [] }, dockerBridgeAddress)).toEqual({ INTUTIC_PROXY_BIND: '127.0.0.1,172.17.0.1' })
    expect(spawnSync).toHaveBeenCalledWith('ip', ['-4', '-o', 'addr', 'show', 'dev', 'docker0'], expect.anything())
  })

  it('asks the kernel only when it has to', () => {
    const never = () => {
      throw new Error('asked')
    }
    expect(sandboxBindEnv({}, 'linux', { docker0 }, never)).toEqual({ INTUTIC_PROXY_BIND: '127.0.0.1,172.17.0.1' })
    expect(sandboxBindEnv({}, 'darwin', {}, never)).toEqual({})
    expect(sandboxBindEnv({ INTUTIC_PROXY_BIND: '0.0.0.0' }, 'linux', {}, never)).toEqual({})
  })

  it('adds nothing where Docker Desktop delivers from loopback', () => {
    expect(sandboxBindEnv({}, 'darwin', { docker0 })).toEqual({})
    expect(sandboxBindEnv({}, 'win32', { docker0 })).toEqual({})
  })

  it('leaves a bind the operator set alone', () => {
    expect(sandboxBindEnv({ INTUTIC_PROXY_BIND: '0.0.0.0' }, 'linux', { docker0 })).toEqual({})
  })
})

describe('sandboxListenEnv', () => {
  it('opens a listener for sandboxes on loopback, where Docker Desktop delivers', () => {
    expect(sandboxListenEnv(4123, {}, 'darwin', { docker0 })).toEqual({ INTUTIC_SANDBOX_LISTEN: '127.0.0.1:4123' })
  })

  it('adds the docker0 bridge on Linux when it is up, and leaves the proxy\'s own port on this machine', () => {
    const env = sandboxListenEnv(4123, {}, 'linux', { docker0 })
    expect(env).toEqual({ INTUTIC_SANDBOX_LISTEN: '127.0.0.1:4123,172.17.0.1:4123' })
    expect(env).not.toHaveProperty('INTUTIC_PROXY_BIND')
  })

  it('does not go looking for a bridge Node does not list', () => {
    expect(sandboxListenEnv(4123, {}, 'linux', {})).toEqual({ INTUTIC_SANDBOX_LISTEN: '127.0.0.1:4123' })
    expect(spawnSync).not.toHaveBeenCalled()
  })

  it('follows the addresses the operator opened the proxy on', () => {
    expect(sandboxListenEnv(4123, { INTUTIC_PROXY_BIND: '127.0.0.1, 172.17.0.1' }, 'linux', {})).toEqual({
      INTUTIC_SANDBOX_LISTEN: '127.0.0.1:4123,172.17.0.1:4123',
    })
    // An IPv6 address takes brackets before its port; the bridge is not added on top.
    expect(sandboxListenEnv(4123, { INTUTIC_PROXY_BIND: '::1' }, 'linux', { docker0 })).toEqual({
      INTUTIC_SANDBOX_LISTEN: '[::1]:4123',
    })
  })

  it('names those addresses, for the CLI to ask each one before it picks the port', () => {
    expect(sandboxListenIps({}, 'linux', { docker0 })).toEqual(['127.0.0.1', '172.17.0.1'])
    expect(sandboxListenIps({ INTUTIC_PROXY_BIND: '::1' }, 'linux', { docker0 })).toEqual(['::1'])
  })

  it('leaves a listener the operator set alone', () => {
    expect(sandboxListenEnv(4123, { INTUTIC_SANDBOX_LISTEN: '127.0.0.1:9' }, 'linux', { docker0 })).toEqual({})
  })

  // Node leaves out an interface that is not running, and docker0 is not
  // running until a container is attached. Without the kernel's answer the
  // port was on the bridge only if a container happened to be running as the
  // proxy started.
  it('takes the bridge from the kernel when Node does not list it', () => {
    const kernel = () => '172.17.0.1'
    expect(sandboxListenIps({}, 'linux', { lo: [] }, kernel)).toEqual(['127.0.0.1', '172.17.0.1'])
    expect(sandboxListenEnv(4123, {}, 'linux', { lo: [] }, kernel)).toEqual({
      INTUTIC_SANDBOX_LISTEN: '127.0.0.1:4123,172.17.0.1:4123',
    })
    expect(sandboxListenIps({}, 'linux', { lo: [] }, () => undefined)).toEqual(['127.0.0.1'])
  })

  it('does not ask the kernel off Linux, or when the operator chose the addresses', () => {
    const never = () => {
      throw new Error('asked the kernel')
    }
    expect(sandboxListenIps({}, 'darwin', {}, never)).toEqual(['127.0.0.1'])
    expect(sandboxListenIps({ INTUTIC_PROXY_BIND: '::1' }, 'linux', {}, never)).toEqual(['::1'])
    expect(sandboxListenIps({}, 'linux', { docker0 }, never)).toEqual(['127.0.0.1', '172.17.0.1'])
  })
})

describe('bridgeAddressFrom', () => {
  it('reads the address from `ip -4 -o addr show dev docker0`', () => {
    // As printed on a host whose bridge has no container attached.
    const out = '17: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\\       valid_lft forever preferred_lft forever\n'
    expect(bridgeAddressFrom(out)).toBe('172.17.0.1')
  })

  it('is undefined when there is no such interface or no IPv4 address', () => {
    expect(bridgeAddressFrom('')).toBeUndefined()
    expect(bridgeAddressFrom('Device "docker0" does not exist.\n')).toBeUndefined()
    expect(bridgeAddressFrom('17: docker0    inet6 fe80::42:acff:fe11:1/64 scope link\n')).toBeUndefined()
  })
})

describe('proxyCommand', () => {
  const { version } = createRequire(import.meta.url)('../../package.json') as { version: string }
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'intutic-proxy-command-'))
    vi.stubEnv('HOME', join(dir, 'home'))
    vi.stubEnv('USERPROFILE', join(dir, 'home'))
    vi.stubEnv('APPDATA', join(dir, 'home'))
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  })

  // npm installs the launcher on Windows as intutic-proxy.cmd, which spawn() neither finds nor
  // starts without a shell: `intutic start` said the proxy was not installed when it was.
  it('starts npm\'s .cmd launcher on Windows through a shell, by its quoted path', () => {
    const npm = join(dir, 'with space')
    mkdirSync(npm)
    writeFileSync(join(npm, 'intutic-proxy.cmd'), '')
    const env = { PATH: ['', join(dir, 'empty'), npm].join(delimiter) }
    expect(proxyCommand('win32', env)).toEqual({ command: `"${join(npm, 'intutic-proxy.cmd')}"`, shell: true })
    expect(proxyCommand('linux', env)).toEqual({ command: 'intutic-proxy', shell: false })
  })

  it('leaves the lookup to spawn() when there is no .cmd launcher, so a missing proxy is still ENOENT', () => {
    expect(proxyCommand('win32', { PATH: dir })).toEqual({ command: 'intutic-proxy', shell: false })
    expect(proxyCommand('win32', {})).toEqual({ command: 'intutic-proxy', shell: false })
  })

  it('prefers the pinned binary, without a shell', () => {
    expect(localProxyBinary()).toBeNull()
    const bin = join(getIntuticDir(), 'bin')
    mkdirSync(bin, { recursive: true })
    const ext = process.platform === 'win32' ? '.exe' : ''
    writeFileSync(join(bin, `intutic-proxy-${version}${ext}`), '')
    writeFileSync(join(dir, 'intutic-proxy.cmd'), '')
    expect(proxyCommand('win32', { PATH: dir })).toEqual({ command: localProxyBinary(), shell: false })
    expect(localProxyBinary()).toContain(version)
  })
})
