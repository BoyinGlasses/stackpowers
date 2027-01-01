# Maintain Verifier Playbook

Repair stale verification harnesses, `feature-map.json` entries, or formal models after
valid refactors without loosening contract promises or masking product regressions.

## Applicability & Roles (`E04`, `E05`)
- **When:** Valid refactor, selector change, or library swap breaks a driver/map/model (`verified`). **Skip:** actual
  product regression -> route to [Systematic Debugging](systematic-debugging.md) .
- **Roles:** [Verifier](../roles/verifier.md) edits **ONLY** harness drivers, `feature-map.json` , or model bindings
  (zero product edits); [Reviewer](../roles/reviewer.md) independently audits any threshold/gate change
  (`contract.authority.allow_gate_change === true`, `tools/lib/gate/evaluate.mjs` ).

## Conditional Steps
1. **Classify drift (`E04`, `E19` ):** (a) stale `feature-map.json` /adapter, (b) model drift, (c) missing fixture/env
  (`BLOCKED`, `E31` ), (d) authorized `contract_revision` bump, or (e) **product regression** (stop harness edits;
  report defect separately).
2. **Repair harness only:** Update driver, [feature-map.json](../templates/feature-map.json) , or model bindings
  preserving all `contract.acceptance[]` invariants and thresholds ([Prove It Works](../principles/prove-it-works.md),
  [Test Behavior](../principles/test-behavior.md) ).
3. **Calibrate (`E04`, `E19` ):** Confirm `PASS` on valid artifact and `FAIL` on known-bad variant (`sp verify run
  --driver <path> --negative-control <path>`).
4. **Bump `verifier.revision` & review (`E07`):** Emit [evidence-receipt.json](../templates/evidence-receipt.json) via
  `sp verify run --contract <path>` and audit with [Verification Gap Lens](../lenses/verification-gap.md) .

## Exit Criteria & References
- Updated `verifier.revision` , passing positive + failing negative control (`E19`), 0 unapproved weakening (`E05`),
  unrelated brittle tests deferred to [deferred-work.md](../templates/deferred-work.md) (`E25`). Return verdict to
  `sp gate evaluate` .
- [Policies](../principles/policies.md) , `skills/design-verification/SKILL.md` , `skills/review-work/SKILL.md` ,
  `tools/lib/verifier/execution.mjs`
