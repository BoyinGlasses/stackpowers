# Bot & Adversarial Review Triage Playbook

Triage human, bot, and adversarial subagent PR comments via strict `verify-before-agree` (`fix | dismiss | ask`),
grounding every patch or inline rebuttal in codebase evidence without auto-skipping high-risk safety domains.

## Applicability, Roles & Hard Safety Ban (`E20`)
- **When:** Receiving PR comments (`receiving-review`, `babysit-pr` ) or adversarial subagent claims (`verified`+
  rigor). **Skip:** trivial `direct` edits with no review thread (`E01`).
- **Roles:** [Reviewer](../roles/reviewer.md) and [Worker/Owner](../roles/worker-owner.md).
- **Hard Safety Ban (`E20`):** **NEVER** auto-dismiss or pattern-skip comments touching **`auth`, `security` , `billing`
  , `data-loss` , `migration` , or `concurrency` ** — every claim requires direct code + test verification.

## Conditional Steps (`verify-before-agree`)
1. **Verify Directly Before Replying:** Inspect exact `file:line` , callers, types/schemas, tests, and runtime
  constraints—never judge from a diff snippet alone.
2. **Require Execution-Backed Proof for Blockers:** Reproduce claimed runtime crashes/races via `T0` . Unreproducible
  claims downgrade to **`Unproven / Dropped`** instead of adding defensive `if (!x) return` clutter
  ([boundary-discipline.md](../principles/boundary-discipline.md)).
3. **Classify Every Comment (`fix | dismiss | ask`):**
   - **`fix`:** Verified in-scope bug/contract gap -> minimal causal patch + test + fresh `HEAD` verification (`E07`).
   - **`dismiss`:** False positive, YAGNI bloat (`E02`), or out-of-scope refactor -> concise inline rebuttal with
  `file:line` + test proof; defer valid ideas to `.stackpowers/deferred-work.md` (`E25`).
   - **`ask`:** Architectural trade-off, ambiguous spec, or One-Way Door (`E13`, `E16` ) -> present concrete options
  before editing.
4. **Track Bot False-Positive Tiers:** `candidate` (1st false alarm) -> `recurring` (2–3 repeats) -> `strong` (`>=4`
  repeats; eligible for fast-triage with mandatory `file:line` check, never bypassing the 6 banned `E20` domains).

## 2-Stage Subagent Review
Run and triage review handoffs in strict order (`spec-reviewer` -> `quality-reviewer`) before patching (`E02`, `E12`):

| Stage | Reviewer Role | Core Question | Handoff & Outcome |
|---|---|---|---|
| **Stage 1: Spec Compliance** | `spec-reviewer` | Does the claim prove a real contract, `acceptance[]`, invariant, or `E20` safety defect? | Verified -> `fix`; unproven/non-goal -> `dismiss` (`file:line`) or `ask`. Must clear before Stage 2. |
| **Stage 2: Code Quality** | `quality-reviewer` | Does it catch concrete complexity, coupling, reader-load, or perf debt in contract paths? | High-signal -> `fix`; nit/out-of-scope -> `dismiss` or defer (`E25`). |

## Adversarial & Cross-Model Interrogation
For `engineered` diffs, `E20` domains, or disputed `blocker` claims, follow
[adversarial-interrogation.md](../skills/review-work/references/adversarial-interrogation.md) :
- Challenge from 3 angles: contract/edge inversion, `E20` trust/blast-radius attack, and `E05`/`E06` oracle gaming.
- Dispatch a blind independent actor (distinct model family preferred; disclose same-model fallback with
  `independent_actor: false` , `E10` ) with only `contract` , `git diff` , and `T0` outputs.
- Require runnable `T0` repro or `file:line` trace for every `blocker` ; emit unified verdict JSON
  ([review-verdict-schema.md](../skills/review-work/references/review-verdict-schema.md)); cap disputes at 2 evidence
  rounds before `ask` (`E13`).

## Rebuttal Discipline (`<Good>` vs `<Bad>`)
- **`<Good>`:** *"Checked `tools/lib/scope.mjs:89` : `normalizeEntries(items)` is internal and only called from
  `reviewScope()` (`:21`) post-schema validation (`node --test tests/m2-scope.test.mjs` exit 0). Adding
  `if (!items) return []` would mask caller bugs. Keeping as-is."*
- **`<Bad>`:** *"Great catch, thank you! Adding defensive null checks everywhere!"* or *"Doubt that happens,
  resolving."* (sycophancy, silent-mask bloat, or zero evidence).

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Easier to add guard & resolve" | Defensive clutter masks upstream bugs (`boundary-discipline`) | Verify caller invariant at `file:line` first |
| "Bot always cries wolf here" | Skipping `auth`/`migration`/`concurrency` hides outages | Enforce `E20` 6-domain Hard Safety Ban always |
| "Senior reviewer said so, obey" | Reviewers miss distant callers and hidden tests too | Cross-check `file:line`, callers, and `T0` tests |
| "Fix Stage 2 nits first" | Style churn wastes work if Stage 1 changes shape | Clear `spec-reviewer` before `quality-reviewer` |
| "Loosen test to please bot" | Weakening assertions hides real regressions (`E05`) | Reject any edit that skips/weakens tests (`E05`) |

## Exit Criteria & Canonical References
- Every comment classified (`fix | dismiss | ask`) with fresh `HEAD` receipt for fixes (`E07`), `file:line` + `T0` proof
  for dismissals, and zero sycophancy or test weakening (`E05`, `E29` ).
- [Laziness Protocol](../principles/laziness-protocol.md) , [Reversible Autonomy](../principles/reversible-autonomy.md)
  , [Minimize Reader Load](../principles/minimize-reader-load.md) , [Correctness](../lenses/correctness.md) ,
  [Security](../lenses/security.md) , [Scope Integrity](../lenses/scope-integrity.md) ,
  [Deferred Work](../templates/deferred-work.md) , [review-work](../skills/review-work/SKILL.md) ,
  [finish-work](../skills/finish-work/SKILL.md) , [execute-work](../skills/execute-work/SKILL.md)
