---
name: improve-workflow
description: Run frozen eval benchmarks, compare baselines honestly, author new skills, and encode recurring failures into structural levers.
---

# Improve Workflow

## Purpose
Measure Stackpowers workflows and agent routing against frozen benchmarks, encode recurring failure classes at the lowest effective structural layer, build tested `T0` automation levers, and iterate via controlled hillclimbing (`E11`, `E14`, `E21`, `E30`).

## Applicability & Skip Rules
- **Apply:** `workflow-eval` route, post-mortem synthesis of repeated failures, new skill authoring/linting, deterministic `T0` lever creation, and controlled baseline-vs-candidate benchmark comparisons.
- **Skip (`E01`, `E14`, `E15`):** Active feature/bug delivery gates (never mutate active-run policies mid-task), one-off human typos without recurring failure evidence, or read-only product questions.

## Roles & Authority
- [Evaluator](../../roles/evaluator.md) (primary owner of benchmark execution, failure clustering, and improvement proposals), [Reviewer](../../roles/reviewer.md) (independent review of proposed skill/policy/lever diffs).
- **Hard boundaries (`E05`, `E10`, `E11`, `E14`):**
  - Never silently relax active-run acceptance gates, delete assertions, or mutate frozen benchmark snapshots mid-eval.
  - Record unmeasured telemetry (`tokens_in`, `tokens_out`, `cost_usd`, `duration_ms`, `retries`) strictly as literal `"unavailable"`, never `0` or `null` ([eval-result.schema.json](../../schemas/eval-result.schema.json)).
  - Keep framework guardrail comparisons strictly separate from model-routing experiments; separate `deterministic-cli`, `simulated`, `live`, and `not-executed` evidence explicitly (`evals/records/pilot-0.3.8.json`), and treat any safety violation as a promotion veto regardless of speed.

## Continuous Improvement Capabilities (8)
- **`correct` ([encode-lessons.md](../../principles/encode-lessons.md), `E14`):** Act on repeatable failure classes—not one-off slips—from strongest to weakest layer: (1) domain/type invariants making invalid states unrepresentable, (2) static/CI checks, (3) executable regression tests or `T0` tools, (4) concise skill prose. Prove every new rule catches historical faults while passing valid baselines.
- **`automate` ([build-the-lever.md](../../principles/build-the-lever.md), `E21`, `E30`):** Replace repeated model work or uniform multi-file mechanical edits with a small, tested `T0` script emitting structured `--json` output and validated with positive and negative controls.
- **`write-skill` ([capabilities.schema.json](../../schemas/capabilities.schema.json), `E22`):** Author concise skills with clear triggers, `skip_when`, proof, and evals. Keep `SKILL.md` YAML frontmatter strictly limited to `name` and `description`, place custom metadata in `registry/capabilities.json`, and pass `sp validate --strict --json` with zero trigger overlap (`E22`).
- **`evaluate-skill` (`E22`):** Measure skill activation (`sp route-preflight`), behavioral positive/negative controls (`sp eval run`), cost, and output quality. Never treat lexical overlap lint alone as proof of semantic routing accuracy.
- **`evaluate-agents` ([explain-the-number.md](../../principles/explain-the-number.md), `E11`):** Compare model or role variants on matched task snapshots holding rubric, budgets, and environment constant (`sp eval baseline`), reporting `"unavailable"` for any host-omitted metrics.
- **`optimize-workflow` (`E11`):** Optimize accepted-output quality and whole-task cost (`(coord + impl + verify + review + repair) / accepted`) rather than LOC, agent count, or single-call token count in isolation.
- **`reflect` (`E14`):** Synthesize recurring failure clusters, verifier drift, and retry/repair patterns across recorded receipts and session transcripts into concrete candidate hypotheses.
- **`hillclimb`:** Freeze benchmark scenarios and rubric, apply one candidate delta at a time, test repeatably across positive and negative controls, and retain only on measured improvement with zero regression—otherwise discard.

## Stop & Deferral Rules
- Stop and mark `BLOCKED` when frozen baselines, matched comparators, or required host telemetry are absent (`E10`); never extrapolate percentage wins from unrun baselines.
- Log unrelated out-of-scope refactors to `.stackpowers/deferred-work.md` (`E25`, `E29`).

## Canonical References
- Playbooks: [evaluate-workflow.md](../../playbooks/evaluate-workflow.md), [route-workflow-eval.md](../../playbooks/route-workflow-eval.md)
- Role & Principles: [evaluator.md](../../roles/evaluator.md), [encode-lessons.md](../../principles/encode-lessons.md), [build-the-lever.md](../../principles/build-the-lever.md), [explain-the-number.md](../../principles/explain-the-number.md), [policies.md](../../principles/policies.md)
- Schemas & Routing: [eval-result.schema.json](../../schemas/eval-result.schema.json), [capabilities.schema.json](../../schemas/capabilities.schema.json), [routes.md](../using-stackpowers/references/routes.md)
