# Ship PR Stack Playbook

Coordinate dependency-ordered integration of stacked branches/PRs with fresh `HEAD` proof, trunk-drift checks, downstream invalidation, and explicit merge authority (`E07`, `E13`, `E27`, `E32`).

## Apply / Skip
- **When:** Integrating >=2 dependent PRs/branches in `.stackpowers/task-graph.json`.
- **Rigor:** `orchestrated`; endpoint `merge-ready` default (`merged` requires `allow_merge === true`, `E13`).
- **Skip:** Single independent PR ([routes.md](routes.md#pr-finishing)) or read-only endpoints.

## Roles & Authority
- [Integration](../roles/integration.md), [Orchestrator](../roles/orchestrator.md), [Verifier](../roles/verifier.md).
- Never conflate `merge-ready` with `merged` (`E13`), skip post-rebase checks (`E32`), or fake missing forge/CI (`E10`).

## Steps
1. **Validate stack order:** Confirm the stack graph is acyclic, enforces 1 owner/branch (`E09`), and has zero unresolved `invalidated_by[]` (`E27`).
2. **Readiness check (`sp integration ship-stack`):**
   ```sh
   sp integration ship-stack --graph .stackpowers/task-graph.json --repo <dir> --trunk <ref> --endpoint <accepted|merge-ready|merged> --authority <auth> --ci <path> --json
   ```
   - `order` is inspection order; merge only `merge_order` entries (`ACCEPTED`/`MERGE_READY`).
   - Stop at `blocked_at` on unresolved deps, stale proof, or failed CI/authority. Exit `2` on pending CI (`E26`) or offline forge (`E10`).
3. **Trunk drift & rebase (`E27`, `E32`):** Rebase downstream branches after upstream drift, rerun `sp verify run` and `sp gate evaluate`, and re-confirm `ACCEPTED` / `MERGE_READY`.
4. **Integrate (`E13`):** Stop at `MERGE_READY` unless `merged` is authorized. When authorized, merge base-to-tip ([forge-github-gitlab.md](../integrations/forge-github-gitlab.md)).
5. **Post-merge audit:** `sp integration audit --repo <dir> --trunk <ref> --merge-sha <sha> --contract <path> --receipt <path> --json`.

## A ready stack with a pending leaf
Suppose B depends on A (`A` is `ACCEPTED`, `B` is `PENDING`, both with fresh proof/CI):
| Operation | Result |
| --- | --- |
| `sp integration ship-stack --dry-run` | `ready=true`, `order=[A, B]`, `merge_order=[A]` (B needs its own proof/state), zero writes. |
| Authorized base-to-tip merge of `A` | Lands `A` only; `B` remains pending until rebased and re-verified on new trunk. |
| Only `B` remains (`PENDING`) | `NO_MERGE_CANDIDATES` / stop before landing `B` without `ACCEPTED`/`MERGE_READY` proof. |
If A is `PENDING` and B depends on it, stop before any merge.

## References
- [finish-work](../skills/finish-work/SKILL.md), [orchestrate-program](../skills/orchestrate-program/SKILL.md),
  [routes.md](routes.md#program-orchestration), [policies.md](../principles/policies.md),
  [evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json),
  [deferred-work.md](../templates/deferred-work.md), `tools/lib/integration/ship-stack.mjs`
