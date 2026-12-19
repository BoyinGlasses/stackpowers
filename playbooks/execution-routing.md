# Execution Routing Playbook

Route steps across deterministic `T0` tools and semantic actors using host capabilities, context affinity, independence rules, and codemod checks (`E05`, `E10`, `E21`, `E30`).

## Apply / Skip
- **When:** Splitting deterministic vs LLM steps, isolating actors, or checking host capabilities (`verified`+).
- **Skip:** Single-turn `direct` edits (`E01`) or inline read-only queries (`E15`).

## Roles & Authority
- [Orchestrator](../roles/orchestrator.md) sets split/gather plan; [Worker/Owner](../roles/worker-owner.md), [Verifier](../roles/verifier.md), [Reviewer](../roles/reviewer.md).
- Deterministic checks run at `T0` (`E21`); never invent `subagents_via_sp_cli` or `background_wake_daemon` (`E10`).

## Steps
1. **Preflight (`sp route-preflight`):** Run `sp route-preflight --prompt "<request>" [--repo <dir>] [--host <name>] --json`.
   If `clarification_needed === true` or host is `unverified-live`/`unsupported`, disclose honestly (`E10`).
2. **Split vs Gather:**
   - Split `tool` from `agent` (`E21`): run `sp` checks deterministically.
   - Split actors for independence (`E05`) when `independent_required === true` or write/merge boundaries differ.
   - Gather compatible read-only review lenses over shared diff + contract, keeping separate `## <Lens>` verdicts (`E12`).
3. **Compile context (`sp context compile`):** Pass bounded briefs ([checkpoint-resume.md](checkpoint-resume.md), [context-discipline.md](../principles/context-discipline.md)). Reading references never widens scope (`E29`).
4. **Mechanical edits (`E30`):** Route uniform N-file edits to 1 tested `T0` codemod instead of N workers.
5. **Host degradation (`E10`, `adapters/MATRIX.md`):**
   - No native subagents -> run sequential `Worker -> Verifier -> Reviewer` turns (or `BLOCKED` if parallel isolation required).
   - `git worktree` isolates files only, not an OS sandbox.
   - Cross-harness CLI dispatch uses [cross-harness-swarm.md](cross-harness-swarm.md) (`sp swarm`).

## References
- [adaptive-router.md](../skills/using-stackpowers/references/adaptive-router.md),
  [routes.md](../skills/using-stackpowers/references/routes.md),
  [model-routing.md](model-routing.md), [build-the-lever.md](../principles/build-the-lever.md),
  [verifiable-units.md](../principles/verifiable-units.md), [policies.md](../principles/policies.md),
  [execute-work](../skills/execute-work/SKILL.md), [review-work](../skills/review-work/SKILL.md),
  `adapters/MATRIX.md`, `tools/lib/trigger-lint.mjs`
