# Bug Fix Route Playbook

Repair defects (`broken`, `error`, `failing`, `bug`, `regression`) with a minimal causal
fix and real-product regression proof (`direct` for typos `E01` -> `verified`+ for faults).

## Applicability & Roles (`E01`, `E04`, `E05`)
- **Route:** `bug-fix` ([routes.md](../skills/using-stackpowers/references/routes.md),
  [rigor-modes.md](../skills/using-stackpowers/references/rigor-modes.md) ); writes stay in
  `contract.scope.allowed_paths` (`E02`). Skip formal framing/panels on obvious localized typos (`direct`).
- **Roles:** [Worker/Owner](../roles/worker-owner.md) fixes causally; [Verifier](../roles/verifier.md) confirms
  repro/regression; [Reviewer](../roles/reviewer.md) audits at `verified` +. Never weaken failing tests (`E05`,
  `tools/lib/gate.mjs` ) or mask product faults (`E04`).

## Conditional Steps
1. **Frame (`frame-task`):** Skip doc on `direct` ; at `verified` + bind `.stackpowers/contract.json` (`sp contract
  init`) via `skills/frame-task/SKILL.md` .
2. **Verify-Existing-Fix & Double-Repro (`E06`):** Check `git log` first; reproduce failure **twice** on the real path
  ([Systematic Debugging](systematic-debugging.md)) and trace causal `file:line`
  ([boundary-discipline.md](../principles/boundary-discipline.md)).
3. **Blast Radius (`E20`):** Run [Blast Radius](blast-radius.md) when touching shared exports, schemas, or auth guards.
4. **Minimal fix & `base-red` probe (`execute-work`):** Pair [TDD](test-driven-development.md) or
  [Create Verifier](create-verifier.md) with `sp verify fault-probe --driver <path> --mode base-red --repo <dir> --json`
  (assertion failure on `base` , pass on `HEAD` ).
5. **2-Fail Premise Trap (`E03`):** After 2 same-premise gate failures, stop patching and run
  [Attack the Premise](../principles/attack-the-premise.md) via `sp gate evaluate` .
6. **Review & Gate (`review-work`):** Audit with [Correctness](../lenses/correctness.md) ,
  [Scope Integrity](../lenses/scope-integrity.md) , and [Verification Gap](../lenses/verification-gap.md) ; check fresh
  `HEAD` receipt (`E07`) via `sp gate evaluate` .

## Exit Criteria & References
- Repro + regression `PASS` on `HEAD` (`E07`), zero `E05` weakening, unrelated bugs deferred to
  [deferred-work.md](../templates/deferred-work.md) (`E25`, `E29` ). Stop at authorized endpoint.
- [Laziness Protocol](../principles/laziness-protocol.md) , [Policies](../principles/policies.md) ,
  `skills/execute-work/SKILL.md` , `skills/review-work/SKILL.md`
