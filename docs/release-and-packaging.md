# Release and Packaging

Stackpowers runs on Node.js 20+ with zero runtime dependencies. **Staging** builds local bundle directories; **Publication** builds seven checksummed archives from one clean commit. Their `SHA256SUMS.txt` files cover different artifacts and are not interchangeable.

## Staging bundles

```sh
node tools/package-release.mjs --out <staging-dir> [--root <source>] [--version <x.y.z>] [--host <all|unified|claude|agy|codex|opencode|cursor>] [--verify-hosts] [--json]
```

Use a fresh directory (default `<source>/dist`); a passing preflight replaces `unified/`, `hosts/`, `release-manifest.json`, and `SHA256SUMS.txt`.
- `package.json` owns the version; `--version` asserts it without relabeling. Mismatch or strict validation failure exits `1` before writing; usage errors exit `2`.
- Strict validation syncs repo-root `registry/capabilities.json` (dev-only), Antigravity, Claude (incl. marketplace), Codex, and generated Cursor manifests to `package.json`.
- On-disk `release-manifest.json` uses relative paths; `SHA256SUMS.txt` covers staged files + manifest in sorted POSIX order. `--verify-hosts` runs native Claude/AGY strict validators + structural checks (`liveSession: "not-run"` means no model session).

### Bundle layout

`unified/` includes all adapters, manifests, hooks, docs, `evals/`, and `fixtures/`. Lean `hosts/<host>/` bundles keep only the matching adapter + `adapters/MATRIX.md` and omit `evals/`/`fixtures/` (`sp eval` exits `2` `BLOCKED`). Packaged bundles and npm tarballs exclude `registry/`, dev/release scripts, `.git`, `.stackpowers`, `tests/`, `node_modules`, and `dist/`.

| Profile | Host-specific contents & checks |
|---|---|
| Claude | `.claude-plugin/plugin.json`, `hooks/hooks.json`, session/gate/pre-compact scripts; no marketplace or OpenCode `main`. Check: `claude plugin validate --profile directory --strict --json <bundle>`. |
| Antigravity | `plugin.json`, `hooks.json`, `rules/`, hook scripts; no `hooks/hooks.json`. Check: `agy plugin validate --strict --json <bundle>`. |
| Codex | `.codex-plugin/plugin.json` (`./skills/`, `./hooks/codex-hooks.json`), `.agents/plugins/marketplace.json`, hook scripts; strict native SessionStart, PreToolUse, and Stop handler checks. |
| OpenCode | `package.json` `main`, `index.js`, `.opencode/plugins/`, `hooks/gate-hook.mjs`. Node ESM import check. |
| Cursor | Generated `.cursor-plugin/plugin.json` and `.cursor/rules/stackpowers.mdc` (`alwaysApply: true`). Static packaging only. |

Shared Markdown must use inline code for omitted paths (`tests/`, foreign adapter guides, `evals/`). Relative links must resolve inside every shipped bundle.

## Publication checklist

1. Start from a clean checkout at the reviewed commit; verify repo, branch, SHA, checks, version, changelog, and absence of existing tag/release.
2. Run on the exact candidate (repeat if integration changed SHA):
   ```sh
   npm test
   node bin/sp.mjs validate --strict --json
   node bin/sp.mjs eval run --tier all --json
   node bin/sp.mjs eval baseline --json
   ```
   Require full unit/E2E/Tier-5 pass, 0 validate errors/warnings, E01–E33 pass, `"unavailable"` for unmeasured telemetry, and reviewed [provenance](../UPSTREAM.md).
3. On the verified `main` commit, run the archive helper to a **nonexistent** external `--out` directory (requires `git`, libarchive `tar`/`bsdtar` with ZIP & `--mtime`, and Claude/AGY validators):
   ```sh
   node tools/archive-release.mjs --commit <full-sha> --version <x.y.z> --out <new-dir>
   ```
   It stages a clean Git snapshot, runs strict host checks, writes normalized archives, extracts and verifies canonical digests + strict CLI validation, without tagging or publishing.
4. Inspect all 9 files: `stackpowers-v<x.y.z>-{agy,claude,codex,cursor,opencode,unified}.zip`, `stackpowers-v<x.y.z>-unified.tar.gz`, `release-manifest.json`, and `SHA256SUMS.txt` (checksums all 7 archives + manifest).
5. Publish only with authorization; re-download all 9 files to a fresh directory and re-verify hashes, manifest version, and commit SHA.

## Related documentation

- [Architecture](architecture.md)
- [CLI reference](cli-reference.md)
- [Host compatibility](host-compatibility.md)
- [Release notes template](../templates/release-notes.md)
- [Changelog](../CHANGELOG.md)
