# Deslop Playbook

Verifiable rubric for stripping AI-generated code, comment, and test slop without
eroding contract invariants or legitimate refactors (`E02`, `E05`, `E17`).

## Applicability & Roles (`E01`, `E15`, `E21`)
- **Apply (`verified`+):** Reviewing/cleaning AI-authored or multi-file diffs. **Skip:**
  trivial `direct` edits (`E01`) or structure required by invariants (`E17`). Under
  `review-only` (`E15`), report findings with zero edits.
- **Roles:** [Reviewer](../roles/reviewer.md) diagnoses; [Worker/Owner](../roles/worker-owner.md)
  executes authorized cleanup and re-verifies on `HEAD` (`E07`).

## 5-Category Verifiable AI Slop Rubric
1. **Redundant Comments & Filler:** Line-by-line narration (`// increment i`), confession
   tags (`HACK`, `DO NOT REMOVE`), or rhetorical filler. Keep only the 5 external-constraint
   comments in [minimize-reader-load.md](../principles/minimize-reader-load.md) (issue URL,
   RFC/spec, OS quirk, perf invariant, legal/security); turn warnings into types/tests (`E14`).
2. **Defensive Dead Branches:** Internal `if (!x) return`, redundant `?? {}`/`?? []`
   post-validation, or empty `catch {}`. Exempt outer trust boundaries parsing untrusted
   input ([boundary-discipline.md](../principles/boundary-discipline.md)); delete dead internal guards.
3. **Speculative Abstractions (`E02`):** Unrequested registries, factories, DI containers,
   or flags with `<= 1` use or banned by `non_goals[]`. Exempt contract/public API needs (`E17`).
4. **Over-Fragmented Single-Use Wrappers:** 1–5 line pass-through helpers (`call_sites <= 1`)
   that add indirection without hiding complexity. Exempt pure unit-tested branching or recursion.
5. **Hollow / False-Green Tests (`E05`, `E06`):** `toBeDefined()`/`assert.ok(x)`/mock-count-only
   checks or `.skip` that pass when the fix is reverted. Exempt calibrated negative controls (`E19`).

## Concrete `T0` Grep & Audit Commands
```bash
sp scope review --contract .stackpowers/contract.json --repo . --json
sp garden audit --diff-only
git diff -U0 <base>..HEAD | grep -E '^\+.*(//|/\*|#).*(increment|return |check if|helper|HACK|DO NOT REMOVE|TODO)'
git diff -U0 <base>..HEAD | grep -E '^\+.*(if\s*\(\s*![A-Za-z0-9_.]+\s*\)\s*return|catch\s*(\([^)]*\))?\s*\{\s*\}|\?\?\s*(\{\}|\[\]))'
git diff -U0 <base>..HEAD | grep -E '^\+\s*(export\s+)?(async\s+)?function\s+[A-Za-z0-9_]+|^\+\s*const\s+[A-Za-z0-9_]+\s*=\s*\('
git diff -U0 <base>..HEAD -- '*test*' '*spec*' | grep -E '^\+.*(\.skip|toBeDefined|toBeTruthy|assert\.ok\([^,)]+\))'
```
*(Windows `pwsh`: replace `grep -E '<pat>'` with `Select-String -Pattern '<pat>'`.)*

## Execution, Gate Steps & References
1. Run the `T0` checks above and apply the `E17` Fairness Gate (preserve contract invariants
   and behavior-preserving clarity).
2. Under `review-only` (`E15`), emit `## Simplicity` and `## Scope Integrity` findings per
   [review-verdict-schema.md](../skills/review-work/references/review-verdict-schema.md). Under
   write authority, strip verified in-scope slop, defer pre-existing debt to
   [deferred-work.md](../templates/deferred-work.md) (`E25`, never `E29` broad refactor or
   `E05` test weakening), and re-verify on `HEAD` (`E07`).
- [Simplicity Lens](../lenses/simplicity.md), [Scope Integrity Lens](../lenses/scope-integrity.md),
  [Laziness Protocol](../principles/laziness-protocol.md), [Subtract Before Add](../principles/subtract-before-add.md),
  [Policies](../principles/policies.md), [Contract Schema](../schemas/contract.schema.json),
  `skills/review-work/SKILL.md`, `skills/execute-work/SKILL.md`, `tools/lib/scope/review.mjs`
