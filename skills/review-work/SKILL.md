---
name: review-work
description: Inspect diffs read-only for missing, extra, or misunderstood behavior, blast radius, slop cleanup, and deferred findings.
---

# Review Work

## Purpose
Deliver grounded, non-diluting review judgments across scope, intent, correctness, verification integrity, blast radius, and simplicity without expanding scope or drifting rubrics (`E12`).

## Applicability & Skip Rules
- **Apply:** `review-only` route and post-implementation gates on `verified`+ routes (`bug-fix`, `feature`, `refactor`, `performance`, `verifier-maintenance`, `pr-finishing`).
- **Skip (`E01`):** Trivial `direct` edits (unless unrequested layers or extra dependencies appear `E02`). In `review-only`, **zero product or test edits** (`E15`).

## Roles & Authority
- [Reviewer](../../roles/reviewer.md). Combine compatible lenses over shared diff + contract context while preserving separate `## <Lens>` verdict sections (`E12`).
- Split into an independent actor when `contract.verification.independent_required === true` or risk is high (`E05`); report weaker guarantees honestly if host lacks independent subagents (`E10`).

## Review & Feedback Capabilities
- **Preflight (`T0`, `E21`):** Run or consume `node bin/sp.mjs scope review --contract <path> --json` and `node bin/sp.mjs gate evaluate ...` before semantic inspection.
- **`scope-review` (`E02`, `E17`):** Classify gaps strictly as `Missing | Extra | Misunderstood` ([scope-integrity.md](../../lenses/scope-integrity.md)); honor `E17` fairness (never block valid contract-preserving refactors on LOC or file count alone).
- **Selective Lenses & `E12` Output:** Always inspect Scope Integrity, [correctness.md](../../lenses/correctness.md), and [verification-gap.md](../../lenses/verification-gap.md) (`E05`, `E07`); add [intent-alignment.md](../../lenses/intent-alignment.md) (`E16`), [blast-radius.md](../../playbooks/blast-radius.md) (`E20`), [security.md](../../lenses/security.md), [performance.md](../../lenses/performance.md), [architecture.md](../../lenses/architecture.md) (`architecture-review`), or [deslop.md](../../playbooks/deslop.md) (`deslop`) strictly by risk. Emit `PASS | FAIL | INCONCLUSIVE | BLOCKED` per `## <Lens>` section with `blocker | suggestion | deferred` (`file:line` + consequence + targeted repair).
- **`interrogate` (Execution-Backed Skepticism):** Probe concrete edge, empty, stale, and unauthorized failure modes (`E12`). **Every runtime/regression `blocker` claim MUST attach an executed reproduction command or deterministic `file:line` type proof**—theoretical runtime claims without repro proof are downgraded to `Unproven / Dropped` ([bot-review-triage.md](../../playbooks/bot-review-triage.md)).
- **`requesting-review`, `receiving-review` & Comment/Unslop Hygiene:** Bundle diff (`base..head`), contract, `HEAD`-bound receipts, and `sp scope review` output. Triage human/bot comments via `fix | dismiss | ask` ([bot-review-triage.md](../../playbooks/bot-review-triage.md); never auto-skip `auth/security/billing/data/migration/concurrency`). Enforce [minimize-reader-load.md](../../principles/minimize-reader-load.md) (5 external-constraint comment exceptions) and strip AI prose slop via `sp garden audit --diff-only`.
- **`deferred-work` (`E25`):** In read-only review, list unrelated findings in the reply, not on disk. Write `.stackpowers/deferred-work.md` ([template](../../templates/deferred-work.md)) only under a separately authorized writable scope.

## Non-Duplication & Stop Rules
- Lens criteria live in `../../lenses/*.md`; `deslop` and `blast-radius` flows live in `../../playbooks/`. Stop at `review` endpoint in `review-only` (`E13`, `E15`).

## Canonical References
- Playbooks: [route-review-only.md](../../playbooks/route-review-only.md), [bot-review-triage.md](../../playbooks/bot-review-triage.md), [blast-radius.md](../../playbooks/blast-radius.md), [deslop.md](../../playbooks/deslop.md), [route-refactor.md](../../playbooks/route-refactor.md), [route-verifier-maintenance.md](../../playbooks/route-verifier-maintenance.md)
- Lenses: [intent-alignment.md](../../lenses/intent-alignment.md), [scope-integrity.md](../../lenses/scope-integrity.md), [correctness.md](../../lenses/correctness.md), [verification-gap.md](../../lenses/verification-gap.md), [regression-blast-radius.md](../../lenses/regression-blast-radius.md), [architecture.md](../../lenses/architecture.md), [security.md](../../lenses/security.md), [performance.md](../../lenses/performance.md), [simplicity.md](../../lenses/simplicity.md)
- Roles, principles & templates: [reviewer.md](../../roles/reviewer.md), [boundary-discipline.md](../../principles/boundary-discipline.md), [minimize-reader-load.md](../../principles/minimize-reader-load.md), [policies.md](../../principles/policies.md), [deferred-work.md](../../templates/deferred-work.md), [contract.schema.json](../../schemas/contract.schema.json)
