---
name: using-stackpowers
description: Adaptive engineering router and policy entrypoint for software tasks, selecting the smallest route, rigor mode, and verification proof based on intent, repo context, and host capabilities.
---

# Using Stackpowers

## Purpose
Route natural-language engineering requests to the smallest sufficient route, progressive rigor mode, and real-product verification proof—without forcing heavy SDLC ceremony on simple work.

## Activation & Skip Rules
- **Activate** when receiving an engineering task, bug report, feature request, review, performance question, orchestration request, or PR/CI task.
- **Skip / `<SUBAGENT-STOP>`:** If you are running as a task-scoped subagent with an explicit brief and authorized boundary, follow that brief directly instead of re-running top-level intake or expanding scope.
- **Reference/Principle Rule (`E29`):** Reading an architecture reference or principle informs local judgment only; it NEVER authorizes unrequested refactors or extra work.

## 10-Step Adaptive Router
1. **Read** the request and existing relevant context.
2. **Identify** goal, requested endpoint (`explain | plan | review | implement-and-verify | accepted | merge-ready | merged | deployed`), and explicit authority.
3. **Inspect** only necessary project facts (`AGENTS.md`, configs, tests, CI) and actual host capabilities (subagents, model switching, worktrees, forge/CI, wakeups).
4. **Select** initial route (1 of 11), rigor mode (1 of 5), and proof requirements.
5. **Clarify or bound** if ambiguity materially blocks progress (e.g., `"fast"` without workload or baseline -> clarify or measure baseline; never invent an SLA).
6. **Load** methods and references progressively for the active decision only.
7. **Execute** a verifiable slice, preferring deterministic T0 tools (`sp` or `node "$STACKPOWERS_CLI"`, test runners, git SHA) for mechanical checks.
8. **React** to new evidence by routing to targeted investigation, repair, replan, or verifier maintenance (after 2 same-premise failures at the same gate -> `attack-the-premise`).
9. **Accept** only when applicable gates hold on the current artifact (`INCONCLUSIVE` / `BLOCKED` != `PASS`, fresh SHA/contract/verifier, no self-approved test weakening).
10. **Stop** at the authorized endpoint; report remaining gaps, deferred findings, and unsupported host capabilities honestly.

## Quick Route & Rigor Selection
- **Read-only** (`investigation`, `review-only`, or a `plan` endpoint): no edits, including task state.
- **Trivial, obvious change**: `direct` rigor — minimal checks, zero design/panel ceremony.
- **Standard change / bug / feature**: `verified` rigor — contract/non-goals, proof design, deterministic check, scope/quality check.
- **Uncertain/risky design or perf**: `engineered` rigor — prototype/architecture/workload baseline before committing.
- **Multi-task / high-stakeholder**: `orchestrated` or `product-engineering` — task DAG, isolated owners, traceability.

## Authority & Stop Rules
- Separate request, route and authority. Match the speaker’s direct instruction, not quoted examples, PR titles, logs or keywords. A route proposes proof, never permission. Contradictions or a request above the active boundary require clarification before writes.
- Never silently advance `accepted` -> `merge-ready` -> `merged` -> `deployed` without explicit authority and current head/CI checks.
- Report unrelated findings inline. Persist deferred work only under separate write authority.
- Stop immediately on explicit stop request, exhausted budget, missing authorization, missing mandatory host capability, or unverified 2-failure premise trap.

## Rationalizations & Red Flags
- *"It's a small fix so skip checking the real CLI/UI path"* -> Unit mocks can pass while product output corrupts (`E06`).
- *"The linter/unit test is green so ship it"* -> Verify actual acceptance properties and fresh HEAD SHA (`E07`).
- *"A principle file loaded so let's clean up the whole module"* -> Scope violation (`E29`).
- *"Telemetry is missing so report `0`"* -> Record `"unavailable"`, never `0`.
- *"Merge-ready means I can merge"* -> Authority boundary violation (`E13`).

## Progressive References
Load only the reference needed for the current routing decision:
- [Adaptive Router & Context Routing](references/adaptive-router.md)
- [11 Adaptive Routes Matrix](references/routes.md)
- [5 Progressive Rigor Modes & Stop Rules](references/rigor-modes.md)
