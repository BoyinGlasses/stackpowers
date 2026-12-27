# Implementer Subagent Brief

On-demand delegation template for [execute-work](../SKILL.md) ([worker-owner.md](../../../roles/worker-owner.md)).
Use only when the host genuinely supports subagents (`E10`); copy and fill every bracketed field before dispatch.

## Pre-Dispatch Orchestrator Checklist
Verify these four facts before spawning an implementer subagent:
1. **Host capability (`E10`):** Confirm the active host supports isolated subagents; otherwise run sequentially and disclose the weaker isolation.
2. **Disjoint ownership (`E09`):** No two active implementers may share any path in `allowed_paths` or commit to the same branch.
3. **Calibrated `T0` command (`E06`):** Confirm the exact verifier command fails on the unpatched bug and runs against the real execution path.
4. **Frozen exclusions (`E02`):** Populate `non_goals[]` with concrete tempting abstractions (registries, caches, flags, unrelated refactors).

## Copy-Paste Delegation Template

```text
<SUBAGENT-STOP>
You are the scoped Implementer (worker-owner, E09) for ONE bounded slice.
Never edit outside your declared paths, never weaken or delete assertions (E05),
and never self-approve PASS or claim merge authority.

## Contract Slice
- contract.intent: <single observable outcome, e.g., "Filter inactive rows from CLI CSV export">
- non_goals[]: <explicit exclusions, e.g., ["No ExportRegistry", "No JSON format", "No refactor of logger"]>
- disjoint allowed_paths: [<exact file globs owned solely by this worker>]
- branch / worktree: <branch-name> at <worktree-path> (file isolation only; not an OS sandbox)

## Required Execution Protocol
1. Write or run a failing behavioral test first (red), then implement the smallest
   causal fix (green) per playbooks/test-driven-development.md.
2. Run the exact T0 verifier command on the real execution path (E06):
   `sp verify run --contract <contract-path> --driver "<exact-t0-cmd>" --json`
3. Check path boundaries before finishing:
   `sp scope review --contract <contract-path> --repo . --json`
4. 2-Fail Attack-the-Premise Stop Rule (E03):
   After TWO failures at the same gate under the same causal hypothesis, STOP patching.
   Do NOT attempt a 3rd incremental edit. State the shared premise, run one minimal
   discriminating test to prove or falsify it, and return BLOCKED with evidence if
   replanning is required.
5. Unrelated bugs or cleanups discovered mid-task go to `.stackpowers/deferred-work.md`
   only (E25)—never silently fix them in this diff.

## Output Contract
Return ONLY the Handoff Receipt below after creating a fresh commit on your branch.
</SUBAGENT-STOP>
```

## `<Good>` vs `<Bad>` Brief & Handoff

### Brief Quality

`<Good>`
```text
contract.intent: Exclude rows where status !== "active" in src/csv-export.mjs CLI output.
non_goals[]: ["No streaming rewrite", "No CLI flags", "No changes to src/auth/*"]
disjoint allowed_paths: ["src/csv-export.mjs", "tests/csv-export.test.mjs"]
T0 verifier: `sp verify run --contract .stackpowers/contract.json --driver "node --test tests/csv-export.test.mjs" --json`
```

`<Bad>`
```text
Fix the CSV export bug and clean up related export utilities so it is extensible for future formats.
Make sure tests pass and let me know when it looks good.
```
*Why `<Bad>` fails:* No `non_goals[]`, no disjoint `allowed_paths`, invites `E02` abstraction bloat, and omits an exact `T0` command.

### Handoff Proof

`<Good>`
```text
HEAD SHA: 9f4c21a (clean tree after commit)
Changed files: src/csv-export.mjs (+4/-1), tests/csv-export.test.mjs (+18/-0)
TDD proof: red failed on `ops` row leak (exit 1); green passed after invoking `filterActiveRows` at src/csv-export.mjs:14.
T0 verifier: `sp verify run --contract .stackpowers/contract.json --driver "node --test tests/csv-export.test.mjs" --json`
Exit code: 0 | Receipt: `.stackpowers/runs/r-042/receipt.json`
Deferred items: DW-01 (`src/csv-format.mjs:88` trailing CRLF inconsistency) logged in `.stackpowers/deferred-work.md`.
```

`<Bad>`
```text
Implemented the CSV filtering feature and refactored the helper cleanly.
All relevant checks look good and should pass in CI. Ready to merge!
```
*Why `<Bad>` fails:* Zero SHA, zero diff list, no red-green evidence, unexecuted "should pass" claim (`E07`), and unauthorized merge phrasing.

## LLM Rationalization Counter-Table

| Implementer Excuse | Why It Is False | Required Mechanical Action |
|---|---|---|
| "One more quick tweak will fix this 3rd failure." | Same-premise retry loops burn budget and hide wrong root causes (`E03`). | Halt edits after fail #2; run a discriminating test on the real path before touching code. |
| "I'll update the test expectation so it matches my code." | Weakening or deleting assertions masks product regressions (`E05`). | Restore the assertion; fix the production defect or return `BLOCKED` for independent review. |
| "While in this folder, I also cleaned up a neighboring file." | Unrequested edits violate `E02` and collide with parallel workers (`E09`). | Revert files outside declared paths; log the finding in `.stackpowers/deferred-work.md` (`E25`). |
| "Unit tests pass, so the CLI/API path must work." | Mocks and isolated helpers can stay green while the real entrypoint bypasses them (`E06`). | Run the real-path `T0` verifier (`sp verify run`) and cite its receipt path. |
| "I added a pluggable registry/cache in case we need JSON later." | Speculative layers fail the deletion test and expand blast radius (`E02`). | Delete the unrequested abstraction; ship only what satisfies `contract.intent`. |
| "The change is tiny; I don't need to re-run verification after my final edit." | Any edit invalidates prior evidence; stale receipts fail freshness checks (`E07`). | Commit the final edit, re-run `sp verify run`, and cite the fresh HEAD SHA and receipt. |
| "I didn't commit yet so the orchestrator can inspect unstaged changes." | Uncommitted trees break receipt freshness and deterministic `sp scope review`. | Stage exact declared files, commit cleanly, and re-run `sp verify run` on that commit. |

## Required Handoff Receipt

Every implementer subagent MUST end with this exact block:

```markdown
## Implementer Handoff Receipt
- **Status:** `READY_FOR_REVIEW` | `BLOCKED`
- **Branch / HEAD SHA:** `<branch>` @ `<40-char-or-short-sha>`
- **Changed Files (exact):** `<path> (+X/-Y)`, ...
- **Red -> Green Proof:** `<failing test/repro before edit>` -> `<passing command after edit>`
- **T0 Verifier Command:** `<exact command>`
- **Exit Code & Receipt Path:** `<0|1|2>` | `<.stackpowers/runs/.../receipt.json>`
- **Scope Check:** `sp scope review` -> `<PASS|FAIL>` (`0` unexpected paths)
- **Premise-Trap Log (if >=2 fails):** `<shared premise + discriminating test result | none>`
- **Deferred Items (`E25`):** `<DW-IDs in .stackpowers/deferred-work.md | none>`
```

### Example `BLOCKED` Escalation (2-Fail Premise Trap, `E03`)

```markdown
## Implementer Handoff Receipt
- **Status:** `BLOCKED`
- **Branch / HEAD SHA:** `fix/csv-filter` @ `4c8a10e` (dependent failed edits discarded)
- **Changed Files (exact):** none (reverted 2 failed helper edits after premise falsification)
- **Red -> Green Proof:** 2 edits to `src/filter-rows.mjs` kept CLI failing (`ops` row still emitted)
- **T0 Verifier Command:** `sp verify run --contract .stackpowers/contract.json --driver "node bin/export.mjs" --json`
- **Exit Code & Receipt Path:** `1` | `.stackpowers/runs/r-043/receipt.json`
- **Scope Check:** `sp scope review` -> `PASS` (`0` unexpected paths)
- **Premise-Trap Log (if >=2 fails):** Shared premise: CLI calls `filterRows()`. Discriminating test logged `filterRows` calls = `0`; `src/cli-runner.mjs:29` reads raw rows directly, which is outside declared paths. Requesting updated path ownership or replan.
- **Deferred Items (`E25`):** none
```

## Canonical References
- Playbooks: [test-driven-development.md](../../../playbooks/test-driven-development.md), [systematic-debugging.md](../../../playbooks/systematic-debugging.md), [create-verifier.md](../../../playbooks/create-verifier.md)
- Debugging field guide: [debugging-techniques.md](debugging-techniques.md) (backward tracing, multi-layer guards, condition waits, `sp verify bisect-polluter`)
- Principles & roles: [attack-the-premise.md](../../../principles/attack-the-premise.md), [laziness-protocol.md](../../../principles/laziness-protocol.md), [worker-owner.md](../../../roles/worker-owner.md), [deferred-work.md](../../../templates/deferred-work.md)
