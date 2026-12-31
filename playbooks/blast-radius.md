# Blast Radius Playbook

Map downstream callers, shared contracts, auth/hook boundaries, manifests, and
cross-platform/trunk drift impacted by a change, then select targeted regression proof
(`E20`, `E24`).

## Applicability & Roles (`E01`, `E15`, `E21`)
- **Apply (`verified`+ / `engineered` on trust boundaries):** Shared modules, exported
  APIs, schemas, hooks/auth (`E20`), structural refactors (`E17`), manifests, or rebased
  branches (`E32`). **Skip:** private self-contained edits with 0 shared callers (`E01`).
- **Roles:** [Reviewer](../roles/reviewer.md)/[Verifier](../roles/verifier.md) (or
  [Worker/Owner](../roles/worker-owner.md) pre-review). Under read-only routes (`E15`),
  emit findings with zero edits.

## 5-Axis Impact Map
| Axis | What Can Break | Concrete Check |
|---|---|---|
| **1. Callers & Exports** | Direct/transitive callers, barrels, dynamic imports | `git grep` + consumer tests |
| **2. Data & Schemas** | Wire JSON/IPC, DB columns, defaults ([contract.schema.json](../schemas/contract.schema.json)) | Schema check + round-trip fixture |
| **3. Hooks & Auth** | RBAC/tenant isolation, `PreToolUse`/git hooks (`E20`, [Security Lens](../lenses/security.md)) | Negative control + `--unauthorized-probe` |
| **4. Packaging & Manifests** | `package.json`, plugin manifests, CLI tables, registry | `sp validate --strict --json` + pack test |
| **5. OS & Trunk Drift** | Windows `\` vs `/`, CRLF/shell, rebase drift (`E27`, `E32`) | OS path test + `sp verify check-drift` |

## `T0` Discovery & 5-Rung Evidence Ladder (`>= Rung 4`)
```sh
sp scope review --contract .stackpowers/contract.json --repo . --json
sp context recall --git --symbol <exportedSymbol> --repo . --json
sp garden audit --diff-only --repo . --json
git grep -n "<exportedSymbol>" -- .
```
1. State 1–2 non-negotiable invariants and run the `T0` scan above (flag any dynamic
   dispatch unverified by grep).
2. Map all 5 axes and climb the Evidence Ladder: *Rung 1 (prose guess)* -> *Rung 2 (grep)*
   -> *Rung 3 (types/schema)* -> ***Rung 4 (executed `T0` consumer/negative test — minimum)***
   -> *Rung 5 (real-product replay + `sp verify fault-probe`)*.
3. Reuse receipts only when proof scope, verifier revision, and `HEAD` match (`E07`, `E24`).
4. Emit `## Regression & Blast Radius` ([Regression & Blast Radius Lens](../lenses/regression-blast-radius.md),
   `E12`), deferring unrelated fragile callers to [deferred-work.md](../templates/deferred-work.md) (`E25`, `E29`).

## Risk-Tier Regression Matrix (`E20`, `E24`)
| Tier | Signals | Required Proof | Reuse Policy (`E24`) |
|---|---|---|---|
| **T0 Private** | Unexported helper, 1 file | Targeted unit test (`Rung 4`) | Reuse disjoint receipts |
| **T1 Internal Shared** | `>=2` callers / barrel | Direct + transitive suite + `sp scope review` | Re-run impacted callers |
| **T2 Public/Schema/Manifest** | Exported API, schema, registry | Contract tests + `sp validate --strict --json` | Fresh receipt (`E27`) |
| **T3 Auth/Hook/OS/Trunk** | Trust guard, hook, OS, rebase | `Rung 5` replay + `--unauthorized-probe` + `check-drift` | Zero reuse (`E07`, `E32`) |

## `<Good>` vs `<Bad>` Assessments
- **`<Good>`:** States invariants, runs all 4 `T0` scans, maps all 5 axes (3 callers +
  barrel, optional JSON key, `sp validate --strict`, Windows/POSIX path test), proves
  Rung 4 + negative control, defers unrelated caller (`E25`).
- **`<Bad>`:** "Only refactored internals, CI passed yesterday before rebase -> PASS"
  (Rung 1 guess, stale pre-rebase receipt `E07`/`E32`).

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Only internal helper changed" | Barrels and transitive callers still break | Run `git grep -n "<symbol>"` |
| "Types compile, so safe" | Types miss JSON drift, hooks, OS paths (`Rung 3`) | Require `>= Rung 4` executed `T0` test |
| "Green before rebase = green" | Trunk drift invalidates prior receipts (`E32`) | Run `sp verify check-drift` + re-test `HEAD` |
| "Auth guard looks right" | Missing deny paths fail open (`E20`) | Run `sp verify fault-probe --unauthorized-probe` |
| "Fix fragile caller I saw" | Unrequested cleanup expands diff (`E25`, `E29`) | Defer to `.stackpowers/deferred-work.md` |

## Exit Criteria & Canonical References
- All 5 axes mapped with `file:line`, verified at `>= Rung 4` (`E07`), unrelated debt
  deferred (`E25`). Return `PASS | FAIL | INCONCLUSIVE | BLOCKED`.
- [Verifiable Units](../principles/verifiable-units.md), [Policies](../principles/policies.md),
  [Evidence Receipt Schema](../schemas/evidence-receipt.schema.json),
  [review-work](../skills/review-work/SKILL.md), [design-verification](../skills/design-verification/SKILL.md),
  `tools/lib/scope/review.mjs`
