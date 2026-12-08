# Type System Discipline

**Rule of thumb:** Make invalid states unrepresentable in types and schemas so rules cost zero tokens when green.

## When It Applies
- Modeling lifecycle states, verdicts (`PASS | FAIL | INCONCLUSIVE | BLOCKED`), authority levels, or configuration objects.
- Converting recurring prose warnings (`"IMPORTANT: only set X when Y"`) into structural checks (`E14`).

## Guidance
1. Replace boolean flag combinations (`isReady && !isBlocked && hasReceipt`) with explicit discriminated states or schema enums.
2. Prefer narrow domain types and actionable lint checks over runtime guesswork or `@ts-ignore` / `# type: ignore` suppressions.
3. Separate distinct concepts (`merge-ready` vs `merged`, `"unavailable"` vs `0`) in the schema itself (`E10`, `E13`, `E31`).
4. Apply **Decision-Delta Citation**: cite this principle only when tightening a concrete type, schema, or state union.

## Common Failure Modes
- Widening types to `any` / `unknown` / `string` or suppressing type errors to force a green build (`E05`).
- Over-engineering generic type gymnastics not required by `contract.goal` (`E02`).

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand task scope, or perform broad unrequested refactors.
