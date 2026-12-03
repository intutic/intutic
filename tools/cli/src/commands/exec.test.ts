import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as os from 'node:os'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { buildProxyEnv, resolveSandboxRequirement, openSandboxSession, closeSandboxSession } from './exec.js'
import type { IntuticCredentials } from '@intutic/shared-types'
import type { GraphIdentity } from '../lib/graphIdentity.js'

const creds: IntuticCredentials = {
  apiKey: 'vk_test_wk1',
  workspaceId: 'wk1',
  controlPlaneUrl: 'https://cp.example',
  email: 'dev@example.com',
  storedAt: new Date(0).toISOString(),
}

describe('resolveSandboxRequirement', () => {
  let tmpHome: string
  let origHome: string | undefined

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'intutic-home-'))
    await fs.mkdir(path.join(tmpHome, '.intutic'), { recursive: true })
    origHome = process.env.HOME
    process.env.HOME = tmpHome
    // The control plane the credentials were saved with.
    await fs.writeFile(path.join(tmpHome, '.intutic', 'credentials.json'), JSON.stringify({ controlPlaneUrl: 'https://cp.test.invalid' }))
  })
  afterEach(async () => {
    process.env.HOME = origHome
    vi.restoreAllMocks()
    await fs.rm(tmpHome, { recursive: true, force: true })
  })

  it("returns the control plane's value and caches it", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ settings: { sandboxRequirement: 'require' } }),
    })) as unknown as typeof fetch)

    expect(await resolveSandboxRequirement(creds)).toBe('require')
    // cache written for offline use
    const cached = JSON.parse(await fs.readFile(path.join(tmpHome, '.intutic', 'exec-policy.json'), 'utf-8'))
    expect(cached.sandboxRequirement).toBe('require')
  })

  it('falls back to the cache when the control plane is unreachable', async () => {
    await fs.writeFile(
      path.join(tmpHome, '.intutic', 'exec-policy.json'),
      JSON.stringify({ sandboxRequirement: 'warn' }),
    )
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down') }) as unknown as typeof fetch)
    expect(await resolveSandboxRequirement(creds)).toBe('warn')
  })

  it('defaults to off with no control plane and no cache (open-core safe)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }) as unknown as typeof fetch)
    expect(await resolveSandboxRequirement(creds)).toBe('off')
  })

  it('coerces an unexpected value to off rather than trusting it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ settings: { sandboxRequirement: 'YOLO' } }),
    })) as unknown as typeof fetch)
    expect(await resolveSandboxRequirement(creds)).toBe('off')
  })
})

const identity: GraphIdentity = { graphId: 'gr_test', nodeId: 'nd_test', parentId: '', depth: 0 }

describe('openSandboxSession / closeSandboxSession — sandbox-usage telemetry', () => {
  // There is no default control plane while none has launched; name one.
  const savedUrl = process.env.INTUTIC_CONTROL_PLANE_URL
  beforeEach(() => {
    process.env.INTUTIC_CONTROL_PLANE_URL = 'https://cp.example'
  })
  afterEach(() => {
    vi.restoreAllMocks()
    if (savedUrl === undefined) delete process.env.INTUTIC_CONTROL_PLANE_URL
    else process.env.INTUTIC_CONTROL_PLANE_URL = savedUrl
  })

  it('opens a SANDBOX-mode session and returns its id', async () => {
    let sentBody: unknown
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      sentBody = JSON.parse(init?.body as string)
      return { ok: true, json: async () => ({ sessionId: 'ses_abc123' }) }
    }) as unknown as typeof fetch)

    const id = await openSandboxSession(creds, identity, 'docker')
    expect(id).toBe('ses_abc123')
    expect(sentBody).toMatchObject({
      workspaceId: 'wk1',
      harnessType: 'sandbox',
      executionMode: 'SANDBOX',
    })
  })

  it('returns null (never throws) when the control plane rejects the request', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => ({}) })) as unknown as typeof fetch)
    expect(await openSandboxSession(creds, identity, 'docker')).toBeNull()
  })

  it('returns null (never throws) when the control plane is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch)
    expect(await openSandboxSession(creds, identity, 'docker')).toBeNull()
  })

  it('closeSandboxSession PATCHes the end endpoint and never throws on failure', async () => {
    const fetchMock = vi.fn(async () => { throw new Error('down') })
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    await expect(closeSandboxSession(creds, 'ses_abc123')).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/sessions/ses_abc123/end'),
      expect.objectContaining({ method: 'PATCH' }),
    )
  })
})

describe('Subprocess Exec Env Builder', () => {
  it('points every SDK convention at the local proxy', () => {
    const apiKey = 'intk_test12345'
    const env = buildProxyEnv(apiKey)

    expect(env.OPENAI_API_BASE).toBe('http://localhost:4000/v1')
    expect(env.OPENAI_BASE_URL).toBe('http://localhost:4000/v1')
    expect(env.OPENAI_API_BASE_URL).toBe('http://localhost:4000/v1')
    expect(env.OPENAI_HOST).toBe('http://localhost:4000')
    expect(env.ANTHROPIC_BASE_URL).toBe('http://localhost:4000')

    expect(env.OPENAI_API_KEY).toBe(apiKey)
    expect(env.ANTHROPIC_API_KEY).toBe(apiKey)
    expect(env.INTUTIC_API_KEY).toBe(apiKey)
  })

  it('leaves the key variables alone without a login, so the agent keeps its own', () => {
    const env = buildProxyEnv(undefined)

    expect(env.ANTHROPIC_BASE_URL).toBe('http://localhost:4000')
    expect(env).not.toHaveProperty('OPENAI_API_KEY')
    expect(env).not.toHaveProperty('ANTHROPIC_API_KEY')
    expect(env).not.toHaveProperty('INTUTIC_API_KEY')
  })

  it('uses INTUTIC_PROXY_URL when set, trailing slashes trimmed', () => {
    const prev = process.env.INTUTIC_PROXY_URL
    process.env.INTUTIC_PROXY_URL = 'https://proxy.internal.example:8443/'
    try {
      const env = buildProxyEnv('intk_test12345')
      expect(env.ANTHROPIC_BASE_URL).toBe('https://proxy.internal.example:8443')
      expect(env.OPENAI_BASE_URL).toBe('https://proxy.internal.example:8443/v1')
    } finally {
      if (prev === undefined) delete process.env.INTUTIC_PROXY_URL
      else process.env.INTUTIC_PROXY_URL = prev
    }
  })
})

// A sandbox on Docker Desktop reaches the proxy from the loopback address, so
// the proxy cannot tell it from a program on the machine. With the egress
// policy not enforcing, the sandbox can ask for a tunnel to any host, other
// machines on the network included. The launcher cannot close that for a proxy
// it did not start; it can say so.
describe('sandboxEgressWarning', () => {
  it('warns when the proxy is not enforcing an allow list, and says how to', async () => {
    const { sandboxEgressWarning } = await import('./exec.js')
    for (const mode of ['off', 'monitor']) {
      const warning = sandboxEgressWarning({ mode })
      expect(warning, mode).toContain('INTUTIC_EGRESS_MODE=enforce')
      expect(warning, mode).toContain('INTUTIC_EGRESS_ALLOW')
    }
  })

  it('says nothing when the proxy enforces, or when it could not be asked', async () => {
    const { sandboxEgressWarning } = await import('./exec.js')
    expect(sandboxEgressWarning({ mode: 'enforce' })).toBeNull()
    expect(sandboxEgressWarning(null)).toBeNull()
    expect(sandboxEgressWarning({})).toBeNull()
  })
})

describe('sandboxPort', () => {
  it('is the port the proxy reports for sandboxes', async () => {
    const { sandboxPort } = await import('./exec.js')
    expect(sandboxPort({ mode: 'off', sandbox_port: 4123 })).toBe(4123)
  })

  it('is null for a proxy with no sandbox listener, or one that did not answer', async () => {
    const { sandboxPort } = await import('./exec.js')
    for (const status of [null, undefined, {}, { sandbox_port: null }, { sandbox_port: '4123' }, { sandbox_port: 0 }, { sandbox_port: 70000 }, { sandbox_port: 4000.5 }]) {
      expect(sandboxPort(status)).toBeNull()
    }
  })
})

describe('sandboxRoute', () => {
  it('sends the sandbox to the proxy\'s sandbox listener, with nothing to warn about', async () => {
    const { sandboxRoute } = await import('./exec.js')
    expect(sandboxRoute({ mode: 'off', sandbox_port: 4123 }, 4000)).toEqual({ port: 4123, warning: null })
  })

  it('falls back to the proxy\'s own port and says what that leaves open', async () => {
    const { sandboxRoute } = await import('./exec.js')
    const route = sandboxRoute({ mode: 'off' }, 4000)
    expect(route?.port).toBe(4000)
    expect(route?.warning).toContain('no port for sandboxes')
    expect(route?.warning).toContain('INTUTIC_EGRESS_MODE=enforce')
  })

  // An enforcing policy closes the tunnels, not the routes for this machine:
  // a proxy installed as a service before it had a sandbox port still needs saying.
  it('says so when the policy enforces too, and how to give the proxy the port', async () => {
    const { sandboxRoute } = await import('./exec.js')
    const route = sandboxRoute({ mode: 'enforce' }, 4000)
    expect(route?.port).toBe(4000)
    expect(route?.warning).toContain('no port for sandboxes')
    expect(route?.warning).toContain('intutic daemon install --proxy')
    expect(route?.warning).not.toContain('INTUTIC_EGRESS_MODE=enforce')
  })

  // The install command writes the service file from that run's options alone:
  // run bare, it drops the gateway a service was installed with.
  it('says to keep the options the proxy was started with, and names the variable for one started by hand', async () => {
    const { sandboxRoute } = await import('./exec.js')
    const warning = sandboxRoute({ mode: 'enforce' }, 4000)?.warning
    expect(warning).toContain('the options you used before')
    expect(warning).toContain('INTUTIC_SANDBOX_LISTEN')
  })

  it('has no route when no proxy answered', async () => {
    // Its own port would make the sandbox a program on this machine to a proxy started later.
    const { sandboxRoute } = await import('./exec.js')
    expect(sandboxRoute(null, 4000)).toBeNull()
  })
})

// On Linux a sandbox reaches the proxy on the Docker bridge. The proxy opens
// its port there only if the bridge exists when the proxy starts.
describe('sandboxBridgeWarning', () => {
  const bridge = () => '172.17.0.1'

  it('says what to do when the port does not answer on the bridge', async () => {
    const { sandboxBridgeWarning } = await import('./exec.js')
    const asked: Array<[number, string]> = []
    const warning = await sandboxBridgeWarning(4001, 'docker', 'linux', bridge, async (port, host) => {
      asked.push([port, host])
      return false
    })
    expect(asked).toEqual([[4001, '172.17.0.1']])
    expect(warning).toContain('172.17.0.1:4001')
    expect(warning).toContain('`intutic start`')
    // Starting it again changes nothing for someone who chose the addresses.
    expect(warning).toContain('INTUTIC_PROXY_BIND')
    expect(warning).toContain('INTUTIC_SANDBOX_LISTEN=127.0.0.1:4001,172.17.0.1:4001')
  })

  it('says nothing when the port answers there', async () => {
    const { sandboxBridgeWarning } = await import('./exec.js')
    expect(await sandboxBridgeWarning(4001, 'docker', 'linux', bridge, async () => true)).toBeNull()
  })

  it('asks nothing off Linux, without a bridge, or for a microVM', async () => {
    const { sandboxBridgeWarning } = await import('./exec.js')
    const never = async (): Promise<boolean> => {
      throw new Error('asked')
    }
    expect(await sandboxBridgeWarning(4001, 'docker', 'darwin', bridge, never)).toBeNull()
    expect(await sandboxBridgeWarning(4001, 'docker', 'linux', () => undefined, never)).toBeNull()
    expect(await sandboxBridgeWarning(4001, 'firecracker', 'linux', bridge, never)).toBeNull()
  })
})
