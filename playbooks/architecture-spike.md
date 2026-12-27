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
1. **Verify contract, experience & hidden assumptions:** Confirm `contract.intent`, `non_goals[]`, and observable failure states ([Experience First](../principles/experience-first.md), `frame-task` at `skills/frame-task/SKILL.md`).
   Use Socratic interrogation ([socratic-premortem.md](../skills/frame-task/references/socratic-premortem.md)) to isolate the riskiest unverified premise that code reading cannot settle.
2. **Run a concise pre-mortem before coding:** Name the concrete production or integration failure mode that would break this design six weeks out ([premortem-and-assumptions.md](../skills/design-architecture/references/premortem-and-assumptions.md)).
   Confirm the spike tests that exact failure mechanism rather than a trivial happy path.
3. **Model boundaries & single ownership:** Identify candidate domain types, schemas, and deep module boundaries (`design-architecture` at `skills/design-architecture/SKILL.md`, [Foundational Thinking](../principles/foundational-thinking.md),
   [Model the Domain](../principles/model-the-domain.md)).
4. **Define a falsifying hypothesis:** State the exact unknown, failure condition, time/budget cap, and observable result that confirms vs falsifies the approach.
5. **Execute isolated throwaway check:** Run the minimal probe or `T0` representative measurement (`E18`, `"unavailable"` for missing metrics—never invent numbers) inside an isolated scratch spike separate from deliverable edits.
   For visual flows or slice plans, inspect with `sp plan preview` before committing slices.
6. **Apply deletion test & fold decision (`E16`, `E17`):** Inspect findings with [Architecture Lens](../lenses/architecture.md) and [Subtract Before Add](../principles/subtract-before-add.md).
   Convert confirmed failure modes into structural invariants/tests in the revisable plan without mutating `contract.intent`, and discard throwaway prototype code.

## Scope & Non-Duplication Boundaries
- Detailed decomposition and drift/traceability rules live in `design-architecture` (`skills/design-architecture/SKILL.md`).
- Spike findings inform the authorized slice only; they never authorize unrequested repo-wide rewrites (`E29`).

## Exit Criteria & Evidence
- Hypothesis explicitly confirmed or falsified with recorded `T0`/probe evidence, updated architecture plan, and zero leftover prototype code in the main diff (or `BLOCKED` if missing capability/clarification).
- **Stop:** Proceed to `design-verification` (`skills/design-verification/SKILL.md`) / `execute-work` (`skills/execute-work/SKILL.md`), or stop at `plan` endpoint if requested.

## Canonical References
- [Architect Role](../roles/architect.md), [Worker/Owner Role](../roles/worker-owner.md)
- [Experience First](../principles/experience-first.md), [Foundational Thinking](../principles/foundational-thinking.md), [Model the Domain](../principles/model-the-domain.md)
- [Laziness Protocol](../principles/laziness-protocol.md), [Subtract Before Add](../principles/subtract-before-add.md), [Cross-Cutting Policies](../principles/policies.md)
- [Architecture Lens](../lenses/architecture.md), [Contract Schema](../schemas/contract.schema.json)
- [Socratic Interrogation & Pre-Mortem](../skills/frame-task/references/socratic-premortem.md),
  [Architecture Pre-Mortem & Assumptions](../skills/design-architecture/references/premortem-and-assumptions.md)
- Canonical skills: `frame-task` (`skills/frame-task/SKILL.md`), `design-architecture` (`skills/design-architecture/SKILL.md`),
  `design-verification` (`skills/design-verification/SKILL.md`), `execute-work` (`skills/execute-work/SKILL.md`)
