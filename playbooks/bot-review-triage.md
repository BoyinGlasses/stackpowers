# Bot & Adversarial Review Triage Playbook

Triage automated review bot comments and adversarial reviewer claims using execution-backed skepticism (`fix | dismiss | ask`), preventing theoretical noise from bloating product code while never auto-skipping high-risk safety domains.

## Applicability & Skip Rules
- **When:** Receiving automated PR bot comments (`receiving-review` in `review-work` / `babysit-pr` in `finish-work`) or evaluating adversarial subagent review claims.
- **Minimum Rigor:** `verified`.
- **Skip when:** Trivial `direct` local edits with no external review thread (`E01`).

## Roles & Authority
- **Primary Roles:** [Reviewer](../roles/reviewer.md) and [Worker/Owner](../roles/worker-owner.md).
- **Hard Safety Ban (`E20`):** **NEVER** auto-dismiss or pattern-skip comments touching **`auth`, `security`, `billing`, `data-loss`, `migration`, or `concurrency`** — every claim in those domains requires direct code + test verification.

## Conditional Steps
1. **Demand Execution-Backed Proof for Runtime Blockers:**
   - If a reviewer or bot claims a runtime crash, regression, or edge-case bug at `blocker` severity, verify it against real code (`file:line`) and run a reproduction command (`T0`).
   - Claims that cannot be reproduced or proven against actual types/callers are downgraded to **`Unproven / Dropped`** instead of adding defensive `if (!x) return` clutter ([boundary-discipline.md](../principles/boundary-discipline.md)).
2. **Classify Every Comment into `fix | dismiss | ask`:**
   - **`fix`:** Verified bug, contract gap, or genuine boundary defect inside `contract.scope.allowed_paths` -> apply minimal causal patch and re-verify (`E07`).
   - **`dismiss`:** Factual false positive, YAGNI bloat (`E02`), or out-of-scope suggestion -> reply with concrete `file:line` / test evidence (log valid out-of-scope ideas to `.stackpowers/deferred-work.md`, `E25`).
   - **`ask`:** Genuine architectural trade-off or One-Way Door (`E13`, `E16`) -> surface concisely to the human owner.
3. **Track Bot False-Positive Noise (`candidate -> recurring -> strong`):**
   - Record repeated false-positive bot signatures across runs by confidence tier: `candidate` (1st verified false alarm) -> `recurring` (2–3 verified repeats) -> `strong` (`>=4` repeats; fast-triage with `file:line` check, excluding the 6 banned high-risk domains above).

## Scope & Non-Duplication Boundaries
- Core review lenses live in `review-work` (`skills/review-work/SKILL.md`); PR loop mechanics live in `finish-work` (`skills/finish-work/SKILL.md`).
- Never weaken tests (`E05`) or expand scope (`E29`) just to appease a bot thread.

## 2-Stage Subagent Review
Triage each thread/subagent claim in strict order before patching (`E02`, `E12`):

| Stage | Question | Outcome |
|---|---|---|
| **Stage 1: Spec Compliance** | Does the claim prove a real contract, `acceptance[]`, invariant, or `E20` safety defect? | Verified -> `fix`; unproven/non-goal -> `dismiss` (with `file:line`) or `ask` |
| **Stage 2: Code Quality** | Does it catch concrete complexity, coupling, or perf debt inside `allowed_paths`? | High-signal -> `fix`; nit/out-of-scope -> `dismiss` or defer (`E25`) |

Never run Stage 2 rewrites to appease a bot while Stage 1 spec blockers remain open.

## Exit Criteria & Evidence
- Every review comment triaged with evidence (`fix` verified by fresh `HEAD` receipt `E07`, `dismiss` backed by `file:line`/repro proof, `ask` escalated cleanly).

## Canonical References
- [Boundary Discipline](../principles/boundary-discipline.md), [Laziness Protocol](../principles/laziness-protocol.md), [Reversible Autonomy](../principles/reversible-autonomy.md)
- [Correctness Lens](../lenses/correctness.md), [Security Lens](../lenses/security.md), [Scope Integrity Lens](../lenses/scope-integrity.md)
- Canonical skills: `review-work` (`skills/review-work/SKILL.md`), `finish-work` (`skills/finish-work/SKILL.md`), `execute-work` (`skills/execute-work/SKILL.md`)
