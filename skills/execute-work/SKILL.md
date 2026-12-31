---
name: execute-work
description: Build minimal patches via TDD cycles, root-cause debugging, premise-trap recovery, worktree isolation, and safe refactoring.
---

# Execute Work

## Purpose
Deliver minimal, authorized code changes via TDD, causal debugging, 2-failure premise checks, worktree preflight, and safe refactoring with fresh `HEAD`-bound evidence.

## Applicability & Skip Rules
- **Apply:** Write-authorized routes (`bug-fix`, `feature`, `refactor`, `performance`, `pr-finishing`, `autonomous-run`).
- **Skip (`E15`):** Forbidden on read-only routes (`investigation`, `review-only`). Trivial `direct` edits (`E01`) skip TDD and worktree ceremony.

## Roles & Authority
- [Worker-Owner](../../roles/worker-owner.md) (`1 writer per branch`, `E09`).
- **Hard boundaries:** Never weaken/delete failing assertions (`E05`), edit outside `contract.scope.allowed_paths`, or mutate verifiers to mask product bugs (`E04`).

## Execution Capabilities
- **Fast-Start Discipline:** Batch target file + test reads on turn 1; skip extra reference reads on small scoped edits so turn budget stays tight.
- **TDD (`test-driven-development`):** Follow [test-driven-development.md](../../playbooks/test-driven-development.md); pair with real-path `T0` drivers ([create-verifier.md](../../playbooks/create-verifier.md)) for CLI/UI/API/DB persistence (`E06`).
- **Debugging & `root-cause-analysis` (`systematic-debugging`):** Follow [systematic-debugging.md](../../playbooks/systematic-debugging.md) and
  [debugging-techniques.md](references/debugging-techniques.md)—reproduce on real path first, trace to `file:line`, isolate test pollution via `sp verify bisect-polluter`,
  inspect runs via `sp trace summary` / `sp trace diagnose`, and apply the smallest repair ([laziness-protocol.md](../../principles/laziness-protocol.md)).
- **2-Fail Premise Trap (`attack-the-premise`, `E03`):** Run `sp gate evaluate --contract <path> --receipt <path> --history <path>`. After two same-premise failures at one gate, stop before a third patch and run a
  [discriminating test](../../playbooks/systematic-debugging.md) (e.g., compare helper vs CLI output on identical rows); discard dependent edits and replan within `contract.non_goals[]`.
- **Behavior-Preserving `refactoring` (`E17`, `E30`):** Pin behavior first ([test-behavior.md](../../principles/test-behavior.md)), delete redundant layers ([subtract-before-add.md](../../principles/subtract-before-add.md)),
  prefer tested `T0` codemods (`E30`), and preserve `E05`.
- **Turnkey Worktree Preflight (`git-worktrees`):** Before editing in a worktree (file isolation only, not an OS sandbox): (1) verify `.gitignore` excludes worktree/state paths;
  (2) check submodule init (`git submodule status` / `--init` if `.gitmodules` exists); (3) install project dependencies; (4) run a clean baseline test suite before any edits.
- **Delegation (`subagent-development`):** Only when the host supports subagents (`E10`), use [implementer-brief.md](references/implementer-brief.md) (`<SUBAGENT-STOP>`) and the 4-stage Host-Native Subagent + 0-token `T0` Gate loop in
  [native-subagent-loop.md](../orchestrate-program/references/native-subagent-loop.md).

## Stop & Deferral Rules
- Log out-of-scope bugs/cleanups to `.stackpowers/deferred-work.md` ([deferred-work.md](../../templates/deferred-work.md), `E25`).
- Halt on budget exhaustion, explicit stop, missing host capability (`E10`), or unresolved 2-fail premise trap (`E03`); never self-approve `PASS`.

## Canonical References
- Playbooks: [test-driven-development.md](../../playbooks/test-driven-development.md), [systematic-debugging.md](../../playbooks/systematic-debugging.md), [create-verifier.md](../../playbooks/create-verifier.md),
  [route-bug-fix.md](../../playbooks/route-bug-fix.md), [route-feature.md](../../playbooks/route-feature.md), [route-refactor.md](../../playbooks/route-refactor.md),
  [route-performance.md](../../playbooks/route-performance.md)
- Principles & schemas: [attack-the-premise.md](../../principles/attack-the-premise.md), [laziness-protocol.md](../../principles/laziness-protocol.md), [subtract-before-add.md](../../principles/subtract-before-add.md),
  [test-behavior.md](../../principles/test-behavior.md), [build-the-lever.md](../../principles/build-the-lever.md), [policies.md](../../principles/policies.md),
  [evidence-receipt.schema.json](../../schemas/evidence-receipt.schema.json)
- Roles & templates: [worker-owner.md](../../roles/worker-owner.md), [deferred-work.md](../../templates/deferred-work.md)
