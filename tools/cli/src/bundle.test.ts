/**
 * The single-file programs hold the CLI as one bundle, and a gate is written out from the CLI's own
 * functions: bundled, they must write the gates the npm package writes.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const HARNESSES = ['claude-code', 'codex', 'cursor', 'windsurf', 'github-copilot', 'antigravity', 'opencode', 'cline', 'pi', 'openclaw', 'hermes', 'openhands', 'goose', 'dsh']
const root = mkdtempSync(join(tmpdir(), 'intutic-bundle-'))
afterAll(() => {
  // Goose's gate is locked against changes there.
  if (process.platform === 'darwin') spawnSync('/usr/bin/chflags', ['-R', 'nouchg', root])
  rmSync(root, { recursive: true, force: true })
})

/** Every file `cli` writes in a new home and workspace as it installs every gate, without its times and folders. */
function installed(cli: string, name: string): Map<string, string> {
  const [home, ws] = [join(root, name, 'home'), join(root, name, 'ws')]
  for (const dir of [home, ws]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(ws, 'package.json'), '{}')
  const run = (...args: string[]) => {
    const { SystemRoot, PATH } = process.env
    const env = { HOME: home, USERPROFILE: home, PATH, SystemRoot, APPDATA: join(home, 'AppData/Roaming'), LOCALAPPDATA: join(home, 'AppData/Local') }
    const r = spawnSync(process.execPath, [cli, ...args], { cwd: ws, env, encoding: 'utf-8' })
    expect(r.status, `${args.join(' ')}: ${r.stdout}${r.stderr}`).toBe(0)
  }
  run('init', '--no-git-hooks', '--no-gates')
  for (const h of HARNESSES) run('gates', 'install', '--harness', h, '--add')
  const plain = (text: string) =>
    [join(root, name), join(root, name).replaceAll('\\', '/'), JSON.stringify(join(root, name)).slice(1, -1)]
      .reduce((t, dir) => t.replaceAll(dir, '<root>'), text)
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>')
  const files = readdirSync(join(root, name), { recursive: true, encoding: 'utf-8' }).filter((f) => /\.([cm]?js|ts|sh|py)$/.test(f))
  return new Map(files.sort().map((f) => [f, plain(readFileSync(join(root, name, f), 'utf-8'))]))
}

describe('the bundled CLI', () => {
  it('writes the gates the npm package writes', () => {
    const dist = join(import.meta.dirname, '../dist/cli.js')
    // As the release does: a test runner's import is not the module Node.js loads.
    const script = pathToFileURL(join(import.meta.dirname, '../scripts/bundle.mjs')).href
    const code = `await (await import(${JSON.stringify(script)})).bundle(${JSON.stringify(dist)}, ${JSON.stringify(join(root, 'intutic.mjs'))})`
    expect(spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf-8' })).toMatchObject({ status: 0, stderr: '' })
    const [bundled, npm] = [installed(join(root, 'intutic.mjs'), 'bundled'), installed(dist, 'npm')]
    expect(npm.size).toBeGreaterThanOrEqual(HARNESSES.length)
    expect([...bundled.keys()]).toEqual([...npm.keys()])
    // Not toEqual: it would print a gate of 300 KB for each.
    expect([...npm].filter(([file, text]) => bundled.get(file) !== text).map(([file]) => file)).toEqual([])
  }, 240_000)
})
