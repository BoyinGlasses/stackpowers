# Optional Integrations Overview

Stackpowers treats all external system integrations as **optional** capability extensions (`E10`). The framework **does not build or bundle 7 custom MCP servers**; instead, it reuses existing host CLI tools, project test/build runners, or already-configured host MCP servers when present and degrades honestly when absent or unauthorized.

## Core Integration Rules

1. **Optional, Never Mandatory:** Core local engineering workflows (`using-stackpowers`, `frame-task`, `design-verification`, `execute-work`, `review-work`) run without external MCP servers using local files and Node `>=20` `T0` tools (`bin/sp.mjs`).
2. **Reuse Host Tools First:** Prefer existing host binaries (`git`, `gh`, `glab`, Playwright, LSP/compilers, DB clients) or host-provided MCP tools over inventing custom wrappers.
3. **Honest Availability Detection:** Probe actual binaries, auth status, and endpoints (`node bin/sp.mjs route-preflight --prompt "<task>" --json`, `--version`, auth probes) before claiming support. Configuration files alone never prove live compatibility ([Cross-Host Adapter Matrix](../adapters/MATRIX.md)).
4. **Read-Only by Default:** Discovery, PR/CI status inspection, symbol queries, issue reading, telemetry inspection, schema queries, and doc lookup are **read-only** by default.
5. **Explicit Authorization & Credential Hygiene:** External writes—merges, deploys, PR comments, ticket transitions, and any write-capable DB check—require explicit user or contract **authorization** (`E13`, `E15`). Rely on host-managed auth/env; never write tokens, passwords, or run secrets into `.stackpowers/` checkpoints, receipts, or committed files. Note that Markdown prose is **not** a security sandbox; real enforcement belongs to host permissions, DB roles, and forge branch protection ([Cross-Cutting Policies](../principles/policies.md)).
6. **Honest `E10` Degradation:** Never fabricate CI passes, PR merges, UI checks, or metrics. Missing telemetry stays literal `"unavailable"` ([`tools/lib/budget.mjs`](../tools/lib/budget.mjs)); missing live capability returns `BLOCKED` or `INCONCLUSIVE` (`E31`).

## 7 Optional Integration Areas

| # | Area | Spec | Native / Host Tool Preference | Default Mode | Explicit Authorization Gate | Fallback When Unavailable (`E10`) |
|---|---|---|---|---|---|---|
| 1 | GitHub / GitLab / Forge | [forge-github-gitlab.md](forge-github-gitlab.md) | `git`, `gh`, `glab`, host forge MCP | Read-only status/checks (`sp integration check\|babysit`) | `allow_merge`, `allow_deploy`, explicit push/PR/comment consent | Stop cleanly at local `accepted` or `merge-ready`; `BLOCKED` (exit `2`) for `merged`/`deployed` |
| 2 | Browser / Playwright | [browser-playwright.md](browser-playwright.md) | Project Playwright (`playwright`), host browser MCP | Read-only observation; isolated local/test target only | Explicit user consent + test-only auth for protected UI routes | Emit `INCONCLUSIVE` or `BLOCKED` on UI path; never pass UI from unit mocks alone |
| 3 | Code Intelligence | [code-intelligence.md](code-intelligence.md) | Host LSP, `tsc`/language compilers, AST tools | Strictly read-only symbol/caller queries | No external writes; read-only routes (`E15`) remain non-editing | Fall back to `grep`/regex search + compiler/test checks; disclose lower precision |
| 4 | Issue Tracker / Linear | [issue-tracker-linear.md](issue-tracker-linear.md) | Host Linear/issue MCP, `gh issue`, native CLI | Read-only ticket intake into contract/context | Explicit user/contract approval before status/comment mutations | Track tasks locally via `sp task`/`sp graph` and [deferred-work.md](../templates/deferred-work.md) |
| 5 | Observability | [observability.md](observability.md) | Project logs, OTel/APM CLI, host metrics/trace MCP | Strictly read-only trace/log/metric queries | Explicit approval before accessing production or PII-bearing logs | Emit literal `"unavailable"` for missing metrics; never coerce to `0` or invent SLAs |
| 6 | Database | [database.md](database.md) | `psql`/`sqlite3`/`mysql`, migration CLIs, host DB MCP | **Read-only by default**; isolated seeded test DBs only | Explicit authorization + verified test isolation; **zero real-user data mutations** | Mark persistence/migration proof `BLOCKED` or `INCONCLUSIVE`; never fake with mocks |
| 7 | Documentation / Knowledge | [documentation-knowledge.md](documentation-knowledge.md) | Repo docs, `UPSTREAM.md`, host docs/search MCP | Strictly read-only retrieval | Reading docs never authorizes extra scope (`E29`) | Use verified local files/installed types; flag unverified external APIs as `INCONCLUSIVE` |

## Canonical References
- [Cross-Host Adapter Matrix](../adapters/MATRIX.md)
- [Cross-Cutting Policies](../principles/policies.md)
- [Integration Role](../roles/integration.md)
- [Host Preflight & Probes (`tools/lib/trigger-lint.mjs`)](../tools/lib/trigger-lint.mjs)
- [Telemetry & Budget Accounting (`tools/lib/budget.mjs`)](../tools/lib/budget.mjs)
