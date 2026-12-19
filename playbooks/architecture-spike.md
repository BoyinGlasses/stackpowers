# Architecture Spike Playbook

Run a time- and scope-bounded throwaway experiment to falsify a technical, ownership, or performance hypothesis before committing production code.

## Applicability & Skip Rules
- **When:** `engineered`+ uncertainty around module boundaries, state ownership, library feasibility, or workload bottlenecks (`E18`, `E28`).
- **Minimum Rigor:** `engineered`.
- **Skip when:** Trivial/obvious edits (`direct` `E01`), read-only routes (`E15`), or uncertainties already answered by reading existing code ([Laziness Protocol](../principles/laziness-protocol.md)).

## Roles & Authority
- **Primary Role:** [Architect](../roles/architect.md) frames the hypothesis and boundary options; [Worker/Owner](../roles/worker-owner.md) executes any isolated experiment.
- **Boundary Note:** A spike never silently mutates `contract.intent` (`E16`), invents product requirements, or lands throwaway prototype code directly into the main patch.

## Conditional Steps
1. **Verify contract & uncertainty:** Confirm `contract.intent` and `non_goals[]` (`frame-task` at `skills/frame-task/SKILL.md`); verify existing repo inspection cannot settle the question without an experiment.
2. **Model boundaries & single ownership:** Identify candidate domain types, schemas, and deep module boundaries (`design-architecture` at `skills/design-architecture/SKILL.md`, [Foundational Thinking](../principles/foundational-thinking.md), [Model the
  Domain](../principles/model-the-domain.md)).
3. **Define a falsifying hypothesis:** State the exact unknown, test condition, time/budget cap, and what result confirms vs falsifies the approach.
4. **Execute isolated throwaway check:** Run the minimal probe or `T0` representative measurement (`E18`, `"unavailable"` for missing metrics—never invent numbers) inside an isolated branch/scratch spike separate from deliverable edits.
5. **Apply deletion test & fold decision (`E16`, `E17`):** Inspect findings with [Architecture Lens](../lenses/architecture.md) and [Subtract Before Add](../principles/subtract-before-add.md),
  record the decision into the revisable plan without mutating `contract.intent`, and discard throwaway prototype code.

## Scope & Non-Duplication Boundaries
- Detailed decomposition and drift/traceability rules live in `design-architecture` (`skills/design-architecture/SKILL.md`).
- Spike findings inform the authorized slice only; they never authorize unrequested repo-wide rewrites (`E29`).

## Exit Criteria & Evidence
- Hypothesis explicitly confirmed or falsified with recorded `T0`/probe evidence, updated architecture plan, and zero leftover prototype code in the main diff (or `BLOCKED` if missing capability/clarification).
- **Stop:** Proceed to `design-verification` (`skills/design-verification/SKILL.md`) / `execute-work` (`skills/execute-work/SKILL.md`), or stop at `plan` endpoint if requested.

## Canonical References
- [Architect Role](../roles/architect.md), [Worker/Owner Role](../roles/worker-owner.md)
- [Foundational Thinking](../principles/foundational-thinking.md), [Model the Domain](../principles/model-the-domain.md), [Laziness Protocol](../principles/laziness-protocol.md),
  [Subtract Before Add](../principles/subtract-before-add.md), [Cross-Cutting Policies](../principles/policies.md)
- [Architecture Lens](../lenses/architecture.md), [Contract Schema](../schemas/contract.schema.json)
- Canonical skills (M2.3+): `frame-task` (`skills/frame-task/SKILL.md`), `design-architecture` (`skills/design-architecture/SKILL.md`), `design-verification` (`skills/design-verification/SKILL.md`), `execute-work` (`skills/execute-work/SKILL.md`)
