# Create Verifier Playbook

Establish a deterministic, calibrated verification harness (`feature-map.json` + real-product driver) that proves observable contract behavior without mocking away the system under test.

## Applicability & Skip Rules
- **When:** A repo, feature, or bug class lacks a reproducible real-product driver or feature map (`verified`+ rigor, or before bounded autonomous execution).
- **Minimum Rigor:** `verified`.
- **Skip when:** Existing calibrated `T0` tests/drivers already cover every `contract.acceptance[]` property and pass negative-control checks (`E01`).

## Roles & Authority
- **Primary Role:** [Verifier](../roles/verifier.md) (independent actor when `contract.verification.independent_required === true`, `E05`).
- **Execution Split (`E21`):** Verifier designs proof and writes/runs deterministic `T0` scripts (`sp verify run` / native test runner); LLM models never act as the runtime test executor.
- **Boundary Note:** Verifier never edits product code to force `PASS` and never weakens thresholds ([Cross-Cutting Policies](../principles/policies.md)).

## Conditional Steps
1. **Reuse native levers first:** Inspect existing project scripts, CI configs, tests, and [feature-map.json](../templates/feature-map.json) ([Build the Lever](../principles/build-the-lever.md)); wrap native runners before inventing a new harness.
2. **Derive expected behavior independently:** Map every `contract.acceptance[]` and `invariants[]` item ([contract.schema.json](../schemas/contract.schema.json)) from intent and specs—not by copying implementation assumptions (`design-verification` at `skills/design-verification/SKILL.md`).
3. **Model real product surfaces (`E06`):** Populate `.stackpowers/feature-map.json` across actual entrypoints (`cli | ui | api | service | db`) with:
   - Reproducible seeded state and post-run cleanup
   - Real-consequence checks (persistence/reload, CLI stdout/exit codes, API state, unauthorized-actor negative cases `E20`)
4. **Implement deterministic `T0` driver (`E21`):** Build a zero-LLM command script emitting structured pass/fail status, expected vs observed output, and disk log artifacts.
5. **Calibrate against positive and negative controls (`E04`, `E19`, `E31`):**
   - Run against valid baseline/implementation -> expect `PASS`.
   - Run against an intentionally broken variant (or `sp verify run --driver <path> --negative-control <path>` via `tools/lib/verifier-runner.mjs`) -> expect `FAIL`. If negative control passes, the verifier is hollow and must be fixed.
6. **Emit and validate 14-field receipt (`E07`):** Record [evidence-receipt.json](../templates/evidence-receipt.json) via `node bin/sp.mjs evidence create` and `node bin/sp.mjs evidence validate`, binding current `HEAD` SHA, `contract_revision`, and `verifier.revision`.

## Scope & Non-Duplication Boundaries
- Canonical verification design method lives in `design-verification` (`skills/design-verification/SKILL.md`); principles live in [Prove It Works](../principles/prove-it-works.md) and [Test Behavior](../principles/test-behavior.md).
- Do not fabricate metrics or treat `INCONCLUSIVE`/`BLOCKED` (e.g., missing fixture or environment dependency) as `PASS` (`E18`, `E31`).

## Exit Criteria & Evidence
- Calibrated `T0` driver and `feature-map.json` exist, reject a known-bad negative control (`E19`), and emit a valid 14-field receipt ([evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)).
- **Stop:** Hand driver + receipt paths to `execute-work` or `sp gate evaluate`.

## Canonical References
- [Verifier Role](../roles/verifier.md), [Cross-Cutting Policies](../principles/policies.md)
- [Prove It Works](../principles/prove-it-works.md), [Test Behavior](../principles/test-behavior.md), [Build the Lever](../principles/build-the-lever.md)
- [Feature Map Template](../templates/feature-map.json), [Evidence Receipt Template](../templates/evidence-receipt.json)
- [Contract Schema](../schemas/contract.schema.json), [Evidence Receipt Schema](../schemas/evidence-receipt.schema.json)
- Canonical skills/tools (M2.3+): `design-verification` (`skills/design-verification/SKILL.md`), `sp verify run` (`tools/lib/verifier-runner.mjs`)
