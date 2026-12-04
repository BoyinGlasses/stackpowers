# Adaptive Router Algorithm & Context-Sensitive Routing

## 10-Step Algorithm

```text
1. Read request and existing relevant context.
2. Identify goal, requested endpoint, and explicit authority.
3. Inspect only necessary project facts and actual host capabilities.
4. Choose initial rigor, route, and proof requirements.
5. If ambiguity materially blocks progress: clarify or state a bounded assumption.
6. Load methods and references for the current decision only.
7. Execute a verifiable slice, collecting concrete evidence.
8. On new evidence: route to targeted investigation, repair, replan, or verifier maintenance.
9. Accept only when applicable gates hold on the current artifact.
10. Stop at the authorized endpoint; report remaining gaps honestly.
```

## Context-Sensitive Routing Example (`E28`: Search Bar)
Avoid static keyword-only routing. The same natural-language request ("add a search bar") maps differently depending on observed repository context:

| Observed Repo Context | Selected Rigor | Key Proof & Scope Rule |
|---|---|---|
| Small in-memory array/CLI filter | `verified` (or `direct` if tiny) | Pure function + real CLI/UI query & empty-result check; zero external services. |
| UI over an existing REST/GraphQL API | `verified` | Real UI/API call, stale-response guard, access-control preservation; no new backend service. |
| Large database table with latency report | `engineered` | Representative workload baseline before optimization; avoid speculative Elasticsearch/Redis without evidence. |
| Multi-tenant / permission-sensitive data | `engineered` | Explicit unauthorized-fixture negative test + blast-radius check across access boundaries. |

## Ambiguity & Missing Telemetry (`E18`, `E10`)
- When a prompt asks to "make it fast" or "optimize" without a workload or target metric, do NOT invent an SLA or claim PASS. Clarify the target or measure a reproducible baseline first.
- Use `node bin/sp.mjs route-preflight --prompt "<text>" [--repo <dir>] --json` as a deterministic T0 lexical preflight before semantic selection.
- When host capabilities (subagents, model selection, forge CLI, wakeups) are unavailable locally, degrade honestly or report `BLOCKED` instead of simulating missing capabilities.
