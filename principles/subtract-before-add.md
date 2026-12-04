# Subtract Before Add

**Rule of thumb:** Remove unjustified complexity before adding.

## When It Applies
- Modifying code that already has dead branches, redundant wrappers, or workaround layers.
- Reviewing whether a proposed helper, adapter, or indirection earns its keep (`E02`).
- Planning structural simplification without changing observable contract behavior (`E17`).

## Guidance
1. Apply the **deletion test**: ask whether removing an abstraction eliminates complexity or scatters real logic across callers.
2. Delete dead code, unused flags, and redundant pass-through wrappers in scope before introducing new layers.
3. Replace ad-hoc workarounds with the simplest direct mechanism that satisfies the contract and invariants.
4. Preserve justified encapsulation (`deep modules` hiding real complexity) rather than chasing lower line counts (`E17`).
5. Re-verify affected behavior immediately after any subtraction so simplification never silently drops invariants.

## Common Failure Modes
- Stacking a new wrapper or fallback flag atop a broken assumption instead of removing the dead path.
- Rejecting a necessary contract-preserving refactor solely because files or `LOC` changed (`E17`).
- Mistaking trivial line reduction for improved design when complexity merely shifts to every caller.

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand task scope, or perform unrequested broad refactors.
