# Reversible Autonomy

**Rule of thumb:** Decide reversible Two-Way Doors autonomously inside authorized scope; halt and escalate only at irreversible One-Way Doors.

## When It Applies
- Choosing local implementation details vs making authority, schema, security, or merge decisions (`E13`).
- Producing concise human catch-up summaries (`sp ketchup`) during multi-task or autonomous runs.

## Guidance
1. **Two-Way Doors (Reversible):** Local helper names, internal test structure, worktree spike probes, and retry ordering within `contract.scope.allowed_paths` — execute directly without pestering the user.
2. **One-Way Doors (Irreversible / High-Blast):** Merging/deploying (`E13`), relaxing acceptance gates (`E05`), public API/DB schema breaks (`E20`), destructive git ops, or mutating `contract.intent` (`E16`) — stop and surface cleanly for human countersign.
3. Expand autonomy incrementally only where deterministic harnesses (`sp verify run`, `sp verify fault-probe`) prove safety.

## Common Failure Modes
- Asking permission for trivial reversible code choices (`E01`) while silently crossing an unauthorized One-Way Door (`E13`).

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand task scope, or perform broad unrequested refactors.
