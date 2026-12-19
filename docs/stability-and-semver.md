# Stability and SemVer Contract

This document defines what Stackpowers freezes under Semantic Versioning (`1.x`) and what stays experimental until soak exit criteria pass.

## Frozen in `1.x` (breaking changes require a major bump)

- **Core CLI (`bin/sp.mjs`):** Existing subcommand names, documented flags, and uniform exit codes (`0` pass/valid, `1` fail/drift/rejected, `2` blocked/inconclusive/usage error).
- **JSON output envelopes:** Top-level keys emitted with `--json` for core commands (`validate`, `doctor`, `route-preflight`, `contract`, `verify`, `evidence`, `gate`, `scope`, `budget`, `checkpoint`, `context`, `eval`, `pr-packet`, `ci-gate`, `trace`, `garden`). New optional keys may be added in minor releases.
- **Schemas (`schemas/*.schema.json`):** Required field names and meaning for `capabilities`, `checkpoint`, `contract`, `dispatch-record`, `eval-result`, `evidence-receipt`, `invariants`, `profiles`, and `task-graph`.
- **Host hook protocols:** `hooks/session-start.mjs` and `hooks/gate-hook.mjs` stdin/stdout decision shapes for Claude Code (`hookSpecificOutput`), Codex (`hookSpecificOutput` / `decision: "block"`), and Antigravity (`injectSteps` / protojson `decision`).
- **Package exports (`package.json`):**
  - `.` -> `./index.js` (OpenCode V1/V2 plugin entrypoint)
  - `./opencode` -> `./.opencode/plugins/stackpowers.js`
  - `./schemas/*` -> `./schemas/*`
  - `./package.json` -> `./package.json`
  - Internal paths under `tools/lib/*` and `hooks/lib/*` are private and may move in minor/patch releases.
- **Skill contract:** Nine core skills under `skills/` with `SKILL.md` frontmatter restricted to `name` and `description`.

## Experimental (may evolve in `1.x` minor releases)

- **`sp swarm` orchestration & runtime slots:** Deterministic CLI tests pass, but live multi-host LLM swarm sessions remain `BLOCKED` pending RC soak and explicit spend approval.
- **Unsoaked MCP extensions:** The six core `T0` stdio tools in `sp mcp` remain available, while new tools or optional metadata fields stay experimental until soaked across two hosts.
- **Optional host adapters (`opencode`, `cursor`):** Live host plugin execution stays `unverified-live` (and `cursor` CLI stays `unsupported`) until isolated live-host transcripts exist at a release SHA.

## Deprecation and rollback policy

- Frozen interfaces receive at least one minor release deprecation notice before removal in the next major version.
- Every release notes file pins the prior release tag and full commit SHA as its rollback target.
- `INCONCLUSIVE` and `BLOCKED` never become `PASS`, and unavailable telemetry stays literal `"unavailable"`.
