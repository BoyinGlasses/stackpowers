# Host Compatibility & Honest Capabilities

Stackpowers separates **live-tested** host sessions from **manifest-and-hook-validated**, **static-packaged** (`unverified-live`), and **unsupported** environments (`E10`). Manifests alone never prove runtime compatibility, and `BLOCKED` never counts as `PASS`. See [Cross-Host Adapter Capability Matrix](../adapters/MATRIX.md) for the full 8-area table.

## Host Support Summary

Versioned CLI observations are historical and do not prove live hook delivery on a new candidate.

| Host | Status | Manifests & Entrypoints | Verified Capabilities & Constraints | Guide |
|---|---|---|---|---|
| **Claude Code (`claude`)** | `manifest-and-hook-validated` (`2.1.355`) | `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `hooks/hooks.json`, `hooks/session-start.mjs`, `hooks/gate-hook.mjs`, `hooks/pre-compact.mjs` | `claude plugin validate --profile directory --strict --json .` exits `0` (`0` errors/warnings) covering `SessionStart`, `PreToolUse` (fast-path + cross-dir fail-closed), `Stop`, and `PreCompact`. Live LLM transcript recorded `BLOCKED` (`401 authentication_failed`). `subagents_via_sp_cli: false`, `background_wake_daemon: false`. | `adapters/claude/README.md` |
| **Antigravity (`agy`)** | `manifest-and-hook-validated` (`1.6.4`, `unverified-live`) | `plugin.json`, `hooks.json`, `rules/stackpowers.md`, `hooks/session-start.mjs`, `hooks/gate-hook.mjs`, `hooks/pre-compact.mjs` | `agy plugin validate --json .` exits `0` (`0` errors) covering `SessionStart`, `PreToolUse` (incl. `run_command`, `run_workflow`, file/MCP tools, fast-path + cross-dir fail-closed), and `Stop`. AGY `1.6.4` lacks native `PreCompact` (`hooks/pre-compact.mjs --agy` / `sp context pack` remain manual). Clean `hosts/agy` omits `hooks/hooks.json` (`0` warnings); root `AGENTS.md`/`GEMINI.md`/`CLAUDE.md` forbidden. | `adapters/agy/README.md` |
| **Codex CLI (`codex`)** | `manifest-and-hook-validated` (`0.177.3`, `unverified-live`) | `.codex-plugin/plugin.json`, `.agents/plugins/marketplace.json`, `hooks/codex-hooks.json`, `hooks/pre-compact.mjs`, [`using-stackpowers`](../skills/using-stackpowers/SKILL.md) | `codex --version` / `codex exec` run via Windows shim. `.codex-plugin/plugin.json` pins `"hooks": "./hooks/codex-hooks.json"` (`SessionStart`, `PreToolUse`, `Stop`, `PreCompact`; local fixture-tested only). Caveats: `codex plugin list` timed out, `multi_agent` deprecated, `background_wake_daemon: false`. | `adapters/codex/README.md` |
| **OpenCode (`opencode`)** | `unverified-live` (`v2.5.1` binary probed) | [`package.json`](../package.json), `index.js`, `.opencode/plugins/stackpowers.js` | Dual V1/V2 ESM plugin passes unit tests; no live session recorded (`available: false`, `adapter_verified: false`). `sp budget route --step-type semantic --host opencode` exits `2` (`BLOCKED`). | `adapters/opencode/README.md` |
| **Cursor (`cursor`)** | `unverified-live` (`static-packaged`; CLI `unsupported`) | `.cursor-plugin/plugin.json`, `.cursor/rules/stackpowers.mdc` | `hosts/cursor` packages static manifests only. `sp route-preflight --prompt "<task>" --host cursor` reports `status: "unsupported"`; `sp budget route --step-type <tool\|semantic> --host cursor` exits `2` (`BLOCKED`). | `adapters/cursor/README.md` |

## Native gate decisions

Without an active contract, a valid event leaves host policy in control. Read-only contracts also protect `deferred-work.md`; `merge-ready` does not authorize a merge.

| Host | PreToolUse deny | Advisory (`warn`) | Unverified Stop |
|---|---|---|---|
| Claude Code & Codex | `hookSpecificOutput.permissionDecision: "deny"` | `additionalContext` (no permission decision); Stop uses `systemMessage` | `decision: "block"` |
| Antigravity | `decision: "deny"` | `decision: "allow"` + reason (never `auto_approve`) | `decision: "continue"` |
| OpenCode | V1/V2 before-tool callbacks throw on `blocked: true` | Surfaces via `console.warn`, host warn log, and payload `warning` (unverified live) | None |
| Cursor | None | None | None |

Inline stdin loaders fast-exit without importing downstream modules when no active/unreadable contract exists in `cwd`, `workspacePaths`, or target paths (`E33`). Missing/stale/unreadable plugin roots fail closed (`E15`/`E31`) whenever `cwd`, `workspacePaths`, or target paths resolve to an active contract. Malformed events or unreadable contracts never grant permission; Stop continuations/errors never loop. `SP_GATE_HOOK_MODE=warn` or `gate_hook_mode: "warn"` is advisory only. See [Claude hook decisions](https://code.claude.com/docs/en/hooks) and [Antigravity hook decisions](https://antigravity.google/docs/hooks/).

## Cooperative Guardrails & `PreCompact` Parity

- **Enforced:** Cooperative tool-call guardrails inside a host session (`E15`, `E09`, `E33`, `E07`/`E13`/`E31`, mandatory `execution_witness`).
- **Not replaced:** OS sandboxes, containers/VMs, kernel ACLs, or egress firewalls.
- **Witness HMAC:** Portable `sha256:` by default; configuring `SP_WITNESS_KEY`, `SP_WITNESS_KEY_FILE`, or `~/.stackpowers/witness.key` upgrades receipts to out-of-repo `hmac-sha256:`.
- **`PreCompact` & `run_workflow`:** `hooks/pre-compact.mjs` resolves nested/worktree contracts (`--claude`, `--codex`, `--agy`); registered in `hooks/hooks.json` and `hooks/codex-hooks.json`, omitted in AGY `hooks.json` (which includes `run_workflow`). Fixture tests: `node --test tests/m-v032-host-hooks.test.mjs tests/m-codex-hooks.test.mjs`.

## Verification Scope, Windows Determinism & Honest Degradation (`E10`)

- **Deterministic scope:** `sp eval baseline` compares `baseline_unit_only` vs Stackpowers `T0` checks (upstream comparators stay `not-executed` until live A/B). `sp plan` and `sp integration` are verified locally; remote forge/multi-subagent live runs remain unverified offline. Unmeasured telemetry (`tokens_in`, `tokens_out`, `cost_usd`) stays literal `"unavailable"` (never `0`).
- **Windows-safe Node ESM:** All hooks and `sp` subcommands run on Node `>=20` ESM (no `bash`, `python3`, `jq`, `bun`); `sp validate` (`tools/lib/manifest/hooks.mjs`) rejects unsafe shells (`HOOK_UNSAFE_SHELL`, `HOOK_NOT_NODE`).
- **Honest degradation (`E10`):** `subagents_via_sp_cli: false` falls back sequentially via `sp context compile`; `background_wake_daemon: false` triggers `clarification_needed: true` on `autonomous-run`.

## Related Documentation

- [Cross-Host Adapter Capability Matrix](../adapters/MATRIX.md)
- [Architecture](architecture.md)
- [Release and Packaging](release-and-packaging.md)
