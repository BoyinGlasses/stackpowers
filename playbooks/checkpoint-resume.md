# Checkpoint & Resume Playbook

Preserve durable state across compaction, worker replacement, and crash recovery using 10-field checkpoints, git reconciliation, and bounded context briefs (`E08`).

## Apply / Skip
- **When:** Pausing/resuming `verified`+ work, before compaction, worker handoff, or crash recovery.
- **Skip:** Single-turn `direct` edits (`E01`) or stateless read-only routes (`E15`).

## Roles & Authority
- [Orchestrator](../roles/orchestrator.md) reconciles pickup; [Worker/Owner](../roles/worker-owner.md) records state.
- `"done"` never proves verification (`E07`); [Verifier](../roles/verifier.md) receipts bind `HEAD`, `contract_revision`, and `verifier.revision`.

## Steps
1. **Save 10-field checkpoint ([checkpoint.schema.json](../schemas/checkpoint.schema.json), [checkpoint.md](../templates/checkpoint.md)):**
   `sp checkpoint save --file .stackpowers/checkpoint.json --md .stackpowers/checkpoint.md --contract .stackpowers/contract.json --repo <dir> --owner <actor> --branch <name> --stage <stage> --next-step "<text>" --json`
   Populate all 10 fields; keep `"done"` separate from `verified_state.items`.
2. **Reconcile on pickup:**
   `sp checkpoint reconcile --file .stackpowers/checkpoint.json --repo <dir> --contract .stackpowers/contract.json --strict --json`
   Exit `1` flags drift (`GIT_HEAD_DRIFT`, `GIT_DIRTY_WORKING_TREE`, `CONTRACT_REVISION_DRIFT`, etc.); never inherit stale `PASS` (`E07`).
3. **Compile bounded brief & recall:**
   ```sh
   sp context compile --task <id> --checkpoint .stackpowers/checkpoint.json --contract .stackpowers/contract.json --repo <dir> --max-bytes 4096 --json
   sp context recall --checkpoint .stackpowers/checkpoint.json --contract .stackpowers/contract.json --repo <dir> --section <name> --query "<text>" --json
   ```
4. **Fresh vs Resume:** Spawn fresh worker when context is polluted, contract changed, or independence is needed (`E05`); resume only when state matches.

## Resume after a contract revision
Revision `1 → 2` invalidates rev-1 checkpoints and `r1/receipt.json` even at identical `HEAD`.
1. Reconcile against rev 2 (`CONTRACT_REVISION_DRIFT`). Legacy checkpoints without IDs cannot establish identity.
2. Archive old files, save a fresh rev-2 checkpoint, and rerun verification into `r2/receipt.json` (or `--stage BLOCKED`).
**Stop is not acceptance.** Blocked handoffs never supply `PASS` or authorize pushes.

## Recover after a partial merge or missing proof (E08/E32)
Never reset a user branch to force an audit pass:
1. Inspect with `sp graph reconcile --graph .stackpowers/task-graph.json --repo <dir> --json` and `sp swarm merge --dry-run --json`.
   `reconcile_order` separates landed `--no-ff` slices (`MERGE_STATE_DRIFT`) from unmerged `merge_order` slices.
2. Resume `sp swarm merge` with matching authority (`E13`); conflicting proof or credentials block cleanup.
3. Preserve worktrees whenever reconciliation is uncertain (`MERGE_RECOVERY_UNCERTAIN`, `EVIDENCE_RETENTION_FAILED`, `EVIDENCE_CREDENTIAL_REJECTED`).
4. If proof disappeared after `MERGED`, keep historical `MERGED`, report `MERGED_EVIDENCE_INVALID`, and block clean summaries.

## References
- [using-stackpowers](../skills/using-stackpowers/SKILL.md), [execute-work](../skills/execute-work/SKILL.md),
  [review-work](../skills/review-work/SKILL.md), [context-discipline.md](../principles/context-discipline.md),
  [policies.md](../principles/policies.md), [contract.schema.json](../schemas/contract.schema.json),
  `tools/lib/checkpoint.mjs`, `tools/lib/context-compiler.mjs`
