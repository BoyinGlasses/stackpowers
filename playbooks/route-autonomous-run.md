# Autonomous Run Route Playbook

Run a single-goal bounded autonomous loop with calibrated proof, 10-field checkpoints, stop predicates, and host-capability honesty (`E03`, `E06`, `E08`, `E10`, `E13`).

## Apply / Skip
- **Route ID:** `autonomous-run` ([routes.md](../skills/using-stackpowers/references/routes.md)), rigor `engineered`, endpoint `accepted`/`merge-ready` (`E13`).
- **Skip:** Multi-PR programs ([route-program-orchestration.md](route-program-orchestration.md)) or tasks lacking falsifiable verifiers.

## Roles & Authority
- [Orchestrator](../roles/orchestrator.md), [Worker/Owner](../roles/worker-owner.md), [Verifier](../roles/verifier.md), [Integration](../roles/integration.md).
- No built-in daemon/scheduler (`E10`); never auto-`PASS` at retry exhaustion (`E05`, `E31`).

## Steps
1. **Host gate (`sp route-preflight`, `E10`):** Check `host_capabilities.background_wake_daemon`. If `false` (`clarification_needed: true`), refuse unattended/overnight promises and confirm a bounded active-session loop or native scheduler.
2. **Contract & stop predicates (`frame-task`):** Lock `intent`, `non_goals[]`, `allowed_paths`, `budget.max_retries`, and `endpoint` via [frame-task](../skills/frame-task/SKILL.md).
   Writes must satisfy both contract and task `allowed_paths` (including rename source/dest; deny wins).
3. **Calibrate verifier first (`E06`, `E19`):** Build positive + negative controls via [design-verification](../skills/design-verification/SKILL.md) / [create-verifier.md](create-verifier.md).
4. **Loop (`E08`, `E21`):** Implement slice ([execute-work](../skills/execute-work/SKILL.md)) -> run `T0` `sp verify run`/`sp gate evaluate` -> save/reconcile checkpoint ([checkpoint-resume.md](checkpoint-resume.md)).
   Use `sp task check-stall` (`E26`) during external waits.
5. **Stop rules & worker decisions (`E03`, `E05`, `E09`, `E31`):**
   - Decide reversible details autonomously ([reversible-autonomy.md](../principles/reversible-autonomy.md)); pause at **One-Way Doors** with `sp ketchup`.
   - 2 same-premise fails -> STOP patching, run [attack-the-premise.md](../principles/attack-the-premise.md), spawn fresh brief.
   - Follow [worker decision table](../skills/orchestrate-program/SKILL.md#worker-ownership-scope--retry-decisions-e02-e03-e09):
     - **Busy/Canceled:** never double-dispatch; cancel with `--dispatch-id <id>`.
     - **Stalled:** `sp swarm recover --task <id> --dry-run`; hold on `STALE_OWNER_UNKNOWN`.
     - **Exhausted:** enforce persistent `1 + max_retries` across restarts (`RETRY_BUDGET_EXHAUSTED` -> `NEEDS_DECISION`; `infra_failed` separate -> `BLOCKED`).
   - Halt on Andon `sp graph hold` or missing auth (`E10`, `E13`).
6. **Finish (`finish-work`):** Validate `HEAD`-bound proof and stop at `contract.endpoint` (`E13`).

## References
- [cross-harness-swarm.md](cross-harness-swarm.md), [execution-routing.md](execution-routing.md),
  [policies.md](../principles/policies.md), [checkpoint.schema.json](../schemas/checkpoint.schema.json),
  [evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json),
  [deferred-work.md](../templates/deferred-work.md)
