import { describe, it, expect, afterEach } from 'vitest'
import * as net from 'node:net'
import { networkInterfaces } from 'node:os'
import { localProxyPort, localProxyProbeBase, sandboxListenPort, upstreamUrls } from './localProxy.js'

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

  // macOS lets a second program listen on 127.0.0.1 of a port another holds on
  // every interface, and then hands it the first one's loopback connections.
  // Only a Mac proves the check here: Linux refuses that second listen, so
  // this passes there with the check taken out.
  it('is not a port another program holds on every interface', async () => {
    const taken = net.createServer()
    await new Promise<void>((resolve) => taken.listen(0, '0.0.0.0', resolve))
    const next = (taken.address() as net.AddressInfo).port
    try {
      expect(await sandboxListenPort(next - 1)).not.toBe(next)
    } finally {
      await new Promise((resolve) => taken.close(resolve))
    }
  })

  // The docs put a LiteLLM gateway on 4001. Started after the proxy, it would
  // find its port gone, or on macOS share it and lose its loopback traffic.
  it('is not the port the proxy\'s upstream is on, running yet or not', async () => {
    const pair = net.createServer()
    await new Promise<void>((resolve) => pair.listen(0, '127.0.0.1', resolve))
    const next = (pair.address() as net.AddressInfo).port
    await new Promise((resolve) => pair.close(resolve))
    expect(await sandboxListenPort(next - 1, [`http://localhost:${next}`])).not.toBe(next)
    expect(await sandboxListenPort(next - 1, ['https://api.anthropic.com'])).toBe(next)
    expect(await sandboxListenPort(next - 1, ['not a url', undefined])).toBe(next)
    // A gateway named for one provider wins over UPSTREAM_URL in the proxy.
    expect(await sandboxListenPort(next - 1, ['https://api.anthropic.com', `http://localhost:${next}`])).not.toBe(next)
  })

  // The listener goes on every address the proxy was opened on, and the proxy
  // stops when something answers on any of them. Asking 127.0.0.1 alone had
  // the CLI pick the same taken port on every start.
  const ipv6Loopback = Object.values(networkInterfaces()).some((addrs) => addrs?.some((a) => a.address === '::1'))
  it.skipIf(!ipv6Loopback)('is not a port taken on another address the listener goes on', async () => {
    const taken = net.createServer()
    await new Promise<void>((resolve) => taken.listen(0, '::1', resolve))
    const next = (taken.address() as net.AddressInfo).port
    try {
      expect(await sandboxListenPort(next - 1, [], ['::1'])).not.toBe(next)
    } finally {
      await new Promise((resolve) => taken.close(resolve))
    }
  })

  it('does not run past the last port', async () => {
    expect(await sandboxListenPort(65535)).toBeLessThan(65536)
  })
})

describe('upstreamUrls', () => {
  it('is UPSTREAM_URL and every per-provider one that is set', () => {
    expect(
      upstreamUrls({ UPSTREAM_URL: 'http://a:1', OPENAI_UPSTREAM_URL: 'http://b:2', ANTHROPIC_UPSTREAM_URL: '', PORT: '3' }),
    ).toEqual(['http://a:1', 'http://b:2'])
  })
})
