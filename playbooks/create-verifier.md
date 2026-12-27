# Create Verifier Playbook

Build a deterministic, calibrated verification harness (`feature-map.json` + real-product driver) that proves contract
behavior on live surfaces without mocking away the system under test.

## Applicability & Roles
- **When:** A repo or feature lacks a calibrated real-product driver (`verified`+ rigor, `E06` ). **Skip:** calibrated
  `T0` checks already cover `contract.acceptance[]` (`E01`) or route is read-only (`E15`).
- **Roles:** [Verifier](../roles/verifier.md) builds and calibrates independently from
  [Worker/Owner](../roles/worker-owner.md) when `independent_required === true` (`E05`); run via `sp verify run` without
  editing product code ([Policies](../principles/policies.md), `E21` ).

## 6-Step Real-Product Harness Recipe (`E06`, `E31`)
1. **Independent expectations:** Derive assertions from `contract.acceptance[]` /`invariants[]`
  ([contract.schema.json](../schemas/contract.schema.json)), never from production shortcuts.
2. **Deterministic seed:** Provision isolated temp dir/DB/fixture inside `--repo` with fixed inputs and zero network
  flakes.
3. **Real product path:** Spawn the actual CLI, HTTP server, DB migration, or Playwright flow (`E06`)—never a mocked
  internal helper.
4. **Assert persisted bytes & exit codes:** Check on-disk files, DB rows, HTTP status, auth denials (`E20`), and
  stderr/stdout.
5. **Idempotent cleanup:** Use `--cleanup <path>` or `finally` teardown safely even on failure.
6. **Artifact survival (`E31`):** Persist failure logs and receipts under `.stackpowers/runs/<run>/` before teardown.

## Polyglot Command-Form vs Script Driver Matrix
`sp verify run` (`tools/lib/verifier/command-form.mjs`) supports safe polyglot commands directly—write a bespoke script
only when needed ([Build the Lever](../principles/build-the-lever.md)):

| Driver Form | Supported Commands / Runtimes | Choose When |
|---|---|---|
| Polyglot (JS/TS) | `node --test`, `npm/pnpm/yarn/bun/deno test`, `vitest`, `jest`, `playwright test` | Existing real-path suite covers contract |
| Polyglot (Other) | `pytest`, `uv run pytest`, `python -m pytest`, `cargo test`, `go test` | Standard language runner covers contract |
| Dedicated `T0` script | `node`, `python`, `go run`, `--driver <script> --runtime pwsh\|sh` + [feature-map.json](../templates/feature-map.json) | Custom seed/teardown, byte checks, or negative controls |
| **Forbidden (`E15`)** | Raw shells (`bash -c`, `cmd`), eval flags (`-e`, `--import`), metachars, URIs | Rejected (`E15_SHELL_VERIFIER_FORBIDDEN`) |

## Scaffold, Drift & Multi-Surface Hygiene
```sh
sp verify scaffold --surface cli|api|ui|db|library [--id <id>] [--out <path>] [--update-feature-map] [--force] [--dry-run] --repo <dir> --json
sp verify run --contract <path> --surface <id|all> --repo <dir> --json
sp verify check-drift --feature-map .stackpowers/feature-map.json --repo <dir> --json
```
- `scaffold` creates `.stackpowers/verifiers/<id>.mjs` + `<id>.neg.json` , refuses overwrites without `--force` , blocks
  path escapes and read-only writes (`E15`).
- If behavior changed intentionally, update via [Maintain Verifier](maintain-verifier.md) ; if product broke, route to
  [Systematic Debugging](systematic-debugging.md) .

## Positive & Negative Control Calibration (`E04`, `E19`, `E31`)
```sh
sp verify run --driver <path> --negative-control <path> --contract <c> --repo <dir> --out <r> --json
```
- `sp verify run` passes the negative-control file via `SP_NEGATIVE_CONTROL_PATH` . Calibration passes **only** when
  positive passes AND negative fails for the intended contract mismatch (`{"verdict":"FAIL","observed":"..."}`, exit `1`
  )—bare syntax crashes do not count. Emit a fresh [evidence-receipt.json](../templates/evidence-receipt.json) (`E07`).
- **CSV calibration:** Run `node fixtures/mini-app-csv/verify/run-verify.mjs --variant positive --json` (exit `0` ,
  checks quoted `"Alice, Jr."` , doubled quotes, column order `name,note,id` , `empty.csv` header) and
  `--variant false-green --json` (exit `1` , `CLI CSV mismatch` despite green unit tests). Keep separate maps/output
  dirs per invocation; `uncovered_features` remain unproved.

## `<Good>` vs `<Bad>` Drivers
- **`<Good>`:** Seed temp SQLite + `input.csv` , spawn real CLI, assert exit `0` + raw UTF-8 bytes + `audit_log` row; on
  `SP_NEGATIVE_CONTROL_PATH` emit `{"verdict":"FAIL","observed":"CLI CSV mismatch"}` + exit `1` and keep
  `.stackpowers/runs/` logs.
- **`<Bad>`:** Import internal helper with mocked `fs`, swallow exceptions, or skip negative control (`E04`/`E19`).

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Unit tests already pass" | Unit mocks miss broken CLI/DB/HTTP wiring (`E06`) | Run real-path driver against live binary/DB/server |
| "Skip negative control, it's obvious" | Uncalibrated drivers silently pass broken code (`E04`) | Require `--negative-control` structured `FAIL` (`E19`) |
| "Wrap command in `sh -c '...'`" | Shell strings invite injection and flaky quoting (`E15`) | Use polyglot command-form or direct script driver |
| "Bare `exit 1` proves negative control" | Crash/import error never tested the contract assertion | Emit `{"verdict":"FAIL","observed":"..."}` on mismatch |
| "Clean up logs on failure too" | Deleting evidence hides root cause (`E31`) | Save logs under `.stackpowers/runs/` before teardown |
| "Copy expected output from the code" | Circular expectations codify bugs as truth | Derive assertions from `contract.acceptance[]` |

## Exit Criteria & References
- Calibrated `T0` driver, `feature-map.json` , preserved logs (`E31`), and fresh receipt
  ([evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)).
- [Prove It Works](../principles/prove-it-works.md) , [Test Behavior](../principles/test-behavior.md) ,
  [design-verification](../skills/design-verification/SKILL.md) , [review-work](../skills/review-work/SKILL.md) ,
  `tools/lib/verifier-runner.mjs`
