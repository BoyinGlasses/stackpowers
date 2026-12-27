# Systematic Debugging Playbook

Isolate root causes with reproducible real-path evidence, single falsifiable
hypotheses, 4 deep debugging techniques, and the 2-failure premise trap before
patching production code.

## Applicability & Skip Rules
| Situation | Apply Debugging? | Next Lever |
|---|---|---|
| Failing `T0` check, bug report, or regression (`bug-fix` / `FAIL` gate) | **Yes** | Run 4-phase causal investigation before any edit |
| Intermittent flake, race, or order-dependent suite failure | **Yes** | Pin deterministic repro, condition wait, or `bisect-polluter` |
| Obvious single-line typo (`direct`, `E01`) | **Skip** | Fix directly and run minimal verification |
| Read-only audit (`review-only`, `E15`) | **Skip** | Report evidence without editing production files |

## Roles & Authority
- [Worker/Owner](../roles/worker-owner.md) investigates, forms hypotheses, and
  applies the minimal causal fix; [Verifier](../roles/verifier.md) re-runs `T0` (`E21`).
- Never suppress symptoms, add `.skip`, weaken assertions (`E04`, `E05`), or bundle
  unrelated bugs into the active fix (`E25`).

## 4-Phase Causal Investigation

### Phase 1: Reproduce on the Real Path (`E06`, `E31`)
1. Run the exact failing CLI, API, DB, or UI command—never rely on a unit mock or
   second-hand summary ([Prove It Works](../principles/prove-it-works.md)).
2. Capture raw stdout, stderr, exit code, and persisted artifacts (`E31`). For
   bug-fix routes, confirm the failure repeats deterministically twice.

### Phase 2: Isolate & Trace State to `file:line`
1. Trace backwards from corrupted output to the exact caller and branch
   (`file:line`), logging real runtime values instead of guessing.
2. Check recent diffs (`git log -p -n 5 <file>`) and environment/config boundaries.
3. For shared contracts, schemas, or auth guards, check [Blast Radius](blast-radius.md)
   (`E20`). Log unrelated defects to `.stackpowers/deferred-work.md`
   ([deferred-work.md](../templates/deferred-work.md), `E25`).

### Phase 3: Form & Falsify One Hypothesis
1. State one falsifiable sentence: *"X happens because `file:line` does Y under Z."*
2. Design the smallest discriminating check that would **disprove** that hypothesis
   before editing production code. Change one variable at a time—never stack edits.

### Phase 4: Minimal Causal Fix & Regression Lock
1. Write a failing real-path or unit regression test first
   ([Test-Driven Development](test-driven-development.md)).
2. Apply the minimal root-cause fix ([Laziness Protocol](../principles/laziness-protocol.md)),
   harden boundary invariants, re-run the original repro on `HEAD`, and encode
   repeatable fault classes via [Encode Lessons](../principles/encode-lessons.md) (`E14`).

## 4 Deep Practical Debugging Techniques
See [debugging-techniques.md](../skills/execute-work/references/debugging-techniques.md)
for copy-paste patterns and `<Good>` vs `<Bad>` snippets.

1. **Root-Cause Backward Tracing:** Walk state corruption backward across each hop
   (`symptom -> transform -> caller -> origin`), printing real values at every
   boundary. Fix the upstream producer—never paper over symptoms downstream (`E04`).
2. **Defense-in-Depth Multi-Layer Validation:** After fixing the origin, enforce
   the invariant across three layers so bad state cannot silently travel:
   - *Entry boundary:* reject malformed CLI/HTTP/IPC inputs at parse time.
   - *Business boundary:* assert domain preconditions before state transitions.
   - *Storage / emit boundary:* guard persistence writes and serialized outputs.
3. **Condition-Based Waiting:** Ban fixed `sleep()` and arbitrary `setTimeout`
   delays. Poll the real observable state predicate (file exists, port bound, DB
   row committed, DOM ready) with a bounded timeout, short interval, and diagnostic
   last-state error on expiry.
4. **Binary-Search Test-Pollution Bisection:** When a test passes in isolation but
   fails in the full suite, isolate the polluting predecessor in `O(log N)` runs:
   ```sh
   sp verify bisect-polluter --target tests/failing.test.mjs --dir tests --json
   ```
   Supports `--candidates <csv>`, `--cmd "<runner>"` (default `node --test`),
   `--repo <dir>`, and `--dry-run`.

## 2-Fail `attack-the-premise` Protocol (`E03`)
After **2 failures** at the same gate under the same premise, STOP patching.
1. Record both failures in `history.json` (`gate`, `premise`, `verdict: "FAIL"`).
2. Run `sp gate evaluate --history <path>` to enforce the premise lock
   (`E03_SAME_PREMISE_LOOP`, `action_required: attack-the-premise`).
   Even a `PASS` receipt returns `BLOCKED` (exit `2`) while the lock is active.
3. Run one discriminating experiment that tests the premise itself (not another fix).
4. Append `{"gate":...,"premise":...,"type":"premise_test","verdict":"PASS|FAIL"}`:
   - `FAIL` -> `discard-false-premise-and-replan`: revert premise-bound edits and replan.
   - `PASS` -> clears only that premise lock; never grants extra retries or overrides `FAIL`.

## Worked Example: Is the CSV Helper Actually Called?
Run `node fixtures/mini-app-csv/verify/run-verify.mjs --variant false-green --log-dir .stackpowers/runs/csv-probe --out-receipt .stackpowers/runs/csv-probe/receipt.json --json`.
Unit tests pass and CLI exits `0`, yet `filtered.csv` still includes Bob (`ops`).
Save two failed attempts in `history.json`:
```json
[
  {"gate":"csv-cli","premise":"cli-uses-helper","verdict":"FAIL","attempt":1},
  {"gate":"csv-cli","premise":"cli-uses-helper","verdict":"FAIL","attempt":2}
]
```
Evaluate the gate with history:
```sh
sp gate evaluate --repo fixtures/mini-app-csv --contract fixtures/mini-app-csv/contract.json \
  --base-dir .stackpowers/runs/csv-probe --receipt .stackpowers/runs/csv-probe/receipt.json \
  --history .stackpowers/runs/csv-probe/history.json --json
```
Expect exit `1` (`RECEIPT_FAIL` + `E03_SAME_PREMISE_LOOP`, `action_required: attack-the-premise`).
Backward tracing shows `csv-export.mjs:12-17` formats CSV inline and never calls
`filterRows()`. Append the falsifying premise test and replan around CLI wiring:
```json
{"gate":"csv-cli","premise":"cli-uses-helper","type":"premise_test","verdict":"FAIL"}
```

## `<Good>` vs `<Bad>` Debugging Traces

### `<Good>`: Trace Backward -> Falsify -> Lock
```text
1. Repro: `sp verify run --driver verify/csv-cli.mjs` -> exit 1; Bob (ops) in filtered.csv.
2. Backward trace: grep callers of filterRows() -> only unit tests; csv-export.mjs:12-17 inline.
3. Falsify: throw inside filterRows() -> CLI still exits 0 (premise "cli-uses-helper" disproved).
4. Fix + guard: wire csv-export.mjs:12-17 to filterRows(), enforce emit check, lock real-path test.
```

### `<Bad>`: Shotgun Symptom Patching
```text
1. Guess "maybe regex strips ops wrong", tweak filterRows() -> CLI still fails (attempt 1).
2. Guess "maybe trim() whitespace", tweak filterRows() again -> CLI still fails (attempt 2).
3. Add post-filter strip in test harness and sleep(200) -> E05 weakening + root cause intact.
```

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Quick retry will pass" | Masks deterministic race or state pollution | Reproduce twice (`E06`) or run `sp verify bisect-polluter` |
| "I already see the bug—patch now" | Guessing skips causal proof and breaks callers | Backward-trace corrupted state to origin `file:line` |
| "Add a null check at symptom only" | Leaves corrupt state flowing upstream (`E04`) | Fix origin producer + add entry/domain/emit guards |
| "Add `sleep(500)` to stop flake" | Arbitrary waits still flake on slow CI | Poll real state predicate with bounded timeout |
| "Try one more tweak on same idea" | 3rd same-premise patch burns budget (`E03`) | `sp gate evaluate --history` locks after 2 fails |
| "Unit test is green, so it's fixed" | Unit test may bypass the broken CLI/DB path | Re-run original real-path repro command on `HEAD` |
| "Change 3 suspects at once" | Multi-variable edits hide which change mattered | Test one falsifiable hypothesis per experiment |
| "Fix that nearby bug while here" | Expands blast radius and tangles diffs (`E25`) | Record extra bug in `.stackpowers/deferred-work.md` |
| "Premise test passed, skip re-run" | Clearing `E03` lock does not prove product fix | Re-run `sp verify run` + `sp gate evaluate` (`E07`) |

## Exit Criteria & References
- Root cause pinned to `file:line`, premise lock resolved if triggered, original repro
  and regression test pass on `HEAD` (`E07`), and fresh receipt emitted
  ([evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)).
- [debugging-techniques.md](../skills/execute-work/references/debugging-techniques.md), [Attack the Premise](../principles/attack-the-premise.md), [Blast Radius](blast-radius.md), [Test-Driven Development](test-driven-development.md)
- [execute-work](../skills/execute-work/SKILL.md), [design-verification](../skills/design-verification/SKILL.md), [review-work](../skills/review-work/SKILL.md)
