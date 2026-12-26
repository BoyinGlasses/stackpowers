# Release and Packaging

Stackpowers runs on Node.js 20+ with no runtime dependencies. **Staging** builds directories for installers and local tests. **Publication** builds seven downloadable archives from one verified commit. The two checksum files describe different bytes and are not interchangeable.

## Staging bundles

```sh
node tools/package-release.mjs --out <staging-dir> [--root <source>] [--version <x.y.z>] [--host <all|unified|claude|agy|codex|opencode|cursor>] [--verify-hosts] [--json]
```

Use a fresh directory. The default is `<source>/dist`. A successful preflight permits replacement of the packager's `unified/`, `hosts/`, `release-manifest.json` and `SHA256SUMS.txt` targets, including targets left by another host selection. Never point it at an existing release.

- `package.json` owns the version. `--version` asserts the expected value; it cannot relabel a bundle. A mismatch or failed strict source validation exits 1 **before** output is created or replaced. Usage errors exit 2. Fix the source manifests and retry; do not patch staged files.
- Strict validation compares the registry, Antigravity, Claude (including its marketplace entry), Codex and generated Cursor versions to each bundle's package. OpenCode uses `package.json` directly. The Codex marketplace points to the local plugin without its own version.
- The JSON CLI response includes absolute paths for local callers. The on-disk manifest uses paths relative to the output directory. It records the checkout revision when available, not proof of a clean build. Staging checksums cover every selected file plus the staging manifest, in sorted POSIX path order. They do not cover downloads.
- `--verify-hosts` runs the Claude and Antigravity native strict validators plus structural checks for the other hosts. The legacy `liveValidation` field records these validator results. `liveSession: "not-run"` means **no model session**. Historical transcripts do not qualify the current revision.

### Bundle layout

The unified bundle includes all host adapters, manifests, hooks, documentation, `evals/` and `fixtures/`. Run `node bin/sp.mjs eval list --json` inside it to check the standalone catalog. Lean host bundles retain the matching guide and `adapters/MATRIX.md` with a filtered registry. They omit test fixtures and evaluations, so `sp eval list`, `run` and `baseline` return `BLOCKED` (exit 2) there. All bundles exclude the source checkout's Git metadata, project state, tests, dependencies and prior builds.

| Profile | Host-specific contents and checks |
|---|---|
| Claude | `.claude-plugin/plugin.json`, `hooks/hooks.json`, session and gate scripts. No Claude marketplace or OpenCode main. Validate with `claude plugin validate --profile directory --strict --json <bundle>`. |
| Antigravity | `plugin.json`, `hooks.json`, rules, session and gate scripts. No Claude hook manifest. Validate with `agy plugin validate --strict --json <bundle>`. |
| Codex | `.codex-plugin/plugin.json` points to `./skills/` and `./hooks/codex-hooks.json`. Keep `.agents/plugins/marketplace.json`, `hooks/session-start.mjs`, and `hooks/gate-hook.mjs`. Strict checks require the native SessionStart, PreToolUse, and Stop handlers, not Claude's `hooks/hooks.json`. |
| OpenCode | Keep `package.json` main, `index.js`, the plugin under `.opencode/plugins/` and its gate script. Node ESM import only. |
| Cursor | Generate `.cursor-plugin/plugin.json` and `.cursor/rules/stackpowers.mdc` with `alwaysApply: true`. Static packaging only. |

Shared Markdown must use inline code for omitted paths such as `tests/`, host-specific guides or `evals/`. Relative links must resolve inside each shipped bundle.

## Publication checklist

1. Use a clean checkout at the reviewed commit. Verify the intended repository, branch, SHA, independent review, required checks, version, changelog, and absence of an existing tag or release. Do not use a prior staging directory as a release source.
2. Run the following on the exact candidate. Repeat against the landed commit if integration changed the SHA. Failures, blocked checks, stale receipts or missing mandatory proof stay unresolved.

```sh
npm test
node bin/sp.mjs validate --strict --json
node bin/sp.mjs eval run --tier all --json
node bin/sp.mjs eval baseline --json
```

`npm test` runs one test file at a time to bound peak memory from concurrent Git, CLI and archive fixtures. Use a Node test runner with `--test-concurrency` and glob support. File isolation, the unit, E2E and Tier 5 globs, and test timeouts are unchanged.

Require the full test suite (including Tier 5), strict validation with zero errors and warnings, all E01–E33 scenarios and their regression controls, and the measured guardrail baseline. Keep unmeasured telemetry `"unavailable"`. Review [provenance](../UPSTREAM.md), registry coverage, two-key skill frontmatter, trigger overlap and link safety before tagging.

3. On the verified release commit on `main`, run the maintainer helper. Supply its full 40-character SHA, the stable package version without `v` and a **nonexistent** directory outside the checkout under an existing parent. This requires Git, current libarchive tar with ZIP and `--mtime` support (`tar` on Windows/macOS, `bsdtar` on Linux), and the Claude and Antigravity plugin validators. Missing tools are blockers, not live passes.

```sh
node tools/archive-release.mjs --commit <full-sha> --version <x.y.z> --out <new-dir>
```

The helper stages a fresh Git snapshot, runs strict host checks, normalizes file order and timestamps, and writes the plugin contents at each archive root. It extracts each archive into a fresh directory, compares its canonical file digest with staging and runs the extracted CLI's strict validator. It neither tags nor publishes.

4. Inspect the nine output files: `stackpowers-v<x.y.z>-{agy,claude,codex,cursor,opencode,unified}.zip`, `stackpowers-v<x.y.z>-unified.tar.gz`, `release-manifest.json`, and `SHA256SUMS.txt`. The manifest binds each archive's SHA-256, profile, extracted file count and content digest to the source commit. The checksum file covers **all seven archives plus the manifest**, excluding itself.
5. Publish only with authorization and no pre-existing tag or release. Verify the public, non-prerelease URL and resolved tag commit. Re-download all nine files to a new directory, compare the checksum list to the local one, recompute each listed hash and recheck the manifest version and SHA. A local build alone is not a shipped release.

## Related documentation

- [Architecture](architecture.md)
- [CLI reference](cli-reference.md)
- [Host compatibility](host-compatibility.md)
- [Release notes template](../templates/release-notes.md)
- [Changelog](../CHANGELOG.md)
