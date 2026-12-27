# Upstream Provenance, License Notices & Capability Matrix

Stackpowers synthesizes engineering workflows, verification discipline, and plugin packaging from two primary open-source foundations and four supporting references. No upstream repository is vendored wholesale. Adapted code in `.opencode/plugins/stackpowers.js` preserves upstream MIT notices verbatim; all other modules are original implementations.

## 1. Primary Foundations (MIT)

### 1.1 `obra/superpowers`
- **Repository:** `https://github.com/obra/superpowers`
- **Pinned Snapshot:** `7.0.2`, commit `22f0b463e7a5e579904dd6211a520321035526f7` (`2026-11-03`)
- **Adapted Scope:** `.opencode/plugins/stackpowers.js` adapts frontmatter stripping, bootstrap injection, and child-session deduplication under MIT. Notice preserved in `.opencode/plugins/stackpowers.js` and [LICENSE](LICENSE).
- **License:** MIT License (`Copyright (c) 2025 Jesse Vincent`)
  ```text
  MIT License

  Copyright (c) 2025 Jesse Vincent
  ```

### 1.2 `cursor/plugins/pstack`
- **Repository:** `https://github.com/cursor/plugins/tree/main/pstack`
- **Pinned Snapshot:** `0.15.50`, commit `ee0b0d82edfc0b352f78943a4703b7866d0f98e6`
- **Adapted Scope:** Zero copied code; conceptual influence only (all skills, playbooks, schemas, and `T0` Node CLI modules are original). Verify upstream `LICENSE` directly before any literal code reuse.

## 2. Supporting References

| Reference | Repository | Influence |
|---|---|---|
| **Matt Pocock** | `https://github.com/mattpocock/skills` | Deep modules, deletion test, vertical slices, domain glossary, state-based routing (`ask-matt`). |
| **Addy Osmani** | `https://github.com/addyosmani/agent-skills` | Concise skill anatomy, progressive adoption, test/threshold weakening checks, lexical + behavioral evals. |
| **BMAD Method** | `https://github.com/bmad-code-org/bmad-method` | Progressive rigor, composable review lenses, deferred-work backlog (no `bmad-loop` runtime). |
| **GitHub Spec Kit** | `https://github.com/github/spec-kit` | Project constraints, requirement checklists, read-only drift analysis, executor hints. |

## 3. Explicit Exclusions

1. No proprietary outer-loop bots (Grok Bot, Slack/X ingestion, cloud-bot org charts).
2. No anecdotal upstream ratios treated as SLAs.
3. No mandatory SDLC ceremony on small `direct` tasks (`E01`).
4. No hardcoded retry counts or single-model dogma without eval evidence.
5. No standalone workflow daemon/server; reuse host shells, worktrees, subagents, and CI.
6. No unrequested refactors from reading references (`E29`).

## 4. Capability Matrix

Decisions: `inherit | merge | improve | replace | exclude | extend`

| Capability | Upstream Source | Decision | Target | Verification |
|---|---|---|---|---|
| Entrypoint & router (`using-stackpowers`) | `obra/superpowers`, `pstack`, Addy, Matt | merge | `skills/using-stackpowers/`, `tools/lib/trigger-lint.mjs` | `E01`, `E15`, `E18`, `E22`, `E28` |
| Multi-host manifests & Node-only hooks | `obra/superpowers` | improve | `.claude-plugin/`, `plugin.json`, `hooks.json`, `.codex-plugin/`, `.opencode/`, `hooks/` | `sp validate --strict` |
| Registry (`capabilities.json`) | `obra/superpowers`, `pstack` | extend | `registry/capabilities.json`, `schemas/capabilities.schema.json` | `E22`, `E23` |
| Durable contract & framing | `obra/superpowers`, Spec Kit, `pstack` | merge | `schemas/contract.schema.json`, `skills/frame-task/` | `E16`, `E18` |
| Real-product verification & feature map | `pstack` | inherit | `templates/feature-map.json`, `skills/design-verification/` | `E04`, `E06`, `E19` |
| 14-field Evidence Receipt & freshness | `pstack`, `obra/superpowers` | extend | `schemas/evidence-receipt.schema.json`, `tools/lib/evidence.mjs` | `E07`, `E31` |
| Gate integrity & weakening guard | Addy, `obra/superpowers`, `pstack` | improve | `tools/lib/gate.mjs`, `skills/review-work/` | `E05`, `E31` |
| 2-fail premise breaker (`attack-the-premise`) | `pstack` | inherit | `tools/lib/gate.mjs`, `principles/attack-the-premise.md` | `E03` |
| Proprietary bots / `bmad-loop` / Spec Kit engine | `pstack`, `bmad-loop`, `spec-kit` | exclude | Excluded (plugin + `T0` CLI only) | `E10` |

### 4.1 M2 Core Skills (5)
- `frame-task` (merge: `superpowers`, Spec Kit, `pstack`) -> `skills/frame-task/SKILL.md` (`E01`, `E16`, `E18`, `E28`)
- `design-architecture` (merge: `pstack`, Matt, Spec Kit, `superpowers`) -> `skills/design-architecture/SKILL.md` (`E01`, `E02`, `E29`, `E30`)
- `design-verification` (improve: `pstack`) -> `skills/design-verification/SKILL.md`, `tools/lib/verifier-runner.mjs` (`E04`–`E07`, `E19`, `E21`, `E31`)
- `execute-work` (merge: `superpowers`, `pstack`, Matt) -> `skills/execute-work/SKILL.md` (`E01`, `E03`, `E05`, `E09`, `E10`, `E15`, `E17`, `E30`)
- `review-work` (merge: `superpowers`, `pstack`, BMAD) -> `skills/review-work/SKILL.md`, `tools/lib/scope-diff.mjs` (`E02`, `E12`, `E15`, `E17`, `E20`, `E25`)

### 4.2 M2 Core & Route Playbooks
- Core (`playbooks/`): `architecture-spike`, `test-driven-development`, `systematic-debugging` (merge); `create-verifier`, `maintain-verifier` (inherit); `formal-verification`, `blast-radius`, `deslop`, `compare-solutions` (improve).
- Routes (`playbooks/`): `route-investigation` (extend); `route-bug-fix`, `route-feature`, `route-review-only` (merge); `route-refactor`, `route-performance` (improve); `route-verifier-maintenance` (inherit).

### 4.3 M2 Principles, Lenses & Roles
- Principles (`principles/*.md`) & `principles/policies.md`: inherit/merge/improve from `pstack`, `superpowers`, Matt, Addy, BMAD (`E01`–`E31`).
- 9 Lenses (`lenses/*.md`) & 7 Roles (`roles/*.md`): merge/improve from BMAD, `superpowers`, `pstack`, Matt (`E02`, `E04`, `E05`, `E09`, `E10`, `E12`, `E13`, `E16`, `E17`, `E20`).

### 4.4 M3 Context, Reasoning Routing & Host Adapters
- `checkpoint-engine` & `checkpoint-resume` (improve: `pstack`, `superpowers`) -> [checkpoint.mjs](tools/lib/checkpoint.mjs), [checkpoint-resume.md](playbooks/checkpoint-resume.md) (`E08`)
- `context-compiler` (improve: `pstack`) -> [context-compiler.mjs](tools/lib/context-compiler.mjs) (`E08`)
- `budget-router` & `model-routing` (extend: `pstack`) -> [budget.mjs](tools/lib/budget.mjs), [model-routing.md](playbooks/model-routing.md) (`E10`, `E11`, `E21`, `E24`)
- `execution-routing` (improve: Spec Kit, `pstack`) -> [execution-routing.md](playbooks/execution-routing.md) (`E05`, `E10`, `E21`, `E30`)
- Host Adapters (improve/exclude: `superpowers`) -> [MATRIX.md](adapters/MATRIX.md) plus `adapters/claude/README.md`, `adapters/agy/README.md`, `adapters/codex/README.md`, `adapters/opencode/README.md`, `adapters/cursor/README.md` (`E10`, `E23`)

### 4.5 M4 Multi-Task Orchestration, Shipping & Optional Integrations
- `orchestrate-program` (merge/improve: `pstack`, `superpowers`) -> [SKILL.md](skills/orchestrate-program/SKILL.md), [route-program-orchestration.md](playbooks/route-program-orchestration.md), [route-autonomous-run.md](playbooks/route-autonomous-run.md) (`E08`–`E10`, `E26`, `E27`, `E30`)
- `finish-work` (merge/improve: `superpowers`, `pstack`) -> [SKILL.md](skills/finish-work/SKILL.md), [route-pr-finishing.md](playbooks/route-pr-finishing.md), [ship-pr-stack.md](playbooks/ship-pr-stack.md) (`E07`, `E10`, `E13`, `E26`, `E27`, `E31`, `E32`)
- `task-graph` & `integration-engine` (extend: `pstack`, `superpowers`) -> [task-graph.mjs](tools/lib/task-graph.mjs), [integration.mjs](tools/lib/integration.mjs), [sp.mjs](bin/sp.mjs)
- 7 Optional Integrations (inherit/extend: `pstack`) -> [README.md](integrations/README.md) (`forge`, `browser`, `code-intelligence`, `issue-tracker`, `observability`, `database`, `documentation`; read-only default, `"unavailable"` telemetry, `E10`)

### 4.6 M5 Continuous Improvement, Evals, Release Packaging & Docs
- `improve-workflow` (improve/extend: `pstack`, `superpowers`, Addy) -> [SKILL.md](skills/improve-workflow/SKILL.md), [evaluate-workflow.md](playbooks/evaluate-workflow.md), [route-workflow-eval.md](playbooks/route-workflow-eval.md), [capabilities.json](registry/capabilities.json) (`E11`, `E14`, `E21`, `E22`, `E30`)
- `eval-runner` & `E01`–`E33` (extend: `pstack`, Addy) -> [eval-runner.mjs](tools/lib/eval-runner.mjs), `evals/scenarios.json`, `evals/baseline-comparison.mjs`, `evals/live-host-runner.mjs`
- `package-release` (improve: `superpowers`) -> [package-release.mjs](tools/package-release.mjs) (unified + clean per-host bundles, deterministic `SHA256SUMS.txt` & `release-manifest.json`, honest host status)
- Docs & Changelog (extend) -> [architecture.md](docs/architecture.md), [cli-reference.md](docs/cli-reference.md), [host-compatibility.md](docs/host-compatibility.md), [release-and-packaging.md](docs/release-and-packaging.md), [CHANGELOG.md](CHANGELOG.md)

### Milestone M6+ (`poteto/pstack` & Lauren Tan Control-Hierarchy Synthesis)
- Opt-in `PreToolUse`/`Stop`/`PreCompact` Gate Hooks (extend) -> `hooks/gate-hook.mjs`, `hooks/hooks.json`, `hooks/codex-hooks.json`, `hooks.json` (in-process `<1ms` (~0.2ms; ~50ms for subprocess CLI hooks on Windows) no-contract fast-exit with `{}`).
- Unified `diff-core.mjs` & Polyglot `fault-probe` (replace/improve) -> [diff-core.mjs](tools/lib/diff-core.mjs), [fault-probe.mjs](tools/lib/fault-probe.mjs), [gate.mjs](tools/lib/gate.mjs), [scope-diff.mjs](tools/lib/scope-diff.mjs) (`E05`, `E19`, `E20`).
- Polyglot 5-Phase `verifier-runner`, `garden`, `contract init`, `perf vet`, `ketchup`, `prose-ablation`, `statechart-check`, `plan`, `arena`, `learn`, `trace`, `swarm` (improve/extend) -> [verifier-runner.mjs](tools/lib/verifier-runner.mjs), [garden.mjs](tools/lib/garden.mjs), [contract-init.mjs](tools/lib/contract-init.mjs), [perf-vet.mjs](tools/lib/perf-vet.mjs), [ketchup.mjs](tools/lib/ketchup.mjs), [prose-ablation.mjs](tools/lib/prose-ablation.mjs), [statechart-check.mjs](tools/lib/statechart-check.mjs), [swarm-runner.mjs](tools/lib/swarm-runner.mjs).
