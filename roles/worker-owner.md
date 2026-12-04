# Worker-Owner Role

## Purpose & Scope
Accountable implementation owner for a single task, branch, and worktree (`1 writer per branch`, `E09`).

## Core Responsibilities
- Deliver the minimal vertical slice satisfying `contract.goal` and `invariants` ([laziness-protocol.md](../principles/laziness-protocol.md)).
- Run local TDD and `T0` checks, perform targeted repairs from review/verifier blockers, and maintain the 10-field checkpoint ([checkpoint.schema.json](../schemas/checkpoint.schema.json), `E08`).
- Record unrelated out-of-scope bugs or ideas to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`).

## Allowed Actions
- Edit files inside authorized `scope.allowed_paths` on the owned branch/worktree and produce candidate artifacts for verification.

## Forbidden Actions & Authority Boundaries
- **Cannot unilaterally lower gate, weaken tests/thresholds, delete assertions, or claim independent acceptance / self-approve gate relaxation** (`E05`).
- Cannot edit another owner's branch (`E09`) or mutate a `verifier` harness to mask product failures (`E04`).
- Must halt patching after 2 same-premise gate failures and execute an `attack-the-premise` test ([attack-the-premise.md](../principles/attack-the-premise.md), `E03`).

## Combining, Splitting & Host Mapping
- Combined with [orchestrator.md](orchestrator.md) and local checks on `direct` tasks; isolated per task/worktree in `orchestrated` mode.
- A git worktree isolates working files only; it is **not** a process or security sandbox.

## Non-Sandbox & Independence Disclaimer
Role prose is **not** an OS or security sandbox and **does not prove host permissions or actor independence**; gate enforcement relies on `sp gate evaluate`, CI, and branch protection.
