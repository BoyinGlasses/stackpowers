---
name: finish-work
description: Verify head SHA freshness, CI checks, trunk drift, and explicit merge authority before shipping PR stacks or running post-merge audits.
---

# Finish Work

## Purpose
Gate PR readiness, stack shipping, and post-merge audits on fresh `HEAD` receipts, CI/review resolution, trunk ancestry, and explicit endpoint authority (`accepted < merge-ready < merged < deployed`, `E07`, `E13`, `E32`).

## Apply / Skip
- **Apply:** `pr-finishing`, `program-orchestration`, and completion gates on `verified`+ routes.
- **Skip (`E01`, `E13`, `E15`):** Read-only routes, `plan`, or trivial `direct` edits unless PR/merge is requested.

## Roles & Authority
- [Integration](../../roles/integration.md), [Verifier](../../roles/verifier.md), [Reviewer](../../roles/reviewer.md).
- Never conflate `merge-ready` with `merged`/`deployed` (`E13`), weaken tests (`E05`), or pass `INCONCLUSIVE`/`BLOCKED` (`E31`).
  Offline/unauthed forge (`E10`) stops at `accepted`/`merge-ready`.

## Capabilities
- **`verification-before-completion` (`E07`, `E31`):** Check 14-field receipt ([evidence-receipt.schema.json](../../schemas/evidence-receipt.schema.json)) via `sp evidence check-freshness` and `sp gate evaluate`.
- **PR evidence & CI gating:** Generate grounded PR summaries via `sp pr-packet` and verify PR head receipts in CI via `sp ci-gate`.
- **`babysit-pr` (`E10`, `E26`):** `sp integration babysit --repo <dir> [--pr <num|url>]`; exit `2` = waiting/blocked; triage via [bot-review-triage.md](../../playbooks/bot-review-triage.md).
- **`ship-pr` & Smart Rebase (`E07`, `E13`, `E32`):** `sp integration check --repo <dir> [--pr <num|url>] [--smart-rebase]`; strip slop from PR text.
- **`ship-stack` (`E09`, `E27`):** `sp integration ship-stack` ([ship-pr-stack.md](../../playbooks/ship-pr-stack.md)).
- **`post-merge-audit`:** `sp integration audit --repo <dir> --trunk <ref> --merge-sha <sha>`.

## Conflicting PR evidence (E10, E26)
| Evidence | Decision |
| --- | --- |
| `CLEAN`, missing required job or live checks | Block; a green file cannot replace live CI. |
| Green file vs live failure (or reverse) | Fail; fix the failing check. |
| Same job name, different workflows/runs/heads | Keep both; only same-run completed jobs supersede. |
| Pending checks | Wait (`exit 2`, `sp integration babysit`). |
| Head moved / wrong base | Stop and re-verify candidate. |
| `CLOSED`, draft, `DIRTY`, `REVIEW_REQUIRED`, open threads | Not ready; resolve before merging. |
| Open PR, matching head/base, green checks, clear review | Ready within authority only ([landing proof](../../playbooks/route-pr-finishing.md#landing-proof-conflicts-e13-e32)). |

## Picking up an older receipt (E07)
Adding `--columns name,note,id` bumps `contract_revision` from `1` to `2`. Running `sp gate evaluate` on `r1/receipt.json` fails `E07_STALE_EVIDENCE`.
Rerun `sp verify run --repo . --contract .stackpowers/contract.json --driver verify/run-verify.mjs --out .stackpowers/runs/r2/receipt.json` and gate `r2` instead of editing `r1`.
Equivalence covers artifact identity changes only, never missing HEAD, contract/rev mismatch, or changed drivers.

## Stop & References
- Stop at `contract.endpoint` (`E13`); defer extras ([deferred-work.md](../../templates/deferred-work.md), `E25`).
- [route-pr-finishing.md](../../playbooks/route-pr-finishing.md),
  [forge-github-gitlab.md](../../integrations/forge-github-gitlab.md),
  [policies.md](../../principles/policies.md)
