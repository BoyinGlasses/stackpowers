# Host Compatibility & Honest Capabilities

Stackpowers separates **live-tested** host capabilities from **static-packaged** (`unverified-live`) and **unsupported** environments (`E10`). Manifest files alone never constitute compatibility proof.

For the full 8-area capability table and exact CLI observations, see [Cross-Host Adapter Capability Matrix](../adapters/MATRIX.md).

## Host Support Summary

| Host | Status | Manifests & Entrypoints | Tested Capabilities & Verified Constraints | Adapter Guide |
|---|---|---|---|---|
| **Claude Code (`claude`)** | `live-tested` (`2.1.325`) | [`.claude-plugin/plugin.json`](../.claude-plugin/plugin.json), [`.claude-plugin/marketplace.json`](../.claude-plugin/marketplace.json), [`hooks/hooks.json`](../hooks/hooks.json), [`hooks/session-start.mjs`](../hooks/session-start.mjs) | `claude plugin validate --profile directory --strict --json` exits `0` (`0` errors, `0` warnings). Hook emits `hookSpecificOutput` only to avoid duplicate `additional_context` injection. `subagents_via_sp_cli: false`, `background_wake_daemon: false`. | [adapters/claude/README.md](../adapters/claude/README.md) |
| **Antigravity (`agy`)** | `live-tested` (`1.5.24`) | [`plugin.json`](../plugin.json), [`hooks.json`](../hooks.json), [`rules/stackpowers.md`](../rules/stackpowers.md), [`hooks/session-start.mjs`](../hooks/session-start.mjs) | `agy plugin validate --json .` exits `0` (`0` errors). Co-hosting Claude's `hooks/hooks.json` at the repo root emits 1 `never loaded` warning under `--strict`; clean `hosts/agy` release bundles exclude `hooks/hooks.json` so `--strict` exits `0` with `0` warnings. Root `AGENTS.md`/`GEMINI.md`/`CLAUDE.md` are forbidden (`FORBIDDEN_ROOT_RULE_FILE`). | [adapters/agy/README.md](../adapters/agy/README.md) |
| **Codex CLI (`codex`)** | `live-tested` (`codex-cli 0.172.0`) | [`.codex-plugin/plugin.json`](../.codex-plugin/plugin.json), [`.agents/plugins/marketplace.json`](../.agents/plugins/marketplace.json), [`skills/using-stackpowers/SKILL.md`](../skills/using-stackpowers/SKILL.md) | `codex --version` and `codex exec` (`--ephemeral`, `--json`) execute live via Windows `codex.cmd`. `.codex-plugin/plugin.json` explicitly sets `"hooks": {}` so Codex does not load Claude's `hooks/hooks.json`. Caveats: `codex plugin list` timed out (`>60s`), `multi_agent` is deprecated (`multi_agent_v2` not stable), `background_wake_daemon: false`. | [adapters/codex/README.md](../adapters/codex/README.md) |
| **OpenCode (`opencode`)** | `unverified-live` | [`package.json`](../package.json), [`index.js`](../index.js), [`.opencode/plugins/stackpowers.js`](../.opencode/plugins/stackpowers.js) | Dual V1 (`StackpowersPlugin`) + V2 (`setup`) ESM exports pass Node unit tests (`tests/m1-hooks-route.test.mjs`). `opencode-cli.exe` is absent in this environment, so live OpenCode CLI execution is `unverified-live`. `sp budget route --step-type semantic --host opencode` exits `2` (`BLOCKED`). | [adapters/opencode/README.md](../adapters/opencode/README.md) |
| **Cursor (`cursor`)** | `unsupported` / `unverified` | *(none packaged)* | No Cursor binary or manifest is installed or packaged. `sp route-preflight --host cursor` reports `status: "unsupported"`, and `sp budget route --step-type <tool\|semantic> --host cursor` exits `2` (`BLOCKED`, `unsupported: true`, `tier: null`). | [adapters/cursor/README.md](../adapters/cursor/README.md) |

## Cross-Platform & Windows Determinism

- All hooks and `sp` subcommands run via Node.js (`>=20`) ESM rather than `bash`, `python3`, `jq`, or `bun` to avoid Windows `System32\bash.exe` WSL stubs and broken Store `python3` aliases (`E10`).
- `manifest-validator.mjs` rejects unsafe shell commands in `hooks.json` and `hooks/hooks.json` (`HOOK_UNSAFE_SHELL`, `HOOK_NOT_NODE`).

## Honest Degradation (`E10`)

- **No subagent launcher in `sp`:** `sp route-preflight` reports `subagents_via_sp_cli: false`. When host subagents or `multi_agent` are unavailable, fall back sequentially (`Worker -> Verifier -> Reviewer`) using `sp context compile`, or return `BLOCKED` if parallel workers are required.
- **No background wake daemon:** `background_wake_daemon: false` triggers `clarification_needed: true` on `autonomous-run` prompts; never promise unattended overnight continuation.
- **Missing telemetry:** Unmeasured `tokens_in`, `tokens_out`, and `cost_usd` fields remain literal `"unavailable"` in `sp budget` and `sp eval` outputs.

## Related Documentation

- [Cross-Host Adapter Capability Matrix](../adapters/MATRIX.md)
- [Architecture](architecture.md)
- [Release and Packaging](release-and-packaging.md)
