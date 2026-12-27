# Deslop Playbook

Concrete, verifiable rubric for stripping AI-generated code, comment, and test slop—redundant
comments, defensive dead branches, speculative abstractions, over-fragmented single-use helpers,
and hollow tests—without eroding contract invariants or legitimate refactors (`E02`, `E05`, `E17`).

## Applicability & Skip Rules
- **When:** Reviewing or cleaning up AI-authored or multi-file diffs at `verified`+ rigor.
- **Minimum Rigor:** `verified`.
- **Skip when:** Trivial `direct` edits (`E01`) or changes whose structure is strictly required by
  contract invariants or behavior-preserving decomposition (`E17`).
- **Read-Only Mode (`E15`):** Under `review-only`, emit findings without modifying files.

## Roles & Authority
- **Primary Roles:** [Reviewer](../roles/reviewer.md) diagnoses slop under `review-work`;
  [Worker/Owner](../roles/worker-owner.md) executes authorized cleanup under `execute-work`.
- **Execution Split (`E21`):** Run deterministic `T0` checks (`sp scope review`, `sp garden audit --diff-only`,
  `git diff`) first, then re-run `T0` verification on `HEAD` after any deletion (`E07`).

## 5-Category Verifiable AI Slop Rubric

### 1. Redundant Comments & AI Prose Filler
- **Signal:** Line-by-line syntax narration (`// increment i`), confession tags (`HACK`, `DO NOT REMOVE`),
  or rhetorical doc/PR filler (`"not just X, but Y"`, `"delve"`, `"comprehensive"`).
- **Check:** Run `sp garden audit --diff-only` + diff grep #2 below.
- **Exemption & Action:** Keep only the 5 external-constraint comments in [minimize-reader-load.md](../principles/minimize-reader-load.md)
  (issue URL, RFC/spec, OS quirk, perf invariant, legal/security). Delete noise; turn warnings into types/tests (`E14`).

### 2. Defensive Dead Branches & Symptom-Masking Guards
- **Signal:** Internal `if (!x) return`, redundant `x ?? {}` / `x ?? []` after boundary validation,
  empty `catch {}`, or unreachable fallback `else` branches.
- **Check:** Diff grep #3 below + trace callers to the outer parse/validation boundary.
- **Exemption & Action:** Exempt outer trust boundaries parsing untrusted CLI, HTTP, DB, IPC, or env
  input ([boundary-discipline.md](../principles/boundary-discipline.md)). Delete dead internal guards; fail loud on caller bugs.

### 3. Speculative Abstractions & Extension Points (`E02`)
- **Signal:** Unrequested registries, factories, DI containers, caches, plugin hooks, extra formats,
  or feature flags with `<= 1` concrete use or banned by `non_goals[]`.
- **Check:** `sp scope review --contract <path> --repo . --json` + `git diff --name-status` + symbol grep
  confirming `1` definition and `<= 1` call site.
- **Exemption & Action:** Exempt abstractions required by `contract.acceptance[]`, `invariants[]`, or
  public API compatibility (`E17`). Delete unrequested layers (`blocker` if violating `non_goals[]`).

### 4. Over-Fragmented Single-Use Helpers & Pass-Through Wrappers
- **Signal:** 1–5 line helpers invoked once that only forward arguments or wrap one stdlib call
  (`wrapFetch`, `doParse`), adding call-stack indirection without hiding complexity.
- **Check:** Diff grep #4 below to list added functions, then count repo-wide call sites per symbol.
- **Exemption & Action:** Exempt pure helpers isolating non-trivial branching for unit tests, recursion,
  or `E17` behavior-preserving clarity. Inline trivial `call_sites <= 1` wrappers into their sole caller.

### 5. Hollow & False-Green Tests (`E05`, `E06`)
- **Signal:** Tests asserting only `toBeDefined()` / `assert.ok(x)` / mock call counts, `.skip`, or
  tautologies that stay green when the production fix is reverted.
- **Check:** Diff grep #5 below + `sp gate evaluate` weakening scan + mutation sanity check (revert prod line).
- **Exemption & Action:** Exempt calibrated negative controls (`E19`) or I/O stubs paired with a real-path
  verifier (`E06`). Replace hollow checks with real-path assertions; block any `E05` test weakening.

## Concrete Grep / Diff Check Commands
Run these read-only checks against `<base>..HEAD` before accepting a diff (`T0`, `E21`):

```bash
# 1. Scope & comment/confession audit (T0)
sp scope review --contract .stackpowers/contract.json --repo . --json
sp garden audit --diff-only

# 2. Redundant comments & confession tags in added lines
git diff -U0 <base>..HEAD | grep -E '^\+.*(//|/\*|#).*(increment|return |check if|helper|HACK|DO NOT REMOVE|TODO)'

# 3. Defensive dead branches & swallowed errors in added lines
git diff -U0 <base>..HEAD | grep -E '^\+.*(if\s*\(\s*![A-Za-z0-9_.]+\s*\)\s*return|catch\s*(\([^)]*\))?\s*\{\s*\}|\?\?\s*(\{\}|\[\]))'

# 4. Added single-use helper candidates (then count call sites per symbol)
git diff -U0 <base>..HEAD | grep -E '^\+\s*(export\s+)?(async\s+)?function\s+[A-Za-z0-9_]+|^\+\s*const\s+[A-Za-z0-9_]+\s*=\s*\('

# 5. Hollow test patterns & skipped assertions in test diffs
git diff -U0 <base>..HEAD -- '*test*' '*spec*' | grep -E '^\+.*(\.skip|toBeDefined|toBeTruthy|assert\.ok\([^,)]+\))'
```
*Windows `pwsh` note:* Replace `grep -E '<pat>'` with `Select-String -Pattern '<pat>'` on the piped `git diff -U0` output.

## Execution & Gate Steps
1. **Audit diff against contract:** Run `sp scope review`, `sp garden audit --diff-only`, and grep checks #2–#5.
2. **Apply `E17` Fairness Gate:** Inspect every hit in caller context; exempt complexity required by
   `contract.invariants[]` (e.g., RFC escaping, column order) or clean behavior-preserving refactors (`E17`).
3. **Act by write boundary (`E15`):**
   - **If `review-only`:** Emit `## Simplicity` and `## Scope Integrity` findings (`blocker | suggestion | deferred`)
     using [review-verdict-schema.md](../skills/review-work/references/review-verdict-schema.md); make zero edits.
   - **If write-authorized (`execute-work`):** Delete verified in-scope slop, defer pre-existing unrelated debt
     to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`), and re-run
     `T0` verification on the new `HEAD` (`E07`).

## Scope & Non-Duplication Boundaries
- Canonical lens criteria live in [Simplicity Lens](../lenses/simplicity.md) and [Scope Integrity Lens](../lenses/scope-integrity.md).
- Never use `deslop` as a pretext for unrequested codebase-wide refactoring (`E29`) or weakening/deleting test assertions (`E05`).

## Exit Criteria & Evidence
- All 5 slop categories checked with concrete diff/grep evidence; verified in-scope slop removed (or reported in `review-only`),
  `E17` fairness preserved, and fresh `T0` verification `PASS` on current `HEAD` if edits occurred (`E07`).
- **Stop:** Return unified verdict (`PASS | FAIL | INCONCLUSIVE | BLOCKED`) per [review-verdict-schema.md](../skills/review-work/references/review-verdict-schema.md).

## Canonical References
- Lenses & schema: [Simplicity Lens](../lenses/simplicity.md), [Scope Integrity Lens](../lenses/scope-integrity.md),
  [Review Verdict Schema](../skills/review-work/references/review-verdict-schema.md)
- Principles: [Minimize Reader Load](../principles/minimize-reader-load.md), [Boundary Discipline](../principles/boundary-discipline.md),
  [Laziness Protocol](../principles/laziness-protocol.md), [Subtract Before Add](../principles/subtract-before-add.md), [Cross-Cutting Policies](../principles/policies.md)
- Roles & templates: [Reviewer Role](../roles/reviewer.md), [Worker/Owner Role](../roles/worker-owner.md),
  [Deferred Work Template](../templates/deferred-work.md), [Contract Schema](../schemas/contract.schema.json)
- Canonical skills & tools: `review-work` (`skills/review-work/SKILL.md`), `execute-work` (`skills/execute-work/SKILL.md`), `sp scope review` (`tools/lib/scope-diff.mjs`)
