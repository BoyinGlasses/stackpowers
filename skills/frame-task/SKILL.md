---
name: frame-task
description: Clarify user goals, non-goals, acceptance criteria, blocking ambiguity, and immutable request boundaries before implementation.
---

# Frame Task

## Purpose
Capture the user's immutable `intent`, authorized `goal`, explicit `non_goals[]`, `invariants[]`, `acceptance[]`, `scope`, `endpoint`, `authority`, and `budget` per [contract.schema.json](../../schemas/contract.schema.json) before execution begins.

## Applicability & Skip Rules
- **Apply:** `verified`+ tasks (`feature`, `bug-fix`, `refactor`, `performance`, `autonomous-run`, `program-orchestration`), prompts with material ambiguity (`E18`), or unclear `endpoint`/`authority` boundaries (`E13`, `E15`).
- **Skip (`E01`):** Trivial `direct` edits with an unambiguous 1:1 target, or read-only `investigation` unless contradictory write/merge instructions appear.

## Roles & Authority
- [Orchestrator](../../roles/orchestrator.md) or [Architect](../../roles/architect.md) drafts the contract; [Reviewer](../../roles/reviewer.md) audits alignment via [Intent Alignment Lens](../../lenses/intent-alignment.md).
- Never silently rewrite `contract.intent` (`E16`), and never promote `explain`, `plan`, `review`, or `merge-ready` into write, merge, or deploy authority (`E13`, `E15`).

## Framing Steps
1. **Preserve immutable `intent` (`E16`):** Record the user's original outcome and reason verbatim in `contract.intent`, separated from `goal` and any revisable execution plan ([contract.json](../../templates/contract.json), [contract.yaml](../../templates/contract.yaml)).
2. **Detect ambiguity & contradictions (`E18`, `E28`):** Read only minimum required repo context (`AGENTS.md`, configs, tests). If `"fast"`/`"optimize"` lacks workload or target, ask or require a measured baseline (`"unavailable"` if missing, never an invented SLA or `0`). If a prompt mixes read-only with write/merge instructions, halt and return `BLOCKED` for clarification.
3. **Bound `brainstorming` to uncertainty:** Ask concise, high-leverage questions only when intent, boundaries, or acceptance remain materially ambiguous; skip ceremony when clear (`E01`).
4. **Author minimal contract:** Populate required schema fields including `scope.allowed_paths` and `non_goals[]` to block speculative layers (`E02`). Small tasks need a few crisp lines, not a heavy spec suite.
5. **Run `requirement-validation` & `intent-alignment` (`E16`):** Confirm every `acceptance[]` item is observable and falsifiable, check consistency with existing invariants, and verify `goal` and `acceptance[]` did not silently expand `intent`.

## Non-Duplication & Stop Rules
- Do not duplicate the 10-step router ([using-stackpowers](../using-stackpowers/SKILL.md)) or [Cross-Cutting Policies](../../principles/policies.md).
- Stop at planning if `contract.endpoint === "plan"`. Log unrelated ideas to `.stackpowers/deferred-work.md` ([deferred-work.md](../../templates/deferred-work.md), `E25`).

## Canonical References
- Contracts & templates: [contract.schema.json](../../schemas/contract.schema.json), [contract.json](../../templates/contract.json), [contract.yaml](../../templates/contract.yaml), [deferred-work.md](../../templates/deferred-work.md)
- Lenses & principles: [intent-alignment.md](../../lenses/intent-alignment.md), [scope-integrity.md](../../lenses/scope-integrity.md), [laziness-protocol.md](../../principles/laziness-protocol.md), [foundational-thinking.md](../../principles/foundational-thinking.md), [policies.md](../../principles/policies.md)
- Roles & playbooks: [orchestrator.md](../../roles/orchestrator.md), [architect.md](../../roles/architect.md), [reviewer.md](../../roles/reviewer.md), [route-feature.md](../../playbooks/route-feature.md), [route-performance.md](../../playbooks/route-performance.md), [route-bug-fix.md](../../playbooks/route-bug-fix.md), [route-refactor.md](../../playbooks/route-refactor.md)
