# Stackpowers CLI Reference (`sp`)

All deterministic `T0` helpers execute through [bin/sp.mjs](../bin/sp.mjs) on Node.js `>=20` ESM with zero external runtime dependencies.

## Invocation and Exit Codes

```bash
node bin/sp.mjs <command> [subcommand] [--json] [options]
node bin/sp.mjs --version | -v [--json]
```

| Exit Code | Meaning | Typical Triggers |
|---|---|---|
| `0` | **PASS / Valid / Ready** | Valid bundle, `PASS` receipt, gate approved, clean scope diff, ready task/PR, passing eval suite. |
| `1` | **FAIL / Rejected / Drift** | Validation error, `--strict` warning, `FAIL` receipt, gate violation (`E05`, `E07`), out-of-scope diff, checkpoint drift, failing eval control. |
| `2` | **INCONCLUSIVE / BLOCKED / Usage Error** | Missing required CLI flags, unknown command/subcommand, invalid `--tier`/`--filter`, pending CI (`waiting`), `BLOCKED` host/forge capability (`E10`), `INCONCLUSIVE` verdict. |

Pass `--json` (before or after the command/subcommand; boolean flags never consume positional tokens) for structured machine output with explicit file paths and diagnostic codes.

## Command Groups (25)

| Command | Subcommands & Key Flags | Purpose | Backing Module |
|---|---|---|---|
| `init` | `[--repo <dir>] [--detect] [--git-hooks] [--force] [--dry-run] [--json]` | Initialize `.stackpowers/` in a target repository, idempotently append `.stackpowers/runs/` to `.gitignore`, scaffold polyglot starter drivers (`--detect`), optionally install the `pre-push` gate shim (`--git-hooks`), and print resolved `STACKPOWERS_CLI` path. | [sp.mjs](../bin/sp.mjs) |
| `doctor` | `[--repo <dir>] [--json]` | Run unified environment health checks: Node.js version (`>=20`), git availability, resolved CLI path, detected hosts & dispatch capabilities, and plugin hook status. | [sp.mjs](../bin/sp.mjs) |
| `mcp` | `[--repo <dir>] [--list-tools] [--json]` | Run the optional thin stdio MCP server (zero dependencies, no background daemon, newline-delimited and `Content-Length` JSON-RPC 2.0) exposing 9 deterministic `T0` tools with MCP annotations (`sp_init`, `sp_doctor`, `sp_contract_status`, `sp_verify_run`, `sp_scope_review`, `sp_gate_evaluate`, `sp_checkpoint_save`, `sp_checkpoint_reconcile`, `sp_ketchup`). | [mcp-server.mjs](../tools/lib/mcp-server.mjs) |
| `migrate` | `--check [--repo <dir>] [--json]` | Read-only forward-compatibility inspection of `.stackpowers/` (`contract.json`, receipts, `task-graph.json`, `checkpoint.json`) against current JSON schemas; exits `0` clean, `1` issues, `2` usage. | [migrate.mjs](../tools/lib/migrate.mjs) |
| `validate` | `[--root <dir>] [--strict] [--json]` | Validate unified or single-host manifests (`claude`, `agy`, `codex`, `opencode`, `cursor`), release version consistency with `package.json`, 2-key `SKILL.md` frontmatter, bundle relative markdown links (`E23`), `node`-only hooks, schemas, templates, trigger overlap (`E22`), and `registry/capabilities.json`. | [manifest-validator.mjs](../tools/lib/manifest-validator.mjs) |
| `route-preflight` | `--prompt <text> [--repo <dir>] [--root <dir>] [--host <name>] [--json]` | Run deterministic lexical trigger lint, route/rigor/endpoint classification (including read-only `endpoint: "plan"` and Vietnamese keywords), ambiguity flags (`E18`), and host capability probes (`E10`). | [trigger-lint.mjs](../tools/lib/trigger-lint.mjs) |
| `contract` | `init --prompt <text> [--repo <dir>] [--id <id>] [--owner <name>] [--host <name>] [--out <path>] [--route <route>] [--endpoint <ep>] [--allow-paths <csv>] [--denied-paths <csv>] [--driver <cmd>] [--rigor <level>] [--save-readonly] [--tree-equivalence] [--dry-run] [--json]`, `revise --approved-by <actor> [--contract <path>] [--goal <text>] [--endpoint <ep>] [--allow-write\|--allow-merge\|--allow-deploy <bool>] [--allowed-paths <csv>] [--denied-paths <csv>] [--reason <text>] [--dry-run]`, `close [--repo <dir>] [--contract <path>] [--receipt <path>] [--reason <text>] [--archive] [--force] [--dry-run] [--json]` | Preview task permissions, create a new contract (with explicit flags, persisted read-only mode, or opt-in tree-SHA freshness equivalence), revise an active contract with approval, or close it with receipt gating and optional archival. An existing active contract is never replaced by `init`. | [contract-init.mjs](../tools/lib/contract-init.mjs) |
| `evidence` | `create`, `validate`, `check-freshness` (`--receipt`, `--contract`, `--repo`, `--head`, `--verifier-path`, `--verifier-rev`, `--dry-run`) | Create and validate 14-field Evidence Receipts and enforce git `HEAD` SHA, clean-tree vs `git-commit` freshness, `contract_revision`, and `verifier.revision` (`E07`). | [evidence.mjs](../tools/lib/evidence.mjs) |
| `gate` | `evaluate --contract <path> --receipt <path> [--repo <dir>] [--diff-base <ref>] [--diff <path>] [--history <path>] [--approved-by <actor>] [--json]` | Reject `INCONCLUSIVE`/`BLOCKED` verdicts (`E31`), detect owner self-approval and polyglot test/threshold/guard weakening via [diff-core.mjs](../tools/lib/diff-core.mjs) (`E05`, `E20`), and enforce 2-fail `attack-the-premise` locks (`E03`). | [gate.mjs](../tools/lib/gate.mjs) |
| `scope` | `review --contract <path> [--base <ref>] [--head <ref>] [--repo <dir>] [--diff <path>] [--json]` | Audit git diffs via [diff-core.mjs](../tools/lib/diff-core.mjs) for Missing/Extra/Misunderstood heuristics, out-of-scope paths, threshold weakening, and consumer arity blast radius (`E02`). | [scope-diff.mjs](../tools/lib/scope-diff.mjs) |
| `verify` | `run` (`--runtime`, `--doctor`, `--cleanup`, `--negative-control`, `--dry-run`), `fault-probe` (`--mode <auto\|base-red\|negative-control\|hunk-revert>`, default `auto`, `--unauthorized-probe`), `check-drift` (`--feature-map`), `statechart-check` (`--model`, `--mermaid`, `--emit-mermaid`, `--replay-driver`, `--require-replay`) | Execute polyglot 5-phase real-product drivers (`node`, `python`, `go`, `cargo`, `pwsh`, `sh`, `exec`) with post-cleanup artifact survival (`E31`), route-aware empirical fault probing (`E05`, `E20`), feature-map drift checks (`E04`), and `exit 2` Mermaid statechart preservation & counterexample replay checks ([fault-probe.mjs](../tools/lib/fault-probe.mjs), [statechart-check.mjs](../tools/lib/statechart-check.mjs)). | [verifier-runner.mjs](../tools/lib/verifier-runner.mjs) |
| `checkpoint` | `save`, `load`, `reconcile` (`--file`, `--in`, `--contract`, `--repo`, `--md`, `--strict`, `--dry-run`) | Persist 10-field checkpoints and reconcile against live `git rev-parse HEAD`, `git status`, branch, contract revision, and evidence pointers (`E08`). | [checkpoint.mjs](../tools/lib/checkpoint.mjs) |
| `context` | `compile` (`--task`, `--max-bytes`, `--max-tokens`, `--out`, `--dry-run`), `recall` (`--section`, `--query`, `--git`, `--symbol`, `--path`, `--max-commits`), `pack` (`--repo`, `--contract`, `--checkpoint`, `--receipt`, `--history`, `--max-tokens`) | Compile bounded worker briefs (`E08`), emit `<=500`-token compaction constraint anchors (`pack`), and perform honest git archaeology (`recall --git`) strictly separating `[record]`, `[inference]`, and `[unrecorded]`. | [context-compiler.mjs](../tools/lib/context-compiler.mjs) |
| `pr-packet` | `--contract <path> (--receipt <path> \| --receipts <dir\|a,b>) [--repo <dir>] [--pr-head <sha>] [--diff-base <ref>] [--base-dir <dir>] [--out <path>] [--json]` | Render deterministic Markdown and JSON PR proof packets combining contract intent/non-goals, verification surfaces, changed-file blast radius, and violations. | [pr-packet.mjs](../tools/lib/pr-packet.mjs) |
| `ci-gate` | `--pr-head <sha> --contract <path> --receipts <dir\|a,b> [--repo <dir>] [--diff-base <ref>] [--base-dir <dir>] [--json]` | Enforce zero-dependency CI proof gating against PR `head_sha`, rejecting missing/stale proof (`E07`), out-of-scope diffs (`E02`/`E09`), or uncovered surfaces. | [pr-packet.mjs](../tools/lib/pr-packet.mjs) |
| `trace` | `summary [--repo <dir>] [--run <id>] [--json]` | Aggregate append-only `.stackpowers/runs/<run>/trace.jsonl` telemetry (deny hotspots, premise locks, verifier timings, `"unavailable"` cost when unmeasured). | [trace-ledger.mjs](../tools/lib/trace-ledger.mjs) |
| `budget` | `route --step-type <tool\|semantic> [--risk <low\|med\|high>] [--host <name>] [--escalate] [--metrics <path>]`, `report [--metrics <path>]` | Assign `T0`–`T4` execution tiers, block unsupported/unverified hosts on semantic routing (`E10`), and compute cost per accepted PR with `"unavailable"` for missing telemetry (`E11`). | [budget.mjs](../tools/lib/budget.mjs) |
| `task` | `validate`, `ready`, `list`, `transition` (`--dry-run`), `check-stall` (`--repo`, `--ci`, `--stale-ms`) | Manage 10-state DAG task nodes, enforce `1 writer per branch` (`E09`), append `.stackpowers/runs/decisions.tsv`, and cross-check physical git/receipt side-effect liveness (`E26`). | [task-graph.mjs](../tools/lib/task-graph.mjs) |
| `graph` | `validate`, `ready`, `status`, `invalidate` (`--dry-run`), `hold` (`--reason`, `--release`, `--dry-run`), `reconcile` (`--dry-run`) | Validate acyclic DAGs, pull Andon cord (`hold`) to freeze ready queue and write transitions on systemic breakage, propagate downstream invalidation (`E27`), and reconcile git branches. | [task-graph.mjs](../tools/lib/task-graph.mjs) |
| `integration` | `check`, `babysit` (`--repo`, `--pr`, `--pr-head`, `--gh-bin`, `--smart-rebase`, `--rebase-count`, `--trunk`, `--endpoint`, `--authority`, `--ci`), `ship-stack --graph <path>` (`--dry-run`), `audit --repo <dir> [--merge-sha <sha>] [--trunk <ref>] [--contract <path>] [--receipt <path>]` | Verify fresh `PASS` receipts, probe live GitHub PR check rollups/flakes/threads via `gh` (`BLOCKED` exit `2` offline per `E10`), evaluate Smart Rebase disjoint-file impact & 3rd-rebase escalation (`E32`), enforce endpoint authority (`E13`), and audit that `--merge-sha` (default `HEAD`) landed on the trunk. | [integration.mjs](../tools/lib/integration.mjs) |
| `garden` | `audit [--repo <dir>] [--diff-only] [--since <ref>] [--out <path>] [--save] [--dry-run] [--json]` | Read-only repository contagion scan (disabled checks, confession comments, timer hacks, `Comment Sicko`, `/unslop`), git fault clustering, and rule-to-enforcer audit without mutating product files (`E29`). | [garden.mjs](../tools/lib/garden.mjs) |
| `perf` | `vet --report <path> [--json]` | Enforce the 7 physical/statistical gates of `/benchmark-checklist` (`>=5` interleaved `A-B-A-B` rounds, `work_counter > 0`, Amdahl ceiling, `INCONCLUSIVE` exit `2` on variance overlap `E31`) and `hillclimb` `kept`+`reverted` ledgers. | [perf-vet.mjs](../tools/lib/perf-vet.mjs) |
| `ketchup` | `[--repo <dir>] [--contract <path>] [--checkpoint <path>] [--graph <path>] [--receipt <path>] [--out <path>] [--dry-run] [--json]` | Emit a `<100-word` operator catch-up brief with evidence artifact paths and pending **One-Way Doors** awaiting human sign-off. | [ketchup.mjs](../tools/lib/ketchup.mjs) |
| `eval` | `list`, `run [--tier <all\|structural\|M0..M6>] [--filter <id>] [--dry-run]`, `baseline [--dry-run]`, `ablate-prose [--strict] [--dry-run]` | Execute `E01`–`E33` deterministic control suites, `T0` guardrail baseline comparisons, and 3-arm `/no-prose` token/coverage ablations ([prose-ablation.mjs](../tools/lib/prose-ablation.mjs)). | [eval-runner.mjs](../tools/lib/eval-runner.mjs) |
| `swarm` | `doctor`, `configure`, `explore`, `prepare`, `exec`, `run`, `status`, `cancel` (`--dispatch-id`), `recover` (`--role <auto\|worker-owner\|reviewer>`, `--dry-run`), `steer`, `merge` | Inspect capabilities, enforce atomic task claims/scope/retries, recover dead-PID claims, and coordinate [cross-harness workers](../playbooks/cross-harness-swarm.md). A live probe or dispatch can use model quota. Checking status does not grant merge permission. | [swarm-runner.mjs](../tools/lib/swarm-runner.mjs) |

## Preview task permissions

Run these previews from a checkout with no active contract. They do not save files:

```sh
node bin/sp.mjs contract init --prompt "Chỉ phân tích cách thêm thanh tìm kiếm nhanh, chưa sửa code" --repo . --dry-run --json
node bin/sp.mjs contract init --prompt "Get this PR ready to merge" --repo . --dry-run --json
```

The first request returns `contract.endpoint: "explain"` with writes disabled. The second returns `"merge-ready"` with preparation allowed but `allow_merge: false` and `allow_deploy: false`. Inspect `contract.authority`, `contract.scope`, `clarification_needed` and any `hint` before acting. A route name alone grants nothing.

Bare read-only requests return a proposal with `saved: false` even without `--dry-run`. Pass `--save-readonly` or an explicit `--endpoint explain|plan|review` (with no active contract) to persist a read-only `.stackpowers/contract.json` (`authority.allow_write: false`, `scope.forbidden_writes: true`, `scope.allowed_paths: []`) enforced by `PreToolUse` hooks. Explicit `--route`, `--endpoint`, `--allow-paths` (comma-separated or repeated), `--denied-paths` (comma-separated or repeated), `--driver`, and `--rigor` flags validate strictly and cannot override `awaitsApproval`, explicit read-only prohibitions, or contradictory prompts (`exit 2`). When closing a contract, `sp contract close` sets `active: false`, `closed_at`, and `close_reason` (and writes `.stackpowers/contracts/<id>-rev<r>-<ts>.json` with `--archive`); active writable contracts require a fresh `PASS` or valid bound `BLOCKED` receipt (unless the human operator explicitly passes `--force`). Read-only contracts close cleanly with `--reason`. If an active contract is found, inspect it and obtain approval for any revision, or close it before initializing a new contract. Changing `--out` does not bypass the active task.

Record an approved change with `contract revise`. It keeps `id`, `intent` and `base_sha`, advances `revision` (so older receipts go stale) and appends `{ revision, approved_by, reason, changed }` to `revision_history`. `--approved-by` (alias `--approve-by`) and at least one change are required; `--dry-run` prints the result without writing:

```sh
node bin/sp.mjs contract revise --repo . --allowed-paths src/,tests/ --approved-by alice --reason "Cover tests" --dry-run --json
```

A new explicit `--id csv-100` stays `csv-100`. Its contract also records `intent_digest`, a SHA-256 of the stored intent. Use `verify run --contract <path>` or include `--contract <path> --contract-id csv-100` when recording a real run with `evidence create`. The latter reads the revision from that file and rejects a conflicting ID, `--contract-revision` or intent digest before writing. A receipt without the binding cannot satisfy this contract. Existing contracts and receipts without these fields remain readable.

## Reading verification and integration results

- A successful driver run proves only the properties it actually checked. If a declared verifier changed or cannot be located, restore the intended verifier or rerun it against the current commit; do not relabel an old receipt.
- Opt-in `verification.tree_equivalence: true` (set via `sp contract init --tree-equivalence`, omitted by default) lets `sp evidence check-freshness` and `sp gate evaluate` accept a clean `git-commit` receipt whose `artifact.tree_sha` equals the current `HEAD^{tree}` across metadata-only commits or amends. Dirty working trees, tree content changes, bumped `contract_revision`, or `verifier.revision` drift still fail `E07`.
- With `integration check --pr`, the live checks and any supplied `--ci` report must agree on the candidate head. A clean merge state is not CI evidence. Pending or missing checks are not a pass.
- `MERGE_READY` is not `MERGED`. Reconcile the landed commit against the actual target branch, not the presence or absence of a worker branch.

## Managing swarm claims, recovery, and retries

- `sp swarm exec` and `sp swarm run` enforce contract-task `allowed_paths` intersection (including rename source and destination, inherited contract scope when task scope is absent, and read-only / `!pattern` / `denied_paths` precedence) and acquire atomic per-task `worker_claim` / `reviewer_claim` locks with `owner_pid` metadata, rejecting concurrent callers and late outputs (`stale_result: true`).
- `sp swarm cancel --task <id> [--dispatch-id <id>] [--reason <text>] [--dry-run]` revokes the matching active claim atomically before signaling its child process; `--dispatch-id` prevents canceling a newer replacement attempt.
- `sp swarm recover --task <id> [--role <auto|worker-owner|reviewer>] [--reason <text>] [--dry-run]` reclaims provably dead worker (`RUNNING -> NEEDS_FIX`) or reviewer (`VERIFYING`) claims; legacy `RUNNING` claims lacking `owner_pid` fail closed with `STALE_OWNER_UNKNOWN` (exit `2`), and live claims return `WORKER_STILL_ALIVE` (exit `1`).
- Retry budgets (`contract.budget.max_retries`, narrowed by `node.max_retries`) persist across rounds and restarts (`1 + max_retries` product attempts via `node.product_attempts` + ledger -> `RETRY_BUDGET_EXHAUSTED` / `NEEDS_DECISION`); pure transport `infra_failed` errors are tracked separately (`INFRA_RETRY_EXHAUSTED` -> `BLOCKED`) without consuming product retries or tripping `E03`, while disjoint sibling slices stay runnable. See [Cross-Harness Swarm](../playbooks/cross-harness-swarm.md) for full workflow guidance.

## Core JSON Schemas (`schemas/`, 9)

- [contract.schema.json](../schemas/contract.schema.json): Task contract (`id`, `revision`, `intent`, `goal`, `non_goals[]`, `invariants[]`, `acceptance[]`, `verification`, `scope`, `endpoint`, `authority`, `budget`).
- [evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json): 14-field verification receipt (`verdict`: `PASS` | `FAIL` | `INCONCLUSIVE` | `BLOCKED`).
- [checkpoint.schema.json](../schemas/checkpoint.schema.json): 10-section durable handoff state.
- [task-graph.schema.json](../schemas/task-graph.schema.json): Dependency DAG nodes, branch/worktree ownership, and `invalidated_by[]` tracking.
- [capabilities.schema.json](../schemas/capabilities.schema.json): Machine-readable registry for skills, playbooks, principles, lenses, roles, references, tools, hooks, adapters, and integrations.
- [eval-result.schema.json](../schemas/eval-result.schema.json): Eval record format enforcing literal `"unavailable"` for unmeasured numeric telemetry.
- [dispatch-record.schema.json](../schemas/dispatch-record.schema.json): Append-only Swarm ledger record (`seq`, `ts`, `kind`, `graph_id`, `task_id`) for harness invocations, gate verdicts, `E03` breaker triggers and `E11` telemetry.
- [profiles.schema.json](../schemas/profiles.schema.json): Cross-harness profile (`schema_version`, `actors`, `routes`) mapping roles and `T0`–`T4` tiers onto CLI harnesses with fallbacks and security ceilings, never credentials.
- [invariants.schema.json](../schemas/invariants.schema.json): Optional project invariants (`forbidden_packages[]`, `canonical_helpers[]`, `layer_boundaries[]`).

## Related Documentation

- [Architecture](architecture.md)
- [Host Compatibility](host-compatibility.md)
- [Release and Packaging](release-and-packaging.md)
