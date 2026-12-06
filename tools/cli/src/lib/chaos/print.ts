/**
 * The workspace's chaos runs as lines for a terminal: a list of runs, and two
 * runs side by side.
 *
 * Every figure is the workspace's. Nothing here works out a difference, a
 * check or a label; it lays out what came back.
 *
 * @module
 */

import type { ChaosComparison, ChaosRunSummary } from '@intutic/shared-types'
import { comparisonRows } from './render/markdown.js'

/** Rows of cells as lines, each column as wide as its widest cell and two spaces apart. */
function columns(rows: string[][]): string[] {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)))
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd())
}

/** One line per run, in the order given, under a header; nothing for no runs. */
export function formatRunList(runs: readonly ChaosRunSummary[]): string[] {
  if (!runs.length) return []
  return columns([
    ['ID', 'EXPERIMENT', 'BRANCH', 'COMMIT', 'VERDICT', 'SCORE', 'CHECK', 'COST (USD)', 'STARTED'],
    ...runs.map((r) => [
      r.chaosRunId,
      r.experimentName,
      r.branch ?? '-',
      r.commit.slice(0, 7),
      r.verdict,
      r.score === null ? '-' : String(r.score),
      r.check.passed ? 'passed' : 'failed',
      r.costUsd.toFixed(4),
      r.startedAt,
    ]),
  ])
}

/**
 * Run `a` and run `b` side by side with the difference: the score, the cost,
 * then each probe's pass count. A warning comes first when the workspace says
 * the two runs are of different experiments.
 */
export function formatComparison(c: ChaosComparison): string[] {
  const warning = c.sameExperiment
    ? []
    : [`Warning: these are runs of two different experiments (${c.a.experimentName}, ${c.b.experimentName}); the differences may mean nothing.`]
  return [...warning, ...columns([['', c.a.chaosRunId, c.b.chaosRunId, 'Difference'], ...comparisonRows(c).map((row) => [row.label, row.a, row.b, row.diff])])]
}
