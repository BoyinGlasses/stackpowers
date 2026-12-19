# Performance Lens

Non-workflow review guidance (`E15`, `E29`): Informs performance judgment only; never invents numeric SLAs or authorizes unrequested optimization (`E18`, `E29`).

## Purpose & Risk Question
Does the change meet a measured workload target—or preserve performance—without sacrificing correctness or weakening thresholds (`E05`, `E18`)?

## Applicability & Skip Triggers
- **Apply:** `performance` route, latency/memory/throughput/`"fast"` requests (`E18`), or diffs touching hot loops, database queries, or large payloads.
- **Skip:** Functional fixes and small edits with no workload/latency requirement or hot-path impact (`E01`).

## What to Inspect
- Representative workload definition, controlled baseline vs candidate numbers, and correctness parity on the optimized path.
- Ambiguous `"fast"` prompts lacking workload/baseline (`E18`) and threshold diffs (`max_ms`, budgets) for silent relaxation (`E05`).

## Concrete Evidence Requirements
- Exact workload spec, benchmark command (`T0` deterministic measurement), before/after metrics, units, and assumptions ([explain-the-number.md](../principles/explain-the-number.md)).
- Missing telemetry MUST be reported literally as `"unavailable"`, never `0`.

## Verdict & Output Contract
- **Verdicts:** `PASS` (measured improvement + correctness intact) | `FAIL` (`blocker`: regression or weakened threshold) | `INCONCLUSIVE` / `BLOCKED` (missing workload or baseline -> clarify/measure first, `E18`).
- **Severity:** `blocker | suggestion | deferred`.

## Composition, Merging & `E12` Discipline
- Shares artifact context with [correctness.md](correctness.md) and [verification-gap.md](verification-gap.md) while keeping a separate `## Performance` section.
- Benchmark runs stay deterministic (`T0`, `E21`); speculative micro-optimizations outside contract defer in the reply, or to `.stackpowers/deferred-work.md` only with write authority (`E12`, `E25`).
