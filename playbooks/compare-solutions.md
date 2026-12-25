# Compare Solutions Playbook

Evaluate 2–3 plausible candidate architectures or optimization strategies against fixed invariants, identical workload, and measured criteria before selecting the smallest sufficient winner.

## Applicability & Skip Rules
- **When:** `engineered` design trade-offs or `performance` candidate comparisons where material structural or latency differences exist (`arena` / multi-candidate evaluation).
- **Minimum Rigor:** `engineered`.
- **Skip when:** A single obvious path satisfies the contract (`E01`, [Laziness Protocol](../principles/laziness-protocol.md)).

## Roles & Authority
- **Primary Roles:** [Architect](../roles/architect.md) frames candidates; [Evaluator](../roles/evaluator.md) or [Reviewer](../roles/reviewer.md) judges side-by-side results under [Cross-Cutting Policies](../principles/policies.md).
- **Execution Split (`E21`):** Run benchmarks and invariant suites deterministically via `T0` commands before scoring trade-offs.

## Conditional Steps
1. **Confirm comparison value (`E01`):** Verify material uncertainty exists; include "reuse existing code / minimal change" as the baseline candidate.
2. **Freeze comparison controls (`E18`):** Hold repository snapshot, `contract.acceptance[]`, `invariants[]` ([contract.schema.json](../schemas/contract.schema.json)), representative workload, and budget strictly constant across candidates.
3. **Sketch Caller-First `2-Shape` & Prototype Candidates:** Write caller usage first across >=2 distinct shapes/approaches (single state owner, one path per task, minimal caller knowledge).
  **When** feasibility is uncertain, run isolated probes per [Architecture Spike](architecture-spike.md).
4. **Filter on correctness first:** Run `T0` invariant/acceptance checks across every candidate. Disqualify any option that violates correctness or access-control boundaries (`E20`).
5. **Measure and explain numbers (`E18`):** Apply [Explain the Number](../principles/explain-the-number.md), [Architecture Lens](../lenses/architecture.md), [Performance Lens](../lenses/performance.md),
  and [Simplicity Lens](../lenses/simplicity.md). Record exact units, sample size, and `"unavailable"` for missing cost/telemetry fields (never invent numbers or report `0`).
6. **Blind-Select Cleanest `Base` + `Graft` & Re-verify (`E02`, `E07`):** Instead of winner-take-all waste, blind-score structural clarity to pick the cleanest candidate
  as **Base**, surgically **Graft** high-value edge cases or test insights from sibling worktrees without importing extra abstractions (`E02`), re-run `sp verify run`
  on the grafted result, and discard unused prototype branches.

## Scope & Non-Duplication Boundaries
- Detailed architecture & evaluation mechanics live in `design-architecture` (`skills/design-architecture/SKILL.md`) and `review-work` (`skills/review-work/SKILL.md`).
- Never retain losing speculative abstractions in the final diff (`E02`, `E29`).

## `arena` Base+Graft Decision Matrix
Score candidates blindly on identical invariants and workload before combining:

| Criterion | Choose as **Base** | **Graft** from Sibling | Reject |
|---|---|---|---|
| Correctness / `E20` | 100% invariants pass on `T0` | Missing edge-case test or guard | Any failing invariant or auth gap |
| Scope & Simplicity (`E02`) | Fewest owners, smallest diff | Self-contained 5-20 LOC fix | New layer/dep without measured gain |
| Perf / Resource (`E18`) | Best measured median/p95 or tie | Hot-path micro-win with benchmark | Unmeasured claim or regression |
| Rollback / Debt (`E30`) | Cleanest revert boundary | Explicit failure diagnostic | Sticky shim or dual source of truth |

Re-run full `sp verify run` after grafting; delete losing branches and unmerged abstractions.

## Exit Criteria & Evidence
- Reproducible side-by-side matrix anchored to identical invariants and workload, explicit `"unavailable"` markers for absent metrics (`E18`), and one selected implementation plan.
- **Stop:** Proceed with winner to `design-verification` / `execute-work`, or stop at `plan` endpoint if requested.

## Canonical References
- [Architecture Spike](architecture-spike.md), [Explain the Number](../principles/explain-the-number.md), [Laziness Protocol](../principles/laziness-protocol.md)
- [Architecture Lens](../lenses/architecture.md), [Performance Lens](../lenses/performance.md), [Simplicity Lens](../lenses/simplicity.md)
- [Architect Role](../roles/architect.md), [Evaluator Role](../roles/evaluator.md), [Reviewer Role](../roles/reviewer.md)
- [Contract Schema](../schemas/contract.schema.json)
- Canonical skills (M2.3+): `design-architecture` (`skills/design-architecture/SKILL.md`), `design-verification` (`skills/design-verification/SKILL.md`), `execute-work` (`skills/execute-work/SKILL.md`), `review-work` (`skills/review-work/SKILL.md`)
