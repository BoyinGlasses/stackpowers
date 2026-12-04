# Prove It Works

**Rule of thumb:** Real evidence for the actual artifact and claim.

## When It Applies
- Completing any bug fix, feature slice, refactor, performance claim, or PR readiness check (`verified`+ rigor).
- Verifying runtime behavior, persistence, access control, or user-visible flows (`E06`, `E20`).
- Auditing whether existing proof remains valid after commits, rebases, or contract changes (`E07`, `E32`).

## Guidance
1. Exercise the **actual product path** (CLI, API, UI, DB, hook, or plugin install), not unit mocks alone (`E06`).
2. Observe the **real consequence**: save then reload, query with an unauthorized actor, or inspect persisted bytes and exit codes.
3. Bind proof to the exact artifact (`HEAD` SHA), `contract_revision`, and `verifier.revision` in a 14-field receipt ([evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)) (`E07`).
4. Treat `INCONCLUSIVE` and `BLOCKED` strictly as non-passing states; never mark missing checks or self-reports as `PASS` (`E31`).
5. Calibrate verifiers with negative controls so you prove broken variants actually fail (`E19`).

## Common Failure Modes
- Claiming completion from green unit mocks while the real UI/CLI path fails (`E06`).
- Relying on a visual toast or screenshot as proof of backend persistence.
- Reusing pre-edit or pre-rebase receipts on a new `HEAD` SHA without justified equivalence (`E07`, `E32`).

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand task scope, or modify unrelated files.
