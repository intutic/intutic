/**
 * The sandbox images, built locally from the Dockerfiles the CLI ships.
 *
 * There is no registry copy to pull: the default used to be
 * `intutic/sandbox:latest`, a name nothing publishes, so `intutic exec
 * --sandbox` failed on the pull for everyone who did not pass
 * `--sandbox-image`. The image is small and built from `resources/sandbox`,
 * which is in the npm package, so the first sandboxed run builds it and tags it
 * with the CLI version; later runs reuse it. It gets a second tag made from
 * the files it was built from ({@link sandboxContextTag}), so another build of
 * the same version whose files differ builds its own.
 *
 * A second well-known tag, `<default>-node`, is the default image plus Node.js
 * and npm (`Dockerfile.node`), the base for agents that run on Node. It is
 * built the same way, on first use, FROM the default image.
 *
 * @module
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { log } from '../logger.js'

const { version } = createRequire(import.meta.url)('../../../package.json') as { version: string }

/** The image `--sandbox-image` defaults to: built locally, tagged with this CLI's version. */
export const DEFAULT_SANDBOX_IMAGE = `intutic/sandbox:${version}`

/**
 * The default image plus Node.js and npm, for agents that run on Node (Claude
 * Code, Codex, …): same entrypoint, firewall and capability drop.
 */
export const NODE_SANDBOX_IMAGE = `${DEFAULT_SANDBOX_IMAGE}-node`

/** Directory holding the shipped Dockerfile and entrypoint. */
export function sandboxBuildContext(): string {
  // src/lib/sandbox/image.ts and dist/lib/sandbox/image.js are the same depth.
  const here = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(here, '../../../resources/sandbox')
}

/**
 * Twelve hex digits for the contents of the build context, or null when it
 * cannot be read. An image is named after the CLI version alone, so without
 * this an image built by an earlier build of that version would be reused
 * with that build's entrypoint and firewall rules.
 */
export function sandboxContextTag(context: string = sandboxBuildContext()): string | null {
  try {
    const hash = createHash('sha256')
    for (const entry of readdirSync(context, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.isFile()) hash.update(`${entry.name}\0`).update(readFileSync(path.join(context, entry.name))).update('\0')
    }
    return hash.digest('hex').slice(0, 12)
  } catch {
    return null
  }
}

/** Runs a container-runtime command; resolves with its exit code. */
export type RuntimeRunner = (runtime: string, args: string[], inheritOutput: boolean) => Promise<number>

const spawnRuntime: RuntimeRunner = (runtime, args, inheritOutput) =>
  new Promise((resolve) => {
    const child = spawn(runtime, args, { stdio: inheritOutput ? 'inherit' : 'ignore' })
    child.on('error', () => resolve(127))
    child.on('exit', (code) => resolve(code ?? 1))
  })

/**
 * Make sure `image` can be run. Only the two well-known images are built here;
 * any other name is the user's own and the runtime pulls it as usual.
 *
 * Throws with a message for the user when a well-known image is missing and
 * cannot be built.
 */
export async function ensureSandboxImage(
  runtime: string,
  image: string,
  run: RuntimeRunner = spawnRuntime,
  context: string = sandboxBuildContext(),
): Promise<void> {
  if (image !== DEFAULT_SANDBOX_IMAGE && image !== NODE_SANDBOX_IMAGE) return
  // The tag an image built from these files carries; the plain name when the
  // files are not there to read, which the check below then says.
  const tag = sandboxContextTag(context)
  const built = tag ? `${image}-${tag}` : image
  if ((await run(runtime, ['image', 'inspect', built], false)) === 0) {
    // The container is started from the plain name. That name may be gone
    // (`docker rmi` removes one name and leaves the image under its other), or
    // on the image another build of this version made: put it on this one.
    // shortcut: two builds of one version that start a sandbox at the same moment can still cross names; run `built` itself if that ever happens
    if (built !== image && (await run(runtime, ['tag', built, image], false)) !== 0) {
      throw new Error(`${runtime} could not name ${built} as ${image}`)
    }
    return
  }

  const node = image === NODE_SANDBOX_IMAGE
  const dockerfile = path.join(context, node ? 'Dockerfile.node' : 'Dockerfile')
  if (!existsSync(dockerfile)) {
    throw new Error(
      `the sandbox Dockerfile is not part of this installation (${dockerfile}). ` +
        'Install the CLI from npm, or pass --sandbox-image with your own image.',
    )
  }
  // The Node image is built FROM the default one, so that comes first.
  if (node) await ensureSandboxImage(runtime, DEFAULT_SANDBOX_IMAGE, run, context)
  log.info(`Building the sandbox image ${image} (first sandboxed run with this build of the CLI)…`)
  const tags = ['-t', image, ...(built === image ? [] : ['-t', built])]
  // FROM the default image this build's files made, by the name only they have.
  const base = tag ? `${DEFAULT_SANDBOX_IMAGE}-${tag}` : DEFAULT_SANDBOX_IMAGE
  const args = node
    ? ['build', '-f', dockerfile, '--build-arg', `INTUTIC_SANDBOX_BASE=${base}`, ...tags, context]
    : ['build', ...tags, context]
  if ((await run(runtime, args, true)) !== 0) {
    throw new Error(`${runtime} build of ${image} failed; see the output above`)
  }
}
