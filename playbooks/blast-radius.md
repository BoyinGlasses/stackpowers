# Blast Radius Playbook

Map downstream callers, shared contracts, auth/hook boundaries, packaging manifests,
and cross-platform/trunk drift impacted by a change, then select targeted regression
proof (`E20`, `E24`).

## Applicability & Skip Rules
- **When:** Edits touch shared modules, exported APIs, data/config schemas, hooks or
  access-control boundaries (`E20`), structural refactors (`E17`), manifests/entrypoints,
  or concurrent/rebased branches (`E32`).
- **Minimum Rigor:** `verified` (scales to `engineered` when trust boundaries, schemas,
  or multi-module contracts change).
- **Skip when:** Private, self-contained edits with zero shared callers, zero manifest
  changes, and no external contract impact (`E01`).

## Roles & Authority
- **Primary Roles:** [Reviewer](../roles/reviewer.md) and [Verifier](../roles/verifier.md)
  (or [Worker/Owner](../roles/worker-owner.md) when executing pre-review impact mapping).
- **Execution Split (`E21`):** Run deterministic `T0` scope, git-history, and caller scans
  before semantic risk analysis.
- **Boundary Note:** Role labels do not grant write or merge authority; in read-only routes
  (`E15`), emit findings without editing product files.

## 5-Axis Impact Map
Inspect every touched symbol and file across all five axes before choosing checks:

| Axis | What Can Break | Primary Concrete Check |
|---|---|---|
| **1. Callers & Exports** | Direct/transitive callers, barrel re-exports, dynamic imports, signatures | Symbol/caller grep + type/consumer tests |
| **2. Data & Schema Contracts** | Wire JSON/IPC payloads, DB columns, config defaults ([contract.schema.json](../schemas/contract.schema.json)) | Schema validation + fixture round-trip |
| **3. Hooks & Auth Boundaries** | RBAC/tenant isolation, `PreToolUse`/git hooks, error leaks (`E20`, [Security Lens](../lenses/security.md)) | Negative-control & `--unauthorized-probe` |
| **4. Build, Packaging & Manifests** | `package.json` `files`/exports, plugin manifests, CLI tables, registry pins | `sp validate --strict --json` + pack tests |
| **5. Cross-Platform & Trunk Drift** | Windows `\` vs POSIX `/` paths, CRLF/shell parity, ordering, trunk rebase (`E27`, `E32`) | OS path/runtime test + `sp verify check-drift` |

## `T0` Discovery Commands
Execute deterministic discovery first (`E21`) instead of guessing from a diff hunk:
```sh
# 1. Diff scope, touched paths, and contract boundary check
sp scope review --contract .stackpowers/contract.json --repo . --json

# 2. Recent git history and prior fault context for a modified symbol
sp context recall --git --symbol <exportedSymbol> --repo . --json

# 3. Structural hygiene, dead-export, and diff-only drift audit
sp garden audit --diff-only --repo . --json

# 4. Caller & re-export audit across source, manifests, schemas, and tests
git grep -n "<exportedSymbol>" -- .
```
When IDE/LSP symbol tools are absent, rely on `git grep`/`rg` plus compiler and test runs,
and explicitly flag any unverified dynamic dispatch or string-keyed reflection.

## Conditional Steps
1. **Name 1–2 Core Safety Invariants & Run `T0` Scan:**
   State the non-negotiable invariants at stake (e.g., tenant isolation, backward-compatible
   CLI JSON, zero broken shipped links), then run the `T0` Discovery Commands above.
2. **Audit All 5 Impact Axes (`E20`, `E27`, `E32`):**
   Map every affected consumer, wire/config contract, hook/auth boundary, manifest entry,
   and cross-platform or trunk interaction.
3. **Select Risk-Tier Checks & Climb the 5-Rung Evidence Ladder (`>= Rung 4`):**
   - *Rung 1 (Prose guess)* -> *Rung 2 (Static grep/read)* -> *Rung 3 (Type/schema check)*
   - ***Rung 4 (Executed `T0` consumer/negative-control test — minimum required gate)***
   - *Rung 5 (End-to-end real-product replay + `sp verify fault-probe`)*
   - Apply [Security Lens](../lenses/security.md) and `--unauthorized-probe` whenever auth,
     permissions, hooks, or tenant isolation is touched.
   - Reuse an upstream receipt only when proof scope, verifier revision, and `HEAD` match
     (`sp verify check-drift`, `E07`, `E24`).
4. **Emit Isolated Verdict (`E12`, `E25`):**
   Record findings under `## Regression & Blast Radius` per
   [Regression & Blast Radius Lens](../lenses/regression-blast-radius.md) (and `## Security`
   when applicable), separating `blocker`, `suggestion`, and `deferred`.

## Risk-Tier Regression Matrix (`E20`, `E24`)
| Risk Tier | Trigger Signals | Required Regression Proof | Receipt Reuse Policy (`E24`) |
|---|---|---|---|
| **Tier 0: Local Private** | Unexported helper, 1 file, no schema/hook/manifest touch | Targeted unit test (`Rung 4`) | Reuse disjoint suite receipts |
| **Tier 1: Internal Shared** | Shared module with `>=2` callers or barrel re-export | Direct + transitive caller suite + `sp scope review` | Re-run impacted callers; reuse untouched |
| **Tier 2: Public / Schema / Manifest** | Exported API, CLI JSON, schema, registry, or manifest | Schema/contract tests + `sp validate --strict --json` | Fresh receipt required (`E27`) |
| **Tier 3: Auth / Hook / OS / Trunk** | Trust guard, hook, OS path/shell, concurrency, or rebase | `Rung 5` replay + `--unauthorized-probe` + `check-drift` | Zero reuse; fresh proof (`E07`, `E32`) |

## Assessment Examples: `<Good>` vs `<Bad>`

### `<Good>` Evidence-Backed Blast-Radius Assessment
```markdown
## Regression & Blast Radius
- Invariants: (1) `validateManifest()` rejects missing links on POSIX & Windows;
  (2) `sp validate --json` keeps `valid`/`errors[]` backward-compatible.
- T0 Scan: `sp scope review`, `sp context recall --git --symbol validateManifest`,
  `sp garden audit --diff-only`, `git grep -n "validateManifest"`.
- 5-Axis Map:
  1. Callers: 3 direct (`bin/sp.mjs:88`, `tools/validate.mjs:14`, `tools/lib/ci-gate.mjs:41`);
     barrel re-export at `tools/lib/manifest-validator.mjs:3`.
  2. Data/Schema: adds optional `warnings[]`; existing keys unchanged.
  3. Hooks/Auth: untouched.
  4. Build/Manifests: `registry/capabilities.json` verified via `sp validate --strict --json`.
  5. Cross-Platform: `\` -> `/` path fixture passes on Windows & POSIX.
- Proof (Rung 4): `node --test tests/m1-manifest.test.mjs` PASS (exit 0);
  negative control fails when a broken link is injected.
- Deferred (E25): `tools/lib/legacy-pack.mjs:62` ad-hoc path split -> `.stackpowers/deferred-work.md`.
- Verdict: PASS
```

### `<Bad>` Prose-Guess Assessment
```markdown
## Regression & Blast Radius
- Looks safe: only refactored `manifest-validator.mjs` helper internals.
- CI passed yesterday before rebase, so skipping `sp validate` and caller tests.
- Verdict: PASS
```
Why `<Bad>` fails: stops at Rung 1 (prose guess), misses barrel callers and Windows path
edge cases, recycles a stale pre-rebase receipt (`E07`, `E32`), and skips `T0` proof.

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Only internal helper changed" | Barrel exports and transitive callers still break | Run `git grep -n "<symbol>"` across repo |
| "Types compile, so safe" | Types miss JSON wire drift, hooks, and OS paths (`Rung 3`) | Require `>= Rung 4` executed `T0` consumer test |
| "Green before rebase = green" | Trunk drift invalidates prior receipts (`E32`) | Run `sp verify check-drift` and re-test `HEAD` |
| "Auth guard looks right" | Missing deny paths fail open silently (`E20`) | Run `sp verify fault-probe --unauthorized-probe` |
| "Fix fragile caller I saw" | Unrequested cleanup expands diff (`E25`, `E29`) | Log caller to `.stackpowers/deferred-work.md` |

## Scope & Non-Duplication Boundaries
- Canonical method lives in [review-work](../skills/review-work/SKILL.md) and
  [design-verification](../skills/design-verification/SKILL.md); lens rules live in
  [Regression & Blast Radius Lens](../lenses/regression-blast-radius.md).
- Log unrelated fragile callers to `.stackpowers/deferred-work.md`
  ([deferred-work.md](../templates/deferred-work.md), `E25`) instead of expanding the diff.
- Reading this playbook or referenced lenses never authorizes unrequested refactors (`E29`).

## Exit Criteria & Evidence
- All 5 impact axes are mapped with exact `file:line` references and verified by current
  `T0` evidence (`>= Rung 4`, `E07`) or flagged as `blocker`.
- Pre-existing unrelated risks are logged to `.stackpowers/deferred-work.md` (or inline on
  read-only routes `E15`).
- **Stop:** Return `PASS | FAIL | INCONCLUSIVE | BLOCKED` to the invoking route.

## Canonical References
- [Regression & Blast Radius Lens](../lenses/regression-blast-radius.md), [Security Lens](../lenses/security.md)
- [Verifiable Units](../principles/verifiable-units.md), [Cross-Cutting Policies](../principles/policies.md)
- [Reviewer Role](../roles/reviewer.md), [Verifier Role](../roles/verifier.md)
- [Deferred Work Template](../templates/deferred-work.md), [Evidence Receipt Schema](../schemas/evidence-receipt.schema.json)
- Skills & tools: [review-work](../skills/review-work/SKILL.md), [design-verification](../skills/design-verification/SKILL.md), `sp scope review` (`tools/lib/scope-diff.mjs`)
