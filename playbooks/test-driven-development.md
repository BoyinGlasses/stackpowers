# Test-Driven Development Playbook

Drive behavior-first implementation through strict `RED -> GREEN -> REFACTOR` cycles
where unit/contract behavior is cheaply testable, pairing with real-path verifiers
whenever boundary wiring is at risk.

## The Iron Law, Applicability & Roles (`E01`, `E05`, `E15`, `E21`)
- **Iron Law:** No production edits for a `verified`+ slice until a deterministic `T0`
  test fails (`RED`) on the real behavior (never a syntax/import crash). If you edited
  first, stash the untested edit, confirm `RED`, then apply minimal `GREEN`.
- **Apply:** Logic, parsers, validators, state, API contracts, and `bug-fix` repros; pair
  with [Create Verifier](create-verifier.md) for CLI/DB/UI wiring (`E06`). **Skip:**
  trivial `direct` doc/typo edits (`E01`) or read-only routes (`E15`).
- **Roles:** [Worker/Owner](../roles/worker-owner.md) executes cycles;
  [Verifier](../roles/verifier.md) owns independent drivers. Never weaken assertions,
  add `.skip`, or relax thresholds (`E05`, `tools/lib/gate/evaluate.mjs`).

## RED -> GREEN -> REFACTOR Loop & Mock Boundary (`E06`, `E07`, `E17`)
1. **Pick proof layer:** Test public behavior ([Test Behavior](../principles/test-behavior.md));
   never mock CLI entrypoints, SQL, disk I/O, or auth middleware—mock only external
   non-deterministic edges (billing APIs, clocks, entropy).
2. **Write & confirm authentic `RED`:** Encode one `contract.acceptance[]` item
   ([contract.schema.json](../schemas/contract.schema.json)) and confirm failure via `T0`
   or `sp verify fault-probe --driver <p> --mode base-red --repo <d> --json`.
3. **Minimal `GREEN`:** Land the smallest in-scope patch ([execute-work](../skills/execute-work/SKILL.md),
   [Laziness Protocol](../principles/laziness-protocol.md)) and confirm exit `0` with zero skips.
4. **Refactor only while `GREEN` (`E17`):** Simplify ([Subtract Before Add](../principles/subtract-before-add.md))
   without altering behavior and re-run `T0` immediately.
5. **Bind receipt & gate (`E07`):** Run `sp verify run --driver <p> --contract <c> --repo <d> --out <r> --json`
   and `sp gate evaluate --contract <c> --receipt <r> --repo <d> --json`.

## `<Good>` vs `<Bad>` Slices
- **`<Good>`:** Run `node --test tests/csv-filter.test.mjs` -> `RED` (`AssertionError` on
  escaped quotes) -> minimal fix -> `GREEN` -> extract `quoteCell()`, re-run suite +
  real CLI `sp verify run` + `sp gate evaluate`.
- **`<Bad>`:** Edit prod first, mock `writeCsv()` (`callCount === 1`), never observe `RED`,
  and add `test.skip(...)` during refactor (`E05`).

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Too simple to fail" | One-line off-by-one/null bugs cause regressions | Run targeted `T0` `RED` test first |
| "Write tests right after code" | Post-hoc tests mirror bugs, not contract intent | Confirm failing `RED` before `GREEN` patch |
| "Already checked manually once" | Manual runs vanish on next refactor | Capture repeatable `T0` check + `sp verify run` |
| "Mock DB/CLI to stay fast" | Mocks hide SQL, schema, and CLI wiring bugs (`E06`) | Pair unit TDD with real-path `sp verify run` |
| "Skip or relax flaky assert" | Weakening assertions masks regressions (`E05`) | `sp gate evaluate` rejects `.skip`/relaxed bounds |
| "Refactor while RED" | Two moving parts hide which edit broke behavior | Hit `GREEN` first, then refactor + re-run `T0` |
| "Keep draft code to save time" | Retrofitting tests skips falsification | Stash draft, prove `RED`, then apply minimal fix |
| "Import crash counts as RED" | Crash never exercised the behavior assertion | Fix harness until the assertion itself fails |

## Exit Criteria & Canonical References
- Authentic `RED -> GREEN`, re-verified refactor, zero `E05` violations, unrelated bugs
  deferred to [deferred-work.md](../templates/deferred-work.md) (`E25`, `E29`), fresh
  receipt ([evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)) handed
  to [review-work](../skills/review-work/SKILL.md).
- [Systematic Debugging](systematic-debugging.md), [Policies](../principles/policies.md),
  [Prove It Works](../principles/prove-it-works.md), [design-verification](../skills/design-verification/SKILL.md)
