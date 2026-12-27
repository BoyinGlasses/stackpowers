# Performance Route Playbook

Optimize latency, throughput, or memory (`slow`, `latency`, `memory`, `optimize`, `fast`) using representative workloads, measured baselines, and correctness-preserving changes.

## Applicability & Skip Rules
- **Route ID:** `performance` ([routes.md](../skills/using-stackpowers/references/routes.md))
- **Rigor:** `engineered` ([rigor-modes.md](../skills/using-stackpowers/references/rigor-modes.md)).
- **Write Boundary:** Benchmark harness + optimization keeping every `contract.invariants[]` check intact.
- **Endpoint:** `implement-and-verify` (or `accepted` when authorized).
- **Skip edits when:** Bottleneck or target metric is missing (`E18`); clarify first.

## Roles & Authority
- [Architect](../roles/architect.md) / [Worker/Owner](../roles/worker-owner.md) optimize;
  [Verifier](../roles/verifier.md) runs fixed-workload `T0` benchmarks; [Reviewer](../roles/reviewer.md) audits
  [Performance Lens](../lenses/performance.md) & [Correctness Lens](../lenses/correctness.md).
- Never invent SLAs or weaken tests/thresholds (`E18`, `E05`).

## Steps
1. **Guard `E18` (`frame-task`):** Missing workload/metric? Clarify via `frame-task`
   (`skills/frame-task/SKILL.md`, [adaptive-router.md](../skills/using-stackpowers/references/adaptive-router.md)).
   Report missing telemetry as `"unavailable"`, never `0`.
2. **Profile & baseline ([runtime-forensics.md](runtime-forensics.md), `sp perf vet`):**
   Profile **target application runtime** CPU, heap, memory leaks, or browser frames via
   [runtime-forensics.md](runtime-forensics.md) (Node/V8, Python, Go, Browser) to pin the exact
   `file:line` hotspot and physical `limiter` before editing code. Do **not** use `sp trace diagnose`
   here (`sp trace diagnose` diagnoses agent/hook/gate session telemetry, not app runtime).
   Measure unchanged baseline ([explain-the-number.md](../principles/explain-the-number.md)) and
   record `limiter`, `prod_config_parity: true`, `component_share`, `error_count: 0`,
   `end_to_end_weight`, and `work_counter > 0`.
3. **Compare or hillclimb:** Use [architecture-spike.md](architecture-spike.md) or
   [compare-solutions.md](compare-solutions.md); for `hillclimb`, ground each hypothesis in a
   profiled `file:line` limiter from [runtime-forensics.md](runtime-forensics.md), calibrate first,
   require `min_rounds >= 3`, and log `kept` and `reverted` attempts.
4. **Minimal fix (`execute-work`):** Smallest optimization via `skills/execute-work/SKILL.md`
   ([laziness-protocol.md](../principles/laziness-protocol.md)), keeping auth guards (`E20`).
5. **Interleaved A/B (`sp perf vet`):** Run `>= 5` `A-B-A-B` rounds on `HEAD` (`E07`),
   vet via `sp perf vet --report .stackpowers/perf-report.json --json` (`E31`); audit via `review-work`.

## Scope & Exit
- Defer unrelated slow paths to [deferred-work.md](../templates/deferred-work.md) (`E25`, `E29`).
- Exit with reproducible before/after `T0` proof, zero regressions, and fresh receipt (`E07`, `E18`).

## References
- [runtime-forensics.md](runtime-forensics.md), [routes.md](../skills/using-stackpowers/references/routes.md),
  [policies.md](../principles/policies.md), [verification-gap.md](../lenses/verification-gap.md)
