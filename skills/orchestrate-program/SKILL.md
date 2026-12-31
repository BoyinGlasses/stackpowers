---
name: orchestrate-program
description: Coordinate multi-slice plans, branch ownership locks, compiled briefs, checkpoints, and parallel host-native worker handoffs.
---

# Orchestrate Program

## Purpose
Coordinate vertical-slice plans (`plan.json`), `1 writer per branch` locks (`E09`), capacity balance, `E26` wait-vs-stall detection, `E27` invalidation, recovery, and bounded autonomous loops.

## Apply / Skip
- **Apply:** `program-orchestration` (`orchestrated`/`product-engineering`) and `autonomous-run` (`engineered`).
- **Skip (`E01`, `E15`, `E30`):** Single slices, read-only routes, or uniform mechanical edits (use 1 `T0` codemod).

## Roles & Authority
- [Orchestrator](../../roles/orchestrator.md) (7 roles total), [Worker-Owner](../../roles/worker-owner.md), [Verifier](../../roles/verifier.md), [Integration](../../roles/integration.md).
- `orchestrator-no-worker-code`; workers never widen scope or self-approve (`E05`, `E09`). `git worktree` is not an OS sandbox.

## Capabilities
- **Plan & ownership:** Scaffold and validate acyclic slices via `sp plan init` and `sp plan validate` (`E09`). Prove 1 root slice first; compile/pack bounded worker briefs via `sp context compile` and `sp context pack`.
- **Parallelism & `E30`:** Fan out only disjoint `allowed_paths` on separate worktrees; codemod uniform N-file edits.
- **Checkpoints, budgets & `ketchup` (`E08`, `E26`):** Persist handoffs via `sp checkpoint save`, `sp checkpoint load`, `sp checkpoint reconcile`;
  route & audit cost via `sp budget route`, `sp budget report`; surface One-Way Doors via `sp ketchup`. Prefer fresh subagents over polluted transcripts.
- **Host-native subagent + `T0` loop:** Follow [native-subagent-loop.md](references/native-subagent-loop.md) for the 4-stage Plan/Compile -> Native Implementer -> 0-token `T0` Gate -> Independent Spec/Quality Reviewer loop (`E03`, `E05`, `E09`, `E10`).
- **`E10` honesty:** Check `sp route-preflight` / `sp doctor` host capabilities; fall back sequentially if the host lacks native subagents, and refuse unattended promises when `background_wake_daemon` is `false`.

## Worker Ownership, Scope & Retry Decisions (E02, E03, E09)
Worker diffs must satisfy `contract.scope.allowed_paths ∩ slice.allowed_paths` (renames checked both sides; deny wins).

| State / Signal | Decision | Sibling Work |
| --- | --- | --- |
| **Busy / Active Owner** | Never double-dispatch on the same branch/worktree (`E09`). | Keep running |
| **Canceled / Superseded** | Reject late results from replaced workers; retry only if budget remains. | Keep running |
| **Stalled / Unverified** | Reconcile via `sp checkpoint reconcile --strict`; halt on uncertain ownership (`E08`, `E26`). | Keep running |
| **Exhausted** (`E03` / retry budget) | Stop after 2 same-premise fails (`attack-the-premise`) or retry cap; separate infra failures (`BLOCKED`). | Hold if shared blocker |

## References
- [native-subagent-loop.md](references/native-subagent-loop.md), [routes.md](../../playbooks/routes.md#program-orchestration),
  [ship-pr-stack.md](../../playbooks/ship-pr-stack.md), [checkpoint-resume.md](../../playbooks/checkpoint-resume.md),
  [execution-routing.md](../../playbooks/execution-routing.md), [model-routing.md](../../playbooks/model-routing.md),
  [policies.md](../../principles/policies.md), [MATRIX.md](../../adapters/MATRIX.md),
  [deferred-work.md](../../templates/deferred-work.md)
