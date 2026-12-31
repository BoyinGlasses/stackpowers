# Stackpowers Architecture

Stackpowers is an adaptive, verification-first agentic engineering plugin framework on Node.js (`>=20`) ESM with zero external runtime dependencies.

## Plugin-Only Boundary

Stackpowers ships only a plugin catalog and deterministic `T0` CLI (`bin/sp.mjs`) — no daemon, background scheduler, task DB, model proxy, or dashboard. The host runtime supplies LLM execution, subagents, shell/worktree sandboxing, forge/CI auth, and wakeups. Missing host capabilities degrade transparently or return `BLOCKED` (`E10`).

## Five-Layer Design

| Layer | Components | Responsibility |
|---|---|---|
| **1. Bootstrap & Hooks** | Host manifests, `hooks/session-start.mjs`, `hooks/gate-hook.mjs`, `hooks/pre-compact.mjs`, [using-stackpowers](../skills/using-stackpowers/SKILL.md) | Use [host native decisions](host-compatibility.md#native-gate-decisions); fast-exit `{}` without an active contract; advisory warnings never grant approval. |
| **2. Knowledge Catalog** | 9 core skills (`skills/`), 30 playbooks (`playbooks/`), 20 principles + [policies.md](../principles/policies.md), 9 lenses (`lenses/`), 7 roles (`roles/`), [capabilities.json](../registry/capabilities.json) | Progressive-disclosure workflows, leaf principles, composable lenses, authority rules, and 2-key `SKILL.md` frontmatter (`name`, `description`). |
| **3. Deterministic `T0` Engine** | [bin/sp.mjs](../bin/sp.mjs) and `tools/lib/` | Zero-dep CLI for validation, contracts, `diff-core.mjs`, polyglot `verify`/`fault-probe`/`statechart-check`/`bisect-polluter`, `garden`, `perf vet`, `ketchup`, `plan`/`arena`/`learn`/`trace`, `gh` PR probing + Smart Rebase, Andon `graph hold`, [cross-harness swarm](../playbooks/cross-harness-swarm.md), and `E01`–`E33` + `/no-prose` evals. |
| **4. Adapters & Integrations** | [MATRIX.md](../adapters/MATRIX.md), `adapters/`, and 7 optional guides (`integrations/`) | Honest cross-host capability mapping (`claude`, `agy`, `codex`, `opencode`, `cursor`) and optional read-only-by-default integrations. |
| **5. Verification & Eval** | `fixtures/`, `tests/`, `tests/e2e/`, `evals/` | Positive, negative, and adversarial controls across `E01`–`E33`, guardrail ablations, and live transcripts. |

## Core Skills (9), Routes (11), and Rigor Modes (5)

- **Skills:** [using-stackpowers](../skills/using-stackpowers/SKILL.md), [frame-task](../skills/frame-task/SKILL.md), [design-architecture](../skills/design-architecture/SKILL.md), [design-verification](../skills/design-verification/SKILL.md), [execute-work](../skills/execute-work/SKILL.md), [review-work](../skills/review-work/SKILL.md), [orchestrate-program](../skills/orchestrate-program/SKILL.md), [finish-work](../skills/finish-work/SKILL.md), [improve-workflow](../skills/improve-workflow/SKILL.md).
- **Routes ([routes.md](../skills/using-stackpowers/references/routes.md)):** `investigation`, `bug-fix`, `feature`, `refactor`, `performance`, `verifier-maintenance`, `review-only`, `pr-finishing`, `autonomous-run`, `program-orchestration`, `workflow-eval`.
- **Rigor ([rigor-modes.md](../skills/using-stackpowers/references/rigor-modes.md)):** `direct` -> `verified` -> `engineered` -> `orchestrated` -> `product-engineering`.
- **Roles (`roles/`):** `orchestrator`, `architect`, `worker-owner`, `verifier`, `reviewer`, `integration`, `evaluator` (authority boundaries only, not an OS sandbox).

## Project-Local State (`.stackpowers/`)

- **Durable:** `contract.json` ([contract.schema.json](../schemas/contract.schema.json)), `feature-map.json` ([feature-map.json](../templates/feature-map.json)), `checkpoint.json`/`.md` ([checkpoint.schema.json](../schemas/checkpoint.schema.json)), `task-graph.json` ([task-graph.schema.json](../schemas/task-graph.schema.json)), `deferred-work.md` ([deferred-work.md](../templates/deferred-work.md)).
- **Ephemeral (excluded via `.git/info/exclude`):** `.stackpowers/runs/` (receipts, logs, traces).
- [Contract lookup](../tools/lib/contract-root.mjs) walks up to the repo root (linked worktrees inherit main contract; nested repos do not; malformed contracts fail closed). [Authority checks](../tools/lib/authority.mjs) separate requested endpoints from granted permissions.

## Related Documentation

- [CLI Reference](cli-reference.md)
- [Host Compatibility](host-compatibility.md)
- [Release and Packaging](release-and-packaging.md)
- [Cross-Host Adapter Matrix](../adapters/MATRIX.md)
