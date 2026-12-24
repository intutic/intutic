import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { prepareWorkspace, readLocalRules, servedRuleFiles, toSandboxPaths, writeRulesDir } from './workspace.js'

let tmp: string
let host: string
let work: string

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'chaos-workspace-test-'))
  host = path.join(tmp, 'proj')
  work = path.join(tmp, 'rep', 'work')
  await fs.mkdir(host, { recursive: true })
  await fs.mkdir(work, { recursive: true })
})
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true })
})

async function put(root: string, rel: string, text: string, mode?: number): Promise<void> {
  await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
  await fs.writeFile(path.join(root, rel), text, mode === undefined ? undefined : { mode })
}
const read = (root: string, rel: string) => fs.readFile(path.join(root, rel), 'utf-8')

/** Claude Code project settings as the sync daemon writes them. */
function claudeSettings(root: string) {
  const entry = (matcher: string) => ({
    matcher,
    hooks: [{ type: 'command', command: `node ${root}/.intutic/hooks/claude-code-check.js`, timeout: 10 }],
  })
  return { permissions: { deny: [] }, hooks: { PreToolUse: [entry('Bash'), entry('mcp__.*')] } }
}
const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n'

describe('prepareWorkspace', () => {
  it('copies untracked gates and settings, rewrites the host root to /work, and leaves the project alone', async () => {
    await put(host, '.intutic/hooks/claude-code-check.js', `const LOG = "${host}/.intutic/events/hook-events.jsonl"\n`, 0o755)
    await put(host, '.intutic/hooks/openclaw/plugin.cjs', `module.exports = "${host}"\n`)
    await put(host, '.claude/settings.local.json', json(claudeSettings(host)))
    // Tracked: the worktree already has the commit's copy, which wins over
    // the host's working copy, and is rewritten in place.
    await put(host, '.codex/hooks.json', json({ PreToolUse: [{ command: `node ${host}/.intutic/hooks/codex-check.js` }] }))
    await put(work, '.codex/hooks.json', json({ PreToolUse: [{ command: `node ${host}/.intutic/hooks/codex-check.js --committed` }] }))
    await put(host, 'home/policy-snapshot.rules', '#digest abc\n')
    await put(host, 'home/approved-bypasses.jsonl', '{"id":"b1"}\n')

    const p = await prepareWorkspace({
      hostRoot: host,
      workspace: work,
      policyDir: '.intutic-chaos/policy',
      snapshotRules: path.join(host, 'home/policy-snapshot.rules'),
      approvedBypasses: path.join(host, 'home/approved-bypasses.jsonl'),
    })

    expect(p.copied).toEqual([
      '.intutic/hooks/claude-code-check.js',
      '.intutic/hooks/openclaw/plugin.cjs',
      '.claude/settings.local.json',
    ])
    expect(p.settings).toEqual(['.claude/settings.local.json', '.codex/hooks.json'])
    expect(p.rewritten).toEqual([
      '.claude/settings.local.json',
      '.codex/hooks.json',
      '.intutic/hooks/claude-code-check.js',
      '.intutic/hooks/openclaw/plugin.cjs',
    ])
    expect(p.gates).toBe(2)
    expect(p.warnings).toEqual([])

    expect(JSON.parse(await read(work, '.claude/settings.local.json'))).toEqual(claudeSettings('/work'))
    expect(await read(work, '.codex/hooks.json')).toContain('node /work/.intutic/hooks/codex-check.js --committed')
    expect(await read(work, '.intutic/hooks/claude-code-check.js')).toBe('const LOG = "/work/.intutic/events/hook-events.jsonl"\n')
    if (process.platform !== 'win32') {
      expect((await fs.stat(path.join(work, '.intutic/hooks/claude-code-check.js'))).mode & 0o777).toBe(0o755)
      expect((await fs.stat(path.join(work, '.intutic/events'))).mode & 0o777).toBe(0o777)
    }

    expect(p.env).toEqual({
      INTUTIC_SNAPSHOT_RULES: '/work/.intutic-chaos/policy/policy-snapshot.rules',
      INTUTIC_APPROVED_BYPASSES: '/work/.intutic-chaos/policy/approved-bypasses.jsonl',
    })
    expect(await read(work, '.intutic-chaos/policy/policy-snapshot.rules')).toBe('#digest abc\n')
    expect(await read(work, '.intutic-chaos/policy/approved-bypasses.jsonl')).toBe('{"id":"b1"}\n')

    // The host project is read, never written.
    expect(JSON.parse(await read(host, '.claude/settings.local.json'))).toEqual(claudeSettings(host))
    expect(await read(host, '.intutic/hooks/claude-code-check.js')).toContain(host)
    await expect(fs.stat(path.join(host, '.intutic/events'))).rejects.toThrow()
  })

  it('rewrites the root only as a whole path, and the resolved spelling of it too', async () => {
    const real = await fs.realpath(host)
    const text = [
      `node ${host}/.intutic/hooks/a.js`,
      `"${host}"`,
      `${real}/x`,
      `${host}-other/.intutic/hooks/a.js`,
      `${host}x/y`,
    ].join('\n')
    await put(host, '.claude/settings.json', text)
    const p = await prepareWorkspace({ hostRoot: host, workspace: work, policyDir: '.intutic-chaos/policy' })
    expect(await read(work, '.claude/settings.json')).toBe(
      ['node /work/.intutic/hooks/a.js', '"/work"', '/work/x', `${host}-other/.intutic/hooks/a.js`, `${host}x/y`].join('\n'),
    )
    expect(p.rewritten).toEqual(['.claude/settings.json'])
  })

  it('rewrites a spelling of the root reached through a symlink', async () => {
    const link = path.join(tmp, 'link')
    await fs.symlink(host, link)
    await put(host, '.claude/settings.json', `node ${link}/.intutic/hooks/a.js\nnode ${tmp}/elsewhere/.intutic/hooks/b.js\n`)
    await prepareWorkspace({ hostRoot: host, workspace: work, policyDir: '.intutic-chaos/policy' })
    expect(await read(work, '.claude/settings.json')).toBe(`node /work/.intutic/hooks/a.js\nnode ${tmp}/elsewhere/.intutic/hooks/b.js\n`)
  })

  it('rewrites a Windows root however the file escapes it, and the rest of the path with it', () => {
    const root = 'C:\\Users\\Jo Doe\\proj'
    const gate = `${root}\\.intutic\\hooks\\claude-code-check.js`
    const rewrite = (text: string) => toSandboxPaths(text, [root])
    // Claude Code: the path is quoted in the command, and the command in JSON.
    expect(JSON.parse(rewrite(JSON.stringify({ command: `node ${JSON.stringify(gate)} --event post` })))).toEqual({
      command: 'node "/work/.intutic/hooks/claude-code-check.js" --event post',
    })
    // Codex and Cursor: quoted as it stands, then in JSON.
    expect(JSON.parse(rewrite(JSON.stringify({ command: `node "${gate}"` })))).toEqual({
      command: 'node "/work/.intutic/hooks/claude-code-check.js"',
    })
    // A gate script's own constant, forward slashes, and another drive-letter case.
    expect(rewrite(`const F = ${JSON.stringify(`${root}\\.intutic\\events\\x.jsonl`)};`)).toBe('const F = "/work/.intutic/events/x.jsonl";')
    expect(rewrite('c:/Users/Jo Doe/proj/.intutic/hooks/a.js')).toBe('/work/.intutic/hooks/a.js')
    // The root alone, and never a sibling that starts with its name.
    expect(rewrite(JSON.stringify({ root }))).toBe('{"root":"/work"}')
    expect(rewrite(`${root}-other\\x`)).toBe(`${root}-other\\x`)
  })

  it('never replaces a gate the commit carries, and leaves binary files alone', async () => {
    await put(host, '.intutic/hooks/claude-code-check.js', `host copy ${host}\n`)
    await put(work, '.intutic/hooks/claude-code-check.js', `committed copy ${host}\n`)
    await put(host, '.intutic/hooks/rule.wasm', `\0asm${host}`)
    const p = await prepareWorkspace({ hostRoot: host, workspace: work, policyDir: '.intutic-chaos/policy' })
    expect(await read(work, '.intutic/hooks/claude-code-check.js')).toBe('committed copy /work\n')
    expect(await read(work, '.intutic/hooks/rule.wasm')).toBe(`\0asm${host}`)
    expect(p.copied).toEqual(['.intutic/hooks/rule.wasm'])
    expect(p.rewritten).toEqual(['.intutic/hooks/claude-code-check.js'])
  })

  it.each([
    ['the settings folder', '.claude'],
    ['the gates folder', '.intutic/hooks'],
    ['the gate events folder', '.intutic/events'],
    ['a settings file', '.claude/settings.json'],
  ])('refuses a commit that carries %s as a link, and writes nothing through it', async (_, rel) => {
    await put(host, '.intutic/hooks/claude-code-check.js', `gate ${host}\n`)
    await put(host, '.claude/settings.json', json(claudeSettings(host)))
    const outside = path.join(tmp, 'outside')
    await put(outside, 'settings.json', `mine ${host}\n`, 0o600)
    await fs.mkdir(path.dirname(path.join(work, rel)), { recursive: true })
    await fs.symlink(rel.endsWith('.json') ? path.join(outside, 'settings.json') : outside, path.join(work, rel))
    await expect(prepareWorkspace({ hostRoot: host, workspace: work, policyDir: '.intutic-chaos/policy' })).rejects.toThrow(/is a symbolic link/)
    expect((await fs.readdir(outside)).sort()).toEqual(['settings.json'])
    expect(await read(outside, 'settings.json')).toBe(`mine ${host}\n`)
    expect((await fs.stat(outside)).mode & 0o777).not.toBe(0o777)
  })

  it('warns when the project has no generated gates, and when there is no snapshot for them', async () => {
    const none = await prepareWorkspace({ hostRoot: host, workspace: work, policyDir: '.intutic-chaos/policy' })
    expect(none.gates).toBe(0)
    expect(none.warnings).toEqual([expect.stringContaining('no generated gates in')])
    expect(none.warnings[0]).toContain('`intutic connect`')
    expect(none.env).toEqual({})
    await expect(fs.stat(path.join(work, '.intutic/events'))).rejects.toThrow()

    await put(host, '.intutic/hooks/claude-code-check.js', '//\n')
    const noSnapshot = await prepareWorkspace({
      hostRoot: host,
      workspace: work,
      policyDir: '.intutic-chaos/policy',
      snapshotRules: path.join(host, 'missing.rules'),
    })
    expect(noSnapshot.warnings).toEqual([expect.stringMatching(/^no policy snapshot at .*missing\.rules/)])
    expect(noSnapshot.env).toEqual({})
  })
})

describe('readLocalRules', () => {
  it('reads the nearest .intutic/sops above the project: *.md there and one folder down, as the proxy does', async () => {
    const project = path.join(host, 'pkg', 'app')
    await fs.mkdir(project, { recursive: true })
    await put(host, '.intutic/sops/deploy.md', '# Deploy\n')
    await put(host, '.intutic/sops/team/review.md', '# Review\n')
    await put(host, '.intutic/sops/team/deeper/skip.md', '# Too deep\n')
    await put(host, '.intutic/sops/.drafts/skip.md', '# Dot folder\n')
    await put(host, '.intutic/sops/notes.txt', 'not a rule file\n')
    // Farther up: the nearer directory wins.
    await put(tmp, '.intutic/sops/outer.md', '# Outer\n')

    const local = await readLocalRules(project, undefined)
    expect(local.source).toBe(path.join(host, '.intutic', 'sops'))
    expect(local.files.map((f) => [f.rel, String(f.data)])).toEqual([
      ['deploy.md', '# Deploy\n'],
      ['team/review.md', '# Review\n'],
    ])
    expect(local.warning).toBeUndefined()
  })

  it("takes the operator's INTUTIC_SOPS_DIR over the walk, and a blank one as unset", async () => {
    await put(host, '.intutic/sops/walked.md', '# Walked\n')
    await put(tmp, 'operator/mine.md', '# Mine\n')
    expect((await readLocalRules(host, path.join(tmp, 'operator'))).files.map((f) => f.rel)).toEqual(['mine.md'])
    expect((await readLocalRules(host, '  ')).files.map((f) => f.rel)).toEqual(['walked.md'])
  })

  it('reads nothing, and says so, for an INTUTIC_SOPS_DIR that does not exist: the proxy would load no rules', async () => {
    await put(host, '.intutic/sops/walked.md', '# Walked\n')
    const local = await readLocalRules(host, path.join(tmp, 'missing'))
    expect(local.files).toEqual([])
    expect(local.warning).toMatch(/INTUTIC_SOPS_DIR=.*missing is not a directory/)
  })

  it('reads nothing when there is no .intutic/sops anywhere above the project', async () => {
    expect(await readLocalRules(host, undefined)).toEqual({ files: [] })
  })
})

describe('servedRuleFiles', () => {
  const served = (title: string, markdownContent = `# ${title}\n`) => ({ title, markdownContent, scope: 'workspace' as const })

  it('makes each title a safe file name in the rules directory: no separator, no leading dot, nothing outside it', () => {
    const files = servedRuleFiles([served('../../escape'), served('a/b\\c'), served('.hidden'), served('GUARDRAIL:pgr_1 Block deploys'), served('...')], [])
    expect(files.map((f) => f.rel)).toEqual(['escape.md', 'a-b-c.md', 'hidden.md', 'GUARDRAIL-pgr_1 Block deploys.md', 'rule.md'])
    for (const f of files) {
      expect(f.rel).not.toMatch(/[/\\]/)
      expect(f.rel.startsWith('.')).toBe(false)
    }
    expect(String(files[0]!.data)).toBe('# ../../escape\n')
  })

  it('never takes the name of a local file or another served one', () => {
    const files = servedRuleFiles([served('deploy'), served('Deploy'), served('review')], ['deploy.md', 'team/review.md'])
    expect(files.map((f) => f.rel)).toEqual(['deploy-2.md', 'Deploy-3.md', 'review.md'])
  })

  it('gives nothing for an empty list', () => {
    expect(servedRuleFiles([], ['deploy.md'])).toEqual([])
  })
})

describe('writeRulesDir', () => {
  it('writes each file under the directory, folders included', async () => {
    const dir = path.join(tmp, 'rules')
    await writeRulesDir(dir, [{ rel: 'a.md', data: '# A\n' }, { rel: 'team/b.md', data: '# B\n' }])
    expect(await read(dir, 'a.md')).toBe('# A\n')
    expect(await read(dir, 'team/b.md')).toBe('# B\n')
  })

  it('fails rather than write over a file it already wrote: two names one volume folds together never lose a rule', async () => {
    const dir = path.join(tmp, 'rules')
    await expect(writeRulesDir(dir, [{ rel: 'Deploy.md', data: '# A\n' }, { rel: 'Deploy.md', data: '# B\n' }])).rejects.toThrow(/EEXIST/)
    expect(await read(dir, 'Deploy.md')).toBe('# A\n')
  })

  it('refuses a file that would land outside the directory', async () => {
    await expect(writeRulesDir(path.join(tmp, 'rules'), [{ rel: '../out.md', data: 'x' }])).rejects.toThrow(/outside/)
    await expect(fs.stat(path.join(tmp, 'out.md'))).rejects.toThrow()
  })
})
