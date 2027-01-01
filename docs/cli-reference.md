# Stackpowers CLI Reference (`sp`)

All deterministic `T0` helpers run via [bin/sp.mjs](../bin/sp.mjs) on Node.js `>=20` ESM with zero external runtime dependencies.

## Invocation and Exit Codes

```bash
node bin/sp.mjs <command> [subcommand] [--json] [options]
node bin/sp.mjs --version | -v [--json]
```

| Exit Code | Meaning | Triggers |
|---|---|---|
| `0` | **PASS / Valid / Ready** | Valid bundle, `PASS` receipt, gate approved, clean scope diff, ready PR, passing evals. |
| `1` | **FAIL / Rejected / Drift** | Validation error, `--strict` warning, `FAIL` receipt, gate violation (`E05`, `E07`), out-of-scope diff, checkpoint drift, failing eval. |
| `2` | **INCONCLUSIVE / BLOCKED / Usage** | Missing/invalid flags, unknown command, pending CI (`waiting`), `BLOCKED` host/forge (`E10`), `INCONCLUSIVE` verdict. |

Pass `--json` before or after the command for machine output (boolean flags never consume positional tokens).

## Command Groups (24)

| Command | Subcommands & Key Flags | Purpose | Backing Module |
|---|---|---|---|
| `init` | `[--repo] [--detect] [--git-hooks] [--force] [--dry-run] [--json]` | Initialize `.stackpowers/`, append `.stackpowers/runs/` to `.git/info/exclude` (or `.gitignore` outside git), scaffold polyglot starter drivers (`--detect`), optionally install `pre-push` shim (`--git-hooks`), print `STACKPOWERS_CLI`. | [sp.mjs](../bin/sp.mjs) |
| `doctor` | `[--repo] [--json]` | Check Node `>=20`, git, CLI path, host dispatch capabilities, and plugin hooks. | [sp.mjs](../bin/sp.mjs) |
| `mcp` | `[--repo] [--list-tools] [--json]` | Thin zero-dep stdio JSON-RPC 2.0 MCP server exposing 9 deterministic `T0` tools (`sp_init`, `sp_doctor`, `sp_contract_status`, `sp_verify_run`, `sp_scope_review`, `sp_gate_evaluate`, `sp_checkpoint_save`, `sp_checkpoint_reconcile`, `sp_ketchup`). | [mcp/server.mjs](../tools/lib/mcp/server.mjs) |
| `migrate` | `--check [--repo] [--json]` | Read-only schema check of `.stackpowers/` (`contract.json`, receipts, `checkpoint.json`); exits `0` clean, `1` issues, `2` usage. | [migrate.mjs](../tools/lib/migrate.mjs) |
| `validate` | `[--root] [--strict] [--json]` | Validate unified/host manifests, version sync, 2-key `SKILL.md` frontmatter, markdown links (`E23`), `node`-only hooks, schemas, templates, trigger overlap (`E22`), and repo-root `registry/capabilities.json` when present. | [manifest/bundle.mjs](../tools/lib/manifest/bundle.mjs) |
| `route-preflight` | `--prompt <text> [--repo] [--root] [--host] [--json]` | Deterministic trigger lint, route/rigor/endpoint classification (incl. `plan` and Vietnamese keywords), ambiguity flags (`E18`), and host probes (`E10`). | [trigger/preflight.mjs](../tools/lib/trigger/preflight.mjs) |
| `contract` | `init --prompt <text> [--repo] [--id] [--owner] [--host] [--out] [--route] [--endpoint] [--allow-paths] [--denied-paths] [--driver] [--rigor] [--save-readonly] [--tree-equivalence] [--dry-run]`, `revise --approved-by <actor> [--contract] [--goal] [--endpoint] [--allow-write\|--allow-merge\|--allow-deploy] [--allowed-paths] [--denied-paths] [--reason] [--dry-run]`, `close [--repo] [--contract] [--receipt] [--reason] [--archive] [--force] [--dry-run]` | Preview/create contracts, revise active contracts with approval, or close with receipt gating and optional archival. Active contracts are never silently replaced. | [contract/init.mjs](../tools/lib/contract/init.mjs) |
| `evidence` | `create`, `validate`, `check-freshness` (`--receipt`, `--contract`, `--repo`, `--head`, `--verifier-path`, `--verifier-rev`, `--dry-run`) | Create/validate 14-field receipts and enforce `HEAD` SHA, tree freshness, `contract_revision`, and `verifier.revision` (`E07`). | [evidence/receipt.mjs](../tools/lib/evidence/receipt.mjs) |
| `gate` | `evaluate --contract <path> --receipt <path> [--repo] [--diff-base] [--diff] [--history] [--approved-by]` | Reject `INCONCLUSIVE`/`BLOCKED` (`E31`), detect self-approval and weakening via [diff-core.mjs](../tools/lib/diff-core.mjs) (`E05`, `E20`), enforce 2-fail premise lock (`E03`). | [gate/evaluate.mjs](../tools/lib/gate/evaluate.mjs) |
| `scope` | `review --contract <path> [--base] [--head] [--repo] [--diff]` | Audit diffs via [diff-core.mjs](../tools/lib/diff-core.mjs) for Missing/Extra/Misunderstood, out-of-scope paths, weakening, and blast radius (`E02`). | [scope/review.mjs](../tools/lib/scope/review.mjs) |
| `verify` | `scaffold` (`--surface`, `--id`, `--out`, `--update-feature-map`, `--force`), `run` (`--runtime`, `--doctor`, `--cleanup`, `--negative-control`), `fault-probe` (`--mode <auto\|base-red\|negative-control\|hunk-revert>`, `--unauthorized-probe`), `check-drift` (`--feature-map`), `bisect-polluter` (`--target`, `--candidates` \| `--dir`, `--cmd`, `--repo`, `--timeout-ms`) | Scaffold surface verifiers ([scaffold.mjs](../tools/lib/verifier/scaffold.mjs)), run polyglot 5-phase drivers (`node`/`python`/`go`/`cargo`/`pwsh`/`sh`/`exec`, `E31`), probe faults ([fault-probe/runner.mjs](../tools/lib/fault-probe/runner.mjs), `E05`/`E20`), check drift (`E04`), and bisect test polluters ([bisect-polluter.mjs](../tools/lib/verifier/bisect-polluter.mjs)). | [verifier/execution.mjs](../tools/lib/verifier/execution.mjs) |
| `plan` | `init` (`--contract`, `--out`, `--design`), `validate` (`--plan`, `--contract`) | Scaffold and validate vertical-slice `plan.json` + `design.md` (acyclicity, disjoint parallel paths, `red_test`, `acceptance_refs`). | [plan/index.mjs](../tools/lib/plan/index.mjs) |
| `learn` | `add --kind <layer-boundary\|forbidden-package\|canonical-helper\|forbidden-pattern>` (`--id`, `--from-glob`, `--forbid-import`, `--package`, `--pattern`, `--prefer`, `--glob`, `--message`, `--positive-sample`, `--negative-sample`), `list`, `verify` (`--diff-base`, `--contract`) | Encode recurring failures into self-calibrated mechanical rules in `.stackpowers/invariants.json` enforced by `sp scope review` and `sp gate evaluate`. | [learn/index.mjs](../tools/lib/learn/index.mjs) |
| `checkpoint` | `save`, `load`, `reconcile` (`--file`, `--in`, `--contract`, `--repo`, `--md`, `--strict`) | Persist 10-field checkpoints and reconcile against live git `HEAD`, status, branch, contract revision, and evidence (`E08`). | [checkpoint/store.mjs](../tools/lib/checkpoint/store.mjs) |
| `context` | `compile` (`--task`, `--max-bytes`, `--max-tokens`, `--out`), `recall` (`--section`, `--query`, `--git`, `--symbol`, `--path`, `--max-commits`), `pack` (`--repo`, `--contract`, `--checkpoint`, `--receipt`, `--history`, `--max-tokens`) | Compile bounded worker briefs (`E08`), emit `<=500t` compaction anchors (`pack`), and run git archaeology separating `[record]`/`[inference]`/`[unrecorded]`. | [context-compiler.mjs](../tools/lib/context-compiler.mjs) |
| `pr-packet` | `--contract <path> (--receipt \| --receipts) [--repo] [--pr-head] [--diff-base] [--base-dir] [--out]` | Render Markdown/JSON PR proof packets with contract intent, surfaces, blast radius, and violations. | [pr-packet.mjs](../tools/lib/pr-packet.mjs) |
| `ci-gate` | `--pr-head <sha> --contract <path> --receipts <dir\|a,b> [--repo] [--diff-base] [--base-dir]` | Zero-dep CI proof gate against PR `head_sha`, rejecting stale proof (`E07`), out-of-scope diffs (`E02`/`E09`), or uncovered surfaces. | [pr-packet.mjs](../tools/lib/pr-packet.mjs) |
| `trace` | `summary [--repo] [--run]`, `diagnose [--repo] [--run] [--transcript] [--out]` | Aggregate `.stackpowers/runs/<run>/trace.jsonl` telemetry and run multi-host session forensics (`E09`/`E33`/`E07`/`E15`, `E03`, latency `p50`/`p95`/`max`, `recommended_levers[]`). | [trace/ledger.mjs](../tools/lib/trace/ledger.mjs) |
| `budget` | `route --step-type <tool\|semantic> [--risk] [--host] [--escalate] [--metrics]`, `report [--metrics]` | Assign `T0`–`T4` tiers, block unsupported/unverified hosts (`E10`), and compute cost/accepted PR (`"unavailable"` when unmeasured, `E11`). | [budget.mjs](../tools/lib/budget.mjs) |
| `integration` | `check`, `babysit` (`--repo`, `--pr`, `--pr-head`, `--gh-bin`, `--smart-rebase`, `--rebase-count`, `--trunk`, `--endpoint`, `--authority`, `--ci`), `ship-stack --graph <path>`, `audit` (`--repo`, `--merge-sha`, `--trunk`, `--contract`, `--receipt`) | Verify fresh receipts, probe live `gh` PR checks (`BLOCKED` exit `2` offline, `E10`), evaluate Smart Rebase (`E32`), enforce endpoint authority (`E13`), and audit landed merge SHAs. | [integration/merge-eligibility.mjs](../tools/lib/integration/merge-eligibility.mjs) |
| `garden` | `audit [--repo] [--diff-only] [--since] [--out] [--save] [--dry-run]` | Read-only contagion scan (disabled checks, confession comments, timer hacks, `Comment Sicko`, `/unslop`), fault clusters, and rule-to-enforcer audit (`E29`). | [garden.mjs](../tools/lib/garden.mjs) |
| `perf` | `vet --report <path>` | Enforce 7 benchmark gates (`>=5` interleaved `A-B-A-B` rounds, `work_counter > 0`, Amdahl ceiling, `INCONCLUSIVE` exit `2` on overlap `E31`) and hillclimb ledgers. | [perf-vet.mjs](../tools/lib/perf-vet.mjs) |
| `ketchup` | `[--repo] [--contract] [--checkpoint] [--receipt] [--out] [--dry-run]` | Emit `<100`-word catch-up brief with artifact paths and pending One-Way Doors. | [ketchup.mjs](../tools/lib/ketchup.mjs) |
| `eval` | `list`, `run [--tier <all\|structural\|M0..M6>] [--filter]`, `baseline`, `ablate-prose [--strict]` | Dev-only `E01`–`E33` deterministic controls, `T0` guardrail baselines, and static prose budget linter (excluded from npm tarball; exits `2` when absent). | `tools/lib/eval-runner.mjs` |

## Key Operational Notes

### Preview task permissions
`contract init --dry-run` previews permissions without writing; bare read-only prompts need `--save-readonly` or explicit `--endpoint explain|plan|review` to persist. `contract revise --approved-by <actor>` increments `revision` (staling old receipts) and appends `revision_history`. `contract close` sets `active: false` (writable contracts require a fresh `PASS`/`BLOCKED` receipt unless `--force`). Explicit `--id` records `intent_digest` enforced by `evidence create`.

- **Verification & Integration:** Opt-in `--tree-equivalence` accepts clean `git-commit` receipts matching `HEAD^{tree}` across metadata-only amends while still rejecting content/revision/verifier drift (`E07`). `integration check --pr` requires live checks and `--ci` to agree on candidate head; `MERGE_READY` is not `MERGED`.

## Core JSON Schemas (`schemas/`, 3)

- [contract.schema.json](../schemas/contract.schema.json) — Task contract (12 core fields)
- [evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json) — 14-field verification receipt
- [checkpoint.schema.json](../schemas/checkpoint.schema.json) — 10-section handoff state
