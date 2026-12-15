---
name: orchestrate-program
description: Coordinate multi-node dependency DAGs, branch ownership locks, ready queues, stall recovery, upstream invalidation, and parallel worker handoffs.
---

# Orchestrate Program

## Purpose
Coordinate multi-task dependency DAGs ([task-graph.schema.json](../../schemas/task-graph.schema.json)), `1 writer per branch` ownership locks (`E09`), worker/verifier capacity balancing, `E26` wait-vs-stall detection, `E27` upstream invalidation, crash recovery, and bounded autonomous loops.

## Applicability & Skip Rules
- **Apply:** `program-orchestration` (`orchestrated` / `product-engineering`) and `autonomous-run` (`engineered`).
- **Skip (`E01`, `E15`, `E30`):** Single-slice `direct`/`verified` tasks, read-only `investigation`/`review-only` routes, or uniform multi-file mechanical edits better solved by 1 tested `T0` codemod (`E30`).

## Roles & Authority
- [Orchestrator](../../roles/orchestrator.md) (sub-coordinators are `orchestrator` instances, preserving strictly 7 roles), [Worker-Owner](../../roles/worker-owner.md), [Verifier](../../roles/verifier.md), [Integration](../../roles/integration.md).
- **Hard boundaries:** Orchestrator **never writes worker code** in program mode (`orchestrator-no-worker-code`); workers cannot inject unrelated tasks or self-approve gates (`E05`, `E09`); `git worktree` isolates files only and is **not** an OS/security sandbox.

## Orchestration Capabilities
- **Graph, Ownership & `dispatch`:** Validate acyclic 10-state DAGs (`PENDING`..`NEEDS_DECISION`) and single active writer per branch/worktree via `sp graph validate` and `sp task validate` (`E09`). Prove 1 vertical slice end-to-end before fanning out; pull `sp task ready` / `sp graph ready`, record transitions via `sp task transition`, and compile minimal briefs via `sp context compile`.
- **Selective `swarm` & `E30` Exception:** Parallelize independent branches/worktrees only when contracts and `allowed_paths` are disjoint and host subagents exist; balance coding workers against verifier/integration capacity; route uniform migrations to 1 tested `T0` codemod (`E30`).
- **Wait-vs-Stall, Side-Effect Liveness & `Fresh Subagent by Default` (`E08`, `E26`):** Use `sp task check-stall` and `sp graph status` (which cross-check git commit/receipt physical side-effects and `.stackpowers/runs/decisions.tsv`) to distinguish `waiting` CI from `stalled` workers. Prefer spawning a **fresh subagent with a clean compiled brief** over resuming a polluted failed-attempt transcript; require root-orchestrator countersign on cross-cutting contract changes.
- **Andon Cord (`sp graph hold`), Upstream Invalidation (`E27`) & `sp ketchup`:** Pull `sp graph hold --reason "<text>"` to freeze the DAG to zero-writes on systemic breakage (`--release` to resume); run `sp graph invalidate --id <id>` when upstream interfaces change; emit `<100-word` operator summaries with **One-Way Doors** via `sp ketchup`.
- **Cross-Harness Pure-CLI Swarm (`sp swarm`):** Use [Cross-Harness Swarm](../../playbooks/cross-harness-swarm.md) (`sp swarm doctor|configure|explore|prepare|exec|run|status|cancel|recover|steer|merge`) for Hourglass cross-harness orchestration (`T3` orchestrator -> optional `sp swarm explore` `<=2KB` scout map -> external worktrees with auto-linked gitignored deps -> staggered `T1/T2` ephemeral CLI workers across `opencode|codex|claude|agy` with live `0`-token status, `stall_timeout_sec`/`max_turns`, adaptive `429` backoff -> `T0` Scope Fence + `WORKER_NOTE` handoff + `sp verify run` + `gate.mjs:checkPremiseLoop` -> `T3/T4` independent read-only reviewer -> `shipStack`-gated topological merge).
- **Zero-Config Natural-Language Harness/Model Selection:** Never ask users to hand-edit `profiles.json`. When the user briefly names a harness or model (e.g., *"3 claude sonnet workers, codex review"* or *"opencode scout + worker, codex review"*), translate it directly into `--worker`, `--reviewer`, and `--explorer` specs `<harness[:model][#effort][@agent]>` on `sp swarm`, or save defaults via `sp swarm configure --worker <spec> --reviewer <spec> --explorer <spec> --scope user`. When omitted, inspect `sp swarm doctor --json` and select from available harnesses while preserving `E05` reviewer independence.
- **`autonomous-loop` & `E10` Honesty:** Inspect `sp route-preflight` `host_capabilities` and `dispatch_capabilities` (`absent | binary-only | live-smoke-verified`). When no CLI dispatch or native subagent is available, run sequentially (`Worker -> Verifier -> Reviewer`) or mark `BLOCKED`; when `background_wake_daemon` is `false`, refuse unattended/overnight continuation promises.

## Worker Ownership, Scope & Retry Decisions (E02, E03, E09)
- **Scope Intersection (`E02`):** Every worker commit must satisfy both `contract.scope.allowed_paths` and `node.allowed_paths` (traversal normalized; renames checked on source and destination; absent `node.allowed_paths` inherits the contract; explicit read-only and `!pattern` / `denied_paths` denials win).

| Worker State / Signal | Decision | Disjoint Sibling Work |
| --- | --- | --- |
| **Busy** (`WORKER_CLAIM_BLOCKED`, `REVIEWER_CLAIM_BLOCKED`, or `WORKER_STILL_ALIVE`) | Do not launch a second writer or reviewer on the same task. Keep the active `worker_claim` / `reviewer_claim` (tracked with `owner_pid`) running, or intervene explicitly via `sp swarm steer` / `sp swarm cancel --task <id> --dispatch-id <id>`. | Keep dispatching ready disjoint slices; claims are task-scoped and short graph locks release before process launch. |
| **Canceled** (`sp swarm cancel --task <id> [--dispatch-id <id>]` -> `NEEDS_FIX`, `WORKER_CANCELED`) | Claim revocation commits atomically before signaling the child PID. Late returning output is rejected (`stale_result: true`) without mutating graph state, `live/<task>.json`, or ledger verdicts. Re-dispatch with a fresh compiled brief only if budget remains. | Keep running; cancellation affects only the targeted task/dispatch. |
| **Stalled / Dead Process** (`sp task check-stall`, dead `owner_pid` + child PID, or stale lock) | Dead-PID lock files reclaim automatically (`store-lock.mjs`). Run `sp swarm recover --task <id> [--role auto\|worker-owner\|reviewer] [--dry-run]` to move a provably dead worker to `NEEDS_FIX` or release a dead reviewer claim on `VERIFYING`. On `STALE_OWNER_UNKNOWN` (legacy `RUNNING` node lacking `owner_pid`), hold/reconcile or explicitly cancel — never launch another writer blindly. | Keep running; isolate only the stalled task until recovered or reconciled. |
| **Exhausted** (`RETRY_BUDGET_EXHAUSTED` -> `NEEDS_DECISION`, `E03_SAME_PREMISE_LOOP` -> `NEEDS_DECISION`, or `INFRA_RETRY_EXHAUSTED` -> `BLOCKED`) | Persistent `contract.budget.max_retries` (narrowed by `node.max_retries`) caps product attempts at `1 + max_retries` (`0` = 1 primary attempt) across rounds and restarts (`node.product_attempts` + ledger). Stop retrying the slice and escalate. Pure transport `infra_failed` does not consume product retries or trip `E03` (bounded separately by `INFRA_RETRY_EXHAUSTED`), while a `fallback_model` completing product work counts as 1 attempt. | Keep disjoint ready slices runnable unless systemic breakage warrants Andon `sp graph hold`. |

## Stop & Deferral Rules
- Stop at `contract.endpoint` (`E13`); log out-of-scope ideas to `.stackpowers/deferred-work.md` ([deferred-work.md](../../templates/deferred-work.md), `E25`).

## Canonical References
- Playbooks: [route-program-orchestration.md](../../playbooks/route-program-orchestration.md), [cross-harness-swarm.md](../../playbooks/cross-harness-swarm.md), [route-autonomous-run.md](../../playbooks/route-autonomous-run.md), [ship-pr-stack.md](../../playbooks/ship-pr-stack.md), [checkpoint-resume.md](../../playbooks/checkpoint-resume.md), [execution-routing.md](../../playbooks/execution-routing.md), [model-routing.md](../../playbooks/model-routing.md)
- Roles, schemas & policies: [orchestrator.md](../../roles/orchestrator.md), [worker-owner.md](../../roles/worker-owner.md), [verifier.md](../../roles/verifier.md), [integration.md](../../roles/integration.md), [task-graph.schema.json](../../schemas/task-graph.schema.json), [checkpoint.schema.json](../../schemas/checkpoint.schema.json), [policies.md](../../principles/policies.md), [MATRIX.md](../../adapters/MATRIX.md)
