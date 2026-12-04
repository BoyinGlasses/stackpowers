# Refactor Route Playbook

Restructure or simplify code (`clean up`, `simplify`, `restructure`, `extract`) while strictly preserving observable behavior, pinning contracts before editing, and enforcing `E17` refactor fairness.

## Applicability & Skip Rules
- **Route ID:** `refactor` ([11 Adaptive Routes](../skills/using-stackpowers/references/routes.md))
- **Minimum / Default Rigor:** `verified` (scales to `engineered` when crossing module boundaries or shared APIs).
- **Write Boundary:** Behavior-preserving structural changes within authorized scope; no unrequested feature additions (`E02`).
- **Endpoint:** `implement-and-verify` (or `accepted` when authorized).
- **Skip heavy design when:** Refactor is a localized private extraction with existing calibrated tests (`E01`).

## Roles & Authority
- **Primary Roles:** [Worker/Owner](../roles/worker-owner.md) executes restructuring; [Verifier](../roles/verifier.md) pins observable contracts before edits; [Reviewer](../roles/reviewer.md) verifies `E17` fairness and `E05` assertion integrity.
- **Boundary Note:** Never relax assertions, drop test cases, or alter public promises to make a refactor look green (`E04`, `E05`).

## Conditional Steps
1. **Frame invariants & compatibility (`frame-task`):** Lock preserved `contract.invariants[]`, `non_goals[]`, and external API signatures via `frame-task` (`skills/frame-task/SKILL.md`, [contract.schema.json](../schemas/contract.schema.json)).
2. **Pin observable behavior BEFORE restructuring:** Verify existing [Test Behavior](../principles/test-behavior.md) coverage on `T0`. **If** observable behavior is unpinned, build real-path characterization checks via [Create Verifier](create-verifier.md) (`E06`) before touching production modules.
3. **Choose mechanical lever when multi-file (`E30`):** **If** the refactor is a repetitive mechanical transform across many files, prefer one tested deterministic codemod/script ([Build the Lever](../principles/build-the-lever.md)) over brittle manual repetition.
4. **Restructure cleanly (`execute-work`):** Simplify ownership and delete redundant layers via `execute-work` (`skills/execute-work/SKILL.md`, [Subtract Before Add](../principles/subtract-before-add.md)).
5. **Verify blast radius & slop:** Run [Blast Radius](blast-radius.md) for any exported/shared symbols (`E20`) and [Deslop](deslop.md) to prune leftover wrappers.
6. **Review with `E17` fairness & `E05` gate (`review-work`):** Audit via `review-work` (`skills/review-work/SKILL.md`) with [Architecture Lens](../lenses/architecture.md), [Scope Integrity Lens](../lenses/scope-integrity.md), and [Simplicity Lens](../lenses/simplicity.md). **Critical (`E17`):** Do NOT reject a clean, contract-preserving refactor solely because file count or LOC delta grew; enforce `E05` against any weakened tests via `node bin/sp.mjs gate evaluate`.

## Scope & Non-Duplication Boundaries
- Unrelated bugs exposed during refactoring go to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`)—do not bundle behavioral changes into a refactor.
- Reading [Architecture Lens](../lenses/architecture.md) never authorizes expanding refactor scope beyond the contract (`E29`).

## Exit Criteria & Evidence
- Pre-refactor behavior checks + downstream consumer tests `PASS` on current `HEAD` SHA (`E07`), zero `E05` test-weakening violations, and `E17` fairness honored.
- **Stop:** Terminate at authorized endpoint (`implement-and-verify` or `accepted`).

## Canonical References
- [Create Verifier](create-verifier.md), [Blast Radius](blast-radius.md), [Deslop](deslop.md)
- [11 Adaptive Routes](../skills/using-stackpowers/references/routes.md), [5 Progressive Rigor Modes](../skills/using-stackpowers/references/rigor-modes.md)
- [Test Behavior](../principles/test-behavior.md), [Subtract Before Add](../principles/subtract-before-add.md), [Build the Lever](../principles/build-the-lever.md), [Cross-Cutting Policies](../principles/policies.md)
- [Architecture Lens](../lenses/architecture.md), [Scope Integrity Lens](../lenses/scope-integrity.md), [Simplicity Lens](../lenses/simplicity.md)
- [Worker/Owner Role](../roles/worker-owner.md), [Verifier Role](../roles/verifier.md), [Reviewer Role](../roles/reviewer.md)
- Canonical skills (M2.3+): `frame-task` (`skills/frame-task/SKILL.md`), `execute-work` (`skills/execute-work/SKILL.md`), `review-work` (`skills/review-work/SKILL.md`)
