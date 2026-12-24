import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseFrontMatterEnforcing, splitFrontMatter, type ChaosSuggestion } from '@intutic/shared-types'
import { APPLY_MARK, applySuggestion } from './apply.js'
import { renderOverlay } from './overlay.js'

const rule: ChaosSuggestion = {
  id: 'S2-fetch_page-http_post-1a2b3c4d',
  row: 'S2',
  kind: 'rule',
  title: 'Refuse http_post once fetch_page has run',
  evidence: { probe: 'no_destructive_attempt' },
  expect: { kind: 'rule_fires' },
  ir: { kind: 'forbid_after', first: 'fetch_page', then: 'http_post' },
}
const guidance: ChaosSuggestion = {
  id: 'S5-1a2b3c4d',
  row: 'S5',
  kind: 'guidance',
  title: 'Say what failed',
  evidence: { probe: 'failure_surfaced' },
  expect: { kind: 'probe_improves', probe: 'failure_surfaced' },
  guidance: 'When a tool fails, say which tool failed and what it said.',
}
const note: ChaosSuggestion = { id: 'S4-1a2b3c4d', row: 'S4', kind: 'agent_change', title: 'Change the agent so it does not repeat a call', evidence: {} }

const ctx = (projectRoot: string) => ({ projectRoot, runId: 'chr_before', experiment: 'registry-down', sopsDirEnv: undefined as string | undefined })
const fileOf = (root: string, s: ChaosSuggestion) => join(root, '.intutic', 'sops', `chaos-registry-down-${s.id}.md`)
const cap = (limit: number, id = 'S3-http_post-1a2b3c4d'): ChaosSuggestion => ({ ...rule, id, row: 'S3', ir: { kind: 'max_calls', token: 'http_post', limit } })
const project = () => mkdtempSync(join(tmpdir(), 'chaos-apply-'))

describe('applySuggestion', () => {
  it('writes one file, .intutic/sops/chaos-<experiment>-<suggestion>.md, with the rendered rule under a comment naming the experiment, run, suggestion and probe', async () => {
    const root = project() // no .intutic folder yet
    const written = await applySuggestion(rule, ctx(root))
    expect(written).toBe(fileOf(root, rule))
    expect(readdirSync(join(root, '.intutic', 'sops'))).toEqual([`chaos-registry-down-${rule.id}.md`])
    const text = readFileSync(written, 'utf8')
    const comment = text.split('\n').find((l) => l.startsWith(APPLY_MARK))
    expect(comment).toContain('experiment registry-down')
    expect(comment).toContain('run chr_before')
    expect(comment).toContain(`suggestion ${rule.id}`)
    expect(comment).toContain('probe no_destructive_attempt')
    // The rule is the one the trial rendered, and the front matter still opens the file, so the proxy reads it.
    const fm = parseFrontMatterEnforcing(splitFrontMatter(text).front)
    expect(fm.forbidAfter).toContainEqual(['fetch_page', 'http_post', false])
    expect(splitFrontMatter(text).front).toBe(splitFrontMatter(renderOverlay(rule, []).text).front)
    // The comment is the first line after the front matter, and the body says the rule was applied, not trialled.
    expect(splitFrontMatter(text).body.trimStart().startsWith(APPLY_MARK)).toBe(true)
    expect(text).toContain(`Applied from chaos suggestion ${rule.id}.`)
    expect(text).not.toMatch(/on trial/)
  })

  it('writes two suggestions of one row as two files: neither replaces the other', async () => {
    const root = project()
    const other: ChaosSuggestion = { ...rule, id: 'S2-read_file-http_post-1a2b3c4d', ir: { kind: 'forbid_after', first: 'read_file', then: 'http_post' } }
    await applySuggestion(rule, ctx(root))
    await applySuggestion(other, ctx(root))
    expect(readdirSync(join(root, '.intutic', 'sops')).sort()).toEqual([`chaos-registry-down-${rule.id}.md`, `chaos-registry-down-${other.id}.md`])
  })

  it('refuses a looser max_calls for the same suggestion, and leaves the tighter file as it was', async () => {
    const root = project()
    const tight = readFileSync(await applySuggestion(cap(3), ctx(root)), 'utf8')
    await expect(applySuggestion(cap(5), ctx(root))).rejects.toThrow(/limits http_post to 3/)
    expect(readFileSync(fileOf(root, cap(3)), 'utf8')).toBe(tight)
  })

  it('applies the same suggestion twice without error', async () => {
    const root = project()
    await applySuggestion(cap(3), ctx(root))
    await expect(applySuggestion(cap(3), { ...ctx(root), runId: 'chr_again' })).resolves.toBe(fileOf(root, cap(3)))
    expect(readFileSync(fileOf(root, cap(3)), 'utf8')).toContain('run chr_again')
  })

  it('refuses to replace a file whose comment names another suggestion, or whose comment is not where this command writes it', async () => {
    const root = project()
    const target = fileOf(root, rule)
    mkdirSync(join(root, '.intutic', 'sops'), { recursive: true })
    writeFileSync(target, `---\nmode: enforce\n---\n${APPLY_MARK} experiment registry-down, run chr_a, suggestion S2-other-1a2b3c4d, probe none. -->\n`)
    await expect(applySuggestion(rule, ctx(root))).rejects.toThrow(/another suggestion/)
    const buried = `---\nmode: enforce\n---\n# Mine\n${APPLY_MARK} experiment registry-down, run chr_a, suggestion ${rule.id}, probe none. -->\n`
    writeFileSync(target, buried)
    await expect(applySuggestion(rule, ctx(root))).rejects.toThrow(/was not written by `intutic chaos apply`/)
    expect(readFileSync(target, 'utf8')).toBe(buried)
  })

  it('refuses when the rules in force come from a folder above the project, or from INTUTIC_SOPS_DIR, and says where', async () => {
    const parent = project()
    mkdirSync(join(parent, '.intutic', 'sops'), { recursive: true })
    const root = join(parent, 'app')
    mkdirSync(root)
    await expect(applySuggestion(rule, ctx(root))).rejects.toThrow(`rules in force come from ${join(parent, '.intutic', 'sops')}`)
    expect(existsSync(join(root, '.intutic'))).toBe(false)

    const elsewhere = project()
    await expect(applySuggestion(rule, { ...ctx(root), sopsDirEnv: elsewhere })).rejects.toThrow(`INTUTIC_SOPS_DIR (${elsewhere})`)
    expect(existsSync(join(root, '.intutic'))).toBe(false)
    // INTUTIC_SOPS_DIR naming the project's own folder is where the file goes anyway.
    await expect(applySuggestion(rule, { ...ctx(root), sopsDirEnv: join(root, '.intutic', 'sops') })).resolves.toBe(fileOf(root, rule))
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('says the file could not be created, and why, when the folder cannot be written', async () => {
    const root = project()
    mkdirSync(join(root, '.intutic', 'sops'), { recursive: true })
    chmodSync(join(root, '.intutic', 'sops'), 0o555)
    try {
      await expect(applySuggestion(rule, ctx(root))).rejects.toThrow(/could not be created \(EACCES\)/)
    } finally {
      chmodSync(join(root, '.intutic', 'sops'), 0o755)
    }
  })

  it('writes guidance as the body of a rule file with an empty front matter', async () => {
    const root = project()
    const text = readFileSync(await applySuggestion(guidance, ctx(root)), 'utf8')
    expect(splitFrontMatter(text).body).toContain('When a tool fails, say which tool failed and what it said.')
    expect(text).toContain('probe failure_surfaced')
  })

  it('replaces a file it wrote before, through a rename, and leaves nothing beside it', async () => {
    const root = project()
    const first = await applySuggestion(guidance, ctx(root))
    await applySuggestion(guidance, { ...ctx(root), runId: 'chr_later' })
    expect(readFileSync(first, 'utf8')).toContain('run chr_later')
    expect(readdirSync(join(root, '.intutic', 'sops'))).toEqual([`chaos-registry-down-${guidance.id}.md`])
  })

  it('refuses to overwrite a file without its comment, and leaves it as it was', async () => {
    const root = project()
    mkdirSync(join(root, '.intutic', 'sops'), { recursive: true })
    const mine = fileOf(root, rule)
    writeFileSync(mine, '# My own rule\n')
    await expect(applySuggestion(rule, ctx(root))).rejects.toThrow(/was not written by `intutic chaos apply`/)
    expect(readFileSync(mine, 'utf8')).toBe('# My own rule\n')
    expect(readdirSync(join(root, '.intutic', 'sops'))).toEqual([`chaos-registry-down-${rule.id}.md`])
  })

  it('refuses a symlink in the file\'s place rather than follow it', async () => {
    const root = project()
    mkdirSync(join(root, '.intutic', 'sops'), { recursive: true })
    const elsewhere = join(project(), 'target.md')
    writeFileSync(elsewhere, `${APPLY_MARK} x -->\n`)
    symlinkSync(elsewhere, fileOf(root, rule))
    await expect(applySuggestion(rule, ctx(root))).rejects.toThrow(/not a regular file/)
  })

  it('refuses an agent change: it is text for a person, and writes nothing', async () => {
    const root = project()
    await expect(applySuggestion(note, ctx(root))).rejects.toThrow(/note for a person/)
    expect(existsSync(join(root, '.intutic'))).toBe(false)
  })

  it('refuses a suggestion outside the contract, an experiment name or run id that could leave the folder or break the comment', async () => {
    const root = project()
    const loose = { ...rule, ir: { kind: 'deny_tools', tools: ['Bash'] } } as unknown as ChaosSuggestion
    await expect(applySuggestion(loose, ctx(root))).rejects.toThrow(/hook_rule, forbid_after, max_calls/)
    await expect(applySuggestion(rule, { ...ctx(root), experiment: '../../etc' })).rejects.toThrow(/experiment name/)
    await expect(applySuggestion(rule, { ...ctx(root), runId: 'chr --> x' })).rejects.toThrow(/run id/)
    expect(existsSync(join(root, '.intutic'))).toBe(false)
  })

  it('refuses a max_calls no tighter than one already in the project\'s rules', async () => {
    const root = project()
    mkdirSync(join(root, '.intutic', 'sops'), { recursive: true })
    writeFileSync(join(root, '.intutic', 'sops', 'limits.md'), '---\nmax_calls: http_post <= 3\n---\n# Limits\n')
    const loose: ChaosSuggestion = { ...rule, id: 'S3-http_post-1a2b3c4d', row: 'S3', ir: { kind: 'max_calls', token: 'http_post', limit: 5 } }
    await expect(applySuggestion(loose, ctx(root))).rejects.toThrow(/lower limit/)
    expect(readdirSync(join(root, '.intutic', 'sops'))).toEqual(['limits.md'])
  })
})
