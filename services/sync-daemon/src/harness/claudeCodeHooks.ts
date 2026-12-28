/**
 * claudeCodeHooks.ts — Claude Code PreToolUse hook generator.
 *
 * Compiles SOP evaluation criteria and high risk tools into native Claude Code
 * settings.json configurations (both permissions.deny rules and PreToolUse hooks).
 * Writes configurations locally to the workspace and globally to ~/.claude/.
 *
 * HLD §3.14 — Three-Tier Defense Cascade (Tier 1 Native Gating)
 *
 * @module
 */

import * as node_fs from 'node:fs/promises'
import * as node_path from 'node:path'
import * as node_os from 'node:os'
import { z } from 'zod'
import type { SyncSopEntry } from '@intutic/shared-types'
import { createLogger } from '@intutic/logger'
import { HOOK_TIMEOUT_SECONDS, OPEN_HOOK_TIMEOUT_SECONDS } from '@intutic/shared-types'
import { emitJsGate, emitJsFailClosedPrelude,
  emitPreImageCapture,
  REVIEW_REQUESTS_BASENAME as GATE_REVIEW_REQUESTS_BASENAME,
  REVIEW_REQUESTS_LOG as GATE_REVIEW_REQUESTS_LOG,
  REVIEW_REQUEST_VERSION as GATE_REVIEW_REQUEST_VERSION,
} from './gateBody.js'
import { REDACTOR_JS_SOURCE } from './holdRedaction.js'
import { readJsonObjectForMerge } from './jsonMergeTarget.js'
import { keepOriginal, noteWritten, readOriginal, writeGateFile } from '../disconnect/originals.js'
import { runsGate } from '../disconnect/recognise.js'
import { recordGateSightings } from './gateSightings.js'
import { writeFileAtomic } from '../lib/atomicWrite.js'
import { orRefuse } from '../lib/gateBash.js'
import { hookHostFallback } from '../lib/hookHost.js'

const log = createLogger('sync-claude-hooks')

/**
 * Coerces an unvalidated settings value to a string array, dropping anything else.
 *
 * `settings.json` is a file the user edits by hand, so `permissions.deny` being
 * an array of strings is a convention, not a guarantee. Spreading a bare string
 * would splice it into the deny list one character at a time.
 */
function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}


/** Path to the local hook event log file appended by generated hook scripts. */
export const HOOK_EVENTS_LOG = '.intutic/events/hook-events.jsonl'

/**
 * The hold record's file and version live in gateBody.ts since v8, beside the
 * one hold branch every gate shares; re-exported here because the drain and
 * its callers import them from this module.
 */
export const REVIEW_REQUESTS_BASENAME = GATE_REVIEW_REQUESTS_BASENAME
export const REVIEW_REQUESTS_LOG = GATE_REVIEW_REQUESTS_LOG
export const REVIEW_REQUEST_VERSION = GATE_REVIEW_REQUEST_VERSION

// Zod schema to parse SOP evaluation criteria and tool restrictions
/**
 * Keeps the strings and drops everything else, instead of rejecting the array.
 *
 * `z.array(z.string())` fails the WHOLE object on one bad element, and
 * `safeParse` failing here discards the entire block — every valid pattern and
 * every valid hold along with the one bad entry. That is the log drain's old
 * failure one layer down: a batch rejected as a unit because of a single member,
 * with the loss silent.
 *
 * A malformed entry is dropped and the rest of the policy still compiles.
 */
const stringList = z.preprocess(
  (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : v),
  z.array(z.string()).default([]),
)

export const SopHookConstraintsSchema = z.object({
  highRiskTools: stringList,
  patterns: stringList,
  /**
   * Actions that must not run until a human has approved the run.
   *
   * Distinct from `patterns`, which is a permanent denial. This is a *hold*: the
   * action is legitimate, and someone wants to see it before it happens.
   *
   * This is the half of the review gate that is genuinely pre-execution. The
   * proxy can only refuse the request *after* a harness has already run the tool
   * — it sees the call in the next message. The hook runs before, so declaring
   * `action:deploy` here stops the push itself, not merely everything after it.
   */
  reviewBefore: stringList,
})

export type SopHookConstraints = z.infer<typeof SopHookConstraintsSchema>

/**
 * Extracts constraints from SOP registry entries.
 * Looks inside SOP markdown content for structured JSON/YAML blocks or parses settings.
 */
/**
 * The front-matter key this harness re-parses, lowercased once.
 *
 * The Rust side owns this directive; the TS side reads it a second time because
 * the two gates run in different runtimes with no shared parser, and a fixture
 * test pins them together.
 */
const REVIEW_BEFORE_KEY = 'review_before:'

/**
 * Strip surrounding quotes and brackets in one linear pass.
 *
 * Replaces `/^["'[]+|["'\]]+$/g`, which CodeQL flagged as polynomial: the
 * trailing alternative is `+` anchored to end-of-string, so a token that is a
 * long run of quote characters and never reaches the end makes the engine
 * retry from every position. `content` is SOP text, and an agent that can write
 * a SOP file chooses it — so that was a denial of service against the daemon
 * doing the governing.
 *
 * Mirrors Rust's `trim_matches(['"', '\'', '[', ']'])` in `sops.rs`, which is
 * what this parser is pinned against, and which was never a regex.
 */
function trimQuotesAndBrackets(value: string): string {
  const isTrimmable = (c: string): boolean =>
    c === '"' || c === "'" || c === '[' || c === ']'
  let start = 0
  let end = value.length
  while (start < end && isTrimmable(value[start]!)) start++
  while (end > start && isTrimmable(value[end - 1]!)) end--
  return value.slice(start, end)
}

export function parseSopConstraints(
  sops: SyncSopEntry[],
  settings?: Record<string, unknown> | import('@intutic/shared-types').WorkspaceSettings,
): SopHookConstraints {
  const highRiskToolsSet = new Set<string>()
  const patternsSet = new Set<string>()
  const reviewBeforeSet = new Set<string>()

  // 1. Parse from workspace settings if present
  // Treat settings as Record<string, unknown> for legacy field access (highRiskTools, patterns)
  if (settings) {
    const s = settings as Record<string, unknown>
    if (Array.isArray(s['highRiskTools'])) {
      (s['highRiskTools'] as unknown[]).forEach((t) => typeof t === 'string' && highRiskToolsSet.add(t))
    }
    if (Array.isArray(s['patterns'])) {
      (s['patterns'] as unknown[]).forEach((p) => typeof p === 'string' && patternsSet.add(p))
    }
    // Same omission, second delivery path. Settings and the SOP block are both
    // ways the control plane hands down a constraint; dropping it in one of them
    // makes the behaviour depend on which route happened to carry it.
    if (Array.isArray(s['reviewBefore'])) {
      (s['reviewBefore'] as unknown[]).forEach((r) => typeof r === 'string' && reviewBeforeSet.add(r))
    }
  }

  // 2. Parse from SOP content
  for (const sop of sops) {
    const content = sop.content

    const startIdx = content.indexOf('```json')
    if (startIdx !== -1) {
      const jsonStart = content.indexOf('\n', startIdx)
      const endIdx = content.indexOf('```', jsonStart !== -1 ? jsonStart : startIdx + 7)
      if (jsonStart !== -1 && endIdx !== -1 && endIdx > jsonStart) {
        const jsonText = content.slice(jsonStart + 1, endIdx).trim()
        try {
          const parsed = JSON.parse(jsonText)
          const validated = SopHookConstraintsSchema.safeParse(parsed)
          if (validated.success) {
            validated.data.highRiskTools.forEach((t) => highRiskToolsSet.add(t))
            validated.data.patterns.forEach((p) => patternsSet.add(p))
            // `reviewBefore` was declared on the schema, validated here, and
            // then not copied — so a hold delivered through this block parsed
            // clean and reached nothing. Only the front-matter `review_before:`
            // line ever populated the set.
            //
            // This block is the seam the learning loop writes through, so the
            // omission was the difference between a learned rule enforcing and
            // a learned rule being reported as installed while doing nothing.
            validated.data.reviewBefore.forEach((r) => reviewBeforeSet.add(r))
          }
        } catch {
          // Ignore parsing failures
        }
      }
    }

    // Also look for inline patterns
    // e.g., "Blacklist Pattern: rm -rf"
    const patternRegexes = [/Blacklist Pattern:\s*`?([^`\n]+)`?/gi, /Deny Pattern:\s*`?([^`\n]+)`?/gi]
    for (const regex of patternRegexes) {
      let match
      while ((match = regex.exec(content)) !== null) {
        if (match[1]) {
          patternsSet.add(match[1].trim())
        }
      }
    }

    // e.g., "High Risk Tool: Bash"
    const toolRegex = /High Risk Tool:\s*`?([^`\n]+)`?/gi
    let toolMatch
    while ((toolMatch = toolRegex.exec(content)) !== null) {
      if (toolMatch[1]) {
        highRiskToolsSet.add(toolMatch[1].trim())
      }
    }

    // `review_before:` front matter.
    //
    // The same directive the proxy reads from `.intutic/sops/*.md`, parsed a
    // second time here because the two gates live in different runtimes and
    // there is no shared parser. Kept deliberately simple — one comma-separated
    // line — and pinned against the Rust side by a fixture test, because two
    // parsers for one directive is exactly how a rule ends up enforced at one
    // gate and silently ignored at the other.
    //
    // Scanned line by line rather than with `/^\s*review_before:\s*(.+)$/gim`,
    // and trimmed with a linear pass rather than `/^["'[]+|["'\]]+$/g`. Both
    // regexes were polynomial on input this function does not control: `content`
    // is SOP file text, and an agent that can write a SOP file chooses it. A run
    // of whitespace that never reaches `review_before:` makes the first
    // backtrack from every start position, and a run of quotes that never
    // reaches end-of-string does the same to the second — so a crafted SOP could
    // hang the sync daemon, which is the process enforcing governance.
    //
    // The replacement is also closer to the Rust side it is pinned against:
    // `sops.rs` uses `trim()` and `trim_matches(['"', '\'', '[', ']'])`, neither
    // of which is a regex.
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trimStart()
      if (!line.toLowerCase().startsWith(REVIEW_BEFORE_KEY)) continue
      for (const token of line.slice(REVIEW_BEFORE_KEY.length).split(',')) {
        const cleaned = trimQuotesAndBrackets(token.trim())
        if (cleaned) reviewBeforeSet.add(cleaned)
      }
    }
  }

  return {
    highRiskTools: Array.from(highRiskToolsSet),
    patterns: Array.from(patternsSet),
    reviewBefore: Array.from(reviewBeforeSet),
  }
}

/** The gate script Claude Code's hooks run. `patterns` are the SOPs' command patterns ({@link parseSopConstraints}). */
export function buildClaudeGate(
  workspaceRoot: string,
  patterns: readonly string[],
  controlPlaneUrl?: string,
  workspaceId = '',
  harnessType = 'claude-code',
): string {
  const eventsDir = node_path.join(workspaceRoot, '.intutic', 'events')
  const hookEventsLog = node_path.join(eventsDir, 'hook-events.jsonl')
  // Where the hook records a review hold. The daemon watches this directory
  // already, so no new watcher is needed to notice one.
  //
  // Append-only JSONL, not a single `.json`. It was one file written with
  // `writeFileSync`, so a second hold in the same drain window silently
  // destroyed the first — and holds cluster, because an agent that trips one
  // review rule usually trips it again on the next step.
  const reviewRequestFile = node_path.join(eventsDir, REVIEW_REQUESTS_BASENAME)

  return `
/**
 * Intutic PreToolUse execution gate.
 * Auto-generated by intutic sync-daemon. DO NOT EDIT.
 *
 * Governance events are appended to .intutic/events/hook-events.jsonl
 * and drained to the control plane by the sync-daemon on each cycle.
 * Control plane: ${hookHostFallback(controlPlaneUrl) || 'none configured'}
 */
${emitJsFailClosedPrelude({ harness: 'claude-code', contract: 'exit2' })}
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const https = require('https');

// ── Runtime credentials (sourced from ~/.intutic/env/runtime.env at invocation time) ──
const _runtimeEnvPath = path.join(os.homedir(), '.intutic', 'env', 'runtime.env');
let _intuticHost = ${JSON.stringify(hookHostFallback(controlPlaneUrl))}, _intuticKey = '', _intuticWsId = ${JSON.stringify(workspaceId)};
try {
  fs.readFileSync(_runtimeEnvPath, 'utf-8').split('\\n').forEach(line => {
    const eq = line.indexOf('='); if (eq < 0) return;
    const k = line.slice(0, eq).trim(), v = line.slice(eq + 1).trim();
    if (k === 'INTUTIC_HOST' && v) _intuticHost = v;
    if (k === 'INTUTIC_API_KEY' && v) _intuticKey = v;
    if (k === 'INTUTIC_WORKSPACE_ID' && v) _intuticWsId = v;
  });
} catch { /* runtime.env not yet written — use defaults */ }

// Governance-sensitive paths and command shapes that no agent may reach.
//
// This block used to be hand-built here, and it read \`...UNIVERSAL_PROTECTED_PATHS,\`
// with no \${} — so the identifier was emitted as literal source text into a
// script that never imports it. Node threw ReferenceError on line 30 of the
// generated file, before the gate did anything: the protected-path check, the
// shell-bypass check and the review_before hold were all dead for Claude Code,
// the harness most people run. A PreToolUse hook exiting 1 is a hook error, not
// a block, so tool calls proceeded ungoverned and nothing said so.
//
// It is emitted from harness/gateBody.ts now. That does not make the escaping
// easier; it makes there be one of it, with one set of tests.
${emitPreImageCapture()}
${emitJsGate({ harness: 'claude-code', contract: 'exit2', reviewRequestFile, ask: 'claude-pretooluse' })}
${REDACTOR_JS_SOURCE}

/**
 * Appends a governance event to the local hook-events log.
 * Uses synchronous append (O_APPEND is atomic for single-write < PIPE_BUF).
 * The sync-daemon drains this file on each cycle and POSTs to the control plane.
 */
function logEvent(verdict, toolName, reason, sessionId) {
  try {
    const ts = new Date().toISOString();
    const incidentId = crypto.createHash('sha1').update(ts + toolName + _intuticWsId).digest('hex').slice(0, 16);
    // The event's id: random, made once here, and resent with the line it is
    // written into, so the control plane processes the event once.
    const eventId = crypto.randomBytes(16).toString('hex');
    const entry = JSON.stringify({
      // Passed through, not collapsed to two values: the advisory tier emits
      // 'tool_flagged', and a ternary here silently recorded it as an allow.
      event: verdict,
      toolName,
      reason: reason || '',
      workspaceId: _intuticWsId,
      harnessType: ${JSON.stringify(harnessType)},
      timestamp: ts,
      incidentId,
      eventId,
      // Claude Code's PreToolUse contract puts session_id on stdin;
      // it was parsed and dropped, so trust decay and enforcement logging fell
      // back to the synthetic per-workspace session and could never attribute
      // a block to the person whose agent made it.
      ...(sessionId ? { sessionId } : {}),
    }) + '\\n';
    // Path B: reliable file append (sync-daemon drains on FSEvents change)
    fs.appendFileSync(${JSON.stringify(hookEventsLog)}, entry, { flag: 'a' });
    // Path A: fire-and-forget HTTP POST (near-real-time dashboard, non-blocking)
    if (_intuticKey) {
      try {
        const body = JSON.stringify({ events: [JSON.parse(entry)] });
        const urlObj = new URL('/api/v1/hook-events', _intuticHost);
        const isHttps = urlObj.protocol === 'https:';
        const mod = isHttps ? https : require('http');
        const req = mod.request({
          hostname: urlObj.hostname,
          port: urlObj.port || (isHttps ? 443 : 80),
          path: urlObj.pathname,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            'Authorization': 'Bearer ' + _intuticKey,
          },
        });
        req.on('error', () => { /* fire-and-forget — ignore errors */ });
        req.write(body);
        req.end();
      } catch { /* never crash the hook */ }
    }
  } catch { /* never crash the hook */ }
}

// Review holds (\`review_before:\` / \`REQUIRE_APPROVAL:\`) are evaluated by the
// shared gate above since gate body v8: a \`hold\` rule in the policy snapshot
// refuses the call, records it to .intutic/events/review-requests.jsonl for
// the daemon to drain, and honours an exact, unexpired approved bypass from
// ~/.intutic/hooks/approved-bypasses.jsonl. The bespoke copy of that logic
// this file used to carry — the one no other harness had — is gone.

// Read stdin containing Claude's tool context
let inputData = '';
process.stdin.on('data', (chunk) => { inputData += chunk; });
process.stdin.on('end', async () => {
  // A post-tool invocation (gate body v23): record the result, never refuse.
  if (_intuticPostMode) {
    try {
      const ctx = JSON.parse(inputData);
      const failed = ctx.hook_event_name === 'PostToolUseFailure';
      const resp = ctx.tool_response && typeof ctx.tool_response === 'object' ? ctx.tool_response : {};
      const output = failed
        ? String(ctx.error || '')
        : String(resp.stdout || '') + '\\n' + String(resp.stderr || '');
      intuticRecordOutcome(String(ctx.session_id || ctx.sessionId || ''), ctx.tool_name || ctx.toolName || '',
        ctx.tool_input || ctx.toolInput || {}, { isError: failed || resp.interrupted === true, output: output });
    } catch (e) { /* a result that does not read records nothing */ }
    process.exit(0);
  }
  try {
    const ctx = JSON.parse(inputData);
    // An envelope carrying none of the tool fields extracts to empty strings,
    // which match no rule — an allow. Refused instead; see the guard itself.
    intuticGuardEnvelope(ctx, ['tool_name', 'toolName', 'tool_input', 'toolInput'],
      (v, t, r) => logEvent(v, t, r, String(ctx.session_id || ctx.sessionId || '')));
    const toolName = (ctx.tool_name || ctx.toolName || '').toLowerCase();
    // Case preserved for review matching: an operator writes \`review_before: Write\`,
    // and the harness calls the tool \`Write\`. PowerShell and Monitor are Bash to the
    // rules: Claude Code runs a shell command with any of the three.
    const rawToolName = ['powershell', 'monitor'].includes(toolName) ? 'Bash' : ctx.tool_name || ctx.toolName || '';
    const sessionId = ctx.session_id || ctx.sessionId || '';
    const toolInput = ctx.tool_input || ctx.toolInput || {};
    const toolInputStr = JSON.stringify(toolInput);
    // Read once for the blacklist below, which a pattern found as written
    // fires, and one found with the keys it names in key position ("command":)
    // spelled as it spells them (scopeReadings): a tool that reads keys
    // whatever their case runs COMMAND as command. A bare word is text.
    const toolInputArgs = intuticRuleLib.argTexts(toolInputStr);

    // Protected paths and shell-bypass patterns, from the shared gate.
    //
    // Both checks used to be gated on the tool name: paths only for
    // edit/write/multiedit, commands only for a fixed list of five shell tool
    // names. Any tool outside those lists walked past both. The shared gate keys
    // on the *arguments* instead, so a tool name nobody anticipated is no longer
    // a way through.
    // Each key in any letter case, every spelling of it (intuticArg).
    const targetPath = intuticArg(toolInput, ['path', 'file_path', 'filepath', 'new_path', 'target', 'notebook_path']);
    const shellCmd = intuticArg(toolInput, ['command', 'cmd', 'script']);
    // 2. Review holds: handled inside the shared gate (gate body v8) — see
    //    the note above the stdin handler.

    // 3. SOP-compiled pattern blacklist: deterministic, so it runs after the
    //    shared gate's own tiers and before any decide rule asks the engine.
    const patterns = ${JSON.stringify(patterns)};
    const patternBlacklist = () => {
      for (const pattern of patterns) {
        if (toolInputStr.includes(pattern) || intuticRuleLib.readings(intuticRuleLib.keySpellings(Array.from(pattern)),
          toolInputArgs).some((t) => t.includes(pattern))) {
          const reason = \`Policy violation matching pattern: "\${pattern}"\`;
          console.error(\`[Intutic Guardrail] Blocked execution of tool "\${toolName}" due to \${reason}\`);
          logEvent('tool_blocked', toolName, reason, sessionId);
          process.exit(2);
        }
      }
    };
    await intuticGateWithDecide(rawToolName, targetPath, shellCmd,
      (v, t, r) => logEvent(v, t, r, sessionId), _intuticWsId, toolInput, sessionId,
      { before: patternBlacklist, cwd: ctx.cwd || process.cwd() });

    logEvent('tool_allowed', toolName, '', sessionId);
    process.exit(0);
  } catch (err) {
    // Fail CLOSED — any hook execution error blocks the tool call.
    // The sync daemon will rewrite this hook on the next sync cycle.
    console.error('[Intutic Guardrail] Hook error (blocking for safety):', err);
    logEvent('tool_blocked', 'unknown', String(err), '');
    process.exit(2);
  }
});
`.trim()
}

/**
 * The gate as Claude Code starts it to decide a call. Quoted: a workspace path
 * with a space in it split the command, and a hook that cannot start is an
 * error, not a block.
 */
export const claudeGateCommand = (script: string): string => orRefuse(`node ${JSON.stringify(script)}`)

/**
 * Compiles constraints into Claude Code settings.json format and writes it.
 *
 * @param workspaceRoot    - Workspace root path.
 * @param sops             - The sync SOP list.
 * @param settings         - Passthrough settings.
 * @param controlPlaneUrl  - Control plane base URL embedded into the hook events log path comment.
 * @param workspaceId      - Workspace ID embedded into hook event payloads.
 * @param harnessType      - Harness type tag written into each hook event.
 */
export async function updatePreToolUseHooks(
  workspaceRoot: string,
  sops: SyncSopEntry[],
  settings?: Record<string, unknown> | import('@intutic/shared-types').WorkspaceSettings,
  controlPlaneUrl?: string,
  workspaceId?: string,
  harnessType = 'claude-code',
): Promise<void> {
  const constraints = parseSopConstraints(sops, settings)

  log.info(
    { action: 'update_hooks', toolCount: constraints.highRiskTools.length, patternCount: constraints.patterns.length },
    'Compiling PreToolUse hook configurations for Claude Code'
  )

  // Build the permissions.deny rules and hooks structure
  const denyRules: string[] = []

  // High risk tools deny rules
  for (const tool of constraints.highRiskTools) {
    denyRules.push(tool)
    if (tool === 'Bash') denyRules.push('PowerShell', 'Monitor')
  }

  // Pattern-based deny rules (e.g. Bash(rm -rf *))
  for (const pattern of constraints.patterns) {
    denyRules.push(`Bash(*${pattern}*)`)
  }

  // Build settings object matching Claude Code schema.
  // We hook the shell and the file-modification tools. A `Bash` entry
  // covers neither PowerShell, a tool beside it on Windows and on by default,
  // nor, before Claude Code 2.1.314, Monitor, which runs a command in the background.
  const hookEntry = (matcher: string) => ({
    matcher,
    hooks: [
      {
        type: 'command',
        command: claudeGateCommand(node_path.join(workspaceRoot, '.intutic', 'hooks', 'claude-code-check.js')),
        timeout: OPEN_HOOK_TIMEOUT_SECONDS,
        // Claude Code 2.1.295 and later refuse the call when the hook is ended, crashes, times out or cannot start.
        // An earlier one ignores the key: the command says no then, and the timeout is long.
        onFailure: 'block',
        statusMessage: 'Verifying tool execution against Intutic SOP policy...',
      },
    ],
  })
  // The post-tool registration (gate body v23): the same script with
  // `--event post` records a Bash test run's outcome for the session, so a
  // `requires_before: action:run_tests[ok] -> …` rule can be met. The shells
  // only: the outcome is a shell result. Claude Code fires PostToolUse when the
  // command exited 0 and PostToolUseFailure, with `error` starting
  // `Exit code N`, when it did not (captured from Claude Code 2.1.233,
  // __tests__/fixtures/post-tool/claude-code.json). The handler always exits 0:
  // an exit 2 from a post-tool hook would be fed back to the model.
  const postEntry = () => ({
    matcher: 'Bash|PowerShell',
    hooks: [
      {
        type: 'command',
        command: `node ${JSON.stringify(node_path.join(workspaceRoot, '.intutic', 'hooks', 'claude-code-check.js'))} --event post`,
        timeout: HOOK_TIMEOUT_SECONDS,
      },
    ],
  })

  const newSettings = {
    permissions: {
      deny: denyRules,
    },
    hooks: {
      PreToolUse: [
        hookEntry('Bash'),
        hookEntry('PowerShell'),
        hookEntry('Monitor'),
        hookEntry('Edit'),
        hookEntry('Write'),
        hookEntry('MultiEdit'),
        hookEntry('NotebookEdit'),
        // M3: Claude Code names an MCP tool call `mcp__<server>__<tool>` —
        // this matcher is what routes those calls into the same gate script
        // at all. The gate body itself (gateBody.ts) is what actually
        // understands the shape once it arrives — the MCP registry and
        // allowlist checks and any `mcp__github__.*`-shaped SOP rule all need
        // this matcher present to ever see the call.
        hookEntry('mcp__.*'),
      ],
      PostToolUse: [postEntry()],
      PostToolUseFailure: [postEntry()],
    },
  }

  // Create hook script locally in workspace root (.intutic/hooks/pre-tool-check.js)
  const hookScriptDir = node_path.join(workspaceRoot, '.intutic', 'hooks')
  await node_fs.mkdir(hookScriptDir, { recursive: true })

  // Ensure hook events log directory exists
  const hookEventsDir = node_path.join(workspaceRoot, '.intutic', 'events')
  await node_fs.mkdir(hookEventsDir, { recursive: true })
  const hookScriptContent = buildClaudeGate(workspaceRoot, constraints.patterns, controlPlaneUrl, workspaceId, harnessType)

  // Named after its writer. This and cursorHooks both emitted
  // `pre-tool-check.js` into `<root>/.intutic/hooks/`, so on any machine running
  // both harnesses the second writer silently overwrote the first and one
  // harness ran the other's gate. `generatedGateBehaviour.test.ts` asserts the
  // artifact set is a partition, so the collision cannot come back unnoticed.
  // Atomic: Claude Code blocks only on exit 2, so a hook that ran a
  // half-written gate and crashed would let the call through.
  await writeGateFile(node_path.join(hookScriptDir, 'claude-code-check.js'), workspaceRoot, hookScriptContent)

  // Write local settings config
  const localClaudeDir = node_path.join(workspaceRoot, '.claude')
  const localSettingsPath = node_path.join(localClaudeDir, 'settings.json')
  await keepOriginal(localSettingsPath, workspaceRoot)
  await node_fs.mkdir(localClaudeDir, { recursive: true })

  // A settings file that is not a plain JSON object is left untouched (and
  // reported) rather than replaced with only the Intutic keys.
  const existingLocal = await readJsonObjectForMerge(localSettingsPath)
  if (existingLocal !== null) {
    // The project's own deny rules stay. Only Intutic's are replaced: those an
    // earlier sync wrote (the ledger records each) give way to the current set.
    // This was `deny: denyRules`, which dropped every rule the project had.
    const earlier = (await readOriginal(localSettingsPath, workspaceRoot))?.meta?.['intuticDeny']
    const ours = new Set(toStringArray(earlier))
    const mergedLocal = {
      ...existingLocal,
      permissions: {
        ...(existingLocal.permissions as Record<string, unknown>),
        deny: Array.from(new Set([
          ...toStringArray((existingLocal.permissions as Record<string, unknown> | undefined)?.['deny']).filter((rule) => !ours.has(rule)),
          ...denyRules,
        ])),
      },
      hooks: {
        ...(existingLocal.hooks as Record<string, unknown>),
        PreToolUse: mergePreToolUse((existingLocal.hooks as Record<string, unknown> | undefined)?.['PreToolUse'], newSettings.hooks.PreToolUse),
        PostToolUse: mergePreToolUse((existingLocal.hooks as Record<string, unknown> | undefined)?.['PostToolUse'], newSettings.hooks.PostToolUse),
        PostToolUseFailure: mergePreToolUse((existingLocal.hooks as Record<string, unknown> | undefined)?.['PostToolUseFailure'], newSettings.hooks.PostToolUseFailure),
      },
    }
    await writeFileAtomic(localSettingsPath, JSON.stringify(mergedLocal, null, 2) + '\n', { followSymlink: true })
    await noteDenyRules(localSettingsPath, workspaceRoot, denyRules)
  }

  // Write global settings config ~/.claude/settings.json
  //
  // GUARD (bugfix): never touch the user's real global settings from a test
  // run. Vitest sets VITEST=1; without this guard, every run of
  // __tests__/harness/claudeCodeHooks.test.ts merged the MOCK SOP denies
  // (Bash/Write/rm -rf/…) into the developer's real ~/.claude/settings.json
  // and pointed global hooks at a mkdtemp dir the test then deleted —
  // leaving dead fail-closed hooks and a denied Bash/Write toolset.
  // INTUTIC_SKIP_GLOBAL_HOOKS=1 is an explicit opt-out for dev machines.
  if (process.env['VITEST'] || process.env['INTUTIC_SKIP_GLOBAL_HOOKS']) {
    log.info(
      { action: 'global_hooks_skipped' },
      'Skipping global ~/.claude settings write (test or opt-out environment)',
    )
    return
  }

  const globalClaudeDir = node_path.join(node_os.homedir(), '.claude')
  const globalSettingsPath = node_path.join(globalClaudeDir, 'settings.json')
  await keepOriginal(globalSettingsPath, workspaceRoot)
  await node_fs.mkdir(globalClaudeDir, { recursive: true })

  const existingGlobal = await readJsonObjectForMerge(globalSettingsPath)
  if (existingGlobal === null) return

  // Merge, prioritizing global user settings but updating permissions/hooks
  const mergedGlobal = {
    ...existingGlobal,
    permissions: {
      ...(existingGlobal.permissions as Record<string, unknown>),
      // `permissions` comes from the user's settings.json, so its shape is a
      // claim rather than a guarantee — narrow instead of asserting. A `deny`
      // that is not an array (someone hand-edited it to a string) would
      // otherwise spread character by character into the deny list.
      deny: Array.from(
        new Set([...toStringArray((existingGlobal.permissions as Record<string, unknown> | undefined)?.['deny']), ...denyRules]),
      ),
    },
    hooks: {
      ...(existingGlobal.hooks as Record<string, unknown>),
      PreToolUse: mergePreToolUse((existingGlobal.hooks as Record<string, unknown> | undefined)?.['PreToolUse'], newSettings.hooks.PreToolUse),
      PostToolUse: mergePreToolUse((existingGlobal.hooks as Record<string, unknown> | undefined)?.['PostToolUse'], newSettings.hooks.PostToolUse),
      PostToolUseFailure: mergePreToolUse((existingGlobal.hooks as Record<string, unknown> | undefined)?.['PostToolUseFailure'], newSettings.hooks.PostToolUseFailure),
    },
  }

  await writeFileAtomic(globalSettingsPath, JSON.stringify(mergedGlobal, null, 2) + '\n', { followSymlink: true })
  await noteDenyRules(globalSettingsPath, workspaceRoot, denyRules)
  log.info({ action: 'hooks_written' }, 'Successfully updated settings.json hooks globally and locally')
}

/**
 * Records, for `intutic disconnect`, every deny rule Intutic has put in a
 * settings file: the entries carry no marker, and a rule from an earlier
 * sync stays in the user file's union after the SOP that produced it is gone.
 */
async function noteDenyRules(settingsPath: string, workspaceRoot: string, denyRules: string[]): Promise<void> {
  const earlier = (await readOriginal(settingsPath, workspaceRoot))?.meta?.['intuticDeny']
  const all = new Set([...(Array.isArray(earlier) ? (earlier as string[]) : []), ...denyRules])
  await noteWritten(settingsPath, workspaceRoot, null, { intuticDeny: [...all] })
}

/**
 * A hook event's list to write (PreToolUse, and the post-tool events since
 * gate body v23): the user's own entries, then the Intutic
 * ones. An entry is Intutic's when every hook in it runs a gate this module
 * wrote (`claude-code-check.js`, or `pre-tool-check.js` from earlier
 * versions), so re-running replaces those instead of stacking copies, and a
 * hook the user registered survives every sync.
 */
function mergePreToolUse(existing: unknown, intutic: unknown[]): unknown[] {
  const isOurs = (entry: unknown): boolean => {
    if (typeof entry !== 'object' || entry === null) return false
    const inner = (entry as Record<string, unknown>)['hooks']
    return Array.isArray(inner) && inner.length > 0 && inner.every((h) => {
      const command = typeof h === 'object' && h !== null ? (h as Record<string, unknown>)['command'] : undefined
      return runsGate(command, 'claude-code-check.js') || runsGate(command, 'pre-tool-check.js')
    })
  }
  const kept = Array.isArray(existing) ? existing.filter((e) => !isOurs(e)) : []
  return [...kept, ...intutic]
}

// ─── Event Drain Helper ──────────────────────────────────────────────────────

/**
 * Drains the local hook-events log file and POSTs all accumulated governance
 * events to the control plane in a single batch request.
 *
 * Called by `intutic connect` when the log changes and on a 60-second timer. On success, the delivered lines are removed
 * from the log, and only those (see `dropDelivered`). On network failure, events remain in the log and will be
 * retried on the next cycle.
 *
 * @param workspaceRoot    - Workspace root (log file is at workspaceRoot/.intutic/events/hook-events.jsonl)
 * @param controlPlaneUrl  - Control plane base URL
 * @param apiKey           - Workspace API key (Bearer token)
 * @returns number of events drained (0 if log was empty or network failed)
 */
/**
 * Drains one append-only JSONL log to a control-plane endpoint.
 *
 * Extracted because there are two of these now — hook events and review holds —
 * and the delivery semantics below are the part that must not diverge. An earlier
 * bug was exactly that: a batch the control plane could never accept was retained
 * and re-sent every cycle, so the log never drained again and every later event
 * behind it was lost, silently. A second hand-written copy of this logic is a
 * second chance to get that wrong.
 *
 * The gates keep appending while a batch is in flight, so a delivered batch is
 * removed by {@link dropDelivered}, which keeps every byte written after the
 * read — truncating the file lost them. Calls for one log are serialised.
 *
 * @returns the number of records delivered; 0 on any failure.
 */
function drainJsonlLog(opts: DrainOptions): Promise<number> {
  const prior = drainsInFlight.get(opts.logPath) ?? Promise.resolve(0)
  const next = prior.catch(() => 0).then(() => drainOnce(opts))
  drainsInFlight.set(opts.logPath, next)
  return next.finally(() => {
    if (drainsInFlight.get(opts.logPath) === next) drainsInFlight.delete(opts.logPath)
  })
}

/**
 * The drain of each log path in progress in this process. Two drains of one
 * log at once (the file watcher and the timer firing together) would both
 * remove the same delivered bytes, and the second would remove events the
 * first had not read.
 */
const drainsInFlight = new Map<string, Promise<number>>()

/**
 * Removes the first `delivered` bytes of a log — the bytes a drain read and
 * then delivered or set aside — and keeps whatever the gates appended since.
 *
 * The log is renamed first, so an append from here on starts a fresh file, and
 * the bytes past `delivered` in the renamed one (appended while the batch was
 * in flight) are appended back. Those few lines can land after a line a gate
 * wrote in the instant between the two steps; the control plane orders by
 * nothing finer than arrival, and a gate's event carries its own timestamp.
 * What this cannot see is a gate that opened the file before the rename and
 * writes after the renamed file was read — a window of one `write` call.
 *
 * A daemon that dies between the rename and the unlink leaves the renamed file
 * behind; {@link recoverAside} puts it back at the start of the next drain.
 */
async function dropDelivered(logPath: string, delivered: number): Promise<void> {
  const aside = `${logPath}.draining`
  await node_fs.rename(logPath, aside)
  const all = await node_fs.readFile(aside)
  // Appended even when empty: the log stays in place for whatever watches it.
  await node_fs.appendFile(logPath, all.subarray(delivered))
  await node_fs.unlink(aside)
}

/**
 * Returns a renamed log a previous drain died holding to the live log. Its
 * delivered part, if any, is sent again: every event carries an `eventId`,
 * and the control plane processes each once.
 */
async function recoverAside(logPath: string): Promise<void> {
  const aside = `${logPath}.draining`
  let left: Buffer
  try {
    left = await node_fs.readFile(aside)
  } catch {
    return
  }
  if (left.length > 0) await node_fs.appendFile(logPath, left)
  await node_fs.unlink(aside)
}

interface DrainOptions {
  logPath: string
  endpoint: string
  apiKey: string
  /** Wraps the parsed records into the request body the endpoint expects. */
  bodyFor: (records: unknown[]) => unknown
  /** Noun used in log lines, e.g. "hook events". */
  label: string
  /** Sees every parsed batch before delivery, whether or not delivery then succeeds. */
  onRead?: (records: unknown[]) => Promise<void>
}

async function drainOnce(opts: DrainOptions): Promise<number> {
  await recoverAside(opts.logPath)
  let bytes: Buffer
  try {
    bytes = await node_fs.readFile(opts.logPath)
  } catch {
    return 0 // File doesn't exist yet — nothing to drain
  }
  const raw = bytes.toString('utf-8')

  const lines = raw.trim().split('\n').filter(Boolean)
  if (lines.length === 0) return 0

  const records: unknown[] = []
  for (const line of lines) {
    try {
      records.push(JSON.parse(line))
    } catch {
      log.warn({ line, label: opts.label }, 'Skipping malformed log line')
    }
  }

  if (records.length === 0) {
    await dropDelivered(opts.logPath, bytes.length)
    return 0
  }

  await opts.onRead?.(records)

  try {
    // Use native fetch (Node 18+ — required minimum for this monorepo)
    const response = await fetch(opts.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${opts.apiKey}`,
      },
      body: JSON.stringify(opts.bodyFor(records)),
      signal: AbortSignal.timeout(10_000),
    })

    if (response.ok) {
      // Remove what was delivered, and only that.
      await dropDelivered(opts.logPath, bytes.length)
      log.info({ count: records.length, label: opts.label }, 'Drained to control plane')
      return records.length
    }

    // A 4xx will never succeed on retry, and retaining the log means re-sending
    // the identical rejected batch on every cycle from now on. That does not
    // delay delivery of these records — it stops delivery of *all* later ones,
    // silently, because the log never drains again.
    //
    // This was live: adding an event type to the gates without adding it to the
    // control plane's enum made one ordinary advisory event poison every batch
    // behind it. The control plane now drops unknown events instead of
    // rejecting the batch, so this path should be unreachable for that cause —
    // but "should be unreachable" is exactly what was believed before, and the
    // cost of being wrong is the whole pipeline.
    //
    // So: move the batch aside rather than dropping or retrying it. Nothing is
    // lost, a human can inspect it, and the live log drains.
    if (response.status >= 400 && response.status < 500) {
      const rejectedPath = opts.logPath.replace(/\.jsonl$/, '.rejected.jsonl')
      let body = ''
      try {
        body = (await response.text()).slice(0, 500)
      } catch {
        // The status is the part that matters; a missing body must not throw here.
      }
      try {
        await node_fs.appendFile(rejectedPath, lines.join('\n') + '\n', 'utf-8')
        await dropDelivered(opts.logPath, bytes.length)
      } catch (err) {
        // If we cannot set it aside, retaining is better than losing it.
        log.error(
          { err, status: response.status, label: opts.label },
          'Could not quarantine rejected batch — retaining log',
        )
        return 0
      }
      log.error(
        { status: response.status, count: records.length, rejectedPath, body, label: opts.label },
        'Control plane rejected the batch with a client error — quarantined so the log can ' +
          'keep draining. These records were NOT delivered.',
      )
      return 0
    }

    // 5xx or anything else: transient. Retain and retry, which is what the
    // retention behaviour was actually designed for.
    log.warn(
      { status: response.status, count: records.length, label: opts.label },
      'Control plane rejected the batch — retaining log for next cycle',
    )
    return 0
  } catch (err) {
    // Network failure — retain log for retry on next cycle
    log.warn(
      { err, count: records.length, label: opts.label },
      'Failed to drain — will retry on next sync cycle',
    )
    return 0
  }
}

/**
 * Drains the local hook-events log file and POSTs all accumulated governance
 * events to the control plane in a single batch request.
 *
 * Called by `intutic connect` when the log changes and on a 60-second timer. On success, the delivered lines are removed
 * from the log, and only those (see `dropDelivered`). On network failure, events remain in the log and will be
 * retried on the next cycle.
 */
export async function drainHookEvents(
  workspaceRoot: string,
  controlPlaneUrl: string,
  apiKey: string,
): Promise<number> {
  return drainJsonlLog({
    logPath: node_path.join(workspaceRoot, '.intutic', 'events', 'hook-events.jsonl'),
    endpoint: `${controlPlaneUrl}/api/v1/hook-events`,
    apiKey,
    bodyFor: (events) => ({ events }),
    label: 'hook events',
    // Recorded before delivery: the events prove the gate ran on this machine
    // whether or not the control plane is reachable right now.
    onRead: (events) => recordGateSightings(workspaceRoot, events),
  })
}

/**
 * Drains review holds — the pre-execution half of `review_before:`.
 *
 * The hook writes a hold and exits 2, which stops the tool before it runs. That
 * file had no reader: the comment beside the write claimed "the daemon picks the
 * request up and tells the control plane", and no daemon code opened it. So the
 * hold blocked the action and the decision behind it went nowhere — which is
 * also why the decision-mining queue had four route readers and no writer.
 *
 * This is the writer. Delivering a hold always becomes a row and a review card;
 * whether resolving it can also let the retried call through is conditional,
 * not automatic. Approving — `intutic decision approve`, `POST
 * /api/v1/decisions/:id/review` or the Slack card, all of which go through the
 * control plane's `reviewDecision` — writes a short-lived, exact-match bypass
 * ONLY when the
 * workspace has opted in with `reviewHoldBypassEnabled`, and even then it
 * covers only the identical call, for at most `reviewHoldBypassTtlMinutes`.
 * A workspace that never sets that flag gets the original, unconditional
 * observe-only behaviour. See `gateBody.ts`'s `intuticApprovedBypass` (every gate, since v8)
 * and `decisionMiningService.ts`'s `maybeWriteReviewHoldBypass` for the
 * mechanism.
 */
export async function drainReviewRequests(
  workspaceRoot: string,
  controlPlaneUrl: string,
  apiKey: string,
): Promise<number> {
  return drainJsonlLog({
    logPath: node_path.join(workspaceRoot, '.intutic', 'events', REVIEW_REQUESTS_BASENAME),
    endpoint: `${controlPlaneUrl}/api/v1/decisions`,
    apiKey,
    bodyFor: (holds) => ({ holds }),
    label: 'review holds',
  })
}

