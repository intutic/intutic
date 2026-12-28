/** Bundles a module of the CLI, with everything it imports, into one ES module. */
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

/**
 * Two things a bundled module cannot do as it stands:
 *
 * `createRequire(import.meta.url)('../package.json')` reads a file next to the source; bundled, the
 * file is not there, so it becomes a bundled require.
 *
 * `export const X_JS_SOURCE = f.toString() + ...` is code a gate is written from. A bundler renames
 * functions, and makes a class an expression without a name, so a gate written from bundled ones
 * does not start: these constants become the text they have here, unbundled.
 */
const SOURCES = /^(export const |exports\.)\w+_JS_SOURCE = /m
const asUnbundled = {
  name: 'as-unbundled',
  setup(b) {
    b.onLoad({ filter: /[\\/](dist|src)[\\/].*\.[jt]s$/ }, async (args) => {
      let source = readFileSync(args.path, 'utf8').replace(
        /createRequire\(import\.meta\.url\)\((['"][^'"]+\.json['"])\)/g,
        'require($1)',
      )
      if (SOURCES.test(source)) {
        const { default: commonJs, ...module } = await import(pathToFileURL(args.path).href)
        const text = (name) => JSON.stringify({ ...module, ...commonJs }[name])
        const names = [...source.matchAll(/^exports\.(\w+_JS_SOURCE) = (?!exports\.|void )/gm)].map((m) => m[1])
        source = source.replace(/^export const (\w+_JS_SOURCE) = /gm, (_, name) => `export const ${name} = ${text(name)};\nconst ${name}_HERE = `)
        source += names.map((name) => `\nexports.${name} = ${text(name)};`).join('')
      }
      return { contents: source, loader: args.path.endsWith('ts') ? 'ts' : 'js', resolveDir: dirname(args.path) }
    })
  },
}

export const bundle = (entry, outfile, plugins = []) =>
  build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    // CommonJS dependencies (commander, ioredis, ws, ...) call require() for Node's built-ins.
    banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
    // Optional native accelerators of `ws`; it falls back to JavaScript without them.
    external: ['bufferutil', 'utf-8-validate'],
    plugins: [asUnbundled, ...plugins],
    logLevel: 'warning',
  })
