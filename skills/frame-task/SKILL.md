---
name: frame-task
description: Clarify user goals, non-goals, acceptance criteria, blocking ambiguity, and immutable request boundaries before implementation.
---

# Frame Task

## Purpose
Lock immutable `intent`, `goal`, `non_goals[]`, `invariants[]`, `acceptance[]`, `scope`, `endpoint`, `authority`, and `budget` ([contract.schema.json](../../schemas/contract.schema.json)) before execution.

## Apply / Skip
- **Apply:** `verified`+ tasks, ambiguous prompts (`E18`), or unclear `endpoint`/`authority` (`E13`, `E15`).
- **Skip (`E01`):** Obvious `direct` edits or clean read-only `investigation`.

## Roles & Authority
- [Orchestrator](../../roles/orchestrator.md) or [Architect](../../roles/architect.md) drafts; [Reviewer](../../roles/reviewer.md) audits via [intent-alignment.md](../../lenses/intent-alignment.md).
- Preserve `contract.intent` (`E16`). `explain`/`plan`/`review` prohibit writes. “Ready to merge” stops at `merge-ready`;
  “Merge” requires matching active authority and fresh evidence; neither allows deploy (`E13`, `E15`).

## Steps
1. **Restate (`in-your-own-words`, `E16`):** Record user outcome verbatim in `contract.intent` ([contract.json](../../templates/contract.json)).
2. **Domain & archaeology (`recall --git`):** Keep 8–12 exact terms; trace prior commits via
   `sp context recall --git --symbol <fn> --json` (`[record]`, `[inference]`, `[unrecorded]`).
3. **Ambiguity & contradictions (`E18`, `E28`):** Missing workload/target? Clarify or mark `"unavailable"` (never `0` or invented SLA).
   Sequential multi-action prompts (`"Review, fix, and merge"`) are writable workflows gated by authority; explicit read-only
   prohibitions combined with write/merge demands (`"Only review, do not edit/merge"`) deny writes (`BLOCKED`).
4. **Preview / init (`sp contract init`):** Run `sp contract init --prompt "<intent>" --repo . --dry-run --json`.
   Pass explicit `--route`, `--endpoint`, `--allow-paths`, `--denied-paths`, `--driver`, `--rigor`, and `--save-readonly`
   when prompts are brief or non-English so contracts persist cleanly instead of returning `saved: false`.
   Verify `endpoint`, authority, `allowed_paths`, `non_goals[]`, and falsifiable `acceptance[]`.
   Never overwrite an existing contract (`E01`, `E02`, `E13`).
5. **Validate (`requirement-validation`, `E16`):** Confirm every acceptance check is observable and matches `intent`.
6. **Plan handoff (`sp plan`):** For multi-slice work, run `sp plan init --repo . --json` to scaffold
   `.stackpowers/design.md` and `.stackpowers/plan.json`, then gate with `sp plan validate` and compile via `sp plan to-graph`.
7. **Repo onboarding & host checks (`T0`):** On a fresh or upgraded repo, use `sp init --repo . --dry-run --json`, `sp doctor --repo . --json`, `sp migrate --check --repo . --json`, and `sp mcp --list-tools --json` (read-only diagnostics before writes).

## Revise or close a known task (`E07`, `E16`)
`sp contract init` only creates. `sp contract revise` and `sp contract close` are human out-of-band commands run on a real
terminal (blocked in agent hooks). Read stored `id` as-is; a different intent needs a new task.
For caller-assigned `--id`, keep both `id` and `intent_digest` and pass `--contract` to `sp verify run`.
1. Get owner approval, apply only the approved delta, bump `revision`, keep `intent` and `id` (`sp contract revise --approved-by <owner>`).
2. Example: adding `--columns name,note,id` bumps `mini-app-csv-export` from `revision: 1` to `2` without mutating old receipts.
3. On [pickup](../../playbooks/checkpoint-resume.md), `sp evidence check-freshness` exits `1` for `contract_revision` until rerun and [gated](../finish-work/SKILL.md).

## References
- Assumption & pre-mortem depth: [socratic-premortem.md](references/socratic-premortem.md)
- [using-stackpowers](../using-stackpowers/SKILL.md), [policies.md](../../principles/policies.md),
  [contract.yaml](../../templates/contract.yaml), [deferred-work.md](../../templates/deferred-work.md),
  [scope-integrity.md](../../lenses/scope-integrity.md), [laziness-protocol.md](../../principles/laziness-protocol.md),
  [route-feature.md](../../playbooks/route-feature.md), [route-bug-fix.md](../../playbooks/route-bug-fix.md)
