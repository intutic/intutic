/**
 * The bash gates' Python (scope_match.py, embedded as SCOPE_MATCH_PY_SOURCE)
 * writes each number in a call as JSON.stringify writes it (js_json), so a
 * WHERE pattern reads the same number there as in the JavaScript gates: as
 * Number#toString writes it. A seeded fuzz of a few thousand doubles and big
 * integers, each spelled several ways, against node's own JSON.stringify.
 */
import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { SCOPE_MATCH_PY_SOURCE } from '../../src/lib/scopeMatchPy.js'

const PROGRAM = `
import json, os, sys
lib = {}
exec(os.environ["SCOPE_MATCH_PY"], lib)
print(json.dumps([lib["js_json"](json.loads(t)) for t in json.load(sys.stdin)]))
`

function numberTexts(): string[] {
  let seed = 0x9e3779b9
  const next = (): number => {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    return (seed >>> 0) / 2 ** 32
  }
  const out: string[] = []
  // Any double, from its bits: as JavaScript, exponent and 17-digit forms.
  const view = new DataView(new ArrayBuffer(8))
  while (out.length < 4500) {
    view.setUint32(0, Math.floor(next() * 2 ** 32))
    view.setUint32(4, Math.floor(next() * 2 ** 32))
    const x = view.getFloat64(0)
    if (Number.isFinite(x)) out.push(String(x), x.toExponential(), x.toPrecision(17))
  }
  // Near where the plain form ends (1e-7 to 1e-5, 1e19 to 1e23), and anywhere.
  for (let i = 0; i < 1500; i++) {
    const e = i % 3 === 0 ? -7 - Math.floor(next() * 3) : i % 3 === 1 ? 19 + Math.floor(next() * 4) : Math.floor(next() * 60) - 30
    const m = Math.floor(next() * 10 ** (1 + Math.floor(next() * 17)))
    out.push(`${next() < 0.5 ? '-' : ''}${m}e${e}`, `${m}.0`)
  }
  // Integers of 15 to 44 digits, past 2^53.
  for (let i = 0; i < 1000; i++) {
    let s = String(1 + Math.floor(next() * 9))
    for (let n = 15 + Math.floor(next() * 30); s.length < n; ) s += String(Math.floor(next() * 10))
    out.push((next() < 0.5 ? '-' : '') + s)
  }
  return out
}

describe("the bash gates' Python writes a number as JSON.stringify does", () => {
  it('writes doubles and big integers, each spelled several ways, as node does', () => {
    const texts = numberTexts()
    const got = JSON.parse(
      execFileSync('python3', ['-c', PROGRAM], {
        input: JSON.stringify(texts),
        env: { ...process.env, SCOPE_MATCH_PY: SCOPE_MATCH_PY_SOURCE },
        maxBuffer: 64 << 20,
      }).toString(),
    ) as string[]
    const wrong = texts.map((t, i) => [t, JSON.stringify(JSON.parse(t)), got[i]]).filter(([, want, have]) => want !== have)
    expect(wrong.slice(0, 10), `${wrong.length} of ${texts.length} differ`).toEqual([])
    expect(texts.length).toBe(8500)
  })
})
