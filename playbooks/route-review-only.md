# Review-Only Route Playbook

Audit a diff, PR, or module (`review PR`, `audit diff`, `inspect changes`) strictly read-only with grounded, lens-separated findings and zero edits.

## Applicability & Skip Rules
- **Route ID:** `review-only` ([routes.md](../skills/using-stackpowers/references/routes.md))
- **Rigor:** `direct` (`E01`) to `verified` ([rigor-modes.md](../skills/using-stackpowers/references/rigor-modes.md)).
- **Write Boundary:** `none` (`write_allowed: false`, `E15`); endpoint `review`.
- **Skip heavy lenses when:** Small localized `direct` diff (`E01`).

## Roles & Authority
- [Reviewer](../roles/reviewer.md) audits diff & proof using `T0` helpers (`E21`).
- Never escalate `review` into edits, branches, merges, or new scope (`E13`, `E15`, `E29`).

## Steps
1. **Preflight (`T0`, `E21`):** Compare `git diff <base>...HEAD` against request. If no active contract exists, skip `sp scope review` and `sp gate evaluate`, do not create `.stackpowers/contract.json`, report missing
   contract/proof, and stay read-only. If active:
   - Run `sp scope review --contract .stackpowers/contract.json --base <base> --head HEAD --repo . --json`.
   - With a receipt, run `sp gate evaluate --contract .stackpowers/contract.json --receipt .stackpowers/receipt.json --repo . --json`.
     Findings are not permission to edit.
2. **Select lenses (`E12`):** Always check [scope-integrity.md](../lenses/scope-integrity.md) (`E02`),
   [correctness.md](../lenses/correctness.md), and [verification-gap.md](../lenses/verification-gap.md) (`E05`, `E07`).
   Conditionally add:
   - [intent-alignment.md](../lenses/intent-alignment.md) (uncertain intent)
   - [regression-blast-radius.md](../lenses/regression-blast-radius.md) / [blast-radius.md](blast-radius.md) (`E20`)
   - [security.md](../lenses/security.md) (auth/untrusted input, `E20`)
   - [performance.md](../lenses/performance.md) (hot paths, `E18`)
   - [architecture.md](../lenses/architecture.md) / [simplicity.md](../lenses/simplicity.md) / [deslop.md](deslop.md)
     honoring `E17` refactor fairness
3. **Emit verdicts (`E12`):** Separate `## <Lens>` section (`PASS | FAIL | INCONCLUSIVE | BLOCKED`) per lens;
   classify findings as `blocker`, `suggestion`, or `deferred` with `file:line` evidence (`E31`).
4. **Defer extras (`E25`):** Report unrelated notes in reply; do not create a file or promote suggestions to blockers.

## 2-Stage Subagent Review
Run two isolated passes so style feedback never masks contract violations (`E12`, `E21`):

| Stage | Focus | Pass Gate | On Fail |
|---|---|---|---|
| **Stage 1: Spec Compliance** | Diff vs `contract.intent`, `acceptance[]`, `non_goals[]`, `allowed_paths` (`E02`), missing/weakened proof (`E05`, `E07`) | Every requirement satisfied; zero unauthorized edits | Stop & report `blocker`; skip Stage 2 polish |
| **Stage 2: Code Quality** | Correctness, blast radius (`E20`), security, perf (`E18`), simplicity (`E17`) | No concrete defect in changed callers | Tag `blocker` / `suggestion` / `deferred` (`file:line`) |

## Exit & References
- Grounded `## <Lens>` packet, zero modified files, stop at `review` (`E13`, `E15`).
- [policies.md](../principles/policies.md), [deferred-work.md](../templates/deferred-work.md),
  [contract.schema.json](../schemas/contract.schema.json), `skills/review-work/SKILL.md`,
  `tools/lib/scope-diff.mjs`
