# 11 Adaptive Routes

These are playbooks, not grants. Read the selected playbook only. The write column is a maximum within explicit scope; `explain`, `review` and `plan` override it (`E13`, `E15`).

| Route ID | Trigger Cues | Default Rigor | Write Boundary | Required Endpoint / Output |
|---|---|---|---|---|
| [`investigation`](../../../playbooks/route-investigation.md) | explain, why, how, analyze, trace | `direct` | **None** (read-only by default) | Grounded answer with `file:line` / command evidence (`E15`) |
| [`bug-fix`](../../../playbooks/route-bug-fix.md) | broken, error, failing, bug, regression | `verified` | Minimal fix + regression proof | Repro -> causal hypothesis -> smallest fix -> rerun scenario |
| [`feature`](../../../playbooks/route-feature.md) | add, build, implement, create | `verified` (or `engineered` if uncertain) | Contract/proof/slice in scope | Clarify observable intent -> design proof -> vertical slice |
| [`refactor`](../../../playbooks/route-refactor.md) | clean up, simplify, restructure, extract | `verified` | Structural refactor preserving behavior | Pin observable behavior -> simplify -> prove contracts (`E17`) |
| [`performance`](../../../playbooks/route-performance.md) | slow existing operation, latency, memory, optimize | `engineered` | Benchmark + justified change | Workload + baseline -> measure -> preserve correctness (`E18`) |
| [`verifier-maintenance`](../../../playbooks/route-verifier-maintenance.md) | harness broken, library swapped, stale feature-map | `verified` | **Harness/map/model ONLY**; report product defects separately | Calibrate on positive + known-bad variant; never loosen promise (`E04`, `E19`) |
| [`review-only`](../../../playbooks/route-review-only.md) | review PR, audit diff, inspect changes | `direct` (small diff) / `verified` (standard PR) | **None** (no implicit code edits) | Missing/Extra/Misunderstood + selective lenses (`E15`) |
| [`pr-finishing`](../../../playbooks/route-pr-finishing.md) | fix CI, resolve reviews, merge-ready, ship PR | `verified` / `engineered` | Targeted CI/review/conflict fixes | Stop at explicit endpoint (`accepted`, `merge-ready`, authorized `merged`) (`E13`, `E32`) |
| [`autonomous-run`](../../../playbooks/route-autonomous-run.md) | unattended, overnight, bounded loop | `engineered` | Bounded task scope | Calibrated verifier + host wakeups required; stop on predicate/budget/blocker (`E10`) |
| [`program-orchestration`](../../../playbooks/route-program-orchestration.md) | multi-task, dependent PRs, parallel owners | `orchestrated` | Orchestrator **never writes worker code**; 1 owner per branch | Dependency DAG, ready queue, checkpoints, integration ordering (`E09`) |
| [`workflow-eval`](../../../playbooks/route-workflow-eval.md) | evaluate skill, eval, hillclimb, benchmark | `engineered` | Isolated eval artifacts only | Fixed rubric/snapshot, positive+negative controls, `"unavailable"` for missing metrics |
