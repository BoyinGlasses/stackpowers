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
- **Preflight (`T0`, `E21`):** When an active contract exists, run or consume `node bin/sp.mjs scope review --contract <path> --repo <dir> --json`, and when a receipt also exists run `node bin/sp.mjs gate evaluate --contract <path> --receipt <path> --repo <dir> --json` before semantic inspection. If no contract exists, skip both without creating `.stackpowers/contract.json`, report missing contract/proof under Scope Integrity and Verification Gap, and continue read-only.
- **`scope-review` (`E02`, `E17`):** Classify gaps strictly as `Missing | Extra | Misunderstood` ([scope-integrity.md](../../lenses/scope-integrity.md)); honor `E17` fairness (never block valid contract-preserving refactors on LOC or file count alone).
- **Selective Lenses & `E12` Output:** Always inspect Scope Integrity, [correctness.md](../../lenses/correctness.md), and [verification-gap.md](../../lenses/verification-gap.md) (`E05`, `E07`); add [intent-alignment.md](../../lenses/intent-alignment.md) (`E16`), [blast-radius.md](../../playbooks/blast-radius.md) (`E20`), [security.md](../../lenses/security.md), [performance.md](../../lenses/performance.md), [architecture.md](../../lenses/architecture.md) (`architecture-review`), or [deslop.md](../../playbooks/deslop.md) (`deslop`) strictly by risk. Emit `PASS | FAIL | INCONCLUSIVE | BLOCKED` per `## <Lens>` section with `blocker | suggestion | deferred` (`file:line` + consequence + targeted repair).
- **`interrogate` (Execution-Backed Skepticism):** Probe concrete edge, empty, stale, and unauthorized failure modes (`E12`). **Every runtime/regression `blocker` claim MUST attach an executed reproduction command or deterministic `file:line` type proof**—theoretical runtime claims without repro proof are downgraded to `Unproven / Dropped` ([bot-review-triage.md](../../playbooks/bot-review-triage.md)).
- **`requesting-review`, `receiving-review` & Comment/Unslop Hygiene:** Bundle diff (`base..head`), contract, `HEAD`-bound receipts, and `sp scope review` output. Triage human/bot comments via `fix | dismiss | ask` ([bot-review-triage.md](../../playbooks/bot-review-triage.md); never auto-skip `auth/security/billing/data/migration/concurrency`). Enforce [minimize-reader-load.md](../../principles/minimize-reader-load.md) (5 external-constraint comment exceptions) and strip AI prose slop via `sp garden audit --diff-only`.
- **`deferred-work` (`E25`):** In read-only review, list unrelated findings in the reply, not on disk. Write `.stackpowers/deferred-work.md` ([template](../../templates/deferred-work.md)) only under a separately authorized writable scope.

## Worked review: a green unit test and a broken CSV (`E05`, `E06`, `E12`)
Consume the [calibration](../../playbooks/create-verifier.md) logs, or reproduce from the repository root in an authorized scratch copy:

```sh
node fixtures/mini-app-csv/verify/run-verify.mjs --variant false-green --json
node fixtures/mini-app-csv/verify/run-verify.mjs --variant positive --json
```

- **Scope Integrity:** The fixture's scope check passes. That does not prove the export is correct.
- **Correctness:** The first verifier exits 1 with `CLI CSV mismatch` despite green unit tests and a zero CLI exit. In a source checkout, lines 13–14 of `fixtures/mini-app-csv/variants/false-green/bin/csv-export.mjs` join every row directly. Bob (ops) appears in `filtered.csv` for `--where team=core`, and `empty.csv` contains data. Route the CLI through the tested helper and rerun both cases.
- **Verification Gap:** The positive variant exits 0. This calibrates the check, not the broken candidate. A separate library driver or a different revision remains unproved until it has its own fresh evidence.

For independent review, exclude contract owners, current and past task owners, and the orchestrator, including fallback candidates. A clean terminal `PASS` with no blockers (or the legacy standalone `VERDICT: PASS` line) can advance only with fresh passing evidence. Conflicting or incomplete conclusions need a new decision, not acceptance.

End the review with **one** decision, not a quoted receipt or progress update:

```json
{"verdict":"FAIL","blockers":["The core export includes Bob (ops) and the empty export has rows."],"summary":"The CLI ignores the filter."}
```

## Non-Duplication & Stop Rules
- Lens criteria live in `../../lenses/*.md`; `deslop` and `blast-radius` flows live in `../../playbooks/`. Stop at `review` endpoint in `review-only` (`E13`, `E15`).

## Canonical References
- Playbooks: [route-review-only.md](../../playbooks/route-review-only.md), [bot-review-triage.md](../../playbooks/bot-review-triage.md), [blast-radius.md](../../playbooks/blast-radius.md), [deslop.md](../../playbooks/deslop.md), [route-refactor.md](../../playbooks/route-refactor.md), [route-verifier-maintenance.md](../../playbooks/route-verifier-maintenance.md)
- Lenses: [intent-alignment.md](../../lenses/intent-alignment.md), [scope-integrity.md](../../lenses/scope-integrity.md), [correctness.md](../../lenses/correctness.md), [verification-gap.md](../../lenses/verification-gap.md), [regression-blast-radius.md](../../lenses/regression-blast-radius.md), [architecture.md](../../lenses/architecture.md), [security.md](../../lenses/security.md), [performance.md](../../lenses/performance.md), [simplicity.md](../../lenses/simplicity.md)
- Roles, principles & templates: [reviewer.md](../../roles/reviewer.md), [boundary-discipline.md](../../principles/boundary-discipline.md), [minimize-reader-load.md](../../principles/minimize-reader-load.md), [policies.md](../../principles/policies.md), [deferred-work.md](../../templates/deferred-work.md), [contract.schema.json](../../schemas/contract.schema.json)
