#!/usr/bin/env node
/**
 * The paid part of chaos is decided on the control plane and nowhere else.
 *
 * The CLI and the shared packages are published under MIT, so a decision
 * placed there is free to anyone who reads the source. Three decisions are
 * what the plan gates: whether an uploaded run passes its check, which fixes a
 * run's evidence suggests, and whether a trial verified one. Their modules and
 * entry points (PATTERN below) may appear only in trees that never leave this
 * repository (PRIVATE below). Anywhere else, this fails.
 *
 * A name match is a tripwire, not a proof: it catches a module that was moved,
 * copied or imported across the line, which is how such a leak happens. It
 * does not catch the same logic rewritten under another name.
 *
 * Scans this checkout, and with --public <dir> every file of that checkout as
 * well (CI passes the public repository it has just fetched).
 *
 * Usage: node tools/scripts/check-no-paid-chaos-in-mirror.js [repo-root] [--public <dir>] [--self-test]
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

// The five modules, then the function each exports.
const PATTERN = /\b(?:chaosCheck|chaosSuggest|chaosTrial|chaosCompare|chaosDraft|evaluateCheck|suggestForRun|decideTrial|compareChaosRuns|draftFromIncident)\b/

/** Trees the public repository does not have. A name may appear under these. */
const PRIVATE = [
  'services/control-plane/', 'apps/dashboard/', 'packages/db/', 'packages/test-helpers/',
  'tools/cli-control-plane/', 'docs/',
  // This file names what it looks for; the private manifest cites the modules as evidence.
  'tools/scripts/check-no-paid-chaos-in-mirror.js', 'tools/scripts/feature-surfaces.private.json',
]

/** The public checkout has none of those trees. There, only this file may name them. */
const PUBLIC = ['tools/scripts/check-no-paid-chaos-in-mirror.js']

// Build output, and every dot-folder but .github: the rest are tools' own
// state (.git, .turbo, an editor's or an agent's cache), which records the
// paths of files people edit and is in no repository.
const SKIP_DIRS = new Set(['node_modules', 'dist', 'target', 'venv', '__pycache__', 'coverage'])
const skipped = (name) => SKIP_DIRS.has(name) || (name.startsWith('.') && name !== '.github')
const MAX_BYTES = 2 * 1024 * 1024

function* files(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!skipped(entry.name)) yield* files(full)
    } else if (entry.isFile() && statSync(full).size <= MAX_BYTES) {
      yield full
    }
  }
}

/** Every `path:line` under `root` that names paid chaos logic outside `allowed`. */
export function findLeaks(root, allowed) {
  const hits = []
  for (const file of files(root)) {
    const rel = relative(root, file).split(sep).join('/')
    if (allowed.some((prefix) => rel === prefix || rel.startsWith(prefix))) continue
    const text = readFileSync(file, 'utf8')
    if (text.includes('\0') || !PATTERN.test(text)) continue
    text.split('\n').forEach((line, i) => {
      const found = PATTERN.exec(line)
      if (found) hits.push(`${rel}:${i + 1}: ${found[0]}`)
    })
  }
  return hits
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), 'no-paid-chaos-'))
  try {
    const put = (rel, text) => {
      mkdirSync(dirname(join(dir, rel)), { recursive: true })
      writeFileSync(join(dir, rel), text)
    }
    put('services/control-plane/src/services/chaosTrial.ts', 'export function decideTrial() {}\n')
    put('tools/cli/src/lib/chaos/client.ts', 'const chaosTrialId = 1 // a field name, not the module\n')
    put('packages/shared-types/src/responses/chaos.ts', 'export const ChaosTrialResponse = 1\n')
    assert.deepEqual(findLeaks(dir, PRIVATE), [], 'names under a private tree, and look-alikes, pass')

    put('.some-tool/cache.json', '{"edited":"services/control-plane/src/services/chaosTrial.ts"}\n')
    put('.github/workflows/ci.yml', 'run: pnpm lint\n')
    assert.deepEqual(findLeaks(dir, PRIVATE), [], 'a tool\'s own dot-folder is not read')

    put('tools/cli/src/lib/chaos/trial.ts', "// a comment\nimport { decideTrial } from './chaosTrial.js'\n")
    assert.deepEqual(findLeaks(dir, PRIVATE), ['tools/cli/src/lib/chaos/trial.ts:2: decideTrial'], 'an import across the line fails')
    // In the public checkout nothing is private: the same module there is a leak.
    // This script is there too, and has to name what it looks for.
    put('tools/scripts/check-no-paid-chaos-in-mirror.js', 'const PATTERN = /chaosTrial/\n')
    assert.equal(findLeaks(dir, PUBLIC).length, 2)
    put('.github/workflows/leak.yml', 'run: node chaosTrial.js\n')
    assert.equal(findLeaks(dir, PRIVATE).length, 2, '.github is read like any other tree')
    put('apps/docs/guide/chaos.md', '<!-- the verdict comes from chaosTrial on the server -->\n')
    assert.ok(findLeaks(dir, PRIVATE).includes('apps/docs/guide/chaos.md:1: chaosTrial'), 'a name in a comment of a mirrored file fails')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  console.log('check-no-paid-chaos-in-mirror: self-test passed')
}

const argv = process.argv.slice(2)
if (argv.includes('--self-test')) {
  selfTest()
} else {
  const at = argv.indexOf('--public')
  const publicDir = at === -1 ? null : argv[at + 1]
  const positional = at === -1 ? argv : argv.filter((_, i) => i !== at && i !== at + 1)
  const root = resolve(positional[0] ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..'))
  const hits = [
    ...findLeaks(root, PRIVATE),
    ...(publicDir ? findLeaks(resolve(publicDir), PUBLIC).map((h) => `${publicDir}/${h}`) : []),
  ]
  if (hits.length > 0) {
    console.error('Paid chaos logic is named outside the control plane:\n')
    for (const h of hits) console.error(`  ${h}`)
    console.error('\nThe check, the suggestion table and the trial verdict stay in services/control-plane.')
    console.error('A client prints what the control plane answered; it does not compute it.')
    process.exit(1)
  }
  console.log(`check-no-paid-chaos-in-mirror: clean${publicDir ? ` (this checkout and ${publicDir})` : ''}`)
}
