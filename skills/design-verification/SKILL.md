---
name: design-verification
description: Author calibrated feature maps, real-product test harnesses, negative controls, mutation checks, and SHA-bound evidence receipts.
---

# Design Verification

## Purpose
Design, calibrate, execute, and maintain real-product verification bound to 14-field SHA-anchored receipts ([evidence-receipt.schema.json](../../schemas/evidence-receipt.schema.json)).

## Apply / Skip
- **Apply:** `verified`+ tasks, `verifier-maintenance`, and `engineered` perf/formal/visual/auth proofs.
- **Skip (`E01`):** Obvious `direct` edits or read-only routes (unless running read-only `T0` checks).

## Roles & Authority
- [Verifier](../../roles/verifier.md) (independent when `independent_required === true`).
- Never edit product code in `verifier-maintenance` (`E04`), weaken assertions (`E05`), or pass `INCONCLUSIVE`/`BLOCKED`/mocks (`E31`).

## 6-Part Lifecycle
1. **Design** — Derive checks from `contract.acceptance[]`.
2. **Harness** — Scaffold (`sp verify scaffold`) a repeatable `T0` driver with seed/teardown ([create-verifier.md](../../playbooks/create-verifier.md)).
3. **Execution (`E21`)** — Run `sp verify run` deterministically.
4. **Judgment** — Assign `PASS | FAIL | INCONCLUSIVE | BLOCKED`.
5. **Maintenance (`E04`, `E19`)** — Check drift (`sp verify check-drift`) without loosening guarantees ([maintain-verifier.md](../../playbooks/maintain-verifier.md)).
6. **Calibration (`E04`, `E19`)** — Positive passes AND known-bad negative fails (`sp verify fault-probe`).

**Specialized modes:**
- `feature-map` / `runtime-verification` (`E06`, `E20`): map `cli|ui|api|service|db` in [feature-map.json](../../templates/feature-map.json).
- `mutation-testing`: `sp verify run --driver <path> --negative-control <path>`.
- `formal-verification`: `sp verify statechart-check` ([formal-verification.md](../../playbooks/formal-verification.md)); `BLOCKED` if no prover (`E10`).
- `visual-verification`: rendered UI parity checklist only (not persistence; see [visual-parity-checklist.md](references/visual-parity-checklist.md) and [browser-qa-brief.md](references/browser-qa-brief.md)).
- `regression-verification` (`E20`, `E24`): [blast-radius.md](../../playbooks/blast-radius.md).
- `performance-verification` (`E18`): matched workloads, vet via `sp perf vet`, `"unavailable"` for missing metrics.

## What one run proves (E06, E19)
Run `node fixtures/mini-app-csv/verify/run-verify.mjs --variant false-green --json`: unit tests pass and export exits 0,
but Bob from `ops` leaks into `team=core`. The verifier must exit 1 for `CLI CSV mismatch`.
Compare [positive control and persisted bytes](../../playbooks/create-verifier.md#csv-calibration).
Bind each claim to its driver, args, and output; distinct invocations in one map stay `BLOCKED` until run separately.
Partial evidence stays `INCONCLUSIVE`.

## Receipt & Freshness (`E07`, `E31`)
- Emit all 14 fields ([evidence-receipt.json](../../templates/evidence-receipt.json)) bound to `HEAD`, `contract_revision`, and `verifier.revision` via `sp evidence create`, `sp evidence validate`, `sp evidence check-freshness`, and `sp gate evaluate`.
- Any commit/rebase invalidates old receipts absent valid `equivalence_justification` (`E07`).

## References
- [route-verifier-maintenance.md](../../playbooks/route-verifier-maintenance.md),
  [prove-it-works.md](../../principles/prove-it-works.md), [test-behavior.md](../../principles/test-behavior.md),
  [verifiable-units.md](../../principles/verifiable-units.md), [policies.md](../../principles/policies.md),
  [verification-gap.md](../../lenses/verification-gap.md)
