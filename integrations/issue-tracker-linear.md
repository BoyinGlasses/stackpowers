# Issue Tracker / Linear Integration (Optional)

Optional integration for work intake, ticket acceptance criteria retrieval, and authorized status synchronization with Linear, Jira, GitHub Issues, or compatible trackers. Reuses existing host tracker MCP tools or CLIs (e.g., `gh issue`) without building a custom Stackpowers issue-tracker server.

## Availability Detection

1. Probe whether the active host exposes a configured Linear/Jira/issue MCP tool or authenticated CLI (`gh issue status` / `gh auth status` when tracking via GitHub Issues).
2. Verify read access to the target workspace/project before referencing ticket IDs, priorities, or acceptance criteria.

## Read-Only Default & Authorization Rules

- **Read-only by default:** Reading ticket descriptions, acceptance criteria, labels, parent epics, and linked blockers to ground `frame-task` ([Frame Task Skill](../skills/frame-task/SKILL.md)) and `.stackpowers/contract.json` is read-only.
- **Explicit authorization required (`E13`, `E15`):** Creating new issues, changing ticket states, assigning owners, linking PRs, or posting status comments requires explicit user or contract authorization. Never infer write permission from reading a ticket (`E29`).
- **Scope boundary (`E25`):** Log unrelated defects or follow-ups discovered mid-task locally to `.stackpowers/deferred-work.md` ([Deferred Work Template](../templates/deferred-work.md)) rather than creating unsolicited external tickets.
- **Credential hygiene:** Rely on host-managed authentication only; never persist Linear/Jira API tokens or private customer ticket payloads into `.stackpowers/` checkpoints or committed files.

## Honest `E10` Fallback Behavior

- **Missing or unauthenticated tracker:** Track task decomposition, dependencies, ownership, and state transitions locally via `.stackpowers/task-graph.json` (`node bin/sp.mjs task` and `node bin/sp.mjs graph`), `.stackpowers/checkpoint.json` (`node bin/sp.mjs checkpoint`), and [Deferred Work Template](../templates/deferred-work.md).
- **No fabricated sync:** Never claim an issue was updated, closed, or approved in Linear/Jira when no authorized live tracker write executed (`E10`).

## Canonical References
- [Optional Integrations Overview](README.md)
- [Frame Task Skill](../skills/frame-task/SKILL.md)
- [Orchestrate Program Skill](../skills/orchestrate-program/SKILL.md)
- [Route Program Orchestration Playbook](../playbooks/route-program-orchestration.md)
- [Deferred Work Template](../templates/deferred-work.md)
