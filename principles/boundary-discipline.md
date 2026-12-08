# Boundary Discipline & Root-Cause Guards

**Rule of thumb:** Parse untrusted inputs once at the boundary; never sprinkle defensive `if (!x) return` symptom guards inside internal callers.

## When It Applies
- Handling external CLI flags, JSON payloads, DB rows, IPC messages, or environment variables.
- Debugging `undefined`/`null` crashes where an agent is tempted to add a silent early return.

## Guidance
1. **A guard is a fix only when the state it handles is legitimate.** If corrupt or missing data reached an internal function, fix the trust boundary where invalid state entered.
2. Parse, normalize, and reject invalid shapes at the outer boundary ([contract.schema.json](../schemas/contract.schema.json)) so internal code operates on trusted domain types.
3. Keep hard directory/module boundaries free of nuance (`Nuance -> Slop`): forbid cross-layer imports rather than relying on "be careful" prose.
4. Apply **Decision-Delta Citation**: cite this principle only when it alters where validation or error handling lives.

## Common Failure Modes
- Masking upstream data corruption with `if (!x) return` or `x ?? {}`, turning loud bugs into silent state drift.
- Duplicating the same defensive shape checks across five internal helpers.

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand task scope, or perform broad unrequested refactors.
