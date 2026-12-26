# Host-Native Subagent + T0 Gate Loop

On-demand execution protocol for [orchestrate-program](../SKILL.md) and [execute-work](../../execute-work/SKILL.md).
Pairs host-native subagents (Claude Code, Codex, Antigravity, OpenCode) with deterministic zero-token `T0` CLI gates before spending reviewer tokens.

## Loop Architecture (4 Stages)

```text
Stage 0: Plan & Compile  -->  Stage 1: Native Implementer  -->  Stage 2: 0-Token T0 Gate  -->  Stage 3: Native Reviewers
  sp plan init/validate         fresh git worktree               sp gate evaluate               Stage-1 Spec Reviewer
  sp plan to-graph              strict allowed_paths (E09)       sp scope review                Stage-2 Quality Reviewer
  sp context compile            TDD + sp verify run              sp verify fault-probe          PASS -> ready; FAIL -> retry
```

## Stage 0 — Plan & Compile (Orchestrator)
Run deterministically before spawning any worker ([orchestrator.md](../../../roles/orchestrator.md)):
1. Initialize and validate the structured plan:
   - `sp plan init --repo . --json`
   - `sp plan validate --repo . --json`
2. Lower the plan into an acyclic task DAG with explicit, disjoint `allowed_paths` (`E09`):
   - `sp plan to-graph --repo . --json`
3. Compile a bounded, task-scoped context brief for each ready node (`sp task ready`):
   - `sp context compile --task <id> --repo . --json`
4. Confirm host dispatch capability (`E10`) and fan out in parallel **only** across nodes whose `allowed_paths` are strictly disjoint (`contract.scope.allowed_paths ∩ node.allowed_paths`).

## Stage 1 — Native Implementer Subagent (`worker-owner`)
Dispatch a fresh host-native subagent using [implementer-brief.md](../../execute-work/references/implementer-brief.md) (`<SUBAGENT-STOP>`):
- **Isolation (`E09`):** Assign one dedicated branch and `git worktree` per worker (`1 writer per branch`; file isolation only, not an OS sandbox).
- **Execution:** Follow TDD (red -> green) inside declared `allowed_paths` only; never weaken assertions (`E05`) or touch unrelated files (log discoveries to `.stackpowers/deferred-work.md`, `E25`).
- **Real-Path Verification (`E06`):** Run `sp verify run --contract <path> --driver <cmd> --repo <worktree> --json` against the committed `HEAD` so the receipt carries an attested `execution_witness`.
- **Handoff Output:** Return only the Implementer Handoff Receipt with exact branch, commit SHA, changed files, receipt path (`execution_witness`), and `READY_FOR_REVIEW` or `BLOCKED`.

## Stage 2 — Zero-Token `T0` Orchestrator Gate
Before spawning any LLM reviewer, the orchestrator executes three deterministic `0`-token CLI checks on the implementer's committed worktree:

| Check | Exact Command | Catches Before Reviewer Tokens Burn |
|---|---|---|
| **Gate & Witness** | `sp gate evaluate --contract <c> --receipt <r> --history <h> --repo <wt> --json` | Stale SHA, missing `execution_witness`, weakened tests (`E05`), 2-fail loop (`E03`). |
| **Path Scope** | `sp scope review --contract <c> --repo <wt> --json` | Edits or renames outside `allowed_paths` (`E02`, `E09`). |
| **Fault Probe** | `sp verify fault-probe --driver <d> --contract <c> --repo <wt> --json` | False-green verifiers that pass even when product code is mutated (`E06`). |

- **Gate rule:** Any `FAIL` or `BLOCKED` short-circuits Stage 3 immediately; feed the raw JSON diagnostics back to a fresh implementer attempt (subject to retry budget and `E03`).
- Only when all three `T0` checks pass does the orchestrator spend tokens on Stage 3 reviewers.

## Stage 3 — Independent Read-Only Reviewers (`E05`, `E15`)
Spawn fresh, read-only native reviewers (zero file edits, never the implementer or orchestrator):
1. **Stage-1 Spec Compliance:** Dispatch with [spec-reviewer-brief.md](../../review-work/references/spec-reviewer-brief.md).
   - Verifies `Missing`, `Extra`, and `Misunderstood` against `contract.intent` and `non_goals[]`.
   - Emits terminal JSON verdict; Stage-2 starts **only** on `"verdict": "PASS"` with `"blockers": []`.
2. **Stage-2 Engineering Quality:** Dispatch with [quality-reviewer-brief.md](../../review-work/references/quality-reviewer-brief.md).
   - Audits correctness, verification gap (`E05`), Ponytail simplicity (`E29`), security, and blast radius.
   - Emits terminal JSON verdict (`Must fix` blockers vs `Should fix` vs inline `deferred[]`).
3. **Blocker Feedback Loop:** On any `FAIL`, return concrete `file:line` blockers and repros to a **fresh** implementer subagent (avoiding polluted transcripts, `E08`). Re-run Stage 1 -> Stage 2 `T0` Gate -> Stage 3 until both reviewers return `PASS`.

## Guardrails, Fallbacks & Escalation

| Rule | Requirement | Mechanical Action |
|---|---|---|
| **`E05` Independence** | Implementer, `T0` gate, and reviewers must be distinct actors; never self-approve or soften assertions. | Exclude implementer from Stage 3; enforce via `sp gate evaluate` and read-only reviewer briefs. |
| **`E09` Disjoint Ownership** | Parallel subagents must never overlap on `allowed_paths` or share a branch/worktree. | Validate DAG ownership before Stage 1; serialize or hold any overlapping slice. |
| **`E10` Sequential Fallback** | When the host lacks native subagents (`dispatch_capabilities`), never fabricate delegation. | Execute slices sequentially in separate worktrees, keep Stage 0 -> Stage 2 `T0` gates intact, and explicitly disclose weaker actor separation. |
| **`E03` 2-Fail Premise Trap** | Stop after 2 failures at the same gate under the same causal hypothesis (T0 or review). | Pass `--history <path>` to `sp gate evaluate`; halt 3rd patch, run 1 discriminating test on the real path, discard dependent edits, and return `BLOCKED` to replan. |

## Cross-Harness Swarm Interop
Use this native loop when the active host supports native subagents (`Claude`, `Codex`, `Antigravity`, `OpenCode`).
When delegating across heterogeneous external CLIs or headless multi-provider runs, use `sp swarm` per [cross-harness-swarm.md](../../../playbooks/cross-harness-swarm.md).
Verification and packaging regression coverage lives in `tests/` and `evals/` (run `sp eval run --tier all --json`).

## Canonical References
- Skills & briefs: [orchestrate-program](../SKILL.md), [execute-work](../../execute-work/SKILL.md),
  [implementer-brief.md](../../execute-work/references/implementer-brief.md),
  [spec-reviewer-brief.md](../../review-work/references/spec-reviewer-brief.md),
  [quality-reviewer-brief.md](../../review-work/references/quality-reviewer-brief.md)
- Roles & playbooks: [orchestrator.md](../../../roles/orchestrator.md), [worker-owner.md](../../../roles/worker-owner.md),
  [reviewer.md](../../../roles/reviewer.md), [route-program-orchestration.md](../../../playbooks/route-program-orchestration.md),
  [cross-harness-swarm.md](../../../playbooks/cross-harness-swarm.md)
- Principles: [attack-the-premise.md](../../../principles/attack-the-premise.md), [policies.md](../../../principles/policies.md)
