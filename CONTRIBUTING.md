# Contributing to Stackpowers

Stackpowers is a plugin-only, Node.js `>=20` ESM framework with zero external runtime dependencies and 9 core skills (`SKILL.md` frontmatter strictly `name` + `description`).

## Local Setup

No `npm install` is required. Requires Node.js `>=20` and Git.

## Verification Before Opening a PR

```sh
npm test
node bin/sp.mjs validate --strict --json
node bin/sp.mjs eval run --tier all --json
node bin/sp.mjs eval baseline --json
node tools/package-release.mjs --out /tmp/sp-stage --version <x.y.z> --verify-hosts --json
```

Keep tests strict: never weaken assertions, delete failing controls, or treat `INCONCLUSIVE`/`BLOCKED` as `PASS`. Record unavailable telemetry as literal `"unavailable"`.

## Conventions

- One focused change per commit using Conventional Commits (`feat`, `fix`, `test`, `docs`, `chore`, `ci`).
- Register every new `tools/lib/*.mjs` module in `registry/capabilities.json`.
- Keep all relative Markdown links valid inside both the repository and staged release bundles (`docs/release-and-packaging.md`).
- Run `node bin/sp.mjs eval ablate-prose --json` before enlarging skill/playbook prose.
