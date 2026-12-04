# Blast Radius Playbook

Assess downstream callers, shared contracts, concurrency/ordering assumptions, access-control boundaries, and trunk drift impacted by a change, then select targeted regression proof.

## Applicability & Skip Rules
- **When:** Edits touch shared modules, exported APIs, data/config schemas, auth or access-control boundaries (`E20`), structural refactors (`E17`), or concurrent branches/trunk drift (`E32`).
- **Minimum Rigor:** `verified` (scales to `engineered` when trust boundaries or cross-module contracts change).
- **Skip when:** Private, self-contained edits with zero shared callers or external contract impact (`E01`).

## Roles & Authority
- **Primary Roles:** [Reviewer](../roles/reviewer.md) and [Verifier](../roles/verifier.md) (or [Worker/Owner](../roles/worker-owner.md) when executing pre-review impact mapping).
- **Execution Split (`E21`):** Use deterministic `T0` diff and symbol/caller search before semantic risk analysis.
- **Boundary Note:** Role labels do not grant write or merge authority; in read-only routes (`E15`), emit findings without editing product files.

## Conditional Steps
1. **Run `T0` diff and boundary scan:** Inspect `git diff --stat` and symbol callers (or `sp scope review` via `tools/lib/scope-diff.mjs` once implemented) to list modified exports, schemas, and shared state.
2. **Map impact dimensions (`E20`, `E27`, `E32`):** Enumerate affected:
   - Direct and transitive **consumers/callers**
   - **Data, API, and schema contracts** ([contract.schema.json](../schemas/contract.schema.json))
   - **Ordering, concurrency, and shared-state invariants**
   - **Access-control and trust boundaries** (apply [Security Lens](../lenses/security.md) when auth, permissions, or tenant isolation is touched)
   - **Downstream tasks or trunk drift** on rebased/updated heads
3. **Select targeted regression checks:**
   - **Reuse when:** An independent upstream receipt still matches unchanged proof scope and current `HEAD` SHA ([evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)).
   - **Re-run when:** Caller assumptions, shared state, or `HEAD` changed (`E07`). Include negative unauthorized-actor checks when access control is affected (`E20`).
4. **Emit isolated verdict (`E12`, `E25`):** Record findings under `## Regression & Blast Radius` per [Regression & Blast Radius Lens](../lenses/regression-blast-radius.md) (and `## Security` if applicable), separating `blocker`, `suggestion`, and `deferred`.

## Scope & Non-Duplication Boundaries
- Canonical method lives in `review-work` (`skills/review-work/SKILL.md`) and `design-verification` (`skills/design-verification/SKILL.md`); lens rules live in [Regression & Blast Radius Lens](../lenses/regression-blast-radius.md).
- Log unrelated fragile callers to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`) rather than expanding the active diff.
- Reading this playbook or referenced lenses never authorizes unrequested refactors (`E29`).

## Exit Criteria & Evidence
- Every impacted consumer, contract, and trust boundary is either verified by current `T0` evidence (`E07`) or flagged as `blocker`.
- Pre-existing unrelated risks are captured in `.stackpowers/deferred-work.md`.
- **Stop:** Return `PASS | FAIL | INCONCLUSIVE | BLOCKED` to the invoking route or `review-work` gate.

## Canonical References
- [Regression & Blast Radius Lens](../lenses/regression-blast-radius.md), [Security Lens](../lenses/security.md)
- [Verifiable Units](../principles/verifiable-units.md), [Cross-Cutting Policies](../principles/policies.md)
- [Reviewer Role](../roles/reviewer.md), [Verifier Role](../roles/verifier.md)
- [Deferred Work Template](../templates/deferred-work.md), [Evidence Receipt Schema](../schemas/evidence-receipt.schema.json)
- Canonical skills (M2.3+): `review-work` (`skills/review-work/SKILL.md`), `design-verification` (`skills/design-verification/SKILL.md`), `sp scope review` (`tools/lib/scope-diff.mjs`)
