# Codex CLI (`codex`) Host Adapter

- **Support Status:** `manifest-and-hook-validated` (`unverified-live`)
- **Observed Local Version:** `codex-cli 0.177.3`
- **Observed Live Behavior:** `codex --version` and `codex exec` (`--ephemeral`, `--json`) execute live via Windows `codex.cmd` wrapper
- **Cross-Host Overview:** [Cross-Host Adapter Capability Matrix](../MATRIX.md)

## Packaging & Hook Artifacts
- [`.codex-plugin/plugin.json`](../../.codex-plugin/plugin.json) — Explicitly sets `"skills": "./skills/"` and `"hooks": "./hooks/codex-hooks.json"` (enforced by `manifest-validator.mjs` so Codex does not auto-load Claude's `hooks/hooks.json`).
- [`.agents/plugins/marketplace.json`](../../.agents/plugins/marketplace.json) — Marketplace entry pointing to the Stackpowers plugin root.
- [`skills/using-stackpowers/SKILL.md`](../../skills/using-stackpowers/SKILL.md) — Adaptive router loaded natively via `"skills": "./skills/"` with strict `name` + `description` YAML frontmatter.

## Local lifecycle gates

The [Codex hook contract](https://learn.chatgpt.com/docs/hooks) uses `Bash` for shell calls and `apply_patch` for file changes. Both send `tool_input.command`. Stackpowers parses patch paths, never patch text as shell. `PreToolUse` also matches MCP `apply_edits` and `run_checks`, uses a no-contract fast-path, and inspects cross-directory targets in its fail-closed loader. `Stop` can request one continuation for missing evidence; `stop_hook_active` prevents a loop. `PreCompact` invokes `hooks/pre-compact.mjs --codex` (resolving nested subdirs & linked worktrees via `findContractRepoRoot`) to emit a `<=500`-token constraint anchor. A valid event without an active contract leaves the native policy unchanged. Hooks enforce cooperative guardrails (not an OS sandbox) and support session/out-of-repo HMAC `execution_witness` verification; see [native gate decisions](../../docs/host-compatibility.md#native-gate-decisions) and [cooperative guardrails threat model](../../docs/host-compatibility.md#cooperative-guardrails-threat-model--precompact-parity). `SessionStart` invokes `hooks/session-start.mjs --codex` for session bootstrap alongside the skill entrypoint.

1. For a manual local install, update or reinstall from the local marketplace. The cached plugin is a copy; editing the source checkout does not prove it refreshed. The [portable manifest](https://developers.openai.com/plugins/build/plugins) has no `extensions["com.openai"]` object here, so Codex uses the compatibility manifest. An inline object would replace the overlay, not merge it.
2. Review the installed scripts and all four hook definitions (`SessionStart`, `PreToolUse`, `Stop`, `PreCompact`) in **Settings > Hooks** (CLI: `/hooks`) before trusting them. New or changed hooks are skipped until trusted. These local hooks do not run in cloud-orchestrated Work.
3. From the source checkout, `node --test tests/m-codex-hooks.test.mjs` checks the packaged Node commands with fixture payloads without invoking Codex. The earlier live CLI result above does **not** verify host delivery of these new events.

## 8-Area Capability Mapping (`05-catalog-and-packaging.md`)

| Area | Codex CLI (`codex`) Behavior | Verified Scope & Caveats |
|---|---|---|
| **1. Discovery / Activation (`discovery`)** | `.codex-plugin/plugin.json` (`"skills": "./skills/"`, `"hooks": "./hooks/codex-hooks.json"`) + `.agents/plugins/marketplace.json`. | Caveat: `codex plugin list` timed out (`>60s`) in environment survey; do not rely on it in fast `T0` tests. |
| **2. Agent Launch / Messaging (`launch`)** | `codex exec` (`--ephemeral`, `--json`) via Windows `codex.cmd` wrapper. | Caveat: `codex features list` reports `multi_agent: deprecated true` and `multi_agent_v2: stable false`; `sp` CLI reports `subagents_via_sp_cli: false`. |
| **3. Model / Reasoning & Telemetry (`model`)** | Host model/reasoning configuration; `sp budget route` classifies `T0` deterministic steps vs `T1`–`T4` semantic steps. | Missing usage telemetry (`tokens_in`, `tokens_out`, `cost_usd`) stays `"unavailable"` in `sp budget report` (`E10`, `E11`). |
| **4. Isolation & Git Worktree (`worktree`)** | `codex exec` sandbox options combined with `git worktree` branch isolation. | `git worktree` alone provides file/branch isolation only, not a process/network security sandbox. |
| **5. Checkpoints & Compaction (`checkpoint`)** | Native `PreCompact` in `hooks/codex-hooks.json` (`hooks/pre-compact.mjs --codex` via `findContractRepoRoot`) plus explicit 10-field state via `sp checkpoint save\|load\|reconcile` + `sp context compile` across ephemeral `codex exec` runs. | Ephemeral runs lack persistent in-memory state; always reconcile checkpoints against live git (`E08`). |
| **6. Runtime Verification (`verification`)** | Local Node `>=20` ESM `sp verify run`, `sp gate evaluate`, `sp scope review`, and `node --test`. | Avoid bare `bash`, `python3`, `jq`, or `bun` on Windows (`System32\bash.exe` WSL stub, broken Store `python3` alias). |
| **7. CI / PR Authorization (`ci`)** | Local `git` and `gh` CLI when authenticated. | Enforce explicit `accepted` -> `merge-ready` -> `merged` -> `deployed` authority gates (`E13`). |
| **8. Events / Wakeups (`wakeup`)** | Single-shot `codex exec` runs only. | `background_wake_daemon: false`; `sp route-preflight --prompt "run unattended overnight loop" --host codex` sets `clarification_needed: true` (`E10`). |

## Windows & `E10` Fallback Notes
- On Windows, `tools/lib/trigger-lint.mjs` resolves `codex.cmd` via `PATHEXT` and unwraps the npm shim directly via `resolveDirectExecutableFromShim` (no `cmd.exe /d /c` or bare POSIX shell assumptions), so `sp route-preflight --prompt "<task>" --host codex` and `sp doctor` probe Codex directly and report `codex.available: true` when `codex.cmd` is installed.
- Because `multi_agent` is deprecated and `multi_agent_v2` is not stable, execute `Worker` -> `Verifier` -> `Reviewer` sequentially using fresh compiled briefs (`sp context compile`) when parallel subagent support is unavailable (`E10`).
