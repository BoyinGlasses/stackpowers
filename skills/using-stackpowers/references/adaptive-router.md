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
“minh dang muon trien khai chuc nang truy van du lieu nhanh thong qua 1 thanh tim kiem” requests a **feature**. Speed is a quality constraint: obtain a representative
  workload and baseline before claiming improvement. “Optimize the slow search query” is a **performance** task. “Chỉ phân tích cách thêm thanh tìm kiếm nhanh, chưa
  sửa code” asks for **investigation** only, regardless of repository signals.

Keep the feature goal fixed; let observed context change the proof:

| Observed Repo Context | Selected Rigor | Key Proof & Scope Rule |
|---|---|---|
| Small in-memory array/CLI filter | `verified` (or `direct` if tiny) | Pure function + real CLI/UI query & empty-result check; zero external services. |
| UI over an existing REST/GraphQL API | `verified` | Real UI/API call, stale-response guard, access-control preservation; no new backend service. |
| Large database table with latency report | `engineered` | Representative workload baseline before optimization; avoid speculative Elasticsearch/Redis without evidence. |
| Multi-tenant / permission-sensitive data | `engineered` | Explicit unauthorized-fixture negative test + blast-radius check across access boundaries. |

## Socratic Framing: Fast-Exit vs Deep-Probe
| Mode | Gate Signals | Prompt Rule |
|---|---|---|
| **Fast-Exit** | Reversible slice, clear endpoint, repo signals unambiguous | Record assumption inline; zero stalling questions |
| **Deep-Probe** | Ambiguous intent, missing workload/SLA (`E18`), auth/data-loss (`E20`), or `allow_merge`/deploy (`E13`) | Ask 1 falsifiable question naming the default choice and affected gate |

Never ask style/ceremony questions when `T0` inspection answers them (`sp route-preflight`, reading callers).

## Ambiguity & Missing Telemetry (`E18`, `E10`)
- When a prompt asks to "make it fast" or "optimize" without a workload or target metric, do NOT invent an SLA or claim PASS. Clarify the target or measure a reproducible baseline first.
- Use `sp route-preflight --prompt "<text>" [--repo <dir>] --json` to inspect recommendations. Validate them against the original instruction and active contract before acting; a keyword or repository signal cannot grant authority.
- When host capabilities (subagents, model selection, forge CLI, wakeups) are unavailable locally, degrade honestly or report `BLOCKED` instead of simulating missing capabilities.
