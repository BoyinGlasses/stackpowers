# Evaluate Workflow Playbook

Run controlled skill, agent, and workflow evaluations on frozen snapshots with positive and negative controls, honest `"unavailable"` telemetry, and non-regressing hillclimb decisions (`E11`, `E14`, `E21`).

## Applicability & Skip Rules
- **When:** Benchmarking framework rules, testing a new or edited skill (`write-skill`, `evaluate-skill`), comparing model/role variants (`evaluate-agents`), encoding recurring faults (`correct`), or running a `hillclimb` iteration.
- **Minimum Rigor:** `engineered` (`eval-artifacts-only` write boundary unless an independent review approves merging a retained improvement).
- **Skip when:** Running active product delivery checks (use [Create Verifier](create-verifier.md) / [Maintain Verifier](maintain-verifier.md)) or answering read-only product questions (`E15`).

## Roles & Authority
- **Primary Roles:** [Evaluator](../roles/evaluator.md) (owns frozen benchmark runs, baseline comparisons, and candidate analysis) and [Reviewer](../roles/reviewer.md) (independently audits candidate skill/lever/policy diffs before retention).
- **Boundary Note (`E05`, `E14`):** Never relax active-run task gates mid-flight, never mutate frozen benchmark fixtures during a trial, and never convert `INCONCLUSIVE`/`BLOCKED` or missing telemetry into `PASS` or `0` ([Explain the Number](../principles/explain-the-number.md)).

## Conditional Steps
1. **Preflight routing & catalog integrity (`sp route-preflight`, `sp validate --strict`):** Confirm the target prompt routes cleanly without lexical overlap (`E22`) or broken links (`E23`):
   ```bash
   node bin/sp.mjs route-preflight --prompt "<eval request>" --json
   node bin/sp.mjs validate --strict --json
   ```
2. **Inspect frozen eval catalog & baseline (`sp eval list`, `sp eval baseline`):** Pin the exact scenario tier (`structural`, `M0`–`M6`, or `all`) and baseline record before introducing any candidate change:
   ```bash
   node bin/sp.mjs eval list --tier all --json
   node bin/sp.mjs eval baseline --json
   ```
   - Keep framework guardrail ablations (`baseline_unit_only` vs `stackpowers`) strictly separate from model-routing experiments, separate `deterministic-cli` / `simulated` / `live` / `not-executed` evidence (see the frozen 18-session natural-prompt pilot spec in `evals/records/pilot-0.3.8.json`), and preserve `not-executed` / `"unavailable"` fields (including `spend_per_accepted_task` when spend is missing or `accepted === 0`) for unrun comparators. Do not run paid live pilot sessions without explicit spend authorization, and keep 0.4+ conditional experiments out of 0.3.x release gates.
3. **Run frozen suite with positive & negative controls (`sp eval run`):** Execute deterministic control scenarios and verify both positive controls (`PASS`) and known-bad/adversarial controls (`FAIL` caught):
   ```bash
   node bin/sp.mjs eval run --tier all --json
   ```
   - Validate all emitted records against [eval-result.schema.json](../schemas/eval-result.schema.json) (`tokens_in`, `tokens_out`, `cost_usd` strictly literal `"unavailable"` when unmeasured).
4. **Synthesize failure clusters & build structural fixes (`reflect`, `correct`, `automate`):** When repeatable faults appear (`E14`), apply [Encode Lessons](../principles/encode-lessons.md) and [Build the Lever](../principles/build-the-lever.md) to propose one focused change (type/schema guard, static check, `T0` tool, or concise skill update with `name` + `description` frontmatter only and [capabilities.schema.json](../schemas/capabilities.schema.json) metadata).
5. **Test single candidate delta & decide retain vs discard (`hillclimb`):** Re-run `sp eval run --tier <tier> --json`, `sp eval baseline --json`, and `sp validate --strict --json` on the isolated candidate. Retain only when measured accepted quality or whole-task cost improves with zero control regressions; otherwise discard.

## Scope & Non-Duplication Boundaries
- Continuous-improvement definitions (`correct`, `automate`, `write-skill`, `evaluate-skill`, `evaluate-agents`, `optimize-workflow`, `reflect`, `hillclimb`) live in [improve-workflow](../skills/improve-workflow/SKILL.md).
- Route dispatch rules live in [Workflow Eval Route](route-workflow-eval.md); metric honesty rules live in [Explain the Number](../principles/explain-the-number.md).
- Deterministic eval execution lives in `tools/lib/eval-runner.mjs` and `evals/README.md` (`E01`–`E32` catalog in `evals/scenarios.json`).

## Exit Criteria & Evidence
- `sp validate --strict --json` exits `0`, `sp eval run --tier all --json` exits `0` (`failed === 0`) with schema-valid `eval-result` records, and any unmeasured metric is explicitly recorded as `"unavailable"`.
- **Stop:** Emit a clear retain or discard verdict backed by baseline-vs-candidate evidence, stopping at `accepted` without modifying unrelated product code (`E02`, `E29`).

## Canonical References
- [Improve Workflow](../skills/improve-workflow/SKILL.md), [Workflow Eval Route](route-workflow-eval.md), [Evaluator Role](../roles/evaluator.md), [Reviewer Role](../roles/reviewer.md)
- [Encode Lessons](../principles/encode-lessons.md), [Build the Lever](../principles/build-the-lever.md), [Explain the Number](../principles/explain-the-number.md), [Cross-Cutting Policies](../principles/policies.md)
- [Eval Result Schema](../schemas/eval-result.schema.json), [Capabilities Schema](../schemas/capabilities.schema.json)
