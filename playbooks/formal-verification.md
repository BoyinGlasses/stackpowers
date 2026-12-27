# Formal Verification Playbook

Construct and calibrate bounded state, invariant, and access-control proofs for high-risk logic with `code_ref`
traceability and real-path runtime replay.

## Applicability & Roles (`E01`, `E10`, `E20`, `E31`)
- **Apply (`engineered`+):** State machines/DAGs, auth/RBAC escalation guards, locking/concurrency/idempotency,
  billing/quota conservation invariants.
- **Skip:** Routine CRUD, UI/layout, `direct` edits (`E01`), or read-only routes (`E15`).
- **Roles:** [Verifier](../roles/verifier.md) and [Architect](../roles/architect.md) own invariants and bounds; `T0`
  checkers execute proofs (`E21`). Missing external solver (`TLA+`/`Z3`/`Alloy`/`Lean 4`) or replay driver -> report
  `BLOCKED` /`INCONCLUSIVE`, never simulate in prose.

## Executable Statechart & Bounded Interleaving (`sp verify statechart-check`)
```sh
sp verify statechart-check --model <path> [--max-states 10000] [--bridge off|auto|tlc|lean] \
  [--mermaid <path>] [--emit-mermaid <out>] [--replay-driver <path>] [--require-replay] --json
```
`tools/lib/statechart-check.mjs` enforces:
- **Single-machine soundness:** Multi-initial BFS (`initials[]`), `REACHABLE_DEADLOCK` , `NONDETERMINISTIC_GUARD` ,
  `forbidden_transitions[]` , declarative `traces[]` , and Mermaid `PRESERVATION_VIOLATION` (`exit 2`) for hidden faults
  or `sorry` /`OMITTED` holes.
- **Bounded actor interleaving BFS (`variables`, `actors[]` , `invariants[]` ):** Safe recursive-descent predicates (no
  `eval` ), variable domains, optional `check_deadlock` , shortest `counterexample_trace[]` on `FAIL` (`exit 1`), and
  honest `INCONCLUSIVE` (`exit 2`, `truncated: true` , `E10_BOUNDED_TRUNCATED` ) at `max_states` .
- **Prover bridge (`--bridge off|auto|tlc|lean`):** Spawns `tlc` (`TLA2TOOLS_JAR` + `java` ) or `lean` (`shell: false`).
  Missing toolchains return `BLOCKED` (`E10_PROVER_UNAVAILABLE`, `exit 2` ) for explicit `tlc` /`lean` or raw specs;
  `auto` on JSON records `prover_bridge.status: "unavailable"` .

## Workflow Steps
1. **Fix invariants (`E01`):** Pin `contract.invariants[]` ([contract.schema.json](../schemas/contract.schema.json)).
2. **Model with `code_ref` (`E19`):** Capture states, guards, bounds ([Model the
  Domain](../principles/model-the-domain.md)), and `file:line` `code_ref` per transition.
3. **Run `T0` + external provers (`E21`):** Run `sp verify statechart-check` and any required external solver (`BLOCKED`
  if missing, `E10` ).
4. **Mutation calibrate (`E04`, `E19`):** Break one guard or add a forbidden edge and prove exit `1` (`FAIL`).
5. **Replay counterexamples (`E06`):** Pass `--replay-driver <path> --require-replay` (without `--dry-run` ); traces
  arrive via `SP_COUNTEREXAMPLES_JSON` ([Create Verifier](create-verifier.md)). Missing/omitted/failing replay exits `2`
  . **Warning:** omitting `--require-replay` or passing `--dry-run` returns `exit 0` with `runtime_replayed: false` even
  when `runtime_replay_required: true` .
6. **Emit receipt (`E07`):** Save [evidence-receipt.json](../templates/evidence-receipt.json) with bounds, replay
  status, and `HEAD` .

## `<Good>` vs `<Bad>` Models
- **`<Good>` Concurrent Mutex:** `variables` (`lock`, `seq` ), two `actors[]` (`idle <-> cs` with atomic
  `lock == "free"` guard), `invariants: ["!(a == \"cs\" && b == \"cs\")", "seq <= 2"]` , `max_states: 10000` , optional
  `tla_spec` + `--bridge tlc` . Splitting `check_free` /`enter_cs` yields a 4-step `counterexample_trace[]` .
- **`<Good>` Single Machine:** `initials` , `initial_context` , `states` , disjoint guarded `transitions` with
  `code_ref: "src/billing.mjs:44"` , `forbidden_transitions` , and `traces` .
- **`<Bad>`:** Happy-path chain with no `forbidden_transitions` , overlapping unguarded edges, `sorry` /`PROOF OMITTED`
  hidden from Mermaid, or `--dry-run` claiming `PASS` while `runtime_replayed: false` .

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Z3/TLA+ isn't installed; verified by hand" | Mental simulation misses interleavings (`E10`) | Emit `BLOCKED`/`INCONCLUSIVE`; never claim `PASS` |
| "Hide deadlock in Mermaid for clarity" | Hiding faults corrupts review artifacts | `statechart-check` exits `2` (`PRESERVATION_VIOLATION`) |
| "Model passed, skip runtime replay" | Model can drift from real code (`E06`) | Pass `--replay-driver <path> --require-replay` |
| "Leave `sorry` for later" | Unproved holes invalidate the proof | Flags `UNPROVED_PROOF_HOLE` and exits non-zero |
| "Model the whole CRUD app formally" | Bloats spec and slows delivery (`E01`) | Restrict formal models to high-risk cores |
| "Skip mutation check, spec compiled" | Tautological invariants pass broken designs (`E04`) | Break one guard and confirm `FAIL` (`E19`) |
| "Two unguarded edges on same event are fine" | Overlapping guards cause ambiguity | Fix `NONDETERMINISTIC_GUARD` with disjoint guards |

## Exit Criteria & Canonical References
- Bounded invariants `PASS` , mutation check `FAIL` s (`E19`), `code_ref` current, `runtime_replayed: true` (or honest
  `BLOCKED` /`INCONCLUSIVE`, `E10` ). Hand receipt to [review-work](../skills/review-work/SKILL.md) or
  `sp gate evaluate` .
- [Prove It Works](../principles/prove-it-works.md) , [Policies](../principles/policies.md) ,
  [Verification Gap Lens](../lenses/verification-gap.md) , [Correctness Lens](../lenses/correctness.md) ,
  [design-architecture](../skills/design-architecture/SKILL.md) ,
  [design-verification](../skills/design-verification/SKILL.md)
