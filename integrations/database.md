# Database Integration (Optional)

Optional integration for schema inspection, query-plan checks, migration verification, and persistence proof. Reuses existing database CLIs (`psql`, `sqlite3`, `mysql`), project migration tools, or already-configured host DB MCP tools without creating a custom Stackpowers database server.

## Availability Detection

1. Run `node bin/sp.mjs route-preflight --prompt "<task>" --repo <dir> --json` to detect repository `database` signals (`package.json` / `src/` inspection in [`tools/lib/trigger-lint.mjs`](../tools/lib/trigger-lint.mjs)).
2. Verify actual database CLI/driver availability and confirm that an **isolated test database** target exists before running any persistence or migration verifier (`node bin/sp.mjs verify run --driver <path> --json`).

## Read-Only Default, Test Isolation & Authorization Rules

- **Read-only by default:** Schema inspection (`SELECT`, `EXPLAIN`, catalog/metadata queries) and read-only diagnostic queries are the default operating mode. Use a `read-only` database role or connection wherever the engine supports it.
- **Isolated / seeded test databases only:** Any write verification (`INSERT`, `UPDATE`, `DELETE`), seed setup, transaction rollback check, or schema migration test MUST run exclusively against disposable local, containerized, or ephemeral **isolated test databases** populated with synthetic seeded fixtures and deterministic post-run cleanup ([Create Verifier Playbook](../playbooks/create-verifier.md)).
- **Zero real-user or production data mutations:** Never run mutations, destructive `DDL`, or unverified migrations against production, staging-with-real-users, or shared real-user databases. Never copy real-user records or PII into test fixtures or committed files.
- **Explicit authorization & credential hygiene:** Connecting to any non-ephemeral database or executing write/migration verification requires explicit user/contract **authorization** and verified target isolation. Never store DB passwords, DSNs with credentials, or secret keys inside `.stackpowers/` checkpoints, receipts, or repo files.
- **Non-sandbox disclaimer:** Markdown instructions are not a database permission boundary; real safety relies on OS/network isolation, separate test DSNs, and least-privilege `read-only` DB credentials ([Cross-Cutting Policies](../principles/policies.md)).

## Honest `E10` Fallback Behavior

- **Missing DB engine or isolated test target:** Mark database persistence, migration, or query-plan verification `BLOCKED` or `INCONCLUSIVE` (`E31`)—never substitute mock-only unit tests as proof of real database persistence, constraints, or migrations (`E06`, `E18`).

## Canonical References
- [Optional Integrations Overview](README.md)
- [Cross-Cutting Policies](../principles/policies.md)
- [Prove It Works](../principles/prove-it-works.md)
- [Design Verification Skill](../skills/design-verification/SKILL.md)
- [Create Verifier Playbook](../playbooks/create-verifier.md)
- [Host Preflight & Probes (`tools/lib/trigger-lint.mjs`)](../tools/lib/trigger-lint.mjs)
