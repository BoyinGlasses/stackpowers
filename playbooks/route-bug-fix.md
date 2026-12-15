# Bug Fix Route Playbook

Diagnose and repair defects (`broken`, `error`, `failing`, `bug`, `regression`) with a minimal causal fix and real-product regression proof, scaling rigor from `direct` for trivial typos to `verified`+ for behavioral faults.

## Applicability & Skip Rules
- **Route ID:** `bug-fix` ([11 Adaptive Routes](../skills/using-stackpowers/references/routes.md))
- **Minimum / Default Rigor:** `direct` (trivial localized typos `E01`) scaling to `verified` (standard behavioral bugs) or `engineered` (concurrency, security, or cross-module failures).
- **Write Boundary:** Minimal causal fix + targeted regression proof within `contract.scope.allowed_paths` (`E02`).
- **Endpoint:** `implement-and-verify` (or explicit `accepted` / `merge-ready` when authorized).
- **Skip heavy steps when:** Defect is a single obvious localized edit (`direct` `E01`) — skip formal framing docs, architecture spikes, and multi-lens panels; run minimal direct check and finish.

## Roles & Authority
- **Primary Roles:** [Worker/Owner](../roles/worker-owner.md) implements repair; [Verifier](../roles/verifier.md) confirms real-path repro & regression proof; [Reviewer](../roles/reviewer.md) audits scope & correctness at `verified`+.
- **Boundary Note:** Owner cannot weaken or delete failing tests (`E05`, `tools/lib/gate.mjs`), nor silently alter `verifier` harnesses to mask product faults (`E04`).

## Conditional Steps
1. **Frame bug scope (`frame-task`):** **Skip full doc on `direct` (`E01`).** At `verified`+, generate or bind `.stackpowers/contract.json` (`sp contract init`), `non_goals[]`, and `allowed_paths` via `frame-task` (`skills/frame-task/SKILL.md`).
2. **`Verify-Existing-Fix` & `Double-Repro` on real path (`E06`):** Check recent `git log` / commits first to confirm the defect was not already fixed upstream; then reproduce the exact failure symptom **twice** through the real CLI/UI/API driver ([Systematic Debugging](systematic-debugging.md)) and trace the causal `file:line` boundary ([boundary-discipline.md](../principles/boundary-discipline.md) — never mask internal corruption with `if (!x) return`).
3. **Check shared impact (`E20`):** **When** the fix touches shared exports, schemas, or access-control guards, execute [Blast Radius](blast-radius.md).
4. **Implement minimal causal repair & `base-red` probe (`execute-work`):** Pair with [Test-Driven Development](test-driven-development.md) or real-path `T0` driver ([Create Verifier](create-verifier.md), `E06`), and confirm `node bin/sp.mjs verify fault-probe --driver <path> --mode base-red --repo <dir> --json` fails by assertion (not syntax/import crash) on `base` and passes on `HEAD`.
5. **Enforce 2-Fail Premise Trap (`E03`):** **If** 2 attempts sharing the same premise fail the same gate, stop patching and run [Attack the Premise](../principles/attack-the-premise.md) via `node bin/sp.mjs gate evaluate`.
6. **Verify & review (`review-work`):** At `verified`+, inspect diff via `review-work` (`skills/review-work/SKILL.md`) with [Correctness Lens](../lenses/correctness.md), [Scope Integrity Lens](../lenses/scope-integrity.md), and [Verification Gap Lens](../lenses/verification-gap.md); check fresh `HEAD` SHA receipt (`E07`) via `node bin/sp.mjs gate evaluate`.

## Scope & Non-Duplication Boundaries
- Unrelated bugs found during debugging go to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`).
- Reading principles/lenses never authorizes out-of-scope refactors (`E29`).

## Exit Criteria & Evidence
- Original reproduction + regression test `PASS` on current `HEAD` SHA (`E07`), zero `E05` test-weakening findings, and valid 14-field receipt (`sp evidence validate` / `sp gate evaluate`) at `verified`+.
- **Stop:** Terminate at authorized endpoint (`implement-and-verify` or `accepted`).

## Canonical References
- [Systematic Debugging](systematic-debugging.md), [Test-Driven Development](test-driven-development.md), [Blast Radius](blast-radius.md), [Create Verifier](create-verifier.md)
- [11 Adaptive Routes](../skills/using-stackpowers/references/routes.md), [5 Progressive Rigor Modes](../skills/using-stackpowers/references/rigor-modes.md)
- [Correctness Lens](../lenses/correctness.md), [Scope Integrity Lens](../lenses/scope-integrity.md), [Verification Gap Lens](../lenses/verification-gap.md)
- [Attack the Premise](../principles/attack-the-premise.md), [Laziness Protocol](../principles/laziness-protocol.md), [Cross-Cutting Policies](../principles/policies.md)
- [Worker/Owner Role](../roles/worker-owner.md), [Verifier Role](../roles/verifier.md), [Reviewer Role](../roles/reviewer.md)
- Canonical skills (M2.3+): `frame-task` (`skills/frame-task/SKILL.md`), `execute-work` (`skills/execute-work/SKILL.md`), `review-work` (`skills/review-work/SKILL.md`)
