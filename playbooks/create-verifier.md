# Create Verifier Playbook

Establish a deterministic, calibrated verification harness (`feature-map.json` + real-product driver) that proves observable contract behavior without mocking away the system under test.

## Applicability & Skip Rules
- **When:** A repo, feature, or bug class lacks a reproducible real-product driver or feature map (`verified`+ rigor, or before bounded autonomous execution).
- **Minimum Rigor:** `verified`.
- **Skip when:** Existing calibrated `T0` tests/drivers already cover every `contract.acceptance[]` property and pass negative-control checks (`E01`).

## Roles & Authority
- **Primary Role:** [Verifier](../roles/verifier.md) (independent actor when `contract.verification.independent_required === true`, `E05`).
- **Execution Split (`E21`):** Verifier designs proof and writes/runs deterministic `T0` scripts (`sp verify run` / native test runner); LLM models never act as the runtime test executor.
- **Boundary Note:** Verifier never edits product code to force `PASS` and never weakens thresholds ([Cross-Cutting Policies](../principles/policies.md)).

## Conditional Steps
1. **Reuse native levers first:** Inspect existing project scripts, CI configs, tests, and [feature-map.json](../templates/feature-map.json) ([Build the Lever](../principles/build-the-lever.md)); wrap native runners before inventing a new harness.
2. **Derive expected behavior independently:** Map every `contract.acceptance[]` and `invariants[]` item ([contract.schema.json](../schemas/contract.schema.json)) from intent and specs—not by copying implementation assumptions (`design-verification` at `skills/design-verification/SKILL.md`).
3. **Model real product surfaces (`E06`):** Populate `.stackpowers/feature-map.json` across actual entrypoints (`cli | ui | api | service | db`) with:
   - Reproducible seeded state and post-run cleanup
   - Real-consequence checks (persistence/reload, CLI stdout/exit codes, API state, unauthorized-actor negative cases `E20`)
4. **Implement deterministic `T0` driver (`E21`):** Build a zero-LLM command script emitting structured pass/fail status, expected vs observed output, and disk log artifacts.
5. **Calibrate against positive and negative controls (`E04`, `E19`, `E31`):**
   - Run against valid baseline/implementation -> expect `PASS`.
   - Use `sp verify run --driver <path> --negative-control <path>`. The **combined** run passes only when the positive passes and the same driver rejects the broken input. A driver that passes on both fails calibration.
   - Supply a readable file inside `--repo` when set. `SP_NEGATIVE_CONTROL_PATH` holds its absolute path. The appended argument is the same path for data, or a file URL for Node module targets (`.js`, `.mjs`, `.cjs`) so imports do not depend on the driver's directory.
   - For the intended mismatch, emit JSON `{"verdict":"FAIL","observed":"…"}` and exit 1. Legacy Node value comparisons such as `assert.strictEqual` are also recognized. Inspect the observation or comparison: a bare exit 1, setup crash or generic `assert.ok` failure is not proof.
6. **Emit and validate 14-field receipt (`E07`):** Record [evidence-receipt.json](../templates/evidence-receipt.json) via `node bin/sp.mjs evidence create` and `node bin/sp.mjs evidence validate`, binding current `HEAD` SHA, `contract_revision`, and `verifier.revision`.

## CSV calibration
Run both commands from the Stackpowers checkout. Keep the runs separate:

```sh
node fixtures/mini-app-csv/verify/run-verify.mjs --variant positive --json
node fixtures/mini-app-csv/verify/run-verify.mjs --variant false-green --json
```

Inspect `filtered.csv` and `empty.csv` next to each returned `logPath`. The first run exits 0: `--where team=core --columns name,note,id` yields Alice and Cara in that column order, quotes `"Alice, Jr."`, doubles embedded quotes and preserves the newline. An unmatched filter writes only `id,name` and a newline.

The second verifier exits 1 with `CLI CSV mismatch`. The unit test passed and the CLI exited 0, yet both files contain Bob from `ops` and the unquoted comma. Keep that failure for [diagnosis](systematic-debugging.md) and [review](../skills/review-work/SKILL.md). A missing input or a different exception is not this result.

Use a separate map and output directory for each invocation. Keep `driver.args` as an array, or use a simple recipe such as `node verify/run-verify.mjs --variant positive`. Relative drivers resolve against `--repo`, otherwise the map directory (its parent for `.stackpowers/feature-map.json`). Reversing two distinct drivers in one map still yields `BLOCKED` and no new receipt. Every ID in `uncovered_features` remains unproved. The fallback `driver-exit-status` alone is not a product assertion.

## Scope & Non-Duplication Boundaries
- Canonical verification design method lives in `design-verification` (`skills/design-verification/SKILL.md`); principles live in [Prove It Works](../principles/prove-it-works.md) and [Test Behavior](../principles/test-behavior.md).
- Do not fabricate metrics or treat `INCONCLUSIVE`/`BLOCKED` (e.g., missing fixture or environment dependency) as `PASS` (`E18`, `E31`).

## Exit Criteria & Evidence
- Calibrated `T0` driver and `feature-map.json` exist, reject a known-bad negative control (`E19`), and emit a valid 14-field receipt ([evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)).
- **Stop:** Hand driver + receipt paths to `execute-work` or `sp gate evaluate`.

## Canonical References
- [Verifier Role](../roles/verifier.md), [Cross-Cutting Policies](../principles/policies.md)
- [Prove It Works](../principles/prove-it-works.md), [Test Behavior](../principles/test-behavior.md), [Build the Lever](../principles/build-the-lever.md)
- [Feature Map Template](../templates/feature-map.json), [Evidence Receipt Template](../templates/evidence-receipt.json)
- [Contract Schema](../schemas/contract.schema.json), [Evidence Receipt Schema](../schemas/evidence-receipt.schema.json)
- Canonical skills/tools (M2.3+): `design-verification` (`skills/design-verification/SKILL.md`), `sp verify run` (`tools/lib/verifier-runner.mjs`)
