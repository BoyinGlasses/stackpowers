# Create Verifier Playbook

Build a deterministic, calibrated verification harness (`feature-map.json` + real-product driver) that proves contract behavior without mocking away the system under test.

## Apply / Skip
- **When:** A repo/feature lacks a reproducible real-product driver (`verified`+ rigor).
- **Skip:** Existing calibrated `T0` tests already cover `contract.acceptance[]` with negative controls (`E01`).

## Roles & Authority
- [Verifier](../roles/verifier.md) (independent when `independent_required === true`, `E05`).
- Run deterministic `T0` scripts (`sp verify run`); never edit product code or weaken thresholds ([policies.md](../principles/policies.md), `E21`).

## Steps
1. **Reuse native levers:** Wrap existing project scripts/CI and [feature-map.json](../templates/feature-map.json) ([build-the-lever.md](../principles/build-the-lever.md)).
2. **Derive expectations independently:** Map `contract.acceptance[]` and `invariants[]` ([contract.schema.json](../schemas/contract.schema.json)), not implementation code.
3. **Model real surfaces (`E06`):** Seeded state, cleanup, persisted consequences, exit codes, and auth denials (`E20`).
4. **Implement `T0` driver (`E21`):** Zero-LLM script emitting pass/fail status, expected vs observed, and log path.
5. **Calibrate positive & negative controls (`E04`, `E19`, `E31`):**
   - Run `sp verify run --driver <path> --negative-control <path>`; combined run passes only if positive passes and broken input fails.
   - Use a readable file inside `--repo` (`SP_NEGATIVE_CONTROL_PATH`).
   - Emit `{"verdict":"FAIL","observed":"…"}` and exit 1 for the intended mismatch (bare exit 1 or crash is not proof).
6. **Emit 14-field receipt (`E07`):** Record [evidence-receipt.json](../templates/evidence-receipt.json) bound to `HEAD`, `contract_revision`, and `verifier.revision`.

## CSV calibration
Run separately from the Stackpowers checkout:
```sh
node fixtures/mini-app-csv/verify/run-verify.mjs --variant positive --json
node fixtures/mini-app-csv/verify/run-verify.mjs --variant false-green --json
```
First exits `0`: `filtered.csv` quotes `"Alice, Jr."`, doubles embedded quotes, preserves newline, and orders `name,note,id`; `empty.csv` writes `id,name\n`.
Second exits `1` for `CLI CSV mismatch` even though unit tests passed and CLI exited `0` (keep for [diagnosis](systematic-debugging.md) and [review](../skills/review-work/SKILL.md)).
Use separate maps/output dirs per invocation; distinct drivers in one map stay `BLOCKED`, and `uncovered_features` remain unproved.

## Exit & References
- Calibrated `T0` driver + `feature-map.json` + valid receipt ([evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)).
- [prove-it-works.md](../principles/prove-it-works.md), [test-behavior.md](../principles/test-behavior.md),
  `skills/design-verification/SKILL.md`, `tools/lib/verifier-runner.mjs`
