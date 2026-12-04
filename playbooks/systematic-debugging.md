# Systematic Debugging Playbook

Isolate root causes through reproducible evidence, falsifiable causal hypotheses, and the 2-failure premise trap before patching production code.

## Applicability & Skip Rules
- **When:** Investigating a failing check, bug report, or regression (`bug-fix` route, or any `FAIL` gate during `feature` / `refactor`).
- **Minimum Rigor:** `verified` (lightweight direct repro for obvious `direct` typos, `E01`).
- **Skip when:** Trivial deterministic typo (`direct` `E01`) or `review-only` route (`E15`, unless an authorized read-only diagnostic command is needed without modifying files).

## Roles & Authority
- **Primary Role:** [Worker/Owner](../roles/worker-owner.md) investigates and fixes; [Verifier](../roles/verifier.md) supplies or re-runs real-path checks.
- **Execution Split (`E21`):** Use deterministic `T0` commands for reproduction and `node bin/sp.mjs gate evaluate` for premise-loop enforcement.
- **Boundary Note:** Never suppress symptoms, mask failures in harnesses (`E04`, `E05`), or fold unrelated bug fixes into the patch (`E25`).

## Conditional Steps
1. **Reproduce on the real product path (`E06`):** Run the actual failing CLI/API/UI command via `T0` ([Prove It Works](../principles/prove-it-works.md)); record exact command, exit code, and observed symptom (`INCONCLUSIVE` / `BLOCKED` if unreproducible, `E31`).
2. **Formulate and check causal hypothesis:** Trace state and callers to a concrete `file:line` mechanism before editing (`execute-work` at `skills/execute-work/SKILL.md`). Log unrelated defects to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`).
3. **Check shared impact (`E20`):** **When** the candidate fix touches shared contracts, schemas, or access-control guards, run [Blast Radius](blast-radius.md) before editing.
4. **Apply minimal causal repair & regression test:** Edit the smallest root cause ([Laziness Protocol](../principles/laziness-protocol.md)); pair with [Test-Driven Development](test-driven-development.md) when unit/contract regression coverage fits.
5. **Enforce 2-Fail Premise Trap (`E03`):** Track `(gate, premise)` attempts. **If 2 attempts sharing the same premise fail the same gate**, HALT patching (`sp gate evaluate` returns `BLOCKED`), apply [Attack the Premise](../principles/attack-the-premise.md) with a discriminating premise test (`type: 'premise_test'` / `attack_the_premise: true` in `tools/lib/gate.mjs`), and discard false-premise edits while preserving `non_goals`.
6. **Capture structural lesson (`E14`):** **When** a repeatable fault class emerges, propose a structural guard via [Encode Lessons](../principles/encode-lessons.md) (never mutate active-run gates mid-task).

## Scope & Non-Duplication Boundaries
- Root-cause workflow details live in `execute-work` (`skills/execute-work/SKILL.md`); premise escalation rules live in [Attack the Premise](../principles/attack-the-premise.md).
- Keep non-goals intact; reading [Encode Lessons](../principles/encode-lessons.md) does not authorize unrequested cleanup (`E29`).

## Exit Criteria & Evidence
- Confirmed causal mechanism, original repro + regression tests `PASS` on current `HEAD` SHA (`E07`), and fresh 14-field receipt ([evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)) — or explicit `BLOCKED` if premise unresolved (`E03`, `E31`).
- **Stop:** Hand verified fix + receipt to `review-work` (`skills/review-work/SKILL.md`) or `sp gate evaluate`.

## Canonical References
- [Blast Radius](blast-radius.md), [Test-Driven Development](test-driven-development.md)
- [Attack the Premise](../principles/attack-the-premise.md), [Prove It Works](../principles/prove-it-works.md), [Laziness Protocol](../principles/laziness-protocol.md), [Encode Lessons](../principles/encode-lessons.md)
- [Worker/Owner Role](../roles/worker-owner.md), [Verifier Role](../roles/verifier.md)
- [Deferred Work Template](../templates/deferred-work.md), [Evidence Receipt Schema](../schemas/evidence-receipt.schema.json)
- Canonical skills/tools (M2.3+): `execute-work` (`skills/execute-work/SKILL.md`), `design-verification` (`skills/design-verification/SKILL.md`), `review-work` (`skills/review-work/SKILL.md`)
