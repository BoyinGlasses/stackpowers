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
  - `T0` Scope Fence (`E02`): every worker diff must satisfy the intersection of `contract.scope.allowed_paths` and `node.allowed_paths` (traversal normalized; renames checked on source and destination; absent `node.allowed_paths` inherits the contract; explicit read-only and `!pattern` / `denied_paths` denials win). Commits touching `.stackpowers/**` (except `.stackpowers/deferred-work.md`) or symlinks (`120000`) also fail `T0` immediately before review.
  - Atomic claims & late-result isolation (`E09`): each task accepts at most one active `worker_claim` (`RUNNING`) or `reviewer_claim` (`VERIFYING`) with `owner_pid` metadata; short graph locks release before spawning external processes (`store-lock.mjs` reclaims dead-PID locks early), and late results from canceled or superseded claims are rejected (`stale_result: true`) without modifying graph state, `live/<task>.json`, or ledger verdicts.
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
3. **Frame contract & disjoint slice DAG (`DEP` / `E27`):**
   - Create `.stackpowers/contract.json` (`sp contract init`) and `.stackpowers/task-graph.json` with disjoint `allowed_paths[]` and shell-free `verifier_driver` or `verify_spec: { command, args[] }` per node.
   - **Dependency semantics (`depends_on` vs `input_dependencies`):** `depends_on` orders work and preserves compatibility with `ACCEPTED` upstream slices; every dispatched slice records `base_inputs` (base SHA + per-dependency inclusion) in the graph and worker brief without implying upstream code is on the base. When downstream slice `C` actually consumes code changed by upstream `A` and `B`, declare `input_dependencies: ["slice-a", "slice-b"]` (and optional `input_paths[]`): `C` holds cleanly (`MISSING_INTEGRATED_INPUTS`, no automatic branch composition) until `A` and `B` are present on the selected verified integrated base (e.g., after an authorized wave-1 `sp swarm merge` or explicit verified `baseRef`).
4. **Prepare external worktrees & compiled `<=4KB` briefs (`sp swarm prepare`):**
   ```bash
   node bin/sp.mjs swarm prepare --graph .stackpowers/task-graph.json --repo <dir> --json
   ```
   - Worktrees are created outside the main repo (`<tmpdir>/sp-worktrees/<repo-hash>/<task-id>`) so main repo `git status` remains clean (`E07`), and automatically junction/symlink gitignored dependency caches (`node_modules`, `.venv`, `venv`) at `0` disk cost.
   - Pilot-first default: graphs with `>=3` nodes and `0` accepted slices prepare 1 root slice first unless `--no-pilot` is explicitly passed.
5. **Execute workers & reviewers (Choose Host Mode):**
   - **Mode A — Event-Driven Copycat `/swarm` (Antigravity / hosts with reactive background tasks):**
     Launch `N` parallel background commands (`sp swarm exec --task <id> --role worker-owner`). Each invocation claims the task atomically (`worker_claim` with `owner_pid`; concurrent callers get `WORKER_CLAIM_BLOCKED`), releases the short graph lock, runs `opencode.exe`/`codex`/`claude`/`agy` directly with `stall_timeout_sec`, `max_turns`, and `timeout_sec` watchdogs (`0` token), updates `.stackpowers/runs/live/<task>.json`, captures optional `## Handoff Notes` as `WORKER_NOTE` for downstream nodes, executes `T0` gates (`RUNNING -> VERIFYING`), and exits to wake the orchestrator immediately. On `T0` green, invoke (atomically claiming `reviewer_claim`; concurrent reviewers get `REVIEWER_CLAIM_BLOCKED`):
     ```bash
     node bin/sp.mjs swarm exec --graph .stackpowers/task-graph.json --task <id> --role reviewer --repo <dir> --json
     ```
   - **Mode B — Headless `Promise.race` Loop (Any terminal, Claude Code, Codex CLI, CI):**
     ```bash
     node bin/sp.mjs swarm run --graph .stackpowers/task-graph.json --max-concurrency 3 --stagger-ms 1000 --repo <dir> --json
     ```
     Recovers provably dead worker claims before scheduling each wave, staggers launches to prevent proxy/API bursts, halves concurrency adaptively on `infra_failed`/`429` rates, enforces persistent `contract.budget.max_retries` (narrowed by `node.max_retries`; `1 + max_retries` product attempts via `node.product_attempts` + ledger -> `RETRY_BUDGET_EXHAUSTED` / `NEEDS_DECISION`), keeps pure transport `infra_failed` out of product retries and `E03` (bounded separately by `INFRA_RETRY_EXHAUSTED` -> `BLOCKED`, while a `fallback_model` completing product work counts as 1 attempt), routes repeated failures through `gate.mjs:checkPremiseLoop` (`E03` -> `NEEDS_DECISION`), and keeps disjoint sibling slices runnable whenever a slice is busy, canceled, stalled, or exhausted.
6. **Watchboard, live intervention, stale recovery & ledger cost (`status --board`, `steer`, `cancel`, `recover`):**
   ```bash
   node bin/sp.mjs swarm status --graph .stackpowers/task-graph.json --board --repo <dir>
   node bin/sp.mjs swarm steer --task <id> --note "Export createStore instead of Store class" --repo <dir> --json
   node bin/sp.mjs swarm cancel --task <id> --dispatch-id <dispatch-id> --reason "Stuck loop" --repo <dir> --json
   node bin/sp.mjs swarm recover --task <id> --role auto --dry-run --repo <dir> --json
   node bin/sp.mjs budget report --ledger .stackpowers/runs/dispatch-ledger.jsonl --json
   ```
   - **`sp swarm cancel --task <id> [--dispatch-id <id>]`:** Revokes the active worker or reviewer claim atomically in the graph (`NEEDS_FIX`) before killing the matching child PID. Pass `--dispatch-id <id>` to prevent canceling a newer replacement attempt if the target already turned over.
   - **`sp swarm recover --task <id> [--role auto|worker-owner|reviewer] [--dry-run] [--json]`:** Reclaims a provably dead worker claim (`RUNNING -> NEEDS_FIX`) or releases a dead reviewer claim (`VERIFYING`). Refuses legacy `RUNNING` claims lacking `owner_pid` with `STALE_OWNER_UNKNOWN` (exit `2`; reconcile or cancel explicitly) and refuses live claims with `WORKER_STILL_ALIVE` (exit `1`).
   - Missing cost telemetry stays `"unavailable"` alongside `observed_partial_cost_usd` and `missing_cost_actors[]` (`E10`/`E11`).
7. **Topological integration, durable proof retention & crash recovery (`sp swarm merge`):**
   ```bash
   node bin/sp.mjs swarm merge --graph .stackpowers/task-graph.json --repo <dir> --dry-run --json
   ```
   - Delegates gating to `integration.mjs:shipStack`, isolates run-store proof by graph/task/attempt (`.stackpowers/runs/<graph-slug>/<task-id>/a<attempt>-<nonce>/`), copies receipts and referenced artifacts atomically via temp-file + exclusive publish before removing worktrees, rejects conflicting bytes (`EVIDENCE_RETENTION_FAILED`) and credential files/payloads (`EVIDENCE_CREDENTIAL_REJECTED`), honors `defaults.cleanup_worktree_on_merge` / `--no-cleanup`, and verifies post-cleanup `reconcileGraph` before reporting success (`E07`/`E31`).
   - Merges via `--no-ff` only when `contract.authority`/`endpoint` allows `merged` (`E13`). If interrupted after a Git merge and before graph persistence, `--dry-run` and resume classify already-landed slices under `reconcile_order` to finish without duplicate merges, while preserving recoverable worktrees on any uncertainty (`MERGE_RECOVERY_UNCERTAIN`; see [Checkpoint & Resume](checkpoint-resume.md)).
   - Multi-wave `input_dependencies` graphs: wave-1 `sp swarm merge` defers unstarted `PENDING` downstream nodes (`evidence_ref: null`) waiting on unmerged `input_dependencies` (`stack_landed: false`, listed in `pending[]`), enabling wave-2 `sp swarm run` on the verified integrated target branch.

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
