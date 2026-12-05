# Stackpowers Evaluation Suite (`E01`–`E32`)

Deterministic control evaluations, baseline framework comparisons, and live host session transcripts for Stackpowers.

## Structure

- [`scenarios.json`](scenarios.json) — Declarative metadata for all 32 evaluation scenarios (`E01`–`E32`) mapped from `06-evals-and-build-plan.md` across tiers `structural`, `M0`–`M6`, and `all`.
- [`../tools/lib/eval-runner.mjs`](../tools/lib/eval-runner.mjs) — Zero-dependency deterministic runner invoked via `node bin/sp.mjs eval run|list`. Executes real checks against `fixtures/` and `tools/lib/*.mjs` without mutating the target repository.
- [`baseline-comparison.mjs`](baseline-comparison.mjs) & [`records/baseline-comparison.json`](records/baseline-comparison.json) — Deterministic guardrail ablation (`baseline_unit_only` executing `node --test` vs `stackpowers` deterministic tools across `mini-app-csv`, `multi-task-repo`, and `shipping-repo`), paired with a file-cited static `capability_audit` and honest `not-executed` / `"unavailable"` telemetry for `superpowers` and `pstack` (not executed live without controlled LLM trials).
- [`live-host-runner.mjs`](live-host-runner.mjs) & [`transcripts/summary.json`](transcripts/summary.json) — Hermetic live host runner executing real sessions against isolated temporary git repositories (`codex`, `agy`, `claude`).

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
