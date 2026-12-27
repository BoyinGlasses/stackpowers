# Host Compatibility & Honest Capabilities

Stackpowers separates **live-tested** host sessions from **manifest-and-hook-validated**, **static-packaged** (`unverified-live`), and **unsupported** environments (`E10`, Gate 8). Manifest files alone never constitute runtime compatibility proof, and `BLOCKED` never counts as `PASS`.

For the full 8-area capability table and exact CLI observations, see [Cross-Host Adapter Capability Matrix](../adapters/MATRIX.md).

## Host Support Summary

Versioned CLI observations below are historical. They do not establish live hook delivery on a new candidate.

| Host | Status | Manifests & Entrypoints | Tested Capabilities & Verified Constraints | Adapter Guide |
|---|---|---|---|---|
| **Claude Code (`claude`)** | `manifest-and-hook-validated` (`2.1.355`) | `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `hooks/hooks.json`, `hooks/session-start.mjs`, `hooks/gate-hook.mjs`, `hooks/pre-compact.mjs` | `claude plugin validate --profile directory --strict --json .` exits `0` (`0` errors, `0` warnings) covering `SessionStart`, `PreToolUse` (no-contract fast-path + cross-dir fail-closed loader), `Stop`, and `PreCompact` (nested subdir + linked worktree anchor). The live LLM session in `evals/transcripts/claude-session.json` recorded `verdict: "BLOCKED"` due to `401 authentication_failed` (`BLOCKED != PASS`). `subagents_via_sp_cli: false`, `background_wake_daemon: false`. | `adapters/claude/README.md` |
| **Antigravity (`agy`)** | `manifest-and-hook-validated` (`1.6.4`, `unverified-live`) | `plugin.json`, `hooks.json`, `rules/stackpowers.md`, `hooks/session-start.mjs`, `hooks/gate-hook.mjs`, `hooks/pre-compact.mjs` | `agy plugin validate --json .` exits `0` (`0` errors) with `SessionStart`, `PreToolUse` (`run_command`, `run_workflow`, file-read/write tools, and MCP wrappers per `hooks.json`, with no-contract fast-path + cross-dir fail-closed loader), and `Stop` hooks. AGY `1.6.4` supports `SessionStart`, `PreInvocation`, `PostInvocation`, `Stop`, `PreToolUse`, and `PostToolUse` (no native `PreCompact` event yet; `hooks/pre-compact.mjs --agy` / `sp context pack` remain available for manual compaction anchors). Clean `hosts/agy` release bundles exclude `hooks/hooks.json` so `--strict` exits `0` with `0` warnings. Root `AGENTS.md`/`GEMINI.md`/`CLAUDE.md` are forbidden (`FORBIDDEN_ROOT_RULE_FILE`). Prior `481c5a6` transcript purged pending fresh isolated live rerun. | `adapters/agy/README.md` |
| **Codex CLI (`codex`)** | `manifest-and-hook-validated` (`codex-cli 0.177.3`, `unverified-live`) | `.codex-plugin/plugin.json`, `.agents/plugins/marketplace.json`, `hooks/codex-hooks.json`, `hooks/pre-compact.mjs`, [`skills/using-stackpowers/SKILL.md`](../skills/using-stackpowers/SKILL.md) | `codex --version` and `codex exec` (`--ephemeral`, `--json`) execute live via Windows `codex.cmd`. `.codex-plugin/plugin.json` explicitly sets `"hooks": "./hooks/codex-hooks.json"` (`SessionStart`, `PreToolUse` with no-contract fast-path + cross-dir fail-closed loader, `Stop`, and `PreCompact`) so Codex does not load Claude's `hooks/hooks.json` (local gates fixture-tested only). Prior `481c5a6` transcript purged pending fresh isolated live rerun. Caveats: `codex plugin list` timed out (`>60s`), `multi_agent` is deprecated (`multi_agent_v2` not stable), `background_wake_daemon: false`. | `adapters/codex/README.md` |
| **OpenCode (`opencode`)** | `unverified-live` (`opencode v2.5.1` binary probed) | [`package.json`](../package.json), `index.js`, `.opencode/plugins/stackpowers.js` | Dual V1 (`StackpowersPlugin`) + V2 (default export with `setup`) ESM plugin passes Node unit tests (`tests/m1-hooks-route.test.mjs`). No live OpenCode session is recorded, so `sp doctor` keeps `available: false` and `adapter_verified: false` even when the local binary is found (`binary_available: true` probe). `sp budget route --step-type semantic --host opencode` exits `2` (`BLOCKED`). | `adapters/opencode/README.md` |
| **Cursor (`cursor`)** | `unverified-live` (`static-packaged`; live CLI runtime `unsupported`) | `.cursor-plugin/plugin.json`, `.cursor/rules/stackpowers.mdc` | `hosts/cursor` packages `.cursor-plugin/plugin.json` and `.cursor/rules/stackpowers.mdc`, while live Cursor runtime remains `unverified-live` / `unsupported` offline. `sp route-preflight --prompt "<task>" --host cursor` reports `status: "unsupported"` unconditionally, and `sp budget route --step-type <tool\|semantic> --host cursor` exits `2` (`BLOCKED`, `unsupported: true`, `tier: null`). | `adapters/cursor/README.md` |

## Native gate decisions

A valid event without an active contract leaves the host's normal policy in control. A read-only contract also protects `deferred-work.md`: keep the note in the reply unless writing state is authorized. A merge-ready contract does not authorize a merge.

| Host | PreToolUse rejection | Advisory mode | Unverified Stop |
|---|---|---|---|
| Claude Code and Codex | `hookSpecificOutput.permissionDecision: "deny"` | `additionalContext` without a permission decision; Stop uses `systemMessage` | `decision: "block"` |
| Antigravity | `decision: "deny"` | `decision: "allow"` plus a reason delegates to normal policy, not `auto_approve` | `decision: "continue"` |
| OpenCode | V1/V2 before-tool callbacks throw on `blocked: true` | The evaluator returns a warning, not a grant. The callbacks surface it through `console.warn`, the host warn log and a `warning` field on the tool payload; live display is unverified. | No native Stop binding |
| Cursor | No gate binding | No gate binding | No gate binding |

The stdin hooks read a whole UTF-8 event before evaluating it. When no active or unreadable contract exists in `cwd`, `workspacePaths`, or any extracted target file/directory path (preserving the cross-repo `E33` firewall), the inline loader exits fast without importing downstream gate modules. If the plugin root is missing, stale, or unreadable, the loader inspects both `cwd`/`workspacePaths` and target paths in `tool_input`/`args`/`command` so cross-directory mutations targeting a contracted repository still fail closed (`E15`/`E31`). A malformed event, an unidentified file target, or a contract that cannot be read is not proof of permission. Check the host payload and `.stackpowers/contract.json`, then retry. A missing or unsupported event name exits with a diagnostic and no verdict. A Stop continuation, cancellation, or terminal error must not cause a retry loop.

`SP_GATE_HOOK_MODE=warn` or contract `gate_hook_mode: "warn"` makes a rejection advisory, not an approval. Use the default blocking mode for enforcement. The host still controls its own permissions; these hooks are not a process sandbox. See [Claude hook decisions](https://code.claude.com/docs/en/hooks) and [Antigravity hook decisions](https://antigravity.google/docs/hooks/).

## Cooperative Guardrails Threat Model & `PreCompact` Parity

- **What hooks enforce:** Cooperative tool-call guardrails inside a host session — `E15` read-only authority, `E09` contract/worktree scope boundaries, `E33` contract/state/secret anti-tamper (including cross-repo `PreToolUse` firewall and cross-directory loader fail-closed checks), and `E07`/`E13`/`E31` fresh verification and `execution_witness` gating on push, merge, and `Stop`.
- **What hooks do not replace:** OS-level sandboxes, container/VM isolation, kernel filesystem ACLs, or network egress policies. Any process executing outside host hook mediation, or running with OS privileges to bypass host hooks, is bounded by the host OS/sandbox rather than Stackpowers hooks.
- **Session / out-of-repo HMAC witness scope:** Receipts always carry a mandatory `execution_witness`. Deterministic `sha256:` witnesses remain portable for CI and cross-host replay, while configuring an out-of-repo or session-scoped HMAC secret (`SP_WITNESS_KEY`, `SP_WITNESS_KEY_FILE`, or `~/.stackpowers/witness.key`) upgrades receipts to `hmac-sha256:` so an agent confined to the repository cannot forge valid witnesses without access to that external key.
- **`PreCompact` & `run_workflow` parity:** `hooks/pre-compact.mjs` resolves active contracts via `findContractRepoRoot(cwd)` across nested subdirectories and linked git worktrees and supports `--claude`, `--codex`, and `--agy`. `PreCompact` is registered in `hooks/hooks.json` (Claude Code) and `hooks/codex-hooks.json` (Codex CLI); Antigravity `1.6.4` only supports `SessionStart`, `PreInvocation`, `PostInvocation`, `Stop`, `PreToolUse`, and `PostToolUse` (so `hooks.json` omits `PreCompact` to keep `agy plugin validate --strict` clean while `hooks/pre-compact.mjs --agy` / `sp context pack` remain available, and `hooks.json` includes `run_workflow` in its `PreToolUse` matcher).

From a source checkout, run `node --test tests/m-v032-host-hooks.test.mjs tests/m-codex-hooks.test.mjs`. These fixtures check Node input/output and a packaged Codex hook command, not live event delivery or a model session.

## Verification Scope & Unverified Boundaries

- **Baseline evaluation (`sp eval baseline`):** Runs a deterministic `T0` guardrail ablation comparing plain `node --test` (`baseline_unit_only`) against Stackpowers CLI checks. Upstream frameworks (`superpowers` and `pstack`) remain `not-executed` until controlled live LLM A/B trials run.
- **Orchestration & shipping (`sp graph`, `sp task`, `sp integration`):** Currently verified via deterministic `T0` CLI tests and local git repositories. Live multi-subagent host sessions and remote GitHub/GitLab forge PR/CI integration remain unverified in the offline environment.
- **Live host transcripts (`evals/transcripts/summary.json`):** Prior `481c5a6` transcripts remain purged (`unverified-live` / `BLOCKED`, telemetry `"unavailable"`); paid live-LLM sessions await explicit spend authorization. On `2026-12-25` (base `1e39243e7ae2`), `1.0.0` deterministic `WP-100-04` soak passed across `mini-app-csv` and `mini-app-search` (36/36 `agy`/`claude`/`codex` hook checks + full `contract`/`verify`/`gate`/`pr-packet`/`ci-gate`/`close` loop) and `package-release.mjs --version 1.0.0 --verify-hosts` passed all 5 bundles (`liveSession: "not-run"`).
- **v1.3.0 deterministic & host-CLI qualification (`2026-12-26`):** Executed local host validators and deterministic qualification on `claude` (`2.1.355`, `claude plugin validate --profile directory --strict --json .` -> `0` errors, `0` warnings), `agy` (`1.6.4`, `agy plugin validate --json .` -> `0` errors; clean `hosts/agy` release bundle `--strict` -> `0` warnings), `codex` (`codex-cli 0.177.3` binary probe + `hooks/codex-hooks.json` fixture suite), and `opencode` (`opencode v2.5.1` binary probe with `adapter_verified: false`, `status: "unverified-live"`), alongside full `npm test` (including `tests/e2e/m-v130-engineering-supremacy.test.mjs`), `sp validate --strict`, `sp eval run --tier all` (`33/33`), `sp eval ablate-prose --strict` (`0` candidates), and `sp garden audit` (`0` contagion, `0` cycles). Paid-API live-LLM session telemetry (`tokens_in`, `tokens_out`, `cost_usd`) remains literal `"unavailable"` (never `0`).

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
