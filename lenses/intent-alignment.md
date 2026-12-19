# Intent Alignment Lens

Non-workflow review guidance (`E15`, `E29`): Informs review judgment only; never authorizes code writes, merges, or unrequested refactors.

## Purpose & Risk Question
Does the contract, plan, and resulting diff faithfully preserve the user's immutable `intent`, requested `endpoint`, and `authority` without silent expansion or distortion (`E16`)?

## Applicability & Skip Triggers
- **Apply:** `verified`+ rigor, `review-only`, any task where an agent derived `goal` or `acceptance` from natural language (`E16`), or prompts with ambiguity/contradiction (`E18`).
- **Skip:** Trivial `direct` edits where the user prompt maps 1:1 to a single unambiguous line change (`E01`).

## What to Inspect
- Immutable `contract.intent` versus `goal`, `non_goals[]`, `acceptance[]`, `endpoint`, and `authority` ([contract.schema.json](../schemas/contract.schema.json)).
- Actual `git diff` and produced outputs against requested endpoint (`explain` vs `implement-and-verify` vs `merge-ready` vs `merged`).
- Contradictory instructions (e.g., `"review only"` paired with write actions, or `"fast"` without workload/baseline [`E18`]).

## Concrete Evidence Requirements
- Side-by-side quote of `contract.intent` vs divergent `goal`, `acceptance`, or diff symbol (`file:line`), or explicit contradiction diagnostic.
- Passing spec-authored tests never override an intent mismatch (`E16`).

## Verdict & Output Contract
- **Verdicts:** `PASS` (aligned) | `FAIL` (`blocker`: silent intent expansion, unauthorized endpoint/write) | `INCONCLUSIVE` | `BLOCKED` (unresolved ambiguity needing user clarification/baseline, `E18`).
- **Severity:** `blocker | suggestion | deferred`. Each finding states violation, consequence, evidence (`file:line`/quote), and targeted repair.

## Composition, Merging & `E12` Discipline
- Shares `contract` + `git diff` context cleanly with [scope-integrity.md](scope-integrity.md) and [simplicity.md](simplicity.md); merged reviews MUST emit a separate `## Intent Alignment` section and never merge away independent intent checks (`E16`).
- Out-of-scope observations defer in the reply, or to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md)) only with write authority; never introduce new requirements mid-review (`E12`).
