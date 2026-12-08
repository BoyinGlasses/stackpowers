# Idempotent Operations

**Rule of thumb:** Re-running a CLI command, hook, packager, or state reconciliation on the same input must converge to the exact same clean state.

## When It Applies
- Designing `T0` CLI commands (`cli-for-agents`), release packagers, checkpoints, hooks, or retryable worker tasks.
- Recovering from interrupted runs, partial writes, or repeated agent invocations.

## Guidance
1. Make repeated runs safe: clean or overwrite target staging paths deterministically (`SHA256SUMS.txt` identical across repeat runs).
2. Support non-mutating `--dry-run` previews so agents can validate preconditions with zero side effects.
3. Guard lifecycle hooks (`SessionStart`, `PreToolUse`, `Stop`) against duplicate injection and recursive re-entry (`stop_hook_active`).
4. Apply **Decision-Delta Citation**: cite this principle only when designing retry/repeat behavior.

## Common Failure Modes
- Appending duplicate bootstrap blocks, duplicate graph nodes, or stale artifacts on repeat execution.
- Mutating shared state partially before validating all required inputs.

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand task scope, or perform broad unrequested refactors.
