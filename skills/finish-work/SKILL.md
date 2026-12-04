---
name: finish-work
description: Verify head SHA freshness, CI checks, trunk drift, and explicit merge authority before shipping PR stacks or running post-merge audits.
---

# Finish Work

## Purpose
Gate completion, PR readiness, stack shipping, and post-merge audits on fresh `HEAD`-bound receipts, CI/review resolution, trunk ancestry, and explicit endpoint authority (`accepted < merge-ready < merged < deployed`, `E07`, `E13`, `E32`).

## Applicability & Skip Rules
- **Apply:** `pr-finishing`, `program-orchestration` integration, and completion boundaries of `verified`+ routes (`feature`, `bug-fix`, `refactor`, `performance`, `autonomous-run`).
- **Skip (`E01`, `E13`, `E15`):** Read-only `investigation`/`review-only` routes, `plan` endpoints, or trivial `direct` edits unless PR/merge actions are explicitly requested.

## Roles & Authority
- [Integration](../../roles/integration.md), [Verifier](../../roles/verifier.md), [Reviewer](../../roles/reviewer.md).
- **Hard boundaries:** Never conflate `accepted` or `merge-ready` with `merged`/`deployed` (`E13`); never weaken assertions to pass CI (`E05`); never claim `PASS` from `INCONCLUSIVE`/`BLOCKED` (`E31`); when forge CLI, remote, or credentials are missing (`E10`), stop at `accepted`/`merge-ready` and emit `BLOCKED` for `merged`/`deployed`.

## Shipping & Completion Capabilities
- **`verification-before-completion` (`E07`, `E31`):** Validate a fresh 14-field receipt ([evidence-receipt.schema.json](../../schemas/evidence-receipt.schema.json)) bound to current `HEAD` SHA, `contract_revision`, and `verifier.revision` via `sp evidence check-freshness` and `sp gate evaluate`.
- **`babysit-pr` (`E26`):** Inspect CI, review comments, and trunk drift via `sp integration babysit`. Treat `pending` CI (exit `2`) as `waiting` without tight LLM polling; route real failures narrowly through [execute-work](../execute-work/SKILL.md) and `receiving-review` in [review-work](../review-work/SKILL.md).
- **`ship-pr` (`E07`, `E13`, `E32`):** Run `sp integration check` to verify head freshness, trunk ancestry, green CI, and explicit `authority`; re-verify after any rebase or trunk advance (`E32`); invoke native `git`/`gh` ([forge-github-gitlab.md](../../integrations/forge-github-gitlab.md)) only when `merged` is explicitly authorized.
- **`ship-stack` (`E09`, `E27`):** Coordinate dependency-ordered multi-PR stack integration via `sp integration ship-stack` and [ship-pr-stack.md](../../playbooks/ship-pr-stack.md).
- **`post-merge-audit`:** After authorized merge, run `sp integration audit --merge-sha <sha>` to confirm trunk inclusion, post-merge checks, and rollback/follow-up actions.

## Stop & Deferral Rules
- Stop at `contract.endpoint` (`E13`); exit `2` on pending CI (`E26`) or missing forge/CI (`E10`); log out-of-scope suggestions to `.stackpowers/deferred-work.md` ([deferred-work.md](../../templates/deferred-work.md), `E25`).

## Canonical References
- Playbooks & integrations: [route-pr-finishing.md](../../playbooks/route-pr-finishing.md), [ship-pr-stack.md](../../playbooks/ship-pr-stack.md), [forge-github-gitlab.md](../../integrations/forge-github-gitlab.md)
- Skills, roles & schemas: [execute-work](../execute-work/SKILL.md), [review-work](../review-work/SKILL.md), [integration.md](../../roles/integration.md), [verifier.md](../../roles/verifier.md), [reviewer.md](../../roles/reviewer.md), [policies.md](../../principles/policies.md), [evidence-receipt.schema.json](../../schemas/evidence-receipt.schema.json), [deferred-work.md](../../templates/deferred-work.md)
