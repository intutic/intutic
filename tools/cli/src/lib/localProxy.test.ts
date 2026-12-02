import { describe, it, expect, afterEach } from 'vitest'
import * as net from 'node:net'
import { localProxyPort, localProxyProbeBase, sandboxListenPort } from './localProxy.js'

describe('localProxyPort', () => {
  const saved = process.env.INTUTIC_PROXY_URL
  const savedPort = process.env.PORT

  afterEach(() => {
    if (saved === undefined) delete process.env.INTUTIC_PROXY_URL
    else process.env.INTUTIC_PROXY_URL = saved
    if (savedPort === undefined) delete process.env.PORT
    else process.env.PORT = savedPort
  })

  it('is 4000 with nothing set, and ignores the shell PORT', () => {
    delete process.env.INTUTIC_PROXY_URL
    process.env.PORT = '3000'
    expect(localProxyPort()).toBe(4000)
    expect(localProxyProbeBase()).toBe('http://127.0.0.1:4000')
  })

  it('follows INTUTIC_PROXY_URL', () => {
    process.env.INTUTIC_PROXY_URL = 'http://localhost:8080'
    expect(localProxyPort()).toBe(8080)
    expect(localProxyProbeBase()).toBe('http://127.0.0.1:8080')
  })

  it('treats an empty or portless value as the default', () => {
    process.env.INTUTIC_PROXY_URL = ''
    expect(localProxyPort()).toBe(4000)
    process.env.INTUTIC_PROXY_URL = 'http://proxy.internal.example'
    expect(localProxyPort()).toBe(4000)
  })
})

describe('sandboxListenPort', () => {
  it('is the port after the proxy\'s own, so it is the same after a restart', async () => {
    // A port whose neighbour is free too: taken together, then let go.
    const pair = net.createServer()
    await new Promise<void>((resolve) => pair.listen(0, '127.0.0.1', resolve))
    const next = (pair.address() as net.AddressInfo).port
    await new Promise((resolve) => pair.close(resolve))
    expect(await sandboxListenPort(next - 1)).toBe(next)
    expect(await sandboxListenPort(next - 1)).toBe(next)
  })

  it('is some other free port when that one is taken', async () => {
    const taken = net.createServer()
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve))
    const next = (taken.address() as net.AddressInfo).port
    try {
      const port = await sandboxListenPort(next - 1)
      expect(port).not.toBe(next)
      expect(port).toBeGreaterThan(0)
    } finally {
      await new Promise((resolve) => taken.close(resolve))
    }
  })

  it('does not run past the last port', async () => {
    expect(await sandboxListenPort(65535)).toBeLessThan(65536)
  })
})
