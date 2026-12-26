import * as net from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** One container the fake Docker below knows. */
interface Container {
  running: boolean
  hostIp: string
  data: string
  /** What `docker inspect` says besides the port. */
  image?: string
  mounts?: unknown[]
  restart?: string
}

const docker = vi.hoisted(() => ({
  containers: new Map<string, unknown>(),
  calls: [] as string[][],
  /** A subcommand that fails, and on which container. */
  fails: '' as string,
  servers: new Map<string, { close(): void }>(),
}))
const containers = docker.containers as Map<string, Container>

let port = 0

/** The port is taken as Docker takes it: while a container that publishes it runs. */
function setRunning(name: string, on: boolean): void {
  containers.get(name)!.running = on
  docker.servers.get(name)?.close()
  docker.servers.delete(name)
  if (on) docker.servers.set(name, net.createServer((s) => s.end()).listen(port, '127.0.0.1'))
}

function fakeDocker(args: string[], input?: Buffer): string | Buffer {
  docker.calls.push(args)
  const [cmd] = args
  const last = args.at(-1)!
  const no = (why: string): never => { throw new Error(why) }
  if (docker.fails === `${cmd} ${last}` || docker.fails === cmd) no(`${cmd} failed`)
  const known = (name: string): Container => containers.get(name) ?? no(`No such container: ${name}`)
  switch (cmd) {
    case 'info': return ''
    case 'ps': return containers.has('intutic-valkey') ? 'intutic-valkey\n' : ''
    case 'inspect': {
      const c = known(last)
      return JSON.stringify([{
        Config: { Image: c.image ?? 'valkey/valkey:8-alpine', Cmd: ['valkey-server'] },
        HostConfig: { PortBindings: { '6379/tcp': [{ HostIp: c.hostIp, HostPort: String(port) }] }, RestartPolicy: { Name: c.restart ?? 'no' } },
        Mounts: c.mounts ?? [],
        NetworkSettings: { Networks: { bridge: {} } },
      }])
    }
    case 'run':
    case 'create': {
      const name = args[args.indexOf('--name') + 1]!
      if (containers.has(name)) no(`${name} is in use`)
      const published = args[args.indexOf('-p') + 1]!.split(':')
      containers.set(name, { running: false, hostIp: published.length === 3 ? published[0]! : '', data: '' })
      if (cmd === 'run') setRunning(name, true)
      return 'id'
    }
    case 'start': known(last); setRunning(last, true); return last
    case 'stop': known(last); setRunning(last, false); return last
    case 'cp': {
      if (args.at(-1) === '-') return Buffer.from(known(args.at(-2)!.split(':')[0]!).data)
      known(last.split(':')[0]!).data = String(input)
      return ''
    }
    case 'exec': return known(args[1]!).running ? 'PONG\n' : no('not running')
    case 'rm': known(last); setRunning(last, false); containers.delete(last); return last
    case 'rename': containers.set(last, known(args[1]!)); containers.delete(args[1]!); docker.servers.set(last, docker.servers.get(args[1]!)!); docker.servers.delete(args[1]!); return ''
    default: return no(`unexpected: docker ${args.join(' ')}`)
  }
}

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execSync: (line: string) => {
    if (/^(which|where) docker$/.test(line)) return ''
    if (line.startsWith('docker ')) return fakeDocker(line.split(' ').slice(1))
    throw new Error(`not here: ${line}`)
  },
  execFileSync: (file: string, args: string[], opts?: { input?: Buffer }) => {
    if (file !== 'docker') throw new Error(`not here: ${file}`)
    return fakeDocker(args, opts?.input)
  },
}))

const { closeValkeyToNetwork, ensureValkey, valkeyRemediation } = await import('./ensureValkey.js')

beforeEach(async () => {
  const s = net.createServer().listen(0, '127.0.0.1')
  await new Promise((r) => s.once('listening', r))
  port = (s.address() as net.AddressInfo).port
  await new Promise((r) => s.close(r))
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  for (const s of docker.servers.values()) s.close()
  docker.servers.clear()
  containers.clear()
  docker.calls.length = 0
  docker.fails = ''
  vi.restoreAllMocks()
})

const add = (c: Partial<Container>): void => {
  containers.set('intutic-valkey', { running: false, hostIp: '', data: 'kept', ...c })
  if (c.running) setRunning('intutic-valkey', true)
}

describe('ensureValkey', () => {
  it('starts a container only this machine can reach', async () => {
    expect(await ensureValkey(port)).toEqual({ running: true, via: 'docker' })
    expect(containers.get('intutic-valkey')).toMatchObject({ running: true, hostIp: '127.0.0.1' })
  })

  it('gives the same command to someone who starts one by hand', () => {
    expect(valkeyRemediation(6379)).toContain('-p 127.0.0.1:6379:6379 ')
    expect(valkeyRemediation(6379)).not.toMatch(/-p 6379/)
  })

  it.each([
    ['running', true, ''],
    ['stopped', false, ''],
    ['running, on IPv6 too', true, '::'],
  ])('replaces one the network can reach, with its data: %s', async (_name, running, hostIp) => {
    add({ running, hostIp })
    expect((await ensureValkey(port)).running).toBe(true)
    expect(containers.get('intutic-valkey')).toMatchObject({ running: true, hostIp: '127.0.0.1', data: 'kept' })
    expect([...containers.keys()]).toEqual(['intutic-valkey'])
  })

  it('leaves one that is closed already alone', async () => {
    add({ running: true, hostIp: '127.0.0.1' })
    expect(await ensureValkey(port)).toEqual({ running: true, via: 'existing' })
    expect(docker.calls.map((c) => c[0])).toEqual(['inspect'])
  })
})

describe('closeValkeyToNetwork', () => {
  it.each([
    ['another image', { image: 'redis:7' }],
    ['its data in a volume', { mounts: [{ Type: 'volume' }] }],
    ['a restart policy', { restart: 'always' }],
  ])('says so, and changes nothing, when it was set up differently: %s', async (_name, how) => {
    add({ running: true, ...how })
    const said = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await closeValkeyToNetwork()
    expect(docker.calls.map((c) => c[0])).toEqual(['inspect'])
    expect([...said.mock.calls, ...warned.mock.calls].flat().join('\n')).toContain('intutic-valkey')
  })

  it.each(['create', 'cp', 'start intutic-valkey-new', 'exec'])('puts the old one back when `docker %s` fails', async (step) => {
    add({ running: true })
    docker.fails = step
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await closeValkeyToNetwork()
    expect([...containers.keys()]).toEqual(['intutic-valkey'])
    expect(containers.get('intutic-valkey')).toMatchObject({ running: true, data: 'kept' })
  }, 20_000)

  it('clears what an interrupted replacement left', async () => {
    add({ running: true })
    containers.set('intutic-valkey-new', { running: false, hostIp: '127.0.0.1', data: '' })
    await closeValkeyToNetwork()
    expect([...containers.keys()]).toEqual(['intutic-valkey'])
    expect(containers.get('intutic-valkey')).toMatchObject({ running: true, hostIp: '127.0.0.1', data: 'kept' })
  })

  it('does nothing without a container', async () => {
    await closeValkeyToNetwork()
    expect(docker.calls.map((c) => c[0])).toEqual(['inspect'])
  })
})
