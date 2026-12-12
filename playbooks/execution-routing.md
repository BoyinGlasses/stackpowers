# Execution Routing Playbook

Route steps across deterministic `T0` tools and isolated or combined semantic actors based on host capabilities, context affinity, independence requirements, and mechanical-migration heuristics (`E05`, `E10`, `E21`, `E30`).

## Applicability & Skip Rules
- **When:** Deciding how to split deterministic vs. LLM steps, whether to launch separate worker/verifier/reviewer actors vs. combining compatible review lenses, or checking whether the active host supports requested execution modes (`verified`+ rigor).
- **Minimum Rigor:** `verified` (scales to `engineered` / `orchestrated` / `product-engineering` when splitting actors or coordinating multi-step slices).
- **Skip when:** Single-turn `direct` edits (`E01`) or read-only `investigation` queries (`E15`) executed inline by a single actor.

## Roles & Authority
- **Primary Roles:** [Orchestrator](../roles/orchestrator.md) (decides split/gather plan and enforces host capability limits), [Worker/Owner](../roles/worker-owner.md) (executes authorized slice), [Verifier](../roles/verifier.md) (owns real-path proof), and [Reviewer](../roles/reviewer.md) (owns scope/quality lenses).
- **Execution Split (`E21`):** Always separate `T0` deterministic steps (`sp scope review`, `sp verify run`, `sp gate evaluate`, `sp checkpoint reconcile`, `sp budget route`) from `agent` reasoning steps.
- **Boundary Note:** Never claim `subagents_via_sp_cli` or `background_wake_daemon` when the host does not provide them (`E10`); never grant [Verifier](../roles/verifier.md) or [Reviewer](../roles/reviewer.md) product-write authority (`E05`, `E15`).

## Conditional Steps
1. **Preflight host capabilities (`sp route-preflight`):** Probe actual local binaries, route classification, and host constraints before promising subagents, worktrees, or long-running loops:
   ```bash
   node bin/sp.mjs route-preflight --prompt "<request>" [--repo <dir>] [--host <name>] --json
   ```
   - Inspect `host_capabilities` (`claude`, `agy`, `codex`, `opencode`, `cursor`, `dispatch_capabilities`, `subagents_via_sp_cli`, `background_wake_daemon`).
   - **If `clarification_needed === true`** (e.g., `autonomous-run` requested while `background_wake_daemon === false`) or target host is `unverified-live` / `unsupported`, surface the gap honestly instead of fabricating autonomy (`E10`).
2. **Apply Split vs. Gather rules:**
   - **Split tool from agent (`E21`):** Keep deterministic validation, diff analysis, test execution, and receipt checks in `T0` `sp` commands (`executor: tool`).
   - **Split actors for independence or ownership (`E05`):** When `contract.verification.independent_required === true` or a separate write/merge boundary exists, separate `Worker/Owner`, `Verifier`, and `Reviewer` into distinct actors (or isolated sequential turns when subagents are unavailable, `E10`).
   - **Gather compatible reasoning lenses over shared context:** Combine compatible read-only inspection lenses (e.g., `scope-integrity` + `correctness` + `simplicity`) in one pass over the same diff + contract brief to avoid redundant repo reads, while keeping separate `## <Lens>` verdicts (`E12`).
   - **Illustrative step manifest (reference only — NOT a custom workflow engine):**
     ```yaml
     steps:
       - id: implement-slice
         executor: agent          # worker-owner over compiled context brief
         context: [contract, diff, files_to_read]
       - id: run-real-verifier
         executor: tool           # deterministic T0: node bin/sp.mjs verify run
       - id: review-lenses
         executor: agent          # gathered read-only lenses with separate verdicts
         context: [contract, diff, receipt]
     ```
3. **Guard context & progressive disclosure (`sp context compile`):** Compile minimal task-scoped briefs via [Checkpoint & Resume](checkpoint-resume.md) instead of pasting full transcripts or loading all `principles/*.md` upfront ([Context Discipline](../principles/context-discipline.md)). Remember `E29`: loading a reference never authorizes unrequested refactors.
4. **Apply mechanical-migration exception (`E30`):** **When** a uniform, mechanical edit spans many files (codemod, rename, import normalization), route to a single tested `T0` script/codemod plus full-repo verification rather than fanning out `N` repetitive LLM workers.
5. **Degrade gracefully per host matrix (`E10`, `adapters/MATRIX.md`):**
   - **Missing native subagents:** Execute `Worker` -> `Verifier` -> `Reviewer` sequentially with fresh compiled context (`sp context compile`) and explicit independence notes (or report `BLOCKED` if host-level parallel isolation is mandatory).
   - **Worktree isolation:** Treat `git worktree` as file/branch isolation only, never as an OS/process security sandbox.
   - **Cross-harness pure-CLI dispatch:** When running multi-slice programs across CLI harnesses (`opencode`, `codex`), use [Cross-Harness Swarm](cross-harness-swarm.md) (`sp swarm doctor|prepare|exec|run|status|merge`) with external worktrees and `0`-token stall/turn watchdogs; never assume `binary-only` equals `live-smoke-verified` (`E10`).

## Scope & Non-Duplication Boundaries
- Route selection and adaptive router rules live in [Adaptive Router](../skills/using-stackpowers/references/adaptive-router.md) and [11 Adaptive Routes](../skills/using-stackpowers/references/routes.md); tier/cost rules live in [Model & Reasoning Routing](model-routing.md).
- Execution and review workflows live in [execute-work](../skills/execute-work/SKILL.md) and [review-work](../skills/review-work/SKILL.md).
- Stackpowers does not implement a standalone daemon, scheduler, or workflow runtime (`E10`); host primitives provide execution and wakeups.

## Exit Criteria & Evidence
- `sp route-preflight` verified actual host capabilities without fabricating subagent or wakeup support (`E10`).
- Deterministic checks executed at `T0` (`E21`), mechanical wide edits avoided unnecessary LLM fan-out (`E30`), and worker/verifier/reviewer boundaries respected `contract.verification.independent_required` (`E05`).
- **Stop:** Dispatch or execute the verified routing plan and return receipts to the active gate.

## Canonical References
- [Adaptive Router](../skills/using-stackpowers/references/adaptive-router.md), [11 Adaptive Routes](../skills/using-stackpowers/references/routes.md)
- [Checkpoint & Resume Playbook](checkpoint-resume.md), [Model & Reasoning Routing Playbook](model-routing.md), [Cross-Harness Swarm Playbook](cross-harness-swarm.md)
- [Context Discipline](../principles/context-discipline.md), [Build the Lever](../principles/build-the-lever.md), [Verifiable Units](../principles/verifiable-units.md), [Cross-Cutting Policies](../principles/policies.md)
- [Orchestrator Role](../roles/orchestrator.md), [Worker/Owner Role](../roles/worker-owner.md), [Verifier Role](../roles/verifier.md), [Reviewer Role](../roles/reviewer.md)
- [Execute Work](../skills/execute-work/SKILL.md), [Review Work](../skills/review-work/SKILL.md)
- Host matrix & deterministic CLI: `adapters/MATRIX.md`, `sp route-preflight` (`tools/lib/trigger-lint.mjs`)
