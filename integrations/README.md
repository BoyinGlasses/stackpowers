# Optional Integrations Overview

External integrations are **optional** (`E10`). Stackpowers does not bundle 7 custom MCP servers; it reuses host CLIs, project runners, or existing host MCP tools and degrades honestly when unavailable.

## Core Rules
1. **Optional:** Core workflows run locally on Node `>=20` via `bin/sp.mjs` with zero external servers.
2. **Reuse Host Tools:** Prefer `git`, `gh`, `glab`, Playwright, LSP/compilers, and DB clients.
3. **Probe Honestly:** Check binaries/auth via `sp route-preflight --prompt "<task>" --json`;
   config files never prove live support ([MATRIX.md](../adapters/MATRIX.md)).
4. **Read-Only Default:** Inspection, symbol, issue, log, schema, and doc lookups never mutate.
5. **Auth & Secrets:** External writes require authorization (`E13`, `E15`). Never commit tokens or write
   secrets to `.stackpowers/`. Prose is not a sandbox ([policies.md](../principles/policies.md)).
6. **Honest `E10` Fallback:** Never fake CI, merges, UI checks, or metrics; keep missing telemetry
   literal `"unavailable"` ([budget.mjs](../tools/lib/budget.mjs)) and return `BLOCKED`/`INCONCLUSIVE` (`E31`).

## 7 Optional Areas

| # | Area | Spec | Host Tool | Default | Auth Gate | Fallback (`E10`) |
|---|---|---|---|---|---|---|
| 1 | Forge | [forge-github-gitlab.md](forge-github-gitlab.md) | `git`, `gh`, `glab` | Read-only checks | `allow_merge`/`allow_deploy` | Stop local; exit `2` for `merged` |
| 2 | Browser | [browser-playwright.md](browser-playwright.md) | Playwright / MCP | Read-only local | Consent + test auth | `INCONCLUSIVE`/`BLOCKED` |
| 3 | Code Intel | [code-intelligence.md](code-intelligence.md) | LSP / compiler | Read-only | None (`E15`) | `grep` + compiler |
| 4 | Tracker | [issue-tracker-linear.md](issue-tracker-linear.md) | Linear / `gh issue` | Read-only | Explicit mutation | `sp task` + [deferred-work.md](../templates/deferred-work.md) |
| 5 | Obs | [observability.md](observability.md) | Logs / APM CLI | Read-only | Prod/PII approval | `"unavailable"` |
| 6 | DB | [database.md](database.md) | `psql`/`sqlite3` | Read-only seeded | Test isolation | `BLOCKED`/`INCONCLUSIVE` |
| 7 | Docs | [documentation-knowledge.md](documentation-knowledge.md) | Repo / `UPSTREAM.md` | Read-only | No extra scope (`E29`) | Local files/types |

## References
- [MATRIX.md](../adapters/MATRIX.md), [policies.md](../principles/policies.md),
  [integration.md](../roles/integration.md), [trigger-lint.mjs](../tools/lib/trigger-lint.mjs),
  [budget.mjs](../tools/lib/budget.mjs)
