# Cursor (`cursor`) Host Adapter Notice

- **Support Status:** `unverified-live` (`static-packaged`; live CLI runtime `unsupported`)
- **Observed Local CLI Probe:** No live Cursor CLI runtime verified in this environment (`available: false`, `status: "unsupported"` in CLI probes)
- **Cross-Host Overview:** [Cross-Host Adapter Capability Matrix](../MATRIX.md)

## Packaging Status
- `node tools/package-release.mjs` stages a static `hosts/cursor` bundle containing `.cursor-plugin/plugin.json` and `.cursor/rules/stackpowers.mdc` (`alwaysApply: true`).
- Per `05-catalog-and-packaging.md` and `E10` (Gate 8), static packaging does **not** constitute live runtime proof: live Cursor execution remains `unverified-live` / `unsupported` until authenticated live Cursor transcripts are recorded. Cursor has no native Stackpowers hook bindings; see [cooperative guardrails threat model](../../docs/host-compatibility.md#cooperative-guardrails-threat-model--precompact-parity).

## 8-Area Capability Mapping (`05-catalog-and-packaging.md`)

| Area | Cursor (`cursor`) Status | Honest `E10` Behavior |
|---|---|---|
| **1. Discovery / Activation (`discovery`)** | `unverified-live` (`static-packaged`; live runtime `unsupported`) | Static `hosts/cursor` bundle packages `.cursor-plugin/plugin.json` and single-frontmatter `.cursor/rules/stackpowers.mdc` (`alwaysApply: true`), but live Cursor discovery remains `unverified-live` / `unsupported`. |
| **2. Agent Launch / Messaging (`launch`)** | `unsupported` / `unverified` | `subagents_via_sp_cli: false`; no Cursor runtime available. |
| **3. Model / Reasoning & Telemetry (`model`)** | `unsupported` / `unverified` | `sp budget route --step-type <tool|semantic> --host cursor --json` exits `2` (`status: "BLOCKED"`, `unsupported: true`, `tier: null`); telemetry stays `"unavailable"`. |
| **4. Isolation & Git Worktree (`worktree`)** | `unsupported` / `unverified` | Not tested on Cursor. |
| **5. Checkpoints & Compaction (`checkpoint`)** | `unsupported` / `unverified` | Not tested on Cursor. |
| **6. Runtime Verification (`verification`)** | `unsupported` / `unverified` | Cursor host verification unavailable; select a manifest-and-hook-validated host (`claude`, `agy`, `codex`) with valid credentials. |
| **7. CI / PR Authorization (`ci`)** | `unsupported` / `unverified` | Not tested on Cursor. |
| **8. Events / Wakeups (`wakeup`)** | `unsupported` / `unverified` | `background_wake_daemon: false`; unattended execution unsupported. |

## CLI Guard & Fallback Behavior (`E10`)
- [`tools/lib/trigger-lint.mjs`](../../tools/lib/trigger-lint.mjs): `node bin/sp.mjs route-preflight --prompt "fix bug" --host cursor --json` sets `host_capabilities.cursor.available = false` and `status: "unsupported"` unconditionally (even if a `cursor` binary is detected on `PATH`) and records an explicit `E10` note.
- [`tools/lib/budget.mjs`](../../tools/lib/budget.mjs): `node bin/sp.mjs budget route --step-type semantic --risk high --host cursor --json` returns exit `2` with `status: "BLOCKED"`, `unsupported: true`, and `tier: null` instead of fabricating reasoning tiers.

## Optional Thin Stdio MCP Server (`.cursor/mcp.json` / `.mcp.json`)

While live Cursor CLI orchestration remains `unverified-live`, Cursor IDE and other MCP clients can invoke Stackpowers' 9 deterministic `T0` tools (6 core: `sp_init`, `sp_doctor`, `sp_contract_status`, `sp_verify_run`, `sp_scope_review`, `sp_gate_evaluate`; 3 experimental: `sp_checkpoint_save`, `sp_checkpoint_reconcile`, `sp_ketchup`) on demand via [`bin/sp.mjs`](../../bin/sp.mjs) (`sp mcp`, backed by [`tools/lib/mcp-server.mjs`](../../tools/lib/mcp-server.mjs)). It uses pure Node.js `>=20` ESM over stdio (both newline-delimited and `Content-Length` JSON-RPC 2.0) with zero runtime dependencies and no background daemon.

Add `.cursor/mcp.json` (or `.mcp.json`) in your project root:

```json
{
  "mcpServers": {
    "stackpowers": {
      "command": "node",
      "args": ["/path/to/stackpowers/bin/sp.mjs", "mcp", "--repo", "."]
    }
  }
}
```

Inspect the exposed tool schemas without starting a stdio session:

```bash
node /path/to/stackpowers/bin/sp.mjs mcp --list-tools --json
```
