---
name: frame-task
description: Clarify user goals, non-goals, acceptance criteria, blocking ambiguity, and immutable request boundaries before implementation.
---

# Frame Task

## Purpose
Capture the user's immutable `intent`, authorized `goal`, explicit `non_goals[]`, `invariants[]`, `acceptance[]`, `scope`, `endpoint`, `authority`, and `budget` per [contract.schema.json](../../schemas/contract.schema.json) before execution begins.

## Applicability & Skip Rules
- **Apply:** `verified`+ tasks (`feature`, `bug-fix`, `refactor`, `performance`, `autonomous-run`, `program-orchestration`), prompts with material ambiguity (`E18`), or unclear `endpoint`/`authority` boundaries (`E13`, `E15`).
- **Skip (`E01`):** Trivial `direct` edits with an unambiguous 1:1 target, or read-only `investigation` unless contradictory write/merge instructions appear.

## Roles & Authority
- [Orchestrator](../../roles/orchestrator.md) or [Architect](../../roles/architect.md) drafts the contract; [Reviewer](../../roles/reviewer.md) audits alignment via [Intent Alignment Lens](../../lenses/intent-alignment.md).
- Preserve `contract.intent` (`E16`). `explain`, `plan` and `review` allow no writes. “Get this PR ready to merge” stops at `merge-ready`; “Merge this PR” still requires a matching active boundary and fresh evidence. Neither permits deployment (`E13`, `E15`).

## Framing Steps
1. **Restate (`in-your-own-words`) & Preserve Immutable `intent` (`E16`):** Before anchoring on a user's tentative hypothesis, restate the core problem in your own words to avoid prematurely narrowing the search space; record the user's original outcome verbatim in `contract.intent` ([contract.json](../../templates/contract.json)).
2. **Compress Domain Vocabulary (`reframe` & `sharpen`) & Honest Git Archaeology (`recall --git`):** Replace verbose prose with 8–12 exact domain terms, note any illuminating cross-domain analogy *plus where that analogy breaks*, identify raw observable measurements without expanding scope, and trace prior code history via `node bin/sp.mjs context recall --git --symbol <fn> --json` (strictly separating `[record]`, `[inference]`, and `[unrecorded]`).
3. **Detect Ambiguity & Contradictions (`E18`, `E28`):** Read only minimum required repo context (`AGENTS.md`, configs, tests). If `"fast"`/`"optimize"` lacks workload or target, ask or require a measured baseline (`"unavailable"` if missing, never an invented SLA or `0`). If a prompt mixes read-only with write/merge instructions, halt and return `BLOCKED` for clarification.
4. **Preview (`sp contract init`):** Run `node bin/sp.mjs contract init --prompt "<intent>" --repo . --dry-run --json`. Check `endpoint`, explicit authority, `scope.allowed_paths`, `non_goals[]` and falsifiable `acceptance[]` against the source request. Remove `--dry-run` only for authorized new state. Read-only intake returns a proposal without writing. On conflict, unreadable state or an existing output, preserve its bytes and clarify the active task or obtain explicit revision authority instead of replacing it (`E01`, `E02`, `E13`).
5. **Run `requirement-validation` & `intent-alignment` (`E16`):** Confirm every `acceptance[]` item is observable and falsifiable, check consistency with existing invariants, and verify `goal` and `acceptance[]` did not silently expand `intent`.

## Revise a known task (`E07`, `E16`)
`sp contract init` creates, never revises. Generated IDs distinguish requests beyond the first 42 slug characters. Read a stored `id` as-is, even without a hash suffix. A different intent needs a separate task, not a reused ID or an overwrite.

For a new caller-assigned `--id`, preserve both the literal ID and its `intent_digest`. Pass the contract file to `verify run` or `evidence create` with `--contract` so the receipt carries the binding. Never backfill it on an old receipt.

1. Obtain explicit owner approval for any change to acceptance, limits or required proof. Recheck the reviewed contract against disk. If it changed or approval is missing, stop without writing. Apply only the approved delta and increment `revision` in the same edit; keep the original `intent` and `id`.
2. **Example:** The owner of `mini-app-csv-export` adds “Filtering preserves explicit --columns name,note,id order.” Append that check to `acceptance` and change `revision` from `1` to `2`. Leave scope, authority and the old receipt untouched.
3. On [pickup](../../playbooks/checkpoint-resume.md), `sp evidence check-freshness --repo . --contract .stackpowers/contract.json --receipt .stackpowers/runs/r1/receipt.json --json` now exits `1` for `contract_revision`, even at the same HEAD with the same driver. Rerun verification against revision 2, save a new receipt under `.stackpowers/runs/r2/` and [check the gate](../finish-work/SKILL.md) before accepting it.

## Non-Duplication & Stop Rules
- Do not duplicate the 10-step router ([using-stackpowers](../using-stackpowers/SKILL.md)) or [Cross-Cutting Policies](../../principles/policies.md).
- Stop at planning if `contract.endpoint === "plan"`. Defer unrelated ideas inline; use [deferred-work.md](../../templates/deferred-work.md) only if writing it is explicitly in scope (`E25`).

## Canonical References
- Contracts & templates: [contract.schema.json](../../schemas/contract.schema.json), [contract.json](../../templates/contract.json), [contract.yaml](../../templates/contract.yaml), [deferred-work.md](../../templates/deferred-work.md)
- Lenses & principles: [intent-alignment.md](../../lenses/intent-alignment.md), [scope-integrity.md](../../lenses/scope-integrity.md), [laziness-protocol.md](../../principles/laziness-protocol.md), [foundational-thinking.md](../../principles/foundational-thinking.md), [policies.md](../../principles/policies.md)
- Roles & playbooks: [orchestrator.md](../../roles/orchestrator.md), [architect.md](../../roles/architect.md), [reviewer.md](../../roles/reviewer.md), [route-feature.md](../../playbooks/route-feature.md), [route-performance.md](../../playbooks/route-performance.md), [route-bug-fix.md](../../playbooks/route-bug-fix.md), [route-refactor.md](../../playbooks/route-refactor.md)
