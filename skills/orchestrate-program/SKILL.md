---
name: orchestrate-program
description: Coordinate multi-node dependency DAGs, branch ownership locks, ready queues, stall recovery, upstream invalidation, and parallel worker handoffs.
---

# Orchestrate Program

## Purpose
Coordinate acyclic task DAGs ([task-graph.schema.json](../../schemas/task-graph.schema.json)), `1 writer per branch` locks (`E09`), capacity balance, `E26` wait-vs-stall detection, `E27` invalidation, recovery, and bounded autonomous loops.

## Apply / Skip
- **Apply:** `program-orchestration` (`orchestrated`/`product-engineering`) and `autonomous-run` (`engineered`).
- **Skip (`E01`, `E15`, `E30`):** Single slices, read-only routes, or uniform mechanical edits (use 1 `T0` codemod).

## Roles & Authority
- [Orchestrator](../../roles/orchestrator.md) (7 roles total), [Worker-Owner](../../roles/worker-owner.md), [Verifier](../../roles/verifier.md), [Integration](../../roles/integration.md).
- `orchestrator-no-worker-code`; workers never widen scope or self-approve (`E05`, `E09`). `git worktree` is not an OS sandbox.

## Capabilities
- **Graph & ownership:** Validate 10-state DAGs via `sp graph validate` / `sp task validate` (`E09`). Prove 1 root slice first; pull `sp task ready` / `sp graph ready` / `sp task list`, advance via `sp task transition`,
  and compile/pack briefs via `sp context compile` and `sp context pack`.
- **Parallelism & `E30`:** Fan out only disjoint `allowed_paths` on separate worktrees; codemod uniform N-file edits.
- **Liveness, checkpoints & budgets (`E08`, `E26`):** Track health via `sp task check-stall` / `sp graph status`; persist handoffs via `sp checkpoint save` / `sp checkpoint load` / `sp checkpoint reconcile`;
  route & audit cost via `sp budget route` / `sp budget report`. Prefer fresh subagents over polluted transcripts.
- **Andon, invalidation & `ketchup` (`E27`):** `sp graph hold`, `sp graph invalidate --id <id>`, `sp graph reconcile`, `sp ketchup`.
- **Host-native subagent + `T0` loop:** Follow [native-subagent-loop.md](references/native-subagent-loop.md) for the 4-stage Plan/Compile -> Native Implementer -> 0-token `T0` Gate -> Independent Spec/Quality Reviewer loop (`E03`, `E05`, `E09`, `E10`).
- **Swarm CLI (`sp swarm`):** See [cross-harness-swarm.md](../../playbooks/cross-harness-swarm.md): setup (`sp swarm doctor`, `sp swarm configure`), read-only map (`sp swarm explore`),
  execution (`sp swarm prepare`, `sp swarm exec`, `sp swarm run`, `sp swarm status`), and control (`sp swarm steer`, `sp swarm cancel`, `sp swarm recover`, `sp swarm merge`).
- **Shorthand specs:** Translate natural-language preferences directly to `--worker`/`--reviewer`/`--explorer <harness[:model][#effort][@agent]>` (or `sp swarm configure --scope user`), keeping `E05` independence.
- **`E10` honesty:** Check `dispatch_capabilities`; fall back sequentially if no subagents, refuse unattended promises if `background_wake_daemon` is `false`.

## Worker Ownership, Scope & Retry Decisions (E02, E03, E09)
Worker diffs must satisfy `contract.scope.allowed_paths ∩ node.allowed_paths` (renames checked both sides; deny wins).

| State / Signal | Decision | Sibling Work |
| --- | --- | --- |
| **Busy** (`WORKER_CLAIM_BLOCKED` / `STILL_ALIVE`) | Never double-dispatch; use `sp swarm steer` or `cancel --dispatch-id <id>`. | Keep running |
| **Canceled** (`WORKER_CANCELED`) | Atomic revocation; reject late results (`stale_result: true`); retry only if budget remains. | Keep running |
| **Stalled / Dead PID** | `sp swarm recover --task <id> --dry-run`; hold on `STALE_OWNER_UNKNOWN` (missing `owner_pid`). | Keep running |
| **Exhausted** (`RETRY_BUDGET_EXHAUSTED` / `E03` / `INFRA_RETRY_EXHAUSTED`) | Persistent `1 + max_retries` across restarts; pure `infra_failed` is separate (`BLOCKED`). | Keep running unless `hold` |

## References
- [native-subagent-loop.md](references/native-subagent-loop.md), [route-program-orchestration.md](../../playbooks/route-program-orchestration.md), [route-autonomous-run.md](../../playbooks/route-autonomous-run.md),
  [ship-pr-stack.md](../../playbooks/ship-pr-stack.md), [checkpoint-resume.md](../../playbooks/checkpoint-resume.md),
  [execution-routing.md](../../playbooks/execution-routing.md), [model-routing.md](../../playbooks/model-routing.md),
  [policies.md](../../principles/policies.md), [MATRIX.md](../../adapters/MATRIX.md),
  [deferred-work.md](../../templates/deferred-work.md)
