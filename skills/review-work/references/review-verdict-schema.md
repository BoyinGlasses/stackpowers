# Canonical Review Verdict Schema & 9-Lens Registry

Single source of truth for review verdict JSON and lens identifiers across [review-work](../SKILL.md), Stage-1/Stage-2 briefs, and review playbooks (`E12`, `E31`).

## Canonical 9-Lens Registry (`lenses/*.md`)
Every lens key in `lenses{}` MUST match the exact kebab-case filename in `lenses/` (zero aliases such as `blast_radius` or `verification_gap`):

| Lens ID | Canonical File | Stage | Activation / Skip Rule |
|---|---|---|---|
| `scope-integrity` | [scope-integrity.md](../../../lenses/scope-integrity.md) | Stage 1 | Always (`verified`+); skip trivial 1-line `direct` unless extras appear (`E02`). |
| `intent-alignment` | [intent-alignment.md](../../../lenses/intent-alignment.md) | Stage 1 | Always (`verified`+, `review-only`, ambiguous/derived intent `E16`, `E18`). |
| `correctness` | [correctness.md](../../../lenses/correctness.md) | Stage 2 | Always for code/config/behavioral diffs (`E06`); skip pure prose comments. |
| `verification-gap` | [verification-gap.md](../../../lenses/verification-gap.md) | Stage 2 | Always at `verified`+ or test/threshold edits (`E04`, `E05`, `E07`, `E19`). |
| `simplicity` | [simplicity.md](../../../lenses/simplicity.md) | Stage 2 | Always at `verified`+ (paired with [deslop.md](../../../playbooks/deslop.md), `E17`, `E29`). |
| `regression-blast-radius` | [regression-blast-radius.md](../../../lenses/regression-blast-radius.md) | Stage 2 | Risk-triggered: shared APIs/exports/schemas, refactors, DAG/trunk ([blast-radius.md](../../../playbooks/blast-radius.md), `E20`, `E27`). |
| `security` | [security.md](../../../lenses/security.md) | Stage 2 | Risk-triggered: auth, permissions, parsing/escaping, secrets, subprocess/hooks (`E20`, `E13`). |
| `performance` | [performance.md](../../../lenses/performance.md) | Stage 2 | Risk-triggered: latency/memory/throughput/`"fast"`, hot loops, DB queries (`E18`). |
| `architecture` | [architecture.md](../../../lenses/architecture.md) | Stage 2 | Risk-triggered: `engineered`+ rigor, new deps/public APIs/schemas/state owners (`E29`). |

## Unified Terminal JSON Verdict Schema
Every review stage emits **exactly one** valid terminal JSON object with these 10 canonical keys (strict superset of `{ verdict, blockers, summary }` in [review-work](../SKILL.md)):

```json
{
  "stage": "spec-compliance | engineering-quality | combined",
  "verdict": "PASS | FAIL | INCONCLUSIVE | BLOCKED",
  "independent_actor": true,
  "t0_checks": {
    "scope_review": "PASS | FAIL | SKIPPED",
    "gate_evaluate": "PASS | FAIL | INCONCLUSIVE | BLOCKED | SKIPPED"
  },
  "lenses": {
    "scope-integrity": "PASS | FAIL | INCONCLUSIVE | BLOCKED | SKIPPED",
    "intent-alignment": "PASS | FAIL | INCONCLUSIVE | BLOCKED | SKIPPED",
    "correctness": "PASS | FAIL | INCONCLUSIVE | BLOCKED | SKIPPED",
    "verification-gap": "PASS | FAIL | INCONCLUSIVE | BLOCKED | SKIPPED",
    "simplicity": "PASS | FAIL | INCONCLUSIVE | BLOCKED | SKIPPED",
    "regression-blast-radius": "PASS | FAIL | INCONCLUSIVE | BLOCKED | SKIPPED",
    "security": "PASS | FAIL | INCONCLUSIVE | BLOCKED | SKIPPED",
    "performance": "PASS | FAIL | INCONCLUSIVE | BLOCKED | SKIPPED",
    "architecture": "PASS | FAIL | INCONCLUSIVE | BLOCKED | SKIPPED"
  },
  "scope_deltas": {
    "missing": ["<file:line + missing contract requirement>"],
    "extra": ["<file:line + unrequested symbol or path>"],
    "misunderstood": ["<file:line + expected vs actual behavior>"]
  },
  "blockers": ["<blocker: [lens] file:line + repro/proof -> minimal fix>"],
  "suggestions": ["<suggestion: [lens] file:line + concise improvement>"],
  "deferred": ["<deferred: out-of-scope finding reported inline only (E25)>"],
  "summary": "<one-sentence grounded verdict>"
}
```

## Enum & Gate Consistency Rules
1. **Top-level `verdict` (`E31`):** `PASS | FAIL | INCONCLUSIVE | BLOCKED`. Only `PASS` advances a gate; `INCONCLUSIVE` and `BLOCKED` NEVER pass.
2. **Stage scoping:**
   - `spec-compliance` evaluates `scope-integrity` + `intent-alignment` and sets the 7 Stage-2 lenses to `"SKIPPED"`.
   - `engineering-quality` evaluates `correctness`, `verification-gap`, `simplicity` plus risk-triggered Stage-2 lenses, sets Stage-1 lenses to `"SKIPPED"`, and keeps `scope_deltas` empty arrays.
   - `combined` is allowed only on single-pass `review-only` diffs where both stages run together.
3. **Verdict rollup invariants:**
   - Any active lens `FAIL` or non-empty `blockers[]` -> `verdict` MUST be `"FAIL"`.
   - Else any active lens `BLOCKED` -> `verdict` MUST be `"BLOCKED"`.
   - Else any active lens `INCONCLUSIVE` -> `verdict` MUST be `"INCONCLUSIVE"`.
   - Stage-2 may begin **only** after Stage-1 emits `"verdict": "PASS"` and `"blockers": []`.
4. **Severity naming:** Use `blockers` (`blocker`), `suggestions` (`suggestion`), and `deferred` (`deferred`) everywhere—never invent aliases like `should_fix` or `nits`.
5. **Actor honesty (`E05`, `E10`):** Set `independent_actor: false` and note the weaker guarantee in `summary` whenever the host cannot dispatch an independent subagent or cross-model reviewer.

## Canonical References
- Briefs: [spec-reviewer-brief.md](spec-reviewer-brief.md), [quality-reviewer-brief.md](quality-reviewer-brief.md)
- Playbooks & roles: [route-feature.md](../../../playbooks/route-feature.md), [route-review-only.md](../../../playbooks/route-review-only.md), [bot-review-triage.md](../../../playbooks/bot-review-triage.md), [reviewer.md](../../../roles/reviewer.md)
