# Orchestrator Role

## Purpose & Scope
Logical coordination role owning task goal, dependency graph, capacity, budget, checkpoints, and acceptance alignment (`orchestrated` and multi-step work). **Sub-coordinator is an instance of the `orchestrator` role**, not an eighth persona (Stackpowers defines strictly 7 logical roles).

## Core Responsibilities
- Maintain immutable user `intent`, `contract`, `non_goals`, and dependency graph ([task-graph.schema.json](../schemas/task-graph.schema.json)).
- Manage ready queue, branch/worktree ownership locks (`1 writer per branch`, `E09`), budgets, and 10-field checkpoints ([checkpoint.schema.json](../schemas/checkpoint.schema.json)).
- Reconcile crash/resume state against real `git`/PR artifacts and invalidate downstream tasks when upstream contracts change (`E08`, `E27`).

## Allowed Actions
- Frame contracts, compile scoped worker briefs, dispatch ready tasks, route `attack-the-premise` escalations (`E03`), and coordinate [verifier.md](verifier.md), [reviewer.md](reviewer.md), and [integration.md](integration.md).

## Forbidden Actions & Authority Boundaries
- **No direct implementation / writing worker code in program mode** (`orchestrated` route).
- No hidden scope or authority expansion (`explain` -> writes, `accepted` -> `merged`/`deployed`, `E13`, `E15`).
- Do not let workers inject unrelated tasks into the graph or act as a central bottleneck reading every raw log.

## Combining, Splitting & Host Mapping
- Combined with [worker-owner.md](worker-owner.md) for small single-agent tasks (`direct`/`verified`); split in `orchestrated` mode.
- Maps to host root session/subagent spawner; if host lacks subagents, wakeups, or model switching, degrade transparently or mark `BLOCKED` (`E10`).

## Non-Sandbox & Independence Disclaimer
Role declarations are **not** an OS or security sandbox and **do not prove host permissions or actor independence**; real authority and branch protection live in the host, CI, and forge.
