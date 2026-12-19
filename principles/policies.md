# Cross-Cutting Policies

Non-workflow reference (`E29`): Reading these policies informs local judgment only and **is not permission or authorization** to initiate extra work, write code in read-only routes, activate workflows, or perform broad refactors (`E15`, `E29`).

## 8 Cross-Cutting Policies

1. **`verification-first`**: Establish proof capability and falsifiable checks before scaling autonomy; never invent SLAs when baselines are absent ([prove-it-works.md](prove-it-works.md), [test-behavior.md](test-behavior.md), `E18`).
2. **`scope-integrity`**: Enforce authorized `goal`, `non_goals`, and `allowed_paths`; reject Missing/Extra/Misunderstood work; list unrelated discoveries in the
  reply, or log them to [deferred-work.md](../templates/deferred-work.md) only with write authority (`E02`, `E16`, `E25`).
3. **`evidence-over-claims`**: Require fresh `HEAD` SHA, `contract_revision`, and `verifier.revision` in 14-field receipts ([evidence-receipt.json](../templates/evidence-receipt.json)); `INCONCLUSIVE` and `BLOCKED` never equal `PASS` (`E07`, `E31`).
4. **`simplicity-by-default`**: Reuse existing code and choose the smallest sufficient solution; apply the deletion test before adding layers ([laziness-protocol.md](laziness-protocol.md), [subtract-before-add.md](subtract-before-add.md), `E01`, `E02`, `E17`).
5. **`context-discipline`**: Apply progressive disclosure and durable out-of-chat state per [context-discipline.md](context-discipline.md) (`E08`, `E22`).
6. **`bounded-autonomy`**: Bound retries via [attack-the-premise.md](attack-the-premise.md) (2 same-premise failures -> premise test), respect budgets, and stop on explicit stop, missing host capability (`E10`), or missing authority (`E13`).
7. **`separation-of-authority`**: Keep writer, independent verifier, reviewer, and integration authority distinct where risk requires; forbid worker self-approval
  of gate relaxations (`E05`); keep `accepted`, `merge-ready`, `merged`, and `deployed` strictly separate (`E13`, `E32`). Role prose is **not** an OS/security sandbox
  (`E10`).
8. **`correct-at-the-source`**: Fix root causes and encode repeatable lessons at the lowest effective structural layer ([encode-lessons.md](encode-lessons.md), `E14`).

## 4 Supporting Policy Dimensions

- **`progressive-rigor`**: Scale process across `direct` -> `verified` -> `engineered` -> `orchestrated` -> `product-engineering` ([rigor-modes.md](../skills/using-stackpowers/references/rigor-modes.md))
  only when measured uncertainty or risk demands it (`E01`).
- **`model-escalation`**: Run deterministic `T0` tools first (`E21`); escalate reasoning (`T1`–`T4`) on concrete unresolved uncertainty rather than blindly retrying (`E11`).
- **`context-affinity`**: Group reasoning steps sharing diff and contract context when safe; split deterministic tool runs and independent authority checks (`E12`, `E21`).
- **`explicit-trust-and-permissions`**: Earn autonomy per risk class; never infer implicit permission for external writes, merges, deployments, or production data mutations (`E13`, `E15`).
