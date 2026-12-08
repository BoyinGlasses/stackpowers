# Autonomous Run Route Playbook

Execute a single-goal bounded autonomous loop with calibrated real-product verification, durable 10-field checkpoints, explicit stop predicates, and strict host-capability honesty (`E03`, `E06`, `E08`, `E10`, `E13`).

## Applicability & Skip Rules
- **Route ID:** `autonomous-run` ([11 Adaptive Routes](../skills/using-stackpowers/references/routes.md))
- **Minimum / Default Rigor:** `engineered`
- **Write Boundary:** Single bounded goal within `contract.scope.allowed_paths` (`E02`).
- **Endpoint:** `accepted` or `merge-ready` (never silent `merged` or `deployed`, `E13`).
- **Skip when:** Work spans multiple dependent PRs/owners (use [Program Orchestration Route](route-program-orchestration.md)) or lacks a falsifiable verifier and bounded stop predicates.

## Roles & Authority
- **Primary Roles:** [Orchestrator](../roles/orchestrator.md) (owns host preflight, loop budget, checkpoints, and stop predicates), [Worker/Owner](../roles/worker-owner.md) (executes bounded slices), [Verifier](../roles/verifier.md) (owns calibrated `T0` proof), and [Integration](../roles/integration.md) (enforces `accepted` / `merge-ready` boundary).
- **Boundary Note:** Stackpowers provides no built-in scheduler or daemon (`E10`); never fabricate unattended continuation guarantees when the host lacks native wakeup primitives, and never auto-`PASS` at retry/budget exhaustion (`E05`, `E31`).

## Conditional Steps
1. **Enforce `E10` host capability gate (`sp route-preflight`):** Before accepting any autonomous, unattended, or overnight request, inspect actual host capabilities:
   ```bash
   node bin/sp.mjs route-preflight --prompt "<request>" --repo <dir> --json
   ```
   - Check `host_capabilities.background_wake_daemon`. When `background_wake_daemon: false` (meaning `sp route-preflight` emits `clarification_needed: true` with `E10`), **refuse unattended or overnight continuation promises**. Surface the missing daemon/wakeup capability honestly and require either an explicit active-session bounded loop or confirmed native host scheduler/wakeup support before executing.
2. **Lock single bounded contract & stop predicates (`frame-task`):** Run [frame-task](../skills/frame-task/SKILL.md) to freeze `intent`, `non_goals[]`, `allowed_paths`, iteration/budget cap, `endpoint`, and explicit stop conditions (goal met with fresh `PASS`, budget exhausted, 2-fail premise trap, or missing authorization).
3. **Establish & calibrate real-product verifier first (`design-verification`, `E06`, `E19`):** Build and calibrate positive + negative controls via [design-verification](../skills/design-verification/SKILL.md) and [Create Verifier](create-verifier.md) **before** entering autonomous iterations.
4. **Execute bounded slice -> `T0` verify -> checkpoint (`E08`, `E21`):**
   - Implement one bounded slice via [execute-work](../skills/execute-work/SKILL.md).
   - Run deterministic verification (`sp verify run`, `sp evidence create`, `sp gate evaluate`) and persist/reconcile the 10-field checkpoint per [Checkpoint & Resume](checkpoint-resume.md) (`sp checkpoint save` / `sp checkpoint reconcile --strict`).
   - If tracked in a task graph during external CI waits, inspect `sp task check-stall` (`E26`) rather than polling LLMs in a tight loop.
5. **Enforce 2-fail premise trap, reversible autonomy & Andon stop predicates (`E03`, `E05`, `E31`):**
   - Decide reversible two-way implementation details autonomously ([Reversible Autonomy](../principles/reversible-autonomy.md)), pausing only at irreversible **One-Way Doors** and surfacing a `<100-word` brief via `node bin/sp.mjs ketchup --repo <dir> --json`.
   - If two consecutive attempts sharing the same causal premise fail the same gate, **STOP patching**, run [Attack the Premise](../principles/attack-the-premise.md), and spawn a fresh subagent/context brief rather than looping in polluted context.
   - Halt immediately on budget exhaustion, Andon `sp graph hold`, external dependency block, or missing authorization (`E10`, `E13`); never weaken assertions (`E05`) or promote `INCONCLUSIVE`/`BLOCKED` to `PASS` (`E31`).
6. **Finish at authorized endpoint (`finish-work`):** Validate final `HEAD`-bound evidence via [finish-work](../skills/finish-work/SKILL.md) and stop at `accepted` or `merge-ready` (`E13`).

## Scope & Non-Duplication Boundaries
- Host capability probing lives in [Execution Routing](execution-routing.md) (`tools/lib/trigger-lint.mjs`); checkpoint persistence lives in [Checkpoint & Resume](checkpoint-resume.md).
- Log out-of-scope discoveries to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`) rather than expanding the autonomous goal (`E02`, `E29`).

## Exit Criteria & Evidence
- `sp route-preflight` `E10` host honesty recorded (`clarification_needed` honored whenever `background_wake_daemon` is `false`), calibrated `T0` verifier receipt bound to current `HEAD` (`E07`), and reconciled `.stackpowers/checkpoint.json` (`E08`).
- **Stop:** Terminate immediately upon verified completion at `contract.endpoint`, budget/iteration limit, unresolved `E03` 2-fail trap, or missing host/auth capability (`E10`, `E13`).

## Canonical References
- [Orchestrate Program](../skills/orchestrate-program/SKILL.md), [Finish Work](../skills/finish-work/SKILL.md), [Frame Task](../skills/frame-task/SKILL.md), [Design Verification](../skills/design-verification/SKILL.md), [Execute Work](../skills/execute-work/SKILL.md)
- [Execution Routing](execution-routing.md), [Checkpoint & Resume](checkpoint-resume.md), [Create Verifier](create-verifier.md), [Program Orchestration Route](route-program-orchestration.md)
- [Attack the Premise](../principles/attack-the-premise.md), [Cross-Cutting Policies](../principles/policies.md), [Checkpoint Schema](../schemas/checkpoint.schema.json), [Evidence Receipt Schema](../schemas/evidence-receipt.schema.json), [Deferred Work Template](../templates/deferred-work.md)
