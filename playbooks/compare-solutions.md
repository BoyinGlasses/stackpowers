# Compare Solutions Playbook

Evaluate 2–3 genuinely distinct architectural shapes or optimization strategies against
fixed invariants, identical workload, and caller-first criteria using the `arena` Base +
Graft protocol before selecting the smallest sufficient winner.

## Applicability & Skip Rules
- **When:** `engineered` design trade-offs or `performance` candidate comparisons where
  material structural, ownership, or latency differences exist (`arena` evaluation).
- **Minimum Rigor:** `engineered`.
- **Skip when:** One obvious path satisfies the contract (`E01`,
  [Laziness Protocol](../principles/laziness-protocol.md)).

## Roles & Authority
- **Primary Roles:** [Architect](../roles/architect.md) frames distinct candidates;
  [Evaluator](../roles/evaluator.md) or [Reviewer](../roles/reviewer.md) judges side-by-side
  results under [Cross-Cutting Policies](../principles/policies.md).
- **Execution Split (`E21`):** Mechanize worktrees, invariant runs, diff/blast-radius checks,
  and interleaved timing via `sp arena`:
  - `sp arena prepare --candidates a,b[,c] --repo . --json` — creates detached worktrees
    under `.stackpowers/runs/arena-<id>/` and writes `arena.json`.
  - `sp arena evaluate --arena <id> --driver <path> [--perf-cmd "<cmd>"] [--trials 3] --json`
    — verifies each candidate, computes diff LOC, downstream `blast_radius`, garden audit,
    interleaved perf, blind `Candidate 1..N` matrix (`reveal_map`), **Base**, and **Graft** deltas.
  - `sp arena cleanup --arena <id> --repo . --json` — removes losing worktrees and run dir.

## Conditional Steps (`arena` Protocol)
1. **Confirm comparison value (`E01`):**
   Verify real uncertainty exists; include "reuse existing code / minimal delta" as
   Candidate A (baseline) so any new abstraction must earn its complexity.
2. **Freeze comparison controls (`E18`):**
   Hold repo snapshot, `contract.acceptance[]`, `invariants[]`
   ([contract.schema.json](../schemas/contract.schema.json)), workload, and budget constant.
3. **Sketch Caller-First `2-Shape` & Prototype Distinct Candidates:**
   Write caller code first across `>=2` genuinely distinct architectural shapes (different
   state owner, data flow, or failure boundary — never strawman clones). Run isolated probes
   per [Architecture Spike](architecture-spike.md) when feasibility is uncertain.
4. **Filter on correctness first:**
   Run `T0` invariant and acceptance checks across every candidate. Disqualify any option
   that violates correctness or access-control boundaries (`E20`).
5. **Measure and explain numbers (`E18`):**
   Apply [Explain the Number](../principles/explain-the-number.md),
   [Architecture Lens](../lenses/architecture.md),
   [Performance Lens](../lenses/performance.md), and
   [Simplicity Lens](../lenses/simplicity.md). Record units, sample size, and
   `"unavailable"` for missing telemetry (never invent numbers or report `0`).
6. **Blind-Select Cleanest `Base` + Surgical `Graft` & Re-verify (`E02`, `E07`):**
   Blind-score candidates on the rubric below to pick the cleanest **Base**, surgically
   **Graft** isolated proven traits from sibling worktrees without importing extra layers,
   re-run `sp verify run`, and delete losing prototype branches.

## Caller-First Scoring Rubric
Score passing candidates (`1 = weak`, `3 = adequate`, `5 = strong`, `DQ = disqualifier`):

| Dimension | Strong (`5`) | Weak (`1`) / Disqualifier (`DQ`) |
|---|---|---|
| **Single Owner** | One module owns state transitions; callers pass values, not hooks | Split ownership or dual sources of truth (`DQ` on drift) |
| **Deletion Test** | Removing any layer breaks behavior; zero wrappers (`E02`) | Pass-through factory/adapter layers |
| **Failure Modes** | Loud typed boundary errors ([boundary-discipline.md](../principles/boundary-discipline.md)) | Silent fallbacks or partial-write corruption (`DQ`) |
| **Reversibility** | Clean revert in 1–2 files; zero wire/schema lock-in | Sticky migrations or coupled global state |
| **Testability** | Deterministic real-path `T0` check without mocks (`E06`) | Brittle internal mocks or timing sleeps |
| **Complexity Delta** | Minimal LOC/dep growth proportional to measured win | New runtime dep or layer without measured gain |

## `arena` Base+Graft Decision Matrix
Score candidates blindly on identical invariants and workload before combining:

| Criterion | Choose as **Base** | **Graft** from Sibling | Reject |
|---|---|---|---|
| Correctness / `E20` | 100% invariants pass on `T0` | Missing edge-case test or guard | Any failing invariant or auth gap |
| Scope & Simplicity (`E02`) | Fewest owners, smallest diff | Self-contained 5–20 LOC fix | New layer/dep without measured gain |
| Perf / Resource (`E18`) | Best measured median/p95 or tie | Hot-path micro-win with benchmark | Unmeasured claim or regression |
| Rollback / Debt (`E30`) | Cleanest revert boundary | Explicit failure diagnostic | Sticky shim or dual source of truth |

Re-run full `sp verify run` after grafting; delete losing branches and unmerged abstractions.

## Clean Graft Rules (Zero Frankenstein Layers)
A graft borrows an isolated proven trait into **Base** without blending two architectures:
- **Allowed Grafts:**
  - An edge-case regression test uncovered by a sibling candidate.
  - A 5–20 LOC boundary check or error diagnostic that fits Base's existing types.
  - A localized, benchmarked hot-path optimization inside Base's single owner.
- **Forbidden Grafts:**
  - Dual-mode strategy flags switching between Base and Sibling at runtime.
  - Adapter or bridge layers reconciling two incompatible state models.
  - Keeping Sibling helper classes "for future extensibility" (`E02`).
- **Post-Graft Gate:** Run `sp verify run` and `sp scope review` on the final commit; revert
  any graft whose LOC growth lacks a proven invariant or benchmark win.

## Comparison Examples: `<Good>` vs `<Bad>`

### `<Good>` Distinct Shapes + Surgical Graft
| Candidate | Architectural Shape | Invariants (`T0`) | p95 (n=200) | Peak RSS | Diff Delta | Verdict |
|---|---|---|---|---|---|---|
| **A (Baseline)** | Linear file scan in `index.mjs` | PASS (18/18) | 142 ms | `"unavailable"` | +12 LOC | Baseline |
| **B (Winner)** | Single-owner in-memory `Map` invalidated on write | PASS (18/18) | 9.4 ms | `"unavailable"` | +48 LOC | **Base** |
| **C (Sibling)** | Persistent SQLite index + sync daemon | PASS (18/18) | 6.1 ms | `"unavailable"` | +310 LOC, +1 dep | Reject shape; **Graft** UTF-8 test |

Decision: Select **B** as **Base** (93% p95 win, single owner, zero new deps, trivial
revert), **Graft** C's malformed-UTF8 test (+11 LOC), delete Branch C, re-run `sp verify run`.

### `<Bad>` Strawman Candidates + Frankenstein Hybrid
| Candidate | Architectural Shape | Invariants | Latency | Verdict |
|---|---|---|---|---|
| **A (Strawman)** | Uncached nested O(n^3) loop | Not run | "slow" | Reject |
| **B (Preferred)** | Generic `CacheEngine` + plugin registry | "looks right" | "~5 ms (est)" | Winner |
| **C (Hybrid)** | Keep B's engine + A's fallback via `USE_LEGACY` flag | Partial | `0 ms` | Grafted both |

Why `<Bad>` fails: fabricates a weak strawman instead of the real baseline, skips `T0`
runs, reports estimates/`0 ms` instead of `"unavailable"` (`E18`), and ships a dual-path
Frankenstein flag.

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Option B is obviously better" | Confirmation bias hides simpler baseline wins | Include minimal-change baseline and score blindly |
| "Keep both behind a flag" | Dual paths double test matrix and drift (`E30`) | Ban hybrid flags; pick 1 **Base** and delete losers |
| "Benchmark takes too long" | Unmeasured perf claims fail `E18` / `sp perf vet` | Run fixed-workload `T0` check or mark `"unavailable"` |
| "Compare two config tweaks" | Tweaks miss distinct ownership/data-flow shapes | Require `>=2` distinct architectural shapes |
| "Keep losing branch for later" | Dead prototype code gets copied by future agents | Delete losing worktrees/branches before exit |

## Scope & Non-Duplication Boundaries
- Detailed architecture & evaluation mechanics live in
  [design-architecture](../skills/design-architecture/SKILL.md) and
  [review-work](../skills/review-work/SKILL.md).
- Never retain losing speculative abstractions in the final diff (`E02`, `E29`).

## Exit Criteria & Evidence
- Reproducible side-by-side matrix anchored to fixed invariants and workload, explicit
  `"unavailable"` markers for absent metrics (`E18`), clean **Base** + verified **Graft**,
  and zero leftover prototype branches.
- **Stop:** Proceed with winner to [design-verification](../skills/design-verification/SKILL.md)
  or [execute-work](../skills/execute-work/SKILL.md), or stop at `plan` if requested.

## Canonical References
- [Architecture Spike](architecture-spike.md), [Explain the Number](../principles/explain-the-number.md), [Laziness Protocol](../principles/laziness-protocol.md)
- [Boundary Discipline](../principles/boundary-discipline.md), [Subtract Before Add](../principles/subtract-before-add.md), [Cross-Cutting Policies](../principles/policies.md)
- [Architecture Lens](../lenses/architecture.md), [Performance Lens](../lenses/performance.md), [Simplicity Lens](../lenses/simplicity.md)
- [Architect Role](../roles/architect.md), [Evaluator Role](../roles/evaluator.md), [Reviewer Role](../roles/reviewer.md)
- [Contract Schema](../schemas/contract.schema.json)
- Skills: [design-architecture](../skills/design-architecture/SKILL.md), [design-verification](../skills/design-verification/SKILL.md), [execute-work](../skills/execute-work/SKILL.md), [review-work](../skills/review-work/SKILL.md)
