# Model & Reasoning Routing Playbook

Separate deterministic `T0` execution from semantic `T1`–`T4` judgment, reuse valid independent proof, track full accepted-task cost, and degrade honestly per host (`E10`, `E11`, `E21`, `E24`).

## Apply / Skip
- **When:** Choosing `T0`–`T4` tiers, reusing receipts, or comparing cost/retries (`verified`+).
- **Skip:** Single-turn `direct` edits (`E01`) with no subagent/verifier fan-out.

## Roles & Authority
- [Orchestrator](../roles/orchestrator.md) calls `sp budget route`; [Evaluator](../roles/evaluator.md) calls `sp budget report`.
- Deterministic checks MUST run as `T0` tools (`executor: "tool"`, `model_required: false`, `E21`).
- Never hardcode vendor model IDs or invent host model-switching (`E10`, `adapters/MATRIX.md`).

## Steps
1. **Route tier (`sp budget route`):**
   ```sh
   sp budget route --step-type <tool|semantic> --risk <low|med|high> [--host <name>] [--escalate] [--receipt <path>] [--contract <path>] [--repo <dir>] --json
   ```
   - `tool` -> always `T0`.
   - `semantic` -> `low`: `T1`, `med`: `T2`, `high`: `T3`, `high --escalate`: `T4` (concrete uncertainty only).
2. **Reuse valid proof (`E24`):** Pass `--receipt`/`--contract`/`--repo`. If `evidence_reuse.reusable === true`, reuse at `T0`;
   if stale/`FAIL`/`BLOCKED`/`INCONCLUSIVE`, rerun (`E07`).
3. **Full accepted-task cost (`E11`):**
   ```sh
   sp budget report --metrics <path> [--repo <dir>] --json
   ```
   Measure `(coord + impl + verify + review + repair) / accepted`; keep human time separate ([explain-the-number.md](../principles/explain-the-number.md)).
   Missing metrics stay literal `"unavailable"`. For swarms, use `--ledger .stackpowers/runs/dispatch-ledger.jsonl`.
4. **Host honesty (`E10`):** `--host cursor` (or unknown) exits `2` (`BLOCKED`). `--host opencode` (`unverified-live`) allows `T0` `tool` steps
   and returns exit `2` for `semantic` routing.

## References
- [rigor-modes.md](../skills/using-stackpowers/references/rigor-modes.md), [checkpoint-resume.md](checkpoint-resume.md),
  [cross-harness-swarm.md](cross-harness-swarm.md), [build-the-lever.md](../principles/build-the-lever.md),
  [context-discipline.md](../principles/context-discipline.md), [policies.md](../principles/policies.md),
  `adapters/MATRIX.md`, `tools/lib/budget.mjs`
