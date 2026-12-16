# Cursor (`cursor`) Host Adapter Notice

- **Support Status:** `unverified-live` (`static-packaged`; live CLI runtime `unsupported`)
- **Observed Local CLI Probe:** No live Cursor CLI runtime verified in this environment (`available: false`, `status: "unsupported"` in CLI probes)
- **Cross-Host Overview:** [Cross-Host Adapter Capability Matrix](../MATRIX.md)

## Packaging Status
- `node tools/package-release.mjs` stages a static `hosts/cursor` bundle containing `.cursor-plugin/plugin.json` and `.cursor/rules/stackpowers.mdc` (`alwaysApply: true`).
- Per `05-catalog-and-packaging.md` and `E10` (Gate 8), static packaging does **not** constitute live runtime proof: live Cursor execution remains `unverified-live` / `unsupported` until authenticated live Cursor transcripts are recorded.

## 8-Area Capability Mapping (`05-catalog-and-packaging.md`)

| Area | Cursor (`cursor`) Status | Honest `E10` Behavior |
|---|---|---|
| **1. Discovery / Activation (`discovery`)** | `unverified-live` (`static-packaged`; live runtime `unsupported`) | Static `hosts/cursor` bundle packages `.cursor-plugin/plugin.json` and single-frontmatter `.cursor/rules/stackpowers.mdc` (`alwaysApply: true`), but live Cursor discovery remains `unverified-live` / `unsupported`. |
| **2. Agent Launch / Messaging (`launch`)** | `unsupported` / `unverified` | `subagents_via_sp_cli: false`; no Cursor runtime available. |
| **3. Model / Reasoning & Telemetry (`model`)** | `unsupported` / `unverified` | `sp budget route --step-type <tool|semantic> --host cursor --json` exits `2` (`status: "BLOCKED"`, `unsupported: true`, `tier: null`); telemetry stays `"unavailable"`. |
| **4. Isolation & Git Worktree (`worktree`)** | `unsupported` / `unverified` | Not tested on Cursor. |
| **5. Checkpoints & Compaction (`checkpoint`)** | `unsupported` / `unverified` | Not tested on Cursor. |
| **6. Runtime Verification (`verification`)** | `unsupported` / `unverified` | Cursor host verification unavailable; select a live-tested host (`agy`, `codex`) or manifest-and-hook-validated `claude` (with valid credentials). |
| **7. CI / PR Authorization (`ci`)** | `unsupported` / `unverified` | Not tested on Cursor. |
| **8. Events / Wakeups (`wakeup`)** | `unsupported` / `unverified` | `background_wake_daemon: false`; unattended execution unsupported. |

## CLI Guard & Fallback Behavior (`E10`)
- [`tools/lib/trigger-lint.mjs`](../../tools/lib/trigger-lint.mjs): `node bin/sp.mjs route-preflight --prompt "fix bug" --host cursor --json` sets `host_capabilities.cursor.available = false` and `status: "unsupported"` unconditionally (even if a `cursor` binary is detected on `PATH`) and records an explicit `E10` note.
- [`tools/lib/budget.mjs`](../../tools/lib/budget.mjs): `node bin/sp.mjs budget route --step-type semantic --risk high --host cursor --json` returns exit `2` with `status: "BLOCKED"`, `unsupported: true`, and `tier: null` instead of fabricating reasoning tiers.
