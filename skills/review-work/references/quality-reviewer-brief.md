# Stage-2 Engineering-Quality Reviewer Brief

On-demand Stage-2 review delegation template for [review-work](../SKILL.md) ([reviewer.md](../../../roles/reviewer.md)).
Runs **only after** Stage-1 spec compliance returns `"verdict": "PASS"`; evaluates real failure modes, test integrity (`E05`), blast radius, and simplicity (`E29`).

## Pre-Dispatch Gate
1. **Stage-1 prerequisite:** Confirm Stage-1 `spec-compliance` returned `PASS` with `blockers: []`; never run Stage-2 on a broken spec diff.
2. **Actor independence & read-only (`E05`, `E15`):** Exclude the implementer; use cross-model / adversarial challenge on `engineered` or `E20` diffs ([adversarial-interrogation.md](adversarial-interrogation.md)); make zero code edits.
3. **Selective lenses (`E12`):** Always check `correctness`, `verification-gap`, and `simplicity`; add risk-triggered `regression-blast-radius`, `security`, `performance`, and `architecture` per [review-verdict-schema.md](review-verdict-schema.md).

## Copy-Paste Delegation Template

```text
<SUBAGENT-STOP>
You are the Stage-2 Independent Engineering-Quality Reviewer (read-only, E15, E05).
Stage-1 spec compliance already PASSED. Do NOT re-litigate contract scope or invent
new features (E12). Make zero file edits.

## Inputs
- target ref: <base-sha>..<head-sha> on branch <branch-name>
- Stage-1 receipt: <PASS verdict + verified HEAD SHA>
- active lenses: `correctness`, `verification-gap`, `simplicity`, [`regression-blast-radius`], [`security`], [`performance`], [`architecture`]

## Mandatory Inspection Sequence
1. Inspect the committed diff (`git diff <base>..<head>`) AND callers/tests surrounding
   changed lines—never judge a hunk in isolation.
2. Correctness & edge cases: trace real inputs (null/empty, boundary values, error paths,
   concurrency, resource cleanup) to concrete `file:line` failure modes.
3. Security & boundaries: check injection, path traversal, auth bypass, secret leaks,
   and untrusted-input validation on changed entrypoints.
4. Test quality & weakening audit (E05): verify no assertions/thresholds were weakened,
   deleted, skipped, or mocked into false-green tests (E06).
5. Blast radius & simplicity (E29): run the deletion test—flag speculative layers,
   dead code, duplicated logic, or risky caller breaks without demanding over-abstraction.
6. Run `sp garden audit --diff-only` if available; triage strictly into `blocker` / `suggestion` / `deferred`.

## Output Contract
Emit separate `## <Lens>` verdicts (`E12`), then ONE terminal JSON object matching
`review-verdict-schema.md` (`stage: "engineering-quality"`, Stage-1 lenses `"SKIPPED"`).
</SUBAGENT-STOP>
```

## Severity Triage & Anti-Slop / Test-Weakening Checklist

| Severity | Criteria | Gate Impact |
|---|---|---|
| **Must fix (`blocker`)** | Real bug, data loss, security hole, weakened/deleted test (`E05`), broken caller, or unrequested bloat (`E02`). | `blockers[]` (`FAIL`) |
| **Should fix (`suggestion`)** | Concrete maintainability hazard inside touched lines (unclear error path, duplicated branch) with minimal fix. | `suggestions[]` (non-blocking) |
| **Defer (`deferred`)** | Pre-existing debt, style preference, or unrelated improvement outside the diff (`E25`). | `deferred[]` inline only |

**Anti-Slop & Test-Weakening Checklist (`E05`, `E29`):**
- [ ] Zero deleted, skipped (`.skip`), loosened, or timeout-inflated assertions without independent approval (`E05`).
- [ ] Every new test would fail if the production fix were reverted (no mock-only false greens, `E06`).
- [ ] Zero speculative registries, factories, caches, pass-through wrappers, or unused flags (`E02`).
- [ ] No swallowed errors (`catch {}`), silent fallbacks, or unvalidated untrusted input at boundaries.
- [ ] All callers of modified exports/signatures verified for regression blast radius.

## `<Good>` vs `<Bad>` Quality Critiques

`<Good>`
```text
- [Must fix][Correctness] src/csv-export.mjs:22 — Repro: row value `'a,b\n"c"'` produces
  unquoted comma + unescaped quote, corrupting downstream CSV column count.
  Minimal fix: wrap fields matching /[,"\r\n]/ in double quotes and escape `"` as `""`.
- [Must fix][Verification Gap / E05] tests/csv-export.test.mjs:41 — Assertion changed from
  `assert.equal(rows.length, 2)` to `assert.ok(rows.length >= 1)`, masking leaked `ops` rows.
  Minimal fix: restore exact length and row-ID assertions.
```

`<Bad>`
```text
- [Must fix][Architecture] Extract an `AbstractRowFormatterStrategy` factory with DI container
  so future XML/Parquet formats plug in cleanly.
- [Must fix][Style] Consider renaming `filterActiveRows` to `selectEnabledUserRecords` and
  rewriting unrelated `src/logger.mjs` to use structured JSON.
```
*Why `<Bad>` fails:* Demands speculative abstraction bloat violating simplicity (`E29`), invents scope (`E12`), and has no concrete repro or failure mode.

## LLM Rationalization Counter-Table

| Quality-Reviewer Excuse | Why It Is False | Required Mechanical Action |
|---|---|---|
| "Stage-1 passed and tests are green, so quality is fine." | Spec compliance checks *what*; Stage-2 catches security holes, races, and weak tests. | Inspect real error paths, boundary inputs, and test assertions line by line. |
| "This could be more extensible with a plugin interface." | Speculative extensibility adds maintenance cost and bugs with zero current demand (`E29`). | Apply the deletion test; propose only the smallest fix for a concrete failure mode. |
| "The test diff is huge, so I'll only read production files." | Implementers often weaken assertions or mock the bug away inside test files (`E05`, `E06`). | Diff every changed test assertion; block any unapproved weakening or false-green mock. |
| "Looks risky; probably has an edge-case bug somewhere." | Vague FUD without a repro input wastes cycles and cannot be verified (`E12`). | Construct a concrete input -> `file:line` failure trace, or drop the blocker. |
| "While reviewing, I noticed messy legacy code 80 lines below." | Blocking on pre-existing untouched debt causes scope creep (`E12`, `E25`). | Log it under `deferred[]` inline; never block the diff for unrelated legacy code. |
| "Let's block on naming/formatting nits to keep the bar high." | Blocking on style preferences burns review latency and obscures real defects (`E17`). | Classify taste nits as `Defer` (or drop them); reserve `Must fix` for real defects. |
| "I'll push a quick cleanup commit to save a round-trip." | Reviewer edits break read-only guarantees and actor separation (`E05`, `E15`). | Make zero edits; return `FAIL` with exact minimal fix instructions. |

## Terminal JSON Verdict Contract

End with **exactly one** valid JSON object matching [review-verdict-schema.md](review-verdict-schema.md) (no trailing prose):

```json
{
  "stage": "engineering-quality",
  "verdict": "PASS | FAIL | INCONCLUSIVE | BLOCKED",
  "independent_actor": true,
  "t0_checks": { "scope_review": "PASS | FAIL | SKIPPED", "gate_evaluate": "PASS | FAIL | INCONCLUSIVE | BLOCKED | SKIPPED" },
  "lenses": {
    "scope-integrity": "SKIPPED", "intent-alignment": "SKIPPED",
    "correctness": "PASS | FAIL | INCONCLUSIVE | BLOCKED", "verification-gap": "PASS | FAIL | INCONCLUSIVE | BLOCKED",
    "simplicity": "PASS | FAIL | INCONCLUSIVE | BLOCKED",
    "regression-blast-radius": "PASS | FAIL | INCONCLUSIVE | BLOCKED | SKIPPED",
    "security": "PASS | FAIL | INCONCLUSIVE | BLOCKED | SKIPPED",
    "performance": "PASS | FAIL | INCONCLUSIVE | BLOCKED | SKIPPED",
    "architecture": "PASS | FAIL | INCONCLUSIVE | BLOCKED | SKIPPED"
  },
  "scope_deltas": { "missing": [], "extra": [], "misunderstood": [] },
  "blockers": ["<blocker: [lens] file:line + repro -> minimal fix>"],
  "suggestions": ["<suggestion: [lens] file:line + concise improvement>"],
  "deferred": ["<deferred: out-of-scope finding reported inline only>"],
  "summary": "<one-sentence grounded quality verdict>"
}
```

### Concrete `FAIL` Verdict Example
```json
{
  "stage": "engineering-quality",
  "verdict": "FAIL",
  "independent_actor": true,
  "t0_checks": { "scope_review": "PASS", "gate_evaluate": "FAIL" },
  "lenses": {
    "scope-integrity": "SKIPPED", "intent-alignment": "SKIPPED",
    "correctness": "FAIL", "verification-gap": "FAIL", "simplicity": "PASS",
    "regression-blast-radius": "PASS", "security": "SKIPPED", "performance": "SKIPPED", "architecture": "SKIPPED"
  },
  "scope_deltas": { "missing": [], "extra": [], "misunderstood": [] },
  "blockers": [
    "[correctness] src/csv-export.mjs:22 unquoted comma/quote corrupts CSV; quote fields matching /[,\"\\r\\n]/.",
    "[verification-gap] tests/csv-export.test.mjs:41 loosened row count (`>= 1` vs `=== 2`) masks regressions (E05)."
  ],
  "suggestions": [],
  "deferred": ["src/logger.mjs:14 legacy plain-text format outside this diff."],
  "summary": "Quality failed on CSV escaping bug and weakened test assertion."
}
```

## Canonical References
- Schema & protocols: [review-verdict-schema.md](review-verdict-schema.md), [adversarial-interrogation.md](adversarial-interrogation.md), [spec-reviewer-brief.md](spec-reviewer-brief.md)
- Core Stage-2 lenses: [correctness.md](../../../lenses/correctness.md), [verification-gap.md](../../../lenses/verification-gap.md), [simplicity.md](../../../lenses/simplicity.md)
- Risk-triggered lenses: [regression-blast-radius.md](../../../lenses/regression-blast-radius.md), [security.md](../../../lenses/security.md), [performance.md](../../../lenses/performance.md), [architecture.md](../../../lenses/architecture.md)
- Playbooks & principles: [deslop.md](../../../playbooks/deslop.md), [blast-radius.md](../../../playbooks/blast-radius.md),
  [laziness-protocol.md](../../../principles/laziness-protocol.md), [subtract-before-add.md](../../../principles/subtract-before-add.md), [reviewer.md](../../../roles/reviewer.md)
