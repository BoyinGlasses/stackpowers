# Formal Verification Playbook

Construct and calibrate bounded state, invariant, or access-control proofs for high-risk logic, maintaining model-to-code traceability and pairing with real-path runtime checks.

## Applicability & Skip Rules
- **When:** High-risk state machines, concurrency/ordering invariants, financial/data integrity, or access-control boundaries (`engineered` or `product-engineering` rigor, `E20`).
- **Minimum Rigor:** `engineered`.
- **Skip when:** Routine CRUD, `direct` edits (`E01`), UI/layout changes, or read-only routes (`E15`).

## Roles & Authority
- **Primary Roles:** [Verifier](../roles/verifier.md) and [Architect](../roles/architect.md) define model invariants and bounds; `T0` deterministic checker executes proofs (`E21`).
- **Honesty Guard (`E10`, `E31`):** If a required prover/checker binary is missing locally, report `BLOCKED` or `INCONCLUSIVE`—never simulate formal proof or claim `PASS`.

## Conditional Steps
1. **Confirm formal proof justification:** Verify the risk justifies modeling (`E01`) and fix explicit `contract.invariants[]` ([contract.schema.json](../schemas/contract.schema.json)).
2. **Extract states, transitions, and bounds:** Model legal states, failure transitions, and explicit scope assumptions ([Model the Domain](../principles/model-the-domain.md), `design-verification` at `skills/design-verification/SKILL.md`).
3. **Establish model-to-code traceability (`E19`):** Map every model symbol/transition to real implementation `file:line` locations so future refactors surface model drift immediately.
4. **Run deterministic checker & Mermaid preservation gate (`T0`, `sp verify statechart-check`, `E21`):** Execute the prover/model-checker and run `sp verify statechart-check --model <path> [--mermaid <path>] [--emit-mermaid <out>] [--replay-driver <path>] [--require-replay] --json`
  to compile/verify a domain-language Mermaid `stateDiagram-v2`. Any diagram that hides an invariant violation, reachable deadlock, transition edge, or unproved
  `sorry`/`admit`/custom `axiom` fails with `exit 2` (`PRESERVATION_VIOLATION`). **Warning:** omitting `--require-replay` (or passing `--dry-run`) returns `exit 0`
  / `PASS` with `runtime_replayed: false` even when `runtime_replay_required: true`.
5. **Run negative-property / mutation check (`E19`):** Prove an intentionally broken transition or weakened access guard violates the checked invariant (catching vacuous models, `E04`).
6. **Replay shortest counterexamples on real runtime code (`E06`):** Whenever `counterexamples[]` is non-empty, require real-code replay by passing `--replay-driver <path> --require-replay`
  (without `--dry-run`) to `sp verify statechart-check`. The checker passes the shortest traces in `SP_COUNTEREXAMPLES_JSON` to the runtime driver ([Create Verifier](create-verifier.md))
  and exits `2` if `--require-replay` has no driver (`PRESERVATION_VIOLATION` / `COUNTEREXAMPLE_REPLAY_REQUIRED`), the driver file is missing (`BLOCKED`), or replay
  fails (`COUNTEREXAMPLE_REPLAY_FAILED`).
7. **Bind 14-field receipt (`E07`):** Emit [evidence-receipt.json](../templates/evidence-receipt.json) recording model bounds, prover artifact, and current `HEAD` SHA.

## Scope & Non-Duplication Boundaries
- Canonical modeling & verification lifecycle lives in `design-architecture` (`skills/design-architecture/SKILL.md`) and `design-verification` (`skills/design-verification/SKILL.md`).
- Evaluate model assumptions under [Verification Gap Lens](../lenses/verification-gap.md) and [Correctness Lens](../lenses/correctness.md) without inventing unrequested product scope (`E29`).

## Exit Criteria & Evidence
- Bounded invariants `PASS` on `T0` prover, negative-property mutation check `FAIL`s as expected (`E19`), model-to-code traceability is current, and any reachable
  counterexamples are replayed with `--require-replay --replay-driver <path>` (`runtime_replayed: true`) rather than skipped (or explicit `BLOCKED`/`INCONCLUSIVE` if prover/driver is unavailable, `E10`).
- **Stop:** Return formal receipt to `review-work` or `sp gate evaluate`.

## Canonical References
- [Create Verifier](create-verifier.md), [Cross-Cutting Policies](../principles/policies.md)
- [Model the Domain](../principles/model-the-domain.md), [Prove It Works](../principles/prove-it-works.md)
- [Verification Gap Lens](../lenses/verification-gap.md), [Correctness Lens](../lenses/correctness.md)
- [Verifier Role](../roles/verifier.md), [Architect Role](../roles/architect.md)
- [Contract Schema](../schemas/contract.schema.json), [Evidence Receipt Template](../templates/evidence-receipt.json)
- Canonical skills (M2.3+): `design-verification` (`skills/design-verification/SKILL.md`), `design-architecture` (`skills/design-architecture/SKILL.md`)
