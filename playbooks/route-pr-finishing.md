# PR Finishing Route Playbook

Take an implemented pull request or branch through CI checks, review feedback triage, trunk-drift checks, fresh `HEAD` re-verification, and explicit endpoint completion (`accepted`, `merge-ready`, or authorized `merged`, `E07`, `E13`, `E26`, `E32`).

## Applicability & Skip Rules
- **Route ID:** `pr-finishing` ([11 Adaptive Routes](../skills/using-stackpowers/references/routes.md))
- **Minimum / Default Rigor:** `verified` (scales to `engineered` when trunk drift, merge conflicts, or stacked PR dependencies require deeper re-verification).
- **Write Boundary:** Targeted CI, review-feedback, or conflict fixes inside `contract.scope.allowed_paths` (`E02`).
- **Endpoint:** `merge-ready` by default (or `accepted` / explicit `merged` when authorized, `E13`).
- **Skip when:** Request asks for read-only diff review with zero code writes (use [Review-Only Route](route-review-only.md)) or greenfield feature implementation (use [Feature Route](route-feature.md)).

## Roles & Authority
- **Primary Roles:** [Integration](../roles/integration.md) (owns PR readiness, CI, trunk drift, and authority gates), [Worker/Owner](../roles/worker-owner.md) (executes narrow CI/review fixes), [Verifier](../roles/verifier.md) (re-issues fresh `HEAD` receipts), and [Reviewer](../roles/reviewer.md) (`receiving-review` verification).
- **Boundary Note:** Never merge or deploy when `endpoint` is `accepted` or `merge-ready` (`E13`); never weaken or silence failing CI tests (`E05`); mark `BLOCKED` honestly when forge/CI access is missing (`E10`).

## Conditional Steps
1. **Check authority, head freshness & trunk drift (`sp integration check`):** Inspect endpoint authority, current `HEAD` vs. receipt SHA (`E07`), trunk ancestry (`E32`), CI status, and host forge availability (`sp route-preflight`, `E10`):
   ```bash
   node bin/sp.mjs integration check --repo <dir> --trunk <ref> --endpoint <accepted|merge-ready|merged> --authority <auth> --ci <path> --contract <path> --receipt <path> --json
   ```
2. **Babysit CI & external waits (`sp integration babysit`, `E26`):** Monitor PR readiness without polling LLMs in a tight loop:
   ```bash
   node bin/sp.mjs integration babysit --repo <dir> --trunk <ref> --endpoint <ep> --authority <auth> --ci <path> --contract <path> --receipt <path> --json
   ```
   - Exit `2` on `pending` CI means `waiting` — suspend until external CI completes (`E26`).
   - Exit `2` with missing CI/remote/forge means `BLOCKED` (`E10`) — report gap honestly without fabricating CI status or merges.
3. **Triage review feedback (`receiving-review` in `review-work`):** Inspect every review comment via [review-work](../skills/review-work/SKILL.md) against actual code and `contract` before editing. Fix verified defects narrowly; push back with technical evidence on speculative or out-of-scope requests (`E12`); log unrelated ideas to `.stackpowers/deferred-work.md` (`E25`).
4. **Apply targeted repairs & rebase (`execute-work`, `E32`):** Fix failing CI, review blockers, or merge conflicts via [execute-work](../skills/execute-work/SKILL.md) without weakening assertions (`E05`). Any rebase or new commit invalidates prior receipts (`E07`, `E32`).
5. **Re-verify at current `HEAD` (`sp verify run`, `sp evidence check-freshness`, `sp gate evaluate`):** Re-run real-product verification (`E06`), issue a fresh 14-field receipt anchored to the updated `HEAD` SHA (`E07`), and validate scope (`sp scope review`) and gates (`sp gate evaluate`).
6. **Finish or integrate stack (`finish-work`, `E13`):** Invoke [finish-work](../skills/finish-work/SKILL.md) (or [Ship PR Stack](ship-pr-stack.md) for dependent stacks). Stop at `accepted` / `merge-ready`, or merge via [Forge Integration](../integrations/forge-github-gitlab.md) only when `merged` is explicitly authorized (`allow_merge === true`), then run `sp integration audit --repo <dir> --trunk <ref> --merge-sha <sha>`.

## Landing proof conflicts (E13, E32)

An open PR can be ready while its head is still one commit ahead of the target. Check [conflicting PR evidence](../skills/finish-work/SKILL.md#conflicting-pr-evidence-e10-e26) first. A local graph records Git inclusion, not publication on a forge.

| Observations | Decision |
| --- | --- |
| Green file but live CI is red, missing required checks, or for a different head | Do not advance. Resolve the live failure or obtain the missing evidence for this head. |
| Checks pass but authority stops at `merge-ready` | Stop there. Neither an approved review nor a queue entry grants merge authority. |
| Target is an ancestor of the candidate; the reverse is false | At most `MERGE_READY`. A merge request, queue acknowledgement, preview ref or successful command is not inclusion. |
| Candidate, target or declared integration branch conflicts with the readiness record | Hold the transition. Confirm the intended branch, reverify the changed candidate and repeat readiness. Do not edit the recorded pins. |
| Authorized fast-forward or merge commit includes the exact verified candidate on the intended branch | Audit that candidate, record `MERGED` and reconcile. Later target commits and source deletion do not invalidate that ancestry. |
| Squash or rebase changed the commit ID | Matching file trees alone do not prove landing. Require a trusted provider record binding the original head and target to the actual landed commit, then verify that commit on the target. The local graph cannot infer this mapping from a CI file. Leave the original head unconfirmed. |

For a local merge into `main`, use the full verified **candidate** SHA, not the current checkout or an unrelated merge commit:

```sh
sp integration audit --repo . --trunk refs/heads/main --merge-sha <candidate-sha> --contract <contract> --receipt <receipt> --json
sp task transition --repo . --id <task> --to MERGED --trunk refs/heads/main --ci <ci-report> --json
sp graph reconcile --repo . --json
```

Run each step only after the previous one succeeds. A bare branch name means a local branch, never a same-name tag. For a remote-tracking target use the full ref (for example, `refs/remotes/origin/main`) and verify it is current before making a remote claim.

## Scope & Non-Duplication Boundaries
- Completion and shipping mechanics live in [finish-work](../skills/finish-work/SKILL.md); feedback verification lives in [review-work](../skills/review-work/SKILL.md); narrow repair mechanics live in [execute-work](../skills/execute-work/SKILL.md).
- Do not bundle unrelated refactoring (`E02`, `E29`); defer out-of-scope cleanup to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md)).

## Exit Criteria & Evidence
- Fresh `HEAD`-anchored `PASS` receipt (`E07`), zero trunk drift (`E32`), passing CI checks, `sp integration check` ready for the requested `endpoint`, and `sp integration audit` passed if `merged`.
- **Stop:** Terminate at `accepted`, `merge-ready`, or explicitly authorized `merged` (`E13`), or exit `2` on pending CI (`E26`) / missing forge (`E10`).

## Canonical References
- [Finish Work](../skills/finish-work/SKILL.md), [Execute Work](../skills/execute-work/SKILL.md), [Review Work](../skills/review-work/SKILL.md), [Ship PR Stack](ship-pr-stack.md)
- [Integration Role](../roles/integration.md), [Worker/Owner Role](../roles/worker-owner.md), [Verifier Role](../roles/verifier.md), [Reviewer Role](../roles/reviewer.md), [Forge Integration](../integrations/forge-github-gitlab.md)
- [Evidence Receipt Schema](../schemas/evidence-receipt.schema.json), [Contract Schema](../schemas/contract.schema.json), [Cross-Cutting Policies](../principles/policies.md), [Deferred Work Template](../templates/deferred-work.md)
