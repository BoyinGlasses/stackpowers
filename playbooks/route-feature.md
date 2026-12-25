# Feature Route Playbook

Deliver requested features (`add`, `build`, `implement`, `create`) as context-sized vertical slices with explicit contracts, real-product proof, and scope integrity.

## Applicability & Skip Rules
- **Route ID:** `feature` ([routes.md](../skills/using-stackpowers/references/routes.md))
- **Rigor:** `direct` (`E01`) -> `verified` -> `engineered` ([rigor-modes.md](../skills/using-stackpowers/references/rigor-modes.md), `E28`).
- **Write Boundary:** `contract.scope.allowed_paths` (`E02`); endpoint `implement-and-verify` (or authorized `plan`/`accepted`/`merge-ready`, `E13`).
- **Skip ceremony when:** Trivial localized edit (`direct`, `E01`).

## Roles & Authority
- [Architect](../roles/architect.md), [Worker/Owner](../roles/worker-owner.md),
  [Verifier](../roles/verifier.md), [Reviewer](../roles/reviewer.md).
- Never advance `accepted` -> `merge-ready` -> `merged` silently (`E13`) or mutate `contract.intent` (`E16`).

## Steps
1. **Size rigor (`E28`):** Apply [adaptive-router.md](../skills/using-stackpowers/references/adaptive-router.md)
   based on repo signals (API, DB latency `E18`, permissions `E20`).
2. **Frame contract (`frame-task`):** Skip full doc on `direct` (`E01`). Otherwise lock `intent`, `non_goals[]`,
   `invariants[]`, `acceptance[]`, and `endpoint` ([contract.schema.json](../schemas/contract.schema.json)),
   clarifying ambiguity (`E18`).
3. **Design (`engineered`+ only):** Use `skills/design-architecture/SKILL.md`,
   [architecture-spike.md](architecture-spike.md), [compare-solutions.md](compare-solutions.md), or
   [formal-verification.md](formal-verification.md) only when warranted.
4. **Plan proof (`design-verification`):** At `verified`+, derive checks from `acceptance[]` via
   `skills/design-verification/SKILL.md` / [create-verifier.md](create-verifier.md) (`E06`).
5. **Implement (`execute-work`):** Smallest slice via `skills/execute-work/SKILL.md` and
   [test-driven-development.md](test-driven-development.md); reject speculative bloat
   (`E02`, [laziness-protocol.md](../principles/laziness-protocol.md)).
6. **Review & gate (`review-work`):** Audit with [intent-alignment.md](../lenses/intent-alignment.md),
   [scope-integrity.md](../lenses/scope-integrity.md), [correctness.md](../lenses/correctness.md),
   [deslop.md](deslop.md) (plus [blast-radius.md](blast-radius.md) / [security.md](../lenses/security.md) on API/auth, `E20`),
   and run `sp gate evaluate` (`E07`).

## Socratic Framing: Fast-Exit vs Deep-Probe
Ask one question per turn only when an answer changes the contract (`E18`). Stop immediately on Fast-Exit.

| Mode | Trigger Condition | Action |
|---|---|---|
| **Fast-Exit** | Clear goal, bounded `allowed_paths`, reversible change, obvious oracle | State bounded assumption in 1 line, lock contract, proceed to proof/code |
| **Deep-Probe** | Missing SLA/metric, auth/billing/data-loss blast radius, One-Way Door (`E13`), or contradictory constraints | Ask 1 discriminating question with concrete default + trade-off; halt writes until resolved |

Probe order: (1) observable outcome & non-goal, (2) failure invariant / unauthorized case, (3) endpoint (`plan` vs `implement-and-verify` vs `merge-ready`).

## Exit & References
- Real-product proof passes at `HEAD` (`E06`, `E07`), zero `Extra` scope (`E02`); defer extras to
  [deferred-work.md](../templates/deferred-work.md) (`E25`, `E29`). Stop at `contract.endpoint` (`E13`).
- [policies.md](../principles/policies.md)
