# Foundational Thinking

**Rule of thumb:** Start with domain, data model and ownership, not elaborate control flow.

## When It Applies
- Designing or modifying stateful logic, APIs, or cross-module boundaries (`engineered`+ rigor).
- Evaluating whether proposed complexity stems from unclear ownership or shallow pass-through layers.
- Untangling recurring bugs caused by duplicated state or ambiguous responsibility.

## Guidance
1. Establish **single ownership** for every mutable piece of state before adding orchestration or retry logic.
2. Prefer **deep modules**—narrow, stable interfaces that hide meaningful implementation complexity from callers.
3. Clarify data shapes, lifecycle states, and invariants before writing multi-step control flow.
4. Keep project constraints expressible via types, schemas, or import/lint boundaries rather than prose alone.
5. Apply proportional rigor: use architectural thinking locally within the authorized task, not as a mandate to rebuild neighbors.

## Common Failure Modes
- Writing elaborate state-sync code across three modules instead of unifying state under one owner.
- Adding shallow pass-through layers that leak internal details and force callers to coordinate invariants.
- Escalating a small local bug fix into an unrequested `engineered` redesign simply because this principle was read (`E29`).

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, escalate task rigor, or perform broad unrequested refactors.
