# Program Orchestration Route Playbook

Coordinate multi-task, dependent-PR, or multi-owner programs via an acyclic DAG, strict branch ownership, compiled briefs, stall recovery, and topological integration (`E08`, `E09`, `E26`, `E27`).

## Apply / Skip
- **Route ID:** `program-orchestration` ([routes.md](../skills/using-stackpowers/references/routes.md)), rigor `orchestrated`+.
- **Write Boundary:** `orchestrator-no-worker-code` (`1 writer per branch`, `E09`); endpoint `merge-ready` default (`E13`).
- **Skip:** Single slice ([route-feature.md](route-feature.md)), read-only routes (`E15`), or uniform mechanical edits (`E30` codemod).

## Roles & Authority
- [Orchestrator](../roles/orchestrator.md), [Worker/Owner](../roles/worker-owner.md), [Verifier](../roles/verifier.md),
  [Reviewer](../roles/reviewer.md), [Integration](../roles/integration.md).
- Workers never widen scope or self-approve (`E05`, `E09`). `git worktree` isolates files, not an OS sandbox.

## Steps
1. **Preflight (`E10`):** Run `sp route-preflight --prompt "<request>" --repo <dir> --json`; degrade sequentially if no subagents.
2. **Frame DAG:** Lock contract ([frame-task](../skills/frame-task/SKILL.md)), split slices ([design-architecture](../skills/design-architecture/SKILL.md)),
   and validate `.stackpowers/task-graph.json` ([task-graph.schema.json](../schemas/task-graph.schema.json)):
   ```sh
   sp graph validate --graph .stackpowers/task-graph.json --repo <dir> --json
   ```
   Replace repetitive `N`-file edits with 1 `T0` codemod (`E30`).
3. **Prove 1 root slice first:** Finish one slice through `execute-work`, `design-verification`, and `review-work` (`E06`).
4. **Dispatch ready queue:** Follow [orchestrate-program](../skills/orchestrate-program/SKILL.md) using `sp task ready`,
   `sp context compile`, and isolated worktrees (`E09`).
5. **Monitor, hold & resume (`E08`, `E26`, `E27`):**
   - `sp task check-stall --graph .stackpowers/task-graph.json --repo <dir> --ci <path> --json`
   - Prefer fresh subagents for retries (`sp context compile`).
   - Use `sp graph hold` (Andon), `sp graph invalidate --id <id>`, and `sp ketchup --repo <dir> --json`.
6. **Integrate:** Hand ready slices/stacks to [finish-work](../skills/finish-work/SKILL.md) and [ship-pr-stack.md](ship-pr-stack.md); stop at `contract.endpoint` (`E13`).

## References
- [execution-routing.md](execution-routing.md), [model-routing.md](model-routing.md), [checkpoint-resume.md](checkpoint-resume.md),
  [checkpoint.schema.json](../schemas/checkpoint.schema.json), [policies.md](../principles/policies.md),
  [deferred-work.md](../templates/deferred-work.md)
