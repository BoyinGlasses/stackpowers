---
name: review-work
description: Inspect diffs read-only for missing, extra, or misunderstood behavior, blast radius, slop cleanup, and deferred findings.
---

# Review Work

## Purpose
Deliver grounded, lens-separated review verdicts across scope, intent, correctness, verification, blast radius, and simplicity without expanding scope (`E12`).

## Apply / Skip
- **Apply:** `review-only` and post-implementation gates on `verified`+ routes.
- **Skip (`E01`):** Trivial `direct` edits (unless unrequested bloat appears `E02`). `review-only` makes **zero edits** (`E15`).

## Roles & Authority
- [Reviewer](../../roles/reviewer.md); emit separate `## <Lens>` verdicts (`E12`).
- Use an independent actor when `independent_required === true` (`E05`); note limits honestly (`E10`).

## Capabilities
- **Preflight (`T0`, `E21`):** With an active contract, run `sp scope review` and (with receipt) `sp gate evaluate`. If no contract exists, skip both without creating `.stackpowers/contract.json`.
- **`scope-review` (`E02`, `E17`):** Report `Missing | Extra | Misunderstood` ([scope-integrity.md](../../lenses/scope-integrity.md)); honor `E17` refactor fairness.
- **Selective lenses (`E12`):** Always check Scope, [correctness.md](../../lenses/correctness.md), and [verification-gap.md](../../lenses/verification-gap.md) (`E05`, `E07`).
  Add [intent-alignment.md](../../lenses/intent-alignment.md), [blast-radius.md](../../playbooks/blast-radius.md),
  [security.md](../../lenses/security.md), [performance.md](../../lenses/performance.md),
  [architecture.md](../../lenses/architecture.md), or [deslop.md](../../playbooks/deslop.md) by risk.
- **`interrogate`:** Runtime/regression `blocker` claims require repro commands or `file:line` proof ([bot-review-triage.md](../../playbooks/bot-review-triage.md), [adversarial-interrogation.md](references/adversarial-interrogation.md)).
- **`requesting-review` / `receiving-review`:** Bundle diff, contract, receipts, and scope output. Triage feedback via `fix | dismiss | ask`. Run `sp garden audit --diff-only` and check [minimize-reader-load.md](../../principles/minimize-reader-load.md).
- **`deferred-work` (`E25`):** In read-only review, reply inline; write [deferred-work.md](../../templates/deferred-work.md) only when writable.

## Worked review: green unit test, broken CSV (`E05`, `E06`, `E12`)
Run `node fixtures/mini-app-csv/verify/run-verify.mjs --variant false-green --json` and `--variant positive --json`:
- **Scope:** Passes, does not prove correctness.
- **Correctness:** Exits `1` (`CLI CSV mismatch`) because `csv-export.mjs:13-14` skips the helper (`ops` row leaks).
- **Verification Gap:** Positive calibrates the verifier; other drivers/revisions remain unproved.

Independent reviewers exclude owners and orchestrator. Return **one** terminal JSON verdict conforming to [review-verdict-schema.md](references/review-verdict-schema.md):
```json
{
  "stage": "combined",
  "verdict": "FAIL",
  "independent_actor": true,
  "t0_checks": {"scope_review": "PASS", "gate_evaluate": "FAIL"},
  "lenses": {
    "scope-integrity": "PASS", "intent-alignment": "PASS", "correctness": "FAIL",
    "verification-gap": "FAIL", "simplicity": "PASS", "regression-blast-radius": "SKIPPED",
    "security": "SKIPPED", "performance": "SKIPPED", "architecture": "SKIPPED"
  },
  "scope_deltas": {"missing": [], "extra": [], "misunderstood": ["csv-export.mjs:13-14 skips filter"]},
  "blockers": ["blocker: [correctness] csv-export.mjs:13-14 Core export includes Bob (ops)."],
  "suggestions": [],
  "deferred": [],
  "summary": "CLI ignores filter."
}
```

## References
- Subagent briefs: [spec-reviewer-brief.md](references/spec-reviewer-brief.md) (Stage-1), [quality-reviewer-brief.md](references/quality-reviewer-brief.md) (Stage-2)
- [route-review-only.md](../../playbooks/route-review-only.md), [regression-blast-radius.md](../../lenses/regression-blast-radius.md),
  [simplicity.md](../../lenses/simplicity.md), [policies.md](../../principles/policies.md), [contract.schema.json](../../schemas/contract.schema.json)
