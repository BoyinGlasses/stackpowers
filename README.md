# Stackpowers

Adaptive, verification-first agentic engineering plugin framework combining disciplined workflow framing, real product-path verification, scope integrity, and deterministic T0 tooling.

## Quickstart

### Claude Code

```text
/plugin install stackpowers --marketplace BoyinGlasses/stackpowers
```

Or load locally during development:

```bash
claude --plugin-dir /path/to/stackpowers
```

### Antigravity (`agy`)

Validate or load the plugin from the repository root (`plugin.json`, `hooks.json`, `rules/stackpowers.md`, `skills/`):

```bash
agy plugin validate /path/to/stackpowers
```

### Codex CLI

Manifests live at `.codex-plugin/plugin.json` and `.agents/plugins/marketplace.json` (`"hooks": {}`, `"skills": "./skills/"`).

### OpenCode (Static Package)

`package.json`, `index.js`, and `.opencode/plugins/stackpowers.js` provide dual V1/V2 ESM plugin exports.

## Architecture

1. **Bootstrap & Entrypoint (`skills/using-stackpowers/`):** 10-step adaptive router, 11 task routes, and 5 progressive rigor modes (`direct`, `verified`, `engineered`, `orchestrated`, `product-engineering`).
2. **Schemas & Templates (`schemas/`, `templates/`):** Machine-validated JSON schemas and templates for task contracts, 14-field evidence receipts, 10-field checkpoints, task graphs, capability registry entries, and eval results.
3. **Deterministic T0 CLI (`bin/sp.mjs`, `tools/lib/`):** Zero-dependency Node.js (`>=20`) ESM helpers:
   - `sp validate [--strict] [--json]` — Validates manifests, `SKILL.md` frontmatter (`name` and `description` only), referenced paths, Windows-safe `node` hooks, and `registry/capabilities.json`.
   - `sp route-preflight --prompt <text> [--repo <dir>] [--json]` — Runs lexical trigger overlap lint and deterministic route/rigor/capability preflight.
   - `sp evidence create|validate|check-freshness [--json]` — Creates, validates, and verifies freshness of 14-field Evidence Receipts against disk artifacts, git HEAD, contract revision, and verifier revision.
   - `sp gate evaluate [--json]` — Rejects `INCONCLUSIVE`/`BLOCKED`, detects test-weakening diffs and owner self-approval, and enforces `attack-the-premise` after 2 same-premise failures.

## Verification

```bash
node --test tests/m1-*.test.mjs
node bin/sp.mjs validate --strict --json
```

## Honest Host Support Overview (M1)

| Host | Packaging & Validation Status | Notes |
|---|---|---|
| Claude Code | `.claude-plugin/{plugin,marketplace}.json`, `hooks/hooks.json`, `assets/icon.png` | Windows-safe `node` hook emitting `hookSpecificOutput` only. |
| Antigravity (`agy`) | `plugin.json`, `hooks.json`, `rules/stackpowers.md`, `assets/icon.png` | `agy plugin validate` passes (exits `0`); `--strict` warns on co-hosted `hooks/hooks.json` for Claude. |
| Codex CLI | `.codex-plugin/plugin.json`, `.agents/plugins/marketplace.json` | Explicitly sets `"hooks": {}` so Codex does not auto-load Claude's `hooks/hooks.json`. |
| OpenCode | `package.json`, `index.js`, `.opencode/plugins/stackpowers.js` | Static V1/V2 package exported and unit-tested; live OpenCode CLI is `unverified-live` in this environment. |

## License & Provenance

MIT License — see [`LICENSE`](LICENSE) and [`UPSTREAM.md`](UPSTREAM.md).
