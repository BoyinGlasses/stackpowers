# Route Playbooks (11 Adaptive Routes)

Read only the selected route ([routes.md](../skills/using-stackpowers/references/routes.md),
[rigor-modes.md](../skills/using-stackpowers/references/rigor-modes.md)). Routes are methods, not
write/merge grants (`E13`, `E15`). Defer extras via [deferred-work.md](../templates/deferred-work.md).

## investigation
- **Mode:** `direct` (`verified` for read-only repro) | **none** | `explain` (`E15`).
- Lock `explain` via `sp route-preflight --prompt "<text>" --json`; inspect targeted symbols (`E01`);
  run read-only diagnostics (`git log`, `git diff`, `node --test`); cite `file:line`, mark unverified
  telemetry `"unavailable"`. Exit with clean `git status` at `explain`.

## bug-fix
- **Mode:** `direct` (typos) -> `verified`+ | minimal causal fix + regression proof (`E02`).
- Bind contract (`sp contract init`) at `verified`+; check `git log`, reproduce twice on the real path
  ([systematic-debugging.md](systematic-debugging.md), `E06`); check [blast-radius.md](blast-radius.md)
  for shared exports/auth (`E20`); pair [test-driven-development.md](test-driven-development.md) /
  [create-verifier.md](create-verifier.md) with `sp verify fault-probe --driver <path> --mode base-red --repo <dir> --json`;
  after 2 same-premise fails run [attack-the-premise.md](../principles/attack-the-premise.md) (`E03`);
  gate fresh `HEAD` proof (`E05`, `E07`).

## feature
- **Mode:** `direct` -> `verified` -> `engineered` | vertical slice + real proof (`E06`, `E16`, `E28`).
- Size rigor ([adaptive-router.md](../skills/using-stackpowers/references/adaptive-router.md)); lock
  contract ([contract.schema.json](../schemas/contract.schema.json)); at `engineered`+ use
  [design-architecture](../skills/design-architecture/SKILL.md), [architecture-spike.md](architecture-spike.md),
  or [compare-solutions.md](compare-solutions.md); build real proof ([design-verification](../skills/design-verification/SKILL.md));
  implement smallest slice ([execute-work](../skills/execute-work/SKILL.md)); run 2-stage 9-lens review
  ([review-verdict-schema.md](../skills/review-work/references/review-verdict-schema.md)) + `sp gate evaluate`.
- **Socratic Framing (`Fast-Exit` vs `Deep-Probe`):**
  - **Fast-Exit:** Clear goal, bounded paths, reversible change, obvious oracle -> state 1-line assumption, proceed.
  - **Deep-Probe:** Missing SLA (`E18`), auth/billing/data-loss (`E20`), One-Way Door (`E13`), or contradictions -> ask 1 question with default; halt writes.

## refactor
- **Mode:** `verified` (`engineered` across boundaries) | behavior-preserving restructure (`E17`).
- Lock `invariants[]` & signatures; pin behavior first ([test-behavior.md](../principles/test-behavior.md), `E06`);
  use 1 tested `T0` codemod for uniform multi-file edits (`E30`); delete redundant layers
  ([subtract-before-add.md](../principles/subtract-before-add.md)); run [blast-radius.md](blast-radius.md) +
  [deslop.md](deslop.md); honor `E17` refactor fairness (never reject solely for file/LOC count) + `sp gate evaluate`.

## performance
- **Mode:** `engineered` | benchmark + invariant-preserving optimization (`E18`). Clarify missing workload first.
- Guard `E18` (missing telemetry = `"unavailable"`, never `0`); profile **target app runtime** via
  [runtime-forensics.md](runtime-forensics.md) (never `sp trace diagnose`, which inspects agent/hook sessions);
  record `limiter`, `prod_config_parity: true`, `component_share`, `error_count: 0`, `work_counter > 0`;
  compare or hillclimb (`min_rounds >= 3`, log kept/reverted); land minimal fix; run `>=5` interleaved
  `A-B-A-B` rounds on `HEAD` and vet via `sp perf vet --report .stackpowers/perf-report.json --json` (`E31`).

## verifier-maintenance
- **Mode:** `verified` | **harness, `feature-map.json`, and bindings ONLY** (0 product edits, `E04`, `E05`).
- Separate drift from product regression (re-route regressions to `#bug-fix` / [systematic-debugging.md](systematic-debugging.md));
  repair via [maintain-verifier.md](maintain-verifier.md) without loosening invariants (`allow_gate_change: true` for gate edits);
  calibrate via `sp verify run --driver <path> --negative-control <path> --repo <dir> --json` (`E19`);
  bump `verifier.revision`, run `sp verify run --contract <path>`, and gate.

## review-only
- **Mode:** `direct` (small diff) / `verified` (PR) | **none** (`write_allowed: false`, `E15`) | `review`.
- Inspect `git diff <base>...HEAD`. Without an active contract, skip `sp scope review`/`sp gate evaluate`,
  never create `.stackpowers/contract.json`, and stay read-only. With one, run `sp scope review` (+ `sp gate evaluate`
  if receipt exists) — findings never grant edit authority. Run `scope-integrity`, `correctness`,
  `verification-gap` + risk lenses (`E12`).
- **2-Stage Subagent Review:**
  - **Stage 1: Spec Compliance** ([spec-reviewer-brief.md](../skills/review-work/references/spec-reviewer-brief.md)):
    diff vs `intent`, `acceptance[]`, `non_goals[]`, scope (`E02`), proof (`E05`, `E07`). Stop on blocker.
  - **Stage 2: Code Quality** ([quality-reviewer-brief.md](../skills/review-work/references/quality-reviewer-brief.md)):
    correctness, blast radius (`E20`), security, perf (`E18`), simplicity (`E17`). Tag findings inline (`file:line`).

## pr-finishing
- **Mode:** `verified`+ (`engineered` on conflicts/stacks) | targeted CI/review fixes | `merge-ready` default (`E13`, `E32`).
- Steps:
  1. `sp integration check --repo <dir> --trunk <ref> --endpoint <accepted|merge-ready|merged> --authority <auth> --ci <path> --contract <path> --receipt <path> --json`
  2. `sp integration babysit` (`exit 2` = pending CI `E26` / offline forge `E10`); triage via [bot-review-triage.md](bot-review-triage.md).
  3. Repair/rebase narrowly (`E05`, `E32`); re-run `sp verify run`, `sp evidence check-freshness`, `sp scope review`, `sp gate evaluate` (`E07`).
  4. Use [ship-pr-stack.md](ship-pr-stack.md) for stacks; merge only when authorized ([forge-github-gitlab.md](../integrations/forge-github-gitlab.md)),
     then run `sp integration audit --repo <dir> --trunk <ref> --merge-sha <sha> --contract <contract> --receipt <receipt> --json`.

### Landing proof conflicts (E13, E32)
Check [conflicting PR evidence](../skills/finish-work/SKILL.md#conflicting-pr-evidence-e10-e26):
- Green file vs red/missing live CI or wrong head -> hold and fix/re-verify this head.
- Checks pass, authority stops at `merge-ready` (or target is only ancestor of candidate) -> stop at `merge-ready`.
- Branch conflicts with pin or squash/rebase changed SHA without provider link -> hold; re-confirm and re-verify.
- Fast-forward / merge commit includes verified candidate -> run `sp integration audit --repo . --trunk refs/heads/main --merge-sha <candidate-sha> --contract <contract> --receipt <receipt> --json`.

### Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Old receipt still good" | Rebase/fix changes `HEAD` SHA (`E07`) | `sp evidence check-freshness` rejects stale SHA |
| "Bot nit — just silence" | High-risk threads hide bugs (`E20`) | Triage `fix/dismiss/ask` with `file:line` proof |
| "CI green locally = ship" | Remote checks/threads fail (`E26`) | `sp integration check --pr` gates landing |
| "Disjoint conflict, force" | Merging past authority violates `E13` | Stop at `merge-ready` unless `allow_merge:true` |
| "Flake passed on rerun" | Masks nondeterminism | Surface `CI_FLAKE_RERUN_DETECTED` warning |

## autonomous-run
- **Mode:** `engineered` | bounded task scope | `accepted`/`merge-ready` (`E10`, `E13`). No built-in wakeup daemon.
- Check `sp route-preflight` — if `background_wake_daemon: false`, refuse unattended/overnight promises
  and confirm a bounded active-session loop. Lock contract + `budget.max_retries`; calibrate verifier (`E06`, `E19`);
  loop `execute-work` -> `sp verify run`/`sp gate evaluate` -> [checkpoint-resume.md](checkpoint-resume.md) (`E08`);
  pause at One-Way Doors (`sp ketchup`); after 2 same-premise fails run `attack-the-premise` (`E03`); stop at `contract.endpoint`.

## program-orchestration
- **Mode:** `orchestrated`+ | `orchestrator-no-worker-code` (`1 writer per branch`, `E09`) | `merge-ready` default (`E13`).
- Check `sp route-preflight` (`E10`, degrade sequentially without native subagents); validate vertical slices via
  `sp plan init` + `sp plan validate` (1 `T0` codemod for uniform N-file edits, `E30`); prove 1 root slice first (`E06`);
  dispatch disjoint slices via [orchestrate-program](../skills/orchestrate-program/SKILL.md) +
  [native-subagent-loop.md](../skills/orchestrate-program/references/native-subagent-loop.md) with `sp context compile`
  and isolated worktrees (`E09`); checkpoint (`sp checkpoint save|reconcile`), pause at One-Way Doors (`sp ketchup`);
  integrate via [finish-work](../skills/finish-work/SKILL.md) + [ship-pr-stack.md](ship-pr-stack.md).

## workflow-eval
- **Mode:** `engineered` | `eval-artifacts-only` | `accepted` (`E10`, `E11`, `E14`).
- Run `sp route-preflight` (`E22`) and `sp validate --strict --json` (`E23`); follow [evaluate-workflow.md](evaluate-workflow.md)
  (`sp eval list`, `sp eval baseline`, `sp eval run --tier <all|structural|M0..M6>`, `E01`–`E33`, `evals/README.md`);
  apply [improve-workflow](../skills/improve-workflow/SKILL.md) with positive/negative controls (`E14`);
  record missing telemetry as `"unavailable"` and unrun comparators as `not-executed`.

## References
- [policies.md](../principles/policies.md), [laziness-protocol.md](../principles/laziness-protocol.md),
  [prove-it-works.md](../principles/prove-it-works.md), [encode-lessons.md](../principles/encode-lessons.md),
  [execution-routing.md](execution-routing.md), [model-routing.md](model-routing.md),
  [checkpoint.schema.json](../schemas/checkpoint.schema.json), [evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)
