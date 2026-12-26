# Create Verifier Playbook

Build a deterministic, calibrated verification harness (`feature-map.json` +
real-product driver) that proves contract behavior on live surfaces without mocking
away the system under test.

## Applicability & Skip Rules
- **When:** A repo or feature lacks a reproducible real-product driver (`verified`+
  rigor, or whenever CLI/API/DB/UI wiring can fail behind green unit tests, `E06`).
- **Skip:** Existing calibrated `T0` checks already cover every `contract.acceptance[]`
  entry with proven negative controls (`E01`), or route is read-only (`E15`).

## Roles & Authority
- [Verifier](../roles/verifier.md) builds and calibrates the harness (independent from
  [Worker/Owner](../roles/worker-owner.md) when `independent_required === true`, `E05`).
- Execute deterministic `T0` drivers via `sp verify run`; never edit product code or
  weaken thresholds to manufacture `PASS` ([Policies](../principles/policies.md), `E21`).

## End-to-End Harness Design Recipe (`E06`, `E31`)
1. **Derive expectations independently:** Read `contract.acceptance[]` and
   `invariants[]` ([contract.schema.json](../schemas/contract.schema.json)), never copy
   implementation shortcuts from production code.
2. **Seed deterministic state:** Provision an isolated temp dir, ephemeral DB schema,
   or seeded fixture inside `--repo` / scratch path with fixed inputs and zero external
   network flakes.
3. **Execute the real product path:** Invoke the actual compiled CLI, HTTP server, DB
   migration, or Playwright browser flow (`E06`)—never import a mocked internal helper.
4. **Assert persisted bytes & exit codes:** Inspect on-disk files, DB rows, HTTP status
   codes, auth denials (`E20`), and exact stderr/stdout contracts.
5. **Run idempotent cleanup:** Pass `--cleanup <path>` or a `finally` teardown that
   removes temp state safely even after failure so repeat runs stay deterministic.
6. **Ensure artifact survival (`E31`):** Persist failure logs, observed diffs, and
   receipts under `.stackpowers/runs/<run>/` before cleanup removes temp fixtures.

## Polyglot Command-Form vs Dedicated Script Matrix
`sp verify run` and `contract.verification.driver` (`tools/lib/verifier/command-form.mjs`)
support safe polyglot test commands directly—write a custom script only when needed:

| Driver Form | Supported Commands / Runtimes | Choose When |
|---|---|---|
| Polyglot command-form (JS/TS) | `node --test`, `npm/pnpm/yarn/bun/deno test`, `vitest`, `jest`, `playwright test` | Repo already has real-path tests covering contract acceptance |
| Polyglot command-form (Other) | `pytest`, `uv run pytest`, `python -m pytest`, `cargo test`, `go test` | Existing suite runs cleanly via standard language test runner |
| Dedicated `T0` script driver | `node`, `python`, `go run`, `--driver <script> --runtime pwsh\|sh` + `feature-map.json` | Need custom seed/teardown, CLI/DB byte checks, or negative controls |
| **Forbidden (`E15`)** | Raw shells (`bash -c`, `cmd`), eval flags (`-e`, `--import`), metachars, URIs | Rejected with `E15_SHELL_VERIFIER_FORBIDDEN`—never wrap via shell |

Reuse existing repo levers and [feature-map.json](../templates/feature-map.json)
before inventing bespoke harnesses ([Build the Lever](../principles/build-the-lever.md)).

## Scaffolding a Reusable Verifier (`sp verify scaffold`)
Bootstrap a surface-aware ESM driver and known-bad negative control fixture in one command:
```sh
sp verify scaffold --surface cli|api|ui|db|library [--id <id>] [--out <path>] [--update-feature-map] [--force] [--dry-run] --repo <dir> --json
```
- **Defaults:** writes `.stackpowers/verifiers/<id>.mjs` and `<driver-dir>/<id>.neg.json`
  (default `<id>` is `<surface>-verify`), tailored to the stack detected in `--repo`.
- **Calibration out of the box:** run immediately with
  `sp verify run --driver .stackpowers/verifiers/<id>.mjs --negative-control .stackpowers/verifiers/<id>.neg.json --repo . --json`
  before customizing the positive check for your real product surface.
- **Feature map sync:** pass `--update-feature-map` to create or upsert `.stackpowers/feature-map.json`.
- **Safety (`E15`):** refuses overwrites without `--force`, blocks path escapes outside `--repo`,
  and refuses writes under active read-only contracts. Preview with `--dry-run`.

## Drift Detection & Multi-Surface Hygiene
- Bind each product surface (`cli`, `api`, `db`, `ui`) to explicit files in
  `feature-map.json` and run `sp verify run --contract <path> --surface <id|all>`.
- After production changes, check harness staleness with
  `sp verify check-drift --feature-map .stackpowers/feature-map.json --repo <dir> --json`.
- If product behavior changed intentionally, update expectations via
  [Maintain Verifier](maintain-verifier.md); if product broke, route to
  [Systematic Debugging](systematic-debugging.md).

## Positive & Negative Control Calibration (`E04`, `E19`, `E31`)
A verifier that only ever passed is uncalibrated—it may pass broken builds too.
1. Run positive and known-bad negative control together:
   ```sh
   sp verify run --driver <path> --negative-control <path> --contract <c> --repo <dir> --out <r> --json
   ```
2. Place the negative control as a readable file inside `--repo`; `sp verify run`
   passes its path via `SP_NEGATIVE_CONTROL_PATH`.
3. Combined calibration passes **only** if the positive run passes AND the known-bad
   input fails for the intended contract mismatch—emitting structured
   `{"verdict":"FAIL","observed":"..."}` and exiting `1`. A syntax crash or bare
   `exit 1` without observed mismatch is **not** valid calibration.
4. Emit a fresh [evidence-receipt.json](../templates/evidence-receipt.json) tied to
   `HEAD`, `contract_revision`, and `verifier.revision` (`E07`).

## CSV calibration
Run separately from the Stackpowers checkout:
```sh
node fixtures/mini-app-csv/verify/run-verify.mjs --variant positive --json
node fixtures/mini-app-csv/verify/run-verify.mjs --variant false-green --json
```
First exits `0`: `filtered.csv` quotes `"Alice, Jr."`, doubles embedded quotes,
preserves newline, and orders `name,note,id`; `empty.csv` writes `id,name\n`.
Second exits `1` for `CLI CSV mismatch` even though unit tests passed and CLI exited
`0` (keep for [diagnosis](systematic-debugging.md) and [review](../skills/review-work/SKILL.md)).
Use separate maps/output dirs per invocation; distinct drivers in one map stay
`BLOCKED`, and `uncovered_features` remain unproved.

## `<Good>` vs `<Bad>` Verifier Drivers

### `<Good>`: Real CLI + Persisted Byte & DB Check
```text
1. Seed temp SQLite DB + input.csv inside run dir; register finally cleanup.
2. Spawn `node bin/export-cli.mjs --in input.csv --out out/filtered.csv --db tmp.db`.
3. Assert exit === 0, read raw UTF-8 bytes of out/filtered.csv, query audit_log row.
4. On SP_NEGATIVE_CONTROL_PATH (malformed role), assert mismatch -> emit
   {"verdict":"FAIL","observed":"CLI CSV mismatch"} + exit 1; keep log in .stackpowers/runs/.
```

### `<Bad>`: Mocked Unit Wrapper (Vacuous Green)
```text
1. Import formatRow() directly and mock fs.writeFileSync() -> skips real CLI + disk I/O.
2. Assert `exitCode !== 2` or swallow exceptions in try/catch -> hides broken builds.
3. Skip negative control ("positive passed, so harness works") -> E04/E19 blind spot.
```

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Unit tests already pass" | Unit mocks miss broken CLI/DB/HTTP wiring (`E06`) | Run real-path driver against live binary/DB/server |
| "Skip negative control, it's obvious" | Uncalibrated drivers silently pass broken code (`E04`) | Require `--negative-control` structured `FAIL` (`E19`) |
| "Wrap command in `sh -c '...'`" | Shell strings invite injection and flaky quoting (`E15`) | Use polyglot command-form or direct script driver |
| "Bare `exit 1` proves negative control" | Crash/import error never tested the contract assertion | Emit `{"verdict":"FAIL","observed":"..."}` on mismatch |
| "Clean up logs on failure too" | Deleting evidence hides root cause (`E31`) | Save logs under `.stackpowers/runs/` before teardown |
| "Copy expected output from the code" | Circular expectations codify bugs as truth | Derive assertions from `contract.acceptance[]` |
| "Reuse one dirty fixture across runs" | Stale rows/files cause order-dependent false passes | Seed isolated state + idempotent `--cleanup` |
| "Put two drivers in one feature-map run" | Mixed drivers stay `BLOCKED` and blur coverage | Separate output dirs/maps per invocation |

## Exit Criteria & References
- Calibrated `T0` driver (positive `PASS` + negative control structured `FAIL`),
  `feature-map.json`, preserved run logs (`E31`), and fresh receipt
  ([evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)).
- [Prove It Works](../principles/prove-it-works.md), [Test Behavior](../principles/test-behavior.md), [Build the Lever](../principles/build-the-lever.md)
- [design-verification](../skills/design-verification/SKILL.md), [review-work](../skills/review-work/SKILL.md), `tools/lib/verifier-runner.mjs`
