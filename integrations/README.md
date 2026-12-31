# Optional Integrations Overview

External integrations are **optional** (`E10`). Stackpowers does not bundle custom MCP
servers or browser runners; it reuses host CLIs, project runners, or existing host tools and
degrades honestly when unavailable.

## Core Rules
1. **Optional:** Core workflows run locally on Node `>=20` via `bin/sp.mjs` with zero external servers.
2. **Reuse Host Tools:** Prefer project-installed runners and standard host CLIs (`git`, `gh`, `glab`).
3. **Probe Honestly:** Check binaries/auth via `sp route-preflight --prompt "<task>" --json`;
   config files never prove live support ([MATRIX.md](../adapters/MATRIX.md)).
4. **Read-Only Default:** Inspection, issue, log, schema, and doc lookups never mutate.
5. **Auth & Secrets:** External writes require authorization (`E13`, `E15`). Never commit tokens or write
   secrets to `.stackpowers/`. Prose is not a sandbox ([policies.md](../principles/policies.md)).
6. **Honest `E10` Fallback:** Never fake CI, merges, UI checks, or metrics; keep missing telemetry
   literal `"unavailable"` ([budget.mjs](../tools/lib/budget.mjs)) and return `BLOCKED`/`INCONCLUSIVE` (`E31`).

## Retained Optional Guides

| Area | Guide | Host / Project Tool | Default | Auth Gate | Fallback (`E10`) |
|---|---|---|---|---|---|
| Forge | [forge-github-gitlab.md](forge-github-gitlab.md) | `git`, `gh`, `glab` | Read-only checks | `allow_merge`/`allow_deploy` | Stop local; exit `2` for `merged` |
| Browser / UI | [browser-playwright.md](browser-playwright.md) | Manual checklist / repo Playwright / host browser | Read-only local | Consent + synthetic test auth | Manual checklist or `BLOCKED`/`INCONCLUSIVE` |

Other domains (LSP/code intelligence, issue trackers, observability/logs, local DB checks, and
project docs) reuse standard host CLIs or repo-local tools directly under the Core Rules above,
deferring unexecuted checks honestly via [deferred-work.md](../templates/deferred-work.md) or
`"unavailable"` / `BLOCKED` (`E10`).

## References
- [MATRIX.md](../adapters/MATRIX.md), [policies.md](../principles/policies.md),
  [integration.md](../roles/integration.md), [preflight.mjs](../tools/lib/trigger/preflight.mjs),
  [budget.mjs](../tools/lib/budget.mjs)
