# Refactor Route Playbook

Restructure or simplify code (`clean up`, `simplify`, `restructure`, `extract`) while
preserving observable behavior, pinning contracts before editing, and enforcing `E17` fairness.

## Applicability & Roles (`E01`, `E02`, `E04`, `E05`)
- **Route:** `refactor` ([routes.md](../skills/using-stackpowers/references/routes.md),
  [rigor-modes.md](../skills/using-stackpowers/references/rigor-modes.md) ); rigor `verified` (`engineered` across
  module boundaries). Skip heavy design on localized private extractions with calibrated tests (`E01`).
- **Roles:** [Worker/Owner](../roles/worker-owner.md) restructures; [Verifier](../roles/verifier.md) pins observable
  contracts first; [Reviewer](../roles/reviewer.md) checks `E17` fairness and `E05` assertion integrity. Never weaken
  tests or alter public promises (`E04`, `E05` ).

## Conditional Steps
1. **Frame invariants (`frame-task`):** Lock `contract.invariants[]` , `non_goals[]` , and external signatures
  (`skills/frame-task/SKILL.md`, [contract.schema.json](../schemas/contract.schema.json) ).
2. **Pin behavior BEFORE editing:** Verify [Test Behavior](../principles/test-behavior.md) coverage on `T0` ; if
  unpinned, add real-path characterization checks ([Create Verifier](create-verifier.md), `E06` ) first.
3. **Mechanical codemod (`E30`):** For repetitive multi-file transforms, prefer one tested deterministic script ([Build
  the Lever](../principles/build-the-lever.md)).
4. **Restructure cleanly (`execute-work`):** Simplify ownership and delete redundant layers
  (`skills/execute-work/SKILL.md`, [Subtract Before Add](../principles/subtract-before-add.md) ).
5. **Blast radius & deslop:** Run [Blast Radius](blast-radius.md) for shared symbols (`E20`) and [Deslop](deslop.md) to
  strip leftover wrappers.
6. **Review (`E17` & `E05` ):** Audit via `skills/review-work/SKILL.md` ([Architecture](../lenses/architecture.md),
  [Scope Integrity](../lenses/scope-integrity.md) , [Simplicity](../lenses/simplicity.md) ). **Critical (`E17`):** Never
  reject a clean behavior-preserving refactor solely for higher file/LOC count; enforce `E05` via `sp gate evaluate` .

## Exit Criteria & References
- Pre-refactor checks + consumer tests `PASS` on `HEAD` (`E07`), zero `E05` weakening, `E17` honored, unrelated bugs
  deferred to [deferred-work.md](../templates/deferred-work.md) (`E25`, `E29` ). Stop at authorized endpoint.
  [Policies](../principles/policies.md)
