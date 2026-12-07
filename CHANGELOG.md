# Changelog

All notable changes to Stackpowers are documented in this file.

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
