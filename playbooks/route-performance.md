# Performance Route Playbook

Optimize latency, throughput, or memory (`slow`, `latency`, `memory`, `optimize`, `fast`) using representative workloads, measured baselines, and correctness-preserving changes.

## Applicability & Skip Rules
- **Route ID:** `performance` ([11 Adaptive Routes](../skills/using-stackpowers/references/routes.md))
- **Minimum / Default Rigor:** `engineered` ([5 Progressive Rigor Modes](../skills/using-stackpowers/references/rigor-modes.md)).
- **Write Boundary:** Benchmark harness + measured optimization preserving every `contract.invariants[]` check.
- **Endpoint:** `implement-and-verify` (or `accepted` when authorized).
- **Skip optimization edits when:** Bottleneck is unmeasured or workload/target is missing (`E18`) — clarify or establish the baseline first rather than guessing.

## Roles & Authority
- **Primary Roles:** [Architect](../roles/architect.md) / [Worker/Owner](../roles/worker-owner.md) profile and optimize; [Verifier](../roles/verifier.md) runs fixed-workload `T0` benchmarks + correctness checks; [Reviewer](../roles/reviewer.md) audits [Performance Lens](../lenses/performance.md) & [Correctness Lens](../lenses/correctness.md).
- **Boundary Note (`E18`, `E05`):** NEVER invent a numeric SLA or claim `PASS` without measurement; NEVER weaken correctness tests or latency thresholds to claim improvement.

## Conditional Steps
1. **Enforce `E18` Ambiguity & Telemetry Guard (`frame-task`):** **When** the prompt asks to "make it fast" without a workload or target metric ([Adaptive Router](../skills/using-stackpowers/references/adaptive-router.md)), clarify the target or establish a representative workload first via `frame-task` (`skills/frame-task/SKILL.md`). Mark missing telemetry as `"unavailable"`—never `0` or invented numbers.
2. **Establish `T0` baseline & calibrate harness (`sp perf vet`):** Measure the unchanged baseline under a fixed representative workload ([Explain the Number](../principles/explain-the-number.md)), naming the physical `limiter` (CPU, memory, I/O, lock, network), verifying `prod_config_parity: true`, `component_share` (Amdahl ceiling), `error_count: 0`, `end_to_end_weight`, and `work_counter > 0` (proving work is not dead-code-eliminated or un-awaited).
3. **Compare, spike, or hillclimb (`engineered`):** **When** multiple strategies compete, run [Architecture Spike](architecture-spike.md) or [Compare Solutions](compare-solutions.md); **when** running iterative `hillclimb`, calibrate harness sensitivity first, enforce a minimum attempt floor (`min_rounds >= 3`), and record both `kept` and `reverted` attempts in the ledger.
4. **Implement minimal optimization (`execute-work`):** Apply the smallest targeted improvement via `execute-work` (`skills/execute-work/SKILL.md`, [Laziness Protocol](../principles/laziness-protocol.md)) without breaking access controls (`E20`) or correctness invariants.
5. **Interleaved A/B verification (`sp perf vet` + `sp gate evaluate`):** Run `>= 5` interleaved `A-B-A-B` paired rounds on current `HEAD` SHA (`E07`) and vet via `node bin/sp.mjs perf vet --report .stackpowers/perf-report.json --json` (`INCONCLUSIVE` exit `2` if delta overlaps variance `E31`); audit with `review-work` and `node bin/sp.mjs gate evaluate`.

## Scope & Non-Duplication Boundaries
- Detailed profiling criteria live in [Performance Lens](../lenses/performance.md) and [Explain the Number](../principles/explain-the-number.md).
- Log unrelated slow paths to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`); do not introduce speculative infrastructure (`E02`, `E29`).

## Exit Criteria & Evidence
- Reproducible before/after `T0` measurement with explicit workload/units (or `"unavailable"` where missing), zero correctness regressions, and fresh 14-field receipt (`E07`, `E18`).
- **Stop:** Terminate at authorized endpoint (`implement-and-verify` or `accepted`).

## Canonical References
- [Architecture Spike](architecture-spike.md), [Compare Solutions](compare-solutions.md)
- [11 Adaptive Routes](../skills/using-stackpowers/references/routes.md), [Adaptive Router](../skills/using-stackpowers/references/adaptive-router.md)
- [Explain the Number](../principles/explain-the-number.md), [Laziness Protocol](../principles/laziness-protocol.md), [Cross-Cutting Policies](../principles/policies.md)
- [Performance Lens](../lenses/performance.md), [Correctness Lens](../lenses/correctness.md), [Verification Gap Lens](../lenses/verification-gap.md)
- [Architect Role](../roles/architect.md), [Worker/Owner Role](../roles/worker-owner.md), [Verifier Role](../roles/verifier.md), [Reviewer Role](../roles/reviewer.md)
- Canonical skills (M2.3+): `frame-task` (`skills/frame-task/SKILL.md`), `execute-work` (`skills/execute-work/SKILL.md`), `review-work` (`skills/review-work/SKILL.md`)
