# Security Policy

## Threat Model & Boundaries

Stackpowers is a local plugin, skill catalog, and zero-dependency Node.js (`>=20`) CLI that adds deterministic verification and authority guardrails for coding agents.

- **Hooks are guardrails, not an OS sandbox.** `PreToolUse` and `Stop` hooks (`hooks/gate-hook.mjs`) inspect tool payloads to catch out-of-scope edits, active-contract tampering (`E33`), default secret-path access, read-only violations (`E15`), unapproved merges (`E13`), and stale proof (`E07`). A process running with direct OS access outside the host's hook pipeline is not sandboxed by Stackpowers.
- **Git worktrees isolate files, not privileges.** Parallel worktrees prevent branch collisions; they do not enforce OS-level container or network isolation.
- **Environment scrubbing.** Subprocess verification replay drivers (`tools/lib/fault-probe.mjs`, `tools/lib/statechart-check.mjs`) run under a strict safe-environment allowlist, and `tools/lib/blob-store.mjs` redacts recognized secrets before hashing or writing logs.
- **No daemon, database, or network proxy.** Stackpowers runs no background server and stores no credentials.

## Reporting a Vulnerability

Please report security vulnerabilities privately via **GitHub Security Advisories** (`Security` -> `Report a vulnerability`) on https://github.com/BoyinGlasses/stackpowers rather than opening a public issue.

Include:
1. Affected version or commit SHA.
2. Exact tool/hook/CLI command and minimal reproduction payload.
3. Expected denial/boundary vs observed behavior.

Do not include live secrets or personal credentials in reports.
