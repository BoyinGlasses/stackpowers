# Verifier Maintenance Route Playbook

Repair stale drivers, `feature-map.json` mappings, or formal-model traceability after valid refactors or library swaps—strictly preserving contract promises and separating product defects.

## Applicability & Skip Rules
- **Route ID:** `verifier-maintenance` ([11 Adaptive Routes](../skills/using-stackpowers/references/routes.md))
- **Minimum / Default Rigor:** `verified` ([5 Progressive Rigor Modes](../skills/using-stackpowers/references/rigor-modes.md)).
- **Write Boundary (`E04`):** **Verification harness, `feature-map.json`, and formal-model bindings ONLY.** Zero edits to product source code.
- **Endpoint:** `implement-and-verify` (harness artifact) or `accepted`.
- **Skip / Re-route when:** Failure stems from an actual product regression while the harness remains accurate — report the defect separately and re-route to [Bug Fix Route](route-bug-fix.md) / [Systematic Debugging](systematic-debugging.md).

## Roles & Authority
- **Primary Roles:** [Verifier](../roles/verifier.md) maintains and calibrates the harness; [Reviewer](../roles/reviewer.md) independently audits non-weakening (`E04`, `E05`).
- **Hard Boundary (`E04`, `E05`):** Never edit product code to force `PASS`, and never loosen `contract.acceptance[]` or thresholds without independent `Reviewer` signoff (`contract.authority.allow_gate_change === true` in `tools/lib/gate.mjs`).

## Conditional Steps
1. **Classify failure source before editing:** Distinguish (a) stale harness/selector/adapter, (b) formal-model drift, (c) missing fixture/environment (`BLOCKED`, `E31`),
  (d) authorized `contract_revision` update, vs (e) **real product regression** (halt harness weakening; report defect separately).
2. **Execute harness-only repair:** Follow [Maintain Verifier](maintain-verifier.md) and `design-verification` (`skills/design-verification/SKILL.md`), keeping every
  original invariant intact ([Prove It Works](../principles/prove-it-works.md), [Test Behavior](../principles/test-behavior.md)).
3. **Calibrate against positive and negative controls (`E04`, `E19`):** Verify `PASS` on the valid current artifact and `FAIL` on a known-bad variant (via `sp verify run --driver <path> --negative-control <path> --repo <dir> --json` in `tools/lib/verifier-runner.mjs` or
  deterministic `T0` negative fixture).
4. **Bump `verifier.revision` & bind fresh receipt (`E07`):** Record [evidence-receipt.json](../templates/evidence-receipt.json) via `sp verify run` (with `--contract <path>`).
5. **Independent verification-gap review (`review-work`):** Audit via `review-work` (`skills/review-work/SKILL.md`) with [Verification Gap Lens](../lenses/verification-gap.md)
  and [Scope Integrity Lens](../lenses/scope-integrity.md) to verify zero product edits and zero weakened assertions (`E05`).

## Scope & Non-Duplication Boundaries
- Core harness repair steps live in [Maintain Verifier](maintain-verifier.md); do not duplicate step prose.
- Log unrelated brittle tests to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`).

## Exit Criteria & Evidence
- Updated `verifier.revision`, passing positive control, failing negative control (`E19`), zero product-code edits, zero unapproved assertion weakening (`E05`), and separate defect report if any product bug was uncovered.
- **Stop:** Terminate at `implement-and-verify` or `accepted` after `sp gate evaluate` passes.

## Canonical References
- [Maintain Verifier](maintain-verifier.md), [Systematic Debugging](systematic-debugging.md), [Bug Fix Route](route-bug-fix.md)
- [11 Adaptive Routes](../skills/using-stackpowers/references/routes.md), [5 Progressive Rigor Modes](../skills/using-stackpowers/references/rigor-modes.md)
- [Verifier Role](../roles/verifier.md), [Reviewer Role](../roles/reviewer.md)
- [Verification Gap Lens](../lenses/verification-gap.md), [Scope Integrity Lens](../lenses/scope-integrity.md)
- [Prove It Works](../principles/prove-it-works.md), [Test Behavior](../principles/test-behavior.md), [Cross-Cutting Policies](../principles/policies.md)
- Canonical skills/tools (M2.3+): `design-verification` (`skills/design-verification/SKILL.md`), `review-work` (`skills/review-work/SKILL.md`), `sp verify run` (`tools/lib/verifier-runner.mjs`)
