# Regression & Blast Radius Lens

Non-workflow review guidance (`E15`, `E29`): Informs review judgment only; never authorizes unrelated edits outside the active contract.

## Purpose & Risk Question
What downstream consumers, invariants, data/API contracts, dependent tasks, or trunk interactions could this change break (`E20`, `E27`, `E32`)?

## Applicability & Skip Triggers
- **Apply:** Edits to shared modules, exported APIs, schemas, auth/access guards (`E20`), `refactor` routes (`E17`), upstream DAG changes (`E27`), or trunk rebases (`E32`).
- **Skip:** Self-contained private edits with zero shared callers or external contract impact (`E01`).

## What to Inspect
- Direct and transitive callers/consumers of modified exports, schemas, and shared state.
- Preserved ordering, concurrency, and backward-compatibility invariants.
- Dependent downstream task contracts (`E27`) and current trunk merge/rebase state (`E32`).

## Concrete Evidence Requirements
- Exact consumer `file:line` references, affected invariants, and targeted regression proof covering impacted callers.
- Reuse valid unchanged independent receipts when justified (`E24`); require fresh proof when trunk or upstream interface changed (`E07`, `E27`, `E32`).

## Verdict & Output Contract
- **Verdicts:** `PASS` (consumers verified) | `FAIL` (`blocker`: broken consumer/invariant) | `INCONCLUSIVE` (impacted caller untested) | `BLOCKED`.
- **Severity:** `blocker | suggestion | deferred`. Findings state affected consumer, failure mechanism, evidence, and targeted check/repair.

## Composition, Merging & `E12` Discipline
- Merges naturally over shared diff + consumer map with [correctness.md](correctness.md) (and [security.md](security.md) when auth guards are touched); emits its own `## Regression & Blast Radius` section.
- Unrelated fragile consumers noticed during inspection are deferred in the reply, or to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`) only with write authority, never forced as scope creep (`E12`).
