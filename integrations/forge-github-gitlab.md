# GitHub / GitLab / Forge Integration (Optional)

Optional integration for PR status, CI checks, stack ordering, and authorized merge or post-merge verification across GitHub, GitLab, and compatible Git forges. Reuses existing host `git`, `gh`, `glab`, or host-configured forge MCP tools without bundling a custom MCP server.

## Availability Detection

1. Run `sp route-preflight --prompt "<task>" --repo <dir> --json` to probe `host_capabilities.git` and `host_capabilities.gh` (`available`, `version`, `path` via [`tools/lib/trigger/preflight.mjs`](../tools/lib/trigger/preflight.mjs)).
2. Confirm remote and CLI authentication before assuming live forge access:
   - `git remote -v` (verifies a real forge remote exists)
   - `gh auth status` (GitHub) or `glab auth status` (GitLab) when using a forge CLI
3. Use deterministic Stackpowers integration checks ([`tools/lib/integration/merge-eligibility.mjs`](../tools/lib/integration/merge-eligibility.mjs)) for local git/CI/authority gating:
   - `sp integration check --repo <dir> [--pr-head <sha>] [--trunk <ref>] [--endpoint <ep>] [--authority <auth>] [--ci <path>] [--contract <path>] [--receipt <path>] --json`
   - `sp integration babysit --repo <dir> ... --json`
   - `sp integration ship-stack --graph <path> --repo <dir> ... --json`
   - `sp integration audit --repo <dir> --trunk <ref> --merge-sha <sha> ... --json`

## Read-Only Default & Authorization Rules

- **Read-only by default:** Checking branch ancestry (`git merge-base --is-ancestor`), PR `HEAD` SHA freshness (`E07`), trunk drift (`E32`), review threads, and CI check runs are read-only operations.
- **Explicit authorization required (`E13`, `E15`):** Pushing branches, opening/updating PRs, posting review replies, merging (`allow_merge`), or deploying (`allow_deploy`) require explicit user or contract authorization.
- **Monotonic endpoint discipline:** Never conflate `accepted` or `merge-ready` with `merged` or `deployed` ([Integration Role](../roles/integration.md)).
- **Credential hygiene:** Rely strictly on existing host CLI auth/keyrings (`gh`, `glab`, Git credential helpers). Never write PATs, OAuth tokens, or SSH keys into `.stackpowers/` checkpoints, receipts, or committed files.
- **Non-sandbox disclaimer:** Framework rules do not enforce repository permissions; actual merge protection belongs to GitHub/GitLab branch protection and token scopes.

## Honest `E10` Fallback Behavior

- **Missing forge CLI, remote, or auth:** Stop cleanly at local `accepted` or `merge-ready`; return `BLOCKED` (exit `2` from `sp integration check|babysit|ship-stack`) when `merged` or `deployed` is requested without live forge/CI verification. Never fabricate merges or remote CI passes.
- **Pending CI (`E26`):** `sp integration check|babysit` exits `2` on pending CI (`waiting`); avoid busy-looping LLM turns while waiting for external runners.
- **Trunk drift (`E32`) or stale `HEAD` (`E07`):** Any rebase, merge, or new commit invalidates prior receipts and requires fresh verification before merge authorization.

## Canonical References
- [CI Gate Workflow Template](../templates/ci-gate.yml) (`sp pr-packet` / `sp ci-gate`)
- [Optional Integrations Overview](README.md)
- [Integration Role](../roles/integration.md)
- [Finish Work Skill](../skills/finish-work/SKILL.md)
- [Route Playbooks (PR Finishing)](../playbooks/routes.md#pr-finishing)
- [Ship PR Stack Playbook](../playbooks/ship-pr-stack.md)
- [Cross-Host Adapter Matrix](../adapters/MATRIX.md)
