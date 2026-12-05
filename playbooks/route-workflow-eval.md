# Workflow Eval Route Playbook

Route skill evaluation, agent/model benchmarking, baseline comparison, and workflow hillclimbing requests through frozen snapshots, honest telemetry, and isolated evaluation artifacts (`E10`, `E11`, `E14`).

## Applicability & Skip Rules
- **Route ID:** `workflow-eval` ([11 Adaptive Routes](../skills/using-stackpowers/references/routes.md))
- **Minimum / Default Rigor:** `engineered`
- **Write Boundary:** `eval-artifacts-only` — writes stay confined to isolated evaluation records, candidate skill/lever branches, or benchmark outputs without mutating active product gates.
- **Endpoint:** `accepted` (calibrated eval report and retain/discard recommendation; never silently mutates active-run policies).
- **Skip when:** Request targets product code debugging or feature delivery (use [Bug Fix Route](route-bug-fix.md) or [Feature Route](route-feature.md)), product verifier repair (use [Verifier Maintenance Route](route-verifier-maintenance.md)), or read-only diff review (use [Review-Only Route](route-review-only.md)).

## Roles & Authority
- **Primary Roles:** [Evaluator](../roles/evaluator.md) (owns matched benchmark execution and baseline comparison) and [Reviewer](../roles/reviewer.md) (audits candidate skill, playbook, or `T0` lever diffs before adoption).
- **Boundary Note:** Never modify active-run acceptance gates mid-flight (`E05`, `E14`), never inflate metrics by omitting failures or replacing missing telemetry with `0` ([Explain the Number](../principles/explain-the-number.md)), and never mix framework comparisons with model-routing experiments.

## Conditional Steps
1. **Verify route & host telemetry capabilities (`sp route-preflight`):** Confirm `workflow-eval` classification, trigger-overlap cleanliness (`E22`), and available host instrumentation (`E10`):
   ```bash
   node bin/sp.mjs route-preflight --prompt "<request>" --json
   ```
2. **Validate bundle & skill registration (`sp validate --strict`):** Ensure all skills, frontmatter keys (`name`, `description`), markdown links (`E23`), and `registry/capabilities.json` entries pass before benchmarking:
   ```bash
   node bin/sp.mjs validate --strict --json
   ```
3. **Execute matched benchmark & baseline comparison (`evaluate-workflow.md`):** Follow [Evaluate Workflow](evaluate-workflow.md) using `sp eval list --json`, `sp eval baseline --json`, and `sp eval run --tier <all|structural|M0..M6> --json` (see `evals/README.md` for `E01`–`E32` catalog details).
4. **Apply improvement method (`improve-workflow`):** Invoke [improve-workflow](../skills/improve-workflow/SKILL.md) to select the matching capability (`correct`, `automate`, `write-skill`, `evaluate-skill`, `evaluate-agents`, `optimize-workflow`, `reflect`, or `hillclimb`) and validate any proposed change against historical faults and positive/negative controls (`E14`).
5. **Report honest verdict (`eval-result.schema.json`):** Emit schema-valid [eval-result.schema.json](../schemas/eval-result.schema.json) summaries recording any unmeasured `tokens_in`, `tokens_out`, or `cost_usd` literally as `"unavailable"` and any unexecuted live comparators as `not-executed`.

## Scope & Non-Duplication Boundaries
- Continuous-improvement methods live in [improve-workflow](../skills/improve-workflow/SKILL.md); controlled evaluation steps live in [Evaluate Workflow](evaluate-workflow.md); measurement rules live in [Explain the Number](../principles/explain-the-number.md).
- Do not bundle unrequested product refactors into eval runs (`E02`, `E29`); log unrelated findings to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md)).

## Exit Criteria & Evidence
- `sp route-preflight` resolves `workflow-eval`, `sp validate --strict --json` exits `0`, and `sp eval run` / `sp eval baseline` produce reproducible, schema-valid verdicts with honest `"unavailable"` telemetry.
- **Stop:** Terminate at `accepted` with explicit retain/discard evidence and disclosed host/comparator limitations (`E10`, `E11`).

## Canonical References
- [Improve Workflow](../skills/improve-workflow/SKILL.md), [Evaluate Workflow](evaluate-workflow.md), [11 Adaptive Routes](../skills/using-stackpowers/references/routes.md)
- [Evaluator Role](../roles/evaluator.md), [Reviewer Role](../roles/reviewer.md), [Explain the Number](../principles/explain-the-number.md), [Encode Lessons](../principles/encode-lessons.md), [Build the Lever](../principles/build-the-lever.md)
- [Eval Result Schema](../schemas/eval-result.schema.json), [Capabilities Schema](../schemas/capabilities.schema.json), [Deferred Work Template](../templates/deferred-work.md)
