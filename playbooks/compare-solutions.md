# Compare Solutions Playbook

Evaluate 2–3 genuinely distinct architectural shapes or optimization strategies against fixed invariants and workload
using the `arena` Base + Graft protocol before picking the smallest sufficient winner.

## Applicability, Roles & `sp arena` (`E01`, `E21`)
- **When:** `engineered` design trade-offs or `performance` comparisons with material ownership/latency differences.
  **Skip:** one obvious path satisfies the contract ([Laziness Protocol](../principles/laziness-protocol.md)).
- **Roles:** [Architect](../roles/architect.md) frames candidates; [Evaluator](../roles/evaluator.md)
  /[Reviewer](../roles/reviewer.md) judge under [Policies](../principles/policies.md) .
- **Commands:** `sp arena prepare --candidates a,b[,c] --repo . --json` ->
  `sp arena evaluate --arena <id> --driver <path> [--perf-cmd "<cmd>"] [--trials 3] --json` ->
  `sp arena cleanup --arena <id> --repo . --json` .

## Conditional Steps (`arena` Protocol)
1. **Confirm value (`E01`):** Include minimal-delta reuse as Candidate A (baseline) so new layers earn their cost.
2. **Freeze controls (`E18`):** Hold snapshot, `contract.acceptance[]` , `invariants[]`
  ([contract.schema.json](../schemas/contract.schema.json)), workload, and budget fixed.
3. **Caller-First `2-Shape` :** Write caller code first across `>=2` distinct shapes (different owner/data-flow/failure
  boundary); use [Architecture Spike](architecture-spike.md) for uncertain feasibility.
4. **Filter on correctness:** Run `T0` checks on all candidates; disqualify any correctness or `E20` access failure.
5. **Measure (`E18`):** Apply [Explain the Number](../principles/explain-the-number.md) ,
  [Architecture](../lenses/architecture.md) , [Performance](../lenses/performance.md) , and
  [Simplicity](../lenses/simplicity.md) . Record units, N, and `"unavailable"` for missing metrics (never `0` ).
6. **Blind-Select `Base` + Surgical `Graft` (`E02`, `E07` ):** Pick cleanest **Base**, graft isolated proven traits,
  re-run `sp verify run` + `sp scope review` , delete losing branches.

## Caller-First Scoring Rubric (`1` weak, `3` adequate, `5` strong, `DQ` disqualifier)
| Dimension | Strong (`5`) | Weak (`1`) / `DQ` |
|---|---|---|
| **Single Owner** | One state owner; callers pass values | Split ownership / dual truth (`DQ`) |
| **Deletion Test** | Removing any layer breaks behavior (`E02`) | Pass-through factory/adapter layers |
| **Failure Modes** | Loud typed errors ([boundary-discipline.md](../principles/boundary-discipline.md)) | Silent fallbacks / partial writes (`DQ`) |
| **Reversibility** | Clean 1–2 file revert; zero schema lock-in | Sticky migrations / global state |
| **Testability** | Deterministic real-path `T0` check (`E06`) | Brittle mocks / sleeps |
| **Complexity Delta** | Minimal LOC/dep growth per measured win | Unjustified dep or layer |

## `arena` Base+Graft Decision Matrix
| Criterion | Choose as **Base** | **Graft** from Sibling | Reject |
|---|---|---|---|
| Correctness / `E20` | 100% invariants pass on `T0` | Missing edge-case test or guard | Any failing invariant or auth gap |
| Scope & Simplicity (`E02`) | Fewest owners, smallest diff | Self-contained 5–20 LOC fix | New layer/dep without measured gain |
| Perf / Resource (`E18`) | Best measured median/p95 or tie | Hot-path micro-win with benchmark | Unmeasured claim or regression |
| Rollback / Debt (`E30`) | Cleanest revert boundary | Explicit failure diagnostic | Sticky shim or dual source of truth |

## Clean Graft Rules (Zero Frankenstein Layers)
- **Allowed:** Sibling regression test, 5–20 LOC boundary guard fitting Base's types, or localized benchmarked hot-path
  win inside Base's single owner.
- **Forbidden:** Dual-mode `USE_LEGACY` flags, adapter bridges reconciling two state models, or unused "extensibility"
  classes (`E02`).
- **Examples:** `<Good>` : Baseline scan (142ms, +12 LOC) vs single-owner `Map` (9.4ms, +48 LOC, **Base**) vs SQLite
  daemon (6.1ms, +310 LOC, +1 dep, reject shape & **Graft** UTF-8 test +11 LOC); RSS `"unavailable"` . `<Bad>` :
  Strawman O(n^3) baseline, skipped `T0` , estimated `"~5ms"` /`0ms`, hybrid flag keeping both.

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Option B is obviously better" | Confirmation bias hides simpler baseline wins | Include minimal-change baseline and score blindly |
| "Keep both behind a flag" | Dual paths double test matrix and drift (`E30`) | Ban hybrid flags; pick 1 **Base** and delete losers |
| "Benchmark takes too long" | Unmeasured perf claims fail `E18` / `sp perf vet` | Run fixed-workload `T0` check or mark `"unavailable"` |
| "Compare two config tweaks" | Tweaks miss distinct ownership/data-flow shapes | Require `>=2` distinct architectural shapes |
| "Keep losing branch for later" | Dead prototype code gets copied by future agents | Delete losing worktrees/branches before exit |

## Exit Criteria & Canonical References
- Reproducible matrix on fixed invariants/workload, `"unavailable"` for absent metrics (`E18`), clean **Base** +
  verified **Graft**, zero leftover prototype branches (`E02`, `E29` ). Proceed to
  [design-verification](../skills/design-verification/SKILL.md) or [execute-work](../skills/execute-work/SKILL.md) .
- [Architecture Spike](architecture-spike.md) , [Subtract Before Add](../principles/subtract-before-add.md) ,
  [design-architecture](../skills/design-architecture/SKILL.md) , [review-work](../skills/review-work/SKILL.md)
