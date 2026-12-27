# OpenCode (`opencode`) Host Adapter

- **Support Status:** `unverified-live` (static ESM package + Node unit tests only; no live OpenCode session has been recorded)
- **Local CLI Probe:** `sp doctor --json` reports `hosts.opencode` with `binary_available` and `version` when an `opencode` binary is on `PATH`; `available` and `adapter_verified` stay `false` until a live session is certified.
- **Cross-Host Overview:** [Cross-Host Adapter Capability Matrix](../MATRIX.md)

## Packaging & Hook Artifacts
- [`package.json`](../../package.json) — `"type": "module"` with `main` pointing at `.opencode/plugins/stackpowers.js` and an explicit `exports` map (`.`, `./opencode`, `./schemas/*`, `./package.json`).
- [`index.js`](../../index.js) — Directory-form entrypoint that re-exports `default` (the V2 plugin object with `setup`) and `StackpowersPlugin` (V1). There is no named `setup` export.
- [`.opencode/plugins/stackpowers.js`](../../.opencode/plugins/stackpowers.js) — Dual V1 (`StackpowersPlugin` with `experimental.chat.messages.transform`) + V2 (`setup` with `skill.transform` and `session.hook` on `['context', 'compaction', 'generate']`) plugin, with child-session deduplication (`parentID`) and `BOOTSTRAP_MARKER` (adapting frontmatter/bootstrap/child-session patterns from `obra/superpowers`, MIT `Copyright (c) 2025 Jesse Vincent`).
- [`skills/using-stackpowers/SKILL.md`](../../skills/using-stackpowers/SKILL.md) — Referenced dynamically via `getBootstrapContent` during unit tests.

## 8-Area Capability Mapping (`05-catalog-and-packaging.md`)

| Area | OpenCode (`opencode`) Behavior | Verified Scope & Caveats |
|---|---|---|
| **1. Discovery / Activation (`discovery`)** | Static `package.json`, `index.js`, and `.opencode/plugins/stackpowers.js` (V1 `chat.messages.transform`, V2 `skill.transform`). | ESM import and hook payload transforms pass Node unit tests (`tests/m1-hooks-route.test.mjs`); live OpenCode discovery is `unverified-live`. |
| **2. Agent Launch / Messaging (`launch`)** | `isChildSession` guards against duplicate injection in child sessions (`parentID`). | `subagents_via_sp_cli: false`; live OpenCode session launch is `unverified-live`. |
| **3. Model / Reasoning & Telemetry (`model`)** | `sp budget route --step-type tool --host opencode` exits `0` (`tier: "T0"`, `host_status: "unverified-live"`); `semantic` returns exit `2` (`BLOCKED`). | Never fabricate live semantic tier support or usage telemetry (`"unavailable"`) when `opencode` is `unverified-live` (`E10`). |
| **4. Isolation & Git Worktree (`worktree`)** | Standard `git worktree` commands run locally via `git`. | `git worktree` is file/branch isolation only; live OpenCode worktree runtime behavior is `unverified-live`. |
| **5. Checkpoints & Compaction (`checkpoint`)** | V2 `session.hook` handles `compaction` in static tests; local `sp checkpoint` & `sp context` run via Node `>=20`. | Live OpenCode compaction hook invocation is `unverified-live`. |
| **6. Runtime Verification (`verification`)** | Local Node `>=20` `T0` CLI tools (`sp validate`, `sp verify run`, `node --test`) execute locally. | Live OpenCode host-triggered tool runs are `unverified-live`. |
| **7. CI / PR Authorization (`ci`)** | Local `git` only inside repository workspace. | OpenCode-hosted CI/PR integration is `unverified-live`; explicit human/forge authority remains mandatory (`E13`). |
| **8. Events / Wakeups (`wakeup`)** | `background_wake_daemon: false`. | Live OpenCode event/long-running execution is `unverified-live`; refuse unattended loop promises (`E10`). |

## Windows & `E10` Fallback Notes
- Without a recorded live session, `opencode` stays `unverified-live` even when `sp doctor` finds the binary (`binary_available: true`).
- Native `Stop` hook binding is `unsupported` (`BLOCKED`) in OpenCode V1/V2; run `sp gate evaluate` via CLI before closing a task. Hooks enforce cooperative guardrails (not an OS sandbox); see [cooperative guardrails threat model](../../docs/host-compatibility.md#cooperative-guardrails-threat-model--precompact-parity).
- `sp route-preflight --prompt "fix bug" --host opencode --json` returns exit `0` with `host_capabilities.opencode.available === false`, `status: "unverified-live"`, `adapter_verified: false`, truthful live `binary_available` probing, and an explicit `E10` `unverified-live` note.
- `sp budget route --step-type semantic --risk med --host opencode --json` returns exit `2` (`status: "BLOCKED"`, `tier: null`, `host_status: "unverified-live"`), whereas `--step-type tool` runs locally at `T0`.
