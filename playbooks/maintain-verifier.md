# Maintain Verifier Playbook

Repair stale verification harnesses, `feature-map.json` entries, or formal models after valid refactors or library swaps without loosening contract promises or masking product regressions.

## Applicability & Skip Rules
- **When:** A valid refactor, UI/CLI selector change, or library swap breaks a verification driver, feature map, or formal model (`verifier-maintenance` route).
- **Minimum Rigor:** `verified`.
- **Skip when:** Failure is caused by an actual product regression with an intact harness — route to [Systematic Debugging](systematic-debugging.md) instead.

## Roles & Authority
- **Primary Roles:** [Verifier](../roles/verifier.md) maintains the harness/map/model; [Reviewer](../roles/reviewer.md) independently audits any threshold or gate change.
- **Write Boundary (`E04`):** Under `verifier-maintenance`, edit **ONLY** harness drivers, `feature-map.json`, or formal-model bindings—**never** edit product code to force `PASS`.
- **Authority Guard (`E05`):** Workers cannot self-approve weakened assertions or lowered thresholds (`contract.authority.allow_gate_change === true` + independent review required in `tools/lib/gate.mjs`).

## Conditional Steps
1. **Classify drift before editing (`E04`, `E19`):** Determine the failure source:
   - (a) Stale `feature-map.json` selector, CLI flag, or driver adapter after valid refactor/library swap
   - (b) Formal model symbol/traceability drift
   - (c) Missing fixture or broken environment (`BLOCKED`, `E31`)
   - (d) Authorized contract revision (`contract_revision` bump)
   - (e) **Actual product regression** -> stop harness edits, report the product defect separately, and route repair separately.
2. **Repair harness only, preserving contract promises:** Update driver, [feature-map.json](../templates/feature-map.json), or model bindings while keeping every original `contract.acceptance[]` invariant and numeric threshold intact ([Prove It Works](../principles/prove-it-works.md), [Test Behavior](../principles/test-behavior.md)).
3. **Re-calibrate on positive and negative controls (`E04`, `E19`):**
   - Run against the valid current artifact -> must `PASS`.
   - Run against an intentionally broken variant (or `sp verify run --driver <path> --negative-control <path>` via `tools/lib/verifier-runner.mjs`) -> must `FAIL`.
4. **Bump `verifier.revision` and bind fresh receipt (`E07`):** Emit updated 14-field receipt ([evidence-receipt.json](../templates/evidence-receipt.json)) via `node bin/sp.mjs evidence create` + `validate`.
5. **Independent verification-gap review:** Run `review-work` (`skills/review-work/SKILL.md`) with [Verification Gap Lens](../lenses/verification-gap.md) to confirm non-weakening.

## Scope & Non-Duplication Boundaries
- Canonical maintenance lifecycle lives in `design-verification` (`skills/design-verification/SKILL.md`); lens rules live in [Verification Gap Lens](../lenses/verification-gap.md).
- Log unrelated brittle tests outside current maintenance scope to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`).

## Exit Criteria & Evidence
- Updated `verifier.revision`, passing positive control, failing negative control (`E19`), zero unapproved assertion/threshold weakening (`E05`), and separate report for any discovered product regressions.
- **Stop:** Return `PASS | FAIL | INCONCLUSIVE | BLOCKED` receipt to `sp gate evaluate`.

## Canonical References
- [Systematic Debugging](systematic-debugging.md), [Verification Gap Lens](../lenses/verification-gap.md)
- [Verifier Role](../roles/verifier.md), [Reviewer Role](../roles/reviewer.md)
- [Prove It Works](../principles/prove-it-works.md), [Test Behavior](../principles/test-behavior.md), [Cross-Cutting Policies](../principles/policies.md)
- [Feature Map Template](../templates/feature-map.json), [Evidence Receipt Template](../templates/evidence-receipt.json), [Deferred Work Template](../templates/deferred-work.md)
- Canonical skills/tools (M2.3+): `design-verification` (`skills/design-verification/SKILL.md`), `review-work` (`skills/review-work/SKILL.md`), `sp verify run` (`tools/lib/verifier-runner.mjs`)
