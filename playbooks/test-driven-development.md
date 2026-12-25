# Test-Driven Development Playbook

Drive behavior-first implementation through strict `RED -> GREEN -> REFACTOR` cycles
where unit or contract behavior is cheaply testable, pairing with real-path verifiers
whenever boundary wiring is at risk.

## The Iron Law
No production code changes for a `verified`+ slice until a deterministic `T0` test
fails first on the real behavior you intend to add or fix.
- If you edited production code before seeing a real `RED` failure, stash or delete
  the untested edit, confirm `RED` first, then write the minimal `GREEN` patch.
- A syntax error, missing import, or broken mock is **not** valid `RED`.
  The assertion itself must fail on observed vs expected behavior.

## Applicability & Skip Rules
| Situation | Apply TDD? | Next Lever |
|---|---|---|
| Logic, parser, validator, state, API contract (`verified`+) | **Yes** | Fast `RED -> GREEN` loop catches regressions early |
| Reproducible bug (`bug-fix` route) | **Yes** | Pin exact defect before patching (`E04`, `E06`) |
| CLI/DB/UI wiring where mocks hide defects | **Pair / Verifier** | Pure unit TDD + [Create Verifier](create-verifier.md) (`E06`) |
| Trivial doc/typo/config edit (`direct`, `E01`) | **Skip** | Direct minimal check avoids ceremony |
| Read-only route (`investigation`, `review-only`, `E15`) | **Skip** | No production writes authorized |

## Roles & Authority
- **Primary:** [Worker/Owner](../roles/worker-owner.md) runs `RED -> GREEN -> REFACTOR`;
  [Verifier](../roles/verifier.md) owns independent acceptance drivers when required.
- **Execution Split (`E21`):** Deterministic `T0` runners execute every check.
  Never infer test results by reading code.
- **Boundary Guard (`E05`):** Never weaken or delete failing assertions, add `.skip`,
  swallow non-zero exits, or relax thresholds (`tools/lib/gate.mjs`).

## The RED -> GREEN -> REFACTOR Loop
1. **Pick the right proof layer:**
   Confirm behavior is observable via public inputs/outputs ([Test Behavior](../principles/test-behavior.md)).
   If the contract hinges on CLI args, SQL, file I/O, or HTTP middleware,
   anchor it with [Create Verifier](create-verifier.md) (`E06`) instead of mocks.
2. **Write one failing behavior test (`RED`):**
   Encode one `contract.acceptance[]` item or invariant from
   [contract.schema.json](../schemas/contract.schema.json) with crisp assertions.
3. **Confirm authentic `RED` on `T0`:**
   Run the test (or `sp verify fault-probe --driver <path> --mode base-red --repo <dir> --json`)
   and verify it fails on the exact missing/broken behavior—not an import crash.
4. **Write the smallest change (`GREEN`):**
   Implement only the minimal code in contract scope ([execute-work](../skills/execute-work/SKILL.md),
   [Laziness Protocol](../principles/laziness-protocol.md)) needed to pass.
5. **Re-run `T0` to confirm `GREEN`:**
   Execute the new test plus the affected suite; require exit `0` and zero skips.
6. **Refactor only while `GREEN` (`E17`):**
   If clear duplication or friction remains, simplify
   ([Subtract Before Add](../principles/subtract-before-add.md)) without altering behavior,
   then re-run `T0` immediately.
7. **Bind receipt & evaluate gate (`E07`):**
   Run `sp verify run` and confirm clearance via `sp gate evaluate`.

## Falsifying Real-Product Tests vs Mock Traps (`E06`)
Mocks validate your assumptions about a dependency, not the real dependency.
- **Mock only non-deterministic edges:** external billing APIs, clocks, or entropy
  behind a narrow boundary.
- **Never mock the contract boundary:** CLI entrypoints, database queries,
  on-disk serialization, or auth middleware. If unit tests mock `writeCsv()` while
  the CLI formats CSV inline, unit tests turn green while the product ships broken.

## `<Good>` vs `<Bad>` TDD Slices

### `<Good>`: Authentic RED -> Minimal GREEN -> Safe Refactor
```text
# 1. RED — run real parser before editing src/csv-filter.mjs
$ node --test tests/csv-filter.test.mjs
not ok 1 - escapes embedded quotes and preserves column order
  AssertionError: expected '"Alice ""A""",ops\n', actual 'Alice "A",ops\n'

# 2. GREEN — minimal fix in src/csv-filter.mjs (quote + escape internal quotes)
$ node --test tests/csv-filter.test.mjs
ok 1 - escapes embedded quotes and preserves column order

# 3. REFACTOR — extract quoteCell(v), re-run suite + real CLI verifier + gate
$ sp verify run --driver verify/run-verify.mjs --contract .stackpowers/contract.json --repo . --out .stackpowers/receipt.json --json
$ sp gate evaluate --contract .stackpowers/contract.json --receipt .stackpowers/receipt.json --repo . --json
```

### `<Bad>`: Post-Hoc Mocked Test (False Green)
```text
# 1. Edit src/csv-filter.mjs and src/cli.mjs first with no failing test.
# 2. Write a unit test mocking writeCsv(); assert mock.callCount === 1.
# 3. Passes immediately (never observed RED); CLI still writes broken CSV on disk.
# 4. Refactor while marking an inconvenient test test.skip(...) -> E05 violation.
```

## Integration with `sp verify run` & `sp gate evaluate`
| Step | Command | Proof Provided |
|---|---|---|
| Base-RED probe | `sp verify fault-probe --driver <p> --mode base-red --repo <d> --json` | Fails on base commit before fix (non-vacuous `RED`) |
| Real-path run | `sp verify run --driver <p> --contract <c> --repo <d> --out <r> --json` | Emits fresh receipt on `HEAD` + `contract_revision` |
| Gate check | `sp gate evaluate --contract <c> --receipt <r> --repo <d> --json` | Enforces `PASS`, freshness (`E07`), and zero `E05` weakening |

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Too simple to fail" | One-line off-by-one and null guards hide regressions | Run targeted `T0` `RED` test before editing code |
| "Write tests right after code" | Post-hoc tests mirror bugs instead of contract intent | Confirm failing `RED` output before `GREEN` patch |
| "Already checked manually once" | Manual runs vanish on the next refactor | Capture repeatable `T0` check + `sp verify run` |
| "Mock DB/CLI to stay fast" | Mocks hide broken SQL, schema drift, and CLI wiring (`E06`) | Pair unit TDD with real-path `sp verify run` |
| "Skip or relax flaky assert" | Weakening assertions masks product regressions (`E05`) | `sp gate evaluate` rejects `.skip` / relaxed bounds |
| "Refactor while RED" | Two moving parts obscure which edit broke behavior | Hit `GREEN` first, then refactor + re-run `T0` |
| "Keep draft code to save time" | Retrofitting tests skips falsification of the fix | Stash draft, prove `RED`, then apply minimal fix |
| "Existing coverage is high" | High line coverage still misses new edge predicates | Add dedicated `RED` case for new acceptance item |
| "Import crash counts as RED" | Syntax/import failure never exercised the assertion | Fix harness until the behavior assertion itself fails |

## Scope & Non-Duplication Boundaries
- Implementation mechanics live in [execute-work](../skills/execute-work/SKILL.md);
  proof design lives in [design-verification](../skills/design-verification/SKILL.md).
- Log unrelated defects in `.stackpowers/deferred-work.md`
  ([deferred-work.md](../templates/deferred-work.md), `E25`)—never fold them in.
- Reading principles never authorizes unrequested refactors (`E29`).

## Exit Criteria & Evidence
- Authentic `RED -> GREEN` confirmed by `T0`, any refactor re-verified `GREEN`,
  zero `E05` violations, and fresh receipt ([evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json))
  passing `sp gate evaluate`.
- **Stop:** Hand verified slice to [review-work](../skills/review-work/SKILL.md).

## Canonical References
- [Create Verifier](create-verifier.md), [Systematic Debugging](systematic-debugging.md), [Policies](../principles/policies.md)
- [Test Behavior](../principles/test-behavior.md), [Prove It Works](../principles/prove-it-works.md)
- [Laziness Protocol](../principles/laziness-protocol.md), [Subtract Before Add](../principles/subtract-before-add.md)
- [Worker/Owner](../roles/worker-owner.md), [Verifier](../roles/verifier.md)
- [Contract Schema](../schemas/contract.schema.json), [Evidence Receipt Schema](../schemas/evidence-receipt.schema.json)
- Canonical skills: [execute-work](../skills/execute-work/SKILL.md), [design-verification](../skills/design-verification/SKILL.md), [review-work](../skills/review-work/SKILL.md)
