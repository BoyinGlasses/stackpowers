# Model & Reasoning Routing Playbook

Separate deterministic `T0` execution from semantic `T1`–`T4` judgment, reuse valid independent evidence, compare full accepted-task cost, and enforce honest host-capability degradation (`E10`, `E11`, `E21`, `E24`).

## Applicability & Skip Rules
- **When:** Planning execution tiers for multi-step workflows, deciding whether to invoke an LLM vs. a deterministic `T0` script, evaluating evidence reuse, or comparing model/retry strategies (`verified`+ rigor).
- **Minimum Rigor:** `verified` (scales to `engineered` / `orchestrated` / `product-engineering` when routing across subagents or evaluating cost).
- **Skip when:** Single-turn `direct` edits (`E01`) with a single active host model and zero subagent or verifier fan-out.

## Roles & Authority
- **Primary Roles:** [Orchestrator](../roles/orchestrator.md) (selects `T0`–`T4` step tier via `sp budget route`) and [Evaluator](../roles/evaluator.md) (audits full accepted-task cost via `sp budget report`).
- **Execution Split (`E21`):** Skill boundaries are not model boundaries. Deterministic checks, builds, schema validation, and git SHA scans MUST execute as `T0` tools (`executor: "tool"`, `model_required: false`) rather than semantic LLM steps.
- **Boundary Note:** Never hardcode vendor model IDs or fabricate host model-switching capabilities that the active host does not expose (`E10`, `adapters/MATRIX.md`).

## Conditional Steps
1. **Run deterministic `T0` routing check (`sp budget route`):** Classify each step as `tool` vs. `semantic` and `risk` (`low | med | high`) using `tools/lib/budget.mjs`:
   ```bash
   node bin/sp.mjs budget route --step-type <tool|semantic> --risk <low|med|high> [--host <name>] [--escalate] [--metrics <path>] [--receipt <path>] [--contract <path>] [--repo <dir>] --json
   ```
   - **`tool` steps (`E21`):** Always route to `T0` (`executor: "tool"`, `model_required: false`). Running known tests, linters, or `sp` checks never requires a reasoning model.
   - **`semantic` steps:** Route by task risk and concrete uncertainty — `low` -> `T1` (fast bounded extraction/pattern-following), `med` -> `T2` (standard implementation/targeted review), `high` -> `T3` (deep architecture, tricky debugging, verifier design, ambiguous scope), and `--risk high --escalate` -> `T4` (expert escalation on **concrete unresolved uncertainty**, not blind retry counters; per `tools/lib/budget.mjs`, `--risk low --escalate` remains `T1` and `--risk med --escalate` remains `T2`).
2. **Check evidence reuse eligibility (`E24`):** Before re-running verification or review, pass `--receipt`, `--contract`, and `--repo` (plus `--head`, `--verifier-path`, `--verifier-rev` when applicable) to `sp budget route`:
   - **If `evidence_reuse.reusable === true`:** Valid `PASS` receipt matches current `HEAD` SHA, contract revision, and verifier revision (or carries valid independent `equivalence_justification`) — reuse at `T0` without redundant LLM review.
   - **If stale, `INCONCLUSIVE`, `BLOCKED`, or `FAIL`:** Re-run fresh verification or escalation (`E07`).
3. **Evaluate whole accepted-task cost (`E11`):** Never judge routing by single-call unit token price alone. Compute full `(coord + impl + verify + review + repair) / accepted` across retries:
   ```bash
   node bin/sp.mjs budget report --metrics <path> [--repo <dir>] --json
   ```
   - Track human time separately (`human_minutes`, `human_hours`) — never mix human minutes into USD/token totals ([Explain the Number](../principles/explain-the-number.md)).
   - **Strict missing telemetry (`E10`):** When host usage metrics (`tokens_in`, `tokens_out`, `cost_usd`) are absent, report `"unavailable"` — never coerce missing fields to `0` or `null`. For cross-harness runs, aggregate physical invocation rows directly via `node bin/sp.mjs budget report --ledger .stackpowers/runs/dispatch-ledger.jsonl --json` (exposes `observed_partial_cost_usd` and `missing_cost_actors[]` without double-counting retries).
4. **Enforce host capability honesty (`E10`):** Consult `adapters/MATRIX.md` for live host support:
   - If the active host lacks runtime model switching, run with the host's available model and explicitly record the limitation.
   - `--host cursor` (or unknown host) exits `2` (`status: "BLOCKED"`, `unsupported: true`, `tier: null`) without inventing tiers.
   - `--host opencode` (`unverified-live`) permits local Node `T0` `tool` steps (`exit 0`) and returns `exit 2` (`status: "BLOCKED"`, `tier: null`) for `semantic` model routing.

## Scope & Non-Duplication Boundaries
- Rigor mode definitions live in [5 Progressive Rigor Modes](../skills/using-stackpowers/references/rigor-modes.md); numeric discipline lives in [Explain the Number](../principles/explain-the-number.md) and [Build the Lever](../principles/build-the-lever.md).
- Deterministic tier and telemetry logic lives in `tools/lib/budget.mjs`; never duplicate pricing tables or hardcode vendor model names into playbooks.
- Cost analysis informs routing only and never authorizes unrelated code refactors ([Cross-Cutting Policies](../principles/policies.md), `E29`).

## Exit Criteria & Evidence
- Every deterministic check ran at `T0` (`model_required: false`), reusable independent proof (`E24`) was honored without stale `PASS` leakage (`E07`), and `sp budget report` emitted valid full-task metrics or `"unavailable"` for missing host telemetry (`E10`, `E11`).
- **Stop:** Return tier assignment, evidence reuse status, and any host capability limitations to the orchestrator or active route.

## Canonical References
- [5 Progressive Rigor Modes](../skills/using-stackpowers/references/rigor-modes.md), [Checkpoint & Resume Playbook](checkpoint-resume.md), [Cross-Harness Swarm Playbook](cross-harness-swarm.md)
- [Explain the Number](../principles/explain-the-number.md), [Build the Lever](../principles/build-the-lever.md), [Context Discipline](../principles/context-discipline.md), [Cross-Cutting Policies](../principles/policies.md)
- [Orchestrator Role](../roles/orchestrator.md), [Evaluator Role](../roles/evaluator.md)
- [Evidence Receipt Schema](../schemas/evidence-receipt.schema.json), [Contract Schema](../schemas/contract.schema.json)
- Host matrix & deterministic CLI: `adapters/MATRIX.md`, `sp budget route|report` (`tools/lib/budget.mjs`)
