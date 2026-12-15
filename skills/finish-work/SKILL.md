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
- **`babysit-pr` & Live GitHub Probe (`E10`, `E26`):** Inspect CI rollups, unresolved threads, and trunk drift via `sp integration babysit --repo <dir> [--pr <num|url>]` (returns `BLOCKED` exit `2` per `E10` when `gh` is offline/unauthed, and separates CI flake reruns from real failures). Treat `pending` CI (exit `2`) as `waiting` without tight LLM polling; triage bot comments via [bot-review-triage.md](../../playbooks/bot-review-triage.md).
- **`ship-pr`, Smart Rebase & `/unslop` Hygiene (`E07`, `E13`, `E32`):** Run `sp integration check --repo <dir> [--pr <num|url>] [--smart-rebase]` to verify head freshness, review threads, Smart Rebase impact (skipping pointless rebases on disjoint trunk files; escalating after `>= 3` forced rebases), and explicit `authority`; strip AI-slop filler (`/unslop`) from PR descriptions before invoking `git`/`gh`.
- **`ship-stack` (`E09`, `E27`):** Coordinate dependency-ordered multi-PR stack integration via `sp integration ship-stack` and [ship-pr-stack.md](../../playbooks/ship-pr-stack.md).
- **`post-merge-audit`:** After authorized merge, run `sp integration audit --repo <dir> --trunk <ref> --merge-sha <sha>` to confirm trunk inclusion, post-merge checks, and rollback/follow-up actions.

## Conflicting PR evidence (E10, E26)

Run `sp integration check --repo . --pr 42 --trunk main --contract .stackpowers/contract.json --receipt .stackpowers/runs/r2/receipt.json --json` against the candidate checkout. Add `--ci <path>` only as a second source. Check the repository’s required jobs and reviews at the forge; the rollup is not a list of branch rules.

| Evidence | Decision |
| --- | --- |
| `CLEAN`, but no live checks or a required job is missing | Block. A green file cannot supply a live result. With `require_ci: true`, a summary alone is not check evidence. |
| Green file and live failure, or the reverse | Fail. Fix the failing check; do not select the greener source. |
| Same job name, different workflows, runs or heads | Keep both results. Only distinct, completed, non-overlapping jobs of the same workflow run and head can supersede a failure. A flake warning alone proves nothing. |
| Pending checks | Wait for the runner. Use `sp integration babysit` to distinguish waiting from missing evidence. |
| Head changed during review, conflicting SHA fields, or wrong base | Stop. Refresh the PR and verify the candidate against the intended branch. |
| Green checks, but `CLOSED`, draft, `DIRTY`, `REVIEW_REQUIRED` or unresolved threads | Not ready. Resolve the PR state or obtain the required review before checking again. |
| Eligible `OPEN` PR, matching head and base, fresh proof, clear reviews and green checks | Ready within authority only. A queued merge or successful request does not prove [landing on the target](../../playbooks/route-pr-finishing.md#landing-proof-conflicts-e13-e32). |

## Picking up an older receipt (E07)
The owner of `mini-app-csv-export` adds “Filtering preserves explicit `--columns name,note,id` order” in revision 2. Keep the same ID and the original revision 1 log. From the project directory, run:

```sh
sp gate evaluate --repo . --contract .stackpowers/contract.json --receipt .stackpowers/runs/r1/receipt.json
```

Expect `E07_STALE_EVIDENCE` for `contract_revision`, even at the same commit. Check that the driver reads the filtered CSV back and compares column order. Capture a new run instead of editing the old receipt:

```sh
sp verify run --repo . --contract .stackpowers/contract.json --driver verify/run-verify.mjs --out .stackpowers/runs/r2/receipt.json
sp gate evaluate --repo . --contract .stackpowers/contract.json --receipt .stackpowers/runs/r2/receipt.json
```

Only use the new evidence if both commands pass. A legacy receipt without `verifier.path` can still identify a declared script by command and digest. If the selection is ambiguous, rerun it. Independent equivalence can justify an artifact identity change alone. It cannot excuse a missing HEAD, a contract ID or revision mismatch, or a changed or missing driver. A detached graph’s `--base-dir` locates files, not a Git candidate.

## Stop & Deferral Rules
- Stop at `contract.endpoint` (`E13`); exit `2` on pending CI (`E26`) or missing forge/CI (`E10`); log out-of-scope suggestions to `.stackpowers/deferred-work.md` ([deferred-work.md](../../templates/deferred-work.md), `E25`).

## Canonical References
- Playbooks & integrations: [route-pr-finishing.md](../../playbooks/route-pr-finishing.md), [ship-pr-stack.md](../../playbooks/ship-pr-stack.md), [forge-github-gitlab.md](../../integrations/forge-github-gitlab.md)
- Skills, roles & schemas: [execute-work](../execute-work/SKILL.md), [review-work](../review-work/SKILL.md), [integration.md](../../roles/integration.md), [verifier.md](../../roles/verifier.md), [reviewer.md](../../roles/reviewer.md), [policies.md](../../principles/policies.md), [evidence-receipt.schema.json](../../schemas/evidence-receipt.schema.json), [deferred-work.md](../../templates/deferred-work.md)
