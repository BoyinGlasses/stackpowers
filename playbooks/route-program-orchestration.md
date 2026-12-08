# Program Orchestration Route Playbook

Coordinate multi-task, dependent-PR, or multi-owner programs using an acyclic dependency DAG, strict branch ownership, compiled worker briefs, stall recovery, and topological integration (`E08`, `E09`, `E26`, `E27`).

## Applicability & Skip Rules
- **Route ID:** `program-orchestration` ([11 Adaptive Routes](../skills/using-stackpowers/references/routes.md))
- **Minimum / Default Rigor:** `orchestrated` (scales to `product-engineering` when multi-stakeholder requirement traceability applies).
- **Write Boundary:** `orchestrator-no-worker-code` — the orchestrator owns contracts, DAG state, briefs, and gates only; scoped [Worker/Owner](../roles/worker-owner.md) actors write code on isolated branches (`1 writer per branch`, `E09`).
- **Endpoint:** `merge-ready` by default (or explicit `accepted` / authorized `merged`, `E13`).
- **Skip when:** Work is a single vertical slice (use [Feature Route](route-feature.md)), a read-only route (`E15`), or a uniform mechanical multi-file edit better served by 1 tested `T0` codemod (`E30`).

## Roles & Authority
- **Primary Roles:** [Orchestrator](../roles/orchestrator.md) (sub-coordinators remain instances of `orchestrator`), [Worker/Owner](../roles/worker-owner.md), [Verifier](../roles/verifier.md), [Reviewer](../roles/reviewer.md), and [Integration](../roles/integration.md).
- **Boundary Note:** Orchestrator **never** writes worker code directly in program mode; workers cannot inject uncontracted tasks or self-approve gates (`E05`, `E09`); `git worktree` isolates files only and is not an OS/security sandbox.

## Conditional Steps
1. **Preflight host capabilities (`sp route-preflight`, `E10`):** Probe local subagent, worktree, and forge capabilities before promising parallel fan-out:
   ```bash
   node bin/sp.mjs route-preflight --prompt "<request>" --repo <dir> --json
   ```
   - If host lacks parallel subagents (`subagents_via_sp_cli: false` and no native host spawner), degrade transparently to sequential `Worker -> Verifier -> Reviewer` turns or return `BLOCKED` if parallel execution is mandatory (`E10`).
2. **Frame program contract & vertical-slice DAG (`frame-task` + `design-architecture`):** Lock immutable `intent`, `non_goals[]`, and `endpoint` via [frame-task](../skills/frame-task/SKILL.md); decompose into independently verifiable vertical slices ([design-architecture](../skills/design-architecture/SKILL.md)) serialized in `.stackpowers/task-graph.json` ([task-graph.schema.json](../schemas/task-graph.schema.json)) and validated via `T0`:
   ```bash
   node bin/sp.mjs graph validate --graph .stackpowers/task-graph.json --repo <dir> --json
   ```
   - **Check `E30`:** Replace repetitive `N`-file mechanical fan-out with 1 tested `T0` codemod task.
3. **Prove one root slice end-to-end first:** Before fanning out across downstream tasks, complete 1 root slice through [execute-work](../skills/execute-work/SKILL.md), [design-verification](../skills/design-verification/SKILL.md), and [review-work](../skills/review-work/SKILL.md) to validate contracts and real-product verifiers (`E06`).
4. **Dispatch ready queue with compiled briefs (`orchestrate-program`):** Follow [orchestrate-program](../skills/orchestrate-program/SKILL.md) to pull ready nodes (`sp task ready`), compile minimal bounded briefs (`sp context compile`, keeping transcripts out of worker context), assign isolated branches/worktrees (`E09`), and balance coding throughput against verifier/integration capacity.
5. **Monitor side-effect liveness, Andon `hold`, Fresh Subagents & `ketchup` (`E08`, `E26`, `E27`):**
   - Run `node bin/sp.mjs task check-stall --graph .stackpowers/task-graph.json --repo <dir> --ci <path> --json` (cross-checking physical git/receipt side-effects and `.stackpowers/runs/decisions.tsv`).
   - Prefer **Fresh Subagent by Default** (`sp context compile`) for fix/retry rounds instead of resuming noisy failed transcripts; require root-orchestrator countersign before widening contracts.
   - Pull Andon cord `node bin/sp.mjs graph hold --graph .stackpowers/task-graph.json --reason "<text>" --json` on systemic breakage (`--release` to resume); propagate upstream changes via `sp graph invalidate --id <id>`; summarize status and **One-Way Doors** in `<100` words via `node bin/sp.mjs ketchup --repo <dir> --json`.
6. **Integrate & finish at authorized endpoint (`finish-work` + `ship-pr-stack.md`):** Hand ready tasks or PR stacks to [finish-work](../skills/finish-work/SKILL.md) and [Ship PR Stack](ship-pr-stack.md), stopping strictly at `contract.endpoint` (`E13`).

## Scope & Non-Duplication Boundaries
- Coordination rules live in [orchestrate-program](../skills/orchestrate-program/SKILL.md); shipping rules live in [finish-work](../skills/finish-work/SKILL.md); context and tier selection live in [Execution Routing](execution-routing.md) and [Model & Reasoning Routing](model-routing.md).
- Log unrelated out-of-scope improvements to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`).

## Exit Criteria & Evidence
- Valid acyclic `.stackpowers/task-graph.json` (`sp graph validate` exit `0`), zero active branch ownership collisions (`E09`), zero unresolved `invalidated_by[]` flags (`E27`), and fresh `HEAD`-bound `PASS` receipts (`E07`) for every completed slice.
- **Stop:** Terminate at `contract.endpoint` (`accepted` or `merge-ready` unless `merged` is explicitly authorized `E13`).

## Canonical References
- [Orchestrate Program](../skills/orchestrate-program/SKILL.md), [Finish Work](../skills/finish-work/SKILL.md), [Frame Task](../skills/frame-task/SKILL.md), [Design Architecture](../skills/design-architecture/SKILL.md), [Design Verification](../skills/design-verification/SKILL.md), [Execute Work](../skills/execute-work/SKILL.md), [Review Work](../skills/review-work/SKILL.md)
- [Execution Routing](execution-routing.md), [Checkpoint & Resume](checkpoint-resume.md), [Model & Reasoning Routing](model-routing.md), [Ship PR Stack](ship-pr-stack.md)
- [Orchestrator Role](../roles/orchestrator.md), [Worker/Owner Role](../roles/worker-owner.md), [Verifier Role](../roles/verifier.md), [Integration Role](../roles/integration.md)
- [Task Graph Schema](../schemas/task-graph.schema.json), [Checkpoint Schema](../schemas/checkpoint.schema.json), [Cross-Cutting Policies](../principles/policies.md), [Deferred Work Template](../templates/deferred-work.md)
