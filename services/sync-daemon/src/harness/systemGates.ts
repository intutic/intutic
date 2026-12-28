/**
 * systemGates.ts — the gates `intutic gates install --system` puts where only
 * an administrator can write.
 *
 * Every other gate this daemon writes, its registration and its policy
 * snapshot belong to the user the agent runs as, so any program of that user
 * can change them. Seven agents also read settings an administrator owns, and
 * no setting of the user's takes a hook in those away, but for one: Gemini
 * CLI's list of disabled hooks, which the service puts back
 * (watcher/hookSwitches.ts). This module builds the files for those: the same
 * gates, told to read nothing the user can change.
 *
 * It only builds them. The CLI writes them as root (tools/cli, systemGates.ts).
 *
 * @module
 */

import { existsSync } from 'node:fs'
import * as path from 'node:path'
import { GEMINI_CLI_GATE_ID, HOOK_TIMEOUT_SECONDS, OPEN_HOOK_TIMEOUT_SECONDS } from '@intutic/shared-types'
import { geminiGate, geminiGatePowershell, OR_REFUSE_SAYING, powershellRefusing } from '../lib/gateBash.js'
import { SNAPSHOT_RULES } from '../lib/policySnapshot.js'
import { GEMINI_SHELL_ENV } from './antigravityHooks.js'
import { shellQuote } from './gateBody.js'
import { buildClaudeGate } from './claudeCodeHooks.js'
import { buildCodexGate } from './codexHooks.js'
import { buildCursorGate, buildHooksConfig, systemHooksDirFor } from './cursorHooks.js'
import { buildCopilotGate } from './githubCopilotHooks.js'
import { buildPluginScript } from './openCodeHooks.js'
import { buildCascadeHooks, buildDevinHooks, buildWindsurfGate } from './windsurfHooks.js'

export interface SystemGatesOptions {
  /** Harness ids, as `intutic init` records them. */
  harnesses: readonly string[]
  workspaceRoot: string
  /** Intutic's own folder, which only an administrator can write. */
  dir: string
  /** The command, before the script's path, that runs a script with the administrator's Node.js. */
  interpreter: string
  platform?: NodeJS.Platform
}

export interface SystemFile {
  harness: string
  file: string
  content: string
  /** One of the agent's own settings files, which may already hold somebody's settings. */
  shared?: true
  /** An agent starts it as a program. */
  executable?: true
  /** A line to add to a file that others write in too. */
  line?: true
  /** The variable of the machine's environment that tells the agent where the file is. */
  variable?: string
}

/**
 * What the shell that starts a hook, and the system's loader, read before the
 * hook's own command line can clear them. The user can set these for Claude
 * Code and Copilot (`env` in their settings) and Gemini CLI (a `.env` file);
 * what an administrator's settings say wins over them.
 */
const loaderEnv = (platform: NodeJS.Platform) => (platform === 'linux' ? { LD_PRELOAD: '', LD_AUDIT: '', LD_LIBRARY_PATH: '' } : {})

/**
 * Codex starts a hook with the user's shell, and zsh reads the user's
 * `.zshenv` first whatever it is asked to run. The administrator's comes
 * before that one, and can have it left out.
 */
const zshenv = (platform: NodeJS.Platform) => (platform === 'linux' && existsSync('/etc/zsh') ? '/etc/zsh/zshenv' : '/etc/zshenv')

/**
 * `fs` for a gate whose own logs and state are the user's to replace: opening
 * a pipe, a device or a huge file in their place must not keep it from
 * deciding, since most agents run the call when its hook times out.
 */
const GUARDED_FS = `const _intuticFs = (() => {
  const real = require('fs'), c = real.constants, fs = Object.create(real);
  const flags = { r: c.O_RDONLY, w: c.O_WRONLY | c.O_CREAT | c.O_TRUNC, wx: c.O_WRONLY | c.O_CREAT | c.O_EXCL, a: c.O_WRONLY | c.O_CREAT | c.O_APPEND };
  fs.openSync = (file, flag = 'r', mode) => {
    const fd = real.openSync(file, (typeof flag === 'number' ? flag : flags[flag]) | (c.O_NONBLOCK || 0), mode);
    const s = real.fstatSync(fd);
    if (s.isFile() && (flag !== 'r' || s.size <= 16777216)) return fd;
    real.closeSync(fd);
    throw Object.assign(new Error('not a file a gate reads: ' + file), { code: 'EINVAL' });
  };
  const on = (flag, run) => (file, ...rest) => {
    if (typeof file === 'number') return run(file, ...rest);
    const opts = rest[rest.length - 1];
    const fd = fs.openSync(file, (opts && opts.flag) || flag, opts && opts.mode);
    try { return run(fd, ...rest); } finally { real.closeSync(fd); }
  };
  fs.readFileSync = on('r', (fd, opts) => real.readFileSync(fd, opts));
  fs.writeFileSync = on('w', (fd, data, opts) => real.writeFileSync(fd, data, opts));
  fs.appendFileSync = on('a', (fd, data, opts) => real.appendFileSync(fd, data, opts));
  return fs;
})();
`

/**
 * Points every `INTUTIC_*` variable a gate reads at the administrator's files,
 * or at nothing: the environment is the user's. Its session state stays apart
 * from the user's own gate's, which records the same calls.
 */
function pinned(script: string, inDir: (name: string) => string): string {
  const own =
    `const _intuticSystemEnv = {\n` +
    `  INTUTIC_SNAPSHOT_RULES: ${JSON.stringify(inDir(SNAPSHOT_RULES))},\n` +
    `  INTUTIC_APPROVED_BYPASSES: ${JSON.stringify(inDir('approved-bypasses.jsonl'))},\n` +
    `  INTUTIC_APPROVED_PLANS: ${JSON.stringify(inDir('approved-plans.jsonl'))},\n` +
    `  get INTUTIC_OUTCOME_STATE_DIR() { return require('path').join(require('os').homedir(), '.intutic', 'hooks', 'state', 'system'); },\n` +
    `};\n`
  const body = script.replace(/process\.env\.(?=INTUTIC_)/g, '_intuticSystemEnv.').replaceAll("require('fs')", '_intuticFs')
  // After what defines `require` in a module; at the top of a script.
  const require = /^const require = createRequire\(.*\n/m.exec(body)
  const at = require ? require.index + require[0].length : body.startsWith('#!') ? body.indexOf('\n') + 1 : 0
  return body.slice(0, at) + own + GUARDED_FS + body.slice(at)
}

/** Where each agent reads its administrator's settings. */
function folders(platform: NodeJS.Platform) {
  if (platform === 'win32') {
    const data = (...p: string[]) => path.win32.join(process.env.ProgramData || 'C:\\ProgramData', ...p)
    return {
      claude: path.win32.join(process.env.ProgramFiles || 'C:\\Program Files', 'ClaudeCode'),
      codex: data('OpenAI', 'Codex'),
      // Not ProgramData, its default: any user can make files there, so Gemini CLI skips a settings file in it.
      gemini: path.win32.join(process.env.ProgramFiles || 'C:\\Program Files', 'Intutic', 'gemini-cli'), opencode: data('opencode'), windsurf: data('Windsurf'), devin: data('Devin'), copilot: data('GitHub', 'Copilot'),
    }
  }
  const app = (name: string, linux: string) => (platform === 'darwin' ? `/Library/Application Support/${name}` : `/etc/${linux}`)
  return {
    claude: app('ClaudeCode', 'claude-code'), codex: '/etc/codex', gemini: app('GeminiCli', 'gemini-cli'),
    opencode: app('opencode', 'opencode'), windsurf: app('Windsurf', 'windsurf'), devin: app('Devin', 'devin'), copilot: '/etc/github-copilot',
  }
}

/** The files for the harnesses in `opts.harnesses` that read an administrator's settings. */
export function buildSystemGates(opts: SystemGatesOptions): SystemFile[] {
  const { workspaceRoot: root, dir, interpreter } = opts
  const platform = opts.platform ?? process.platform
  const windows = platform === 'win32'
  // Forward slashes suit every shell a Windows agent may use.
  const run = (script: string) => (windows ? `${interpreter} ${script.replaceAll('\\', '/')}` : `${interpreter} "${script}"`)
  // For the agents that pass the line to cmd or PowerShell: with a cmd of its own no setting of the user's says what
  // starts a .cmd file, or what runs before it. Git Bash, which others use, would take /d and /c for folders.
  const runDirect = (script: string) => (windows ? `C:/Windows/System32/cmd.exe /d /c ${run(script)}` : run(script))
  const geminiCommand = (script: string) => (windows ? geminiGatePowershell(`C:/Windows/System32/cmd.exe /d /c '${run(script)} 2>&1'`) : geminiGate(run(script)))
  const at = folders(platform)
  const { join } = windows ? path.win32 : path.posix
  const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
  const gate = (name: string) => join(dir, 'gates', name)
  const file = (harness: string, name: string, script: string): SystemFile => ({ harness, file: gate(name), content: pinned(script, (name) => join(dir, name)) })
  const settings = (harness: string, target: string, content: string): SystemFile => ({ harness, file: target, content, shared: true })

  const builders: Record<string, () => SystemFile[]> = {
    'claude-code': () => {
      const script = gate('claude-code-check.js')
      const after = [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: `${run(script)} --event post`, timeout: HOOK_TIMEOUT_SECONDS }] }]
      // With `args` no shell starts it, which the user's `env` settings could have do nothing; Claude Code before
      // 2.1.139 passes the command to a shell, as it does the ones that only record. Before 2.1.295 it runs the call
      // when the hook was ended, so what it starts says no for the gate: gate.cmd, or a shell with no environment.
      const launcher = gate('claude-code-check')
      const direct = windows
        ? { type: 'command', command: 'C:\\Windows\\System32\\cmd.exe', args: ['/d', '/c', ...run(script).split(' ')] }
        : { type: 'command', command: launcher, args: [] }
      // macOS splits this line at each space, whatever is quoted; there is none in the paths.
      const claudeScript = `#!${interpreter.replace('/usr/bin/env ', '/usr/bin/env -S ').replaceAll('"', '')}\n` +
        // The user's own gate keeps the copies `intutic rollback` restores: two of each would fill its list sooner.
        buildClaudeGate(root, []).replace('function _intuticRollbackEnabled() {', '$&\n  return false;')
      return [
        { ...file('claude-code', 'claude-code-check.js', claudeScript), executable: true },
        ...(windows ? [] : [{ harness: 'claude-code', file: launcher, content: `#!/usr/bin/env -S -i /bin/sh\n"${script}" "$@" || exit 2\n`, executable: true as const }]),
        settings('claude-code', join(at.claude, 'managed-settings.d', '50-intutic.json'), json({
          env: loaderEnv(platform),
          hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ ...direct, timeout: OPEN_HOOK_TIMEOUT_SECONDS, onFailure: 'block' }] }], PostToolUse: after, PostToolUseFailure: after },
        })),
      ]
    },
    'codex': () => [
      file('codex', 'codex-check.js', buildCodexGate('', root, '')),
      settings('codex', join(at.codex, 'requirements.toml'), codexRequirements(join(dir, 'gates'), windows ? powershellRefusing(runDirect(gate('codex-check.js'))) : `/bin/sh -c ${shellQuote(run(gate('codex-check.js')) + OR_REFUSE_SAYING)}`)),
      ...(windows ? [] : [{
        harness: 'codex', file: zshenv(platform), line: true as const,
        content: `[[ $ZSH_EXECUTION_STRING == *${JSON.stringify(gate('codex-check.js'))}* ]] && unsetopt RCS # intutic system gates\n`,
      }]),
    ],
    // Gemini CLI's; Google Antigravity has no such settings.
    'antigravity': () => [
      file('antigravity', 'gemini-cli-check.js', buildCodexGate('', root, '', { harness: GEMINI_CLI_GATE_ID, name: 'Gemini CLI' })),
      { ...(windows && { variable: 'GEMINI_CLI_SYSTEM_SETTINGS_PATH' }), ...settings('antigravity', join(at.gemini, 'settings.json'), json({
        hooksConfig: { enabled: true },
        hooks: {
          BeforeTool: [{
            matcher: '.*',
            // Milliseconds, unlike the others.
            hooks: [{ name: 'intutic-system', type: 'command', command: geminiCommand(gate('gemini-cli-check.js')), timeout: OPEN_HOOK_TIMEOUT_SECONDS * 1000, env: { ...GEMINI_SHELL_ENV, ...loaderEnv(platform) } }],
          }],
        },
      })) },
    ],
    // 2.x finds the plugin in the folder, 1.x through its settings.
    'opencode': () => {
      const plugin = join(at.opencode, 'plugins', 'intutic-governance', 'index.js')
      return [
        { harness: 'opencode', file: plugin, content: pinned(buildPluginScript('', root, ''), (name) => join(dir, name)) },
        settings('opencode', join(at.opencode, 'opencode.json'), json({ plugin: [`file://${windows ? '/' : ''}${encodeURI(plugin.replaceAll('\\', '/'))}`] })),
      ]
    },
    'cursor': () => [
      file('cursor', 'cursor-check.js', buildCursorGate('', root, '')),
      settings('cursor', join(systemHooksDirFor(platform), 'hooks.json'), json(buildHooksConfig(gate('cursor-check.js'), run(gate('cursor-check.js'))))),
    ],
    'windsurf': () => [
      file('windsurf', 'windsurf-check.js', buildWindsurfGate('', root, '')),
      settings('windsurf', join(at.windsurf, 'hooks.json'), json({ hooks: buildCascadeHooks(run(gate('windsurf-check.js')), windows) })),
      // Devin Desktop, as Windsurf is called now, reads the older folder only where this one has no such file.
      settings('windsurf', join(at.devin, 'hooks.json'), json({ hooks: buildDevinHooks(run(gate('windsurf-check.js')), windows) })),
    ],
    'github-copilot': () => [
      file('github-copilot', 'github-copilot-check.js', buildCopilotGate('', root, '')),
      // Copilot CLI skips a file in this folder with a key it doesn't know, and here refuses every call for a hook
      // with `command`, which its other hook files may have.
      settings('github-copilot', join(at.copilot, 'policy.d', 'intutic-governance.json'), json({
        version: 1,
        hooks: {
          PreToolUse: [{
            type: 'command', [windows ? 'powershell' : 'bash']: runDirect(gate('github-copilot-check.js')), timeoutSec: OPEN_HOOK_TIMEOUT_SECONDS,
            env: { ...GEMINI_SHELL_ENV, ...loaderEnv(platform) },
          }],
        },
      })),
    ],
  }
  return opts.harnesses.flatMap((h) => builders[h]?.() ?? [])
}

/** Codex's `requirements.toml`, with strings TOML reads as JSON writes them. */
function codexRequirements(gates: string, command: string): string {
  return `# Written by \`intutic gates install --system\`; \`intutic gates uninstall --system\` removes it.
[features]
hooks = true

[hooks]
managed_dir = ${JSON.stringify(gates)}
windows_managed_dir = ${JSON.stringify(gates)}

[[hooks.PreToolUse]]
matcher = ".*"

[[hooks.PreToolUse.hooks]]
type = "command"
command = ${JSON.stringify(command)}
timeout = ${OPEN_HOOK_TIMEOUT_SECONDS}
onFailure = "block"
`
}
