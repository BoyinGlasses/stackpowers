# Investigation Route Playbook

Answer technical questions ("explain", "why", "how", "trace", "analyze") with grounded `file:line` and read-only command evidence—without editing files or escalating into unrequested refactors.

## Applicability & Skip Rules
- **Route ID:** `investigation` ([11 Adaptive Routes](../skills/using-stackpowers/references/routes.md))
- **Minimum / Default Rigor:** `direct` (scales to `verified` only if read-only diagnostic reproduction is required; [Rigor Modes](../skills/using-stackpowers/references/rigor-modes.md)).
- **Write Boundary:** `none` (`write_allowed: false`, `E15`) — zero product, test, or config edits.
- **Endpoint:** `explain` ([Contract Schema](../schemas/contract.schema.json)).
- **Skip when:** User explicitly authorizes code modification (re-route to `bug-fix`, `feature`, or `refactor`) or PR/diff critique (`review-only`).

## Roles & Authority
- **Primary Role:** [Verifier](../roles/verifier.md) / investigator read-only mode (or [Architect](../roles/architect.md) for boundary/ownership analysis).
- **Boundary Note (`E15`, `E29`):** Never silently escalate `explain` into edits, branches, or unrequested cleanups; role prose does not replace host file-permission controls.

## Conditional Steps
1. **Confirm `explain` endpoint and scope:** Read the question via [Using Stackpowers](../skills/using-stackpowers/SKILL.md) (or `node bin/sp.mjs route-preflight --prompt "<text>" --json`); keep zero-write boundary active.
2. **Inspect targeted files (`E22`):** Read only the directly relevant symbols, callers, configs, and schemas—avoid speculative repo-wide dumps.
3. **Run read-only diagnostics (`T0`, `E15`):** **When** runtime behavior or git history is asked, run strictly read-only commands (`git log`, `git diff`, `node --test`, read-only CLI probes) capturing exact stdout and exit status.
4. **Separate observed facts from hypotheses (`E31`):** Cite exact `file:line` spans and command outputs; mark unverified paths or missing telemetry as unverified / `"unavailable"` (`E18`).
5. **Defer incidental discoveries (`E25`):** **If** unrelated bugs or cleanup opportunities appear, mention them briefly or note them for `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md))—do **not** fix them (`E29`).

## Scope & Non-Duplication Boundaries
- No mandatory contract files, spikes, TDD cycles, or multi-lens review panels (`E01`).
- Reading [Cross-Cutting Policies](../principles/policies.md) or any principle guides explanation clarity only (`E29`).

## Exit Criteria & Evidence
- Direct answer grounded in verified `file:line` citations and read-only command output, with zero modified tracked files (`git status` unchanged).
- **Stop:** Terminate at `explain` endpoint.

## Canonical References
- [Using Stackpowers](../skills/using-stackpowers/SKILL.md), [11 Adaptive Routes](../skills/using-stackpowers/references/routes.md), [5 Progressive Rigor Modes](../skills/using-stackpowers/references/rigor-modes.md)
- [Prove It Works](../principles/prove-it-works.md), [Cross-Cutting Policies](../principles/policies.md), [Context Discipline](../principles/context-discipline.md)
- [Verifier Role](../roles/verifier.md), [Architect Role](../roles/architect.md)
- [Deferred Work Template](../templates/deferred-work.md), [Contract Schema](../schemas/contract.schema.json)
