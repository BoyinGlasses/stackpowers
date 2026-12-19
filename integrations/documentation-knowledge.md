# Documentation / Knowledge Integration (Optional)

Optional integration for retrieving repository documentation, architectural records, API specs, dependency docs, and internal knowledge bases to ground contracts
  and design decisions. Reuses local repository files, installed package types/docs, and existing host search/docs MCP tools without building a custom Stackpowers
  knowledge server.

## Availability Detection

1. Check local repository documentation (`README.md`, `UPSTREAM.md`, local `docs/` or ADRs) and installed dependency sources/types on disk first.
2. When querying external API docs or internal knowledge bases via host MCP/CLI tools, verify live tool availability and network/workspace access before relying on retrieved entries.

## Read-Only Default & Authorization Rules

- **Strictly read-only:** Knowledge lookup, spec reading, and upstream documentation retrieval do not mutate external wikis or repositories.
- **Explicit authorization for private/external sources:** Accessing private internal knowledge bases or authenticated doc stores requires explicit user authorization
  and host-managed credentials. Never dump private tokens or sensitive internal document bodies into `.stackpowers/` checkpoints or committed files.
- **Progressive disclosure (`E22`):** Retrieve only the targeted section or API contract needed for the active task ([Context Discipline](../principles/context-discipline.md)) instead of loading entire manuals into prompt context.
- **No implicit workflow or scope authorization (`E29`):** Reading documentation, architecture references, or [Cross-Cutting Policies](../principles/policies.md)
  informs local judgment only and **never authorizes** extra features, unrequested refactors, or scope expansion ([Frame Task Skill](../skills/frame-task/SKILL.md)).

## Honest `E10` Fallback Behavior

- **Unavailable external docs or offline environment:** Rely on verified local repo files, installed package source/types, and explicit contract assumptions; mark
  any unverified external API behavior or undocumented contract detail as `INCONCLUSIVE` / `clarification_needed` rather than guessing signatures (`E10`).

## Canonical References
- [Optional Integrations Overview](README.md)
- [Context Discipline](../principles/context-discipline.md)
- [Cross-Cutting Policies](../principles/policies.md)
- [Frame Task Skill](../skills/frame-task/SKILL.md)
- [Cross-Host Adapter Matrix](../adapters/MATRIX.md)
