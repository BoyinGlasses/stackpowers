# Test Behavior

**Rule of thumb:** Observable contract over incidental implementation.

## When It Applies
- Writing TDD tests, integration tests, or regression checks (`bug-fix`, `feature`, `refactor`).
- Diagnosing brittle tests that break on valid refactors or pass while user flows fail (`E06`, `E17`).
- Reviewing test changes for deleted assertions, skipped cases, or relaxed thresholds (`E05`).

## Guidance
1. Assert observable outputs, side effects, and contract invariants—not private helper calls or internal state shape.
2. Follow RED -> GREEN -> refactor when cheap and meaningful: verify the test fails for the right reason before fixing.
3. Choose the right proof layer: use real runtime/CLI/API drivers rather than artificial unit mocks when testing integration (`E06`).
4. Include boundary, empty, ordering, and unauthorized negative cases alongside happy paths (`E20`).
5. Never delete assertions, add `.skip`, swallow exit codes, or relax thresholds to pass a gate (`E05`).

## Common Failure Modes
- Mocking the database or parser so unit tests pass while the real CLI/UI corrupts output (`E06`).
- Coupling assertions to internal function names so legitimate structural refactors fail (`E17`).
- Weakening a failing test threshold without independent gate-change authorization (`E05`).

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand task scope, or rewrite unrelated tests.
