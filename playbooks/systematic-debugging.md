# Systematic Debugging Playbook

Isolate root causes with reproducible real-path evidence, single falsifiable hypotheses, 4 deep debugging techniques,
and the 2-failure premise trap before patching production code.

## Applicability & Roles (`E01`, `E04`, `E05`, `E15`)
- **Apply:** Failing `T0` check, bug report, regression, flake, race, or test-order pollution. **Skip:** obvious 1-line
  typo (`direct`, `E01` ) or read-only audit (`review-only`, `E15` ).
- **Roles:** [Worker/Owner](../roles/worker-owner.md) investigates and fixes causally; [Verifier](../roles/verifier.md)
  re-runs `T0` (`E21`). Never add `.skip` , weaken assertions (`E05`), or bundle unrelated bugs (`E25`).

## 4-Phase Causal Investigation
1. **Reproduce on real path (`E06`, `E31` ):** Run exact failing CLI/API/DB/UI command ([Prove It
  Works](../principles/prove-it-works.md)); capture raw stdout/stderr/exit/artifacts and confirm repeatability twice.
2. **Isolate to `file:line` :** Trace backward from corrupted output to caller/branch, check `git log -p -n 5 <file>` ,
  check [Blast Radius](blast-radius.md) (`E20`), and defer unrelated defects to `.stackpowers/deferred-work.md`
  ([deferred-work.md](../templates/deferred-work.md), `E25` ).
3. **Falsify one hypothesis:** State *"X happens because `file:line` does Y under Z"* and run the smallest
  discriminating test before editing—one variable at a time.
4. **Minimal causal fix & lock:** Write a failing regression test ([TDD](test-driven-development.md)), apply minimal
  root-cause fix ([Laziness Protocol](../principles/laziness-protocol.md)), re-run original repro on `HEAD` , and encode
  repeatable classes ([Encode Lessons](../principles/encode-lessons.md), `E14` ).

## 4 Deep Practical Debugging Techniques
See [debugging-techniques.md](../skills/execute-work/references/debugging-techniques.md) for patterns:
1. **Root-Cause Backward Tracing:** Walk `symptom -> transform -> caller -> origin` with real runtime values; fix the
  upstream producer (`E04`).
2. **Defense-in-Depth Validation:** Guard three layers: entry parse boundary, business precondition, and storage/emit
  write.
3. **Condition-Based Waiting:** Ban fixed `sleep()` ; poll observable state (file/port/DB/DOM) with bounded timeout and
  last-state diagnostics.
4. **Binary-Search Test-Pollution Bisection:** Isolate suite-order polluters in `O(log N)` runs:
   ```sh
   sp verify bisect-polluter --target tests/failing.test.mjs --dir tests --json
   ```
   Supports `--candidates <csv>`, `--cmd "<runner>"`, `--repo <dir>`, and `--dry-run`.

## 2-Fail `attack-the-premise` Protocol (`E03`)
After **2 failures** at the same gate under the same premise, STOP patching:
1. Record both failures in `history.json` (`gate`, `premise`, `verdict: "FAIL"`).
2. Run `sp gate evaluate --history <path>` -> enforces `E03_SAME_PREMISE_LOOP` (`action_required: attack-the-premise`);
  even a `PASS` receipt returns `BLOCKED` (exit `2` ) while locked.
3. Run one discriminating premise experiment and append
  `{"gate":...,"premise":...,"type":"premise_test","verdict":"PASS|FAIL"}` : `FAIL` triggers
  `discard-false-premise-and-replan` ; `PASS` clears only that lock.

**CSV example:** Run
`node fixtures/mini-app-csv/verify/run-verify.mjs --variant false-green --log-dir .stackpowers/runs/csv-probe --out-receipt .stackpowers/runs/csv-probe/receipt.json --json`
(unit tests green, CLI exits `0` , yet Bob/`ops` remains in `filtered.csv` ). Two failed `cli-uses-helper` entries
trigger `E03_SAME_PREMISE_LOOP` ; backward tracing proves `csv-export.mjs:12-17` never calls `filterRows()` . Record
`premise_test: FAIL` and rewire the CLI.

## `<Good>` vs `<Bad>` Traces
- **`<Good>`:** Repro via `sp verify run` -> grep callers of `filterRows()` -> falsify by throwing inside `filterRows()`
  (CLI still exits `0` ) -> wire `csv-export.mjs:12-17` + add real-path regression test.
- **`<Bad>`:** Tweak `filterRows()` twice by guessing, then add post-filter strip + `sleep(200)` in test (`E05`
  weakening).

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Quick retry will pass" | Masks race or state pollution | Reproduce twice (`E06`) or run `sp verify bisect-polluter` |
| "I see the bug—patch now" | Guessing skips causal proof and breaks callers | Backward-trace corrupted state to origin `file:line` |
| "Add null check at symptom only" | Leaves corrupt state flowing upstream (`E04`) | Fix origin producer + entry/domain/emit guards |
| "Add `sleep(500)` to stop flake" | Arbitrary waits still flake on slow CI | Poll real state predicate with bounded timeout |
| "Try one more tweak on same idea" | 3rd same-premise patch burns budget (`E03`) | `sp gate evaluate --history` locks after 2 fails |
| "Unit test is green, so it's fixed" | Unit test may bypass broken CLI/DB path | Re-run original real-path repro on `HEAD` |
| "Fix that nearby bug while here" | Expands blast radius (`E25`) | Defer to `.stackpowers/deferred-work.md` |
| "Premise test passed, skip re-run" | Clearing `E03` lock does not prove product fix | Re-run `sp verify run` + `sp gate evaluate` (`E07`) |

## Exit Criteria & References
- Root cause pinned to `file:line` , premise lock cleared if triggered, original repro + regression pass on `HEAD`
  (`E07`), fresh receipt ([evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)).
- [Attack the Premise](../principles/attack-the-premise.md) , [execute-work](../skills/execute-work/SKILL.md) ,
  [design-verification](../skills/design-verification/SKILL.md) , [review-work](../skills/review-work/SKILL.md)
