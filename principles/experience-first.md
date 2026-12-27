# Experience First

**Rule of thumb:** Lock user-visible behavior and failure states before designing internal modules, schemas, or abstractions.

## When It Applies
- Framing user-facing features, CLI commands, APIs, workflows, or UI changes (`frame-task`).
- Choosing between competing module shapes or interaction flows (`design-architecture`, Caller-First `2-Shape Rule`).
- Reviewing whether an implementation solves the real human/caller task rather than an internal proxy (`E16`).

## Guidance
1. **Start at the observable surface:** Write down the concrete input, output, empty state, error recovery, and exit behavior a user or caller sees before sketching tables, classes, or helper layers.
2. **Make unhappy paths first-class:** Specify what users observe on invalid input, partial failure, slow dependencies, permission denial (`E13`, `E15`), or missing capabilities (`E10`)—never leave error UX as an afterthought.
3. **Preview before building:** For UI wireframes, Mermaid flows, or multi-slice plans, inspect the concrete artifact early (for example via `sp plan preview`) so intent mismatches surface before production code is written.
4. **Trace internals backward from experience:** Every schema field, state transition, and module boundary must justify itself by serving an observable contract outcome; cut internal machinery that has no user-visible effect ([subtract-before-add.md](subtract-before-add.md)).
5. **Measure the real journey:** Verify end-to-end behavior on the actual entry surface (CLI, HTTP, UI, library call) rather than only testing private helpers ([test-behavior.md](test-behavior.md), [prove-it-works.md](prove-it-works.md)).

## Common Failure Modes
- Designing elaborate storage schemas or plugin registries first and forcing awkward UX/CLI flags onto callers later (`E02`).
- Specifying only the happy path while shipping cryptic stack traces, silent drops, or broken empty states.
- Treating passing unit tests on internal helpers as proof that the user-visible workflow works (`E06`).

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand `contract.intent`, or perform unrequested UX redesigns.
