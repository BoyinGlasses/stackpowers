# Figure It Out Playbook

Tackle open-ended brownfield reverse-engineering and cross-cutting migrations by
inventorying live callers/state, pinning behavior with characterization tests, advancing
in `keep-or-revert` slices, and deleting legacy shims (`E30`).

## Applicability & Roles (`E01`, `E13`, `E16`, `E29`)
- **Apply (`engineered`+):** Ambiguous brownfield rescues, undocumented subsystems, or
  multi-stage cutovers. **Skip:** standard `direct` or single-slice `verified` work
  ([Laziness Protocol](../principles/laziness-protocol.md)).
- **Roles:** [Architect](../roles/architect.md) authors the phase table/baseline;
  [Worker/Owner](../roles/worker-owner.md) executes one slice at a time;
  [Verifier](../roles/verifier.md) measures each slice. Never expand `contract.intent` or
  cross One-Way Doors without sign-off ([reversible-autonomy.md](../principles/reversible-autonomy.md)).

## 5-Stage Brownfield Migration Loop
1. **Inventory & Baseline (`T0`, `E18`, `E21`):** Run `sp context recall --git`,
   `sp scope review`, and `git grep` to map callers, schemas, and flags; record a `T0`
   baseline (`sp verify run`).
2. **Characterize & Plan:** Lock current observable behavior (including quirks) with `T0`
   characterization tests and publish a Phase Table (`Phase | Hypothesis | Blast | Check | Keep/Revert`).
   Stop at `plan` if `contract.endpoint === "plan"`.
3. **Spike & Expand:** Falsify the riskiest assumption via [Architecture Spike](architecture-spike.md).
   Add the new path behind one clean boundary and prove dual-read parity (`sp verify run` +
   `sp verify fault-probe`).
4. **Migrate in `keep-or-revert` Slices:** Move one vertical caller slice at a time
   ([execute-work](../skills/execute-work/SKILL.md)); keep only when parity passes, revert
   cleanly on falsification (`E03`).
5. **Delete Legacy Shims (`E30`):** Confirm 0 live callers via [Blast Radius](blast-radius.md),
   delete obsolete shims/flags ([migrate-and-delete.md](../principles/migrate-and-delete.md))
   and scratch notes, and verify fresh on `HEAD` (`E07`).

## Strategy Selector: Big-Bang vs Strangler vs Expand-Contract
| Dimension | Big-Bang | Strangler Fig | Expand-Contract |
|---|---|---|---|
| **Fit** | Small stateless module (`<=3` callers) | Legacy subsystem behind clear seam | Live DB/JSON/wire schema change |
| **Rollback** | Single `git revert` | Flip boundary route back | Instant in Expand; One-Way Door in Contract |
| **Disqualifier** | Shared wire schema or `>5` callers | No clean intercept seam | Permanent Expand without Contract drop (`E30`) |

## Phased Migration Decision Table
| Migration Signal | Phase Action | Keep Criterion | Revert / Escalate |
|---|---|---|---|
| Unknown invariant / runtime | Baseline + throwaway spike | Falsifiable probe passes on `T0` | Drop approach; replan (`E03`) |
| Unpinned legacy behavior | Add characterization tests first | Existing quirk suite passes on baseline | Pause refactor until pinned |
| Dual-path cutover | Additive slice behind boundary | Old & new parity + zero regression | Revert slice; keep old path |
| Shim still has callers | Trace refs (`blast-radius`) | Zero callers left outside tests | Keep shim; migrate callers first |
| Clean cutover verified | Delete shim + scratch plan (`E30`) | Fresh `HEAD` receipt `PASS` (`E07`) | Stop if merge approval absent (`E13`) |
| One-Way Door / schema drop | Pause before destructive step (`E13`) | Explicit human signoff recorded | Halt at `plan` endpoint |

## Rollback Checklist & `<Good>` vs `<Bad>`
- **Checklist:** Characterization lock, backward readability, idempotent re-runs
  ([idempotent-operations.md](../principles/idempotent-operations.md)), dry-run rollback
  command, One-Way Door pause (`E13`), and scheduled shim deletion (`E30`).
- **`<Good>`:** P0 char tests (14 fixtures) -> P1 dual-read `v2`+`v1` + `fault-probe` ->
  P2 migrate 6 callers in 2 slices -> P3 grep 0 refs & delete `v1` shim (`E30`).
- **`<Bad>`:** Rewrite parser + 18 callers + drop schema in one PR while leaving a zombie
  `@deprecated loadConfigV1()` shim.

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Just rewrite it cleanly now" | Unpinned quirks cause silent regressions | Require P0 characterization tests first |
| "Keep `@deprecated` shim" | Agents replicate legacy shims (`E30`) | Grep callers -> migrate -> delete in P3 |
| "Parity check is overkill" | Subtle ordering/null diffs fail at cutover | Run dual-read parity on real fixtures |
| "Improvise rollback later" | Untested rollbacks break in incidents (`E13`) | Dry-run rollback command before cutover |
| "One more tweak on same plan" | Repeating falsified plans burns budget (`E03`) | Revert after 2 same-premise fails; re-spike |

## Exit Criteria & Canonical References
- Measured baseline, phase ledger, zero zombie shims (`E30`), deferred out-of-scope items
  in [deferred-work.md](../templates/deferred-work.md) (`E25`), fresh receipt
  ([evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)) on `HEAD` (`E07`).
- [Compare Solutions](compare-solutions.md), [Redesign From First Principles](../principles/redesign-from-first-principles.md),
  [design-architecture](../skills/design-architecture/SKILL.md), [design-verification](../skills/design-verification/SKILL.md)
