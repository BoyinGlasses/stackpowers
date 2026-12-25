# Figure It Out Playbook

Tackle open-ended, cross-cutting, or unfamiliar migrations that do not fit a canned recipe by producing an auditable phase table and measured baseline first, then advancing in small scientific `keep-or-revert` steps.

## Applicability & Skip Rules
- **When:** Large or ambiguous `engineered` / `product-engineering` migrations, unfamiliar subsystem rescues, or multi-stage changes where upfront full-spec certainty does not exist.
- **Minimum Rigor:** `engineered`.
- **Skip when:** Standard `direct` or single-slice `verified` work already fits a known route (`E01`, [Laziness Protocol](../principles/laziness-protocol.md)).

## Roles & Authority
- **Primary Roles:** [Architect](../roles/architect.md) authors the phase table and baseline harness; [Worker/Owner](../roles/worker-owner.md) executes one bounded slice at a time; [Verifier](../roles/verifier.md) measures each slice.
- **Boundary Note (`E13`, `E16`, `E29`):** Never expand immutable `contract.intent`, never cross One-Way Doors without authorization ([reversible-autonomy.md](../principles/reversible-autonomy.md)), and delete temporary plan files once shipped.

## Conditional Steps
1. **Measure baseline before touching product code (`E18`, `E21`):** Build or run a deterministic `T0` baseline check (`sp verify run`, test count, error count, or perf baseline) so every subsequent step has an objective comparator.
2. **Publish an auditable Phase Table:** Break the unknown problem into small vertical phases (`Phase | Hypothesis | Blast Surface | Verification Command | Keep/Revert Criterion`). Stop at `plan` if `contract.endpoint === "plan"`.
3. **Falsify the riskiest unknown first:** Run a throwaway [Architecture Spike](architecture-spike.md) on the highest-uncertainty assumption before investing in downstream phases.
4. **Execute scientific `keep-or-revert` slices (`execute-work`):** Apply one phase slice at a time (`skills/execute-work/SKILL.md`), verify immediately via `sp verify run`
  / `sp verify fault-probe`, **keep** only when invariants hold and metrics improve, and **revert** cleanly on falsification (`E03`).
5. **Migrate and delete shims (`E30`):** When a migration phase finishes within authorized scope, remove obsolete shims ([migrate-and-delete.md](../principles/migrate-and-delete.md)) and clean up temporary planning scratch notes.

## Scope & Non-Duplication Boundaries
- Architecture & decomposition guidance lives in `design-architecture` (`skills/design-architecture/SKILL.md`).
- Log out-of-scope discoveries to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`).

## Phased Migration Decision Table
| Migration Signal | Phase Action | Keep Criterion | Revert / Escalate |
|---|---|---|---|
| Unknown invariant / runtime | Baseline + throwaway spike | Falsifiable probe passes on `T0` | Drop approach; replan (`E03`) |
| Dual-path cutover | Additive slice behind boundary | Old & new parity + zero regression | Revert slice; keep old path |
| Shim still has callers | Trace refs (`blast-radius`) | Zero callers left outside tests | Keep shim; migrate callers first |
| Clean cutover verified | Delete shim + scratch plan (`E30`) | Fresh `HEAD` receipt `PASS` (`E07`) | Stop if `allow_merge:false` (`E13`) |
| One-Way Door / schema drop | Pause before mutation (`E13`) | Explicit human signoff | Halt at `plan` endpoint |

## Exit Criteria & Evidence
- Measured baseline + completed phase ledger showing kept/reverted outcomes and a fresh 14-field Evidence Receipt (`sp gate evaluate`, `E07`) on `HEAD`.
- **Stop:** Terminate at authorized `contract.endpoint`.

## Canonical References
- [Architecture Spike](architecture-spike.md), [Compare Solutions](compare-solutions.md)
- [Redesign From First Principles](../principles/redesign-from-first-principles.md), [Migrate and Delete](../principles/migrate-and-delete.md), [Reversible Autonomy](../principles/reversible-autonomy.md)
- [Architect Role](../roles/architect.md), [Worker/Owner Role](../roles/worker-owner.md), [Verifier Role](../roles/verifier.md)
- Canonical skills: `design-architecture` (`skills/design-architecture/SKILL.md`), `execute-work` (`skills/execute-work/SKILL.md`), `design-verification` (`skills/design-verification/SKILL.md`)
