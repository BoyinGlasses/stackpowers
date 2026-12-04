---
name: design-architecture
description: Structure deep modules, domain types, vertical slices, falsifying spikes, candidate comparisons, and drift traceability.
---

# Design Architecture

## Purpose
Design minimal, single-owner, deep-module boundaries and independently verifiable vertical slices when `engineered`+ uncertainty or structural change warrants upfront architecture.

## Applicability & Skip Rules
- **Apply:** `engineered` or `product-engineering` tasks, unclear interfaces or state ownership, competing design candidates, or evidence-triggered `replan`.
- **Skip (`E01`, `E29`):** Trivial `direct` edits, straightforward single-module `verified` slices, or read-only `investigation`/`review-only` routes. Reading architecture principles informs local judgment only and **never** authorizes unrequested redesign (`E29`).

## Roles & Authority
- [Architect](../../roles/architect.md) leads boundaries and spikes; [Evaluator](../../roles/evaluator.md) and [Reviewer](../../roles/reviewer.md) judge candidate trade-offs.
- Cannot mutate immutable `contract.intent` (`E16`) or introduce speculative infrastructure outside `contract.non_goals[]` (`E02`, `E28`).

## Core Design & Replanning Method
1. **Reuse & Domain First:** Inspect existing callers, types, and schemas ([foundational-thinking.md](../../principles/foundational-thinking.md), [model-the-domain.md](../../principles/model-the-domain.md)) before inventing abstractions; express invariants in types, schemas, or lints rather than prose.
2. **Deep Modules & Deletion Test:** Prefer small interfaces hiding real complexity with a single owner per state. Apply the deletion test ([subtract-before-add.md](../../principles/subtract-before-add.md)): every new layer must justify its existence by present complexity removed, never speculative hooks (`E02`).
3. **Vertical Slices (`decompose`):** Split work into independently verifiable vertical slices ([verifiable-units.md](../../principles/verifiable-units.md)); permit a horizontal pass or tested codemod only when mechanical multi-file transforms make it cleaner (`E30`).
4. **Bounded Experiments (`prototype` / `arena`):** Use [Architecture Spike](../../playbooks/architecture-spike.md) to falsify risky assumptions (discard throwaway spike code), or [Compare Solutions](../../playbooks/compare-solutions.md) to score 2–3 plausible candidates under frozen invariants.
5. **Drift, Traceability & `replan` (`convergence`):** Run read-only `consistency-and-drift-analysis` across `contract`, plan, code, and verifier bindings without triggering unrequested rewrites (`E29`). Maintain `contract.requirements[]` `traceability` for `product-engineering` or multi-task programs (skip on small tasks). When evidence invalidates an assumption, `replan` only affected downstream units while keeping `contract.intent` intact (`E16`). Converge when open risks are falsified/settled, or stop `BLOCKED` if authorization or user input is missing.

## Non-Duplication & Stop Rules
- Detailed spike and comparison mechanics live in [architecture-spike.md](../../playbooks/architecture-spike.md) and [compare-solutions.md](../../playbooks/compare-solutions.md); review criteria live in [architecture.md](../../lenses/architecture.md).

## Canonical References
- Playbooks & lenses: [architecture-spike.md](../../playbooks/architecture-spike.md), [compare-solutions.md](../../playbooks/compare-solutions.md), [formal-verification.md](../../playbooks/formal-verification.md), [route-feature.md](../../playbooks/route-feature.md), [architecture.md](../../lenses/architecture.md)
- Principles & schemas: [foundational-thinking.md](../../principles/foundational-thinking.md), [model-the-domain.md](../../principles/model-the-domain.md), [subtract-before-add.md](../../principles/subtract-before-add.md), [laziness-protocol.md](../../principles/laziness-protocol.md), [verifiable-units.md](../../principles/verifiable-units.md), [policies.md](../../principles/policies.md), [contract.schema.json](../../schemas/contract.schema.json)
- Roles: [architect.md](../../roles/architect.md), [evaluator.md](../../roles/evaluator.md)
