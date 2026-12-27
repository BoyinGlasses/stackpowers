# Stage-1 Spec-Compliance Reviewer Brief

On-demand Stage-1 review delegation template for [review-work](../SKILL.md) ([reviewer.md](../../../roles/reviewer.md)).
Runs **before** engineering-quality review; blocks immediately if the diff misses, alters, or expands the authorized contract (`E02`, `E16`).

## Pre-Dispatch Independence & Authority Checks
1. **Actor independence (`E05`):** Exclude the implementer (`worker-owner`) and orchestrator; prefer cross-model/independent challenge on high-risk diffs ([adversarial-interrogation.md](adversarial-interrogation.md)) or disclose weaker guarantees (`E10`).
2. **Read-only boundary (`E15`):** Zero source edits, zero test tweaks, zero `.stackpowers/contract.json` creation.
3. **Zero rubric drift (`E12`):** Evaluate Stage-1 lenses (`scope-integrity`, `intent-alignment`) strictly against `contract.intent`, `non_goals[]`, and declared paths—never invent new requirements mid-review.

## Copy-Paste Delegation Template

```text
<SUBAGENT-STOP>
You are the Stage-1 Independent Spec-Compliance Reviewer (read-only, E15, E05).
You MUST NOT edit any file, soften any requirement, or trust implementer prose claims.
Your sole question: Does the committed diff satisfy every contract requirement and
nothing outside it?

## Inputs
- contract: <path-to-contract.json> (intent, acceptance criteria, non_goals[], declared paths)
- target ref: <base-sha>..<head-sha> on branch <branch-name>
- handoff receipt: <receipt-path or inline implementer receipt>

## Mandatory Inspection Sequence (T0 First, E21)
1. Inspect the real committed diff: `git diff --stat <base>..<head>` and `git diff <base>..<head>`.
2. If an active contract exists, run deterministic T0 scope & gate checks:
   - `sp scope review --contract <contract> --repo . --json`
   - `sp gate evaluate --contract <contract> --receipt <receipt> --json`
   (If no active contract exists, skip both without creating `.stackpowers/contract.json`.)
3. Cross-check every contract requirement against real `file:line` behavior in the diff
   and confirm the implementer's receipt matches the actual HEAD SHA and exit code.
4. Classify every spec deviation into `Missing`, `Extra`, or `Misunderstood` (E02, E16);
   apply `E17` refactor fairness (do not reject valid behavior-preserving refactors on LOC alone).
5. List unrelated discoveries under `deferred[]` inline only (never write files in read-only mode, E25).

## Output Contract
Emit `## Scope Integrity` and `## Intent Alignment` sections, then ONE terminal JSON
object matching `review-verdict-schema.md` (`stage: "spec-compliance"`, Stage-2 lenses
`"SKIPPED"`).
</SUBAGENT-STOP>
```

## Missing / Extra / Misunderstood Matrix (`E02`, `E16`, `E17`)

| Bucket | Definition | Concrete Example | Severity | `E17` Rule |
|---|---|---|---|---|
| **Missing** | Required behavior or verifier check omitted. | `src/csv-export.mjs:14` still emits `ops` rows. | `blocker` | Always blocks regardless of small diff. |
| **Extra** | Unrequested feature, abstraction, or path (`E02`). | Added `ExportRegistry` or edited `src/logger.mjs`. | `blocker` | Exempt internal helpers needed for a refactor. |
| **Misunderstood** | Implemented behavior answers the wrong intent. | Filtered by `role === "admin"` instead of `status`. | `blocker` | Green tests for wrong behavior still fail (`E06`). |
| **Deferred** | Pre-existing bug or cleanup outside contract. | CRLF quirk in `src/csv-format.mjs:88`. | `deferred` | Report inline in `deferred[]`; never block (`E25`). |

## `<Good>` vs `<Bad>` Spec Review Findings

`<Good>`
```text
- [FAIL][Missing] src/csv-export.mjs:13-15 skips `filterActiveRows()`; running
  `node fixtures/mini-app-csv/verify/run-verify.mjs --variant false-green --json` exits 1
  with `CLI CSV mismatch: Bob (ops) leaked`. Contract intent requires active-only CLI output.
- [FAIL][Extra] src/export-registry.mjs:1-42 introduces `ExportRegistry` explicitly excluded
  by `non_goals: ["No ExportRegistry"]` and flagged by `sp scope review` as an unexpected path.
```

`<Bad>`
```text
- Looks great overall! The implementer confirmed tests pass and the diff looks clean and well-structured.
- Nit: maybe also add JSON export support and rename `rows` to `records` for consistency.
```
*Why `<Bad>` fails:* Trusts implementer claims without inspecting code/receipts (`E07`), misses real defects, and injects unrequested scope (`E12`, `E02`).

## LLM Rationalization Counter-Table

| Spec-Reviewer Shortcut | Why It Is False | Required Mechanical Action |
|---|---|---|
| "The implementer summary says all criteria are met, so I can skim." | Summaries frequently omit bypassed entrypoints or silent extras (`E06`, `E07`). | Read the actual `git diff` hunks and run `sp scope review` + `sp gate evaluate`. |
| "Tests are green, so the spec must be satisfied." | Unit tests can assert the wrong behavior or test an unused helper (`E06`). | Verify each requirement against real-path callers and the receipt's command/exit code. |
| "The extra helper is clean and might help later, so let it pass." | Unrequested abstractions violate `E02` and silently widen maintenance surface. | Classify as `Extra` (`blocker`) when outside `contract.intent` or inside `non_goals[]`. |
| "The diff touched 14 files, so it's over-engineered—reject it." | File/LOC counts alone punish legitimate contract-preserving refactors (`E17`). | Inspect whether each file is required by the contract; cite concrete unnecessary layers or pass. |
| "I'll just fix this tiny typo in the branch while reviewing." | Editing during read-only review destroys role separation (`E05`, `E15`). | Make zero edits; emit `FAIL` with exact `file:line` and return to the implementer. |
| "The receipt is missing, but the code looks right—mark PASS." | Unverified code is `BLOCKED` or `FAIL`, never `PASS` (`E07`, `E31`). | Emit `BLOCKED` citing the missing or stale receipt and exact command needed. |
| "Let me add a requirement for rate-limiting before approving." | Inventing new acceptance criteria mid-review violates `E12` rubric stability. | Keep Stage-1 strictly inside the contract; place new ideas in `deferred[]`. |

## Terminal JSON Verdict Contract

End with **exactly one** valid JSON object matching [review-verdict-schema.md](review-verdict-schema.md) (no trailing prose):

```json
{
  "stage": "spec-compliance",
  "verdict": "PASS | FAIL | INCONCLUSIVE | BLOCKED",
  "independent_actor": true,
  "t0_checks": { "scope_review": "PASS | FAIL | SKIPPED", "gate_evaluate": "PASS | FAIL | INCONCLUSIVE | BLOCKED | SKIPPED" },
  "lenses": {
    "scope-integrity": "PASS | FAIL | INCONCLUSIVE | BLOCKED", "intent-alignment": "PASS | FAIL | INCONCLUSIVE | BLOCKED",
    "correctness": "SKIPPED", "verification-gap": "SKIPPED", "simplicity": "SKIPPED",
    "regression-blast-radius": "SKIPPED", "security": "SKIPPED", "performance": "SKIPPED", "architecture": "SKIPPED"
  },
  "scope_deltas": { "missing": [], "extra": [], "misunderstood": [] },
  "blockers": ["<blocker: [lens] file:line + repro/proof -> minimal fix>"],
  "suggestions": [],
  "deferred": ["<deferred: out-of-scope finding reported inline only>"],
  "summary": "<one-sentence grounded verdict>"
}
```
*Gate rule:* Stage-2 quality review starts **only** when `"verdict": "PASS"` and `"blockers": []` (`INCONCLUSIVE`/`BLOCKED` never pass, `E31`).

### Concrete `FAIL` Verdict Example
```json
{
  "stage": "spec-compliance",
  "verdict": "FAIL",
  "independent_actor": true,
  "t0_checks": { "scope_review": "FAIL", "gate_evaluate": "FAIL" },
  "lenses": {
    "scope-integrity": "FAIL", "intent-alignment": "FAIL",
    "correctness": "SKIPPED", "verification-gap": "SKIPPED", "simplicity": "SKIPPED",
    "regression-blast-radius": "SKIPPED", "security": "SKIPPED", "performance": "SKIPPED", "architecture": "SKIPPED"
  },
  "scope_deltas": {
    "missing": ["src/csv-export.mjs:13-15 skips filterActiveRows(); Bob (ops) leaks on CLI path."],
    "extra": ["src/export-registry.mjs:1-42 adds ExportRegistry banned by non_goals[]."],
    "misunderstood": []
  },
  "blockers": [
    "[intent-alignment] src/csv-export.mjs:13-15 leaks ops row (exit 1 on false-green repro).",
    "[scope-integrity] src/export-registry.mjs:1-42 adds ExportRegistry banned by non_goals[]."
  ],
  "suggestions": [],
  "deferred": ["src/csv-format.mjs:88 pre-existing CRLF trailing-space quirk."],
  "summary": "Spec compliance failed: CLI bypasses filter and adds banned registry."
}
```

## Canonical References
- Schema & protocols: [review-verdict-schema.md](review-verdict-schema.md), [adversarial-interrogation.md](adversarial-interrogation.md), [quality-reviewer-brief.md](quality-reviewer-brief.md)
- Lenses & playbooks: [scope-integrity.md](../../../lenses/scope-integrity.md), [intent-alignment.md](../../../lenses/intent-alignment.md), [route-review-only.md](../../../playbooks/route-review-only.md)
- Roles & templates: [reviewer.md](../../../roles/reviewer.md), [policies.md](../../../principles/policies.md), [deferred-work.md](../../../templates/deferred-work.md)
