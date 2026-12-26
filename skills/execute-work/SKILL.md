---
name: execute-work
description: Build minimal patches via TDD cycles, root-cause debugging, premise-trap recovery, worktree isolation, and safe refactoring.
---

# Execute Work

## Purpose
Deliver minimal, authorized code changes cleanly using TDD cycles, causal root-cause debugging, 2-failure premise checks, and safe structural refactoring while producing fresh `HEAD`-bound evidence.

## Applicability & Skip Rules
- **Apply:** Write-authorized routes (`bug-fix`, `feature`, `refactor`, `performance`, `pr-finishing`, `autonomous-run`).
- **Skip (`E15`):** Strictly forbidden on read-only routes (`investigation`, `review-only`). On trivial `direct` edits (`E01`), execute the smallest direct patch and verification check without TDD or worktree ceremony.

## Roles & Authority
- [Worker-Owner](../../roles/worker-owner.md) (`1 writer per branch`, `E09`).
- **Hard boundaries:** Never weaken or delete failing assertions/thresholds (`E05`), never edit outside `contract.scope.allowed_paths`, and never mutate verifier harnesses to mask product bugs (`E04`).

## Execution Capabilities
- **TDD (`test-driven-development`):** Follow [test-driven-development.md](../../playbooks/test-driven-development.md) where unit/contract tests fit; pair with real-path
  `T0` drivers ([create-verifier.md](../../playbooks/create-verifier.md)) for CLI/UI/API/DB persistence (`E06`).
- **Debugging & `root-cause-analysis` (`systematic-debugging`):** Follow [systematic-debugging.md](../../playbooks/systematic-debugging.md)—reproduce on real path
  first, trace state and callers to `file:line`, and apply the smallest causal repair ([laziness-protocol.md](../../principles/laziness-protocol.md)).
- **2-Fail Premise Trap (`attack-the-premise`, `E03`):** Pass the active attempt log with `sp gate evaluate --contract <path> --receipt <path> --history <path>`.
  After two failures at the same gate under the same premise, stop before a third patch even if the receipt says `FAIL`. Run a [discriminating test](../../playbooks/systematic-debugging.md)
  first: if two CSV helper edits fail, compare helper and CLI output on identical rows. If the CLI bypasses the helper, discard only dependent edits and replan within
  `contract.non_goals[]`.
- **Behavior-Preserving `refactoring` (`E17`, `E30`):** Pin observable behavior before restructuring ([test-behavior.md](../../principles/test-behavior.md)), delete
  redundant layers ([subtract-before-add.md](../../principles/subtract-before-add.md)), prefer a tested `T0` codemod for mechanical multi-file transforms (`E30`),
  and preserve `E05` gate integrity.
- **Isolation & Delegation (`git-worktrees`, `subagent-development`):** Use `git worktree` for branch/file isolation (note: a worktree isolates files only and is **not** an OS or security sandbox).
  When delegating to a scoped subagent—only if the host genuinely supports subagents (`E10`)—use [implementer-brief.md](references/implementer-brief.md) (`contract.intent`, `non_goals[]`, `allowed_paths`, verification criteria, `<SUBAGENT-STOP>`)
  and follow the 4-stage Host-Native Subagent + 0-token `T0` Gate loop in [native-subagent-loop.md](../orchestrate-program/references/native-subagent-loop.md).

## Stop & Deferral Rules
- Log unrelated out-of-scope bugs or cleanup ideas to `.stackpowers/deferred-work.md` ([deferred-work.md](../../templates/deferred-work.md), `E25`).
- Halt immediately on budget exhaustion, explicit stop, missing host capability (`E10`), or unresolved 2-fail premise trap (`E03`); never self-approve `PASS`.

## Canonical References
- Playbooks: [test-driven-development.md](../../playbooks/test-driven-development.md), [systematic-debugging.md](../../playbooks/systematic-debugging.md), [create-verifier.md](../../playbooks/create-verifier.md),
  [route-bug-fix.md](../../playbooks/route-bug-fix.md), [route-feature.md](../../playbooks/route-feature.md), [route-refactor.md](../../playbooks/route-refactor.md),
  [route-performance.md](../../playbooks/route-performance.md)
- Principles & schemas: [attack-the-premise.md](../../principles/attack-the-premise.md), [laziness-protocol.md](../../principles/laziness-protocol.md), [subtract-before-add.md](../../principles/subtract-before-add.md),
  [test-behavior.md](../../principles/test-behavior.md), [build-the-lever.md](../../principles/build-the-lever.md), [policies.md](../../principles/policies.md),
  [evidence-receipt.schema.json](../../schemas/evidence-receipt.schema.json)
- Roles & templates: [worker-owner.md](../../roles/worker-owner.md), [deferred-work.md](../../templates/deferred-work.md)
