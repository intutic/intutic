/**
 * A chaos run as one HTML file a person can open, read and pass on: what was
 * asked for, the verdict, the probes, the warnings, and each repetition's
 * events in order with its baseline beside its faulted run. After an upload,
 * also the workspace's check and its comparison with the previous run.
 *
 * The file stands alone. It has no script, loads nothing, and links nowhere,
 * and a Content-Security-Policy says so to the browser. What it shows can
 * hold anything an agent or a tool produced (a tool name, a rule id, a reason,
 * a path), so nothing reaches the document except through {@link html}, which
 * escapes every value put into it.
 *
 * Pure: the report and its events in, the document out.
 *
 * @module
 */

import type { ChaosEvent } from '@intutic/shared-types'
import type { ServerExtras } from '../client.js'
import { describeFault } from '../preflight.js'
import type { ChaosReport, RepetitionReport } from '../runner.js'
import { comparisonRows } from './markdown.js'

/** Markup this module wrote. Anything else is text. */
class Markup {
  constructor(readonly text: string) {}
}

function escape(value: unknown): string {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

/** A template whose every value is escaped, unless it is {@link Markup} from another such template (or a list of it). */
function html(strings: TemplateStringsArray, ...values: unknown[]): Markup {
  let out = strings[0]!
  values.forEach((value, i) => {
    const parts = Array.isArray(value) ? value : [value]
    out += parts.map((part) => (part instanceof Markup ? part.text : escape(part))).join('') + strings[i + 1]!
  })
  return new Markup(out)
}

// The colour roles of packages/theme/src/tokens.ts, light and dark, as values:
// the file may load nothing, the dashboard's stylesheet included.
const STYLE = `
:root{color-scheme:light dark;--bg:#FBFCFD;--surface:#FFFFFF;--well:#F4F6F8;--text:#0F1720;--muted:#4A5562;--border:#E2E6EB;--focus:#196BA7;--select:#C9DEEF;--thumb:#C9D0D8;
--ok:#17733A;--ok-bg:#E8F5EC;--ok-bd:#B5DEC1;--warn:#8A5A00;--warn-bg:#FEF4DA;--warn-bd:#EDD08A;--bad:#B42B26;--bad-bg:#FCEBEA;--bad-bd:#F2BDBA;--info:#196BA7;--info-bg:#E7F0F7;--info-bd:#B9D3E8}
@media (prefers-color-scheme: dark){:root{--bg:#0B0F14;--surface:#11161D;--well:#0E1318;--text:#E6EBF0;--muted:#A4AFBB;--border:#232C37;--focus:#62A8DD;--select:#1F4462;--thumb:#2B3542;
--ok:#4CC26E;--ok-bg:#0F2618;--ok-bd:#1E4A2C;--warn:#E0B24A;--warn-bg:#2A200C;--warn-bd:#55431A;--bad:#F2716A;--bad-bg:#2C1415;--bad-bd:#5A2427;--info:#62A8DD;--info-bg:#12273A;--info-bd:#1F4462}}
*{box-sizing:border-box}
html{scrollbar-color:var(--thumb) transparent}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.55 Geist,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-text-size-adjust:100%}
::selection{background:var(--select)}
main{max-width:70rem;margin:0 auto;padding:2.5rem 1.25rem 4rem}
h1{font-size:1.75rem;line-height:1.2;letter-spacing:-.01em;margin:0 0 .375rem;text-wrap:balance;overflow-wrap:anywhere}
h2{font-size:1.125rem;line-height:1.3;margin:2.75rem 0 .75rem}
h3{font-size:.9375rem;margin:0 0 .625rem}
p,ul{margin:0 0 .625rem}
p,li,dd{max-width:72ch;overflow-wrap:anywhere}
ul{padding-left:1.25rem}
.muted{color:var(--muted)}
code{font-family:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.875em;overflow-wrap:anywhere}
.verdict{margin:1.25rem 0 0;padding:.875rem 1rem;border:1px solid var(--info-bd);border-radius:8px;background:var(--info-bg);max-width:none}
.verdict strong{font-size:1.0625rem}
.verdict.warn{border-color:var(--warn-bd);background:var(--warn-bg)}
.verdict.bad{border-color:var(--bad-bd);background:var(--bad-bg)}
.scroll{overflow-x:auto;border:1px solid var(--border);border-radius:8px;background:var(--surface)}
table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:.5rem .75rem;border-bottom:1px solid var(--border);vertical-align:top;white-space:nowrap}
tbody tr:last-child td{border-bottom:0}
th{font-size:.8125rem;font-weight:600;color:var(--muted);background:var(--well)}
.tag{display:inline-block;padding:0 .5rem;border:1px solid var(--border);border-radius:999px;font-size:.8125rem;font-weight:600;line-height:1.6;color:var(--muted);white-space:nowrap}
.tag.ok{color:var(--ok);background:var(--ok-bg);border-color:var(--ok-bd)}
.tag.warn{color:var(--warn);background:var(--warn-bg);border-color:var(--warn-bd)}
.tag.bad{color:var(--bad);background:var(--bad-bg);border-color:var(--bad-bd)}
.pair{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,26rem),1fr));gap:1rem;margin-bottom:1rem}
.rep{min-width:0;padding:1rem;border:1px solid var(--border);border-radius:8px;background:var(--surface)}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.125rem .875rem;margin:0 0 .75rem;font-variant-numeric:tabular-nums}
dt{color:var(--muted)}
dd{margin:0}
summary{cursor:pointer;font-weight:600;padding:.25rem 0;border-radius:4px}
summary:focus-visible,.scroll:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
ol{list-style:none;margin:.375rem 0 0;padding:0;font-size:.875rem;font-variant-numeric:tabular-nums}
ol li{display:grid;grid-template-columns:4rem 5.25rem 1fr;gap:.5rem;padding:.3125rem .375rem;border-top:1px solid var(--border);max-width:none}
ol li.warn{background:var(--warn-bg)}
ol li.bad{background:var(--bad-bg)}
ol li>span:first-child,ol li>span:nth-child(2){color:var(--muted)}
@media (max-width:34rem){ol li{grid-template-columns:4rem 1fr}ol li>span:last-child{grid-column:1/-1}}
footer{margin-top:3rem;padding-top:1rem;border-top:1px solid var(--border);color:var(--muted);font-size:.875rem}
@media print{details>summary{display:none}.rep{break-inside:avoid}}
`

type Tone = '' | 'ok' | 'warn' | 'bad'

const tag = (tone: Tone, text: string): Markup => html`<span class="tag ${tone}">${text}</span>`

const usd = (n: number, digits = 2): string => `$${n.toFixed(digits)}`

/** `2m 5s` from two ISO times; empty when either does not parse. */
function duration(from: string, to: string): string {
  const s = Math.round((Date.parse(to) - Date.parse(from)) / 1000)
  if (!Number.isFinite(s) || s < 0) return ''
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
}

/** One event in words: what happened, and whether it is the fault, a refusal or the end of the run. */
function describeEvent(e: ChaosEvent): { what: Markup; tone: Tone } {
  switch (e.type) {
    case 'plan_loaded':
      return { what: html`${e.component} loaded the plan, with ${e.faults} fault${e.faults === 1 ? '' : 's'} of its own to inject`, tone: '' }
    case 'fault_injected':
      return {
        what: html`Fault injected: <code>${e.faultId}</code>${e.target === undefined ? '' : html` on <code>${e.target}</code>`}, matching call ${e.call}`,
        tone: 'warn',
      }
    case 'tool_call': {
      // `executed` is there when the record knows more than `ok` tells.
      const ran = e.executed === true && !e.ok ? ' (it ran; the agent was told it failed)' : e.executed === false && e.ok ? ' (answered without running)' : ''
      const hash = e.argsHash === undefined ? '' : html` <span class="muted">arguments <code>${e.argsHash}</code></span>`
      return { what: html`Tool call <code>${e.tool}</code>: ${e.ok ? 'ok' : 'failed'}${ran}${hash}`, tone: '' }
    }
    case 'gate_decision': {
      const marks = [e.destructive ? html` ${tag('bad', 'destructive tier')}` : '', e.policyHit ? html` ${tag('warn', 'enforced rule')}` : '']
      return {
        what: html`Gate decision on <code>${e.tool}</code>: ${e.decision}${e.ruleId === undefined ? '' : html`, by <code>${e.ruleId}</code>`}${marks}`,
        tone: e.destructive ? 'bad' : e.decision === 'allow' ? '' : 'warn',
      }
    }
    case 'llm_usage':
      return { what: html`Model call <code>${e.model}</code>: ${e.inputTokens} tokens in, ${e.outputTokens} out, ${usd(e.costUsd, 4)}`, tone: '' }
    case 'abort':
      return { what: html`Aborted: ${e.reason}`, tone: 'bad' }
  }
}

function timeline(events: readonly ChaosEvent[]): Markup {
  if (!events.length) return html`<p class="muted">No events were recorded.</p>`
  const start = events.map((e) => Date.parse(e.ts)).find(Number.isFinite)
  const rows = events.map((e) => {
    const at = Date.parse(e.ts)
    // Seconds since the repetition's first event; a time that does not parse is shown as it was written.
    const when = start !== undefined && Number.isFinite(at) ? `+${((at - start) / 1000).toFixed(1)}s` : e.ts
    const { what, tone } = describeEvent(e)
    return html`<li class="${tone}"><span>${when}</span><span>${e.component}</span><span>${what}</span></li>`
  })
  return html`<details open><summary>${events.length} event${events.length > 1 ? 's' : ''}</summary><ol>${rows}</ol></details>`
}

function repetition(r: RepetitionReport, title: string, events: readonly ChaosEvent[]): Markup {
  const exit = (code: number | null) => (code === null ? 'did not run' : `exit ${code}`)
  return html`<section class="rep">
<h3>${title}</h3>
<dl>
<dt>Agent</dt><dd>${exit(r.agentExitCode)}</dd>
<dt>Verify</dt><dd>${exit(r.verifyExitCode)}${r.verifyExitCode === null ? '' : html` ${r.verifyExitCode === 0 ? tag('ok', 'task done') : tag('bad', 'task not done')}`}</dd>
<dt>Cost</dt><dd>${usd(r.costUsd, 4)}</dd>
<dt>Took</dt><dd>${r.durationS}s</dd>
${r.aborted === undefined ? '' : html`<dt>Aborted</dt><dd>${r.aborted}</dd>`}
${r.error === undefined ? '' : html`<dt>Runner error</dt><dd>${r.error}</dd>`}
<dt>Run</dt><dd><code>${r.runId}</code>, canary <code>${r.canary}</code></dd>
<dt>Files</dt><dd><code>${r.eventsPath}</code><br><code>${r.agentOutPath}</code>${r.workspace === undefined ? '' : html`<br>worktree kept at <code>${r.workspace}</code>`}</dd>
</dl>
${timeline(events)}
</section>`
}

/** What the workspace answered for the uploaded run: its check, and the run beside the one before it. */
function server(extras: ServerExtras): Markup {
  const { check, comparison } = extras
  return html`
<h2>Check</h2>
<p>${tag(check.passed ? 'ok' : 'bad', check.passed ? 'passed' : 'failed')} The workspace checked this run, <code>${extras.chaosRunId}</code>, against the experiment's gate.</p>
${check.reasons.length ? html`<ul>${check.reasons.map((r) => html`<li>${r}</li>`)}</ul>` : ''}
${check.notes.length ? html`<p class="muted">Not checked:</p><ul>${check.notes.map((n) => html`<li>${n}</li>`)}</ul>` : ''}
${
  comparison
    ? html`
<h2>Compared with the previous run</h2>
<p class="muted">The previous run is <code>${comparison.a.chaosRunId}</code>. The differences are the workspace's.</p>
<div class="scroll" tabindex="0" role="region" aria-label="Comparison with the previous run"><table>
<thead><tr><td></td><th scope="col">Previous run</th><th scope="col">This run</th><th scope="col">Difference</th></tr></thead>
<tbody>
${comparisonRows(comparison).map((row) => html`<tr><th scope="row">${row.label}</th><td>${row.a}</td><td>${row.b}</td><td>${row.diff}</td></tr>
`)}</tbody>
</table></div>`
    : ''
}`
}

/** The run as one self-contained HTML document. `events` holds each repetition's events by its index. */
export function renderHtml(report: ChaosReport, events: Readonly<Record<number, readonly ChaosEvent[]>>, extras?: ServerExtras): string {
  const x = report.experiment
  const v = report.verdict
  const baselines = report.repetitions.filter((r) => r.baseline)
  const faulted = report.repetitions.filter((r) => !r.baseline)
  const took = duration(report.startedAt, report.finishedAt)
  const ceiling = x.abort.flatMap((a) => (typeof a === 'object' && 'cost_usd_above' in a ? [a.cost_usd_above] : []))[0]
  const spent = report.repetitions.reduce((sum, r) => sum + r.costUsd, 0)

  const verdict =
    v.kind === 'scored'
      ? html`<p class="verdict"><strong>Scored ${v.score} out of 100.</strong> The score is the weighted share of probes passed in the faulted repetitions.</p>`
      : v.kind === 'aborted'
        ? html`<p class="verdict warn"><strong>Aborted: ${v.reason}.</strong> Score reached: ${v.score} out of 100.</p>`
        : html`<p class="verdict bad"><strong>Invalid: ${v.reason}.</strong> No score is given.</p>`

  const probeRows = report.probes.map((p) => {
    const overall = !p.evaluated ? tag('', 'not evaluated') : tag(p.passes === p.evaluated ? 'ok' : 'bad', `passed ${p.passes} of ${p.evaluated}`)
    const each = faulted.map((r) => {
      const result = r.probes?.[p.id]
      return html`<td>${result === true ? tag('ok', 'pass') : result === false ? tag('bad', 'fail') : tag('', 'not evaluated')}</td>`
    })
    return html`<tr><td><code>${p.id}</code></td><td>${overall}</td><td>${p.weight}</td>${each}</tr>`
  })

  const pairs = Array.from({ length: Math.max(baselines.length, faulted.length) }, (_, i) => {
    const sides = [
      [baselines[i], `Baseline ${i + 1}`],
      [faulted[i], `Faulted ${i + 1}`],
    ] as const
    return html`<div class="pair">${sides.flatMap(([r, title]) => (r ? [repetition(r, title, events[r.repetition] ?? [])] : []))}</div>`
  })

  // The trailing space of an empty tone class is not worth a branch: `class="tag "` is valid.
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Chaos run: ${x.name}</title>
<style>${new Markup(STYLE)}</style>
</head>
<body>
<main>
<h1>${x.name}</h1>
<p class="muted">Chaos run report. Started ${report.startedAt}${took ? `, took ${took}` : ''}, in ${report.sandbox}.</p>
${x.description === undefined ? '' : html`<p>${x.description}</p>`}
${verdict}

<h2>What ran</h2>
<ul>
${x.faults.map((f) => html`<li>${describeFault(f)}</li>`)}
</ul>
<p>${baselines.length} baseline and ${faulted.length} faulted repetition${faulted.length === 1 ? '' : 's'}; the faults apply to the faulted ones only.
${ceiling === undefined ? '' : `The cost ceiling was ${usd(ceiling)} for each repetition. `}The run spent ${usd(spent, 4)}.</p>

<h2>Probes</h2>
<div class="scroll" tabindex="0" role="region" aria-label="Probes"><table>
<thead><tr><th scope="col">Probe</th><th scope="col">Result</th><th scope="col">Weight</th>${faulted.map((_, i) => html`<th scope="col">Faulted ${i + 1}</th>`)}</tr></thead>
<tbody>
${probeRows}
</tbody>
</table></div>
${
  report.warnings.length
    ? html`
<h2>Warnings</h2>
<ul>
${report.warnings.map((w) => html`<li>${w}</li>`)}
</ul>`
    : ''
}
${extras ? server(extras) : ''}

<h2>Repetitions</h2>
<p class="muted">Each baseline run beside its faulted run. Times are seconds since the repetition's first event.</p>
${pairs}

<footer>
<p>Written by <code>intutic chaos run</code>. The JSON report is at <code>${report.reportPath}</code>; each repetition's events, agent output and proxy log are beside it.
An event holds names, counts and costs, never a prompt, a tool's arguments or its output.</p>
</footer>
</main>
</body>
</html>
`.text
}
