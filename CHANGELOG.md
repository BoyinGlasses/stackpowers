# Changelog

All notable changes to Stackpowers are documented in this file.

## [0.3.1] - 2026-12-12

Swarm scaling, orchestrator quota-saving, live observability, and pre-ship security hardening release building on the `v0.3.0` Pure-CLI Cross-Harness Swarm control plane.

### Added

- **Auto-Link Gitignored Worktree Dependencies ([tools/lib/evidence.mjs](tools/lib/evidence.mjs), [tools/lib/verifier-runner.mjs](tools/lib/verifier-runner.mjs), [tools/lib/swarm-runner.mjs](tools/lib/swarm-runner.mjs)):**
  - Automatically links untracked/gitignored dependency directories (`node_modules`, `.venv`, `venv`) from the main repository into external worker worktrees via Win32 junctions / POSIX directory symlinks (`0` extra disk space).
  - Shared `isAutoLinkedWorktreeDep` guard verifies exact `realpath` containment against `--git-common-dir` (excluding main-repo root and rejecting `??` arrow spoofing or untrusted symlinks) so commit-bound receipts and `T0` Scope Fence stay accurate.
- **Read-Only Codebase Scout Offload (`sp swarm explore` & `--explorer <spec>`):**
  - Offloads codebase exploration to any configured CLI harness (`opencode`, `codex`, `claude`, `agy`) inside an isolated detached git worktree without writable dep links, verifies zero mutations post-run (`EXPLORER_WRITE_VIOLATION`), and emits a bounded `<=2KB` `<untrusted_artifact>`-framed map to preserve high-tier orchestrator quota.
- **Staggered Launches & Adaptive `429` Concurrency Backoff (`sp swarm run`):**
  - Added launch staggering (`stagger_ms`, default `1000ms`, `--stagger-ms`) and adaptive concurrency halving + cooldown on `infra_failed`/`429` events (`ADAPTIVE_BACKOFF` ledger record) with automatic ramp-up on green slices.
- **`0`-Token Live Watchboard, Mid-Flight Steering & Structured Handoffs:**
  - `executeDispatch` writes throttled `0`-token progress telemetry to `.stackpowers/runs/live/<task>.json`; `sp swarm status --board` renders a compact roster table.
  - Added `sp swarm cancel --task <id>` (with ledger-verified open-dispatch PID checks blocking `pid <= 1` / spoofed live files) and `sp swarm steer --task <id> --note "<text>"` (aborting cleanly without tripping false `E03` premise loops).
  - Auto-extracts `## Handoff Notes` (`<=500` chars) into `WORKER_NOTE` records on `T0_GATE_PASS`; [tools/lib/context-compiler.mjs](tools/lib/context-compiler.mjs) injects parent `WORKER_NOTE` handoffs and `Orchestrator Steer` notes into downstream `<=4KB` briefs with `</untrusted_artifact>` tag neutralization.

### Fixed & Hardened

- Fixed positional `checkFreshness` invocation in reviewer pre-check (`execSwarmTask`) so stale/mismatched receipts fail closed before invoking reviewers (`E07_RECEIPT_INVALID`).
- Namespaced `--explorer` CLI overrides (`cli_explorer_*`) so sharing a harness/model with `--worker` never clobbers worker effort, agent, or sandbox settings.
- Hardened `killProcessTree` (`pid <= 1 || pid === process.pid`), disallowed `Bash` in `claude` read-only mode, expanded `sanitizeSecrets` (PEM keys, Slack tokens, JWTs) and `buildScrubbedChildEnv` (`GITHUB_TOKEN`, `GH_TOKEN`, `*_SECRET`), and added strict integer validation for CLI swarm flags in [bin/sp.mjs](bin/sp.mjs).

## [0.3.0] - 2026-12-12

Pure-CLI Cross-Harness Reasoning Orchestrator & Copycat-Swarm release. Introduces Hourglass reasoning orchestration across `opencode`, `codex`, `claude`, and `agy` CLI harnesses with zero background daemons, zero external npm dependencies, zero-config natural-language harness/model selection, isolated external git worktrees, `T0` pre-review gates, `0`-token stall/turn watchdogs, and independent read-only review.

### Added

- **Cross-Harness Pure-CLI Swarm (`sp swarm doctor|configure|prepare|exec|run|status|merge`):**
  - Supports both **Event-Driven Copycat `/swarm`** (`sp swarm exec --task <id> --role worker-owner|reviewer` for reactive background-task hosts like Antigravity) and **Headless `Promise.race`** (`sp swarm run --max-concurrency N` for any terminal, Claude Code, Codex CLI, or CI).
  - Pure-CLI dispatch drivers ([tools/lib/dispatch.mjs](tools/lib/dispatch.mjs)) for **`opencode`**, **`codex`**, **`claude`**, and **`agy`** (plus deterministic `mock`), with direct Windows executable unwrapping (`shell: false`, banning `cmd.exe /d /c`), process-tree teardown (`taskkill /T /F`), `stall_timeout_sec` / `max_turns` / `timeout_sec` watchdogs, retry-storm fast-fail, and automatic `fallback_model` recovery without ledger double-counting.
  - **Zero-Config Harness & Model Selection:** Shorthand actor specs `<harness>[:<model>][#<effort>][@<agent>]` via `--worker` / `--reviewer` flags across `sp swarm doctor|prepare|exec|run` and persistent `sp swarm configure --scope user|repo`, paired with natural-language routing in [skills/orchestrate-program/SKILL.md](skills/orchestrate-program/SKILL.md) and [playbooks/cross-harness-swarm.md](playbooks/cross-harness-swarm.md).
- **Concurrency-Safe Control Plane & External Worktree Isolation ([tools/lib/store-lock.mjs](tools/lib/store-lock.mjs), [tools/lib/swarm-runner.mjs](tools/lib/swarm-runner.mjs)):**
  - Cross-platform file locking (`{pid, nonce}` stale-lock recovery), atomic JSON RMW with monotonic `graph_revision`, crash-tail-safe NDJSON append with sequence numbers, and secret redaction.
  - External worktrees under `<tmpdir>/sp-worktrees/<repo-hash>/<task-id>` keeping the main repo `git status` clean (`E07`), `T0` Scope Fence rejecting dirty trees, symlinks (`120000`), and `.stackpowers/**` tampering, `E03` premise-breaker routing via `gate.mjs:checkPremiseLoop`, and `shipStack`-gated topological `--no-ff` merging with `postMergeAudit`.
- **Trust-First Layered Profiles, Schemas & Ledger Accounting:**
  - Added [schemas/profiles.schema.json](schemas/profiles.schema.json), [schemas/dispatch-record.schema.json](schemas/dispatch-record.schema.json), [templates/profile-opencode-codex.json](templates/profile-opencode-codex.json), and [templates/profile-single-host.json](templates/profile-single-host.json). User `~/.stackpowers/profiles.json` `security_ceilings` always dominate untrusted repo configs.
  - Added `--ledger` support to `sp budget report` (1-row-per-invocation physical cost accounting, honest `"unavailable"` + `observed_partial_cost_usd` + `missing_cost_actors[]`) and `sp context compile` (wrapped in `<untrusted_artifact>`).

### Hardened

- **Linked-Worktree Hook & Control-Plane Resolution (`hooks/gate-hook.mjs`, [tools/lib/task-graph.mjs](tools/lib/task-graph.mjs), [tools/lib/verifier-runner.mjs](tools/lib/verifier-runner.mjs), [tools/lib/diff-core.mjs](tools/lib/diff-core.mjs)):**
  - `gate-hook.mjs` resolves git `commondir` in linked worktrees, enforces `orchestrator-no-worker-code` (`E09`), and inspects `verify_cmd`.
  - Added shell-free `verify_spec: { command, args[] }` in `verifier-runner.mjs`, Win32 case-folded `pathMatchesAllowed` in `diff-core.mjs`, and 3-state `dispatch_capabilities` (`absent | binary-only | live-smoke-verified`) in [tools/lib/trigger-lint.mjs](tools/lib/trigger-lint.mjs).

## [0.2.1] - 2026-12-09

Targeted stabilization release fixing live Antigravity hook lifecycle behavior, multi-wave DAG orchestration and post-merge integration flows, checkpoint `blocked` handling, and Unity/YAML metadata scope analysis.

### Fixed

- **Antigravity `PreToolUse` / `Stop` Protojson & Lifecycle Hooks (`hooks/gate-hook.mjs`, `hooks.json`):**
  - Emit explicit `{"decision":"allow"}` protojson responses across all Antigravity hook allow paths and add an allow fallback in root `hooks.json`.
  - Honor Antigravity `continuationActive`, subagent turns, and non-completion stop reasons without false-blocking active turns.
- **Local Commit, Multi-Wave DAG Merge & Evidence Receipt Discovery (`hooks/gate-hook.mjs`):**
  - Removed the dirty-tree `git commit` gate deadlock that prevented staging/committing verified work.
  - Allowed local `git merge` of verified DAG wave task nodes and `Stop` at verified multi-wave DAG wave boundaries.
  - Expanded receipt discovery to recognize `evidence*.json` receipts and `task-graph.json` `evidence_ref` entries alongside `receipt.json`.
- **`blocked` Checkpoint Stage & Multi-Wave `task-graph` / `integration` Flows (`schemas/`, `tools/lib/checkpoint.mjs`, `tools/lib/task-graph.mjs`, `tools/lib/integration.mjs`, `bin/sp.mjs`):**
  - Added `blocked` to `schemas/checkpoint.schema.json` and `VALID_CHECKPOINT_STAGES`, normalizing stage casing on `sp checkpoint save`, auto-loading default contract/repo in checkpoint commands, and ignoring canonical untracked `.stackpowers/` state on `sp checkpoint reconcile`.
  - Added `integration_branch` (`schemas/task-graph.schema.json`) and `require_ci` (`schemas/contract.schema.json`) support, honoring `graph.integration_branch` and post-merge ancestry/transitions across `sp integration check`, `sp integration ship-stack`, `sp task transition`, and `sp graph reconcile`.
  - Lifted the `implement-and-verify` endpoint cap when `allow_merge` is set, recovered deleted merged branches on `MERGE_READY` with non-first-parent merge proof, inferred git repo root & unwrapped `.stackpowers` paths automatically, and prioritized `E27` invalidation guards over missing `contract_ref`.
- **Unity / YAML Metadata Scope Analysis & `.stackpowers/*` State Paths (`tools/lib/diff-core.mjs`, `tools/lib/scope-diff.mjs`):**
  - Synced `isExemptStatePath` with canonical `.stackpowers/` state and data files so workflow artifacts do not trigger scope drift.
  - Skipped declared-identifier extraction on non-code asset/metadata files (such as Unity `.meta`, `.prefab`, `.asset`, `.unity`, and YAML files), expanded generic prose non-goal stopwords with flag-delimiter trimming, and improved polyglot modified class/function declaration extraction.
- **Regression Coverage (`tests/m6-v021-hooks-regressions.test.mjs`, `tests/m6-v021-dag-regressions.test.mjs`, `tests/m6-v021-diff-regressions.test.mjs`):**
  - Added 13 targeted regression tests across hooks, multi-wave DAG/checkpoint orchestration, and Unity metadata/state-path scope analysis.

## [0.2.0] - 2026-12-08

Control-hierarchy, polyglot verification, and zero-ceremony operational hardening release inspired by `poteto/pstack` and Lauren Tan's engineering leverage hierarchy (`Architecture & Harness > Deterministic Tools > Prose`), cutting >20,000 lines of brittle static JS pseudo-parsers while expanding polyglot runtime enforcement across all 10 v0.2 pillars.

### Added & Improved

- **Pillar 1 — Opt-in `PreToolUse` & `Stop` Lifecycle Gate Hooks (`hooks/gate-hook.mjs`):**
  - Exits in `<10ms` (`{}`) with zero friction when no `.stackpowers/contract.json` is active (`direct` mode).
  - Hard-blocks (`SP_GATE_HOOK_MODE=warn` / `contract.gate_hook_mode: "warn"` to downgrade) unauthorized writes on read-only endpoints (`E15`), unauthorized merges (`E13`), stale/dirty `git commit`/`git push`/`gh pr merge` (`E07`), and unverified task stops while allowing transparent `BLOCKED` stops (`E10`).
- **Pillar 2 — `<1,500 LOC` `diff-core.mjs` & Route-Aware Polyglot `sp verify fault-probe`:**
  - Replaced 22,362 lines of duplicated JS constant-folding pseudo-parsers in [tools/lib/gate.mjs](tools/lib/gate.mjs) and [tools/lib/scope-diff.mjs](tools/lib/scope-diff.mjs) with [tools/lib/diff-core.mjs](tools/lib/diff-core.mjs) (`<1,500 LOC`, 0-dep) covering unified diffs, path containment, consumer arity blast radius, and polyglot (JS/TS, Python, Go, Rust) test/guard weakening signals.
  - Added [tools/lib/fault-probe.mjs](tools/lib/fault-probe.mjs) (`sp verify fault-probe`) supporting `--mode base-red` (rejecting syntax/import crashes via `E05_INVALID_RED_CRASH`), `--mode negative-control` (`--unauthorized-probe`), and `--mode hunk-revert` (`E20_UNPROVEN_GUARD`).
- **Pillar 3 — Universal Polyglot 5-Phase `verifier-runner` & `cli-for-agents` (`bin/sp.mjs`):**
  - [tools/lib/verifier-runner.mjs](tools/lib/verifier-runner.mjs) now executes `node`, `python`, `go`, `cargo`, `pwsh`, `sh`, and `exec` drivers (`shell: false`) across `--doctor` (`E10` `BLOCKED`), positive run, negative control, `--cleanup`, and Post-Cleanup Artifact Survival checks (`E31`), plus `sp verify check-drift`.
  - Implemented genuine non-mutating `--dry-run`, layered `--help` (`Exit codes` + `Examples:`), and actionable flag hints across [bin/sp.mjs](bin/sp.mjs).
- **Pillar 4 — Repository Gardening (`sp garden audit`), `Comment Sicko` & `/unslop`:**
  - Added [tools/lib/garden.mjs](tools/lib/garden.mjs) (`sp garden audit`) for read-only contagion scanning, git fault clustering, and `AGENTS.md`/`CLAUDE.md` rule-to-enforcer gap analysis (`E29`).
- **Pillar 5 — 8 Crisp Leaf Principles, `Caller-First 2-Shape`, `Arena Base + Graft` & `figure-it-out`:**
  - Added 8 concise leaf principles in `principles/` (`redesign-from-first-principles.md`, `boundary-discipline.md`, `type-system-discipline.md`, `separate-before-serializing.md`, `idempotent-operations.md`, `migrate-and-delete.md`, `minimize-reader-load.md`, `reversible-autonomy.md`) with Decision-Delta Citation, plus [playbooks/figure-it-out.md](playbooks/figure-it-out.md) and [playbooks/bot-review-triage.md](playbooks/bot-review-triage.md).
- **Pillar 6 — `<15ms` `sp contract init`, `reframe`/`sharpen` & Honest Git Archaeology (`recall --git`):**
  - Added [tools/lib/contract-init.mjs](tools/lib/contract-init.mjs) (`sp contract init`) and hoisted `routePreflight` regex caches with `O(1)` negation pre-guards.
  - Added `sp context recall --git` in [tools/lib/context-compiler.mjs](tools/lib/context-compiler.mjs) separating `[record]`, `[inference]`, and `[unrecorded]`.
- **Pillar 7 — `Double-Repro`, Execution-Backed Review, 5-Rung `blast-radius` & 7-Gate `sp perf vet`:**
  - Added [tools/lib/perf-vet.mjs](tools/lib/perf-vet.mjs) (`sp perf vet`) enforcing `/benchmark-checklist` (`>=5` interleaved `A-B-A-B` rounds, `work_counter > 0`, Amdahl ceiling, `INCONCLUSIVE` exit `2` variance check) and `hillclimb` `kept`+`reverted` ledgers.
- **Pillar 8 — Live `gh` PR Probe, Smart Rebase, Andon `sp graph hold`, `sp ketchup` & Static `hosts/cursor`:**
  - Extended [tools/lib/integration.mjs](tools/lib/integration.mjs) (`--pr`, `--smart-rebase`, `--rebase-count`), [tools/lib/task-graph.mjs](tools/lib/task-graph.mjs) (`sp graph hold`, `.stackpowers/runs/decisions.tsv`, physical side-effect liveness), [tools/lib/ketchup.mjs](tools/lib/ketchup.mjs) (`<100-word` brief with **One-Way Doors**), and [tools/package-release.mjs](tools/package-release.mjs) (`hosts/cursor` staged as `unverified-live` per `E10`).
- **Pillar 9 — Blinded `live-host-runner` & `/no-prose` Ablation (`sp eval ablate-prose`):**
  - Removed observer-effect cues from `evals/live-host-runner.mjs`, added raw-stream `extractOpenedFiles` Intention-to-Treat auditing, and added [tools/lib/prose-ablation.mjs](tools/lib/prose-ablation.mjs).
- **Pillar 10 — `sp verify statechart-check` Proof-to-Mermaid Preservation:**
  - Added [tools/lib/statechart-check.mjs](tools/lib/statechart-check.mjs) compiling JSON/TLA+/Lean 4 state models to domain Mermaid diagrams and returning `exit 2` (`PRESERVATION_VIOLATION`) if invariant violations, deadlocks, or `sorry`/`admit`/`axiom` holes are hidden.

## [0.1.0] - 2026-12-05

Initial public release of **Stackpowers**, an adaptive, verification-first agentic engineering plugin framework built on Node.js (`>=20`) ESM with zero external runtime dependencies (`package.json` `0.1.0`, MIT [LICENSE](LICENSE)).

### Added

- **Foundation, Bootstrap & Verification Harness (`M1`):**
  - Adaptive entrypoint [skills/using-stackpowers/SKILL.md](skills/using-stackpowers/SKILL.md) with 10-step router, 11 adaptive routes, and 5 progressive rigor modes (`direct` through `product-engineering`).
  - Cross-host manifests and Windows-safe `node` session-start hooks (`plugin.json`, `hooks.json`, `rules/stackpowers.md`, `.claude-plugin/`, `hooks/`, `.codex-plugin/`, `.agents/plugins/`, `.opencode/`, `index.js`).
  - JSON schemas (`schemas/`) and templates (`templates/`) for contracts, 14-field evidence receipts, 10-field checkpoints, task graphs, capability registry entries, and eval results.
  - Core CLI commands in [bin/sp.mjs](bin/sp.mjs): `sp validate`, `sp route-preflight`, `sp evidence`, and `sp gate`.
  - Upstream provenance and per-capability matrix in [UPSTREAM.md](UPSTREAM.md).

- **Engineering Core (`M2`):**
  - Core responsibility skills: [frame-task](skills/frame-task/SKILL.md), [design-architecture](skills/design-architecture/SKILL.md), [design-verification](skills/design-verification/SKILL.md), [execute-work](skills/execute-work/SKILL.md), and [review-work](skills/review-work/SKILL.md).
  - Canonical engineering library: `playbooks/`, 12 engineering `principles/` plus [policies.md](principles/policies.md), 9 review `lenses/`, and 7 logical `roles/`.
  - Deterministic diff scope audit (`sp scope review`) and verifier execution (`sp verify run`).

- **Context, Budget Routing & Host Adapters (`M3`):**
  - 10-field checkpoint persistence & git reconciliation (`sp checkpoint save|load|reconcile`), bounded brief compilation & selective recall (`sp context compile|recall`), and `T0`–`T4` budget routing (`sp budget route|report`) with literal `"unavailable"` telemetry honesty.
  - Honest cross-host compatibility matrix ([adapters/MATRIX.md](adapters/MATRIX.md)) and per-host adapter guides (`adapters/`).

- **Multi-Task Orchestration & Shipping Integration (`M4`):**
  - Core skills [orchestrate-program](skills/orchestrate-program/SKILL.md) and [finish-work](skills/finish-work/SKILL.md) with orchestration and PR-shipping playbooks.
  - 10-state dependency DAG engine (`sp task`, `sp graph`), branch ownership locks, wait-vs-stall detection, downstream invalidation, and PR/stack integration gates (`sp integration check|babysit|ship-stack|audit`).
  - Seven optional integration guides (`integrations/`).

- **Continuous Improvement, Evals, Docs & Release Packaging (`M5`):**
  - Ninth core responsibility [skills/improve-workflow/SKILL.md](skills/improve-workflow/SKILL.md) covering `correct`, `automate`, `write-skill`, `evaluate-skill`, `evaluate-agents`, `optimize-workflow`, `reflect`, and `hillclimb`, paired with [evaluate-workflow.md](playbooks/evaluate-workflow.md) and [route-workflow-eval.md](playbooks/route-workflow-eval.md).
  - Deterministic `E01`–`E32` evaluation engine (`sp eval list|run|baseline`), guardrail baseline comparison, and live host session transcripts (`evals/`).
  - Deterministic release packager (`tools/package-release.mjs`) emitting `unified/` plus clean per-host bundles (`claude`, `agy`, `codex`, `opencode`), `SHA256SUMS.txt`, and `release-manifest.json`.
  - Documentation suite: [Architecture](docs/architecture.md), [CLI Reference](docs/cli-reference.md), [Host Compatibility](docs/host-compatibility.md), and [Release and Packaging](docs/release-and-packaging.md).

### Host Support Status (`0.1.0`)

- **Live-tested:** Antigravity (`agy`) and Codex CLI (`codex`).
- **Manifest-and-hook-validated:** Claude Code (`claude` `2.1.325` — `claude plugin validate --profile directory --strict --json .` exits `0` with `0` errors / `0` warnings and `hooks/session-start.mjs` emits `hookSpecificOutput`-only payload; live LLM turn in `evals/transcripts/claude-session.json` recorded `verdict: "BLOCKED"` due to `401 authentication_failed`, following `BLOCKED != PASS`).
- **Static-packaged (`unverified-live`):** OpenCode (`opencode` CLI absent in local test environment).
- **Unsupported / unverified:** Cursor (`cursor` binary and plugin manifest not present).
