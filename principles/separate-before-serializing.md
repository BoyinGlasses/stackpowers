# Separate Before Serializing

**Rule of thumb:** Compute pure domain decisions as structured data first; format strings, CLI text, or wire payloads at the edge.

## When It Applies
- Building CLI commands (`--json` + human summary), report generators, compilers, or API handlers.
- Refactoring code that mixes business rules with string concatenation or console I/O.

## Guidance
1. Separate pure decision logic (`{ verdict, exitCode, violations }`) from presentation (`JSON.stringify` vs human lines).
2. Keep internal state structured until the final output boundary—never re-parse your own formatted human strings downstream.
3. Test behavioral invariants directly on structured outputs as well as the real product entrypoint (`E06`).
4. Apply **Decision-Delta Citation**: cite this principle only when separating computation from serialization/I/O.

## Common Failure Modes
- Interleaving `process.stdout.write` / `process.exit` inside mid-level helpers so `--dry-run` or callers cannot inspect results.
- Stringly-typed status checks (`output.includes("ok")`) where structured fields exist.

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand task scope, or perform broad unrequested refactors.
