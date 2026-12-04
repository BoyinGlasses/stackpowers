# Explain the Number

**Rule of thumb:** Establish what measurement measures and under what assumptions.

## When It Applies
- Handling latency, throughput, memory, or `"make it fast"` requests (`performance` route, `E18`).
- Comparing framework variants, model tiers, token cost, or benchmark runs (`workflow-eval`, `E11`).
- Reporting verification or telemetry summaries where fields may be absent.

## Guidance
1. Define the **exact workload, environment, units, and assumptions** before accepting any performance claim (`E18`).
2. Measure a reproducible baseline before optimizing; compare controlled before/after candidates while preserving correctness.
3. Record missing telemetry literally as `"unavailable"`—never report missing numbers as `0`.
4. Evaluate **total cost per accepted outcome** (including retries, handoffs, repair, and review) rather than single-call token price (`E11`).
5. Reject invented SLAs or arbitrary numeric targets when the user request is ambiguous (`"fast"` without workload or baseline) (`E18`).

## Common Failure Modes
- Inventing a `"< 200ms"` SLA or passing a `"make it fast"` task without measuring a representative workload (`E18`).
- Choosing a cheap model that needs 8 retries instead of a stronger model solving the task in 2 calls (`E11`).
- Emitting `0` for unmeasured tokens, duration, or revert counts, masking missing instrumentation.

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, invent requirements, or run unrequested benchmarks.
