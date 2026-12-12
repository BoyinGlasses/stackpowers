# Cross-Harness Swarm Playbook

Coordinate parallel, reasoning-tiered cross-harness execution (**Hourglass Reasoning**) using pure-CLI dispatch (`sp swarm`), external git worktrees, locked atomic DAG state, `T0` pre-review gates, `0`-token stall watchdogs, and independent read-only review (`E03`, `E05`, `E09`, `E10`, `E11`, `E21`).

## Applicability & Skip Rules
- **When:** Multi-slice `orchestrated` or `product-engineering` work where disjoint slices benefit from parallel `T1/T2` ephemeral CLI workers (`opencode`, `codex`, `claude`, `agy`) paired with `T0` verification and `T3/T4` independent read-only review.
- **Minimum Rigor:** `orchestrated` (or `engineered` for multi-slice feature programs).
- **Skip when:** Single-slice `direct`/`verified` tasks (`E01`), read-only routes (`E15`), or uniform mechanical multi-file edits better served by 1 tested `T0` codemod (`E30`).

## Roles & Authority
- **Primary Roles:** [Orchestrator](../roles/orchestrator.md) (`T3/T4` framing, DAG slicing, escalation), [Worker/Owner](../roles/worker-owner.md) (`T1/T2` ephemeral slice execution inside isolated external worktrees), [Verifier](../roles/verifier.md) (`T0` Scope Fence + `sp verify run`), [Reviewer](../roles/reviewer.md) (`T3/T4` strict read-only independent review), and [Integration](../roles/integration.md) (`sp swarm merge` delegating to `shipStack`).
- **Hard Boundaries:**
  - `orchestrator-no-worker-code`: Orchestrator never modifies product files in the main repo while worker worktrees are active (`hooks/gate-hook.mjs`).
  - Worker commits touching `.stackpowers/**` (except `.stackpowers/deferred-work.md`) or symlinks (`120000`) fail `T0` immediately before review.
  - `E05` independence: `reviewer` actors and `fallback_chains` exclude any actor in `contractOwners ∪ node.owner_history ∪ {orchestrator}` when `independent_required === true`.
  - User `~/.stackpowers/profiles.json` security ceilings (`allowed_harnesses`, `max_turns_cap`, `timeout_sec_cap`, `enforce_read_only`) always dominate untrusted repo `.stackpowers/profiles.json`.

## Zero-Config Natural-Language Selection
Users never need to write `profiles.json` by hand. Translate brief natural-language preferences directly into shorthand actor specs `<harness>[:<model>][#<effort>][@<agent>]` (`opencode`, `codex`, `claude`, `agy`):
- **One-off run override:** pass `--worker <spec>`, `--reviewer <spec>`, and/or `--explorer <spec>` directly to `sp swarm doctor|explore|prepare|exec|run`:
  - *"3 claude sonnet workers, codex gpt-5.4 review"* -> `--worker claude:sonnet#medium --reviewer codex:gpt-5.4#max --max-concurrency 3`
  - *"opencode scout codebase, deepseek worker, agy neon review"* -> `--explorer opencode:xingchiapi/gpt-6.1-sol --worker opencode:deepseek/r1#high --reviewer agy:neon#xhigh`
- **Persist user default:** when the user wants a standing preference, run `sp swarm configure --worker <spec> --reviewer <spec> --explorer <spec> --scope user --json` (writes schema-validated `~/.stackpowers/profiles.json`).
- **Auto-detect fallback:** when the user names no harness/model, inspect `sp swarm doctor --json` and pick from available harnesses while keeping `E05` reviewer independence (distinct actor/model from `worker-owner`) and `security_ceilings` intact.

## Conditional Steps
1. **Preflight & profile health (`sp swarm doctor`):**
   ```bash
   node bin/sp.mjs swarm doctor --repo <dir> --json
   ```
   - Inspect 3-state `dispatch_capabilities` (`absent | binary-only | live-smoke-verified`) and direct Windows executable resolution (no `cmd.exe /d /c` wrapping). Pass `--live` to verify live read-only `codex` execution explicitly (`E10`).
2. **Scout codebase without burning orchestrator quota (`sp swarm explore`):**
   ```bash
   node bin/sp.mjs swarm explore --prompt "Map module boundaries and test files" --paths src/,tests/ --explorer <spec> --repo <dir> --json
   ```
   - Runs inside an isolated detached worktree, verifies zero mutations post-run (`EXPLORER_WRITE_VIOLATION` on write attempts), and emits a bounded `<=2KB` map so the orchestrator frames the DAG cleanly without reading raw files.
3. **Frame contract & disjoint slice DAG:**
   - Create `.stackpowers/contract.json` (`sp contract init`) and `.stackpowers/task-graph.json` with disjoint `allowed_paths[]` and shell-free `verifier_driver` or `verify_spec: { command, args[] }` per node.
4. **Prepare external worktrees & compiled `<=4KB` briefs (`sp swarm prepare`):**
   ```bash
   node bin/sp.mjs swarm prepare --graph .stackpowers/task-graph.json --repo <dir> --json
   ```
   - Worktrees are created outside the main repo (`<tmpdir>/sp-worktrees/<repo-hash>/<task-id>`) so main repo `git status` remains clean (`E07`), and automatically junction/symlink gitignored dependency caches (`node_modules`, `.venv`, `venv`) at `0` disk cost.
   - Pilot-first default: graphs with `>=3` nodes and `0` accepted slices prepare 1 root slice first unless `--no-pilot` is explicitly passed.
5. **Execute workers & reviewers (Choose Host Mode):**
   - **Mode A — Event-Driven Copycat `/swarm` (Antigravity / hosts with reactive background tasks):**
     Launch `N` parallel background commands (`sp swarm exec --task <id> --role worker-owner`). Each process runs `opencode.exe`/`codex`/`claude`/`agy` directly with `stall_timeout_sec`, `max_turns`, and `timeout_sec` watchdogs (`0` token), updates `.stackpowers/runs/live/<task>.json`, captures optional `## Handoff Notes` as `WORKER_NOTE` for downstream nodes, executes `T0` gates (`RUNNING -> VERIFYING`), and exits to wake the orchestrator immediately. On `T0` green, invoke:
     ```bash
     node bin/sp.mjs swarm exec --graph .stackpowers/task-graph.json --task <id> --role reviewer --repo <dir> --json
     ```
   - **Mode B — Headless `Promise.race` Loop (Any terminal, Claude Code, Codex CLI, CI):**
     ```bash
     node bin/sp.mjs swarm run --graph .stackpowers/task-graph.json --max-concurrency 3 --stagger-ms 1000 --repo <dir> --json
     ```
     Staggers worker launches to prevent proxy/API bursts, halves concurrency adaptively on `infra_failed`/`429` rates, retries failed slices with fresh compiled briefs + parent `WORKER_NOTE` handoffs, and routes repeated failures through `gate.mjs:checkPremiseLoop` (`E03` -> `NEEDS_DECISION`).
6. **Watchboard, live intervention & ledger cost (`status --board`, `cancel`, `steer`):**
   ```bash
   node bin/sp.mjs swarm status --graph .stackpowers/task-graph.json --board --repo <dir>
   node bin/sp.mjs swarm steer --task <id> --note "Export createStore instead of Store class" --repo <dir> --json
   node bin/sp.mjs swarm cancel --task <id> --reason "Stuck loop" --repo <dir> --json
   node bin/sp.mjs budget report --ledger .stackpowers/runs/dispatch-ledger.jsonl --json
   ```
   - Missing cost telemetry stays `"unavailable"` alongside `observed_partial_cost_usd` and `missing_cost_actors[]` (`E10`/`E11`).
7. **Topological integration (`sp swarm merge`):**
   ```bash
   node bin/sp.mjs swarm merge --graph .stackpowers/task-graph.json --repo <dir> --dry-run --json
   ```
   - Delegates gating to `integration.mjs:shipStack`, merges via `--no-ff` only when `contract.authority`/`endpoint` allows `merged` (`E13`), runs `postMergeAudit`, transitions `MERGED`, and removes external worktrees cleanly.

## Scope & Non-Duplication Boundaries
- General DAG/ownership rules live in [orchestrate-program](../skills/orchestrate-program/SKILL.md) and [Program Orchestration Route](route-program-orchestration.md); tier policy lives in [Model & Reasoning Routing](model-routing.md); shipping authority lives in [Ship PR Stack](ship-pr-stack.md).
- Log out-of-scope discoveries to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`).

## Exit Criteria & Evidence
- Valid locked `.stackpowers/task-graph.json`, commit-bound `PASS` receipts inside each worktree's `.stackpowers/runs/`, independent read-only review `PASS` verdicts (`E05`), clean main repo (`E07`), and honest ledger accounting (`E11`).
- **Stop:** Terminate at `contract.endpoint` (`E13`).

## Canonical References
- [Orchestrate Program](../skills/orchestrate-program/SKILL.md), [Execution Routing](execution-routing.md), [Model & Reasoning Routing](model-routing.md), [Program Orchestration Route](route-program-orchestration.md), [Ship PR Stack](ship-pr-stack.md)
- [Profiles Schema](../schemas/profiles.schema.json), [Dispatch Record Schema](../schemas/dispatch-record.schema.json), [Task Graph Schema](../schemas/task-graph.schema.json), [Cross-Host Adapter Matrix](../adapters/MATRIX.md)
- Deterministic CLI modules: `tools/lib/store-lock.mjs`, `tools/lib/dispatch.mjs`, `tools/lib/swarm-runner.mjs`
