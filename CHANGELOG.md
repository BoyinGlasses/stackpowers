# Changelog

All notable changes to Stackpowers are documented in this file.

## [1.0.2] - 2026-12-25

Verifier runner ergonomics, multi-line structural assertion parsing, `frame-task` flag alignment, and decomposition of the final five `>1,000`-LOC internal modules.

### Verifier DX & diff accuracy

- **Expanded safe test runners (CLI & MCP):** Extended `parseSafeCommandForm` and `resolveContractDriverOptions` to support bare/directory/multi-file `node --test`, `pnpm test`/`pnpm t`/`pnpm run test*`, `yarn test`/`yarn run test*`, `bun test`, `deno test`, `npx [--no-install] jest`/`jest`, `npx [--no-install] playwright test`/`playwright test`, and `uv run pytest`, while continuing to block inline eval/preload flags and shell metacharacters. Updated `verifierMismatches` in `tools/lib/evidence.mjs` for clean suite freshness binding.
- **Multi-line structural assertion bonus:** Updated `detectSurfaceWeakening` in `tools/lib/diff/surface.mjs` to evaluate `getStructuralAssertionBonuses` over the full multi-line added block (`strippedAdded.text`), preventing false-positive `REMOVED_ASSERTIONS` on Prettier-formatted multi-line `assert.deepStrictEqual` and `expect(...).toEqual` calls.
- **`frame-task` skill alignment:** Updated `skills/frame-task/SKILL.md` (`46` lines, within the `<=75`-line `always_loaded` budget) to document `--route`, `--endpoint`, `--allow-paths`, `--denied-paths`, `--driver`, `--rigor`, and `--save-readonly` on `sp contract init` and clarify that `sp contract revise` / `sp contract close` are human out-of-band terminal commands.

### Final 5-monolith decomposition (zero import cycles)

- Split `tools/lib/verifier-runner.mjs` -> `tools/lib/verifier/*.mjs` (7 submodules, barrel 21 LOC), `tools/lib/mcp-server.mjs` -> `tools/lib/mcp/*.mjs` (5 submodules, barrel 4 LOC), `tools/lib/fault-probe.mjs` -> `tools/lib/fault-probe/*.mjs` (4 submodules, barrel 8 LOC), `tools/lib/contract-init.mjs` -> `tools/lib/contract/*.mjs` (4 submodules, barrel 4 LOC), and `tools/lib/manifest-validator.mjs` -> `tools/lib/manifest/*.mjs` (5 submodules, barrel 2 LOC). Every refactored file is `<=600` LOC with `0` import cycles across `bin/`, `tools/lib/`, and `hooks/`.

### Rollback

- Rollback target: `v1.0.1` (`85c87133933653376af06c08ad7e42d322b542db`).

## [1.0.1] - 2026-12-25

Security and trust-core hardening release closing 29 red-team bypasses and synchronizing MCP and cross-host hook enforcement.

### Trust-core & hook security

- **Receipt forgery & Stop hardening (`E31`, `E33`):** Blocked agent `PreToolUse` calls to `sp evidence create` and `sp contract close` across direct `sp`, `node --conditions ... bin/sp.mjs`, `bun`, `deno`, `npx`, `npm exec`, `pnpm dlx`, `bunx`, inline `createReceipt`/`closeContract`, and positional PowerShell invocations; stripped the `--force` override hint from `closeContract()`. Bound `Stop` `BLOCKED` receipts and `stage: "blocked"` checkpoints to the declared `contract.verification.driver`.
- **Output confinement (`E33`, `E09`):** Confined `verify run --out`, `checkpoint save --file`/`--md`, and MCP `sp_verify_run`/`sp_checkpoint_save` outputs strictly inside `.stackpowers/`, refusing `.stackpowers/contract.json`, default sensitive paths, and out-of-scope files in both hooks and runtime modules.
- **Read-Only & secret search guards (`E15`, `E33`):** Marked package-manager mutating commands (`npm install`, `pnpm add`, `yarn add`, `bun add`, `pip install`, `cargo add`, `go get`, `uv add`) as mutating under Read-Only contracts; blocked wildcard dotfile/secret globs (`.e*`, `.*`, `*.p*`, `*.k*`, `*id_rsa*`, `*id_ed25519*`) and unfiltered `rg -uu`/`rg --hidden`/`grep -r` over unallowed `.env`/secret files.
- **Claude hook SemVer floor:** Added minimum SemVer floor (`1.0.1`) and fail-closed active-contract protection to `hooks/hooks.json`.

### MCP, OpenCode & approval routing

- **MCP polyglot driver parity:** Unified `sp_verify_run` in `tools/lib/mcp-server.mjs` with the shared polyglot contract driver resolver (`npm test`, `pytest`, `vitest`, `cargo test`, `go test`) from `tools/lib/verifier-runner.mjs`.
- **MCP & OpenCode classification:** Normalized `camelCase` and `kebab-case` MCP tool names before classification, added `sp_ketchup` and `sp_checkpoint_reconcile` to Read-Only MCP allowlists, added OpenCode `list` to read tools, and classified OpenCode non-prefixed `<client>_<tool>` MCP names.
- **Approval detection (`E13`):** Expanded `awaitsApproval` in `tools/lib/trigger/decision.mjs` for Vietnamese honorific/role phrases (`"anh lead duyệt"`, `"chị PM xác nhận"`, `"sếp Huy đồng ý"`), English gerunds (`"after getting LGTM from Alice"`), and `"unless <subject> objects/blocks"` clauses.
- **Regression suite:** Added `tests/m-v101-redteam-hardening.test.mjs` covering all 29 security and cross-host vectors.

### Rollback

- Rollback target: `v1.0.0` (`ab552a42d66d408ae51a7e14ee62b95ffd0987ca`).

## [1.0.0] - 2026-12-25

General availability release consolidating Waves 1–4 (`1.0.0-rc.1` through `1.0.0`) with manifest/hook alignment and deterministic multi-repo qualification.

### Summary of Waves 1–4

- **Freeze & release pipeline (`rc.1`):** Added `docs/stability-and-semver.md`, `package.json` `exports` map, API freeze tests, honest host status relabeling, and `.github/workflows/release.yml`.
- **Hook security & approval hardening (`rc.2`):** Blocked `sp contract revise` (`E33`), inline/CLI writes under read-only contracts (`E15`), out-of-scope shell refs (`E09`), REST/GraphQL/MCP merges (`E13`), nested secret reads (`E33`), compound conditional approvals, and stale plugin hijacking via `STACKPOWERS_PLUGIN_ROOT` + SemVer checks.
- **Contract & verifier DX (`rc.3`):** Added structured `sp contract init` flags, Vietnamese routing verbs, `sp contract close`, root/TDD path inference, safe polyglot drivers, `artifact.tree_sha`, and structural weakening detection.
- **Intelligence, decomposition & test perf (`rc.4`):** Introduced two-tier prose budgets, deeper on-demand playbooks, executable statechart invariants, 5-monolith split (0 cycles), and cached git fixtures (`2.45x` faster Windows `npm test`).

### `WP-100-04` qualification (2026-12-25, base `1e39243e7ae2`)

- **Executed deterministic soak:** `mini-app-csv` and `mini-app-search` temp clones passed `contract init`, red-TDD check, 36/36 `agy`/`claude`/`codex` `PreToolUse` (`E33`/`E09`/allow) and `Stop` checks, `verify run` (`git-commit` + `tree_sha`), `gate evaluate`, `pr-packet`, `ci-gate` (`*.receipt.json`), and `contract close` (`active: false`).
- **Validators:** `claude plugin validate --profile directory --strict --json .` passed (0 findings); `package-release.mjs --version 1.0.0 --verify-hosts` passed all 5 staged bundles (`claude`/`agy` strict 0 findings; repo-root `agy --strict` exits 1 with 1 expected co-hosted `hooks/hooks.json` warning).
- **Unverified / `BLOCKED` (`E10`):** Paid live-LLM sessions (`codex`, `agy`, `claude`, `opencode`) remain `unverified-live` / `BLOCKED` (`live_host_paid_spend_not_authorized`); telemetry stays literal `"unavailable"`. Note: `ci-gate --receipts <dir>` scans `*.receipt.json` only.

### Rollback

- Rollback target: `v1.0.0-rc.4` (`1e39243e7ae2547d8dab5e392b8e4258bf547203`).

## [1.0.0-rc.4] - 2026-12-25

Two-tier prose budgets, deeper playbook matrices, executable statechart invariants, five-monolith decomposition, and Windows test performance release candidate.

### Two-tier prose budget, cognitive depth, and executable statecharts

- Upgraded `tools/lib/prose-ablation.mjs` to a two-tier prose budget: `always_loaded` (`rules/**`, `skills/*/SKILL.md`) keeps `<=75` lines / `<=1200` est tokens / `<=4800` bytes / `<=300` max line length; `on_demand` (`playbooks/**`, `skills/*/references/**`, `principles/**`, `lenses/**`, `roles/**`, `integrations/**`) allows `<=160` lines / `<=2600` est tokens / `<=10400` bytes / `<=300` max line length. Preserved frozen `thresholds` and added `tier_thresholds` + per-candidate `tier`.
- Updated 10 existing on-demand playbooks and references in place (`+93` lines, `+3,105` gzipped bytes) with Anti-Rationalization tables (`test-driven-development`, `systematic-debugging`, `route-pr-finishing`, `rigor-modes`), Socratic Fast-Exit vs Deep-Probe framing (`route-feature`, `adaptive-router`), 2-Stage Subagent Review (`route-review-only`, `bot-review-triage`), `arena` Base+Graft matrix (`compare-solutions`), and phased migration decision table (`figure-it-out`).
- Extended `tools/lib/statechart-check.mjs` (555 LOC, zero `eval`) with multi-initial reachability (`unreachable_states`), `deadlock_states`, `nondeterministic_guards`, `forbidden_transition_violations`, and declarative `traces[]` replay (`trace_results`, `trace_violations`).

### Monolith decomposition (zero import cycles)

- Split `bin/sp.mjs` into `tools/lib/cli/*.mjs` (6 modules, facade 69 LOC), `tools/lib/eval-runner.mjs` into `tools/lib/eval/*.mjs` (4 modules, facade 285 LOC), `tools/lib/checkpoint.mjs` into `tools/lib/checkpoint/*.mjs` (4 modules, facade 8 LOC), `tools/lib/diff-core.mjs` into `tools/lib/diff/*.mjs` (4 modules reusing `weakening.mjs`, facade 55 LOC), and `tools/lib/trigger-lint.mjs` into `tools/lib/trigger/*.mjs` (3 modules, facade 6 LOC). All 25 files are `<=560` LOC with 0 import cycles across `bin/`, `tools/lib/`, and `hooks/`.

### Test suite performance

- Added `tests/_git-fixture-cache.mjs` (cached template git repo cloned via `fs.cpSync`, reducing warm fixture setup from ~2.3s to ~13ms) and adopted it across `tests/e2e/_helpers.mjs` and 23 git-heavy test files.
- Updated `tools/run-ci-tests.mjs` and `package.json` scripts to use safe bounded concurrency (`SP_TEST_CONCURRENCY`, default `min(4, max(2, floor(cpus/2)))`) with heavy-first ordering and full Node 20/22 compatibility.
- Full Windows `npm test` (1,091 tests, 0 flakes across 2 consecutive runs) improved `2.45x` from ~20 min to `643.55s` (default concurrency=4) / `489.82s` (`SP_TEST_CONCURRENCY=8`). Reaching `<180s` on Windows remains bounded by real `git.exe` and `node.exe` subprocess spawns in `tools/lib/*` inside sequential integration files (`m-v037-merge-recovery.test.mjs` ~173s, `m-v037-dependency-inputs.test.mjs` ~132s).

### Rollback

- Rollback target: `v1.0.0-rc.3` (`846ba2179b1e4201b0e9f43852e7ca59ce25c976`).

## [1.0.0-rc.3] - 2026-12-25

Contract DX, multilingual routing, polyglot verifier ergonomics, and assertion-weakening precision release candidate.

### Contract CLI, Vietnamese routing, and path inference

- Added explicit structured flags (`--route`, `--endpoint`, `--allow-paths`, `--denied-paths`, `--driver`, `--rigor`, `--save-readonly`) to `sp contract init` while preserving authority-ceiling checks (`awaitsApproval`, read-only prohibitions, and contradictory instructions).
- Broadened Vietnamese/Vietlish action verbs in `tools/lib/trigger-lint.mjs` while preserving all read-only and prohibition safeguards.
- Enforced `exitCode: 2` when `sp contract init` runs without `--dry-run` while an active contract already exists (preventing stale-contract reuse), enabled persisting explicit read-only contracts (`--save-readonly` or explicit read-only `--endpoint`), and added `sp contract close` (`--repo`, `--contract`, `--reason`, `--archive`, `--force`).
- Updated `inferAllowedPaths` to recognize root-level code/config filenames (such as `server.mjs` and `client.mjs`) and automatically append TDD test globs (`tests/**`, `test/**`, `**/*.test.*`, `**/*.spec.*`) on product coding routes when inferred from the prompt.

### Verifier inference, polyglot drivers, and freshness

- Inferred git repo root in `tools/lib/verifier-runner.mjs` when `--repo` is omitted so clean git repositories record `git-commit` receipts instead of `working-tree`.
- Supported safe shell-free command-form polyglot drivers (`node --test`, `npm test`, `npx vitest`, `vitest`, `pytest`, `python -m pytest`, `cargo test`, `go test`) via both `--driver` and `contract.verification.driver`, rejecting shell metacharacters and returning `BLOCKED` (`E10_RUNTIME_UNAVAILABLE`) when runtimes are absent.
- Recorded optional `artifact.tree_sha` on `git-commit` receipts and enabled clean `HEAD^{tree}` equivalence when opted in via `contract.verification.tree_equivalence: true` (preserving strict commit-SHA checks by default).
- Updated `PreToolUse` and `Stop` hook receipt hints to include `--repo .` and `--driver` when configured.

### Weakening detection and documentation sync

- Upgraded `detectSurfaceWeakening` in `tools/lib/diff-core.mjs` to weight structural equality assertions (`deepStrictEqual`, `deepEqual`, `toEqual`, `toStrictEqual`, `toMatchObject`) by literal entry count and catch `SEMANTIC_ASSERTION_DOWNGRADE` replacements (e.g., `strictEqual` downgraded to `typeof`/`toBeDefined`/`toBeTruthy`).
- Synced `README.md` stdio MCP catalog description to the 9 deterministic `T0` tools (6 core + 3 experimental).

### Rollback

- Rollback target: `v1.0.0-rc.2` (`7bcfba9c79e70e2ba6a7ff934458e2bd0c22f7ff`).

## [1.0.0-rc.2] - 2026-12-25

Trust-core hook hardening release candidate: closes all seven audited `PreToolUse` guardrail, approval-parsing, and plugin-root hijacking gaps.

### `PreToolUse` guardrails and shell analysis

- Blocked all `sp contract revise` invocations (direct, via Node/Bun/Deno, or wrapped) inside agent `PreToolUse` checks regardless of `--approved-by` (`E33`); contract privilege revisions remain available out-of-band in human interactive terminals.
- Treated inline runtime writes (`node -e`, `python3 -c`, `perl`, `deno`, `bun`, PowerShell writers) and CLI file-output flags (`curl -o/-O`, `wget`, `tar -x`, `unzip`, `tee`) as mutating operations under read-only contracts (`E15`).
- Routed mutating and destructive `shell.fileRefs` through `E09` orchestrator-no-worker-code and `allowed_paths`/`denied_paths` scope checks while skipping pure git branch/ref tokens so `git checkout` and `git reset` keep working.
- Detected REST/GraphQL forge merge calls (`gh api`, `glab api`, `curl`, `wget`, `xh`, `http`, `invoke-restmethod`, `invoke-webrequest`) as `kind: 'merge'` (`E13`) and classified third-party MCP merge, write, and non-read-only tools across Claude, Antigravity, and Codex.

### Secret-read fencing, approval parsing, and plugin root resolution

- Expanded `PreToolUse` matchers in `hooks/hooks.json`, `hooks.json`, and `hooks/codex-hooks.json` to cover file read/search tools and general `mcp__*`/`mcp_*` calls, paired with deep nested-argument path extraction (`paths[]`, `outlines[]`, `slices[].path`, `lineRanges[]`, `queries[]`, `files[]`, `glob`/`include`/`pattern`) in `hooks/lib/path-policy.mjs` (`E33`).
- Updated `awaitsApproval` in `tools/lib/trigger-lint.mjs` to inspect coordinated sub-clauses inside conditional tails (English and Vietnamese) so compound deferred approvals never produce an immediate `allow_merge: true` grant.
- Prepended `STACKPOWERS_PLUGIN_ROOT` and added minimum-version SemVer checks in `hooks.json` and `hooks/codex-hooks.json` (verified dynamically by `tools/lib/manifest-validator.mjs`) so older global installs cannot hijack newer sessions.
- Added regression suites in `tests/m-v100-wave1-hooks-security.test.mjs`, `tests/m-v100-wave1-awaits-approval.test.mjs`, and `tests/m-v100-wave1-hook-root.test.mjs`.

### Rollback

- Rollback target: `v1.0.0-rc.1` (`23d3a5a61b56df6dd7c5a9d8208a00d1d46390b3`).

## [1.0.0-rc.1] - 2026-12-19

First `1.x` release candidate: frozen `1.x` stability and SemVer contract with `package.json` `exports` map, honest multi-host qualification audit, and tag-triggered draft release pipeline.

### Stability contract, `exports` map, and API freeze (`WP-100-01`)

- Added `docs/stability-and-semver.md` defining frozen `1.x` contracts (`bin/sp.mjs` core commands/exit codes/`--json` envelopes, `schemas/*.schema.json` required fields, host hook protocols, `package.json` `exports`, and 9-skill `SKILL.md` frontmatter) versus experimental surfaces (`sp swarm`, unsoaked MCP extensions, `opencode`/`cursor` live runtimes).
- Added explicit `exports` map to `package.json` (`.`, `./opencode`, `./schemas/*`, `./package.json`), updated `adapters/opencode/README.md`, and updated `tools/package-release.mjs` (`sanitizeHostPackageJson`) to prune `.` and `./opencode` from non-OpenCode/non-unified host bundles.
- Relaxed SemVer validation in `tools/archive-release.mjs` and profile parsing in `tests/m5-release.test.mjs` to support prerelease versions such as `1.0.0-rc.1`.
- Added `tests/m-v100-api-freeze.test.mjs` locking CLI exit codes `0`/`1`/`2`, `--json` top-level keys, schema required fields, and `exports` resolution (`ERR_PACKAGE_PATH_NOT_EXPORTED` on private `tools/lib/*` paths).

### Honest multi-host qualification audit (`WP-100-02`)

- Verified zero docs (`README.md`, `adapters/MATRIX.md`, `docs/host-compatibility.md`) falsely label any host `live-tested` without a fresh isolated transcript at the RC SHA.
- Updated `evals/transcripts/summary.json` to include `opencode` honestly alongside `codex`, `agy`, and `claude` with status `unverified-live`, verdict `BLOCKED`, and reason `live_host_paid_spend_and_auth_pending_rc_soak`.

### Automated release pipeline and planning sync (`WP-100-03`)

- Added `.github/workflows/release.yml` (tag push `v*.*.*` and `workflow_dispatch` with `dry_run: true` default) running `validate --strict`, `ablate-prose --strict`, `eval run --tier all`, `archive-release.mjs`, `sha256sum -c`, extracted unified bundle validation, `npm publish --dry-run`, and idempotent draft GitHub Release creation (`--prerelease` for prerelease versions).
- Updated `planning/README.md` and `planning/design.md` with shipped `0.3.12–0.6.0` commits and remaining `WP-100-04` GA soak gate.

### Unverified / BLOCKED

- Live LLM host sessions (`claude`, `agy`, `codex`, `opencode`), live LLM `sp swarm` runs, and the 18-session pilot (`evals/pilot-protocol.json`) remain `unrun` / `BLOCKED` pending explicit paid spend authorization and isolated host soak (`WP-100-04`).

### Rollback

- Rollback target: `v0.6.0` (`d2b9fe23085815d3bff579b921fd12cffb8503fd`).

## [0.6.0] - 2026-12-19

Five-monolith decomposition (`<=600` LOC per file, zero import cycles), per-worker runtime slot isolation, shared-config contention serialization with `code_inputs`, and honest OpenCode V2 parity probes.

### Monolith decomposition (`WP-600-01`)

- Split `hooks/gate-hook.mjs` into `hooks/lib/*.mjs`, `tools/lib/integration.mjs` into `tools/lib/integration/*.mjs`, `tools/lib/dispatch.mjs` into `tools/lib/dispatch/*.mjs`, `tools/lib/task-graph.mjs` into `tools/lib/graph/*.mjs`, and `tools/lib/swarm-runner.mjs` into `tools/lib/swarm/*.mjs` (45 files, all `<=600` LOC) while preserving existing exports via thin barrel facades.
- Updated `tools/package-release.mjs` to copy `hooks/lib` into Claude, AGY, Codex, and OpenCode host bundles.
- Updated `tools/lib/integration/{helpers,ship-stack}.mjs` to import graph helpers directly, removing the pre-existing `integration <-> task-graph` cycle (`sp garden audit`: `0` cycles).

### Per-worker runtime slot isolation (`WP-600-02`)

- Added `tools/lib/swarm/runtime-slots.mjs` allocating deterministic slots (`SP_WORKER_SLOT`, `SP_PORT_BASE = 18000 + slot*100`, `SP_TMPDIR`, `SP_TEST_DB_SUFFIX = _sp_slot_<n>`), injected via `extraEnv` into worker dispatch and verifiers, released on completion/cancel, and reclaimed for dead PIDs on `recoverSwarmTask` (`tests/m-v060-runtime-slots.test.mjs`).

### Shared-config contention fence and `code_inputs` (`WP-600-03`)

- Added `code_inputs` support to `schemas/task-graph.schema.json`, `tools/lib/graph/*`, `tools/lib/integration/*`, and `tools/lib/swarm/*`, recording verified `code_input_shas` in `base_inputs`.
- Added `DEFAULT_SHARED_CONFIG_GLOBS` and `findSharedConfigOverlap` to `tools/lib/swarm/scheduler.mjs` to serialize concurrent worker tasks touching overlapping shared-config files (`tests/m-v060-scheduler-code-inputs.test.mjs`).

### Honest local probes and OpenCode V2 parity (`WP-600-04`, `WP-600-05`)

- Recorded sanitized local harness binary probes and OpenCode V2 static/hook smoke verification (`PASS`) in `evals/records/swarm-live-v060.json`. Paid live LLM swarm and OpenCode model sessions remain explicitly `BLOCKED` (`paid_spend_not_authorized_for_live_model_sessions`).
- Noted in `adapters/opencode/README.md` that native OpenCode `Stop` hook binding is `unsupported` (`BLOCKED`).

### Rollback

- Rollback target: `v0.5.0` (`efa25a92d7ea18695f8bb83e204a8cfc8b9b059f`).

## [0.5.0] - 2026-12-19

Frozen 18-session pilot harness, strict prose budget enforcement in CI, PR proof packets and zero-dep CI gate, append-only trajectory ledger, optional project invariants, and compaction anchor (`PreCompact`).

### Pilot harness and runnable search fixture (`WP-500-01`)

- Added `fixtures/mini-app-search/` (zero-dep Node HTTP API + HTML/JS client covering seeded tenant queries, cross-tenant ACL isolation, empty-query guard, and reversed-latency stale-response race calibration).
- Froze `evals/pilot-protocol.json` (`3 conditions × 2 tasks × 3 replicates = 18` randomized sessions, `paid_spend_authorized: false`, status `unrun`) and added `tools/lib/pilot-harness.mjs` (seeded schedule, grader label sanitization, literal `"unavailable"` spend accounting; `tests/m-v050-pilot-search.test.mjs`).

### Strict prose budget enforcement (`WP-500-02`)

- Added `--strict` to `sp eval ablate-prose` (`tools/lib/prose-ablation.mjs`, `bin/sp.mjs`) and wired `node bin/sp.mjs eval ablate-prose --strict --json` into `.github/workflows/ci.yml`.
- Wrapped and tightened all 41 previously flagged markdown files across `rules/`, `skills/`, `playbooks/`, `principles/`, and `integrations/` to `0` candidates (`<=75` lines, `<=4800` bytes, `<=1200` tokens, `<=300` chars/line) while keeping 2-key `SKILL.md` frontmatter, links, and `E01`–`E33` controls intact (`tests/m-v050-prose-strict.test.mjs`).

### PR proof packet and zero-dep CI gate (`WP-500-03`)

- Added `tools/lib/pr-packet.mjs` (`sp pr-packet`, `sp ci-gate`) combining contract intent/non-goals, verification surfaces, changed-file blast radius, and gate/scope violations (`E07`, `E02`/`E09`), plus reusable `templates/ci-gate.yml` (`tests/m-v050-pr-packet-ci-gate.test.mjs`).

### Trajectory ledger (`WP-500-04`)

- Added `tools/lib/trace-ledger.mjs` (`sp trace summary`) writing append-only secret-redacted `.stackpowers/runs/<run>/trace.jsonl` (active only when `.stackpowers/runs/` exists, `"unavailable"` for unmeasured cost/tokens, allowlisted in `tools/lib/evidence.mjs`), instrumented across `verifier-runner.mjs`, `gate.mjs`, `mcp-server.mjs`, and `hooks/gate-hook.mjs` (`tests/m-v050-trace-ledger.test.mjs`).

### Optional project invariants (`WP-500-05`)

- Added `schemas/invariants.schema.json` and opt-in `.stackpowers/invariants.json` checks in `tools/lib/scope-diff.mjs` (`forbidden_packages`, `canonical_helpers` with 200-char regex length cap, `layer_boundaries`; zero-op when absent; `tests/m-v050-invariants.test.mjs`).

### Compaction resilience (`WP-500-06`)

- Added `packContextAnchor` (`sp context pack`, `<=500` tokens) in `tools/lib/context-compiler.mjs`, `hooks/pre-compact.mjs` (packaged in Claude and Antigravity bundles in `tools/package-release.mjs`), and `PreCompact` in `hooks/hooks.json` (`claude plugin validate .` passing; `tests/m-v050-context-pack.test.mjs`).
- Synced `docs/cli-reference.md` and `README.md` (`25` command groups, `173` capability entries). Rollback target: `v0.4.0`.

## [0.4.0] - 2026-12-19

Trust core hardening, multi-surface verification with content-addressed evidence blobs, universal host layer with 9-tool MCP parity, polyglot init and schema migration checks, live-host honesty reset, and 6-runner CI matrix with slimmed npm packaging.

### Trust core and anti-tamper (`E33`)

- Added `revision_history`, `allow_sensitive_paths`, and `base_sha` support to `schemas/contract.schema.json` with chained `prior_hash` (`sha256:<hex>`) tracking in `tools/lib/contract-init.mjs`.
- Enforced `E33` contract anti-tamper checks before `E15`/`E09` and default secret-path denial after `E09` in `hooks/gate-hook.mjs`, closing cross-cwd, backslash-escape, directory-wide `.stackpowers`, destructive `git` (`clean`, `apply`, `reset --hard`, `find -delete`), inline script (`cpSync`, `reviseContract`, `r+`, `rmtree`, `bun`/`deno`), self-approval (`SELF_APPROVER_RE`), bare-basename, `git show <ref>:`, and sensitive filename (`id_ed25519*`, `id_ecdsa*`, `id_dsa*`, `*.p12`, `*.pfx`, `.npmrc`, `.netrc`, `.env.example.prod`) bypasses (`tests/m-v040-anti-tamper.test.mjs`).
- Added scenario `E33` in `evals/scenarios.json` and `tools/lib/eval-runner.mjs`, synced `E01`–`E33` counts and schemas (`schemas/eval-result.schema.json`: `'not-run'` control enum and `exclusiveMinimum: 0` on `tokens_in`/`tokens_out`/`cost_usd`).

### Multi-surface verification and content-addressed evidence blobs

- Added `tools/lib/blob-store.mjs` with SHA-256 content-addressed storage, symlink rejection (`lstatSync`), content verification on reuse, and exclusive `0o600` temp writes, plus ReDoS bounding (`includes('://')` and `{1,20}` scheme limit) and empty-user URI redaction in `tools/lib/store-lock.mjs` (`tests/m-v040-blob-store.test.mjs`).
- Extended `schemas/evidence-receipt.schema.json` and `tools/lib/verifier-runner.mjs` with `surface_id`, `task_id`, `gate_change_approved_by`, `verifier.path`, `blob_path`, `blob_sha256`, and `failure_excerpt`; added `verify run --surface` and multi-surface `gate evaluate --receipts` with symlink rejection and sanitized JSON parse errors in `tools/lib/gate.mjs` (`tests/m-v040-multi-surface.test.mjs`).

### 9-tool MCP parity and managed `pre-push` git hooks

- Expanded `tools/lib/mcp-server.mjs` to 9 tools with annotations, `surface`/`receipts` wiring, `sp_checkpoint_save` (`E15`), `sp_checkpoint_reconcile`, and `sp_ketchup`, plus symlink rejection, sanitized JSON errors, `isPathInsideDir` path confinement in `sp_gate_evaluate`, and conflicting surface-argument rejection (`tests/m-v040-mcp-parity.test.mjs`).
- Added `tools/lib/git-hooks.mjs` with POSIX single-quoted CLI escaping, pinned embedded CLI path (no `STACKPOWERS_CLI` env override), no Windows `shell: true`, `lstatSync` symlink refusal, and multi-surface `--receipts` support (`tests/m-v040-git-hooks.test.mjs`).

### Polyglot init, schema migration checks, CLI polish, and live-host honesty

- Added `tools/lib/init-detect.mjs`, `tools/lib/migrate.mjs` (deriving known keys and required fields directly from `schemas/*.schema.json`), `sp init --detect`, `sp init --git-hooks`, `--force`, and `sp migrate --check` (`tests/m-v040-polyglot-init.test.mjs`).
- Fixed CLI `--flag=false`, `--help --json`, `garden audit --since`, `--repo`-relative `gate` paths, and `exitCode: 2` error handling; updated `COMMAND_EXAMPLES` and 29 playbook/integration docs from `node bin/sp.mjs` to `sp`; synced `docs/cli-reference.md` (22 command groups) and `README.md` (170 capability entries).
- Purged stale coached live-host transcripts under `evals/transcripts/` and reset `evals/transcripts/summary.json`, stripped coached hints in `tools/lib/live-host-runner.mjs` (`negative: 'not-run'`), and relabeled `README.md`, `adapters/MATRIX.md`, `adapters/{agy,codex,cursor}/README.md`, `docs/host-compatibility.md`, `evals/README.md`, and `UPSTREAM.md` to `manifest-and-hook-validated` / `unverified-live` (`tests/m-v040-live-host-honesty.test.mjs`).

### 6-runner CI matrix, security docs, and slimmed packaging

- Added `tools/run-ci-tests.mjs` (Node 20 `--test-name-pattern` fallback + `fileURLToPath` `isMain` guard, registered in `registry/capabilities.json`) and expanded `.github/workflows/ci.yml` to Node `[20, 22]` × `[ubuntu-latest, windows-latest, macos-latest]` plus `pack-smoke` (invoking `npm-cli.js` via `process.execPath` without `shell: true`).
- Added `SECURITY.md` and `CONTRIBUTING.md`, set `bin/sp.mjs` executable mode (`100755`), restricted `package.json` `"files"` to `"assets/icon.png"` (tarball ~503 KB, `<550 KB` budget), added `homepage`/`bugs`/`author` metadata, and pointed `README.md` banner to raw GitHub URL (`tests/m-v040-ci-packaging.test.mjs`). Rollback target: `v0.3.12`.

## [0.3.12] - 2026-12-19

Zero-bypass runtime hardening, `sp mcp` security fixes, CLI completeness, and parallel CI split superseding the unreleased `0.3.11` branch before shipping on `main`.

### Single authority, freshness, and diff engine

- Unified authority resolution onto `tools/lib/authority.mjs` across `tools/lib/diff-core.mjs`, `tools/lib/scope-diff.mjs`, and `tools/lib/gate.mjs`, and enforced `E15_READ_ONLY_WRITE` on committed, uncommitted, explicit, and unauthorized untracked `.stackpowers/` diffs under read-only contracts.
- Enforced clean-working-tree `E07_STALE_EVIDENCE` freshness checks for all non-working-tree artifact kinds, surfaced `E05`/`E09` diff findings alongside dirty-tree staleness, and narrowed untracked state ignores strictly to project-scoped `.stackpowers/**` paths (rejecting non-prefixed git-root files in subdirectory projects and arbitrary root/source `receipt.json`/`*.log` files).
- Defaulted `scope-diff` to `contract.base_sha` when it is a valid ancestor commit, checked `scope.denied_paths` ahead of `.stackpowers/` exemptions, restricted `.stackpowers/runs/` exemptions to data extensions, switched untracked diff traversal to `lstatSync` to skip symlinks, and added Windows backslash normalization plus CRLF/LF digest parity for verifier matching (`tests/m-v0312-authority-freshness.test.mjs`).

### Linked-worktree hooks, shell analyzer, and fail-closed bootstrappers

- Fixed linked-worktree gating in `hooks/gate-hook.mjs` so writes are scoped against the target worktree root and `PreToolUse` (`git push`/`merge`), `Stop`, and DAG wave-merge checks evaluate against the target worktree `HEAD` instead of an inherited main checkout (`tests/m-v0312-worktree-hook.test.mjs`).
- Added source and target key scope checks for `move_file`/`rename_file`/`delete_file`, and hardened the shell analyzer with option-value-aware `git` parsing, lone `&`/subshell/group/substitution splitting (guarding apostrophes inside double quotes), `env`/`sudo`/`exec`/`sh`/`bash`/`pwsh`/`cmd` wrapper unwrapping (including POSIX short clusters, `-O`, PowerShell prefixes, glued `cmd /q/c`, directory hops, single-quoted backslash redirects, and POSIX backslash subcommand escapes preserving Windows paths) backed by a paired benign/adversarial test matrix (`tests/m-v0312-shell-analyzer.test.mjs`).
- Hardened `hooks.json` (Antigravity) and `hooks/codex-hooks.json` (with lockstep `tools/lib/manifest-validator.mjs` validation) to verify `plugin.json` `name === "stackpowers"` and fail closed when an active contract exists, prioritized explicit CLI host flags (`--claude`, `--agy`, `--codex`) over colliding environment variables in `hooks/gate-hook.mjs` and `hooks/session-start.mjs`, and passed `--claude` in `hooks/hooks.json` (`tests/m-v032-host-hooks.test.mjs`, `tests/m-codex-hooks.test.mjs`).

### `sp mcp` server soundness and security

- Added linked-worktree contract root lookup, command-form verification driver support with a strict runtime flag allowlist (blocking `--import`, `--require`, `--loader`, `-pe`, `python -m`, `go run -exec`, and `data:`/`file:` URIs), fail-closed `E15` guards on `sp_init` and `sp_verify_run` (including explicit `contract_path`, missing authority/endpoint, and `out_path` repo confinement), `history_path`/`approved_by`/latest-receipt wiring in `sp_gate_evaluate`, and a 4 MiB pre-buffering stdin frame cap with clean header-overflow draining and huge `Content-Length` recovery (`tools/lib/mcp-server.mjs`, `tests/m-v0312-mcp-hardening.test.mjs`).

### Swarm, verifier, statechart, fault-probe, checkpoint, and ketchup fixes

- Matched structural ship blockers (`E05`, `E13`, `E09`, `SCHEMA_`, `OWNER_REQUIRED`) case-sensitively with word boundaries in `tools/lib/swarm-runner.mjs` so lowercase hex SHAs containing `e05`/`e13` in trunk-drift notes stay `MERGE_RECOVERY_UNCERTAIN` (`tests/m-v037-merge-recovery.test.mjs`).
- Normalized recorded verifier driver paths to POSIX `/`, aligned `--negative-control` receipts with gate freshness checks, added `node --test` command-form pre-arg script digest binding, included untracked product files (excluding `.stackpowers/` state) in `verify check-drift`, failed statechart soundness on reachable deadlocks, switched `buildProbeEnv` in `tools/lib/fault-probe.mjs` (used by `statechart-check.mjs` replay drivers) to a strict safe-env allowlist, filtered scope globs out of default `checkpoint` `files_to_read`, and resolved linked-worktree `HEAD`/receipts ahead of inherited contract roots in `tools/lib/ketchup.mjs` (`tests/m-v0312-verifier-tools.test.mjs`).

### CLI, documentation, and CI

- Added `sp --version`/`-v` (with `--json`) and `sp contract revise` (`--approved-by`, revision history, `--repo`-relative `--contract` resolution, strict boolean flag validation, `scope.forbidden_writes` tracking), documented missing `--help` flags and schemas (`bin/sp.mjs`, `docs/cli-reference.md`), aligned read-only deferred-work policy (`lenses/`, `roles/reviewer.md`, `skills/review-work/SKILL.md`), synced OpenCode compatibility docs (`docs/host-compatibility.md`, `adapters/opencode/README.md`) and pre-`v1.0.0` planning docs (`planning/`), raised default E2E spawn timeout to `30000ms` (`STACKPOWERS_E2E_TIMEOUT_MS`), and split `.github/workflows/ci.yml` into parallel `unit`, `e2e`, and `tier5-and-validate` jobs (`tests/m-v0312-cli-docs.test.mjs`). Rollback target: `v0.3.10`.

## [0.3.11] - 2026-12-19

Comprehensive soundness, orchestration, tooling, external-repo onboarding, multi-host parity, and thin stdio MCP hardening release on `0.3.10`.

### Single-agent soundness, scope, and hook integrity

- Enforced `contract.scope.allowed_paths` and `denied_paths` unconditionally in `PreToolUse` (`hooks/gate-hook.mjs`) and `evaluateGate` (`tools/lib/gate.mjs`) while exempting `.stackpowers/` state files.
- Recorded `base_sha` in `tools/lib/contract-init.mjs` (preserved across loads and revisions) and updated `loadDefaultGitDiff` in `tools/lib/gate.mjs` to diff against `contract.base_sha` so multi-commit test deletions cannot evade `E05_TEST_WEAKENING`.
- Hardened `hooks/gate-hook.mjs` against no-space shell redirects (`>file`, `1>file`, `&>file`, `>|file`), shell wrappers (`sh`/`bash`/`cmd`/`pwsh`/`powershell`), common mutating commands (`sed -i`, `patch`, `touch`, `mkdir`, `git apply|reset|rebase|checkout|cherry-pick|clean`, `glab mr merge`), Windows 8.3/symlink `E09` worktree checks via `fs.realpathSync.native`, and OpenCode V2 `shell` `workdir` paths; resolved external-repo CLI hints from `STACKPOWERS_CLI` or plugin root in both `hooks/gate-hook.mjs` and `tools/lib/contract-init.mjs`.
- Fixed `tools/lib/evidence.mjs` so modified tracked `.stackpowers/` files are flagged as dirty, enabled `-c core.quotePath=false` with C-escaped octal UTF-8 path decoding in `tools/lib/checkpoint.mjs` and `evidence.mjs`, and added polyglot/monorepo `inferAllowedPaths` support (`pyproject.toml`, `go.mod`, `Cargo.toml`, `packages/`, `apps/`) in `contract-init.mjs` (`tests/m6-v0311-single-agent-soundness.test.mjs`).

### Verification tooling, formal checks, and forge integration

- Updated `tools/lib/fault-probe.mjs` to exclude `target/`, `.venv/`, `venv/`, `build/`, `.next/`, `.nuxt/`, `.turbo/`, and `coverage/`, junction/symlink `node_modules` into temporary probe workspaces, skip mutations inside string literals/comments/globs, classify Go/Rust/TypeScript compile errors as `E05_INVALID_RED_CRASH`, and scrub sensitive environment variables.
- Updated `tools/lib/ketchup.mjs` to resolve the newest receipt under `.stackpowers/` and `.stackpowers/runs/` and enforce `validateReceipt()` + `checkFreshness()` (`E07`) before reporting `PASS`.
- Forwarded scrubbed `childEnv` to `doctor` and `cleanup` phases and added non-blocking `runVerifierAsync` (`spawn`) in `tools/lib/verifier-runner.mjs`.
- Fixed `tools/lib/statechart-check.mjs` so proof holes (`sorry`/`admit`/TLA+ omissions) and reachable invariant violations fail soundness regardless of `--mermaid`, and tightened Lean type-arrow and TLA+ parsers.
- Eliminated self-repo false positives in `tools/lib/garden.mjs` (`contagion_total: 0`), expanded `tools/lib/prose-ablation.mjs` across all 7 knowledge directories with token/byte/line-length checks, and added paired A-B-A-B delta statistics in `tools/lib/perf-vet.mjs`.
- Unwrapped `.cmd`/`.bat` shims to their wrapped executable in `tools/lib/integration.mjs` (keeping `cmd.exe /d /c` only as the fallback for pure batch scripts with no wrapped `.exe`), added GraphQL cursor pagination with mid-pagination `headRefOid` drift checks to `reviewThreads`, and passed `verifierRef` consistently in `postMergeAudit` (`tests/m6-v0311-verify-tools-fixes.test.mjs`).

### Swarm, task-graph, dispatch, and lock engine

- Preserved untruncated sanitized `raw_final_message` (256 KB cap) alongside 3 KB excerpts for review parsing in `tools/lib/dispatch.mjs`, stripped code fences/blockquotes in `conflictingApproval`, allowed clean `"No blockers"` phrasing, prevented empty chunk stream poisoning in `observeReview`, enforced per-harness effort allowlists, added `PowerShell`/`MultiEdit`/`Agent` to Claude read-only `--disallowedTools` alongside `--no-session-persistence` and `--disable-slash-commands`, fixed `applyCliRoleOverrides` and `mergeSecurityCeilings`, isolated per-harness API keys, and capped stdio buffers.
- Eliminated TOCTOU races in `tools/lib/task-graph.mjs` (`transitionTask`, `invalidateDownstream`), cleared stale `ready_into`/`ready_sha`/`reviewer_claim` fields, wired `clearInvalidation`, locked `appendDecisionLog`, scoped `detectWaitVsStall`, passed `verifierRef` consistently, and prevented silent `localDagCiOptional` bypasses when remote PR CI is configured.
- Fixed `NEEDS_FIX` livelock, `VERIFYING` reviewer starvation, wave-scaled `maxRounds`, `try/finally` `Promise.allSettled` drain, bounded reviewer `infra_failed` retries, non-blocking `runVerifierAsync` preference, `mergeSwarm` `gitLockPath` + clean-tree precheck, worktree `base_sha`/relative-path handling, and `STACKPOWERS_CLI` command formatting in `tools/lib/swarm-runner.mjs`.
- Closed the ABA stale-lock stealing race in `tools/lib/store-lock.mjs` and exported async `updateJsonAtomic` / `appendNdjsonAtomic` helpers (`tests/m6-v0311-swarm-graph-dispatch-fixes.test.mjs`).

### External-repo onboarding, multi-host parity, eval honesty, and `sp mcp`

- Added `sp init`, `sp doctor`, and `sp mcp` (0-dependency stdio JSON-RPC 2.0 server supporting NDJSON and `Content-Length` framing with 6 T0 tools: `sp_init`, `sp_doctor`, `sp_contract_status`, `sp_verify_run`, `sp_scope_review`, `sp_gate_evaluate`) in `bin/sp.mjs` and `tools/lib/mcp-server.mjs` (`capabilities: 165`, `tests/m6-v0311-mcp-server.test.mjs`).
- Injected `STACKPOWERS_CLI` in `hooks/session-start.mjs` and `.opencode/plugins/stackpowers.js`, replaced hardcoded `node bin/sp.mjs` in `skills/`, deduplicated OpenCode V2 setup per location while surfacing `warn` advisories, added `PowerShell` to Claude `hooks/hooks.json`, added `PLUGIN_ROOT` fallback in `hooks/codex-hooks.json` and `tools/lib/manifest-validator.mjs`, added stderr diagnostics in `hooks.json`, stripped source frontmatter when staging Cursor `.mdc` rules with YAML verification in `tools/package-release.mjs`, unwrapped `.cmd`/`.bat` shims directly across `trigger-lint.mjs`, `package-release.mjs`, and `live-host-runner.mjs`, added `package.json` `"files"` whitelist (`~1.0 MB` packed tarball) and `--test-concurrency=2` on `test:unit`, and aligned stale latency/adapter docs (`tests/m6-v0311-adapters-packaging-dx.test.mjs`).
- Replaced fabricated `C3` diff stubs in `evals/baseline-comparison.mjs` with live `git diff --no-index` against `fixtures/mini-app-csv/variants/overengineered/src`, added explicit `capability_absent` attribution on `C4`–`C6` plus `methodology_note` (`evals/records/baseline-comparison.json`), and verified honest baseline metrics (`tests/m6-v0311-eval-honesty.test.mjs`). Rollback target: `v0.3.10`.

## [0.3.10] - 2026-12-16

Adversarial security and correctness hardening follow-up on `0.3.9` before opening `0.4.0`.

### Security and hook integrity fixes

- Hardened unified diff target parsing in `hooks/gate-hook.mjs` (`extractPatchTargetEdits`): unquote git C-escaped paths before stripping `a/`/`b/` prefixes (closing a read-only `E15` bypass via quoted `+++ "b/../protected/..."` headers), track unified diff `@@` hunk line counts and header pairing so hunk lines beginning with `--- ` or `+++ ` are never misparsed as file targets, and extract paths from `diff --git` / `rename` / `copy` headers so pure-rename, binary, and empty-file patches are handled cleanly on OpenCode.
- Updated the `MultiEdit` outer-target guard in `hooks/gate-hook.mjs` to accept `filePath`, `path`, `Path`, `TargetFile`, and `target_file` alongside `file_path` so OpenCode V2 `multiedit` calls are not false-blocked in clean repositories.
- Added commit-tree `verifierRef` blob hashing in `tools/lib/evidence.mjs` (forwarded through `tools/lib/gate.mjs`, `hooks/gate-hook.mjs`, and `tools/lib/task-graph.mjs`) with 3-way `merge-base` resolution for DAG wave `Stop` and `PreToolUse` `git merge` hooks when `node.worktree` is absent (`null`). This blocks spoofed `main` verifier digests against branch-weakened verifiers, allows unmerged branch-added verifiers after worktree cleanup, and allows multi-wave `Stop` and `reconcileGraph` checks after later waves update a shared verifier on `main`.
- Forwarded `node.owner` and `node.owner_history` into `checkFreshness` on the swarm reviewer dispatch path (`tools/lib/swarm-runner.mjs`) so prior task owners cannot self-approve `equivalence_justification`.

### Cross-platform verifier and fault-probe hardening

- Extended `tools/lib/fault-probe.mjs` to parse leading runtime flags (for example `node --test verify.test.mjs`) and quoted driver paths containing spaces (while rejecting inline eval flags such as `-e`/`-c`/`--eval`), set `PYTHONDONTWRITEBYTECODE=1` on the positive HEAD probe, and strip `NODE_TEST_CONTEXT` / `NODE_TEST_WORKER_ID` from child environments in both `fault-probe.mjs` and `verifier-runner.mjs` so nested `node --test` invocations never silently skip tests and exit `0`.
- Canonicalized symlink, junction, and Windows 8.3 short paths with `fs.realpathSync.native` across `tools/lib/evidence.mjs`, `tools/lib/verifier-runner.mjs`, `tools/lib/swarm-runner.mjs`, `tools/lib/checkpoint.mjs`, and `tools/lib/manifest-validator.mjs` (`tests/m-v0310-hardening.test.mjs`). Rollback target: `v0.3.9`.

## [0.3.9] - 2026-12-16

Pre-0.4.0 hardening pass closing gate, hook, scope, freshness, cross-platform, schema, and CI verification gaps found during end-to-end review of `0.3.8`.

### Gate, DAG hook, and OpenCode parity fixes

- Enforced `checkFreshness` (contract ID, revision, intent digest, and verifier digest) and `E05_SELF_APPROVAL` independence (including `node.owner` and `node.owner_history`) at DAG wave-boundary `Stop` hooks (`hooks/gate-hook.mjs`).
- Extended `evaluateGate` (`tools/lib/gate.mjs`) and `evaluateDagWaveMerge` (`hooks/gate-hook.mjs`) to accept and enforce task `owner` and `ownerHistory` for `E05_SELF_APPROVAL` and gate-change approval, and to pass the worker worktree (`wtDir`) as `verifierBaseDir` so valid branch-added or branch-modified verifiers are no longer false-blocked on `PreToolUse` `git merge`.
- Generalized patch target extraction in `hooks/gate-hook.mjs` across Codex `apply_patch` (`command`) and OpenCode V1/V2 `apply_patch` / `patch` (`patchText`, `patch`, Codex headers and unified diffs) without interpreting patch bodies as shell commands, and added OpenCode V2 `shell` to the empty-command guard.
- Enforced `contract.scope.denied_paths` (both with and without `allowed_paths`, including rename sources) and treated explicit empty `contract.scope.allowed_paths: []` as blocking all non-exempt edits in `tools/lib/scope-diff.mjs`.

### Freshness, cross-platform verification, and CLI hardening

- Guarded `matchesReceiptIntent` inside `if (contract)` in `tools/lib/evidence.mjs` so `sp evidence check-freshness` without `--contract` passes on receipts carrying `contract_intent_digest`, and preferred explicit `verifierBaseDir` over `repoDir` while keeping `task-graph.mjs` worktree precedence intact.
- Added `--base-dir <dir>` to `sp evidence check-freshness` (`bin/sp.mjs`) and forwarded `verifierBaseDir` for detached non-Git `--base-dir` checks across `evaluateGate`, `checkEvidenceReuseEligibility`, `checkIntegration`, and `postMergeAudit`.
- Normalized Windows drive-letter casing in `tools/lib/verifier-runner.mjs` so mixed-case paths no longer trigger false `E06_UNRESOLVED_DRIVER` failures or emit absolute paths into `receipt.artifacts`.
- Enabled command-form `contract.verification.driver` parsing (for example `node verify.mjs`) and Git-root-relative subdirectory execution in `tools/lib/fault-probe.mjs`.
- Updated `tools/lib/ketchup.mjs` to read `checkpoint.goal_intent.goal` and use `isMergeAuthorized`, rejected dash-prefixed `--since` refs in `tools/lib/garden.mjs`, and removed stale `v0.3.0`/`v0.3.1` wording from `tools/lib/dispatch.mjs`.

### Schemas, documentation, baseline hygiene, and CI

- Added the `0.3.5`–`0.3.7` runtime fields (`denied_paths`, `forbidden_abstractions`, `required_paths`, `task_id`, `forbidden_writes`, `read_only`, `max_retries`, `product_attempts`, `owner_history`, `ready_sha`, `ready_into`, `merged_sha`, `merged_into`, `worker_claim`, `reviewer_claim`) to `schemas/contract.schema.json` and `schemas/task-graph.schema.json`.
- Committed `planning/README.md` and `planning/design.md` (resolving the `evals/records/pilot-0.3.8.json` methodology pointer), aligned `docs/host-compatibility.md` with root `hooks.json` Antigravity `PreToolUse` matchers, trimmed `playbooks/checkpoint-resume.md` and `playbooks/cross-harness-swarm.md` within the 75-line `sp eval ablate-prose` budget (`ablation_candidates_count: 0`), replaced local home-directory citations in `evals/baseline-comparison.mjs` with portable upstream references, and refreshed `evals/records/baseline-comparison.json`.
- Added `.github/workflows/ci.yml` running the full test suite, strict manifest validation, `E01`–`E32` deterministic evals, baseline comparison, and host-verified release packaging on Linux and Windows (`tests/m-v039-hardening.test.mjs`). Rollback target: `v0.3.8`.

## [0.3.8] - 2026-12-16

Reliable tools still fail if their instructions misdirect a decision or overstate what was tested. This final patch in the 0.3.x series audits guidance and CLI examples against real flags, freezes the comparative behavioral evaluation pilot without unauthorized spend, and qualifies the release candidate with explicit per-host support boundaries.

### Guidance accuracy and replay safety

- Verified all 11 route links in [routes.md](skills/using-stackpowers/references/routes.md).
- Gated `sp scope review` and `sp gate evaluate` on active contract and receipt presence in [Review-Only Route](playbooks/route-review-only.md) and [Review Work](skills/review-work/SKILL.md) so reviews without a contract stay strictly read-only.
- Added `[--replay-driver <path>] [--require-replay]` and an explicit counterexample warning to [Formal Verification](playbooks/formal-verification.md), and fixed missing required CLI flags (`--prompt`, `--driver`, `--repo`, `--trunk`, `--contract`, `--receipt`, `--negative-control`) across integrations, playbooks, skills, lenses, docs, and host adapters (`tests/m-v038-guidance.test.mjs`).

### Frozen behavioral evaluation pilot

- Froze the 18-session comparative pilot in `evals/records/pilot-0.3.8.json` (Vietnamese 2-turn Search and CSV false-green scripts across 3 conditions × 3 fresh replicates, blind grading and contamination rules, safety veto, `paid_spend_authorized: false`, strict 4-way separation of deterministic CLI, simulated, live, and not-executed results, and literal `"unavailable"` for unmeasured spend and ratios), keeping 0.4–0.6 conditional bets outside 0.3.x release gates.
- Referenced the frozen pilot specification from [Improve Workflow](skills/improve-workflow/SKILL.md), [Evaluate Workflow](playbooks/evaluate-workflow.md), and `evals/README.md` (`tests/m-v038-pilot.test.mjs`).

### Release qualification and support boundaries

- Closes the 0.3.x series across milestones A–U (findings 01–11 P1, 12–16 P2, and the DEP dependency-input decision). Rollback target: `v0.3.7`.
- Qualification ran locally on Windows against controlled fixtures and temporary Git repositories, with no live LLM trials on this revision and no configured GitHub Actions CI. Per-host support: Claude Code `manifest-and-hook-validated`, Antigravity and Codex CLI validated with historical-only `481c5a6` live transcripts, OpenCode `unverified-live`, and Cursor `static-packaged` (`unsupported` for live hook execution).

## [0.3.7] - 2026-12-16

A fresh session must be able to reconstruct what landed even after worktrees are deleted or a merge crashes mid-flight. This patch isolates and retains proof atomically before cleanup, enforces explicit integrated-base code inputs without auto branch composition, and recovers interrupted merges without duplicate commits or lost worktrees.

### Durable evidence retention and credential exclusion

- Run-store paths now isolate receipts and artifacts by `graph_id/task_id/attempt` while preserving relative references and legacy readability.
- `retainWorkerEvidence` copies artifacts atomically via exclusive temp-file publish so an interrupted copy leaves the original worktree recoverable and rejects destination conflicts without overwrite. Raw credential files and secret payloads are rejected (`EVIDENCE_CREDENTIAL_REJECTED`) without false-blocking local log paths.
- `sp swarm merge` honors `profiles.defaults.cleanup_worktree_on_merge` (failing closed on profile load errors via `PROFILE_LOAD_FAILED`) and runs a final post-cleanup `reconcileGraph` gate so missing required artifacts block clean success.

### Dependency input semantics without auto branch composition

- Existing `depends_on` ordering-only semantics remain fully compatible. Nodes may declare optional `input_dependencies` (subset of `depends_on`) and `input_paths`; `prepareWorktreeLocked` records `base_inputs` (including on reused worktrees and branches).
- `computeReadyQueue`, `transitionTask`, `shipStack`, `prepareSwarm`, `execSwarmTask`, `runSwarm`, and `mergeSwarm` enforce verified integrated-base ancestry (`MISSING_INTEGRATED_INPUTS` / `INPUT_DEPENDENCY_DRIFT`) rather than composing branches automatically.
- Exposed `--base <ref>` on `sp task ready|transition`, `sp graph ready`, and `sp swarm prepare|exec|run`.

### Interrupted merge recovery

- `reconcileGraph` inspects the target branch for `ACCEPTED` and `MERGE_READY` nodes and flags landed-but-unpersisted merges as `MERGE_STATE_DRIFT`.
- `sp swarm merge` classifies targets first (`reconcile_order` vs `merge_order`, matching `--dry-run`), reconciles interrupted merges without duplicating Git merges, overwriting proof, or skipping remaining tasks, requires first-parent exclusion in `isMergedViaNonFirstParent` (and `.every(...)` on intra-graph batch merges), and preserves recoverable worktrees whenever inclusion or proof is uncertain (`MERGE_RECOVERY_UNCERTAIN`). See [Checkpoint and Resume](playbooks/checkpoint-resume.md) and [Cross-Harness Swarm](playbooks/cross-harness-swarm.md).

Verification ran locally on Windows against controlled fixtures and temporary Git repositories, with no live model sessions and no configured GitHub Actions CI run.

## [0.3.6] - 2026-12-15

Parallel execution needs strict boundaries: one writer per task, edits inside both contract and task scope, and retry limits that survive restarts. This patch enforces worker scope intersections, atomic claim ownership with dead-process recovery, and persistent retry budgets while keeping disjoint sibling tasks runnable.

### Worker scope intersection and denials

- Worker diffs must satisfy both `contract.scope.allowed_paths` and `node.allowed_paths`. Traversal (`..`), leading-slash, and Windows drive-qualified paths are rejected before matching.
- Renames are validated on both source and destination paths. Explicit read-only scopes and `!pattern` or `denied_paths` denials take precedence over allows, and an absent task `allowed_paths` inherits the contract scope.

### Atomic claims, recovery, and late-result isolation

- `sp swarm exec` and `sp swarm run` acquire atomic per-task `worker_claim` (`RUNNING`) and `reviewer_claim` (`VERIFYING`) locks with `owner_pid` metadata, releasing short graph locks before spawning processes. `store-lock.mjs` reclaims lock files held by dead processes before lease expiry.
- Added `sp swarm recover --task <id> [--role auto|worker-owner|reviewer] [--dry-run] [--json]` and automatic dead-claim recovery in `sp swarm run`. Legacy `RUNNING` claims lacking `owner_pid` fail closed with `STALE_OWNER_UNKNOWN` instead of launching a second writer.
- `sp swarm cancel --task <id> [--dispatch-id <id>]` revokes the matching claim atomically before signaling the child process. Fallback invocations record `DISPATCH_STARTED`, and late outputs from canceled or superseded workers or reviewers are rejected without corrupting graph state, `live/<task>.json`, or retry counters while preserving physical `E11` cost entries in the dispatch ledger. See [Cross-Harness Swarm](playbooks/cross-harness-swarm.md) and [Managing swarm claims, recovery, and retries](docs/cli-reference.md#managing-swarm-claims-recovery-and-retries).

### Persistent retry budgets and transport separation

- `contract.budget.max_retries` (and optional narrower `node.max_retries`) enforces `1 + max_retries` product attempts across rounds and restarts (`max_retries: 0` allows one primary attempt), persisted on `node.product_attempts` and the dispatch ledger (`RETRY_BUDGET_EXHAUSTED` -> `NEEDS_DECISION`).
- Pure transport failures (`infra_failed`) and `blocked` dispatches do not consume product retries or trip the `E03` same-premise loop; transport failures are bounded separately (`INFRA_RETRY_EXHAUSTED` -> `BLOCKED`), while a `fallback_model` completing product work counts as one attempt.
- Busy, canceled, stalled, or exhausted tasks stay isolated so disjoint sibling tasks remain runnable in `sp swarm prepare` and `sp swarm run`. See [Orchestrate Program](skills/orchestrate-program/SKILL.md) and [Autonomous Run Route](playbooks/route-autonomous-run.md).

Verification ran locally on Windows against controlled fixtures and temporary Git repositories, with no live model sessions and no configured GitHub Actions CI run.

## [0.3.5] - 2026-12-15

A green check can show that a change is ready. It cannot prove permission to merge, or that the commit landed on the intended branch. This patch separates those decisions in PR checks, task transitions and stack merges.

### CI and review evidence

- `sp integration check` rejects contradictory head SHAs and failing conclusions hidden by a passing status. A green report cannot cancel a failing live check. When CI is required, a summary without check evidence is not enough.
- A successful retry can supersede a failure only when distinct, completed attempts of the same job, workflow run and head can be ordered reliably. If attempt numbers are present, they must agree with that order.
- If the PR head changes during review lookup, refresh the evidence. See [Conflicting PR evidence](skills/finish-work/SKILL.md#conflicting-pr-evidence-e10-e26) for how to distinguish a pending check from missing proof.

### Landing on the intended branch

- A readiness decision records the candidate and target. A new head needs a new decision. A same-name tag, a preview ref or a different branch that happens to contain the commit cannot replace the recorded target.
- Recording `MERGED` requires the verified Git commit to be reachable from that target. A queue acknowledgement is not a merge. Even while CI is pending, a known absence from the target is a failure; missing evidence remains blocked.
- `sp integration audit` checks a full commit ID and a Git commit receipt. A matching tree alone does not prove a squash or rebase preserved the original candidate. See [Landing proof conflicts](playbooks/route-pr-finishing.md#landing-proof-conflicts-e13-e32).

### Partial stacks and merge authority

- `sp integration ship-stack` reports the inspection `order` separately from `merge_order`. A pending leaf can pass inspection without becoming a merge candidate. Unresolved dependencies still block the stack.
- Before checkout, `sp swarm merge` checks the local target, candidate heads, receipts and contracts. A CLI request can narrow the graph's merge grant, not create one. Each candidate also needs its own permission. Opting out of CI at graph level supplies no passing check to a stricter task.
- Dry runs report plans, not completed merges. A partial merge names the remaining tasks and returns `stack_landed=false`. An empty eligible set returns `NO_MERGE_CANDIDATES` without switching branches. See [a ready stack with a pending leaf](playbooks/ship-pr-stack.md#a-ready-stack-with-a-pending-leaf).

Local Git checks establish local ancestry, not remote publication. The regression fixtures exercise controlled provider responses and temporary Git repositories, not live model sessions.

## [0.3.4] - 2026-12-15

A CSV export can pass its unit tests, exit successfully and still include rows the user filtered out. This patch tightens what a verifier can claim, what counts as an independent review and when a failed repair needs a new plan.

### Verifier coverage and negative controls

- `sp verify run` now resolves relative feature-map drivers against `--repo`, or against the map directory when no repository is supplied (the parent of `.stackpowers` for a map stored there). A matching filename suffix is not enough. Driver arguments must be strings, and receipts preserve argument boundaries.
- Run distinct commands or variants separately. Combining them in one map is `BLOCKED`, in either order, without a new receipt. A shared invocation must report every mapped ID in its JSON `properties` for a complete pass. Partial coverage stays `INCONCLUSIVE`; the fallback `driver-exit-status` is not a product assertion.
- A negative control must be readable and, when `--repo` is set, inside that repository. The same invocation receives the control as an absolute path or a Node module file URL. A passing driver that also accepts broken input fails calibration. A setup crash or bare exit 1 is not a successful control. See [Create Verifier](playbooks/create-verifier.md#csv-calibration) for the expected mismatch, supported Node comparisons and recorded observations.

### Independent reviews

- Reviewer selection excludes the orchestrator, contract owners and current or previous task owners, including fallback candidates. Missing task ownership or malformed ownership records block independent review. A new worker claim cannot silently discard invalid owner history.
- Give one final decision. A clean JSON verdict or legacy terminal `VERDICT: PASS` can still advance with fresh passing evidence. Conflicting verdicts, unresolved blockers and incomplete review streams cannot approve a change. [Review Work](skills/review-work/SKILL.md) shows how to separate a quoted result from the actual conclusion.

### Repeated failures

- Supply the chronological attempt log to `sp gate evaluate --history <path>`. Two failed repairs at the same gate under the same premise require a discriminating test. A failed receipt remains `FAIL` (exit 1), with the premise action alongside the failure. An otherwise passing receipt remains `BLOCKED` (exit 2) until the issue is resolved.
- A confirming premise test clears only its own unresolved retry lock. A falsified premise requires replanning; another ordinary retry cannot clear it. Malformed history or contradictory test outcomes are usage errors. [Systematic Debugging](playbooks/systematic-debugging.md) walks through the CSV diagnosis. The gate checks the supplied history, not whether a recorded test actually ran.

The CSV examples use the source checkout. Lean host bundles omit fixtures. The review stream tests use controlled inputs, not live model sessions. Node.js 20+ and the dependency-free runtime are unchanged.

## [0.3.3] - 2026-12-15

A receipt for one task must not verify another just because they share an ID, commit and verifier. This patch also keeps a blocked handoff from pausing a different task.

### Contract identity and revisions

- A new contract with an explicit `--id` keeps that ID and records a SHA-256 digest of the original intent. `sp verify run --contract <path>` carries the binding into the receipt. For a manual record, pass both `--contract <path>` and the matching `--contract-id` to `sp evidence create`. A conflicting ID, revision or intent digest stops the write.
- For an approved change to acceptance criteria, keep the original intent and ID, increment the revision, and run verification again. The CSV export example in [Frame Task](skills/frame-task/SKILL.md) follows the change from one revision to the next. `contract init` still creates a new contract; it does not revise an existing one.

### Evidence freshness

- A detached task graph can use `--base-dir` to find a verifier, not to invent a Git HEAD. Commit evidence needs a real candidate. Non-Git evidence still checks the verifier file.
- A legacy receipt without `verifier.path` must identify the declared script through its command. Matching bytes in a different file are not sufficient. If a command is ambiguous or proof is stale, preserve the old receipt and [run the verifier again](skills/finish-work/SKILL.md).

### Checkpoints and Stop

- Checkpoint save and import check both output files before overwriting a handoff. Reconciliation reports task and intent drift. Ambiguous JSON bindings, incomplete Markdown and conflicting task labels no longer establish a valid blocked handoff.
- Where the host supplies `Stop`, a `BLOCKED` checkpoint or receipt must match the active contract, revision, any explicit task ID and the applicable intent binding. A checkpoint uses the original text; a bound receipt uses its digest. JSON takes precedence over Markdown. A blocker can pause work, not grant a pass or permission to push. See [Checkpoint and Resume](playbooks/checkpoint-resume.md).

### Compatibility and verification scope

- Existing contracts and receipts without digests remain readable. A receipt missing a required digest cannot satisfy a bound contract. There is no automatic migration. Keep prior records and capture new proof rather than editing the old evidence.
- The full catalog now has 164 entries. Node.js 20+ and the dependency-free runtime are unchanged. The OpenCode adapter checks tools before execution; it does not register a native `Stop` event. Shared hook fixtures do not demonstrate a live model session or a live forge.

## [0.3.2] - 2026-12-13

Stackpowers now distinguishes preparing a change from having permission to land it. The same task limits guide contract creation, tool hooks and integration checks. This patch also tightens which observations count as proof and ties downloadable bundles to a source commit.

### Task permissions and hooks

- English and Vietnamese intake distinguish analysis, planning, review, implementation and merge preparation. A request to prepare a PR permits preparation, not a merge or deployment. List items under a read-only heading stay read-only. A merge or deployment that still needs consent does not grant permission to act. Inspect `contract.authority` and `contract.scope` with `node bin/sp.mjs contract init --prompt "Get this PR ready to merge" --dry-run --json` before acting.
- Read-only proposals do not create files. Initialization preserves an active contract, including when a different output path is supplied. New generated IDs include a digest of the full request to distinguish similar prompts.
- Codex loads its own `PreToolUse` and `Stop` handlers instead of the Claude bootstrap. Native hooks read complete events and use the tool's working directory when needed. A linked worktree can inherit the main checkout's contract. For edits across workspaces, the hook checks the event, tool directory and each destination. A local warning or disabled policy cannot override a block from another workspace.

### Verification, integration and workers

- A shared verifier must observe each requested property. A passing run of one driver cannot establish coverage for a different invocation. Commit-bound evidence needs a candidate head and the matching declared verifier, including the exact test file for a single-file `node --test` command. For declared script commands, the runtime and arguments must also match the receipt.
- A green local CI report cannot override a failing live check. PR checks distinguish workflows, runs and candidate heads; missing or pending checks do not prove readiness. Live checks require the PR base to match the requested trunk. A partial page of review threads can reveal an open issue but cannot prove every thread is resolved. Graph reconciliation checks whether the landed commit reached the intended target.
- Workers must satisfy both the contract and the task's write scope. An explicit empty task scope allows no edits. Claims identify a specific attempt, so a superseded result cannot replace a newer one. Reviewer excerpts and conflicting verdicts cannot substitute for a clear final decision.
- Swarm merge retains worker receipts and referenced artifacts before cleanup. A conflicting destination blocks cleanup rather than replacing existing proof.

### Packaging and compatibility

- `package.json` owns the version. `package-release.mjs --version` now checks the requested value before touching output. Keep the manifests and registry in sync instead of relabeling a staging directory.
- The maintainer archive helper builds five host ZIPs plus unified ZIP and tar.gz files from a pinned commit. It verifies extracted contents and records the source SHA and archive hashes in `release-manifest.json`. Use the downloadable `SHA256SUMS.txt` to verify the seven archives and manifest, not the files inside them.
- The plugin remains Node.js 20+ ESM with no external runtime dependencies. No automatic task-state migration runs. Review active grants before changing them; regenerate stale receipts against the intended commit and verifier. For a manual Codex upgrade, refresh the plugin and review both hooks in Settings.
- The full catalog covers 163 entries and 18 CLI command groups. `npm test` runs unit, E2E and Tier 5 files serially to limit peak memory without changing test selection.

### Verification scope and limitations

The regression suite covers bilingual permission previews, hook payloads, missing or changed verifiers, contradictory CI, competing worker claims and archive extraction. Host verification checks Claude and Antigravity manifests with their native validators, Codex hook structure, OpenCode imports and static Cursor packaging. These checks do not run model sessions or certify a live forge. Historical transcripts are not evidence for this revision.

This is a patch in the 0.3.x series, not a claim that the remaining roadmap or live comparative evaluations are complete. MIT license; see `LICENSE` and `UPSTREAM.md` for attribution.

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
  - Fast-exits in-process in `<1ms` (~0.2ms; subprocess CLI hook invocations incur ~50ms on Windows due to the Node.js startup floor) with `{}` and zero friction when no `.stackpowers/contract.json` is active (`direct` mode).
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
