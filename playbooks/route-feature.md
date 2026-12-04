# Feature Route Playbook

Deliver requested features (`add`, `build`, `implement`, `create`) as context-sized vertical slices with explicit contracts, real-product verification, and scope integrity.

## Applicability & Skip Rules
- **Route ID:** `feature` ([11 Adaptive Routes](../skills/using-stackpowers/references/routes.md))
- **Minimum / Default Rigor:** `direct` (tiny obvious edit `E01`) -> `verified` (standard vertical slice) -> `engineered` (uncertain interfaces, large data/latency, or multi-tenant permissions `E28`).
- **Write Boundary:** Contract-scoped vertical slice within `contract.scope.allowed_paths` (`E02`).
- **Endpoint:** `implement-and-verify` (or explicit `plan` / `accepted` / `merge-ready` when authorized, `E13`).
- **Skip ceremony when:** Change is trivial/localized (`direct` `E01`) — skip spikes, architecture docs, formal verification, and multi-lens panels.

## Roles & Authority
- **Primary Roles:** [Architect](../roles/architect.md) (`engineered`+ boundaries), [Worker/Owner](../roles/worker-owner.md) (slice implementation), [Verifier](../roles/verifier.md) (real-path proof), [Reviewer](../roles/reviewer.md) (`verified`+ scope/quality audit).
- **Boundary Note:** Never silently advance `accepted` -> `merge-ready` -> `merged` (`E13`), and never mutate `contract.intent` during replanning (`E16`).

## Conditional Steps
1. **Size rigor by repo context (`E28`):** Apply [Adaptive Router](../skills/using-stackpowers/references/adaptive-router.md) — e.g., scale a "search bar" from `direct`/`verified` on an in-memory filter, to `verified` over an existing API, to `engineered` when touching large-table latency (`E18`) or permission-sensitive data (`E20`).
2. **Frame contract & clarify ambiguity (`frame-task`):** **Skip full doc on `direct` (`E01`).** Otherwise run `frame-task` (`skills/frame-task/SKILL.md`) to lock `intent`, `non_goals[]`, `invariants[]`, `acceptance[]`, and `endpoint` ([contract.schema.json](../schemas/contract.schema.json)), clarifying blocking ambiguity (`E18`) without inventing SLAs.
3. **Design architecture (`engineered`+ only):** **When** interfaces, state ownership, or feasibility are uncertain, invoke `design-architecture` (`skills/design-architecture/SKILL.md`), [Architecture Spike](architecture-spike.md), or [Compare Solutions](compare-solutions.md); apply [Formal Verification](formal-verification.md) only for high-risk stateful/auth invariants.
4. **Design real-product proof (`design-verification`):** At `verified`+, derive checks from `contract.acceptance[]` via `design-verification` (`skills/design-verification/SKILL.md`) or [Create Verifier](create-verifier.md) (`E06`).
5. **Implement smallest vertical slice (`execute-work`):** Build via `execute-work` (`skills/execute-work/SKILL.md`), using [Test-Driven Development](test-driven-development.md) where unit/contract behavior fits and rejecting speculative registries/caches/formats (`E02`, [Laziness Protocol](../principles/laziness-protocol.md)).
6. **Review & gate (`review-work` + `sp gate evaluate`):** At `verified`+, audit diff via `review-work` (`skills/review-work/SKILL.md`) using [Intent Alignment Lens](../lenses/intent-alignment.md), [Scope Integrity Lens](../lenses/scope-integrity.md), [Correctness Lens](../lenses/correctness.md), and [Deslop](deslop.md) (plus [Blast Radius](blast-radius.md) / [Security Lens](../lenses/security.md) when shared APIs or permissions change, `E20`); validate fresh receipt (`E07`) via `node bin/sp.mjs gate evaluate`.

## Scope & Non-Duplication Boundaries
- Log unrelated improvements to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`).
- Reading principles/lenses never authorizes unrequested abstractions or rewrites (`E29`).

## Exit Criteria & Evidence
- All `contract.acceptance[]` and `invariants[]` pass on real product paths (`E06`) at current `HEAD` SHA (`E07`), zero speculative `Extra` scope (`E02`), and `sp gate evaluate` passes at `verified`+.
- **Stop:** Terminate at `contract.endpoint` (`E13`).

## Canonical References
- [Adaptive Router](../skills/using-stackpowers/references/adaptive-router.md), [11 Adaptive Routes](../skills/using-stackpowers/references/routes.md), [5 Progressive Rigor Modes](../skills/using-stackpowers/references/rigor-modes.md)
- [Architecture Spike](architecture-spike.md), [Compare Solutions](compare-solutions.md), [Create Verifier](create-verifier.md), [Test-Driven Development](test-driven-development.md), [Formal Verification](formal-verification.md), [Blast Radius](blast-radius.md), [Deslop](deslop.md)
- [Intent Alignment Lens](../lenses/intent-alignment.md), [Scope Integrity Lens](../lenses/scope-integrity.md), [Correctness Lens](../lenses/correctness.md), [Security Lens](../lenses/security.md)
- [Laziness Protocol](../principles/laziness-protocol.md), [Cross-Cutting Policies](../principles/policies.md), [Contract Schema](../schemas/contract.schema.json)
- Canonical skills (M2.3+): `frame-task` (`skills/frame-task/SKILL.md`), `design-architecture` (`skills/design-architecture/SKILL.md`), `design-verification` (`skills/design-verification/SKILL.md`), `execute-work` (`skills/execute-work/SKILL.md`), `review-work` (`skills/review-work/SKILL.md`)
