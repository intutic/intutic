/**
 * Where the local proxy listens, for every command that talks to it.
 *
 * One source: `INTUTIC_PROXY_URL` (default `http://localhost:4000`), the
 * variable `intutic exec` already points agents at. `connect` used to take its
 * port from `PORT` while `budget` and `doctor` hardcoded 4000, so moving the
 * proxy left them probing a port nothing listened on. `PORT` is not read: in a
 * developer's shell it usually belongs to some other server.
 *
 * @module
 */

import * as net from 'node:net'

const DEFAULT_PROXY_PORT = 4000

/** The local proxy's port, from `INTUTIC_PROXY_URL` (an empty value means unset). */
export function localProxyPort(): number {
  const raw = process.env.INTUTIC_PROXY_URL
  if (!raw) return DEFAULT_PROXY_PORT
  try {
    const port = Number(new URL(raw).port)
    return port > 0 ? port : DEFAULT_PROXY_PORT
  } catch {
    return DEFAULT_PROXY_PORT
  }
}

/**
 * `http://127.0.0.1:<port>`: the loopback address, not `localhost`, so a probe
 * cannot resolve to `::1` while the proxy listens on IPv4 only.
 */
export function localProxyProbeBase(): string {
  return `http://127.0.0.1:${localProxyPort()}`
}

/** Whether anything accepts a connection on `port` of `host`, an address of this machine. */
export function answers(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host })
    const done = (answered: boolean) => {
      socket.destroy()
      resolve(answered)
    }
    socket.setTimeout(500, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

/**
 * Listens on `port` (0: any) for a moment. The port it got, or null when it
 * is taken. A named port is asked for a connection first, on each of `hosts`:
 * macOS lets this listen on 127.0.0.1 of a port another program holds on
 * every interface, and whoever listened there next would get that program's
 * loopback connections.
 */
async function tryPort(port: number, hosts: string[] = ['127.0.0.1']): Promise<number | null> {
  if (port !== 0 && (await Promise.all(hosts.map((host) => answers(port, host)))).includes(true)) return null
  return new Promise((resolve) => {
    const server = net.createServer()
    server.unref()
    server.on('error', () => resolve(null))
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address()
      const got = typeof addr === 'object' && addr ? addr.port : 0
      server.close(() => resolve(got || null))
    })
  })
}

/** A port nothing on this machine listens on right now. */
export async function freePort(): Promise<number> {
  const port = await tryPort(0)
  if (port === null) throw new Error('no free port')
  return port
}

/**
 * The port for the proxy's sandbox listener: the one after the proxy's own
 * (`mainPort`), so a sandbox that outlives a restart of the proxy finds it
 * again and no other program gets the port in between. Any free port when
 * that one is taken, or is where one of the proxy's upstreams is: a gateway
 * started after the proxy would find its port gone, or on macOS share it and
 * have the proxy's calls to it land back on the proxy.
 *
 * `hosts` are the addresses the listener will go on. The proxy stops when
 * something answers on any of them, so each one is asked, not loopback alone.
 */
export async function sandboxListenPort(
  mainPort: number,
  upstreams: Array<string | undefined> = [],
  hosts: string[] = ['127.0.0.1'],
): Promise<number> {
  const next = mainPort + 1
  const upstream = upstreams.some((url) => url && URL.canParse(url) && new URL(url).port === String(next))
  return (next < 65536 && !upstream ? await tryPort(next, hosts) : null) ?? freePort()
}

/**
 * Every upstream `env` names for the proxy: `UPSTREAM_URL`, and the ones for a
 * single provider (`OPENAI_UPSTREAM_URL` and the like), which win over it.
 */
export function upstreamUrls(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(env).flatMap(([name, url]) => (name.endsWith('UPSTREAM_URL') && url ? [url] : []))
}
