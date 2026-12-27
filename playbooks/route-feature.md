# Feature Route Playbook

Deliver features (`add`, `build`, `implement`, `create`) as vertical slices with contracts,
real-product proof, and scope integrity.

## Applicability, Roles & Steps (`E01`, `E13`, `E16`, `E28`)
- **Route:** `feature` ([routes.md](../skills/using-stackpowers/references/routes.md)); rigor `direct` -> `verified` ->
  `engineered` ([rigor-modes.md](../skills/using-stackpowers/references/rigor-modes.md)).
- **Roles:** [Architect](../roles/architect.md) , [Worker/Owner](../roles/worker-owner.md) ,
  [Verifier](../roles/verifier.md) , [Reviewer](../roles/reviewer.md) . Never advance endpoints silently (`E13`) or
  mutate `contract.intent` (`E16`).
1. **Size rigor (`E28`):** Apply [adaptive-router.md](../skills/using-stackpowers/references/adaptive-router.md) from
  repo signals (API/DB `E18` , auth `E20` ).
2. **Frame (`frame-task`):** Skip full doc on `direct` (`E01`); otherwise lock `intent` , `non_goals[]` , `invariants[]`
  , `acceptance[]` , `endpoint` ([contract.schema.json](../schemas/contract.schema.json)).
3. **Design (`engineered`+):** Use `skills/design-architecture/SKILL.md` ,
  [architecture-spike.md](architecture-spike.md) , [compare-solutions.md](compare-solutions.md) , or
  [formal-verification.md](formal-verification.md) only when warranted.
4. **Proof & Implement:** Derive checks via `skills/design-verification/SKILL.md` /
  [create-verifier.md](create-verifier.md) (`E06`); ship smallest slice via `skills/execute-work/SKILL.md` +
  [test-driven-development.md](test-driven-development.md) ([laziness-protocol.md](../principles/laziness-protocol.md),
  `E02` ).
5. **Review & Gate (`review-work`):** Run 2-stage review across the 9 lenses + `sp gate evaluate` (`E07`, `E12` ); use
  [adversarial-interrogation.md](../skills/review-work/references/adversarial-interrogation.md) on `engineered` /`E20`
  diffs.

## Canonical Review Lenses & Verdict Contract (`E12`, `E31`)
Emit ONE terminal JSON verdict ([review-verdict-schema.md](../skills/review-work/references/review-verdict-schema.md))
covering all 9 lens IDs (`"SKIPPED"` if unused):
- **Stage 1 (`spec-compliance`, [spec-reviewer-brief.md](../skills/review-work/references/spec-reviewer-brief.md) ):**
  `scope-integrity` ([scope-integrity.md](../lenses/scope-integrity.md)), `intent-alignment`
  ([intent-alignment.md](../lenses/intent-alignment.md)).
- **Stage 2 Core (`engineering-quality`,
  [quality-reviewer-brief.md](../skills/review-work/references/quality-reviewer-brief.md) ):** `correctness`
  ([correctness.md](../lenses/correctness.md)), `verification-gap`
  ([verification-gap.md](../lenses/verification-gap.md)), `simplicity` ([simplicity.md](../lenses/simplicity.md),
  [deslop.md](deslop.md) ).
- **Stage 2 Risk-Triggered:** `regression-blast-radius`
  ([regression-blast-radius.md](../lenses/regression-blast-radius.md), [blast-radius.md](blast-radius.md) ), `security`
  ([security.md](../lenses/security.md)), `performance` ([performance.md](../lenses/performance.md)), `architecture`
  ([architecture.md](../lenses/architecture.md)).
- **Verdict keys:** `stage` , `verdict` (`PASS | FAIL | INCONCLUSIVE | BLOCKED`), `independent_actor` , `t0_checks` ,
  `lenses` , `scope_deltas` (`missing`, `extra` , `misunderstood` ), `blockers` , `suggestions` , `deferred` , `summary`
  .

## Socratic Framing: Fast-Exit vs Deep-Probe
Ask one question per turn only when an answer changes the contract (`E18`). Stop immediately on Fast-Exit.

| Mode | Trigger Condition | Action |
|---|---|---|
| **Fast-Exit** | Clear goal, bounded `allowed_paths`, reversible change, obvious oracle | State 1-line assumption, lock contract, proceed |
| **Deep-Probe** | Missing SLA/metric, auth/billing/data-loss blast radius, One-Way Door (`E13`), contradictions | Ask 1 discriminating question with default + trade-off; halt writes |

Probe order: (1) outcome & non-goal, (2) failure/unauthorized invariant, (3) endpoint (`plan` vs `implement-and-verify`
vs `merge-ready` ).

## Exit & References
- Real-product proof passes on `HEAD` (`E06`, `E07` ), zero `Extra` scope (`E02`); defer extras to
  [deferred-work.md](../templates/deferred-work.md) (`E25`, `E29` ). Stop at `contract.endpoint` (`E13`).
  [policies.md](../principles/policies.md)
