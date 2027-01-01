---
name: using-stackpowers
description: Adaptive engineering router and policy entrypoint for software tasks, selecting the smallest route, rigor mode, and verification proof based on intent, repo context, and host capabilities.
---

# Using Stackpowers

Smallest route, rigor, and real proof; no ceremony on trivial edits.
- **`<SUBAGENT-STOP>`:** Scoped subagents follow their brief only.
- **T0 CLI (`sp`):** `node "<STACKPOWERS_CLI_PATH>" <cmd>` (no bare `sp` on Windows `pwsh`=`Set-ItemProperty`/POSIX `$STACKPOWERS_CLI`); `sp route-preflight` if unsure.

## 10-Step Adaptive Router
1. Read request & minimal context.
2. Identify goal, endpoint, & authority (`E13`, `E15`).
3. Inspect repo facts & host capabilities.
4. Pick rigor (`direct` -> `verified` -> `engineered` -> `orchestrated` / `product-engineering`) & route.
5. Clarify blocking ambiguity or state bounded assumption.
6. Load only decision-relevant refs.
7. Execute verifiable slice with real proof (`E06`).
8. On 2 same-premise fails: `attack-the-premise`.
9. Gate on fresh `HEAD`/contract/verifier (`E07`); no test weakening (`E05`) or extra refactors (`E29`).
10. Stop at authorized endpoint; missing metrics = `"unavailable"` (never `0`).

## 7 Tier-1 Core Commands
- `sp contract` (`init|revise|close`), `sp verify` (`scaffold|run|fault-probe|check-drift`), `sp gate` (`evaluate`), `sp scope` (`review`), `sp garden` (`audit`), `sp plan` (`init|validate`), `sp trace` (`summary|diagnose`).
- **Boundaries:** `explain`/`plan`/`review` = zero writes (`E15`); `INCONCLUSIVE`/`BLOCKED` != `PASS`; never silently advance `accepted` -> `merge-ready` -> `merged` -> `deployed`.

## References
[Adaptive Router](references/adaptive-router.md) | [11 Routes](references/routes.md) | [5 Rigor Modes](references/rigor-modes.md)
