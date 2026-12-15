# Checkpoint & Resume Playbook

Preserve durable task state across context compaction, worker replacement, and crash recovery using 10-field checkpoints, git reconciliation, and targeted context compilation (`E08`).

## Applicability & Skip Rules
- **When:** Pausing or resuming multi-step work (`verified`+ rigor), before context compaction, on worker handoff/replacement, at stage transitions (`proposed | implemented | verified | accepted | merge-ready | merged`), or after a crash/interruption.
- **Minimum Rigor:** `verified` (scales to `orchestrated` / `product-engineering` for multi-task handoffs).
- **Skip when:** Single-turn `direct` edits (`E01`) or read-only `investigation` / `review-only` answers (`E15`) with no cross-turn handoff state.

## Roles & Authority
- **Primary Roles:** [Orchestrator](../roles/orchestrator.md) (owns coordination state, replacement decisions, and pickup reconciliation) and [Worker/Owner](../roles/worker-owner.md) (records implementation state, rejected hypotheses, and open blockers before pause).
- **Execution Split (`E21`):** Use deterministic `T0` commands (`sp checkpoint`, `sp context`) to serialize, validate, and reconcile state against live git rather than relying on prose memory.
- **Boundary Note:** A checkpoint `"done"` label never counts as verification proof (`E07`); [Verifier](../roles/verifier.md) receipts (`verified_state.items`) remain anchored to exact git `HEAD` SHA, contract revision, and verifier revision.

## Conditional Steps
1. **Persist 10-field checkpoint (`sp checkpoint save`):** Before compaction, handoff, or pause, save state conforming to [checkpoint.schema.json](../schemas/checkpoint.schema.json) and [checkpoint.md](../templates/checkpoint.md):
   ```bash
   node bin/sp.mjs checkpoint save --file .stackpowers/checkpoint.json --md .stackpowers/checkpoint.md --contract .stackpowers/contract.json --repo <dir> --owner <actor> --branch <name> --stage <stage> --next-step "<text>" --json
   ```
   Ensure all 10 required fields are populated: `goal_intent`, `non_goals_authority`, `ownership`, `implementation_status`, `verified_state`, `decisions`, `rejected_hypotheses`, `open_blockers`, `budget_next_step`, and `files_to_read`. Keep `"done"` implementation claims separate from `verified_state.items`.
2. **Reconcile against live git and contract on pickup (`sp checkpoint reconcile`):** Never resume from stale memory alone. First load (`sp checkpoint load`) and reconcile against actual `HEAD`, working tree status, branch, contract revision, and disk artifacts:
   ```bash
   node bin/sp.mjs checkpoint reconcile --file .stackpowers/checkpoint.json --repo <dir> --contract .stackpowers/contract.json --strict --json
   ```
   - **If exit `1` (drift detected):** Inspect reported drift codes (`GIT_HEAD_DRIFT`, `GIT_DIRTY_WORKING_TREE`, `GIT_BRANCH_DRIFT`, `CONTRACT_ID_DRIFT`, `CONTRACT_REVISION_DRIFT`, `CONTRACT_INTENT_DRIFT`, `TASK_ID_DRIFT`, `MISSING_FILE_TO_READ`, `MISSING_EVIDENCE_POINTER`, `STALE_VERIFIED_ITEM_REVISION`). Do not inherit invalidated `PASS` claims as current proof (`E07`).
   - **If `checkpoint.json` is invalid or incomplete:** Exit `1`; repair missing fields from git/contract artifacts before launching workers.
3. **Compile minimal worker brief (`sp context compile`) & selective recall (`sp context recall`):** Avoid pasting raw session transcripts ([Context Discipline](../principles/context-discipline.md)). Generate a bounded brief preserving `goal_intent`, `non_goals`, `invariants`, `decisions`, `rejected_hypotheses`, `verified_state`, `open_blockers`, and `files_to_read`:
   ```bash
   node bin/sp.mjs context compile --task <id> --checkpoint .stackpowers/checkpoint.json --contract .stackpowers/contract.json --repo <dir> --max-bytes 4096 --json
   node bin/sp.mjs context recall --checkpoint .stackpowers/checkpoint.json --contract .stackpowers/contract.json --repo <dir> --section <all|non_goals|invariants|decisions|rejected_hypotheses|verified_state|open_blockers|files_to_read> --query "<text>" --json
   ```
4. **Apply Fresh vs. Resume worker decision:**
   - **Spawn a fresh worker when:** Context is polluted, task boundaries or contract revision changed, or independent verification/review is required (`E05`). Pass the compiled brief (`sp context compile`), explicit directive delta, and prior artifact/review pointers.
   - **Resume the existing worker when:** Uncommitted local state, useful diagnostic context, or a live host session remains valid and aligned with the reconciled checkpoint.

## Resume after a contract revision
Suppose the owner adds “Filtering preserves explicit `--columns name,note,id` order” to `mini-app-csv-export` and authorizes revision 1 → 2. Keep the stored ID and original intent. Even with identical Git HEAD and driver, the revision 1 checkpoint and `.stackpowers/runs/r1/receipt.json` cannot pause or verify revision 2.

1. Load the old JSON or Markdown and reconcile it against revision 2. Expect `CONTRACT_REVISION_DRIFT`. A legacy checkpoint without an ID stays readable, but cannot establish identity. Never guess it from the branch, ledger, or host session.
2. Preserve both old files outside the active paths. Review decisions against the current contract, then save a fresh checkpoint using step 1 above. A normal re-save refuses to relabel stale state. Do not copy the old stage or verification claims.
3. Run the current verifier to produce `.stackpowers/runs/r2/receipt.json`. If a required input is unavailable, record the actual blocker and next step with `sp checkpoint save --stage BLOCKED --next-step "Obtain the missing CSV input" --json`.

**Stop is not acceptance.** Only a valid checkpoint or receipt matching the active ID, revision and any explicit `task_id` can pause this way. For a reused literal ID, compare the checkpoint’s original intent with the contract text and verify the receipt’s intent digest. Legacy pairs without digests cannot override contradictory text. Stop reads `checkpoint.json` first; `checkpoint.md` is used only when JSON is absent. A blocked handoff never supplies `PASS`, authorizes a push, or replaces fresh verification on resume.

## Recover after a partial merge or missing proof (E08/E32)
When a session stops between a Git merge into the target branch and `task-graph.json` persistence, inspect the target branch and durable run store first—never reset a user branch to make an audit pass:

1. **Detect landed-but-unpersisted merges (`sp graph reconcile` & `--dry-run`):**
   ```bash
   node bin/sp.mjs graph reconcile --graph .stackpowers/task-graph.json --repo <dir> --json
   node bin/sp.mjs swarm merge --graph .stackpowers/task-graph.json --repo <dir> --dry-run --json
   ```
   - `MERGE_STATE_DRIFT` (`certain_merge_parent: true`) means a slice still marked `ACCEPTED` or `MERGE_READY` is already merged into the target via a `--no-ff` merge commit.
   - The `--dry-run` plan separates already-included slices (`reconcile_order`) from unmerged slices (`merge_order`) so the dry-run plan, durable graph, Git history, and retained proof agree.
2. **Resume without duplicate merges or overwritten evidence:**
   - Run `sp swarm merge` with matching authority (`E13`). `reconcile_order` nodes revalidate retained repo-local proof (rejecting conflicting bytes without overwrite), run `postMergeAudit`, persist `MERGED`, and only remove their worktrees after post-persistence `reconcileGraph` confirms every artifact survives in the main repository.
   - Disjoint sibling slices from the same interrupted batch continue merging in topological order; external trunk commits or overlapping changes still block (`E32`).
3. **Preserve recoverable worktrees whenever reconciliation is uncertain:**
   - If target inclusion lacks a merge-commit parent (e.g., manual fast-forward or squash ambiguity -> `MERGE_RECOVERY_UNCERTAIN`), proof conflicts (`EVIDENCE_RETENTION_FAILED`), or credentials appear in an artifact (`EVIDENCE_CREDENTIAL_REJECTED`), suspend worktree cleanup and leave the original worktree intact for inspection.
4. **Graph says `MERGED` but proof disappeared (`EVIDENCE_MISSING` / `EVIDENCE_INVALID`):**
   - Preserve the historical `MERGED` record in `task-graph.json`, surface the evidence gap, and block any clean verification summary (`reconciled=false`, `MERGED_EVIDENCE_INVALID`). Recover the missing artifacts or collect fresh verification for the current state with explicit provenance.

## Scope & Non-Duplication Boundaries
- Entrypoint routing lives in [using-stackpowers](../skills/using-stackpowers/SKILL.md); implementation and review mechanics live in [execute-work](../skills/execute-work/SKILL.md) and [review-work](../skills/review-work/SKILL.md).
- Deterministic serialization and reconciliation live in `tools/lib/checkpoint.mjs` and `tools/lib/context-compiler.mjs`.
- Reading a checkpoint or brief never authorizes expanding scope beyond `non_goals_authority` ([Cross-Cutting Policies](../principles/policies.md), `E29`).

## Exit Criteria & Evidence
- Valid 10-field checkpoint persisted and reconciled (`exit 0` under `sp checkpoint reconcile --strict --json`) with `non_goals`, `rejected_hypotheses`, and `files_to_read` intact (`E08`).
- Resumed or replacement worker receives a bounded compiled brief (`sp context compile`) without stale `PASS` assumptions.
- **Stop:** Hand reconciled brief to the active worker or pause cleanly with updated `.stackpowers/checkpoint.json`.

## Canonical References
- [Checkpoint Schema](../schemas/checkpoint.schema.json), [Checkpoint Template](../templates/checkpoint.md), [Contract Schema](../schemas/contract.schema.json)
- [Context Discipline](../principles/context-discipline.md), [Cross-Cutting Policies](../principles/policies.md)
- [Orchestrator Role](../roles/orchestrator.md), [Worker/Owner Role](../roles/worker-owner.md), [Verifier Role](../roles/verifier.md)
- [Using Stackpowers](../skills/using-stackpowers/SKILL.md), [Execute Work](../skills/execute-work/SKILL.md), [Review Work](../skills/review-work/SKILL.md)
- Deterministic CLI tools: `sp checkpoint save|load|reconcile` (`tools/lib/checkpoint.mjs`), `sp context compile|recall` (`tools/lib/context-compiler.mjs`)
