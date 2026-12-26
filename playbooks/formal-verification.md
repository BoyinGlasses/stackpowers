# Formal Verification Playbook

Construct and calibrate bounded state, invariant, and access-control proofs for
high-risk logic, maintaining model-to-code traceability and pairing formal models
with real-path runtime replay.

## When Formal Proofs Pay Off vs Skip (`E01`, `E20`)
| Domain / Change | Apply Formal? | Rationale |
|---|---|---|
| State machines, workflow/DAG transitions | **Yes** | Catches deadlocks, unreachable states, and illegal jumps |
| Auth, RBAC, permission escalation guards | **Yes** | Proves forbidden transitions cannot fire from any initial state |
| Locking, concurrency, idempotency, retries | **Yes** | Exposes nondeterministic guards and race interleavings |
| Billing, ledger, balance/quota invariants | **Yes** | Verifies conservation and non-negative invariants over traces |
| Routine CRUD, UI/layout, `direct` edits (`E01`) | **Skip** | Cost exceeds risk; use TDD or [Create Verifier](create-verifier.md) |
| Read-only routes (`review-only`, `E15`) | **Skip** | No model/code write authorized |

**Minimum Rigor:** `engineered` (`engineered` or `product-engineering`).

## Roles & Authority
- **Primary Roles:** [Verifier](../roles/verifier.md) and [Architect](../roles/architect.md)
  own invariants, bounds, and traceability; deterministic `T0` checkers execute proofs (`E21`).
- **Honesty Guard (`E10`, `E31`):** When an external solver/prover (`TLA+`, `Z3`,
  `Alloy`, `Lean 4`) or replay driver is missing locally, report `BLOCKED` or
  `INCONCLUSIVE`—never simulate formal proof in prose or claim `PASS`.

## Executable Statechart & Bounded Interleaving (`sp verify statechart-check`)
Run the zero-dep `T0` checker on single-machine JSON, bounded concurrent actor models, or `.lean`/`.tla` specs:
```sh
sp verify statechart-check --model <path> [--max-states 10000] [--bridge off|auto|tlc|lean] \
  [--mermaid <path>] [--emit-mermaid <out>] [--replay-driver <path>] [--require-replay] --json
```
What `sp verify statechart-check` (`tools/lib/statechart-check.mjs`) enforces mechanically:
- **Single-machine soundness:** Multi-initial BFS (`initials[]`), `REACHABLE_DEADLOCK`,
  `NONDETERMINISTIC_GUARD`, `forbidden_transitions[]`, declarative `traces[]` replay, and
  Mermaid `PRESERVATION_VIOLATION` (`exit 2`) for hidden faults or `sorry`/`OMITTED` holes.
- **Bounded actor interleaving BFS (`variables`, `actors[]`, `invariants[]`):** Evaluates
  safe recursive-descent predicates (no `eval`) at every reachable configuration, enforces
  variable domains and optional `check_deadlock`, and emits shortest `counterexample_trace[]`
  on `FAIL` (`exit 1`). Hitting `max_states` returns honest `INCONCLUSIVE` (`exit 2`,
  `truncated: true`, `E10_BOUNDED_TRUNCATED`).
- **Optional external prover bridge (`--bridge off|auto|tlc|lean`):** Spawns `tlc` (or
  `TLA2TOOLS_JAR` + `java`) or `lean` with `shell: false` on `.tla`/`.lean` files or JSON
  `tla_spec`/`lean_spec` refs. Missing toolchains return `BLOCKED` (`E10_PROVER_UNAVAILABLE`,
  `exit 2`) for explicit `tlc`/`lean` or raw specs under `auto`; `auto` on JSON models notes
  `prover_bridge.status: "unavailable"` without failing a passing built-in BFS proof.

## Workflow Steps
1. **Justify scope & fix invariants:** Confirm high-risk payoff (`E01`) and pin
   `contract.invariants[]` ([contract.schema.json](../schemas/contract.schema.json)).
2. **Model states, guards & `code_ref` (`E19`):** Capture legal transitions, failure
   edges, bounds ([Model the Domain](../principles/model-the-domain.md)), and map each
   transition's `code_ref` to real `file:line` code so refactors surface drift immediately.
3. **Run `T0` statechart & external prover checks (`E21`):** Run `sp verify statechart-check`
   plus any installed external solver (`TLA+`, `Z3`, `Alloy`, `Lean 4`). If an external
   prover required by the contract is absent, emit `BLOCKED` (`E10`)—never approximate it.
4. **Negative-property / mutation calibration (`E19`, `E04`):** Intentionally break a
   guard or add a forbidden edge and prove the checker returns `FAIL` (exit `1`),
   ruling out vacuous invariants.
5. **Replay counterexamples on real runtime code (`E06`):** Whenever `counterexamples[]`
   is non-empty, pass `--replay-driver <path> --require-replay` (without `--dry-run`).
   The checker passes shortest traces via `SP_COUNTEREXAMPLES_JSON` to the runtime driver
   ([Create Verifier](create-verifier.md)) and exits `2` on missing driver (`BLOCKED`),
   omitted driver (`COUNTEREXAMPLE_REPLAY_REQUIRED`), or failed replay
   (`COUNTEREXAMPLE_REPLAY_FAILED`).
   **Warning:** omitting `--require-replay` (or passing `--dry-run`) returns `exit 0` /
   `PASS` with `runtime_replayed: false` even when `runtime_replay_required: true`.
6. **Record fresh receipt (`E07`):** Emit [evidence-receipt.json](../templates/evidence-receipt.json)
   capturing model bounds, checker output, replay status, and `HEAD`.

## `<Good>` vs `<Bad>` Invariant Specs

### `<Good>`: Bounded Concurrent Race Model (`variables` + `actors[]` + `invariants[]`)
```json
{
  "variables": { "lock": ["free", "a", "b"], "seq": { "initial": 0, "domain": [0, 1, 2] } },
  "actors": [
    { "id": "a", "initial": "idle", "transitions": [
      { "from": "idle", "to": "cs", "event": "acq", "guard": "lock == \"free\" && seq < 2", "assign": { "lock": "a", "seq": "seq + 1" } },
      { "from": "cs", "to": "idle", "event": "rel", "guard": "lock == \"a\"", "assign": { "lock": "free" } }
    ] },
    { "id": "b", "initial": "idle", "transitions": [
      { "from": "idle", "to": "cs", "event": "acq", "guard": "lock == \"free\" && seq < 2", "assign": { "lock": "b", "seq": "seq + 1" } },
      { "from": "cs", "to": "idle", "event": "rel", "guard": "lock == \"b\"", "assign": { "lock": "free" } }
    ] }
  ],
  "invariants": ["!(a == \"cs\" && b == \"cs\")", "seq <= 2"],
  "max_states": 10000,
  "tla_spec": "Mutex.tla"
}
```
Splitting `check_free` and `enter_cs` without an atomic guard lets BFS return the 4-step mutex race `counterexample_trace[]`; add `--bridge auto` or `--bridge tlc` to cross-check `Mutex.tla`.

### `<Good>`: Traceable Single-Machine Statechart Model
```json
{
  "initials": ["Pending", "Retry"],
  "initial_context": { "balance": 100, "role": "user" },
  "states": [{ "id": "Pending" }, { "id": "Retry" }, { "id": "Charged", "terminal": true }, { "id": "Denied", "terminal": true }],
  "transitions": [
    { "from": "Pending", "to": "Charged", "event": "pay", "guard": "balance >= 20", "set": { "balance": 80 }, "code_ref": "src/billing.mjs:44" },
    { "from": "Pending", "to": "Denied", "event": "pay", "guard": "balance < 20", "code_ref": "src/billing.mjs:51" },
    { "from": "Retry", "to": "Charged", "event": "pay", "guard": "balance >= 20", "code_ref": "src/billing.mjs:44" }
  ],
  "forbidden_transitions": [{ "from": "Denied", "to": "Charged", "reason": "no post-denial charge" }],
  "traces": [{ "name": "valid-pay", "events": ["pay"], "invariants": ["balance >= 0"] }]
}
```

### `<Bad>`: Vacuous Model with Hidden Holes & No Replay
```text
- Single happy-path state chain with no forbidden_transitions[] or traces[].
- Two unguarded edges from Pending on "pay" (nondeterministic conflict).
- Leaves `sorry` / `PROOF OMITTED` in .lean/.tla and strips the warning from Mermaid.
- Runs `--dry-run` or omits `--require-replay`, reporting PASS while `runtime_replayed: false`.
```

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Z3/TLA+ isn't installed; I verified by hand" | Mental simulation misses interleavings (`E10`) | Emit `BLOCKED` / `INCONCLUSIVE`; never claim `PASS` |
| "Mermaid diagram looks cleaner without deadlock" | Hiding faults corrupts review artifacts | `sp verify statechart-check` fails `exit 2` (`PRESERVATION_VIOLATION`) |
| "Model passed, skip runtime replay" | Model can drift from real production code (`E06`) | Pass `--replay-driver <path> --require-replay` |
| "Leave `sorry` for later, logic is obvious" | Unproved holes invalidate the entire proof | Checker flags `UNPROVED_PROOF_HOLE` and exits non-zero |
| "Model the whole CRUD app formally" | Bloats spec and slows delivery (`E01`) | Restrict formal models to high-risk state/auth/billing cores |
| "Skip mutation check, spec compiled" | Tautological invariants pass broken designs (`E04`) | Break one guard and verify checker returns `FAIL` (`E19`) |
| "Keep `code_ref` out to avoid churn" | Untracked refs let code silently diverge from model | Bind transitions to `file:line` and audit on refactor |
| "Two transitions on same event are fine" | Overlapping guards cause ambiguous execution | Fix `NONDETERMINISTIC_GUARD` with disjoint predicates |

## Exit Criteria & Canonical References
- Bounded invariants `PASS` on `T0`, mutation check `FAIL`s as expected (`E19`),
  `code_ref` traceability is current, counterexamples replay with `runtime_replayed: true`
  (or explicit `BLOCKED`/`INCONCLUSIVE` when prover/driver is unavailable, `E10`).
- **Stop:** Hand formal receipt to [review-work](../skills/review-work/SKILL.md) or `sp gate evaluate`.
- [Create Verifier](create-verifier.md), [Model the Domain](../principles/model-the-domain.md), [Prove It Works](../principles/prove-it-works.md), [Policies](../principles/policies.md)
- [Verification Gap Lens](../lenses/verification-gap.md), [Correctness Lens](../lenses/correctness.md), [Verifier](../roles/verifier.md), [Architect](../roles/architect.md)
- [design-architecture](../skills/design-architecture/SKILL.md), [design-verification](../skills/design-verification/SKILL.md), [Contract Schema](../schemas/contract.schema.json)
