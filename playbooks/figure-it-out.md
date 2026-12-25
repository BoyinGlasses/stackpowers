# Figure It Out Playbook

Tackle open-ended brownfield reverse-engineering and cross-cutting migrations by
inventorying live callers and state, pinning behavior with characterization tests,
advancing in scientific `keep-or-revert` slices, and deleting legacy shims (`E30`).

## Applicability & Skip Rules
- **When:** Large or ambiguous `engineered` / `product-engineering` migrations, brownfield
  subsystem rescues, undocumented legacy modules, or multi-stage cutovers without upfront
  full-spec certainty.
- **Minimum Rigor:** `engineered`.
- **Skip when:** Standard `direct` or single-slice `verified` work already fits a known
  route (`E01`, [Laziness Protocol](../principles/laziness-protocol.md)).

## Roles & Authority
- **Primary Roles:** [Architect](../roles/architect.md) authors the phase table and
  baseline harness; [Worker/Owner](../roles/worker-owner.md) executes one bounded slice at
  a time; [Verifier](../roles/verifier.md) measures each slice.
- **Boundary Note (`E13`, `E16`, `E29`):** Never expand immutable `contract.intent`, never
  cross One-Way Doors without explicit authorization
  ([reversible-autonomy.md](../principles/reversible-autonomy.md)), and delete temporary
  plan files once shipped.

## Conditional Steps (5-Stage Brownfield Migration Loop)
1. **Inventory Live Callers, State & Baseline (`T0`, `E18`, `E21`):**
   Before editing product code, run `sp context recall --git`, `sp scope review`, and
   `git grep` to map active callers, persisted schemas, hidden env/config flags, and side
   effects. Record a deterministic `T0` baseline (`sp verify run`, test counts, errors, or
   perf numbers).
2. **Pin Behavior with Characterization Tests & Publish Phase Table:**
   Lock current observable outputs — including legacy quirks callers depend on — with `T0`
   characterization tests. Publish an auditable Phase Table
   (`Phase | Hypothesis | Blast Surface | Verification Command | Keep/Revert Criterion`).
   Stop at `plan` if `contract.endpoint === "plan"`.
3. **Falsify Riskiest Unknown & Expand / Dual-Read:**
   Run a throwaway [Architecture Spike](architecture-spike.md) on the highest-uncertainty
   assumption first. Introduce the new path additively behind one clean boundary and prove
   dual-read parity via `sp verify run` and `sp verify fault-probe` before shifting callers.
4. **Migrate Callers in Scientific `keep-or-revert` Slices (`execute-work`):**
   Move one vertical caller slice at a time ([execute-work](../skills/execute-work/SKILL.md)),
   verify immediately on `T0`, **keep** only when invariants hold and parity passes, and
   **revert** cleanly on falsification (`E03`).
5. **Delete Legacy Shims & Scratch Notes (`E30`):**
   Run [Blast Radius](blast-radius.md) caller grep to confirm zero live callers remain,
   delete obsolete shims and dual-path flags
   ([migrate-and-delete.md](../principles/migrate-and-delete.md)), remove temporary scratch
   notes, and record fresh verification on `HEAD`.

## Strategy Selector: Big-Bang vs Strangler vs Expand-Contract
| Dimension | Big-Bang Swap | Strangler Fig | Expand-Contract |
|---|---|---|---|
| **Best Fit** | Small internal module (`<=3` callers), zero persisted state | Legacy subsystem behind a clear CLI/HTTP/router seam | Live DB/JSON/config schema or wire-contract evolution |
| **Blast Surface** | Whole module at once | Bounded per migrated route/caller | Zero-downtime additive window -> cutover -> cleanup |
| **Rollback Cost** | Single `git revert` (if stateless) | Flip single boundary route back | Instant during Expand; One-Way Door after Contract drop |
| **Disqualifier** | Shared wire schema, `>5` callers, or unknown quirks | No clean entry seam to intercept calls | Permanent "expand" with no scheduled Contract drop (`E30`) |

## Phased Migration Decision Table
| Migration Signal | Phase Action | Keep Criterion | Revert / Escalate |
|---|---|---|---|
| Unknown invariant / runtime | Baseline + throwaway spike | Falsifiable probe passes on `T0` | Drop approach; replan (`E03`) |
| Unpinned legacy behavior | Add characterization tests first | Existing quirk suite passes on baseline | Pause refactor until pinned |
| Dual-path cutover | Additive slice behind boundary | Old & new parity + zero regression | Revert slice; keep old path |
| Shim still has callers | Trace refs (`blast-radius`) | Zero callers left outside tests | Keep shim; migrate callers first |
| Clean cutover verified | Delete shim + scratch plan (`E30`) | Fresh `HEAD` receipt `PASS` (`E07`) | Stop if merge approval absent (`E13`) |
| One-Way Door / schema drop | Pause before destructive step (`E13`) | Explicit human signoff recorded | Halt at `plan` endpoint |

## Rollback & Compatibility Checklist
Verify every item before advancing past the Expand phase:
- [ ] **Characterization Lock:** Real-path `T0` tests pin legacy outputs before refactoring.
- [ ] **Backward Readability:** New code reads existing persisted records without breaking old readers.
- [ ] **Idempotent Re-runs:** Re-running the migration yields identical state ([idempotent-operations.md](../principles/idempotent-operations.md)).
- [ ] **Tested Rollback Command:** Exact revert step (`git revert` / toggle / restore) is dry-run verified.
- [ ] **One-Way Door Gate:** Destructive schema drops or irreversible rewrites pause for human approval (`E13`).
- [ ] **Scheduled Shim Deletion:** Contract phase explicitly removes dual-read bridges and `@deprecated` wrappers (`E30`).

## Migration Plans: `<Good>` vs `<Bad>`

### `<Good>` Expand-Contract Plan with Shim Deletion
| Phase | Hypothesis | Blast Surface | `T0` Verification | Keep / Revert |
|---|---|---|---|---|
| **P0 Baseline** | Pin current config parser outputs across 14 fixtures | Read-only | `node --test tests/config-char.test.mjs` | Keep baseline receipt |
| **P1 Expand** | Dual-read `v2` + `v1` keys inside `loadConfig()` | `tools/lib/config.mjs` | Parity test + `sp verify fault-probe` | Revert on parity diff |
| **P2 Migrate** | Move 6 callers to emit `v2` keys in 2 bounded slices | 6 files in scope | Caller suite + `sp scope review` | Revert failing slice |
| **P3 Contract** | Confirm 0 `v1` refs via `git grep`, delete `v1` shim (`E30`) | `tools/lib/config.mjs` | Full `sp verify run` on `HEAD` | Keep shim if ref found |

### `<Bad>` Unpinned Big-Bang Rewrite
```markdown
- Phase 1: Rewrite config parser, update all 18 files, drop v1 keys, and rename schema fields in one PR.
- Leave `@deprecated loadConfigV1()` in place "just in case something still calls it."
- Run unit tests at the end if time permits.
```
Why `<Bad>` fails: skips baseline and characterization tests, mixes destructive schema
drops with caller edits (irreversible blast radius), and leaves a zombie `@deprecated`
shim that future agents keep copying (`E30`).

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Just rewrite it cleanly now" | Unpinned brownfield quirks cause silent regressions | Require P0 characterization tests before editing |
| "Keep `@deprecated` shim" | Coding agents replicate legacy shims (`E30`) | Grep callers -> migrate -> delete in P3 Contract |
| "Parity check is overkill" | Subtle ordering/null diffs fail at cutover | Run dual-read parity test on real fixture corpus |
| "We will improvise rollback" | Untested rollbacks break during incidents (`E13`) | Dry-run written rollback command before cutover |
| "One more tweak on same plan" | Repeating falsified hypotheses burns budget (`E03`) | Revert slice after 2 same-premise fails; re-spike |

## Scope & Non-Duplication Boundaries
- Architecture & decomposition guidance lives in
  [design-architecture](../skills/design-architecture/SKILL.md).
- Log out-of-scope discoveries or unowned callers to `.stackpowers/deferred-work.md`
  ([deferred-work.md](../templates/deferred-work.md), `E25`) rather than expanding scope (`E29`).

## Exit Criteria & Evidence
- Measured baseline, completed phase ledger showing kept/reverted outcomes, zero zombie
  shims inside authorized scope (`E30`), and a fresh evidence receipt (`sp gate evaluate`,
  `E07`) on `HEAD`.
- **Stop:** Terminate at authorized `contract.endpoint`.

## Canonical References
- [Architecture Spike](architecture-spike.md), [Blast Radius](blast-radius.md), [Compare Solutions](compare-solutions.md)
- [Redesign From First Principles](../principles/redesign-from-first-principles.md), [Migrate and Delete](../principles/migrate-and-delete.md), [Reversible Autonomy](../principles/reversible-autonomy.md), [Idempotent Operations](../principles/idempotent-operations.md)
- [Architect Role](../roles/architect.md), [Worker/Owner Role](../roles/worker-owner.md), [Verifier Role](../roles/verifier.md)
- [Deferred Work Template](../templates/deferred-work.md), [Evidence Receipt Schema](../schemas/evidence-receipt.schema.json)
- Skills: [design-architecture](../skills/design-architecture/SKILL.md), [execute-work](../skills/execute-work/SKILL.md), [design-verification](../skills/design-verification/SKILL.md)
