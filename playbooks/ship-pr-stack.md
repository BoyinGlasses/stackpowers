# Ship PR Stack Playbook

Coordinate dependency-ordered integration of stacked branches or pull requests with fresh `HEAD` verification, trunk-drift checks, downstream invalidation, and explicit merge authority (`E07`, `E13`, `E27`, `E32`).

## Applicability & Skip Rules
- **When:** Integrating two or more dependent PRs/branches tracked in `.stackpowers/task-graph.json` (`pr-finishing` stacks or `program-orchestration` integration phase).
- **Minimum Rigor:** `orchestrated` (or `verified` for a simple 2-PR dependent pair with explicit contracts).
- **Write Boundary:** Integration metadata, stack state transitions, and authorized rebase/conflict fixes inside scoped worktrees only.
- **Endpoint:** `merge-ready` by default, or `merged` only when explicit merge authority (`allow_merge === true`) is granted (`E13`).
- **Skip when:** Integrating a single independent PR with no stack dependencies (use [PR Finishing Route](route-pr-finishing.md)) or when requested endpoint is `explain` / `plan` / `review`.

## Roles & Authority
- **Primary Roles:** [Integration](../roles/integration.md) (owns stack order, CI/head freshness, trunk ancestry, and authorized merge execution), [Orchestrator](../roles/orchestrator.md) (owns DAG state transitions and invalidation), and [Verifier](../roles/verifier.md) (owns fresh `HEAD` receipts after any rebase).
- **Boundary Note:** Never conflate `accepted` or `merge-ready` with `merged` (`E13`); never skip re-verification after rebasing onto an advancing trunk (`E32`); report `BLOCKED` honestly when `gh`/forge CLI, remote, or credentials are missing (`E10`).

## Conditional Steps
1. **Validate stack DAG & task states (`sp graph validate`, `sp task list`):** Confirm the dependency graph is acyclic, every active branch has a single owner (`E09`), and candidate stack nodes hold valid `ACCEPTED` / `MERGE_READY` state with zero unresolved `invalidated_by[]` entries (`E27`):
   ```bash
   node bin/sp.mjs graph validate --graph .stackpowers/task-graph.json --repo <dir> --json
   node bin/sp.mjs task list --graph .stackpowers/task-graph.json --repo <dir> --json
   ```
2. **Compute topological stack readiness (`sp integration ship-stack`):** Check topological order, per-branch `HEAD` SHA freshness (`E07`), trunk ancestry (`git` merge-base check `E32`), CI status (`E26`), and requested endpoint vs. authority (`E13`):
   ```bash
   node bin/sp.mjs integration ship-stack --graph .stackpowers/task-graph.json --repo <dir> --trunk <ref> --endpoint <accepted|merge-ready|merged> --authority <auth> --ci <path> --json
   ```
   - `order` is the full inspection order, not the merge list. Use `merge_order` only after readiness succeeds. It contains eligible `ACCEPTED` and `MERGE_READY` tasks in dependency order. Readiness neither merges branches nor grants permission to merge.
   - Halt at `blocked_at` on missing or unresolved dependencies, invalidation, ownership conflicts, stale evidence or a failed CI or authority check. A `MERGED` label does not excuse broken dependencies.
   - Exit `2` as `waiting` when CI is `pending` (`E26`) or when forge/CI telemetry is absent (`E10`).
3. **Propagate trunk drift & rebases (`E27`, `E32`):** **When** trunk advances or an upstream PR is rebased/updated, invalidate affected downstream nodes and require fresh verification at the new `HEAD` before integration:
   ```bash
   node bin/sp.mjs graph invalidate --graph .stackpowers/task-graph.json --id <upstream-id> --reason "upstream rebase or trunk drift" --json
   node bin/sp.mjs evidence check-freshness --receipt <path> --repo <dir> --contract <path> --json
   # After the repaired downstream task reaches VERIFYING, bind its new receipt.
   node bin/sp.mjs task transition --graph .stackpowers/task-graph.json --id <downstream-id> --to ACCEPTED --evidence <path> --contract <path> --repo <dir> --json
   node bin/sp.mjs task transition --graph .stackpowers/task-graph.json --id <downstream-id> --to MERGE_READY --ci <path> --trunk <ref> --repo <dir> --json
   ```
4. **Execute authorized integration in topological order (`E13`):**
   - If `endpoint` is `merge-ready`, transition verified stack nodes to `MERGE_READY` and stop without merging.
   - If `endpoint` is `merged` and explicit `authority` permits merging (`ci_passed === true`, zero drift), execute base-to-tip merges via host forge/git ([Forge Integration](../integrations/forge-github-gitlab.md)) and record `MERGED` transitions via `sp task transition`.
   - If forge CLI, remote, or credentials are unavailable (`E10`), emit `BLOCKED` and stop cleanly at `merge-ready`.
5. **Run post-merge audit (`sp integration audit`):** Confirm each merged SHA is an ancestor of `--trunk`, verify post-merge checks, and log follow-up risk items to `.stackpowers/deferred-work.md`:
   ```bash
   node bin/sp.mjs integration audit --repo <dir> --trunk <ref> --merge-sha <sha> --contract <path> --receipt <path> --json
   ```

## A ready stack with a pending leaf

Suppose B depends on A. A is `ACCEPTED`, B is `PENDING`, and both branches have fresh receipts and passing checks.

| Operation | What the result proves |
| --- | --- |
| `sp integration ship-stack` | `ready=true` and `order=[A, B]` mean both were inspected. Only A appears in `merge_order`. B still needs its own proof for inspection. |
| `sp swarm merge --dry-run` with merge authority | One planned merge, no checkout or writes. A needs permission to merge; B needs only readiness permission. |
| Authorized local `sp swarm merge` | `merged_count=1`, `pending=[B]`, `stack_landed=false`. Only A gets a merge event. An audit for A does not prove B landed. |
| B is the only remaining unmerged task | With all inspection checks passing, executing an empty plan returns `NO_MERGE_CANDIDATES` (exit 2) without switching branches. |

If A is instead `PENDING` and B depends on it, stop before any merge. A passing check on B cannot resolve that dependency. A clean `graph reconcile` reports consistent recorded state, not completion of pending work.

## Scope & Non-Duplication Boundaries
- Completion policies and capability definitions live in [finish-work](../skills/finish-work/SKILL.md); graph scheduling lives in [orchestrate-program](../skills/orchestrate-program/SKILL.md).
- Deterministic stack readiness and DAG state live in `tools/lib/integration.mjs` and `tools/lib/task-graph.mjs`.
- Fixing review/CI regressions in an individual PR routes to [PR Finishing Route](route-pr-finishing.md) without expanding stack scope (`E02`).

## Exit Criteria & Evidence
- Every integrated PR in topological order has fresh `HEAD`-bound `PASS` receipts (`E07`), zero unresolved trunk drift (`E32`) or `invalidated_by[]` blockers (`E27`), and post-merge `sp integration audit` confirmation when `merged`.
- **Stop:** Terminate at the explicitly authorized `endpoint` (`merge-ready` or `merged`), or halt at `blocked_at` / `waiting` (`exit 2`).

## Canonical References
- [Finish Work](../skills/finish-work/SKILL.md), [Orchestrate Program](../skills/orchestrate-program/SKILL.md), [PR Finishing Route](route-pr-finishing.md), [Program Orchestration Route](route-program-orchestration.md)
- [Integration Role](../roles/integration.md), [Orchestrator Role](../roles/orchestrator.md), [Verifier Role](../roles/verifier.md), [Forge Integration](../integrations/forge-github-gitlab.md)
- [Task Graph Schema](../schemas/task-graph.schema.json), [Evidence Receipt Schema](../schemas/evidence-receipt.schema.json), [Cross-Cutting Policies](../principles/policies.md), [Deferred Work Template](../templates/deferred-work.md)
