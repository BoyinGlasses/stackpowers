# Redesign From First Principles

**Rule of thumb:** Solve the underlying domain invariant directly instead of stacking patches onto an accidental history.

## When It Applies
- A module accumulates repeated `fix`/`revert` patches (`sp garden audit` fault clusters) or contradictory special cases.
- An `engineered` task authorizes reshaping an internal boundary to eliminate an entire bug class.

## Guidance
1. State the exact invariant and caller need independent of how the current implementation evolved.
2. Ask what data representation makes the bug class impossible rather than adding one more conditional flag.
3. Prove feasibility with a small executable spike ([architecture-spike.md](../playbooks/architecture-spike.md)) before committing to a multi-step plan.
4. Apply **Decision-Delta Citation**: cite this principle only when it actually changes a concrete design choice.

## Common Failure Modes
- Patching the 4th symptom branch onto a broken state machine instead of fixing ownership.
- Using "first principles" as an excuse for an unauthorized rewrite outside `contract.scope.allowed_paths` (`E29`).

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand task scope, or perform broad unrequested refactors.
