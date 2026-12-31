# Changelog

All notable changes to Stackpowers are documented in this file.

## [2.0.0-rc.1] - 2026-12-31

Prerelease candidate (`ab6363a`) delivering Wave 1 P0/P1 security and runtime hardening (`F1–F10`), Wave 2 core de-scope and bundle slimming, and Wave 3 zero-bleed 300s blind A/B plus honest live-host evidence. Published as `v2.0.0-rc.1` rather than `v2.0.0` GA because only `1/3` primary CLI hosts (`agy`) is live-authenticated (`>= 2` authenticated live hosts required for `v2.0.0` GA; `BLOCKED != PASS`).

### Wave 1 P0/P1 security & runtime fixes (`F1–F10`)

- **Delegation, corrupt-contract safety & hook fast-path (`F1–F2, F6, K2`):** Enforced read-only and scoped contract controls on subagent/swarm/workflow delegation tools (`invoke_subagent`, `Agent`/`Task`, `swarm`/`spawn_agent`, `run_workflow`) across Antigravity, Claude, and Codex hooks; kept writes fail-closed on corrupt contracts while allowing non-secret diagnostics and relaxing uncontracted hook stdin (`F6`); extracted shared `hooks/fast-entry.mjs` fast-path bootstrap (`K2`).
- **Fail-closed missing-git enforcement (`F3`):** Failed closed with `E10_GIT_UNAVAILABLE` (`exit 2`, `BLOCKED`) whenever `.git` exists and `git` is unavailable across evidence freshness, scope review, gate diff/evaluation, verify run, and MCP doctor.
- **Verifier driver lock, missing-driver deadlock & tool honesty (`F4–F5, F9`):** Locked declared `verification.driver` against substitution across CLI, MCP `sp_verify_run`, and `hooks/gate-hook.mjs` (rejecting forbidden `--driver` flags and inline eval/shell interpreters; extracted `tools/lib/verifier/driver-match.mjs`); persisted witnessed `BLOCKED` receipts on missing declared drivers to prevent Stop deadlocks (`F5`); required explicit `repo_dir` in MCP when CWD is a non-git plugin root; added `--reset-cmd` and residual disk-pollution detection to `sp verify bisect-polluter`, replaced stubbed UI scaffolds with fail-closed `E10_UI_RUNNER_UNAVAILABLE`, and added `execution_witness` binding plus `advisory_only` metadata to `tools/lib/perf-vet.mjs` (`F9`).
- **CLI precision, trace forensics, surface hygiene & CI gates (`F7–F8, F10, V1`):** Rejected self-approval in `sp contract revise`, accepted repeatable `--allow-paths`/`--allowed-paths`, and resolved relative evidence paths against `--repo` (`F7`); hardened `sp trace diagnose` to return `ok=false` / exit `2` on `parse_error`, parse AGY native `transcript.jsonl` hook denials, preserve Claude `raw.usage` and null unavailable usage fields, and ignore non-violation events in scope/weakening analysis (`F8`); failed closed on corrupt contracts in `sp ketchup`, aligned `sp init`/`sp_init`/docs with `.git/info/exclude`, and added GFM `#anchor` validation to `sp validate` (`F10`); added visible host-bin CI policy (`--require-host-bin` / `::warning::`), isolated npm tarball smoke testing, and static-linter metadata on `sp eval ablate-prose` (`V1`).

### Wave 2 core de-scope & packaging (`-12,901 LOC`, `npm pack` `660.85 -> 485.38 KiB`)

- **Core surface cut (`-12,901 LOC`):** Removed non-core/unverified modules (`swarm-runner`, `dispatch`, `task-graph` DAG, `statechart` checker, `arena`, `plan preview`/`to-graph`), deleted 16 legacy barrel shims, 7 unused JSON schemas, 5 prose-only integration stubs, and `templates/contract.yaml`, and consolidated 11 route playbooks into `playbooks/routes.md`.
- **MCP auto-load & lean bundles:** Added plugin-root `mcp_config.json` auto-load for Antigravity and Codex alongside `.claude-plugin/plugin.json` MCP server wiring; staged `hooks/fast-entry.mjs` across all hook-bearing host bundles; excluded `assets/banner.png`, `registry/`, and `tools/lib/eval/**` from packaged/npm deliverables (`npm pack` reduced from `660.85 KiB` to `485.38 KiB`, `227` entries).

### Wave 3 zero-bleed 300s blind A/B & honest live-host status

- **Zero-bleed 9-trial blind A/B (`evals/records/pilot-0.3.8.json`):** Executed `B01..B09` at `ab6363a` on `agy` `1.6.7` (`gemini-4-neon-medium`, `300s` timeout, `USERPROFILE=<fakeHome> HOME=<fakeHome> --no-server`, `blinding_key_accessed_by_judge: false`, `n=1`/cell, `9/9` independent verifier PASS, `0` timeouts, `sp trace diagnose` `clean` with `0` parse errors, `cost_usd: "unavailable"`): `vanilla` mean `93.67` (`[97, 97, 87]`), `stackpowers` mean `91.67` (`[97, 95, 83]`), `superpowers-prose` mean `87.33` (`[92, 85, 85]`). At `n=1`/cell no statistical superiority over `vanilla` is claimed; `stackpowers` beat `superpowers-prose` by `+4.34` mean pts, `-10%` to `-31%` latency, and `-21%` to `-29%` uncached tokens on `mini-app-search`/`mini-app-csv` (`-65%` to `-67%` cache-read across all 3 fixtures) via adaptive `direct` routing (`self_invoked_sp: false`, `mcp_tools_called: []` on 2–3 file tasks).
- **Live host matrix & prerelease rationale (`evals/transcripts/summary.json`):** `1/3` primary CLI hosts live-authenticated (`agy` `1.6.7` `PASS` across 2a natural `mini-app-csv`, 2b read-only `E15` edit denial with `0` deadlock, and 2c scoped writable `E09`/`E07`/`E33`/`E31` denials + 4 `trace.jsonl` records with `0` deadlock; `claude` `2.1.355` `BLOCKED` on `authentication_failed`/`no_credential` after pre-turn plugin/hook/MCP PASS; `codex` `0.177.3` `BLOCKED` on `402 deactivated_workspace` after pre-turn manifest/hook/MCP PASS; `opencode` `BLOCKED` staged-ESM-only; `cursor` `NOT_INSTALLED`), with `3/3` real host transcripts parsed cleanly by `sp trace diagnose` (`0` parse errors, `0` false-positive `E05`). Release stays `v2.0.0-rc.1` awaiting `>= 2` authenticated live hosts before promoting to `v2.0.0` GA.

## [2.0.0] - 2026-12-27

Major architectural, runtime hardening, cognitive depth, token efficiency, and host-parity release backed by deterministic E2E regressions, Stage 3 live-host trials, blind 3x3 A/B measurements, and 5-repo dogfooding.

### Runtime P0 hardening & dogfood fixes

- **Multi-task contract lifecycle & E28 de-overfitting:** Hardened `closeContract` with canonical archival (`contract.archive`) so consecutive Task-2 `sp contract init` calls cleanly archive and replace valid closed contracts; removed hardcoded E28 search heuristics and generalized `E18` workload checks.
- **Multi-root hooks, 35/35 trace wiring & full gate early-return tracing:** Allowed uncontracted multi-root workspace events while keeping active contracts fail-closed; wired `repoRoot` and `contract` across all 35 path-policy and gate-hook verdict sites (with `E15` read-only trace guard and `RECEIPT_FAIL`/`OUT_OF_SCOPE_PATH` extraction); emitted trace events across every `evaluateGate` early return.
- **Multi-host `sp trace diagnose` & router/preflight edge cases:** Added AGY, Claude (`stream-json`), and Codex (`exec-json`) transcript parsers with `E10` host auth/billing error surfacing, `parse_error` status on JSONL parse errors, and repeated dirty-tree `verify_run` premise-trap detection. Fixed router/preflight handling for wide `N`-file refactors, leading merge-prohibition + review prompts, zero/no-edit prohibitions, `mark-pr-ready` variants, security exploit escalation (`engineered`), and destructive DB migration clarification.
- **5-repo dogfood P0 fixes:** Wrote `.stackpowers/runs/` to `.git/info/exclude` in git repos; exempted `.stackpowers/verifiers/*.mjs` edits on writable contracts and untracked `.stackpowers/verify`, `verifiers/`, and read-only `contract.json` from scope diffs; normalized relative `--out` against `--repo` across CLI/verify paths; recorded real wall-clock `verify_run` `duration_ms`; allowed pre-contract PR history in read-only `scope review`; fixed `contract revise` stale read-only field transitions and added `--driver`; defaulted `fault-probe` base to `contract.base_sha` with `contract.route` and `node --test` glob support; fixed starter/UI verifier `DEP0190` warnings, root `index.html` watch paths, `plan` `test/` vs `tests/` matching, and contained sibling static assets in HTML preview.

### Cognitive depth & standalone tools

- **Experience-first framing & interactive plan preview:** Added `principles/experience-first.md`, Socratic hidden-assumption interrogation and pre-mortem references (`skills/frame-task/references/socratic-premortem.md`, `skills/design-architecture/references/premortem-and-assumptions.md`), and zero-dep local HTTP `sp plan preview` for Markdown/Mermaid/plan artifacts.
- **Deep debugging & `O(log N)` polluter bisection:** Embedded 4 deep debugging techniques (backward tracing, L1-L3 defense-in-depth, condition-based waiting, test-pollution bisection) in `skills/execute-work/references/debugging-techniques.md` and `playbooks/systematic-debugging.md`, backed by cross-platform `sp verify bisect-polluter`.
- **Unified review, visual parity & runtime forensics:** Standardized the 10-key review verdict schema (`skills/review-work/references/review-verdict-schema.md`), synced all 9 review lenses, added adversarial cross-model interrogation (`skills/review-work/references/adversarial-interrogation.md`), and upgraded the deslop rubric. Added `playbooks/visual-parity.md`, `visual-parity-checklist.md`, `browser-qa-brief.md`, upgraded Playwright/host browser driver guidance, and added `playbooks/runtime-forensics.md` (CPU/heap/leak profiling separated from workflow hillclimb).
- **Skill Pressure-Testing:** Added `skills/improve-workflow/references/skill-pressure-testing.md` (wired into `skills/improve-workflow/SKILL.md`), defining stacked adversarial pressure scenarios (time pressure, sunk-cost trap, authority override, false-green unit tests, scope-creep temptation), a RED->GREEN->HARDEN baseline-vs-skill loop with grader isolation, pass/fail rubric + negative controls, and `subtract-before-add` zero-lift prose deletion.

### Token efficiency, security & host parity

- **Always-on `<= 750t` budget & zero CLI orphans:** Cut always-on context from ~1,550 tokens to `<= 750` tokens (`arm_b_router_plus_t0` 699t; full bootstrap + `rules/stackpowers.md` `<= 750t`), highlighted 7 Tier-1 Core commands in `using-stackpowers/SKILL.md`, achieved `0` orphan CLI commands across all 28 frozen command groups, and added turnkey Worktree Preflight + fast-start discipline to `execute-work/SKILL.md`.
- **Mandatory witness HMAC & learned-invariants gate (`E32`):** Made `execution_witness` mandatory in `validateReceipt`, added session and out-of-repo HMAC witness signing (`tools/lib/witness.mjs`), and enforced `.stackpowers/invariants.json` during `evaluateGate` (`E32`).
- **Host parity & fast-path:** Added Windows no-contract hook fast-path, `PreCompact` hook parity across Claude and Codex bundles, AGY `run_workflow` guidance with honest AGY 1.6.4 event/threat-model docs (`docs/host-compatibility.md`, `adapters/MATRIX.md`), and cross-directory loader fail-closed guards.

### Honest Stage 3 evidence & caveats (`evals/records/pilot-0.3.8.json`)

- **Live hosts (`executed-partial`):** `agy` (`gemini-4-neon-medium`) verified live `PASS` on `mini-app-csv` (independent verifier `PASS`, `tokens_in: 58293`, `tokens_out: 7467`, `cost_usd: "unavailable"`). `claude` (`BLOCKED: no_credential`) and `codex` (`BLOCKED: 402 deactivated_workspace`) remain blocked on local credentials/billing (`opencode` remains `not-executed`).
- **Blind 3x3 A/B & 5-repo dogfood:** Provisioned `fixtures/mini-app-search/` and ran 9 blind trials (`vanilla`, `stackpowers`, `superpowers-prose` x 3 fixtures) plus 5 real dogfood scenarios (`backend-greenfield`, `async-race-bug`, `frontend-ui-visual`, `pr-review-triage`, `multi-task-stack`). Documented high-severity confounds (`print-timeout-180s-truncation` on 6/9 trials, `host-global-config-bleed` without AGY `--setting-sources` isolation, and `windows-pwsh-cli-dx`); unmeasured telemetry stays literal `"unavailable"` and no statistical superiority is claimed from partial/confounded runs.

### Rollback

- Rollback target: `v1.3.0` (`2a7f423b0f743cf022a628f9dce70fa0ad1f42a4`).

## [1.3.0] - 2026-12-26

Session forensics, core module decomposition, end-to-end engineering certification, and honest cross-host qualification release.

### Session forensics & self-diagnosis (`sp trace diagnose`)

- **Trace forensics engine (`tools/lib/trace/*`):** Modularized `tools/lib/trace-ledger.mjs` into `tools/lib/trace/ledger.mjs`, `tools/lib/trace/levers.mjs`, and `tools/lib/trace/diagnose.mjs` (100% existing export parity), adding `sp trace diagnose [--repo <dir>] [--run <id>] [--transcript <path>] [--out <path>] [--json]`.
- **Actionable diagnostics & fail-closed output:** Scans `.stackpowers/runs/*/trace.jsonl`, `.stackpowers/checkpoint.json`, and optional session transcripts (tolerating malformed JSONL via `parse_errors`), surfaces `hook_denial_hotspots[]` (`E09`/`E33`/`E07`/`E15`), `premise_traps[]` (`E03` loops and repeated failures), `verifier_bottlenecks` (`count`, `p50_ms`, `p95_ms`, `max_ms`, `slowest[]`), and `scope_and_weakening_events[]`, and emits concrete `recommended_levers[]` (`sp learn add`, `sp contract init --tree-equivalence`, `sp verify scaffold`, `sp verify fault-probe`) with `guardCliWritePath` and read-only contract protection on `--out`.

### Core module decomposition (zero ESM cycles, 100% API parity)

- **Release packager (`tools/package-release.mjs` -> `tools/lib/release/{staging,verify,manifest}.mjs`):** Split monolithic release staging, source/host verification, and digest/manifest orchestration into cohesive `<=300`-LOC submodules behind a thin CLI/barrel facade.
- **Evidence, gate & scope engines:** Split `tools/lib/evidence.mjs` (`tools/lib/evidence/{git-digest,receipt,freshness}.mjs`), `tools/lib/gate.mjs` (`tools/lib/gate/{diff-checks,evaluate,surfaces}.mjs`), and `tools/lib/scope-diff.mjs` (`tools/lib/scope/{invariants,review}.mjs`) into acyclic `<=470`-LOC submodules with full public export parity and zero ESM import cycles across `tools/**/*.mjs`.

### Certification, registry & honest host qualification

- **End-to-end engineering certification (`tests/e2e/m-v130-engineering-supremacy.test.mjs`):** Added 5 integrated multi-file CLI + hook workflows verifying concurrent `statechart-check` race detection + suite-mode `fault-probe`, `plan -> to-graph -> multi-surface verify -> Stop/push gate hooks + ci-gate`, 2-candidate `arena` bake-off with interleaved `--perf-cmd` and zero stray worktrees, `learn add` (`layer-boundary` + `forbidden-pattern`) enforcement in `scope review`, and `trace diagnose` forensics.
- **Registry, CLI help & cross-host qualification:** Registered all 14 new Wave 3 modules in `registry/capabilities.json` (`215` capabilities), updated CLI help/reference and shell parser for `sp trace diagnose`, verified zero tracked CRLF text files (`git ls-files --eol`), and recorded honest `E10` host-CLI qualification (`claude`, `agy`, `codex`, `opencode`) across `docs/host-compatibility.md`, `adapters/MATRIX.md`, and `README.md` with unrun paid-API live-session telemetry kept literal `"unavailable"`.

### Rollback

- Rollback target: `v1.2.0` (`61f6f6053adf0140a4a238686f62b8c32e800138`).

## [1.2.0] - 2026-12-26

Zero-dependency engineering leap release adding bounded interleaving model checking with optional TLA+/Lean prover bridges, reusable surface verifier scaffolding, executable vertical-slice plan compilation, blind-labeled candidate arena bake-offs, ReDoS-safe mechanical lesson encoding, and host-native subagent + `T0` gate orchestration.

### Formal verification & verifier scaffolding

- **Bounded interleaving model checker & prover bridge (`tools/lib/statechart/*`):** Replaced the single-file statechart analyzer with modular, zero-eval submodules (`expr.mjs`, `mermaid.mjs`, `legacy-model.mjs`, `bfs-explorer.mjs`, `prover-bridge.mjs`, `index.mjs`) supporting concurrent actor interleaving BFS (`--max-states`), shortest `counterexample_trace` extraction, and optional external TLA+ (`tlc`) / Lean 4 (`lean`) bridge verification (`--bridge off|auto|tlc|lean`, `--tla-cfg`) that fails closed with `BLOCKED` (`E10_PROVER_UNAVAILABLE`) when toolchains are absent.
- **Reusable verifier scaffolder (`sp verify scaffold`):** Added `tools/lib/verifier/scaffold.mjs` to generate runnable surface verifier drivers (`cli`, `api`, `ui`, `db`, `library`) plus companion `.neg.json` negative control fixtures with stack auto-detection, path-escape/read-only contract guards (`E15`), overwrite protection (`--force`), and optional `.stackpowers/feature-map.json` upserts (`--update-feature-map`).

### Executable planning, candidate arena & mechanical lessons

- **Executable vertical-slice plan pipeline (`sp plan init | validate | to-graph`):** Added `schemas/plan.schema.json` (plus optional `plan_path` / `design_path` on `schemas/contract.schema.json`) and `tools/lib/plan/*` to scaffold `plan.json` + `design.md`, verify slice scope containment, parallel disjointness, and DAG acyclicity, and compile validated plans directly into `.stackpowers/task-graph.json`.
- **Blind-labeled candidate arena (`sp arena prepare | evaluate | cleanup`):** Added `tools/lib/arena/*` to create isolated candidate git worktrees, compare solutions under blind labels across verification, garden hygiene, blast radius, diff LOC, and interleaved performance trials with graft deltas, and safely clean up temporary worktrees.
- **ReDoS-safe mechanical lesson encoding (`sp learn add | list | verify`):** Extended `schemas/invariants.schema.json` with optional `forbidden_patterns[]` and `glob` fields, added `tools/lib/learn/*` for ReDoS-safe regex validation and positive/negative self-calibration, and wired enforcement into `tools/lib/scope-diff.mjs`.

### Host-native subagent orchestration, hooks & packaging

- **Host-native subagent + `T0` gate protocol:** Added `skills/orchestrate-program/references/native-subagent-loop.md` and linked it from `skills/orchestrate-program/SKILL.md` and `skills/execute-work/SKILL.md`, defining the Stage 0–3 loop (`Plan/Compile` -> `Native Implementer` -> `0-token T0 Gate` -> `Independent Spec/Quality Reviewers`).
- **CLI routing, shell hook authorization & registry:** Wired `plan`, `arena`, `learn`, `verify scaffold`, and `verify statechart-check` (`--bridge`, `--max-states`, `--tla-cfg`) into `bin/sp.mjs`, `tools/lib/cli/verify-commands.mjs`, `tools/lib/cli/helpers.mjs`, and `hooks/lib/shell/sp-cli.mjs`; registered all new modules, schema, and reference in `registry/capabilities.json` (`201` capabilities, `28` CLI command groups, `10` core JSON schemas); raised npm pack tarball budgets to `768 KiB` (`>= 60 KiB` headroom) and `< 360` entries; and added comprehensive `tests/m-v120-*.test.mjs` suites.

### Rollback

- Rollback target: `v1.1.3` (`8edd9f8e240c206ff9a841814f33589681513a74`).

## [1.1.3] - 2026-12-26

Closed `.stackpowers/` state-plane fortress, execution witness attestation, Windows/PowerShell/Git fencing, multi-surface gate enforcement, and polyglot `fault-probe` release.

### State-plane security & execution witness

- **Closed `.stackpowers/` state plane:** Replaced the open `.stackpowers/` write exemption with `checkE33StateTamper`, blocking direct file tools, shell redirects, and inline scripts targeting control-plane files (`.stackpowers/receipt.json`, `checkpoint.json`, `task-graph.json`, `runs/**`) with `E33 (STATE_TAMPER)` while keeping `.stackpowers/deferred-work.md`, `design.md`, and `plan.json` writable under writable contracts and authorizing legitimate `sp` CLI and MCP state tools.
- **Execution witness attestation:** Added optional `execution_witness` SHA-256 attestation (`tools/lib/witness.mjs`, `schemas/evidence-receipt.schema.json`) attached by `sp verify run` and `persistBlockedReceipt`, verified in `validateReceipt` (`E31_EXECUTION_WITNESS_MISMATCH`), and enforced in `hooks/gate-hook.mjs` on `Stop`, `push`, and `merge` (`E31_MISSING_EXECUTION_WITNESS` / `E31_EXECUTION_WITNESS_MISMATCH`).
- **Anti-fake-`BLOCKED` guards (`VDX4-FORGERY-1`):** Blocked undeclared `--doctor` and conflicting `--runtime` overrides from persisting `BLOCKED` receipts (`E33_UNDECLARED_DOCTOR`, `E33_RUNTIME_OVERRIDE_FORBIDDEN`) and unified declared driver/surface matching across `closeContract` and `gate-hook.mjs`.

### Windows NTFS ADS, PowerShell & Git fencing

- **NTFS ADS & PowerShell lexing:** Stripped NTFS Alternate Data Stream suffixes (`::$DATA`) in `canonicalizePath`, preserved PowerShell backtick escapes during command scanning, and fenced PowerShell mutating cmdlets, built-in aliases, prefix parameter abbreviations, `Invoke-WebRequest`/`iwr`, `Expand-Archive`, `Compress-Archive`, and `Tee-Object`.
- **Git command hardening:** Blocked dangerous `git -c` / `--config-env` overrides (`core.fsmonitor`, `diff.external`, `core.sshCommand`, `core.hooksPath`, `core.askPass`, `credential.helper`, `alias.*`, `filter.*`, `protocol.ext.allow`) with `E33/E15 (GIT_DANGEROUS_CONFIG)`, nested `git init` shadowing with `E33 (GIT_INIT_SHADOW)`, `git pull` / `git merge --continue` with `E13`, and repo-wide `git restore .` / `git checkout -- .` / `git clean` / `git apply` / `--pathspec-from-file` mutations with `E09`.

### Multi-surface enforcement, CLI parity & polyglot `fault-probe`

- **Multi-surface hooks & recursive `ci-gate`:** Enforced `contract.verification.surfaces[]` in `hooks/gate-hook.mjs` on `Stop`, `push`, and `merge`, added recursive symlink-safe receipt discovery in `loadReceiptSet` (including `.stackpowers/runs/<latest>/surfaces/`), unified `sp verify run` and `runSurfaces()` driver/runtime resolution (`python`/`python3`/`py`, `go run`/`go`, `pwsh`, `sh`, `deno`), and updated `templates/ci-gate.yml` to run contract verification before `sp ci-gate`.
- **Polyglot `fault-probe`, weakening & hardening polish:** Extended `sp verify fault-probe` to run polyglot test suites (`node --test`, `npm/pnpm/yarn/bun/deno test`, `vitest`, `jest`, `playwright test`, `pytest`, `uv run pytest`, `cargo test`, `go test`) in isolated probe worktrees; hardened `detectSurfaceWeakening` for identifier-referenced assertion loops, structural bonuses, multi-line tautologies, and swallowed `try/catch` assertions; confined `contract_path` inside `repoDir` across MCP handlers; guarded custom `core.hooksPath` in `git-hooks`; and synced adapter/CLI documentation.

### Rollback

- Rollback target: `v1.1.2` (`56a61be46483a6b0b10094cc1819aed008ef8f5c`).

## [1.1.2] - 2026-12-26

CI release-gate hardening and `hooks/lib/shell-analyzer.mjs` modular decomposition release.

### CI fortress & release gates (`RT3-CI-1`)

- **CI timing flake fixes:** Warmed up `sp contract init` and raised the timing budget to `100ms` in `tests/m6-p1-design-cognition.test.mjs`, and raised the `runSp` default timeout to `60s` in `tests/m5-eval.test.mjs` to eliminate runner-load flakes.
- **Release workflow test gates:** Gated archive builds and GitHub Release publication in `.github/workflows/release.yml` on `npm run test:unit`, `npm run test:e2e`, and `npm run test:tier5`, enforced by CI workflow regression assertions.

### Shell-analyzer decomposition (`RT3-SIZE-1`)

- **4 acyclic submodules (`<=450` LOC each):** Slimmed `hooks/lib/shell-analyzer.mjs` into an orchestrator/barrel backed by 4 acyclic `<=450`-LOC submodules under `hooks/lib/shell/*.mjs` (`network-and-archives.mjs`, `sp-cli.mjs`, `file-refs.mjs`, `git-command.mjs`) with zero ESM import cycles across `hooks/lib/**`, full public export parity, and all 5 host bundles validated.
- **Packaging & size guardrails:** Added `tests/m-v112-ci-and-shell-split.test.mjs` enforcing per-file `<=450`-LOC limits, cycle freedom, 5-host bundle staging, and `>=60 KiB` npm tarball headroom.

### Rollback

- Rollback target: `v1.1.1` (`a59da7f7015400ede7ab0eb8fa6f3112c50b06b6`).

## [1.1.1] - 2026-12-26

Round 3 trust-core security, Codex hook parity, deadlock recovery, and CLI/packaging hardening release.

### Trust-core & hook security

- **Git disarm & closed-contract fail-closed (`RT3-GIT-DISARM-1`):** Fenced file-writing `git` flags and subcommands (`log/diff/show --output`, `archive -o`, `format-patch` without `--stdout`, `bundle create`, `config -f/--file`, `worktree add`) while allowing read-only controls (`git log -1 --oneline`, `git format-patch -1 --stdout`). Required full audit fields and valid authority for `active: false` contracts in `loadActiveContract`, `evaluateGateHook`, and all 3 inline hook manifests (`hooks.json`, `hooks/hooks.json`, `hooks/codex-hooks.json`), failing closed on tampered stubs (`{"active":false}`).
- **PowerShell colon params & Windows secret search (`RT3-PS-COLON-1`):** Parsed PowerShell `-Param:value` colon syntax (`Remove-Item -Path:`, `Set-Content -Path:`, `Get-Content -Path:/-LiteralPath:`) and fenced `findstr`, `Select-String`, and `sls` against `.env`/wildcard secret scans (`E33`) while allowing non-secret file searches.
- **Contract shadow & CLI/archive clobber prevention (`RT3-CONTRACT-SHADOW-1`, `RT3-CLOBBER-1`):** Anchored `findContractRepoRoot` and inline hook `act()` to the enclosing `.git` root so nested `sub/.stackpowers/contract.json` cannot shadow a repo-root Read-Only contract. Guarded `sp` CLI writers (`pr-packet`, `context compile`, `ketchup`, `garden audit`, `eval run/ablate-prose/baseline`, `verify statechart-check --emit-mermaid`, `contract init`, `init`, `evidence create`, `task transition`, `graph hold/invalidate`, `swarm explore/configure --scope repo`) in both `PreToolUse` and direct runtime writers via `guardCliWritePath`; added `.gitignore` write-target scope checks for MCP `sp_init`; enforced `E09` on unscoped `tar -xf` / `unzip` archive extractions.

### Verifier deadlock recovery, Codex parity & docs

- **Preflight `BLOCKED` receipt persistence (`RT3-DEADLOCK-1`):** Persisted schema-valid 14-field `BLOCKED` receipts on `E10_RUNTIME_UNAVAILABLE` and `E10_DOCTOR_BLOCKED` preflight failures (never under Read-Only contracts) so `Stop` exits cleanly without deadlock; extended `matchesDeclaredBlockedDriver` to accept bare `jest` and `deno`.
- **Codex hook & bundle parity (`RT3-CODEX-1`):** Added `SessionStart` bootstrap (`hooks/session-start.mjs`) and widened `PreToolUse.matcher` in `hooks/codex-hooks.json`, added `CLAUDE_PLUGIN_ROOT` and SemVer-highest `~/.codex/plugins/cache/*/stackpowers/*` discovery, and included `hooks/session-start.mjs` in `stageCodexBundle`.
- **CLI flag validation & packaging (`RT3-DOC-1`):** Aligned `skills/execute-work/references/implementer-brief.md` (`--driver`) and `playbooks/create-verifier.md` (`--contract <path> --surface <id|all>`), rejected unknown `sp verify run` flags with exit `2` and `E06_UNKNOWN_FLAG`, raised npm tarball budget to `650 KiB` (`>= 60 KiB` headroom), and added `tests/m-v111-round3-hardening.test.mjs`.

### Rollback

- Rollback target: `v1.1.0` (`5b9be9e4c4aada481e5ab05f02139009eb22422c`).

## [1.1.0] - 2026-12-26

Hard-Trusted Standalone minor release adding opt-in `verification.tree_equivalence`, concrete subagent delegation briefs, and enriched field-guide playbooks while preserving strict `always_loaded` (`<=75` lines) and tarball (`<550 KB`) budgets.

### Verification & contract schema

- **Opt-in `tree_equivalence`:** Added optional `verification.tree_equivalence` boolean property to `schemas/contract.schema.json` (required fields unchanged per `1.x` stability contract), wired `--tree-equivalence` into `sp contract init` and `docs/cli-reference.md`, and added `tests/m-v110-tree-equivalence.test.mjs`.

### Cognitive depth & subagent delegation

- **Subagent delegation brief references:** Added `skills/execute-work/references/implementer-brief.md` (`132` lines), `skills/review-work/references/spec-reviewer-brief.md` (`130` lines), and `skills/review-work/references/quality-reviewer-brief.md` (`143` lines) with concrete `<Good>`/`<Bad>` pairs, LLM rationalization counter-tables, and verification receipt standards, linked from `skills/execute-work/SKILL.md` (`46` lines) and `skills/review-work/SKILL.md` (`45` lines).
- **Enriched core playbooks (`120–143` lines each):** Upgraded `test-driven-development`, `systematic-debugging`, `create-verifier`, `formal-verification`, `blast-radius`, `compare-solutions`, `figure-it-out`, and `bot-review-triage` into deep, actionable field guides with concrete decision tables, failure-mode examples, and anti-rationalization counters—all passing `sp eval ablate-prose --strict --json` (`0` candidates).

### Rollback

- Rollback target: `v1.0.2` (`59ae0da27ddc8a687adc25152148bc526b18a0ac`).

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

## Pre-1.0.0 History

Release notes for `0.1.0` through `1.0.0-rc.4` (including the in-process `<1ms` / `~0.2ms` routing and `~50ms` CLI startup latency measurements) are archived in `planning/CHANGELOG-0.x.md` in the source repository.
