"""Asserts that a run takes time linear in its input, on any machine.

An absolute bound (under 200 ms on 200 KB) failed a linear matcher on a busy
CI runner and would pass a quadratic one on a fast laptop. So this times the
input at size n and at 16n, the best of three runs each, and asserts the ratio:
about 16 for a linear implementation, 256 for a quadratic one. The smaller time
is floored, so timer noise on a sub-millisecond run cannot fail it, and a 2 s
ceiling still catches anything pathological. CPU time, not wall time: on a
saturated runner a run longer than a scheduler slice is descheduled and a
shorter one is not, which inflated the ratio of a linear matcher under load.
16n, not 4n, for the margin. The twin of linearTime.ts in the TypeScript packages.
"""

from __future__ import annotations

import sys
import time
from typing import Callable

#: Above this, 16x the input took more than linear time (linear: 16, quadratic:
#: 256). The geometric midpoint, a factor of four from each.
LINEAR_TIME_RATIO = 64
#: The time at n is counted as at least this, so noise on a fast run cannot fail
#: it. A quadratic matcher is still caught: at these sizes its time at 16n is far
#: above this times the ratio.
LINEAR_TIME_FLOOR_MS = 2
#: No input of these sizes may take this long, however the ratio comes out.
LINEAR_TIME_CEILING_MS = 2000


# Windows counts a process's CPU time in steps of 15.6 ms.
_clock = time.perf_counter if sys.platform == "win32" else time.process_time


def assert_linear_time(label: str, run: Callable[[int], object]) -> None:
    """run(scale) runs the input built at scale times the base size (1 or 16)."""

    def best(scale: int) -> float:
        run(scale)
        ms = None
        for _ in range(3):
            t0 = _clock()
            run(scale)
            took = (_clock() - t0) * 1000
            ms = took if ms is None else min(ms, took)
        return ms

    small = best(1)
    large = best(16)
    why = f"{label}: {small:.1f} ms at n, {large:.1f} ms at 16n"
    assert large < LINEAR_TIME_CEILING_MS, why
    assert large / max(small, LINEAR_TIME_FLOOR_MS) < LINEAR_TIME_RATIO, why
