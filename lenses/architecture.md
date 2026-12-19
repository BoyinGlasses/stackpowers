# Architecture Lens

Non-workflow review guidance (`E15`, `E29`): Loading or applying this lens guides review judgment only and **never** authorizes unrequested redesign or broad refactoring (`E29`).

## Purpose & Risk Question
Do boundaries, state ownership, module depth, and reuse choices fit the problem cleanly without creating brittle coupling or accidental complexity?

## Applicability & Skip Triggers
- **Apply (selective/risk-triggered only):** `engineered`+ rigor, or diffs introducing a new dependency, public API, schema, state owner, subsystem, or cross-module boundary.
- **Skip:** Routine `direct` or `verified` local bug fixes and small features (`E01`, `E29`).

## What to Inspect
- Module depth (narrow interface hiding real complexity vs shallow pass-through wrappers) ([foundational-thinking.md](../principles/foundational-thinking.md)).
- Single owner per mutable state, reuse of existing repo patterns, and deletion test ([subtract-before-add.md](../principles/subtract-before-add.md)).
- Vertical slice vs justified mechanical horizontal/codemod migration (`E30`).

## Concrete Evidence Requirements
- Exact symbol, schema, or import-boundary citations (`file:line`) from diff and callers.
- Concrete deletion-test or coupling cost argument explaining why complexity is unjustified vs contract-required (`E17`).

## Verdict & Output Contract
- **Verdicts:** `PASS` | `FAIL` | `INCONCLUSIVE` | `BLOCKED`.
- **Severity:** `blocker` only for material ownership, boundary, or coupling defects with concrete cost; otherwise `suggestion` or `deferred`.

## Composition, Merging & `E12` Discipline
- May share context with [simplicity.md](simplicity.md) or [regression-blast-radius.md](regression-blast-radius.md) at `engineered`+ rigor; keep out of routine `direct`/`verified` reviews (`E01`).
- Emits an isolated `## Architecture` section; unrelated structural cleanup is deferred in the reply, or to `.stackpowers/deferred-work.md` only with write authority (`E12`, `E25`), never forced onto the active PR.
