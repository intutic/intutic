import { expect } from 'vitest'

/**
 * Asserts that `run` takes time linear in its input, on any machine.
 *
 * An absolute bound (under 200 ms on 200 KB) failed a linear matcher on a busy
 * CI runner and would pass a quadratic one on a fast laptop. So this times the
 * input at size n and at 16n, the best of three runs each, and asserts the
 * ratio: about 16 for a linear implementation, 256 for a quadratic one. The
 * smaller time is floored, so timer noise on a sub-millisecond run cannot
 * fail it, and a 2 s ceiling still catches anything pathological.
 *
 * 16n, not 4n: a larger input outgrows the caches and starts the garbage
 * collector, so a linear matcher measured 7 at 4n, against 16 for a quadratic
 * one, and noise took it past any limit between the two.
 *
 * CPU time, not wall time: on a saturated runner a run longer than a
 * scheduler slice is descheduled and a shorter one is not, which inflated the
 * ratio of a linear matcher under load. And this thread's, not the process's:
 * V8's garbage-collection threads work more on the larger input. Node before
 * 22.19 has only the process's.
 *
 * A quadratic matcher is over the ratio every time and a noisy linear one only
 * sometimes, so a measurement over it is taken again, up to
 * {@link LINEAR_TIME_ATTEMPTS} in all, and the check passes on the first one
 * under it. The one reported on failure is the closest.
 *
 * `run(scale)` runs the input built at `scale` times the base size (1 or 16).
 */
export function expectLinearTime(label: string, run: (scale: 1 | 16) => void): void {
  const cpuUsage = process.threadCpuUsage ?? process.cpuUsage
  const best = (scale: 1 | 16): number => {
    run(scale) // warm up the JIT
    let ms = Infinity
    for (let k = 0; k < 3; k++) {
      const t0 = cpuUsage()
      run(scale)
      const used = cpuUsage(t0)
      ms = Math.min(ms, (used.user + used.system) / 1000)
    }
    return ms
  }
  let closest: [number, number] = [0, Infinity]
  for (let attempt = 1; attempt <= LINEAR_TIME_ATTEMPTS; attempt++) {
    const small = best(1)
    const large = best(16)
    if (isLinear(small, large)) return
    if (ratioOf(small, large) < ratioOf(...closest)) closest = [small, large]
  }
  expectLinearTimes(label, ...closest)
}

const ratioOf = (small: number, large: number): number => large / Math.max(small, LINEAR_TIME_FLOOR_MS)
const isLinear = (small: number, large: number): boolean =>
  large < LINEAR_TIME_CEILING_MS && ratioOf(small, large) < LINEAR_TIME_RATIO

/** The same check on CPU times measured elsewhere (in a Python process), at n and at 16n. */
export function expectLinearTimes(label: string, small: number, large: number): void {
  const why = `${label}: ${small.toFixed(1)} ms at n, ${large.toFixed(1)} ms at 16n`
  expect(large, why).toBeLessThan(LINEAR_TIME_CEILING_MS)
  expect(ratioOf(small, large), why).toBeLessThan(LINEAR_TIME_RATIO)
}

/**
 * Above this, 16× the input took more than linear time (linear: 16, quadratic:
 * 256). The geometric midpoint, a factor of four from each.
 */
export const LINEAR_TIME_RATIO = 64
/**
 * The time at n is counted as at least this, so noise on a fast run cannot
 * fail it. A quadratic matcher is still caught: at these sizes its time at 16n
 * is far above this times the ratio.
 */
export const LINEAR_TIME_FLOOR_MS = 2
/** No input of these sizes may take this long, however the ratio comes out. */
export const LINEAR_TIME_CEILING_MS = 2000
/** Measurements taken before the check fails. */
export const LINEAR_TIME_ATTEMPTS = 3
