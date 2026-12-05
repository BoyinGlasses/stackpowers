# Release and Packaging

Stackpowers packages both a self-validated cross-host unified bundle and clean per-host bundles using pure Node.js (`>=20`) ESM without external packaging dependencies.

## Release Packager (`tools/package-release.mjs`)

Invoke the release packager via:

```bash
node tools/package-release.mjs --out <dir> [--root <dir>] [--version <ver>] [--host <all|unified|claude|agy|codex|opencode>] [--verify-hosts] [--json] [--help]
```

### Generated Artifacts

1. **Unified Bundle (`<out>/unified/`):**
   - Contains the complete distributable plugin (`LICENSE`, `UPSTREAM.md`, `README.md`, `CHANGELOG.md`, `package.json`, `plugin.json`, `hooks.json`, `.claude-plugin/`, `.codex-plugin/`, `.agents/`, `.opencode/`, `index.js`, `hooks/`, `rules/`, `skills/`, `playbooks/`, `principles/`, `lenses/`, `roles/`, `adapters/`, `integrations/`, `docs/`, `registry/`, `schemas/`, `templates/`, `bin/`, `tools/`, `assets/`), excluding `.git/`, `.stackpowers/`, `dist/`, `node_modules/`, `tests/`, and `fixtures/`.
   - Self-validated via `node bin/sp.mjs validate --root <bundleDir> --strict --json` (`0` errors, `0` warnings).
2. **Clean Per-Host Bundles (`<out>/hosts/{claude,agy,codex,opencode}/`):**
   - **Claude (`hosts/claude/`):** Retains `package.json` (`"type": "module"` for Node ESM hooks/CLI) while excluding `.claude-plugin/marketplace.json` and Antigravity, Codex, and OpenCode files (`plugin.json`, `hooks.json`, `rules/`, `.codex-plugin/`, `.agents/`, `.opencode/`, `index.js`), passing `claude plugin validate --profile directory --strict --json` with `0` errors and `0` warnings.
   - **Antigravity (`hosts/agy/`):** Excludes co-hosted Claude `hooks/hooks.json` (while preserving `hooks/session-start.mjs` invoked by root `hooks.json`), `.claude-plugin/`, `.codex-plugin/`, `.agents/`, `.opencode/`, and `index.js`, passing `agy plugin validate --strict --json` with `0` errors and `0` warnings.
   - **Codex (`hosts/codex/`):** Preserves `.codex-plugin/plugin.json` (`"hooks": {}`, `"skills": "./skills/"`) and `.agents/plugins/marketplace.json` without Claude/Antigravity/OpenCode manifests.
   - **OpenCode (`hosts/opencode/`):** Preserves `package.json`, `index.js`, and `.opencode/plugins/stackpowers.js` (`unverified-live` status explicitly noted because `opencode-cli.exe` is absent locally).
3. **Integrity & Metadata Outputs:**
   - `SHA256SUMS.txt`: Deterministic SHA-256 checksums for generated bundle files.
   - `release-manifest.json`: Version (`0.1.0`), git revision, artifact paths, and honest per-host validation statuses (`claude`/`agy`/`codex` `live-tested`, `opencode` `unverified-live`, `cursor` `unsupported`).

## Strict Validation & Pre-Release Gates

Before publishing or tagging a release:
1. Run `node bin/sp.mjs validate --strict --json` -> must exit `0` (`valid: true`, `errors: []`, `warnings: []`).
   - Enforces strictly 2-key `SKILL.md` frontmatter (`name`, `description`), zero `FORBIDDEN_ROOT_RULE_FILE`, zero `E22_TRIGGER_OVERLAP`, zero `E23_BROKEN_MD_LINK`, complete [UPSTREAM.md](../UPSTREAM.md) provenance (40-char SHAs, MIT notices, no `TBD`/`TODO`), and full `registry/capabilities.json` coverage.
2. Run `node bin/sp.mjs eval run --tier all --json` and `node bin/sp.mjs eval baseline --json` -> all 32 `E01`–`E32` scenarios pass (`failed === 0`) with literal `"unavailable"` for unmeasured telemetry (`evals/README.md`, [eval-result.schema.json](../schemas/eval-result.schema.json)).
3. Run the release packager (`tools/package-release.mjs --out <dir> --json`), verify `unified/` with `sp validate --root <bundleDir> --strict --json`, and validate `hosts/claude` and `hosts/agy` with native `claude` and `agy` strict validators.

## Link Safety in Packaged Bundles

Because `unified/` excludes `tests/` and `fixtures/`, markdown files inside `skills/`, `playbooks/`, `principles/`, `lenses/`, `roles/`, `docs/`, `README.md`, `UPSTREAM.md`, and `CHANGELOG.md` must cite `tests/` or `fixtures/` paths in inline code backticks rather than relative markdown links (`E23_BROKEN_MD_LINK`).

## Related Documentation

- [Architecture](architecture.md)
- [CLI Reference](cli-reference.md)
- [Host Compatibility](host-compatibility.md)
- [Release Notes Template](../templates/release-notes.md)
- [CHANGELOG](../CHANGELOG.md)
