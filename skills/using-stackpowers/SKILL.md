---
name: using-stackpowers
description: Adaptive engineering router and policy entrypoint for software tasks, selecting the smallest route, rigor mode, and verification proof based on intent, repo context, and host capabilities.
---

# Using Stackpowers

Route work to the smallest route, rigor, and real-product proof—no ceremony on trivial edits.
- **Skip / `<SUBAGENT-STOP>`:** Scoped subagents follow their brief directly; never expand scope.
- **T0 CLI:** Use `sp` (`node "$STACKPOWERS_CLI"` externally); run `sp route-preflight` if intent/rigor is unclear.

## 7 Tier-1 Core Commands
- `sp contract` (`init|revise|close`) — intent, scope, endpoint, authority.
- `sp verify` (`scaffold|run|fault-probe|check-drift`) — real-product drivers.
- `sp gate` (`evaluate`) — fresh proof (`INCONCLUSIVE`/`BLOCKED` != `PASS`).
- `sp scope` (`review`) — diff vs `allowed_paths`.
- `sp garden` (`audit`) — bloat/slop check.
- `sp graph` / `sp task` — DAG, ready queue, holds, transitions.
- `sp trace` (`summary|diagnose`) — run summaries & diagnosis.

## Rigor & Boundaries
- **Rigor:** `direct` -> `verified` -> `engineered` -> `orchestrated` / `product-engineering`.
- **Read-only (`E15`):** `explain`/`plan`/`review` = zero writes (no task state).
- **Authority (`E13`):** Match direct user request; never silently advance `accepted` -> `merge-ready` -> `merged` -> `deployed`.
- **Proof (`E05`, `E06`, `E07`, `E29`):** Real paths (`E06`), fresh `HEAD`/contract/verifier (`E07`), no weakened tests (`E05`), no reference-driven refactors (`E29`); 2 same-premise fails -> `attack-the-premise`.
- **Honesty:** Missing telemetry = `"unavailable"` (never `0`); report missing host capabilities honestly.

## References
[Adaptive Router](references/adaptive-router.md) | [11 Routes](references/routes.md) | [5 Rigor Modes](references/rigor-modes.md)
