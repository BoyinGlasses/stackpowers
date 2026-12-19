# Antigravity (`agy`) Host Adapter

- **Support Status:** `manifest-and-hook-validated` (`unverified-live`)
- **Observed Local Version:** `1.5.24`
- **Validation Command:** `agy plugin validate --json .` -> exits `0` (`0` errors; `1` expected warning on co-hosted Claude `hooks/hooks.json`)
- **Cross-Host Overview:** [Cross-Host Adapter Capability Matrix](../MATRIX.md)

## Packaging & Hook Artifacts
- [`plugin.json`](../../plugin.json) — Root manifest with `<= 160`-char description and `"logo": "assets/icon.png"`.
- [`hooks.json`](../../hooks.json) — Root hooks file using named group `"stackpowers-session-start"` and a cross-platform `node -e` probe setting `globalThis.__STACKPOWERS_AGY_HOOK__ = true` before importing [`hooks/session-start.mjs`](../../hooks/session-start.mjs) to emit `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}`.
- [`rules/stackpowers.md`](../../rules/stackpowers.md) — Always-on rule file (`trigger: always_on`, under 24,000 bytes). Root `AGENTS.md`, `GEMINI.md`, and `CLAUDE.md` are strictly forbidden (`FORBIDDEN_ROOT_RULE_FILE` in `sp validate` and `agy plugin validate --strict`).
- [`skills/using-stackpowers/SKILL.md`](../../skills/using-stackpowers/SKILL.md) — Adaptive router loaded cleanly with `name` + `description` frontmatter only.

## Local lifecycle gates

Antigravity requires a decision. A warning returns `allow` with a reason so the next hook or the host policy decides; this is not `auto_approve`. An unverified `Stop` requests `continue` only when the session can continue. See [native gate decisions](../../docs/host-compatibility.md#native-gate-decisions).

## 8-Area Capability Mapping (`05-catalog-and-packaging.md`)

| Area | Antigravity (`agy`) Behavior | Verified Scope & Caveats |
|---|---|---|
| **1. Discovery / Activation (`discovery`)** | Root `plugin.json` + root `hooks.json` (`injectSteps`) + `rules/stackpowers.md`. | `agy plugin validate --json .` exits `0` (`0` errors); `--strict` warns on co-hosted Claude `hooks/hooks.json` (`never loaded`). |
| **2. Agent Launch / Messaging (`launch`)** | Native Antigravity subagents (`send_message`) and `agy -p`. | `sp` CLI itself reports `subagents_via_sp_cli: false`; host manages subagent invocation. |
| **3. Model / Reasoning & Telemetry (`model`)** | Host-assigned model tiering; `sp budget route` separates `T0` deterministic steps from `T1`–`T4` semantic steps. | Missing host telemetry (`tokens_in`, `tokens_out`, `cost_usd`) stays `"unavailable"` in `sp budget report` (`E10`, `E11`). |
| **4. Isolation & Git Worktree (`worktree`)** | Host workspace tools + `git worktree` for branch isolation. | `git worktree` provides file/branch isolation only — never treat it as an OS/process security sandbox. |
| **5. Checkpoints & Compaction (`checkpoint`)** | Durable 10-field state via `sp checkpoint save\|load\|reconcile` and `sp context compile\|recall`. | Always run `sp checkpoint reconcile --strict` before resuming a worker (`E08`). |
| **6. Runtime Verification (`verification`)** | Local Node `>=20` ESM `sp verify run`, `sp gate evaluate`, `sp scope review`, and `node --test`. | Never rely on bare `bash`, `python3`, `jq`, or `bun` on Windows (`System32\bash.exe` WSL stub, broken Store `python3` alias). |
| **7. CI / PR Authorization (`ci`)** | Local `git` and `gh` CLI when authenticated. | Never advance `accepted` -> `merge-ready` -> `merged` -> `deployed` without explicit authority and fresh `HEAD` checks (`E13`). |
| **8. Events / Wakeups (`wakeup`)** | Host-level scheduling when exposed inside an active Antigravity session; `sp` CLI itself reports `background_wake_daemon: false`. | `sp route-preflight` flags `clarification_needed: true` when `autonomous-run` is invoked without a wake daemon (`E10`). |

## Windows & `E10` Fallback Notes
- Co-hosting both Claude (`hooks/hooks.json`) and Antigravity (`hooks.json`) in one bundle causes `agy plugin validate` to report 1 expected warning (`hooks/hooks.json: never loaded`); `0` errors remain.
- Never place `AGENTS.md`, `GEMINI.md`, or `CLAUDE.md` at repository root or inside `adapters/`.
