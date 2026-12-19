# Stackpowers Architecture

Stackpowers is an adaptive, verification-first agentic engineering plugin framework built on Node.js (`>=20`) ESM with zero external runtime dependencies.

## Plugin-Only Boundary

Stackpowers is strictly a plugin, skill catalog, and deterministic `T0` CLI helper package (`bin/sp.mjs`). It ships **no** standalone daemon, HTTP server, background scheduler, task database, model-provider proxy, or web dashboard.

The host coding-agent runtime provides:
- LLM execution, model selection, and session management
- Subagent launching and message passing (when supported by the host)
- Shell execution, filesystem/process sandboxing, and `git worktree` isolation
- External forge/CI authentication (`git`, `gh`) and host-managed wakeups

When a host lacks a capability (such as background wakeups, parallel subagents, or live model switching), Stackpowers degrades transparently or returns `BLOCKED` rather than simulating the missing feature (`E10`).

## Five-Layer Design

| Layer | Components | Responsibility |
|---|---|---|
| **1. Bootstrap & Lifecycle Hooks** | Host manifests, session entrypoints, `hooks/gate-hook.mjs`, [using-stackpowers](../skills/using-stackpowers/SKILL.md) | Use the [host's native decisions](host-compatibility.md#native-gate-decisions) where supported. With no active contract, a valid event leaves permission decisions to the host. Advisory warnings are not approvals. |
| **2. Capability & Knowledge** | 9 core skills (`skills/`), 28 playbooks (`playbooks/`), 20 principles + [policies.md](../principles/policies.md), 9 review lenses (`lenses/`), 7 logical roles (`roles/`), [registry/capabilities.json](../registry/capabilities.json) | Progressive-disclosure engineering methods, crisp leaf principles with Decision-Delta Citation, review lenses, authority rules, and machine-readable catalog metadata (`SKILL.md` YAML frontmatter strictly `name` + `description`). |
| **3. Deterministic `T0` Engine** | [bin/sp.mjs](../bin/sp.mjs) and its zero-dependency modules under `tools/lib/` | Zero-dep CLI enforcement for manifest validation, `sp contract init`, unified `<1,500 LOC` `diff-core.mjs`, polyglot 5-phase `sp verify run` & route-aware `sp verify fault-probe`, `sp verify statechart-check`, `sp garden audit`, `sp perf vet`, `sp ketchup`, live `gh` PR probing + Smart Rebase, Andon `sp graph hold`, [cross-harness orchestration](../playbooks/cross-harness-swarm.md), and `E01`–`E33` + `/no-prose` evals. |
| **4. Adapter & Integration** | [adapters/MATRIX.md](../adapters/MATRIX.md), per-host guides (`adapters/`), and 7 optional guides (`integrations/`) | Honest cross-host capability mapping across `claude`, `agy`, `codex`, `opencode`, and `cursor`, plus optional forge/browser/DB/tracker integrations. |
| **5. Verification & Eval** | `fixtures/`, `tests/`, `tests/e2e/`, and `evals/` (`scenarios.json`, `baseline-comparison.mjs`, `live-host-runner.mjs`) | Positive, negative, and adversarial control verification across `E01`–`E33`, guardrail ablations, and live host session transcripts. |

## Core Skills (9), Routes (11), and Rigor Modes (5)

- **9 Core Skills:** [using-stackpowers](../skills/using-stackpowers/SKILL.md), [frame-task](../skills/frame-task/SKILL.md), [design-architecture](../skills/design-architecture/SKILL.md), [design-verification](../skills/design-verification/SKILL.md), [execute-work](../skills/execute-work/SKILL.md), [review-work](../skills/review-work/SKILL.md), [orchestrate-program](../skills/orchestrate-program/SKILL.md), [finish-work](../skills/finish-work/SKILL.md), and [improve-workflow](../skills/improve-workflow/SKILL.md).
- **11 Adaptive Routes ([routes.md](../skills/using-stackpowers/references/routes.md)):** `investigation`, `bug-fix`, `feature`, `refactor`, `performance`, `verifier-maintenance`, `review-only`, `pr-finishing`, `autonomous-run`, `program-orchestration`, and `workflow-eval`.
- **5 Progressive Rigor Modes ([rigor-modes.md](../skills/using-stackpowers/references/rigor-modes.md)):** `direct` -> `verified` -> `engineered` -> `orchestrated` -> `product-engineering`. Escalate only when material uncertainty, blast radius, or measured risk warrants it.
- **7 Logical Roles (`roles/`):** `orchestrator`, `architect`, `worker-owner`, `verifier`, `reviewer`, `integration`, and `evaluator`. Role boundaries guide authority separation (`accepted < merge-ready < merged < deployed`), while acknowledging that prose roles are not an OS sandbox.

## Project-Local Runtime State (`.stackpowers/`)

Stackpowers keeps durable task state outside chat context in a repository's `.stackpowers/` directory:
- **Durable / shareable artifacts:** `contract.json` ([contract.schema.json](../schemas/contract.schema.json)), `feature-map.json` ([feature-map.json](../templates/feature-map.json)), `checkpoint.json` / `checkpoint.md` ([checkpoint.schema.json](../schemas/checkpoint.schema.json)), `task-graph.json` ([task-graph.schema.json](../schemas/task-graph.schema.json)), and `deferred-work.md` ([deferred-work.md](../templates/deferred-work.md)).
- **Ephemeral run artifacts (`.gitignore`d):** `.stackpowers/runs/` stores per-run receipts, verifier logs, and temporary run outputs without polluting committed git history.

[Contract lookup](../tools/lib/contract-root.mjs) walks up from the working directory to the repository boundary. A linked worktree without a local contract can inherit the main checkout's contract. A separate nested repository does not inherit its parent's policy. A malformed contract is not permission to start a new task.

[Authority checks](../tools/lib/authority.mjs) distinguish a requested endpoint from the permissions a contract grants. Check both before dispatch. If the requested action exceeds the active task, resolve the conflict with the owner instead of reinitializing the contract or passing a broader CLI flag.

## Related Documentation

- [CLI Reference](cli-reference.md)
- [Host Compatibility](host-compatibility.md)
- [Release and Packaging](release-and-packaging.md)
- [Cross-Host Adapter Matrix](../adapters/MATRIX.md)
