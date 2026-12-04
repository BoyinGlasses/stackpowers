# Model the Domain

**Rule of thumb:** Represent valid states explicitly where possible.

## When It Applies
- Defining task contracts, receipts, state transitions, API payloads, or error conditions.
- Fixing bugs where implicit booleans, magic strings, or out-of-order states allowed invalid transitions.
- Reviewing whether prose rules can be enforced by schemas, types, or static checks (`encode-lessons.md`).

## Guidance
1. Encode valid states and transitions explicitly (enums, discriminated states, schemas) so invalid states are unrepresentable.
2. Keep distinct lifecycle states separate: `proposed`, `implemented`, `verified`, `accepted`, `merge-ready`, `merged`, `deployed` (`E13`).
3. Use canonical domain terms consistently (`intent`, `contract`, `plan`, `verifier`, `evidence`, `verdict`, `gate`) across docs and code.
4. Enforce invariants at trust and schema boundaries (such as [contract.schema.json](../schemas/contract.schema.json) and [evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)).
5. Limit new types or schemas strictly to what the active task requires.

## Common Failure Modes
- Conflating `INCONCLUSIVE` or `BLOCKED` with `PASS`, or treating `merge-ready` as `merged` (`E13`, `E31`).
- Relying on prose conventions to prevent invalid inputs when a schema or type guard can reject them deterministically.
- Launching an unrequested repo-wide schema or type migration outside the authorized task contract (`E29`).

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand task scope, or perform broad unrequested refactors.
