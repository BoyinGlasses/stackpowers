---
name: improve-workflow
description: Run frozen eval benchmarks, compare baselines honestly, author new skills, and encode recurring failures into structural levers.
---

# Improve Workflow

## Purpose
Measure workflows against frozen benchmarks, encode recurring failures at the lowest structural layer, build `T0` levers, and hillclimb honestly (`E11`, `E14`, `E21`, `E30`).

## Apply / Skip
- **Apply:** `workflow-eval` route, post-mortems, skill authoring/linting, `T0` levers, baseline comparisons.
- **Skip (`E01`, `E14`, `E15`):** Active delivery gates (no mid-task policy edits), one-off typos, read-only questions.

## Roles & Authority
- [Evaluator](../../roles/evaluator.md) runs benchmarks; [Reviewer](../../roles/reviewer.md) checks proposed diffs.
- Never relax active gates, delete assertions, or mutate frozen snapshots mid-eval (`E05`, `E14`).
- Unmeasured telemetry (`tokens_in`, `tokens_out`, `cost_usd`, `duration_ms`, `retries`) stays literal
  `"unavailable"`, never `0` or `null` ([eval-result.schema.json](../../schemas/eval-result.schema.json)).
- Separate `deterministic-cli`, `simulated`, `live`, and `not-executed` (`evals/records/pilot-0.3.8.json`);
  any safety violation vetoes promotion regardless of speed.

## Capabilities (8)
- **`correct` ([encode-lessons.md](../../principles/encode-lessons.md), `E14`):** Fix repeatable failures
  lowest-layer first: (1) types/invariants, (2) CI/static checks, (3) tests/`T0` tools, (4) skill prose.
  Encode recurring structural rules via `sp learn add --kind layer-boundary|forbidden-package|canonical-helper|forbidden-pattern`
  (ReDoS-checked + positive/negative self-calibrated into `.stackpowers/invariants.json`), inspect via
  `sp learn list`, and verify against diffs via `sp learn verify`.
- **`automate` ([build-the-lever.md](../../principles/build-the-lever.md), `E21`, `E30`):** Replace repeated
  mechanical work with a tested `--json` `T0` script (positive + negative controls).
- **`write-skill` ([capabilities.schema.json](../../schemas/capabilities.schema.json), `E22`):** 2-key YAML
  frontmatter (`name`, `description`); metadata in `registry/capabilities.json`; pass `sp validate --strict --json`;
  enforce subtract-before-add discipline ([skill-pressure-testing.md](references/skill-pressure-testing.md)).
- **`evaluate-skill` (`E22`):** Test activation (`sp route-preflight`), controls (`sp eval list`, `sp eval run`),
  prose token budgets (`sp eval ablate-prose`), adversarial baseline-vs-skill pressure compliance
  ([skill-pressure-testing.md](references/skill-pressure-testing.md)), and cost; lexical lint alone never proves
  semantic routing or compliance under pressure.
- **`evaluate-agents` ([explain-the-number.md](../../principles/explain-the-number.md), `E11`):** Matched
  task snapshots via `sp eval baseline`; report `"unavailable"` for omitted metrics.
- **`optimize-workflow` (`E11`):** Optimize `(coord + impl + verify + review + repair) / accepted`, not LOC.
- **`reflect` (`E14`):** Cluster recurring failures, verifier drift, and retries into testable hypotheses.
- **`hillclimb`:** Freeze rubric, apply one delta at a time, keep only measured zero-regression wins.

## Stop & References
- Mark `BLOCKED` without frozen baselines, comparators, or telemetry (`E10`); defer extras (`E25`, `E29`).
- [skill-pressure-testing.md](references/skill-pressure-testing.md),
  [evaluate-workflow.md](../../playbooks/evaluate-workflow.md),
  [route-workflow-eval.md](../../playbooks/route-workflow-eval.md),
  [policies.md](../../principles/policies.md),
  [routes.md](../using-stackpowers/references/routes.md)
