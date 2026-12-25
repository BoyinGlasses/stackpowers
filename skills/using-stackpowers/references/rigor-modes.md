# 5 Progressive Rigor Modes & Stop Rules

## Rigor Modes

| Mode | When to Use | Expected Artifacts & Process |
|---|---|---|
| `direct` | Small, obvious edit or factual question (`E01`) | Minimal direct check; zero design docs, panels, or multi-agent fan-out. |
| `verified` | Standard bug fix, feature slice, refactor, or review | Task contract/non-goals, proof design, deterministic check, scope/quality check. |
| `engineered` | Uncertain interfaces, performance, security, or high blast radius | Prototype/spike, architecture/ownership modeling, baseline measurements, independent review. |
| `orchestrated` | Multiple interdependent work units or branches | Task DAG (`task-graph.schema.json`), isolated branch/worktree owners, ready queue, 10-field checkpoints. |
| `product-engineering` | High stakeholder ambiguity or multi-team traceability | Requirement IDs, requirement-to-proof traceability, convergence checks, multi-actor signoff. |

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Just `direct`, faster" | Skips proof on risky changes (`E28`) | `sp route-preflight` sizes rigor from signals |
| "Always use `engineered`" | Wastes tokens on trivial typos (`E01`) | Escalate only on measured risk/uncertainty |
| "Treat `INCONCLUSIVE` ok" | Unproved claims ship defects (`E31`) | Only `PASS` satisfies `sp gate evaluate` |
| "Review allows quick fix" | Violates read-only boundary (`E15`) | PreToolUse gate denies edits on `review` |
| "Auto-advance to merge" | Crosses One-Way Door (`E13`) | Hard block without `allow_merge:true` |

## Escalation Rule
Escalate rigor ONLY when material uncertainty, blast radius, or measured risk demands it. Never escalate purely out of habit or ceremonial completeness.

## Authority & Gate Rules
1. **No hidden transitions:** `explain`/`review` never turns into code writes (`E15`); `accepted` never turns into `merged` or `deployed` without explicit authority and current CI/head proof (`E13`, `E32`).
2. **Gate integrity (`E05`, `E31`):** `INCONCLUSIVE` and `BLOCKED` never satisfy `PASS`. Owners cannot self-approve test/threshold weakening or deleted assertions.
3. **Freshness (`E07`):** Evidence is bound to exact `git HEAD` SHA, `contract_revision`, and `verifier.revision` unless an explicit, justified `equivalence_justification` is recorded.
4. **Premise trap (`E03`):** After 2 failed attempts sharing the same causal premise at the same gate, stop patching and execute an `attack-the-premise` discriminating test.
5. **Stop conditions:** Halt immediately on explicit user stop, budget exhaustion, missing authorization, missing mandatory host capability (`E10`), or unresolved premise failure—emitting explicit status, never auto-`PASS`.
