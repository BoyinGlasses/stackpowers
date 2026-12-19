# Correctness Lens

Non-workflow review guidance (`E15`, `E29`): Informs review judgment only; never authorizes product edits during read-only review (`E15`).

## Purpose & Risk Question
Does the artifact behave correctly on the **real product path**, preserve `contract.invariants[]`, and resolve the causal defect or requirement (`E06`)?

## Applicability & Skip Triggers
- **Apply:** Any code, configuration, or behavioral change (`bug-fix`, `feature`, `refactor`, `performance`, `pr-finishing`).
- **Skip:** Pure documentation or non-behavioral comment edits with zero executable impact.

## What to Inspect
- Real CLI/API/UI/DB execution output (`expected` vs `observed`), persisted state after reload, and causal bug repro -> fix mechanism (`E06`).
- Boundary, empty, error-handling, ordering, and stale-response race paths.
- 14-field receipts ([evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)); reject unit-mock-only proof or screenshots treated as persistence proof.

## Concrete Evidence Requirements
- Repro command and real product-path output bound to current `HEAD` SHA (`artifacts[]` existing on disk).
- Concrete `blocker` defects require reproduction or mechanism evidence; speculative edge concerns without rationale or test cannot block (`E12`).

## Verdict & Output Contract
- **Verdicts:** `PASS` (real path verified) | `FAIL` (`blocker`: defect reproduced or invariant broken) | `INCONCLUSIVE` (missing/mock-only evidence) | `BLOCKED` (environment/fixture missing).
- **Severity:** `blocker | suggestion | deferred` with violation, consequence, evidence (`file:line` + command), and targeted repair.

## Composition, Merging & `E12` Discipline
- Shares diff + receipts with [regression-blast-radius.md](regression-blast-radius.md) (and risk-triggered [security.md](security.md) / [performance.md](performance.md)); emits its own `## Correctness` section without diluting [scope-integrity.md](scope-integrity.md).
- Defer unrelated bugs discovered during review in the reply, or to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`) only with write authority.
