# Simplicity Lens

Non-workflow review guidance (`E15`, `E29`): Informs necessity and deslop judgment only; never authorizes unrequested cleanup outside task scope (`E29`).

## Purpose & Risk Question
Is every added abstraction, layer, flag, and workaround strictly necessary for the authorized contract ([laziness-protocol.md](../principles/laziness-protocol.md), [subtract-before-add.md](../principles/subtract-before-add.md))?

## Applicability & Skip Triggers
- **Apply:** `verified`+ diffs and AI-authored patches prone to defensive bloat, dead code, redundant wrappers, or speculative extensibility (`E02`).
- **Skip:** Obvious one-line `direct` fixes with zero added abstractions (`E01`).

## What to Inspect
- Unrequested registries, queues, caches, plugin hooks, extra formats, or pass-through wrappers (`E02`).
- Duplicated logic, speculative feature flags, and symptom-masking workarounds.
- Apply `E17` fairness: complexity genuinely required by the contract or a behavior-preserving refactor is **exempt** from rejection.

## Concrete Evidence Requirements
- Exact diff `file:line` of the unnecessary construct plus a deletion-test explanation showing a simpler equivalent that preserves all invariants.
- Never block solely on file count or `LOC` delta without demonstrating unnecessary complexity (`E17`).

## Verdict & Output Contract
- **Verdicts:** `PASS` (minimal sufficient) | `FAIL` (`blocker`: material overengineering/slop like `E02`) | `INCONCLUSIVE` | `BLOCKED`.
- **Severity:** `blocker | suggestion | deferred`.

## Composition, Merging & `E12` Discipline
- Merges cleanly over shared diff + contract with [intent-alignment.md](intent-alignment.md) and [scope-integrity.md](scope-integrity.md) (plus [architecture.md](architecture.md) when triggered), emitting a distinct `## Simplicity` section.
- Pre-existing unrelated cleanup deferrals go in the reply, or to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`) only with write authority; enforce zero rubric drift (`E12`).
