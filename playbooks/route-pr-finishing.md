# PR Finishing Route Playbook

Take a PR/branch through CI checks, review triage, trunk-drift checks, fresh `HEAD` verification, and authorized completion (`accepted`, `merge-ready`, or `merged`, `E07`, `E13`, `E26`, `E32`).

## Apply / Skip
- **Route ID:** `pr-finishing` ([routes.md](../skills/using-stackpowers/references/routes.md)), rigor `verified`+ (`engineered` on conflicts/stacks).
- **Endpoint:** `merge-ready` default (`merged` requires `allow_merge === true`, `E13`).
- **Skip:** Read-only review ([route-review-only.md](route-review-only.md)) or new feature work ([route-feature.md](route-feature.md)).

## Roles & Authority
- [Integration](../roles/integration.md), [Worker/Owner](../roles/worker-owner.md), [Verifier](../roles/verifier.md), [Reviewer](../roles/reviewer.md).
- Never merge/deploy past authority (`E13`), weaken CI (`E05`), or fake missing forge/CI (`E10`).

## Steps
1. **Check readiness (`sp integration check`):**
   ```sh
   sp integration check --repo <dir> --trunk <ref> --endpoint <accepted|merge-ready|merged> --authority <auth> --ci <path> --contract <path> --receipt <path> --json
   ```
2. **Babysit CI (`sp integration babysit`, `E26`):** Exit `2` = `waiting` (pending CI) or `BLOCKED` (offline forge `E10`).
3. **Triage review (`review-work`):** Check comments against code; fix real bugs, push back on bloat (`E12`), defer extras (`E25`).
4. **Repair & rebase (`execute-work`, `E32`):** Fix narrowly without weakening tests (`E05`). Rebases invalidate old receipts (`E07`).
5. **Re-verify `HEAD`:** Run `sp verify run`, `sp evidence check-freshness`, `sp scope review`, and `sp gate evaluate` (`E06`, `E07`).
6. **Finish (`finish-work`, `E13`):** Use [ship-pr-stack.md](ship-pr-stack.md) for stacks. Merge only when authorized ([forge-github-gitlab.md](../integrations/forge-github-gitlab.md)), then run `sp integration audit --repo <dir> --trunk <ref> --merge-sha <sha>`.

## Landing proof conflicts (E13, E32)
Check [conflicting PR evidence](../skills/finish-work/SKILL.md#conflicting-pr-evidence-e10-e26) first:
| Observations | Decision |
| --- | --- |
| Green file, red/missing live CI, or wrong head | Hold; fix failure or verify this head. |
| Checks pass, authority stops at `merge-ready` | Stop at `merge-ready`. |
| Target is ancestor of candidate only | At most `MERGE_READY`. |
| Target/branch conflicts with readiness pin | Hold; re-confirm branch and re-verify. |
| Fast-forward / merge commit includes candidate | Audit candidate, record `MERGED`, reconcile. |
| Squash/rebase changed SHA without provider link | Leave original head unconfirmed. |

Use the verified **candidate** SHA with full refs:
```sh
sp integration audit --repo . --trunk refs/heads/main --merge-sha <candidate-sha> --contract <contract> --receipt <receipt> --json
sp task transition --repo . --id <task> --to MERGED --trunk refs/heads/main --ci <ci-report> --json
sp graph reconcile --repo . --json
```

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Old receipt still good" | Rebase/fix changes `HEAD` SHA (`E07`) | `sp evidence check-freshness` rejects stale SHA |
| "Bot nit — just silence" | High-risk threads hide real bugs (`E20`) | Triage `fix/dismiss/ask` with `file:line` proof |
| "CI green locally = ship" | Remote checks or threads may fail (`E26`) | `sp integration check --pr` gates landing |
| "Disjoint conflict, force" | Merging past authority violates `E13` | Stop at `merge-ready` unless `allow_merge:true` |
| "Flake passed on rerun" | Masks nondeterminism | Surface `CI_FLAKE_RERUN_DETECTED` warning |

## References
- [finish-work](../skills/finish-work/SKILL.md), [policies.md](../principles/policies.md),
  [deferred-work.md](../templates/deferred-work.md), [evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)
