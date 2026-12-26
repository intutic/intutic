#!/usr/bin/env node
/**
 * Bundles dist/systemWatch.js, the service `sudo intutic gates install --system` starts, into
 * dist/system-watch.mjs: one file, which that command copies to where only an administrator can write.
 *
 * It runs with root's rights in reserve, so in the bundle `node:child_process` starts nothing: a
 * program it started could be the user's.
 */
import { rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundle } from './bundle.mjs'

const NAMES = ['exec', 'execFile', 'execFileSync', 'execSync', 'fork', 'spawn', 'spawnSync']
const noPrograms = {
  name: 'no-programs',
  setup(b) {
    b.onResolve({ filter: /^(node:)?child_process$/ }, () => ({ path: 'child_process', namespace: 'no-programs' }))
    b.onLoad({ filter: /.*/, namespace: 'no-programs' }, () => ({
      contents:
        `const refuse = () => { throw new Error('the gates service starts no programs') };\n` +
        NAMES.map((name) => `export const ${name} = refuse;`).join('\n') +
        `\nexport default { ${NAMES.join(', ')} };\n`,
    }))
  },
}

export const bundleWatch = (entry, outfile) => bundle(entry, outfile, [noPrograms])

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const dist = join(dirname(fileURLToPath(import.meta.url)), '../dist')
  await bundleWatch(join(dist, 'systemWatch.js'), join(dist, 'system-watch.mjs'))
  for (const name of ['systemWatch.js', 'systemWatch.d.ts']) rmSync(join(dist, name), { force: true })
}
