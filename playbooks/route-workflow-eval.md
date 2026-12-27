# Workflow Eval Route Playbook

Route skill evaluation, agent/model benchmarking, baseline comparison, and workflow
hillclimbing through frozen snapshots, honest telemetry, and isolated artifacts (`E10`, `E11`, `E14`).

## Applicability & Roles (`E05`, `E14`)
- **Route:** `workflow-eval` ([routes.md](../skills/using-stackpowers/references/routes.md)), rigor `engineered` , write
  boundary `eval-artifacts-only` , endpoint `accepted` .
- **Skip:** Product bugs ([route-bug-fix.md](route-bug-fix.md)), features ([route-feature.md](route-feature.md)),
  verifier repair ([route-verifier-maintenance.md](route-verifier-maintenance.md)), or read-only review
  ([route-review-only.md](route-review-only.md)).
- **Roles:** [Evaluator](../roles/evaluator.md) runs matched benchmarks; [Reviewer](../roles/reviewer.md) audits
  candidate diffs. Never mutate active gates mid-flight (`E05`) or replace missing telemetry with `0` ([Explain the
  Number](../principles/explain-the-number.md)).

## Conditional Steps
1. **Preflight & Validate:** Run `sp route-preflight --prompt "<request>" --json` (`E10`, `E22` ) and
  `sp validate --strict --json` (`E23`).
2. **Benchmark & Baseline:** Follow [Evaluate Workflow](evaluate-workflow.md) via `sp eval list --json` ,
  `sp eval baseline --json` , and `sp eval run --tier <all|structural|M0..M6> --json` (`E01`–`E33`, `evals/README.md` ).
3. **Improve & Validate:** Invoke [improve-workflow](../skills/improve-workflow/SKILL.md) (`correct`, `automate` ,
  `write-skill` , `evaluate-skill` , `evaluate-agents` , `optimize-workflow` , `reflect` , `hillclimb` ) and validate
  against historical faults + positive/negative controls (`E14`).
4. **Honest Report:** Emit schema-valid [eval-result.schema.json](../schemas/eval-result.schema.json) recording
  unmeasured `tokens_in` /`tokens_out`/`cost_usd` as `"unavailable"` and unrun comparators as `not-executed` .

## Exit Criteria & References
- `sp route-preflight` , `sp validate --strict` , and `sp eval run` /`baseline` pass with honest `"unavailable"`
  telemetry; defer unrelated debt to [deferred-work.md](../templates/deferred-work.md) (`E02`, `E29` ). Stop at
  `accepted` .
- [Encode Lessons](../principles/encode-lessons.md) , [Build the Lever](../principles/build-the-lever.md) ,
  [Capabilities Schema](../schemas/capabilities.schema.json)
