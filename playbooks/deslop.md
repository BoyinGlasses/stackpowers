# Deslop Playbook

Strip speculative abstractions, redundant pass-through layers, dead branches, and symptom-masking workarounds from active diffs without eroding required invariants or legitimate refactors.

## Applicability & Skip Rules
- **When:** Reviewing or cleaning up AI-authored or multi-file changes at `verified`+ rigor that exhibit speculative registries/caches/formats (`E02`), wrapper bloat, or dead code.
- **Minimum Rigor:** `verified`.
- **Skip when:** Trivial `direct` edits (`E01`) or changes whose complexity is strictly required by contract invariants or behavior-preserving decomposition (`E17`).
- **Read-Only Mode (`E15`):** Under `review-only`, emit findings without modifying files.

## Roles & Authority
- **Primary Roles:** [Reviewer](../roles/reviewer.md) diagnoses slop under `review-work`; [Worker/Owner](../roles/worker-owner.md) executes authorized cleanup under `execute-work`.
- **Execution Split (`E21`):** Use deterministic `T0` diff stats (`git diff --stat`, or `sp scope review` via `tools/lib/scope-diff.mjs` once implemented) and re-run `T0` verification after any removal.

## Conditional Steps
1. **Inspect diff against `contract.goal` and `non_goals[]`:** Run `T0` diff review against [contract.schema.json](../schemas/contract.schema.json) (`review-work` at `skills/review-work/SKILL.md`, [Scope Integrity Lens](../lenses/scope-integrity.md), [Simplicity Lens](../lenses/simplicity.md)).
2. **Identify Code, Comment & Prose Slop (`sp garden audit --diff-only`):** Flag unrequested extension hooks, speculative registries/queues/caches (`E02`), shallow
  pass-through wrappers, dead code, symptom-masking `if (!x) return` guards ([boundary-discipline.md](../principles/boundary-discipline.md)), self-narrating comments
  outside the 5 external-constraint exceptions ([minimize-reader-load.md](../principles/minimize-reader-load.md)), and AI rhetorical filler (`/unslop`) in docs or
  PR summaries ([Subtract Before Add](../principles/subtract-before-add.md), [Laziness Protocol](../principles/laziness-protocol.md)).
3. **Apply `E17` Fairness Gate:** Exempt added files, LOC, or helpers genuinely needed for contract invariants (such as RFC escaping or column ordering) or clean behavior-preserving refactors (`E17`).
4. **Act by route write boundary (`E15`):**
   - **If `review-only`:** Emit isolated `## Simplicity` and `## Scope Integrity` findings (`blocker | suggestion | deferred`, `E12`); make zero edits.
   - **If write-authorized (`execute-work`):** Delete only in-scope slop, defer pre-existing unrelated cleanup to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`),
  and re-run `T0` verification on the new `HEAD` (`E07`).

## Scope & Non-Duplication Boundaries
- Canonical simplicity & scope lens criteria live in [Simplicity Lens](../lenses/simplicity.md) and [Scope Integrity Lens](../lenses/scope-integrity.md).
- Never use `deslop` as a pretext for unrequested codebase-wide refactoring (`E29`) or removing test assertions (`E05`).

## Exit Criteria & Evidence
- Speculative/dead slop removed (or reported in `review-only`), `E17` fairness preserved, and fresh `T0` verification `PASS` on current `HEAD` if edits occurred (`E07`).
- **Stop:** Return `PASS | FAIL` verdict to `review-work` or `sp gate evaluate`.

## Canonical References
- [Simplicity Lens](../lenses/simplicity.md), [Scope Integrity Lens](../lenses/scope-integrity.md)
- [Laziness Protocol](../principles/laziness-protocol.md), [Subtract Before Add](../principles/subtract-before-add.md), [Cross-Cutting Policies](../principles/policies.md)
- [Reviewer Role](../roles/reviewer.md), [Worker/Owner Role](../roles/worker-owner.md)
- [Deferred Work Template](../templates/deferred-work.md), [Contract Schema](../schemas/contract.schema.json)
- Canonical skills/tools (M2.3+): `review-work` (`skills/review-work/SKILL.md`), `execute-work` (`skills/execute-work/SKILL.md`), `sp scope review` (`tools/lib/scope-diff.mjs`)
