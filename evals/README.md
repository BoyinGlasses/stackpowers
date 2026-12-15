# Stackpowers Evaluation Suite (`E01`–`E32`)

Deterministic control evaluations, baseline framework comparisons, and live host session transcripts for Stackpowers.

## Structure

- [`scenarios.json`](scenarios.json) — Declarative metadata for all 32 evaluation scenarios (`E01`–`E32`) mapped from `06-evals-and-build-plan.md` across tiers `structural`, `M0`–`M6`, and `all`.
- [`../tools/lib/eval-runner.mjs`](../tools/lib/eval-runner.mjs) — Zero-dependency deterministic runner invoked via `node bin/sp.mjs eval run|list`. Executes real checks against `fixtures/` and `tools/lib/*.mjs` without mutating the target repository.
- [`baseline-comparison.mjs`](baseline-comparison.mjs) & [`records/baseline-comparison.json`](records/baseline-comparison.json) — Deterministic guardrail ablation (`baseline_unit_only` executing `node --test` vs `stackpowers` deterministic tools across `mini-app-csv`, `multi-task-repo`, and `shipping-repo`), paired with a file-cited static `capability_audit` and honest `not-executed` / `"unavailable"` telemetry for `superpowers` and `pstack` (not executed live without controlled LLM trials).
- [`records/pilot-0.3.8.json`](records/pilot-0.3.8.json) — Frozen 18-session behavioral evaluation pilot specification (3 conditions × 2 natural scripts: Vietnamese Search & CSV × 3 fresh independent runs, `paid_spend_authorized: false`, all live sessions honestly marked `not-executed` with `"unavailable"` telemetry, E28 router-only caveat, grader isolation, safety-violation veto, and explicit 4-way separation of `deterministic_cli`, `simulated`, `live`, and `not-executed` evidence).
- [`live-host-runner.mjs`](live-host-runner.mjs) & [`transcripts/summary.json`](transcripts/summary.json) — Hermetic live host runner executing isolated sessions against temporary git repositories (`codex`, `agy`, `claude`), dynamically staging all skills under `skills/`, isolating Claude via `--setting-sources ""`, preserving `exit_code: null` with `timed_out: true` on timeouts, and requiring a clean `git commit` before commit-bound Codex receipts.

## Verification Scope & Caveats (`E10`)

- **Deterministic `T0` baseline ablation (`eval baseline`):** `sp eval baseline` compares plain `node --test` (`baseline_unit_only`) against Stackpowers' deterministic `T0` CLI guardrails. Upstream frameworks (`superpowers` and `pstack`) remain `not-executed` until controlled live LLM A/B trials run.
- **Orchestration & shipping verification:** `sp graph`, `sp task`, and `sp integration` are currently verified via deterministic `T0` CLI tests and local git repositories; live multi-subagent host sessions and remote GitHub/GitLab forge PR/CI integration remain unverified in the offline environment.
- **Live transcript snapshot (`transcripts/summary.json`):** Recorded at commit `481c5a6` (`codex` and `agy` passed local CLI checks while `claude` recorded `verdict: "BLOCKED"` on `401 authentication_failed`, following `BLOCKED != PASS`, keeping Claude at `manifest-and-hook-validated`). A fresh rerun with valid credentials and isolated plugin loading is required at current `HEAD`.
- **Behavioral pilot (`records/pilot-0.3.8.json`):** Freezes natural prompts, controls, grading rubric, randomization, contamination flags, safety veto, and budget caps for 18 live sessions without authorizing paid spend (`status: "not-executed"`). Conditional 0.4–0.6 experiments are tracked separately and do not gate 0.3.x closure.
- **Packaged bundle behavior:** `unified/` bundles `evals/` and `fixtures/` so `sp eval` works standalone; lean per-host bundles (`hosts/*`) omit `evals/` and return `exit 2` (`BLOCKED`) when `sp eval` is invoked.

## CLI Usage

```bash
node bin/sp.mjs eval list --json
node bin/sp.mjs eval run --tier structural --json
node bin/sp.mjs eval run --tier M1 --json
node bin/sp.mjs eval run --tier all --json
node bin/sp.mjs eval baseline --json
```

## Telemetry Honesty

All records conform to [`../schemas/eval-result.schema.json`](../schemas/eval-result.schema.json). Any unmeasured or host-omitted token or cost field is recorded literally as `"unavailable"` rather than `0` or `null`.
