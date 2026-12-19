# Cross-Harness Swarm Playbook

Coordinate tiered cross-harness execution (**Hourglass Reasoning**) via `sp swarm`, external worktrees, locked DAG state, `T0` scope fences, stall watchdogs, and independent review (`E03`, `E05`, `E09`, `E10`, `E11`, `E21`).

## Apply / Skip
- **When:** Disjoint multi-slice `orchestrated`/`product-engineering` work across `opencode`, `codex`, `claude`, `agy`.
- **Skip:** Single slices (`E01`), read-only routes (`E15`), or uniform N-file edits (use 1 `T0` codemod, `E30`).

## Roles & Hard Boundaries
- [Orchestrator](../roles/orchestrator.md), [Worker/Owner](../roles/worker-owner.md), [Verifier](../roles/verifier.md), [Reviewer](../roles/reviewer.md), [Integration](../roles/integration.md).
- `orchestrator-no-worker-code`: never edit main repo product files while worker worktrees are active (`hooks/gate-hook.mjs`).
- Scope fence (`E02`): worker diffs must satisfy `contract.scope.allowed_paths ∩ node.allowed_paths` (renames checked both sides; deny wins; no `.stackpowers/**` edits except `deferred-work.md`; no symlinks).
- Atomic claims (`E09`): 1 active `worker_claim`/`reviewer_claim` with `owner_pid`; late canceled results stay rejected (`stale_result: true`).
- Independence (`E05`): reviewers/fallbacks exclude `contractOwners ∪ node.owner_history ∪ {orchestrator}`.
- User `~/.stackpowers/profiles.json` security ceilings always override repo `.stackpowers/profiles.json`.

## Natural-Language Selection
Translate preferences directly into `--worker`, `--reviewer`, `--explorer <harness[:model][#effort][@agent]>`, or persist via `sp swarm configure --scope user`. Without hints, pick from `sp swarm doctor --json` keeping `E05` independence.

## Steps
1. **Preflight:** `sp swarm doctor --repo <dir> --json` (`--live` explicitly probes live `codex`, `E10`).
2. **Scout:** `sp swarm explore --prompt "..." --paths src/,tests/ --explorer <spec> --repo <dir> --json` (read-only detached worktree, `<=2KB` map).
3. **Frame DAG:** Create `contract.json` + `task-graph.json` with disjoint `allowed_paths[]` and verifier specs.
   `depends_on` orders tasks; `input_dependencies` holds downstream `C` (`MISSING_INTEGRATED_INPUTS`) until `A`/`B` land on base (`E27`).
4. **Prepare:** `sp swarm prepare --graph .stackpowers/task-graph.json --repo <dir> --json` (external worktrees outside main repo, linked caches, pilot slice first unless `--no-pilot`).
5. **Execute:**
   - **Mode A (event-driven background):** `sp swarm exec --task <id> --role worker-owner` -> `T0` gates -> `--role reviewer`.
   - **Mode B (headless loop):** `sp swarm run --graph .stackpowers/task-graph.json --max-concurrency 3 --stagger-ms 1000 --repo <dir> --json` (adaptive `429` backoff, persistent `1 + max_retries`, separate `infra_failed`, `E03` premise breaker).
6. **Monitor & recover:**
   ```sh
   sp swarm status --graph .stackpowers/task-graph.json --board --repo <dir>
   sp swarm steer --task <id> --note "<instruction>" --repo <dir> --json
   sp swarm cancel --task <id> --dispatch-id <id> --reason "<text>" --repo <dir> --json
   sp swarm recover --task <id> --role auto --dry-run --repo <dir> --json
   sp budget report --ledger .stackpowers/runs/dispatch-ledger.jsonl --json
   ```
   Missing cost stays `"unavailable"` alongside `observed_partial_cost_usd` (`E10`/`E11`).
7. **Merge:** `sp swarm merge --graph .stackpowers/task-graph.json --repo <dir> --dry-run --json`.
   Delegates to `shipStack`; retains proof atomically per graph/task/attempt; rejects conflicts/credentials; merges `--no-ff` only with `merged` authority (`E13`); handles partial merges via `reconcile_order` ([checkpoint-resume.md](checkpoint-resume.md)).

## References
- [orchestrate-program](../skills/orchestrate-program/SKILL.md), [execution-routing.md](execution-routing.md),
  [model-routing.md](model-routing.md), [ship-pr-stack.md](ship-pr-stack.md), [policies.md](../principles/policies.md),
  [profiles.schema.json](../schemas/profiles.schema.json),
  [dispatch-record.schema.json](../schemas/dispatch-record.schema.json),
  [task-graph.schema.json](../schemas/task-graph.schema.json),
  [MATRIX.md](../adapters/MATRIX.md), [deferred-work.md](../templates/deferred-work.md),
  `tools/lib/store-lock.mjs`, `tools/lib/dispatch.mjs`, `tools/lib/swarm-runner.mjs`
