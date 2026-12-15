# Scope Integrity Lens

Non-workflow review guidance (`E15`, `E29`): Informs review judgment only; never authorizes extra implementation, merges, or unrequested refactors.

## Purpose & Risk Question
Does the implementation deliver everything required by the contract without missing behavior, unrequested abstractions, or misunderstood requirements (`E02`, `E17`)?

## Applicability & Skip Triggers
- **Apply:** All implementation and review routes at `verified`+ rigor.
- **Skip:** Obvious single-edit `direct` tasks unless unrequested layers or extra dependencies appear (`E01`, `E02`).

## What to Inspect
- Actual `git diff` and, when an active contract exists, `sp scope review --contract <path> --repo <dir> --json` (`T0`) output against `contract.goal`, `non_goals[]`, `scope.allowed_paths`, and `.stackpowers/deferred-work.md`.
- Classify gaps strictly into **Missing**, **Extra**, or **Misunderstood**.
- Check `E17` fairness: do not reject a necessary contract-preserving refactor solely on file or `LOC` count.

## Concrete Evidence Requirements
- Exact touched paths outside `allowed_paths`, diff hunks (`file:line`), unrequested symbols (such as `ExportRegistry`, `JobQueue`, `ExportCache` in `E02`), or `DW-*` entries in [deferred-work.md](../templates/deferred-work.md) (`E25`).
- Consume deterministic `sp scope review` output instead of manually re-scanning diff stats (`E21`).

## Verdict & Output Contract
- **Verdicts:** `PASS` | `FAIL` | `INCONCLUSIVE` | `BLOCKED` with explicit `missing[]`, `extra[]`, `misunderstood[]`, and `deferred[]` buckets.
- **Severity:** Material `Missing`, `Extra`, or `Misunderstood` = `blocker`; unrelated bugs or cleanup ideas = `deferred` (`E12`, `E25`).

## Composition, Merging & `E12` Discipline
- Merges cleanly over shared diff with [intent-alignment.md](intent-alignment.md) and [simplicity.md](simplicity.md) while keeping a dedicated `## Scope Integrity` verdict block.
- Enforce `E12` zero rubric drift: evaluate strictly against authorized contract and `non_goals`, never invent future scope.
