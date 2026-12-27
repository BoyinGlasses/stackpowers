# Claude Code (`claude`) Host Adapter

- **Support Status:** `manifest-and-hook-validated` (`claude plugin validate --profile directory --strict --json .` exits `0` with `0` errors / `0` warnings and `hooks/session-start.mjs` emits `hookSpecificOutput`-only payload; live LLM session in `evals/transcripts/claude-session.json` recorded `verdict: "BLOCKED"` due to `401 authentication_failed` — following `BLOCKED != PASS`)
- **Observed Local Version:** `2.1.355 (Claude Code)`
- **Validation Command:** `claude plugin validate --profile directory --strict --json .` -> exits `0` (`success: true`, `errors: []`, `warnings: []`, `directory.findings: []`)
- **Cross-Host Overview:** [Cross-Host Adapter Capability Matrix](../MATRIX.md)

## Packaging & Hook Artifacts
- [`.claude-plugin/plugin.json`](../../.claude-plugin/plugin.json) — Plugin metadata with `"icon": "./assets/icon.png"` (required by `--profile directory --strict`).
- `.claude-plugin/marketplace.json` — Marketplace catalog descriptor (`stackpowers`; included in repo root and `unified/`, intentionally excluded from standalone `hosts/claude/` directory bundles).
- [`hooks/hooks.json`](../../hooks/hooks.json) — Registers `SessionStart` (`matcher: "startup|clear|compact"` -> `hooks/session-start.mjs`), `PreToolUse` (no-contract fast-path + cross-dir fail-closed loader -> `hooks/gate-hook.mjs`), `Stop` (`hooks/gate-hook.mjs`), and `PreCompact` (`hooks/pre-compact.mjs`, resolving nested subdirs & linked git worktrees via `findContractRepoRoot`) (`timeout: 5`, `async: false`).
- [`hooks/session-start.mjs`](../../hooks/session-start.mjs) — Emits **only** `hookSpecificOutput` (`hookEventName: "SessionStart"`, `additionalContext`) to avoid Claude Code's duplicate `additional_context` bug.
- [`skills/using-stackpowers/SKILL.md`](../../skills/using-stackpowers/SKILL.md) — Adaptive router loaded cleanly without custom YAML frontmatter fields.

## Local lifecycle gates

`PreToolUse` reports a denial in `hookSpecificOutput.permissionDecision`. A warning supplies only context, leaving Claude Code to enforce its own permissions. `Stop` can request one continuation when a writable task lacks evidence. `PreCompact` emits a `<=500`-token constraint anchor for active contracts across nested subdirectories and linked worktrees. Hooks enforce cooperative guardrails (not an OS sandbox) and support session/out-of-repo HMAC `execution_witness` verification; see [native gate decisions](../../docs/host-compatibility.md#native-gate-decisions) and [cooperative guardrails threat model](../../docs/host-compatibility.md#cooperative-guardrails-threat-model--precompact-parity).

## 8-Area Capability Mapping (`05-catalog-and-packaging.md`)

| Area | Claude Code (`claude`) Behavior | Verified Scope & Caveats |
|---|---|---|
| **1. Discovery / Activation (`discovery`)** | `--plugin-dir .` or marketplace install; `SessionStart` hook injects `using-stackpowers` on `startup\|clear\|compact`. | `manifest-and-hook-validated` via `claude plugin validate --profile directory --strict --json .` and `hooks/session-start.mjs`; live LLM turn recorded `BLOCKED` (`401 authentication_failed` in `evals/transcripts/claude-session.json`) and requires an authenticated isolated rerun (`--setting-sources ""`). |
| **2. Agent Launch / Messaging (`launch`)** | Native Claude Code subagents and `-p` headless mode. | Live LLM turn and multi-subagent sessions remain unverified offline (`401 authentication_failed`); `sp` CLI itself reports `subagents_via_sp_cli: false`. |
| **3. Model / Reasoning & Telemetry (`model`)** | Claude Code host model selection and `--max-budget-usd`; `sp budget route` classifies `T0` vs `T1`–`T4`. | Missing usage fields (`tokens_in`, `tokens_out`, `cost_usd`) stay `"unavailable"` in `sp budget report` (`E10`, `E11`). |
| **4. Isolation & Git Worktree (`worktree`)** | Host workspace tools (`--permission-mode`, `--tools`) plus `git worktree` for branch isolation. | `git worktree` provides file/branch isolation only — never treat it as an OS/process security sandbox. |
| **5. Checkpoints & Compaction (`checkpoint`)** | `SessionStart` `compact` re-injects bootstrap context and `PreCompact` (`hooks/pre-compact.mjs`) emits a `<=500`-token constraint anchor via `findContractRepoRoot`; durable 10-field state saved via `sp checkpoint` & `sp context`. | Always run `sp checkpoint reconcile --strict` after compaction or worker replacement (`E08`). |
| **6. Runtime Verification (`verification`)** | Local Node `>=20` ESM `sp verify run`, `sp gate evaluate`, `sp scope review`, and `node --test`. | Avoid bare `bash`, `python3`, `jq`, or `bun` on Windows (`System32\bash.exe` WSL stub, broken Store `python3` alias). |
| **7. CI / PR Authorization (`ci`)** | Local `git` and `gh` CLI when authenticated (`sp route-preflight` probes `git` and `gh`). | Remote GitHub/GitLab forge PR/CI integration remains unverified offline; never advance `accepted` -> `merge-ready` -> `merged` -> `deployed` without explicit authority and current head checks (`E13`). |
| **8. Events / Wakeups (`wakeup`)** | Session-scoped `SessionStart`, `PreToolUse`, `Stop`, and `PreCompact` hooks. | `background_wake_daemon: false`; `sp route-preflight` sets `clarification_needed: true` for unattended/overnight loops (`E10`). |

## Windows & `E10` Fallback Notes
- All hooks and deterministic CLI tools execute directly via `node` (`>=20`, tested on `v26.8.1`), eliminating Windows `bash`/`python3`/`jq` traps.
- If subagents or model switching are disabled in a restricted `--tools` / `--permission-mode` session, fall back sequentially with `sp context compile` and record the limitation honestly (`E10`).
