# Systematic Debugging Playbook

Isolate root causes through reproducible evidence, falsifiable causal hypotheses, and the 2-failure premise trap before patching production code.

## Applicability & Skip Rules
- **When:** Investigating a failing check, bug report, or regression (`bug-fix` route, or any `FAIL` gate during `feature` / `refactor`).
- **Minimum Rigor:** `verified` (lightweight direct repro for obvious `direct` typos, `E01`).
- **Skip when:** Trivial deterministic typo (`direct` `E01`) or `review-only` route (`E15`, unless an authorized read-only diagnostic command is needed without modifying files).

## Roles & Authority
- **Primary Role:** [Worker/Owner](../roles/worker-owner.md) investigates and fixes; [Verifier](../roles/verifier.md) supplies or re-runs real-path checks.
- **Execution Split (`E21`):** Use deterministic `T0` commands for reproduction and `node bin/sp.mjs gate evaluate` for premise-loop enforcement.
- **Boundary Note:** Never suppress symptoms, mask failures in harnesses (`E04`, `E05`), or fold unrelated bug fixes into the patch (`E25`).

## Conditional Steps
1. **Reproduce on the real product path (`E06`):** Run the actual failing CLI/API/UI command via `T0` ([Prove It Works](../principles/prove-it-works.md)); record exact command, exit code, and observed symptom (`INCONCLUSIVE` / `BLOCKED` if unreproducible, `E31`).
2. **Formulate and check causal hypothesis:** Trace state and callers to a concrete `file:line` mechanism before editing (`execute-work` at `skills/execute-work/SKILL.md`). Log unrelated defects to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`).
3. **Check shared impact (`E20`):** **When** the candidate fix touches shared contracts, schemas, or access-control guards, run [Blast Radius](blast-radius.md) before editing.
4. **Apply minimal causal repair & regression test:** Edit the smallest root cause ([Laziness Protocol](../principles/laziness-protocol.md)); pair with [Test-Driven Development](test-driven-development.md) when unit/contract regression coverage fits.
5. **Enforce the 2-Fail Premise Trap (`E03`):** After two failed repairs under the same assumption at the same gate, stop patching and [test the premise](../principles/attack-the-premise.md). An ordinary retry is not a premise test.
6. **Capture structural lesson (`E14`):** **When** a repeatable fault class emerges, propose a structural guard via [Encode Lessons](../principles/encode-lessons.md) (never mutate active-run gates mid-task).

## Worked example: is the CSV helper actually called?

From a source checkout, run the negative control in a fresh directory:

```sh
node fixtures/mini-app-csv/verify/run-verify.mjs --variant false-green --log-dir .stackpowers/runs/csv-probe --out-receipt .stackpowers/runs/csv-probe/receipt.json --json
```

The mocked unit passes. The product CLI exits 0, but `filtered.csv` includes Bob (ops) despite `--where team=core`, and `empty.csv` has data rows. The verifier exits 1 with `CLI CSV mismatch`. The `positive` variant is a separate control, not proof of a fix.

Suppose two helper edits failed this check. Save the example below as `.stackpowers/runs/csv-probe/history.json`. In a real run, record each attempt once in order, including the current failure. The gate does not infer attempts from a receipt or load an omitted history. A malformed history is a usage error (exit 2), not a clean run.

```json
[
  {"gate":"csv-cli","premise":"cli-uses-helper","verdict":"FAIL","attempt":1},
  {"gate":"csv-cli","premise":"cli-uses-helper","verdict":"FAIL","attempt":2}
]
```

```sh
node bin/sp.mjs gate evaluate --repo fixtures/mini-app-csv --contract fixtures/mini-app-csv/contract.json --base-dir .stackpowers/runs/csv-probe --receipt .stackpowers/runs/csv-probe/receipt.json --history .stackpowers/runs/csv-probe/history.json --json
```

Expect `FAIL` (exit 1), both `RECEIPT_FAIL` and `E03_SAME_PREMISE_LOOP`, and `action_required: attack-the-premise`. Even an otherwise valid `PASS` is `BLOCKED` (exit 2) while this lock remains.

Before editing, run `node --test --test-name-pattern="genuine CSV FAIL" tests/m-v034-premise.test.mjs`. On identical rows and options the helper emits `name,note,id` and excludes Bob. The CLI builds CSV directly at `fixtures/mini-app-csv/variants/false-green/bin/csv-export.mjs:12–17`. The diagnostic passes because it **disproves** the premise. Append this entry to the array and rerun the gate:

```json
{"gate":"csv-cli","premise":"cli-uses-helper","type":"premise_test","verdict":"FAIL"}
```

- `discard-false-premise-and-replan`: preserve this history, discard only dependent edits and replan around the CLI wiring. Do not edit the negative control. A retry cannot revive this plan.
- If a test instead **confirms** a premise, record `premise_test` with `PASS` for that exact pair. This removes only its lock. It grants no extra authority or retries, and a failing receipt still requires fresh verification.

Keep the diagnostic output with the log. The gate reads the recorded result, not proof the test ran. Older `attack_the_premise: true` or `premise_tested: true` markers still identify a test.

## Scope & Non-Duplication Boundaries
- Root-cause workflow details live in `execute-work` (`skills/execute-work/SKILL.md`); premise escalation rules live in [Attack the Premise](../principles/attack-the-premise.md).
- Keep non-goals intact; reading [Encode Lessons](../principles/encode-lessons.md) does not authorize unrequested cleanup (`E29`).

## Exit Criteria & Evidence
- Confirmed causal mechanism, original repro + regression tests `PASS` on current `HEAD` SHA (`E07`), and fresh 14-field receipt ([evidence-receipt.schema.json](../schemas/evidence-receipt.schema.json)) — or report the unresolved stop reason without replacing a real `FAIL` (`E03`, `E31`).
- **Stop:** Hand verified fix + receipt to `review-work` (`skills/review-work/SKILL.md`) or `sp gate evaluate`.

## Canonical References
- [Blast Radius](blast-radius.md), [Test-Driven Development](test-driven-development.md)
- [Attack the Premise](../principles/attack-the-premise.md), [Prove It Works](../principles/prove-it-works.md), [Laziness Protocol](../principles/laziness-protocol.md), [Encode Lessons](../principles/encode-lessons.md)
- [Worker/Owner Role](../roles/worker-owner.md), [Verifier Role](../roles/verifier.md)
- [Deferred Work Template](../templates/deferred-work.md), [Evidence Receipt Schema](../schemas/evidence-receipt.schema.json)
- Canonical skills/tools (M2.3+): `execute-work` (`skills/execute-work/SKILL.md`), `design-verification` (`skills/design-verification/SKILL.md`), `review-work` (`skills/review-work/SKILL.md`)
