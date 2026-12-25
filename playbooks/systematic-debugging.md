# Systematic Debugging Playbook

Isolate root causes with reproducible evidence, falsifiable hypotheses, and the 2-failure premise trap before patching production code.

## Apply / Skip
- **When:** Failing check, bug report, or regression (`bug-fix` route or `FAIL` gate).
- **Skip:** Trivial typo (`direct` `E01`) or read-only `review-only` (`E15`).

## Roles & Authority
- [Worker/Owner](../roles/worker-owner.md) investigates/fixes; [Verifier](../roles/verifier.md) re-runs `T0` checks (`E21`).
- Never suppress symptoms, mask test failures (`E04`, `E05`), or fold unrelated bugs in (`E25`).

## Steps
1. **Reproduce on real path (`E06`):** Run failing CLI/API/UI command ([prove-it-works.md](../principles/prove-it-works.md)); record exit code & output (`E31`).
2. **Causal hypothesis:** Trace callers to `file:line` (`skills/execute-work/SKILL.md`); defer extras ([deferred-work.md](../templates/deferred-work.md), `E25`).
3. **Blast radius (`E20`):** Run [blast-radius.md](blast-radius.md) for shared contracts, schemas, or auth guards.
4. **Minimal repair:** Fix root cause ([laziness-protocol.md](../principles/laziness-protocol.md)) with regression test ([test-driven-development.md](test-driven-development.md)).
5. **2-Fail Premise Trap (`E03`):** After 2 same-premise failures at the same gate, stop patching and [test the premise](../principles/attack-the-premise.md).
6. **Encode lesson (`E14`):** Capture repeatable fault classes via [encode-lessons.md](../principles/encode-lessons.md).

## Worked example: is the CSV helper actually called?
Run `node fixtures/mini-app-csv/verify/run-verify.mjs --variant false-green --log-dir .stackpowers/runs/csv-probe --out-receipt .stackpowers/runs/csv-probe/receipt.json --json`.
Unit tests pass and CLI exits `0`, yet `filtered.csv` includes Bob (`ops`). Save two failed attempts in `history.json`:
```json
[
  {"gate":"csv-cli","premise":"cli-uses-helper","verdict":"FAIL","attempt":1},
  {"gate":"csv-cli","premise":"cli-uses-helper","verdict":"FAIL","attempt":2}
]
```
Run `sp gate evaluate --repo fixtures/mini-app-csv --contract fixtures/mini-app-csv/contract.json --base-dir .stackpowers/runs/csv-probe --receipt .stackpowers/runs/csv-probe/receipt.json --history .stackpowers/runs/csv-probe/history.json --json`.
Expect `FAIL` (exit 1), `RECEIPT_FAIL` + `E03_SAME_PREMISE_LOOP`, `action_required: attack-the-premise`. Even a valid `PASS` is `BLOCKED` (exit 2) while locked.
Testing the helper directly shows the CLI builds CSV inline at `csv-export.mjs:12-17` — disproving the premise. Append:
```json
{"gate":"csv-cli","premise":"cli-uses-helper","type":"premise_test","verdict":"FAIL"}
```
- `discard-false-premise-and-replan`: discard dependent edits and replan around CLI wiring.
- A `PASS` `premise_test` clears only that lock without granting retries or bypassing a failing receipt.

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Quick retry will pass" | Hides deterministic race or flake | Reproduce failing command + exit code (`E06`) |
| "Patch symptom with guard" | Leaves corrupt state upstream (`E04`) | Trace caller to `file:line` root cause |
| "Try one more tweak" | Same-premise looping wastes budget (`E03`) | `sp gate evaluate` locks after 2 fails |
| "Unit test green = fixed" | Unit test may bypass failing path | Re-run original repro command on `HEAD` |
| "Fix nearby bug too" | Expands blast radius silently (`E25`) | Log extra to `.stackpowers/deferred-work.md` |

## Exit & References
- Root cause confirmed, repro + regression tests pass on `HEAD` (`E07`), fresh receipt ([evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)).
- [design-verification](../skills/design-verification/SKILL.md), [review-work](../skills/review-work/SKILL.md)
