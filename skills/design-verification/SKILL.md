---
name: design-verification
description: Author calibrated feature maps, real-product test harnesses, negative controls, mutation checks, and SHA-bound evidence receipts.
---

# Design Verification

## Purpose
Design, calibrate, execute, and maintain real-product verification that distinguishes valid behavior from broken variants and binds proof to 14-field SHA-anchored Evidence Receipts ([evidence-receipt.schema.json](../../schemas/evidence-receipt.schema.json)).

## Applicability & Skip Rules
- **Apply:** `verified`+ tasks, `verifier-maintenance`, and `engineered` performance, formal, visual, or access-control proofs.
- **Skip (`E01`):** Obvious `direct` edits (minimal direct check suffices) or read-only `investigation`/`review-only` (unless running existing read-only `T0` checks).

## Roles & Authority
- [Verifier](../../roles/verifier.md) (independent actor when `contract.verification.independent_required === true`).
- **Hard boundaries:** Never edit product code during `verifier-maintenance` (`E04`), never weaken assertions or thresholds to force `PASS` (`E05`), and never report `INCONCLUSIVE`, `BLOCKED`, or mock-only checks as `PASS` (`E31`).

## 6-Part Verification Lifecycle & Specialized Modes
1. **Design** — Derive expected behavior, failure modes, and edge coverage independently from `contract.acceptance[]`.
2. **Harness** — Build repeatable `T0` drivers with clean seed, isolation, and teardown ([create-verifier.md](../../playbooks/create-verifier.md)).
3. **Execution (`E21`)** — Run deterministic `T0` runners/commands (`sp verify run`); use agents only where UI interaction or interpretation requires it.
4. **Judgment** — Compare observations against `contract.acceptance[]` and assign `PASS | FAIL | INCONCLUSIVE | BLOCKED`.
5. **Maintenance (`E04`, `E19`)** — Detect implementation/harness/map/model drift and repair harnesses without loosening promises ([maintain-verifier.md](../../playbooks/maintain-verifier.md)).
6. **Calibration (`E04`, `E19`)** — Prove the positive control passes AND a known-bad negative/mutated variant fails.

**Specialized proof modes (load only what risk and surface require):**
- **`feature-map` & `runtime-verification` (`E06`):** Map real `cli | ui | api | service | db` surfaces in `.stackpowers/feature-map.json` ([feature-map.json](../../templates/feature-map.json)); assert real persisted side effects, exit codes, and unauthorized-actor denials (`E20`).
- **`mutation-testing`:** Verify negative/mutated variants fail via `node bin/sp.mjs verify run --driver <path> --negative-control <path>`.
- **`formal-verification` & `maintain-formal-verifier`:** Model bounded state/concurrency/access invariants with code traceability ([formal-verification.md](../../playbooks/formal-verification.md)); return `BLOCKED` if no prover exists (`E10`).
- **`visual-verification`:** Verify rendered UI state and layout parity; never claim visual checks prove backend persistence.
- **`regression-verification` (`E20`, `E24`):** Run targeted downstream consumer checks ([blast-radius.md](../../playbooks/blast-radius.md)), reusing unchanged receipts only when SHA/contract/verifier still match.
- **`performance-verification` (`E18`):** Measure matched representative workloads against a recorded baseline with explicit units (`"unavailable"` for missing telemetry).

## What one run proves (E06, E19)
From the Stackpowers checkout, run `node fixtures/mini-app-csv/verify/run-verify.mjs --variant false-green --json`. The mocked unit test passes and the export process exits 0, but Bob from `ops` appears in a `team=core` file. The **verifier** must exit 1 for `CLI CSV mismatch`, not because it could not start. Compare the [positive control and persisted bytes](../../playbooks/create-verifier.md#csv-calibration).

A feature map is a list of checks to perform, not a list of results. Bind each claim to the driver, arguments and output that exercised it. Distinct invocations in one map are `BLOCKED` in either order; run each separately. A shared invocation must report all mapped IDs in its top-level JSON `properties` for a full pass. Keep partial evidence `INCONCLUSIVE`. A passing export does not prove a different invocation or an untested library interface.

## Evidence Receipt & Freshness Rules (`E07`, `E31`)
- Emit all 14 required fields ([evidence-receipt.json](../../templates/evidence-receipt.json)) bound to exact `git HEAD` SHA, `contract_revision`, and `verifier.revision` via `node bin/sp.mjs evidence create|validate|check-freshness` and `gate evaluate`.
- Any new commit, rebase, or config change invalidates prior receipts unless a valid `equivalence_justification` is recorded (`E07`).

## Canonical References
- Playbooks: [create-verifier.md](../../playbooks/create-verifier.md), [maintain-verifier.md](../../playbooks/maintain-verifier.md), [formal-verification.md](../../playbooks/formal-verification.md), [blast-radius.md](../../playbooks/blast-radius.md), [route-verifier-maintenance.md](../../playbooks/route-verifier-maintenance.md)
- Principles & lenses: [prove-it-works.md](../../principles/prove-it-works.md), [test-behavior.md](../../principles/test-behavior.md), [verifiable-units.md](../../principles/verifiable-units.md), [explain-the-number.md](../../principles/explain-the-number.md), [build-the-lever.md](../../principles/build-the-lever.md), [policies.md](../../principles/policies.md), [verification-gap.md](../../lenses/verification-gap.md)
- Roles, schemas & templates: [verifier.md](../../roles/verifier.md), [evidence-receipt.schema.json](../../schemas/evidence-receipt.schema.json), [evidence-receipt.json](../../templates/evidence-receipt.json), [feature-map.json](../../templates/feature-map.json)
