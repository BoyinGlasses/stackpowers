# Stackpowers CLI Reference (`sp`)

All deterministic `T0` helpers execute through [bin/sp.mjs](../bin/sp.mjs) on Node.js `>=20` ESM with zero external runtime dependencies.

## Invocation and Exit Codes

```bash
node bin/sp.mjs <command> [subcommand] [--json] [options]
```

| Exit Code | Meaning | Typical Triggers |
|---|---|---|
| `0` | **PASS / Valid / Ready** | Valid bundle, `PASS` receipt, gate approved, clean scope diff, ready task/PR, passing eval suite. |
| `1` | **FAIL / Rejected / Drift** | Validation error, `--strict` warning, `FAIL` receipt, gate violation (`E05`, `E07`), out-of-scope diff, checkpoint drift, failing eval control. |
| `2` | **INCONCLUSIVE / BLOCKED / Usage Error** | Missing required CLI flags, unknown command/subcommand, invalid `--tier`/`--filter`, pending CI (`waiting`), `BLOCKED` host/forge capability (`E10`), `INCONCLUSIVE` verdict. |

Pass `--json` (before or after the command/subcommand; boolean flags never consume positional tokens) for structured machine output with explicit file paths and diagnostic codes.

## Command Groups (13)

| Command | Subcommands & Key Flags | Purpose | Backing Module |
|---|---|---|---|
| `validate` | `[--root <dir>] [--strict] [--json]` | Validate unified or single-host manifests, 2-key `SKILL.md` frontmatter, all bundle relative markdown links (`E23`), `node`-only hooks, schemas, templates, trigger overlap (`E22`), and `registry/capabilities.json`. | [manifest-validator.mjs](../tools/lib/manifest-validator.mjs) |
| `route-preflight` | `--prompt <text> [--repo <dir>] [--root <dir>] [--host <name>] [--json]` | Run deterministic lexical trigger lint, route/rigor/endpoint classification (including read-only `endpoint: "plan"` and Vietnamese accented/unaccented keywords for `E15`/`E18`/`E28`), ambiguity flags (`E18`), and host capability probes (`E10`, truthful `opencode` `binary_available` with `status: "unverified-live"`, unconditional `cursor` `status: "unsupported"`). | [trigger-lint.mjs](../tools/lib/trigger-lint.mjs) |
| `evidence` | `create`, `validate`, `check-freshness` (`--receipt`, `--contract`, `--repo`, `--head`, `--verifier-path`, `--verifier-rev`) | Create and validate 14-field Evidence Receipts (rejecting path traversal in `artifacts[]`) and enforce git `HEAD` SHA, clean-tree vs `git-commit` freshness, `contract_revision`, and `verifier.revision` (`E07`; `equivalence_justification` cannot bypass `contract_revision` or `verifier.revision`). | [evidence.mjs](../tools/lib/evidence.mjs) |
| `gate` | `evaluate --contract <path> --receipt <path> [--repo <dir>] [--diff-base <ref>] [--diff <path>] [--history <path>] [--approved-by <actor>] [--json]` | Reject `INCONCLUSIVE`/`BLOCKED` verdicts (`E31`), detect owner self-approval and test/threshold weakening (`E05`, auto-loading working-tree diff or `HEAD~1..HEAD` on clean repos when `--diff`/`--diff-base` are omitted), and lock `attack-the-premise` after 2 same-premise failures until a `PASS` discriminating premise test runs (`E03`). | [gate.mjs](../tools/lib/gate.mjs) |
| `scope` | `review --contract <path> [--base <ref>] [--head <ref>] [--repo <dir>] [--diff <path>] [--json]` | Audit git diffs (defaulting to `HEAD~1..HEAD` on clean repos when `--diff`/`--base`/`--head` are omitted) for Missing/Extra/Misunderstood heuristics, out-of-scope paths (allowing `.stackpowers/deferred-work.md`), threshold weakening, and blast radius (`E02`). | [scope-diff.mjs](../tools/lib/scope-diff.mjs) |
| `verify` | `run [--driver <path>] [--negative-control <path>] [--contract <path>] [--feature-map <path>] [--repo <dir>] [--out <path>] [--actor <name>] [--scenario <name>] [--json]` | Run project-local real-product verification drivers, stamp `working-tree` receipts on dirty repos, write log/receipt artifacts, and require the driver itself to catch negative/known-bad controls (`E04`, `E06`, `E14`, `E19`). | [verifier-runner.mjs](../tools/lib/verifier-runner.mjs) |
| `checkpoint` | `save`, `load`, `reconcile` (`--file`, `--in`, `--contract`, `--repo`, `--md`, `--strict`) | Persist 10-field checkpoints and reconcile against live `git rev-parse HEAD`, `git status`, branch, contract revision, and evidence pointers (`E08`). | [checkpoint.mjs](../tools/lib/checkpoint.mjs) |
| `context` | `compile` (`--task`, `--checkpoint`, `--contract`, `--graph`, `--max-bytes`, `--max-tokens`, `--out`), `recall` (`--section`, `--query`, `--max-bytes`) | Compile bounded worker briefs preserving `non_goals`, `invariants`, `decisions`, and `rejected_hypotheses` without pasting full transcripts (`E08`). | [context-compiler.mjs](../tools/lib/context-compiler.mjs) |
| `budget` | `route --step-type <tool\|semantic> [--risk <low\|med\|high>] [--host <name>] [--escalate] [--metrics <path>]`, `report [--metrics <path>]` | Assign `T0`–`T4` execution tiers, block unsupported/unverified hosts on semantic routing (`E10`), and compute cost per accepted PR with `"unavailable"` for missing telemetry (`E11`). | [budget.mjs](../tools/lib/budget.mjs) |
| `task` | `validate`, `ready`, `list`, `transition`, `check-stall` (`--graph`, `--id`, `--to`, `--owner`, `--branch`, `--worktree`, `--receipt`, `--contract`, `--repo`, `--ci`, `--trunk`, `--stale-ms`, `--clear-invalidation`) | Manage task nodes across the 10-state DAG lifecycle, enforce `1 writer per branch`, require valid `PASS` receipts for `ACCEPTED`/`MERGE_READY`/`MERGED`, require `--repo` and `--ci` for `MERGE_READY`/`MERGED`, and separate `waiting` CI from `stalled` heartbeats (`E09`, `E26`). | [task-graph.mjs](../tools/lib/task-graph.mjs) |
| `graph` | `validate`, `ready`, `status`, `invalidate --id <id> --reason <text>`, `reconcile` | Validate acyclic 10-state DAGs, inspect overall queue/stall status, propagate downstream invalidation on upstream contract changes (`E27`), and reconcile against git branches. | [task-graph.mjs](../tools/lib/task-graph.mjs) |
| `integration` | `check`, `babysit`, `ship-stack`, `audit` (`--repo`, `--trunk`, `--pr-head`, `--endpoint`, `--authority`, `--ci`, `--contract`, `--receipt`, `--graph`, `--merge-sha`) | Verify fresh `PASS` receipt for `merge-ready`/`merged`/`deployed`, fail-closed `--trunk` ref existence & ancestry (`E32`), CI `head_sha` matching (`E07`/`E26`), topological stack readiness, explicit endpoint authority (`E13`), and post-merge inclusion. | [integration.mjs](../tools/lib/integration.mjs) |
| `eval` | `list`, `run [--tier <all\|structural\|M0..M6>] [--filter <id>] [--out <path>]`, `baseline [--in <path>] [--out <path>]` | List and execute `E01`–`E32` deterministic control suites and `T0` guardrail baseline comparisons (`evals/README.md`). Runs standalone in repo root and `unified/`; exits `2` (`BLOCKED`) in lean per-host bundles (`hosts/*`) where `evals/` is omitted. | [eval-runner.mjs](../tools/lib/eval-runner.mjs) |

## Core JSON Schemas (`schemas/`)

- [contract.schema.json](../schemas/contract.schema.json): Task contract (`id`, `revision`, `intent`, `goal`, `non_goals[]`, `invariants[]`, `acceptance[]`, `verification`, `scope`, `endpoint`, `authority`, `budget`).
- [evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json): 14-field verification receipt (`verdict`: `PASS` | `FAIL` | `INCONCLUSIVE` | `BLOCKED`).
- [checkpoint.schema.json](../schemas/checkpoint.schema.json): 10-section durable handoff state.
- [task-graph.schema.json](../schemas/task-graph.schema.json): Dependency DAG nodes, branch/worktree ownership, and `invalidated_by[]` tracking.
- [capabilities.schema.json](../schemas/capabilities.schema.json): Machine-readable registry for skills, playbooks, principles, lenses, roles, references, tools, hooks, adapters, and integrations.
- [eval-result.schema.json](../schemas/eval-result.schema.json): Eval record format enforcing literal `"unavailable"` for unmeasured numeric telemetry.

## Related Documentation

- [Architecture](architecture.md)
- [Host Compatibility](host-compatibility.md)
- [Release and Packaging](release-and-packaging.md)
