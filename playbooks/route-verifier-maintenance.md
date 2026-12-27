# Verifier Maintenance Route Playbook

Repair stale drivers, `feature-map.json` mappings, or formal-model bindings after valid
refactors—preserving contract promises and separating product defects (`E04`, `E05`).

## Applicability & Roles (`E04`, `E05`)
- **Route:** `verifier-maintenance` ([routes.md](../skills/using-stackpowers/references/routes.md),
  [rigor-modes.md](../skills/using-stackpowers/references/rigor-modes.md) ); rigor `verified` ; write boundary:
  **harness, `feature-map.json` , and model bindings ONLY** (zero product-code edits). Re-route actual product
  regressions to [Bug Fix Route](route-bug-fix.md) / [Systematic Debugging](systematic-debugging.md) .
- **Roles:** [Verifier](../roles/verifier.md) repairs and calibrates; [Reviewer](../roles/reviewer.md) audits
  non-weakening (`contract.authority.allow_gate_change === true` in `tools/lib/gate.mjs` ).

## Conditional Steps
1. **Classify failure:** Stale selector/adapter, model drift, missing env (`BLOCKED`, `E31` ), authorized
  `contract_revision` bump, vs **real product regression** (halt harness edits; report defect separately).
2. **Repair harness only:** Follow [Maintain Verifier](maintain-verifier.md) and `skills/design-verification/SKILL.md`
  keeping all invariants intact ([Prove It Works](../principles/prove-it-works.md),
  [Test Behavior](../principles/test-behavior.md) ).
3. **Calibrate (`E04`, `E19`):** Verify `PASS` on valid artifact and `FAIL` on known-bad variant:
   `sp verify run --driver <path> --negative-control <path> --repo <dir> --json`.
4. **Bump `verifier.revision` & review (`E07`):** Emit [evidence-receipt.json](../templates/evidence-receipt.json) via
  `sp verify run --contract <path>` , then audit via `skills/review-work/SKILL.md` ([Verification
  Gap](../lenses/verification-gap.md), [Scope Integrity](../lenses/scope-integrity.md) ).

## Exit Criteria & References
- Updated `verifier.revision` , calibrated positive+negative controls (`E19`), 0 product edits, 0 unapproved weakening
  (`E05`), unrelated debt deferred to [deferred-work.md](../templates/deferred-work.md) (`E25`). Stop at
  `implement-and-verify` /`accepted` after `sp gate evaluate` . [Policies](../principles/policies.md) ,
  `tools/lib/verifier-runner.mjs`
