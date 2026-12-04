# Verification Gap Lens

Non-workflow review guidance (`E15`, `E29`): Informs gate and evidence judgment only; never edits product code to force `PASS` or waives required proof.

## Purpose & Risk Question
Is the verification evidence fresh, calibrated, non-weakened, and sufficient to prove every applicable contract property (`E04`, `E05`, `E07`, `E19`, `E31`)?

## Applicability & Skip Triggers
- **Apply:** Any completion, acceptance, or PR gate (`verified`+ rigor), `verifier-maintenance` (`E04`, `E19`), or diffs touching tests/thresholds/harnesses (`E05`).
- **Skip:** Read-only `investigation` routes with no completion claim.

## What to Inspect
- 14-field receipt validity (`sp evidence validate`): `INCONCLUSIVE`/`BLOCKED` never pass (`E31`).
- Freshness (`sp evidence check-freshness`): exact `HEAD` SHA, `contract_revision`, `verifier.revision`, or justified `equivalence_justification` (`E07`, `E24`).
- Calibration (`negative_control_caught: true`, `E19`) and `sp gate evaluate` scan for deleted assertions, `.skip`, swallowed exits, or relaxed thresholds (`E05`).

## Concrete Evidence Requirements
- Deterministic `T0` outputs (`sp evidence`, `sp gate`, `sp verify`) plus exact test-diff lines for any assertion or threshold change (`E05`, `E21`).
- Evidence of independent actor when `contract.verification.independent_required === true`.

## Verdict & Output Contract
- **Verdicts:** `PASS` (fresh, calibrated, non-weakened proof) | `FAIL` (`blocker`: stale SHA, `E05` weakening, hollow verifier) | `INCONCLUSIVE` | `BLOCKED` (missing fixture/actor).
- **Severity:** `blocker | suggestion | deferred`.

## Composition, Merging & `E12` Discipline
- Consumes `T0` deterministic tool results rather than re-running tests with an LLM (`E21`).
- **Independence rule:** Cannot be self-approved by `worker-owner` when `independent_required` or gate-change approval applies ([policies.md](../principles/policies.md), `E05`). Emits a separate `## Verification Gap` section (`E12`).
