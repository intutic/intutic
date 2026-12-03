import { describe, it, expect } from 'vitest'
import { existsSync, mkdtempSync, writeFileSync, chmodSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildFirecrackerConfig, firecrackerLaunchArgs, prefixToNetmask, FirecrackerBackend } from './firecracker.js'
import type { FirecrackerOptions } from './firecracker.js'

function opts(over: Partial<FirecrackerOptions> = {}): FirecrackerOptions {
  return {
    kernelPath: '/img/vmlinux.bin',
    rootfsPath: '/img/rootfs.ext4',
    tapDevice: 'tap-intutic',
    guestIp: '172.16.0.2',
    hostIp: '172.16.0.1',
    prefixLen: 30,
    vcpus: 1,
    memMib: 512,
    ...over,
  }
}

describe('prefixToNetmask', () => {
  it('renders IPv4 prefixes', () => {
    expect(prefixToNetmask(30)).toBe('255.255.255.252')
    expect(prefixToNetmask(24)).toBe('255.255.255.0')
    expect(prefixToNetmask(0)).toBe('0.0.0.0')
    expect(prefixToNetmask(32)).toBe('255.255.255.255')
  })
})

describe('buildFirecrackerConfig', () => {
  it('produces the boot config proven to boot a guest kernel on KVM', () => {
    const c = buildFirecrackerConfig(opts())
    expect(c['boot-source'].kernel_image_path).toBe('/img/vmlinux.bin')
    // The load-bearing boot args: root device + guest network on the tap link.
    expect(c['boot-source'].boot_args).toContain('root=/dev/vda rw')
    expect(c['boot-source'].boot_args).toContain('ip=172.16.0.2::172.16.0.1:255.255.255.252::eth0:off')
    // rootfs is the root virtio-blk device, writable
    expect(c.drives).toEqual([
      { drive_id: 'rootfs', path_on_host: '/img/rootfs.ext4', is_root_device: true, is_read_only: false },
    ])
    // one tap-backed interface
    expect(c['network-interfaces']).toEqual([{ iface_id: 'eth0', host_dev_name: 'tap-intutic' }])
    expect(c['machine-config']).toEqual({ vcpu_count: 1, mem_size_mib: 512 })
  })
})

describe('firecrackerLaunchArgs', () => {
  // The launcher opens this one port on the host to the guest, so it has to be
  // the one the sandbox was pointed at.
  it('gives the launcher the port the sandbox was pointed at, and the proxy\'s own without one', () => {
    const port = (env: Record<string, string>) => {
      const args = firecrackerLaunchArgs('/x/launch.sh', opts(), env, { allowCidrs: [], command: ['true'] })
      return args[args.indexOf('--proxy-port') + 1]
    }
    expect(port({ INTUTIC_SANDBOX_PROXY_PORT: '4001' })).toBe('4001')
    expect(port({})).toBe('4000')
  })
})

describe('FirecrackerBackend.health', () => {
  it('refuses (never simulates) when KVM is absent — the honesty rule', async () => {
    // On a machine without /dev/kvm (CI, macOS dev), health must report
    // unavailable so the caller stops rather than downgrade.
    const be = new FirecrackerBackend(opts(), {})
    const h = await be.health()
    if (!existsSync('/dev/kvm')) {
      expect(h.available).toBe(false)
      expect(h.detail).toMatch(/kvm|kernel|rootfs|firecracker/i)
    }
  })
})

describe('firecracker-launch.sh', () => {
  const script = resolve(__dirname, '../../../resources/sandbox/firecracker-launch.sh')

  /** The console logs the script leaves in /tmp, which it never removes. */
  const consoleLogs = () => readdirSync('/tmp').filter((f) => f.startsWith('intutic-fc-console-'))

  /**
   * Runs the script with a `sudo` that records its calls instead of running
   * them, and the rules it is given to load; `FAKE_NFT_STATUS` is how that
   * load exits. `ssh` answers at once, as a booted guest would.
   */
  // Async spawn, not spawnSync: a blocking child starves Vitest's worker RPC.
  async function launch(
    env: Record<string, string>,
    args: string[] = [],
  ): Promise<{ status: number | null; stderr: string; sudoCalls: string }> {
    const dir = mkdtempSync(join(tmpdir(), 'intutic-fc-launch-'))
    const before = consoleLogs()
    try {
      const log = join(dir, 'sudo.log')
      writeFileSync(log, '')
      writeFileSync(
        join(dir, 'sudo'),
        `#!/bin/sh\necho "$*" >> "${log}"\ncase "$*" in *" -f -") cat >> "${log}"; exit "\${FAKE_NFT_STATUS:-0}";; esac\n`,
      )
      writeFileSync(join(dir, 'ssh'), '#!/bin/sh\nexit 0\n')
      chmodSync(join(dir, 'sudo'), 0o755)
      chmodSync(join(dir, 'ssh'), 0o755)
      const child = spawn('bash', [script, '--kernel', '/img/vmlinux', '--rootfs', '/img/rootfs.ext4', ...args, '--', 'true'], {
        env: { PATH: `${dir}:${process.env.PATH}`, ...env },
      })
      let stderr = ''
      child.stderr.on('data', (d) => (stderr += String(d)))
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
      const status = await new Promise<number | null>((done) => child.on('close', (code) => done(code)))
      clearTimeout(timer)
      return { status, stderr, sudoCalls: readFileSync(log, 'utf-8') }
    } finally {
      rmSync(dir, { recursive: true, force: true })
      for (const f of consoleLogs()) if (!before.includes(f)) rmSync(join('/tmp', f), { force: true })
    }
  }

  // Any readable file passes for the guest key: the fake ssh never opens it.
  const withKey = { INTUTIC_FC_GUEST_KEY: script }

  it('fails, before touching the host, when INTUTIC_FC_GUEST_KEY is unset', async () => {
    const res = await launch({})
    expect(res.status).not.toBe(0)
    expect(res.stderr).toContain('INTUTIC_FC_GUEST_KEY is not set')
    expect(res.sudoCalls).toBe('')
  })

  it('fails when INTUTIC_FC_GUEST_KEY names no readable file', async () => {
    const res = await launch({ INTUTIC_FC_GUEST_KEY: '/nonexistent/guest-key' })
    expect(res.status).not.toBe(0)
    expect(res.stderr).toContain('not a readable file')
    expect(res.sudoCalls).toBe('')
  })

  // The port goes into a firewall rule. nft reads a leading zero as octal, so
  // `010` would open port 8.
  it('takes only a port for --proxy-port, before touching the host', async () => {
    for (const port of ['', 'abc', '0', '010', '70000', '4000; drop', '4000\naccept']) {
      const res = await launch(withKey, ['--proxy-port', port])
      expect(res.status, JSON.stringify(port)).toBe(2)
      expect(res.stderr, JSON.stringify(port)).toContain('is not a port')
      expect(res.sudoCalls, JSON.stringify(port)).toBe('')
    }
  })

  // A run that was killed leaves its table. Loading onto it appends the new
  // rules after the old `drop`, so the new port would never open.
  it('opens that port to the guest, on a table cleared of what an earlier run left', async () => {
    const res = await launch(withKey, ['--proxy-port', '4123'])
    expect(res.status).toBe(0)
    expect(res.sudoCalls).toContain('iifname "tap-intutic" tcp dport 4123 accept')
    const cleared = res.sudoCalls.indexOf('delete table inet intutic_vm_egress_tap_intutic\n')
    expect(cleared).toBeGreaterThan(-1)
    expect(cleared).toBeLessThan(res.sudoCalls.indexOf(' -f -'))
  })

  // Two guests run side by side, each on its own tap. With one table name for
  // every run, the second guest's start removed the first one's rules.
  it('keeps its rules in a table named after its tap, and touches no other', async () => {
    const res = await launch(withKey, ['--tap', 'tap-b.2'])
    expect(res.status).toBe(0)
    expect(res.sudoCalls).toContain('table inet intutic_vm_egress_tap_b_2 {')
    const tables = [...res.sudoCalls.matchAll(/table inet (\S+)/g)].map((m) => m[1])
    expect(new Set(tables)).toEqual(new Set(['intutic_vm_egress_tap_b_2']))
  })

  it('does not boot the guest when its firewall does not load', async () => {
    const res = await launch({ ...withKey, FAKE_NFT_STATUS: '1' })
    expect(res.status).toBe(90)
    expect(res.stderr).toContain('refusing to boot')
    expect(res.sudoCalls).toContain(' -f -')
    expect(res.sudoCalls).not.toContain('firecracker')
  })
})
