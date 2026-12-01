import { describe, it, expect } from 'vitest'
import type { NetworkInterfaceInfo } from 'node:os'
import { bridgeAddressFrom, sandboxBindEnv } from './proxyBinary.js'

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
