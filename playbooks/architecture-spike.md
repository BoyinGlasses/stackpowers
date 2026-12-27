# Architecture Spike Playbook

Run a time- and scope-bounded throwaway experiment to falsify a technical, ownership, or
performance hypothesis before committing production code.

## Applicability & Roles (`E01`, `E15`, `E16`, `E18`, `E28`)
- **Apply (`engineered`+):** Uncertainty around module boundaries, state ownership, library feasibility, or workload
  bottlenecks. **Skip:** `direct` edits (`E01`), read-only routes (`E15`), or answers already in code ([Laziness
  Protocol](../principles/laziness-protocol.md)).
- **Roles:** [Architect](../roles/architect.md) frames hypothesis/options; [Worker/Owner](../roles/worker-owner.md) runs
  isolated probes. Never mutate `contract.intent` (`E16`) or land throwaway code in the deliverable diff.

## Conditional Steps
1. **Verify contract & assumptions:** Lock `contract.intent` , `non_goals[]` , and failure states ([Experience
  First](../principles/experience-first.md), `skills/frame-task/SKILL.md` ); isolate the riskiest unverified premise via
  [socratic-premortem.md](../skills/frame-task/references/socratic-premortem.md) .
2. **Pre-mortem:** Name the production failure mode that would break this design six weeks out
  ([premortem-and-assumptions.md](../skills/design-architecture/references/premortem-and-assumptions.md)) and target it
  directly.
3. **Model single ownership:** Define domain types, schemas, and deep boundaries (`skills/design-architecture/SKILL.md`,
  [Foundational Thinking](../principles/foundational-thinking.md) ,
  [Model the Domain](../principles/model-the-domain.md) ).
4. **Falsifying hypothesis:** Fix the exact unknown, failure condition, budget cap, and confirm/falsify oracle.
5. **Isolated throwaway probe:** Run minimal `T0` measurement (`E18`, `"unavailable"` for missing metrics) in isolated
  scratch space; inspect visual/slice plans with `sp plan preview` .
6. **Deletion test & fold (`E16`, `E17` ):** Audit with [Architecture Lens](../lenses/architecture.md) and
  [Subtract Before Add](../principles/subtract-before-add.md) ; turn confirmed failure modes into plan invariants/tests
  and discard prototype code.

## Exit Criteria & References
- Hypothesis confirmed or falsified with `T0` evidence, updated plan, zero leftover prototype code, no repo-wide
  rewrites (`E29`). Proceed to `skills/design-verification/SKILL.md` / `skills/execute-work/SKILL.md` , or stop at
  `plan` .
- [Policies](../principles/policies.md), [Contract Schema](../schemas/contract.schema.json)
