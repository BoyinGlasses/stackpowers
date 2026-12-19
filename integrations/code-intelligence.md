# Code Intelligence Integration (Optional)

Optional integration for symbol-level navigation (definitions, references, callers, type hierarchies, and module dependency graphs) during investigation, refactoring,
  and blast-radius review. Reuses host IDE/LSP services, language compilers/typecheckers, or existing AST tools without building a custom Stackpowers code-intelligence
  server.

## Availability Detection

1. Check whether the active host provides symbol/LSP tools or whether project-local static analyzers (`tsc --noEmit`, `eslint`, `pyright`, `rust-analyzer`, etc.) are installed and runnable.
2. Confirm that the workspace has been indexed or typechecked before relying on caller/reference completeness—stale or unbuilt workspaces can hide cross-file references.

## Read-Only Default & Authorization Rules

- **Strictly read-only:** Symbol lookups, reference searches, and dependency tracing do not modify source files or external state.
- **Read-only route boundary (`E15`):** Running code-intelligence queries during `investigation` or `review-only` does not authorize code edits or speculative cleanups.
- **Context efficiency (`E22`):** Pull targeted symbol definitions and direct caller slices ([Context Discipline](../principles/context-discipline.md)) rather than dumping whole-file ASTs or repository-wide call graphs into model context.
- **Uniform mechanical changes (`E30`):** When symbol/AST inspection shows a uniform mechanical migration across many files, use one tested deterministic `T0` codemod plus compiler/test checks rather than fanning out parallel LLM workers.

## Honest `E10` Fallback Behavior

- **Missing LSP/symbol tools:** Fall back to deterministic text/regex search plus compiler/typechecker/test execution ([Blast Radius](../playbooks/blast-radius.md)), and explicitly note any unverified dynamic dispatch, reflection, or cross-package callers.
- **No fabricated completeness:** Never claim "all callers verified" when only unindexed text search ran without typechecking or runtime/contract tests.

## Canonical References
- [Optional Integrations Overview](README.md)
- [Blast Radius Playbook](../playbooks/blast-radius.md)
- [Review Work Skill](../skills/review-work/SKILL.md)
- [Execute Work Skill](../skills/execute-work/SKILL.md)
- [Context Discipline](../principles/context-discipline.md)
