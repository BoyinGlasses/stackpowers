# Migrate and Delete

**Rule of thumb:** Each copy makes the next copy more likely—when authorized to replace an internal pattern, migrate every caller and delete the legacy shim in the same change.

## When It Applies
- Authorized `refactor` or feature migrations replacing an obsolete internal helper, config key, or adapter.
- Eliminating `@deprecated` shims that coding agents would otherwise copy into new files.

## Guidance
1. Coding agents amplify local patterns: leaving a `@deprecated` wrapper or half-migrated helper invites future sessions to replicate it.
2. Within authorized `contract.scope.allowed_paths`, update callers and delete the dead shim in one verifiable pass (`E30`).
3. If callers live outside authorized scope, do **not** silently expand scope—log the remaining callers in `.stackpowers/deferred-work.md` (`E25`, `E29`) or request scope authorization.
4. Apply **Decision-Delta Citation**: cite this principle only when deciding whether to keep or delete a compatibility shim.

## Common Failure Modes
- Leaving permanent `v1` + `v2` dual paths and `@deprecated` comments inside internal modules.
- Breaking external public consumers without checking blast radius (`sp scope review`, `E20`).

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand task scope, or perform broad unrequested refactors.
