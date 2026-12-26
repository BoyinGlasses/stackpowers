![Stackpowers: Verification-first engineering for coding agents](https://raw.githubusercontent.com/BoyinGlasses/stackpowers/main/assets/banner.png)

# Stackpowers

A plugin, skill catalog, and deterministic CLI for coding agents (`Claude Code`, `Antigravity`, `Codex CLI`, `OpenCode`, and static-packaged `Cursor`).

Describe your goal once in plain language. [using-stackpowers](skills/using-stackpowers/SKILL.md) selects the lightest workflow that fits the task's risk, runs mechanical checks outside the LLM with [bin/sp.mjs](bin/sp.mjs), and blocks completion until fresh proof passes on the real product.

Stackpowers is pure Node.js (`>=20`) ESM with zero external runtime dependencies. It ships no daemon, background scheduler, HTTP server, task database, or model proxy; your host coding agent provides sessions, models, subagents, and shell execution.

## Why Stackpowers

Coding agents tend to break down in the same few ways:

- Small edits get buried under multi-phase specs and planning ceremony, while risky changes skip architecture or baseline checks.
- Mocked unit tests turn green even when the real CLI, API, or UI fails.
- Agents add speculative abstractions outside the request, weaken failing assertions, or self-approve their own diffs to close a task.
- Expensive reasoning turns get spent running deterministic checks that a local script can enforce in milliseconds.
- Long sessions drop constraints across compactions, or parallel workers collide on the same branch.

Stackpowers builds on [`obra/superpowers`](https://github.com/obra/superpowers) and [`cursor/plugins/pstack`](https://github.com/cursor/plugins/tree/main/pstack) (plus targeted patterns from Matt Pocock, Addy Osmani, BMAD Method, and GitHub Spec Kit) and turns those safeguards into progressive skills backed by the `sp` CLI.

## Quickstart

Requires Node.js `>=20`. You do not need `npm install`.

### Claude Code

```text
/plugin install stackpowers --marketplace BoyinGlasses/stackpowers
```

Load a local checkout during development:

```bash
claude --plugin-dir /path/to/stackpowers
```

### Antigravity (`agy`)

Validate or load the plugin from the repository root (`plugin.json`, `hooks.json`, `rules/stackpowers.md`, `skills/`):

```bash
agy plugin validate /path/to/stackpowers
```

### Codex CLI

Manifests live at `.codex-plugin/plugin.json` and `.agents/plugins/marketplace.json`. The plugin manifest sets `"skills": "./skills/"` and `"hooks": "./hooks/codex-hooks.json"` so Codex loads Stackpowers skills directly without executing Claude's `hooks/hooks.json`. After refreshing a manual local install, review all three hooks (`SessionStart`, `PreToolUse`, `Stop`) in **Settings > Hooks**. See `adapters/codex/README.md` for verification and limitations.

### OpenCode

`package.json`, `index.js`, and `.opencode/plugins/stackpowers.js` export dual V1 (`StackpowersPlugin`) and V2 (`setup`) ESM hooks. Static imports and hook transforms pass local Node unit tests, while live OpenCode CLI execution remains `unverified-live` (see [Host support](#host-support)).

### Standalone CLI (`sp`)

Run the deterministic `T0` checks directly from any checkout:

```bash
node bin/sp.mjs validate --strict --json
node bin/sp.mjs route-preflight --prompt "Fix CSV quoting bug in export CLI" --json
```

### Optional Stdio MCP Server (`sp mcp`)

Any MCP-capable host (Cursor, Claude Code, Antigravity, Codex, OpenCode) can invoke 9 deterministic `T0` tools over stdio with zero dependencies and no background daemon: 6 core tools (`sp_init`, `sp_doctor`, `sp_contract_status`, `sp_verify_run`, `sp_scope_review`, `sp_gate_evaluate`) and 3 experimental tools (`sp_checkpoint_save`, `sp_checkpoint_reconcile`, `sp_ketchup`). Inspect the tool catalog with `node bin/sp.mjs mcp --list-tools --json`, or configure `.mcp.json`:

```json
{
  "mcpServers": {
    "stackpowers": {
      "command": "node",
      "args": ["/path/to/stackpowers/bin/sp.mjs", "mcp", "--repo", "."]
    }
  }
}
```

## How it works

You do not need to memorize sub-skills or phase names. Start from [using-stackpowers](skills/using-stackpowers/SKILL.md) with a normal request:

```text
Use stackpowers to fix RFC-4180 quoting in the CSV export CLI and verify the real binary output.
```

The 10-step adaptive router classifies the request into one of [11 task routes](skills/using-stackpowers/references/routes.md) (`investigation`, `bug-fix`, `feature`, `refactor`, `performance`, `verifier-maintenance`, `review-only`, `pr-finishing`, `autonomous-run`, `program-orchestration`, `workflow-eval`) and chooses one of [5 progressive rigor modes](skills/using-stackpowers/references/rigor-modes.md):

| Rigor mode | Used for | What runs |
|---|---|---|
| `direct` | Typo fix, small obvious edit, factual question | Minimal direct check; skips contracts, design docs, and panels. |
| `verified` | Standard bug fix, feature slice, refactor, PR review | Task contract with `non_goals`, real-path proof, deterministic scope and gate checks. |
| `engineered` | Unclear interfaces, performance work, high blast radius | Spike or architecture boundaries, measured baseline, independent verification. |
| `orchestrated` | Interdependent multi-task or multi-branch work | Dependency DAG, one active writer per branch, 10-field checkpoints, ready queue. |
| `product-engineering` | High stakeholder ambiguity or multi-team delivery | Requirement traceability, convergence checks, multi-actor signoff. |

### Core guardrails

Non-trivial tasks keep durable state outside chat history under `.stackpowers/` (`contract.json`, `feature-map.json`, `checkpoint.json`, `task-graph.json`, `deferred-work.md`), while per-run logs and receipts stay gitignored under `.stackpowers/runs/`.

Five rules stay active across skills and CLI gates:

1. Keep the user's original `intent` separate from revisable plans and explicit `non_goals`. Report unrelated findings in the reply. Write `deferred-work.md` only when task-state edits are authorized.
2. Acceptance requires a 14-field Evidence Receipt bound to a clean `git HEAD` commit SHA (dirty trees stamp `working-tree@<HEAD>` and never satisfy commit-bound freshness), `contract_revision`, and `verifier.revision`, with in-repo artifact paths and driver-executed negative controls. `INCONCLUSIVE` and `BLOCKED` verdicts never satisfy `PASS`.
3. `sp scope review` and `sp gate evaluate` inspect working-tree diffs or fall back to `HEAD~1..HEAD` on clean repos, rejecting out-of-scope changes, deleted or env-guarded assertions, loosened thresholds, and owner self-approval while preserving behavior-equivalent loop refactors. Two failed patches sharing the same causal premise trigger `attack-the-premise` until a passing discriminating premise test clears the lock.
4. A route selects a method, not a permission. A read-only proposal does not create a contract, and `merge-ready` does not authorize merging. Inspect the [contract preview](docs/cli-reference.md#preview-task-permissions) before starting work.
5. Deterministic work runs in local `T0` Node tools, saving model turns for semantic decisions. Missing host capabilities degrade transparently or return `BLOCKED`, and unmeasured token or cost fields stay literal `"unavailable"` instead of `0`.

## Skills and CLI

### Core skills (9)

Stackpowers pairs 9 progressive-disclosure skills with 28 playbooks (`playbooks/`), 20 engineering principles plus `policies.md` (`principles/`), 9 review lenses (`lenses/`), and 7 logical roles (`roles/`), indexed across 215 entries in the full `registry/capabilities.json`. Every `SKILL.md` keeps YAML frontmatter limited to `name` and `description` for cross-host compatibility.

| Skill | Responsibility |
|---|---|
| [using-stackpowers](skills/using-stackpowers/SKILL.md) | Adaptive 10-step router selecting route, rigor mode, and stopping boundary. |
| [frame-task](skills/frame-task/SKILL.md) | Capture immutable `intent`, `non_goals`, acceptance checks, and blocking ambiguities. |
| [design-architecture](skills/design-architecture/SKILL.md) | Deep module boundaries, vertical slices, falsifying spikes, and drift checks. |
| [design-verification](skills/design-verification/SKILL.md) | Feature maps, real-product verification drivers, negative controls, and SHA-bound receipts. |
| [execute-work](skills/execute-work/SKILL.md) | Minimal patches via TDD, root-cause debugging, premise checks, and safe refactoring. |
| [review-work](skills/review-work/SKILL.md) | Read-only Missing/Extra/Misunderstood diff audit, blast radius, and selective review lenses. |
| [orchestrate-program](skills/orchestrate-program/SKILL.md) | Multi-task dependency DAGs, branch locks, stall detection, and downstream invalidation. |
| [finish-work](skills/finish-work/SKILL.md) | Fresh `HEAD` receipts, CI and trunk ancestry checks, PR stack shipping, and post-merge audits. |
| [improve-workflow](skills/improve-workflow/SKILL.md) | Frozen eval benchmarks, honest baseline comparisons, skill linting, and `T0` automation levers. |

### Deterministic CLI (`bin/sp.mjs`)

[bin/sp.mjs](bin/sp.mjs) exposes 28 command groups with uniform exit codes (`0` pass/valid, `1` fail/drift/rejected, `2` blocked/inconclusive/usage error), non-mutating `--dry-run`, layered `--help` examples, and `--json` output. See [docs/cli-reference.md](docs/cli-reference.md) for command groups and JSON schemas. Use `node bin/sp.mjs --help` for flags.

| Group | Commands | What it checks or produces |
|---|---|---|
| Onboarding, validation, routing, contracts, and MCP | `init`, `doctor`, `mcp`, `validate`, `route-preflight`, `contract` | External-repo `.stackpowers/` setup and stack detection, unified Node/git/CLI/host/hook health check, optional thin stdio MCP server exposing 9 `T0` tools, unified and 5-host manifests, 2-key `SKILL.md` frontmatter, bundle link validation, Windows-safe `node` hooks, trigger overlap, English/Vietnamese intent and explicit task permissions. |
| Verification, gates, perf, and arena | `verify`, `evidence`, `gate`, `scope`, `perf`, `arena` | Reusable verifier scaffolding (`verify scaffold`), polyglot 5-phase drivers (`--runtime`, `--doctor`, `--cleanup`), route-aware `fault-probe`, `check-drift`, bounded interleaving `statechart-check` with optional TLA+/Lean bridge, 14-field receipts, `<1,500 LOC` `diff-core` scope/gate checks, 7-gate `sp perf vet`, and blind-labeled `sp arena` candidate bake-offs. |
| Context, budget, trace, gardening, and lessons | `checkpoint`, `context`, `budget`, `trace`, `garden`, `learn` | 10-field checkpoints, bounded worker briefs, `context recall --git` (`[record]`/`[inference]`/`[unrecorded]`), `T0`–`T4` budget routing, `sp trace summary` + `sp trace diagnose` session forensics (`E03`/`E09`/`E33` hotspots and concrete `recommended_levers[]`), read-only `sp garden audit` contagion & fault-cluster queues, and ReDoS-safe self-calibrated `sp learn` mechanical invariants. |
| Planning, orchestration, shipping, and worker control | `plan`, `task`, `graph`, `integration`, `ketchup`, `swarm` | Schema-validated vertical-slice plans compiled into acyclic 10-state DAGs (`sp plan`), Andon `sp graph hold`, `decisions.tsv` side-effect liveness, `<100-word` `sp ketchup` One-Way Door briefs, live `gh` PR probing (`--pr`) + Smart Rebase (`--smart-rebase`), and [cross-harness workers](playbooks/cross-harness-swarm.md). |
| Evaluations and prose ablation | `eval` | `E01` to `E33` deterministic control suite (`list`, `run`), guardrail baseline comparison (`baseline`), and 3-arm `/no-prose` ablation (`ablate-prose`). |

## Host support

The table below describes **historical host coverage**, not a live run of the current release. A manifest validator or fixture can check installation and hook behavior without calling a model. `BLOCKED` never counts as `PASS`.

| Host | Status | Packaging files | Verified notes | Guide |
|---|---|---|---|---|
| Claude Code (`claude`) | `manifest-and-hook-validated` (`2.1.355`) | `.claude-plugin/{plugin,marketplace}.json`, `hooks/hooks.json`, `hooks/session-start.mjs` | `claude plugin validate --profile directory --strict --json .` exits `0` (`0` errors, `0` warnings) and `hooks/session-start.mjs` emits `hookSpecificOutput`-only payload. Live LLM session in `evals/transcripts/claude-session.json` recorded `verdict: "BLOCKED"` due to `401 authentication_failed` (`BLOCKED != PASS`, telemetry `"unavailable"`), awaiting an authenticated isolated rerun. | `adapters/claude/README.md` |
| Antigravity (`agy`) | `manifest-and-hook-validated` (`1.6.4`, `unverified-live`) | `plugin.json`, `hooks.json`, `rules/stackpowers.md`, `hooks/session-start.mjs` | `agy plugin validate --json .` exits `0` (`0` errors). Co-hosted Claude `hooks/hooks.json` produces 1 warning at repo root under `--strict`; the `hosts/agy` release bundle excludes it and passes `--strict` with `0` warnings. Prior `481c5a6` transcript was purged pending a fresh isolated live session (unrun telemetry `"unavailable"`). | `adapters/agy/README.md` |
| Codex CLI (`codex`) | `manifest-and-hook-validated` (`0.177.3`, `unverified-live`) | `.codex-plugin/plugin.json`, `.agents/plugins/marketplace.json` | `"hooks": "./hooks/codex-hooks.json"` selects local SessionStart/PreToolUse/Stop hooks (fixture-tested). Prior `481c5a6` transcript was purged pending a fresh isolated live session (unrun telemetry `"unavailable"`). `multi_agent` is deprecated and `codex plugin list` timed out locally (`>60s`). | `adapters/codex/README.md` |
| OpenCode (`opencode`) | `unverified-live` (`v2.5.1` binary probed) | `package.json`, `index.js`, `.opencode/plugins/stackpowers.js` | Dual V1/V2 ESM exports pass local Node unit tests; CLI binary presence is probed dynamically via `sp doctor`; semantic routing returns exit `2` (`BLOCKED`) until live OpenCode transcripts exist (unrun telemetry `"unavailable"`). | `adapters/opencode/README.md` |
| Cursor (`cursor`) | `unverified-live` (`static-packaged`; live CLI `unsupported`) | `.cursor-plugin/plugin.json`, `.cursor/rules/stackpowers.mdc` | `hosts/cursor` stages static plugin & `.mdc` rule; `route-preflight` reports `unsupported` and `budget route` exits `2` (`BLOCKED`) until live Cursor transcripts exist. | `adapters/cursor/README.md` |

Full 8-area capability breakdown, verification scope limits (including offline orchestration/forge boundaries and purged stale `481c5a6` transcripts), and fallback rules: [adapters/MATRIX.md](adapters/MATRIX.md) and [docs/host-compatibility.md](docs/host-compatibility.md).

## Verification, evals, and releases

Run the full test suite (unit + E2E + Tier 5 adversarial), targeted test suites, strict manifest validator, and 33-scenario eval suite locally:

```bash
npm test              # runs all suites: unit + E2E + Tier 5 adversarial
npm run test:unit     # unit/module suites (tests/m*.test.mjs)
npm run test:e2e      # end-to-end suites (tests/e2e/*.test.mjs)
npm run test:tier5    # adversarial suite (tests/tier5-adversarial.test.mjs)
npm run validate
node bin/sp.mjs eval run --tier all --json
node bin/sp.mjs eval baseline --json
```

### Guardrail baseline (`eval baseline`)

`sp eval baseline` is a deterministic `T0` guardrail ablation running 6 held-constant checks (`C1` to `C6`) across `fixtures/mini-app-csv`, `fixtures/multi-task-repo`, and `fixtures/shipping-repo`, comparing plain `node --test` (`baseline_unit_only`) against Stackpowers' deterministic CLI checks:

- `baseline_unit_only` caught `1/6` checks (known-bad CSV logic). It missed a mocked false-green CLI failure, overengineered abstractions, owner self-approval, DAG cycles and branch collisions, and unauthorized merge escalation.
- `stackpowers` deterministic tools caught `6/6` checks.
- `sp eval baseline` marks upstream frameworks (`superpowers` and `pstack`) as `not-executed` until controlled live LLM A/B trials run, and keeps unmeasured token and cost metrics as `"unavailable"`. Orchestration (`sp graph`, `sp task`) and shipping (`sp integration`) are currently verified via deterministic `T0` CLI tests and local git repos (live multi-subagent sessions and remote GitHub/GitLab forge PR/CI integration remain unverified offline). Details live in `evals/README.md` and `evals/records/baseline-comparison.json`.

### Release packaging

Stage the unified bundle (including `evals/` and `fixtures/`) and lean per-host bundles. Choose a fresh directory: staging replaces any previous packager outputs there. The native validators do not start model sessions.

```bash
node tools/package-release.mjs --out ../stackpowers-stage --verify-hosts --json
```

For publication, use [the release checklist](docs/release-and-packaging.md#publication-checklist). The maintainer helper builds seven archives from a pinned commit. Its `SHA256SUMS.txt` covers the downloads and release manifest, not the individual staging files.

## Documentation

- [Architecture](docs/architecture.md): plugin-only boundary, five-layer layout, and `.stackpowers/` state model.
- [CLI Reference](docs/cli-reference.md): `sp` commands, key flags, exit codes, and JSON schemas.
- [Host Compatibility](docs/host-compatibility.md) and [Cross-Host Adapter Matrix](adapters/MATRIX.md): live-tested vs manifest-and-hook-validated vs `unverified-live` capabilities and `E10` fallbacks.
- [Release and Packaging](docs/release-and-packaging.md): unified and per-host bundling rules.
- [Stability and SemVer](docs/stability-and-semver.md): frozen `1.x` CLI, schema, export, and hook contracts versus experimental surfaces.
- [Optional Integrations](integrations/README.md): guides for GitHub/GitLab, Playwright, Linear, databases, code intelligence, docs, and observability.
- [Changelog](CHANGELOG.md): release history starting at `0.1.0`.

## License and provenance

MIT License. See [LICENSE](LICENSE) and [UPSTREAM.md](UPSTREAM.md) for pinned upstream SHAs, MIT copyright notices, capability decisions, and explicit exclusions.
