# Release and Packaging

Stackpowers packages both a self-validated cross-host unified bundle and clean per-host bundles using pure Node.js (`>=20`) ESM without external packaging dependencies.

## Release Packager (`tools/package-release.mjs`)

Invoke the release packager via:

```bash
node tools/package-release.mjs --out <dir> [--root <dir>] [--version <ver>] [--host <all|unified|claude|agy|codex|opencode>] [--verify-hosts] [--json] [--help]
```

### Generated Artifacts

1. **Unified Bundle (`<out>/unified/`):**
   - Contains the complete distributable plugin (`LICENSE`, `UPSTREAM.md`, `README.md`, `CHANGELOG.md`, `package.json`, `plugin.json`, `hooks.json`, `.claude-plugin/`, `.codex-plugin/`, `.agents/`, `.opencode/`, `index.js`, `hooks/`, `rules/`, `skills/`, `playbooks/`, `principles/`, `lenses/`, `roles/`, `adapters/`, `integrations/`, `docs/`, `registry/`, `schemas/`, `templates/`, `bin/`, `tools/`, `assets/`, `evals/`, and `fixtures/`), excluding `.git/`, `.stackpowers/`, `dist/`, `node_modules/`, and `tests/`.
   - Because `evals/` and `fixtures/` are bundled, `node <unified>/bin/sp.mjs eval list|run|baseline --json` works standalone.
   - Self-validated via `node bin/sp.mjs validate --root <bundleDir> --strict --json` (`0` errors, `0` warnings).
2. **Clean Per-Host Bundles (`<out>/hosts/{claude,agy,codex,opencode}/`):**
   - Lean host-specific bundles omitting `evals/`, `fixtures/`, foreign-host manifests/hooks, and foreign `adapters/<other>/` guides (retaining `adapters/MATRIX.md` + the matching `adapters/<host>/` directory and filtering staged `registry/capabilities.json` accordingly). Invoking `sp eval` inside a lean `hosts/*` bundle returns `exit 2` (`BLOCKED`).
   - **Claude (`hosts/claude/`):** Retains `package.json` (`"type": "module"` without OpenCode's `"main"` field) while excluding `.claude-plugin/marketplace.json` and Antigravity, Codex, and OpenCode files (`plugin.json`, `hooks.json`, `rules/`, `.codex-plugin/`, `.agents/`, `.opencode/`, `index.js`), passing both `sp validate --strict` and `claude plugin validate --profile directory --strict --json` with `0` errors and `0` warnings.
   - **Antigravity (`hosts/agy/`):** Excludes co-hosted Claude `hooks/hooks.json` (while preserving `hooks/session-start.mjs` invoked by root `hooks.json`), `.claude-plugin/`, `.codex-plugin/`, `.agents/`, `.opencode/`, `index.js`, and OpenCode's `"main"` field in `package.json`, passing both `sp validate --strict` and `agy plugin validate --strict --json` with `0` errors and `0` warnings.
   - **Codex (`hosts/codex/`):** Preserves `.codex-plugin/plugin.json` (`"hooks": {}`, `"skills": "./skills/"`) and `.agents/plugins/marketplace.json` without Claude/Antigravity/OpenCode manifests or OpenCode's `"main"` field in `package.json`, passing `sp validate --strict` with `0` errors and `0` warnings.
   - **OpenCode (`hosts/opencode/`):** Preserves `package.json` (including `"main"`), `index.js`, and `.opencode/plugins/stackpowers.js` (`unverified-live` status explicitly noted because `opencode-cli.exe` is absent locally), passing `sp validate --strict` with `0` errors and `0` warnings.
3. **Integrity & Metadata Outputs:**
   - `SHA256SUMS.txt`: Deterministic SHA-256 checksums for generated bundle files.
   - `release-manifest.json`: Version (`0.1.0`), git revision, artifact paths, and honest per-host validation statuses (`claude` `manifest-and-hook-validated`, `agy`/`codex` `live-tested`, `opencode` `unverified-live`, `cursor` `unsupported`).

## Strict Validation & Pre-Release Gates

Before publishing or tagging a release:
1. Run `node bin/sp.mjs validate --strict --json` -> must exit `0` (`valid: true`, `errors: []`, `warnings: []`).
   - Enforces strictly 2-key `SKILL.md` frontmatter (`name`, `description`), zero `FORBIDDEN_ROOT_RULE_FILE`, zero `E22_TRIGGER_OVERLAP`, zero `E23_BROKEN_MD_LINK` across all bundle markdown files, complete [UPSTREAM.md](../UPSTREAM.md) provenance (40-char SHAs, MIT notices, no `TBD`/`TODO`), and full `registry/capabilities.json` coverage.
2. Run `node bin/sp.mjs eval run --tier all --json` and `node bin/sp.mjs eval baseline --json` -> all 32 `E01`–`E32` scenarios pass (`failed === 0`) with literal `"unavailable"` for unmeasured telemetry (`evals/README.md`, [eval-result.schema.json](../schemas/eval-result.schema.json)).
3. Run the release packager (`tools/package-release.mjs --out <dir> --verify-hosts --json`), verify `unified/` and every `hosts/*` bundle with `sp validate --root <bundleDir> --strict --json`, and validate `hosts/claude` and `hosts/agy` with native `claude` and `agy` strict validators.

## Link Safety in Packaged Bundles

`sp validate` scans all `.md` files present in a bundle for broken relative markdown links (`E23_BROKEN_MD_LINK`). Because `unified/` excludes `tests/` and lean per-host bundles (`hosts/*`) additionally exclude `evals/`, `fixtures/`, foreign-host manifests/hooks, foreign `adapters/<other>/` directories, and `.claude-plugin/marketplace.json` (in `hosts/claude/`), shared markdown files (`README.md`, `UPSTREAM.md`, `CHANGELOG.md`, `docs/*.md`, `adapters/MATRIX.md`, `skills/`, `playbooks/`, `principles/`, `lenses/`, `roles/`) must cite those excluded or host-specific paths in inline code backticks rather than relative markdown links.

## Related Documentation

- [Architecture](architecture.md)
- [CLI Reference](cli-reference.md)
- [Host Compatibility](host-compatibility.md)
- [Release Notes Template](../templates/release-notes.md)
- [CHANGELOG](../CHANGELOG.md)
