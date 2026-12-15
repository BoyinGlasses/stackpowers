# Review-Only Route Playbook

Audit a diff, PR, or existing module (`review PR`, `audit diff`, `inspect changes`) strictly read-only—producing grounded, lens-separated findings without modifying code or inventing new scope.

## Applicability & Skip Rules
- **Route ID:** `review-only` ([11 Adaptive Routes](../skills/using-stackpowers/references/routes.md))
- **Minimum / Default Rigor:** `direct` (for small obvious diffs, `E01`) scaling to `verified` (standard contract/PR review, [5 Progressive Rigor Modes](../skills/using-stackpowers/references/rigor-modes.md))—never forcing heavy `engineered` ceremony onto straightforward reviews.
- **Write Boundary:** `none` (`write_allowed: false`, `E15`). Do not edit product source, tests, configs, or task state.
- **Endpoint:** `review` ([Contract Schema](../schemas/contract.schema.json)).
- **Skip heavy lenses when:** Diff is a small localized `direct` change (`E01`) — check scope/correctness concisely without running full multi-lens panels.

## Roles & Authority
- **Primary Role:** [Reviewer](../roles/reviewer.md) evaluates diff & evidence; `T0` deterministic helpers supply diff/gate state (`E21`).
- **Boundary Note (`E13`, `E15`, `E29`):** Never escalate `review` into code writes, branches, merges, or new product requirements.

## Conditional Steps
1. **Preflight diff & evidence (`T0`, `E21`):** Compare `git diff <base>...HEAD` and local changes with the actual request. If no active contract exists, skip `sp scope review` and `sp gate evaluate`, do not initialize `.stackpowers/contract.json`, report the missing contract/proof under Scope Integrity and Verification Gap, and continue strictly read-only. If a contract exists, check `contract.goal` and `non_goals[]` ([schema](../schemas/contract.schema.json)) against the request:
   - When an active contract and a known base exist, run `node bin/sp.mjs scope review --contract .stackpowers/contract.json --base <base> --head HEAD --repo . --json`.
   - When both an active contract and a receipt exist, run `node bin/sp.mjs gate evaluate --contract .stackpowers/contract.json --receipt .stackpowers/receipt.json --repo . --json`. Missing or stale proof is not a pass. Review findings are not permission to repair.
2. **Select risk-triggered lenses (`E12`):** Always assess [Scope Integrity Lens](../lenses/scope-integrity.md) (`Missing / Extra / Misunderstood`, `E02`), [Correctness Lens](../lenses/correctness.md), and [Verification Gap Lens](../lenses/verification-gap.md) (`E05`, `E07`). Conditionally add:
   - [Intent Alignment Lens](../lenses/intent-alignment.md) when requirement interpretation is uncertain
   - [Regression & Blast Radius Lens](../lenses/regression-blast-radius.md) / [Blast Radius](blast-radius.md) when shared exports or callers change (`E20`)
   - [Security Lens](../lenses/security.md) when auth, permissions, or untrusted input change (`E20`)
   - [Performance Lens](../lenses/performance.md) when hot paths or workloads change (`E18`)
   - [Architecture Lens](../lenses/architecture.md) / [Simplicity Lens](../lenses/simplicity.md) / [Deslop](deslop.md) honoring **`E17` refactor fairness** (do not reject valid refactors solely on LOC/files)
3. **Emit non-diluting lens sections (`E12`):** Output a separate `## <Lens>` verdict section (`PASS | FAIL | INCONCLUSIVE | BLOCKED`) per active lens, classifying findings strictly as `blocker`, `suggestion`, or `deferred` with `file:line` and command evidence (`E31`).
4. **Defer out-of-scope discoveries (`E25`):** List unrelated observations in the reply. Do not create a deferred-work file or turn suggestions into blockers (`E12`).

## Scope & Non-Duplication Boundaries
- Canonical review mechanics live in `review-work` (`skills/review-work/SKILL.md`); individual lens criteria live in `../lenses/*.md`.
- Reading lenses or [Cross-Cutting Policies](../principles/policies.md) guides review judgment only (`E29`).

## Exit Criteria & Evidence
- Grounded `## <Lens>` findings packet (`Missing / Extra / Misunderstood` + risk-selected verdicts), zero modified repository files, and explicit `deferred` pointers (`E25`).
- **Stop:** Terminate at `review` endpoint (`E13`, `E15`).

## Canonical References
- [Blast Radius](blast-radius.md), [Deslop](deslop.md)
- [11 Adaptive Routes](../skills/using-stackpowers/references/routes.md), [5 Progressive Rigor Modes](../skills/using-stackpowers/references/rigor-modes.md)
- [Intent Alignment Lens](../lenses/intent-alignment.md), [Scope Integrity Lens](../lenses/scope-integrity.md), [Correctness Lens](../lenses/correctness.md), [Verification Gap Lens](../lenses/verification-gap.md), [Regression & Blast Radius Lens](../lenses/regression-blast-radius.md), [Security Lens](../lenses/security.md), [Performance Lens](../lenses/performance.md), [Architecture Lens](../lenses/architecture.md), [Simplicity Lens](../lenses/simplicity.md)
- [Reviewer Role](../roles/reviewer.md), [Cross-Cutting Policies](../principles/policies.md)
- [Deferred Work Template](../templates/deferred-work.md), [Contract Schema](../schemas/contract.schema.json)
- Canonical skills/tools (M2.3+): `review-work` (`skills/review-work/SKILL.md`), `sp scope review` (`tools/lib/scope-diff.mjs`)
