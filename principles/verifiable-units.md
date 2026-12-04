# Verifiable Units

**Rule of thumb:** Slices independently prove meaningful outcomes.

## When It Applies
- Decomposing features or program graphs into tasks, branches, or pull requests (`engineered`+ / `orchestrated`).
- Preventing unverifiable horizontal layer splits (such as uncoupled schema-only or UI-only PRs).
- Evaluating when a mechanical cross-file migration should be one tested codemod (`E30`).

## Guidance
1. Decompose work into **vertical slices** of end-to-end observable behavior with clear ownership and proof (`E09`).
2. Prove one representative vertical unit end-to-end before fanning out parallel workers (`E09`).
3. Express task dependencies around inherited interfaces and proof invalidation—when upstream changes, mark downstream stale (`E27`).
4. Allow a **horizontal/codemod exception** only for mechanical cross-file migrations where one tested script verifies the whole change (`E30`).
5. Keep each slice small enough for one accountable `worker-owner` and clear blast-radius review.

## Common Failure Modes
- Splitting frontend, backend, and tests into separate tasks that cannot be verified until the end.
- Launching a fleet of parallel workers on overlapping files or unproven interfaces (`E09`).
- Spinning up repetitive worker loops for a uniform rename or migration better solved by a single tested codemod (`E30`).

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand task scope, or split trivial tasks into multi-task graphs.
