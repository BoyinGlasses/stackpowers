# Build the Lever

**Rule of thumb:** A small tested tool can eliminate repeated model work.

## When It Applies
- Repeated mechanical checks, manifest validation, SHA binding, log filtering, or diff audits (`E21`).
- Multi-file mechanical migrations where one tested codemod beats repetitive worker loops (`E30`).
- Deterministic verification execution that should run at tier `T0` without LLM inference.

## Guidance
1. Reuse existing native tools, project scripts, and `bin/sp.mjs` commands before building anything new.
2. When repeated deterministic work lacks a native command, build the smallest tested helper (`T0`) rather than burning model turns.
3. Test every lever against both positive controls (valid cases pass) and negative controls (known-bad cases fail).
4. Emit concise structured output (`--json`) with explicit artifact paths so consuming agents avoid rereading raw logs.
5. Avoid overbuilding a generalized platform or custom server when a single focused script suffices.

## Common Failure Modes
- Assigning an expensive reasoning model to execute deterministic tests or scan manifests (`E21`).
- Fanning out parallel workers across dozens of files for a mechanical change a single tested codemod handles (`E30`).
- Shipping an untested helper script that silently passes invalid fixtures (`E19`).

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand task scope, or build unrequested tooling.
