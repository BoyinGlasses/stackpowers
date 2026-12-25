# Test-Driven Development Playbook

Drive behavior-first implementation through minimal RED -> GREEN -> refactor cycles where unit or contract behavior is cheaply and meaningfully testable.

## Applicability & Skip Rules
- **When:** Implementing or fixing testable unit, parser, state, or API contract behavior at `verified`+ rigor (`bug-fix`, `feature`, `refactor`).
- **Minimum Rigor:** `verified` (optional on `direct` tasks).
- **Skip when:**
  - Edit is trivial/obvious (`direct` rigor, `E01`) where minimal direct check suffices.
  - Route is read-only (`investigation`, `review-only`, `E15`).
  - Behavior is primarily UI/CLI/external integration where mocks would hide the real defect—pair with or prefer [Create Verifier](create-verifier.md) on the real product path (`E06`).

## Roles & Authority
- **Primary Role:** [Worker/Owner](../roles/worker-owner.md) executes RED -> GREEN cycles; [Verifier](../roles/verifier.md) owns independent acceptance drivers when required.
- **Execution Split (`E21`):** Deterministic `T0` test runners execute every RED/GREEN verification step.
- **Boundary Note:** Owner cannot weaken or delete failing assertions, add `.skip`, swallow exits, or relax thresholds (`E05`, `tools/lib/gate.mjs`).

## Conditional Steps
1. **Select proof layer first:** Verify the target behavior fits observable unit/contract testing ([Test Behavior](../principles/test-behavior.md)). If the contract hinges on CLI/DB/UI wiring, anchor it with [Create Verifier](create-verifier.md) (`E06`) instead of mocking away the product boundary.
2. **Write a failing behavior test:** Encode one `contract.acceptance[]` or invariant from [contract.schema.json](../schemas/contract.schema.json) testing observable inputs/outputs rather than private implementation internals.
3. **Confirm RED on `T0`:** Run the deterministic test command and verify it fails for the exact expected missing/broken behavior (never assume RED without running it).
4. **Implement smallest sufficient change (`execute-work`):** Write the minimal production code in `skills/execute-work/SKILL.md` scope ([Laziness Protocol](../principles/laziness-protocol.md)) required to pass the failing test.
5. **Confirm GREEN and refactor safely:** Re-run `T0` tests. **If** clear duplication or structural friction exists, simplify ([Subtract Before Add](../principles/subtract-before-add.md), `E17`) and re-run without triggering `E05` test-weakening checks.
6. **Bind final evidence (`E07`):** Record final `PASS` into a 14-field receipt via `sp evidence create` against current `HEAD` SHA and `contract_revision`.

## Scope & Non-Duplication Boundaries
- Implementation mechanics live in `execute-work` (`skills/execute-work/SKILL.md`); proof design lives in `design-verification` (`skills/design-verification/SKILL.md`).
- Unrelated bugs exposed during TDD go to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`).
- Reading principles never authorizes unrequested refactors outside contract scope (`E29`).

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Too simple to fail" | Trivial edits hide boundary regressions | Run targeted `T0` RED test before code |
| "Write tests after code" | Post-hoc tests mirror bugs, not intent | Confirm RED failure before GREEN patch |
| "Mock the boundary" | Mocks hide broken CLI/DB/UI wiring (`E06`) | Run real-path verifier (`sp verify run`) |
| "Skip/relax flaky assert" | Masks regressions (`E05`) | Gate rejects test weakening (`E05`) |
| "Refactor while red" | Two moving parts mask the root fault | Keep GREEN first, then refactor + re-run |

## Exit Criteria & Evidence
- Observable RED -> GREEN transition confirmed by `T0` runner, zero `E05` test-weakening violations, and fresh 14-field receipt ([evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)).
- **Stop:** Hand verified slice to `review-work` (`skills/review-work/SKILL.md`) or `sp gate evaluate`.

## Canonical References
- [Create Verifier](create-verifier.md), [Cross-Cutting Policies](../principles/policies.md)
- [Test Behavior](../principles/test-behavior.md), [Prove It Works](../principles/prove-it-works.md), [Laziness Protocol](../principles/laziness-protocol.md), [Subtract Before Add](../principles/subtract-before-add.md)
- [Worker/Owner Role](../roles/worker-owner.md), [Verifier Role](../roles/verifier.md)
- [Contract Schema](../schemas/contract.schema.json), [Evidence Receipt Schema](../schemas/evidence-receipt.schema.json)
- Canonical skills/tools (M2.3+): `execute-work` (`skills/execute-work/SKILL.md`), `design-verification` (`skills/design-verification/SKILL.md`), `review-work` (`skills/review-work/SKILL.md`)
