# Evaluate Workflow Playbook

Run controlled skill, agent, and workflow evaluations on frozen snapshots with positive and negative controls, honest `"unavailable"` telemetry, and non-regressing hillclimb decisions (`E11`, `E14`, `E21`).

## Apply / Skip
- **When:** Benchmarking rules, testing new/edited skills (`write-skill`, `evaluate-skill`), comparing variants (`evaluate-agents`), encoding faults (`correct`), or `hillclimb`.
- **Rigor:** `engineered` (`eval-artifacts-only`).
- **Skip:** Active delivery checks ([create-verifier.md](create-verifier.md)) or read-only questions (`E15`).

## Roles & Authority
- [Evaluator](../roles/evaluator.md) runs frozen suites; [Reviewer](../roles/reviewer.md) audits candidate diffs.
- Never relax gates mid-flight, mutate frozen fixtures, or turn `INCONCLUSIVE`/`BLOCKED`/missing telemetry into `PASS`/`0` (`E05`, `E14`, [explain-the-number.md](../principles/explain-the-number.md)).

## Steps
1. **Preflight:** Confirm clean routing (`E22`) and links (`E23`):
   ```sh
   sp route-preflight --prompt "<eval request>" --json
   sp validate --strict --json
   ```
2. **Pin catalog & baseline:**
   ```sh
   sp eval list --tier all --json
   sp eval baseline --json
   ```
   Separate guardrail ablations from model routing, and keep `deterministic-cli`/`simulated`/`live`/`not-executed`
   distinct (`evals/records/pilot-0.3.8.json`, `evals/pilot-protocol.json`). Never spend paid pilot quota without authorization.
3. **Run frozen suite:** Execute `sp eval run --tier all --json` and verify against
   [eval-result.schema.json](../schemas/eval-result.schema.json) (literal `"unavailable"` for unmeasured metrics).
4. **Cluster faults & build levers (`E14`):** Use [encode-lessons.md](../principles/encode-lessons.md) and
   [build-the-lever.md](../principles/build-the-lever.md) to land one structural fix (types, CI, `T0` tool, or 2-key skill).
5. **Retain or discard (`hillclimb`):** Re-run `eval run`, `eval baseline`, and `validate --strict`;
   keep only measured zero-regression wins.

## References
- [improve-workflow](../skills/improve-workflow/SKILL.md), [route-workflow-eval.md](route-workflow-eval.md),
  [policies.md](../principles/policies.md), [capabilities.schema.json](../schemas/capabilities.schema.json),
  `tools/lib/eval-runner.mjs`, `evals/README.md`
