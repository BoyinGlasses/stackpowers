# Observability Integration (Optional)

Optional integration for reading logs, distributed traces, error events, and runtime/cost metrics during debugging, performance work, and post-merge verification. Reuses existing project log outputs, telemetry files, OpenTelemetry/APM CLIs, or host-configured observability MCP tools without bundling a custom Stackpowers observability server.

## Availability Detection

1. Check whether real observability sources exist in the environment:
   - Local logs, trace dumps, or metrics JSON files passed to `node bin/sp.mjs budget report [--metrics <path>] --json` ([`tools/lib/budget.mjs`](../tools/lib/budget.mjs)).
   - Host-configured APM, log-query, or error-tracking CLI/MCP tools with active authentication.
2. Confirm that queried traces/metrics match the target revision, environment, and workload before using them as evidence ([Explain the Number](../principles/explain-the-number.md)).

## Read-Only Default & Authorization Rules

- **Strictly read-only:** Querying logs, traces, latency percentiles, error counts, and token/cost telemetry is read-only.
- **Explicit authorization & privacy:** Accessing production logs, user-identifiable traces, or live APM dashboards requires explicit user authorization. Never copy API keys, session tokens, auth headers, or raw PII into `.stackpowers/` receipts, checkpoints, or committed reports.
- **Measurement honesty (`E18`):** Every reported latency, throughput, error-rate, or cost number must state sample size, environment, baseline comparison, and measurement method ([Explain the Number](../principles/explain-the-number.md)).

## Honest `E10` Fallback Behavior

- **Missing telemetry (`E10`, `E11`):** As enforced by `TELEMETRY_UNAVAILABLE` in [`tools/lib/budget.mjs`](../tools/lib/budget.mjs), missing metrics (`tokens_in`, `tokens_out`, `cost_usd`, `duration_ms`, `retries`, `cost_per_accepted_pr`) MUST remain literal `"unavailable"`—**never coerce missing values to `0` or `null`**, and never invent SLAs when baselines do not exist (`E18`).
- **Missing production traces/logs:** Fall back to deterministic local `T0` reproduction ([Systematic Debugging Playbook](../playbooks/systematic-debugging.md)) or mark root-cause/performance claims `INCONCLUSIVE` / `BLOCKED` (`E31`).

## Canonical References
- [Optional Integrations Overview](README.md)
- [Explain the Number](../principles/explain-the-number.md)
- [Route Performance Playbook](../playbooks/route-performance.md)
- [Systematic Debugging Playbook](../playbooks/systematic-debugging.md)
- [Telemetry & Budget Accounting (`tools/lib/budget.mjs`)](../tools/lib/budget.mjs)
- [Cross-Host Adapter Matrix](../adapters/MATRIX.md)
