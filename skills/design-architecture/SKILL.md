---
name: design-architecture
description: Structure deep modules, domain types, vertical slices, falsifying spikes, candidate comparisons, and drift traceability.
---

# Design Architecture

## Purpose
Design minimal, single-owner, deep-module boundaries and verifiable vertical slices for `engineered`+ uncertainty or structural change.

## Apply / Skip
- **Apply:** `engineered` / `product-engineering`, unclear interfaces/ownership, competing designs, evidence-driven `replan`.
- **Skip (`E01`, `E29`):** Trivial `direct` edits, simple `verified` slices, read-only routes.
  Reading principles never authorizes unrequested redesign (`E29`).

## Roles & Authority
- [Architect](../../roles/architect.md) owns boundaries/spikes; [Evaluator](../../roles/evaluator.md) and
  [Reviewer](../../roles/reviewer.md) judge trade-offs.
- Never mutate `contract.intent` (`E16`) or violate `contract.non_goals[]` (`E02`, `E28`).

## Method
1. **Reuse & Domain First:** Check existing callers, types, and schemas
   ([foundational-thinking.md](../../principles/foundational-thinking.md),
   [model-the-domain.md](../../principles/model-the-domain.md)); encode invariants in types/schemas/lints.
2. **Caller-First `2-Shape Rule`:** Write caller usage first and sketch >=2 distinct data shapes;
   score by single owner, one canonical path, and minimal caller knowledge. Apply deletion test
   ([subtract-before-add.md](../../principles/subtract-before-add.md)) and cite principles only on real deltas
   ([boundary-discipline.md](../../principles/boundary-discipline.md),
   [type-system-discipline.md](../../principles/type-system-discipline.md),
   [redesign-from-first-principles.md](../../principles/redesign-from-first-principles.md)).
3. **Vertical Slices & Migrations (`decompose` / `figure-it-out`):** Split verifiable slices
   ([verifiable-units.md](../../principles/verifiable-units.md)); use
   [figure-it-out.md](../../playbooks/figure-it-out.md) for migrations and
   [migrate-and-delete.md](../../principles/migrate-and-delete.md) (`E30`) to drop legacy shims.
4. **Spikes & Comparison (`prototype` / `arena`):** Falsify risky assumptions via
   [architecture-spike.md](../../playbooks/architecture-spike.md); benchmark isolated candidates via `sp arena prepare`, `sp arena evaluate`, and `sp arena cleanup` to pick clean **Base** + **Graft** ([compare-solutions.md](../../playbooks/compare-solutions.md)) before re-running `sp verify run`.
5. **Drift & `replan` (`convergence`):** Run read-only `consistency-and-drift-analysis` (`E29`).
   Track `contract.requirements[]` `traceability` on `product-engineering`. Replan only impacted units
   while keeping `contract.intent` (`E16`); stop `BLOCKED` if auth/input missing.
6. **Executable plan (`sp plan`):** Scaffold `.stackpowers/design.md` and `.stackpowers/plan.json` via `sp plan init`,
   verify DAG acyclicity, disjoint parallel paths, `red_test`, and `acceptance_refs` via `sp plan validate`,
   inspect the plan visually via `sp plan preview`, and compile `.stackpowers/task-graph.json` via `sp plan to-graph`.

## References
- Pre-mortem & assumptions: [premortem-and-assumptions.md](references/premortem-and-assumptions.md)
- [formal-verification.md](../../playbooks/formal-verification.md),
  [route-feature.md](../../playbooks/route-feature.md),
  [architecture.md](../../lenses/architecture.md),
  [separate-before-serializing.md](../../principles/separate-before-serializing.md),
  [idempotent-operations.md](../../principles/idempotent-operations.md),
  [laziness-protocol.md](../../principles/laziness-protocol.md),
  [policies.md](../../principles/policies.md),
  [contract.schema.json](../../schemas/contract.schema.json)
