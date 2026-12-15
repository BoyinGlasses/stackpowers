# Stackpowers release plan

**Proposed on 2026-12-13 against 0.3.1 at `1d48c0d`. All work below is open.** These are planning targets. They confer no permission to edit a user's project, call a paid model, merge, tag or publish. Current behavior is described in [architecture](../docs/architecture.md).

A user should be able to state a goal once. One agent should respect the requested boundary, exercise the actual product, change course when the evidence disagrees and leave proof another session can check. Keep the nine skills, existing hosts and plugin-only runtime through 0.3.x. Improve the skill and its corresponding executable check together.

**Start with 0.3.2 A.** Reproduce the Vietnamese read-only request and the English merge-preparation request through dry-run contract initialization. Use the [first change and decision table](design.md#1-authority-before-routing) before changing the router.

## Capacity and dependencies

The December review identified eleven release blockers (01–11), five follow-ups (12–16) and one unresolved dependency question (DEP). The tables below include the reproductions so they can be used without the original review. At the starting revision, 455 tests and E01–E32 passed despite those findings.

Each letter budgets one complete change including regression proof, review and the relevant skill or playbook. **2** means one local decision with a focused test, **3** crosses a caller boundary, **5** requires coordinated state, compatibility or recovery tests. These are relative estimates. They carry no date or staffing assumption.

| Target | Outcome | Work | Points | Prerequisites |
|---|---|---|---:|---|
| 0.3.2 | Bound authority and host decisions | A 5 + B 3 + C 2 | 10 | Existing 0.3.1 behavior |
| 0.3.3 | Bind proof to the right task and verifier | D 3 + E 5 + F 2 | 10 | A, B |
| 0.3.4 | Prove the behavior actually exercised | G 5 + H 3 + I 2 | 10 | D, E |
| 0.3.5 | Make integration status truthful | J 5 + K 3 + L 2 | 10 | A, E, H |
| 0.3.6 | Bound worker ownership, scope and retries | M 3 + N 5 + O 2 | 10 | A, D, H, I |
| 0.3.7 | Recover safely after partial integration | P 5 + Q 3 + R 2 | 10 | K, L, M, N |
| 0.3.8 | Qualify the candidate and its guidance | S 3 + T 3 + U 3 | 9 | A–R |

**Release policy.** The estimates total 69 points. Treat these as internal checkpoints while blockers remain. A completed row is not a public release. Combine milestones in one patch if needed. Never ship a known false approval to preserve a numbering plan. Fix version consistency in C before cutting any artifact. Check the [release checklist](../docs/release-and-packaging.md) on the exact candidate for every actual release.

Re-estimate after A–C using observed review cycles and test time. If a five-point item grows, split it at a passing behavior boundary and move independent work. Retain its blocked dependents. J and M can be investigated independently after their own prerequisites. Serialize edits to shared gate, graph and Swarm code. Keep a single writer on each branch.

## 0.3.2 · A request never grants more than it says

| Work | Review | Owner in the codebase | Exit evidence |
|---|---|---|---|
| A | 01 · E13/E15/E28 | `trigger-lint.mjs`, `contract-init.mjs`, authority consumers | English and Vietnamese pairs preserve review, plan and prepare-only limits through contract and hooks. An explicit in-scope fix still permits edits. Run the original search prompt on both E28 fixtures. |
| B | 11, 13 · E15 | `hooks/gate-hook.mjs` | Small and 300,000-character valid Write events produce the same denial under a review contract. Warnings preserve host discretion. Test malformed input and no active contract separately. |
| C | 16 · E23 | `tools/package-release.mjs`, release docs | Reject a mismatched version override before replacing any output. In a fresh staging directory match source SHA, package, host manifests, Codex hooks and archive hashes. Reconcile stale published counts and examples with the actual catalog. |

Guide changes belong in `using-stackpowers`, `frame-task` and `route-review-only`. Link each row of the route matrix to its playbook. A review without a contract reports the missing evidence and continues read-only. Keep deferred findings in the reply unless writing state was authorized.

## 0.3.3 · Evidence survives scrutiny

| Work | Review | Owner in the codebase | Exit evidence |
|---|---|---|---|
| D | 05 · E16 | `contract-init.mjs`, contract schema | Two prompts with identical first 42 slug characters and different goals cannot share a receipt. Repeating initialization or reusing an ID never silently replaces the active task. |
| E | 06 · E07/E24 | `evidence.mjs`, gate, hook, graph, budget and integration callers | The same commit-bound receipt with changed driver, missing declared driver or unresolved HEAD cannot authorize acceptance on any path. Keep a valid control and independent equivalence limited to its permitted scope. |
| F | 12 · E08/E10 | `checkpoint.mjs`, Stop hook | A BLOCKED checkpoint or receipt for an old task cannot stop a new task. A matching, valid blocked task may stop without acquiring PASS. Preserve the host's recursion guard. |

Update `frame-task`, `checkpoint-resume` and `finish-work` with a worked revision change and a stale pickup. Test against prior on-disk formats before changing defaults.

## 0.3.4 · A green result has a precise meaning

| Work | Review | Owner in the codebase | Exit evidence |
|---|---|---|---|
| G | 04 · E06/E19/E31 | `verifier-runner.mjs`, `gate.mjs` | With two distinct drivers, one passing and one failing, changing map order cannot produce full acceptance. A deliberately broken CSV output fails for the intended reason. Keep single-driver verification working. |
| H | 07 · E05/E12 | `dispatch.mjs`, `swarm-runner.mjs` | Quoted PASS followed by final FAIL never becomes ACCEPTED. Ambiguous verdicts and PASS with blockers cannot approve. A clean terminal PASS from an eligible reviewer still advances. |
| I | E03 | `gate.mjs`, CLI diagnostics and debugging guidance | With two failures of the same premise, no third patch before a discriminating test, including when the current receipt is FAIL. Show how to supply `--history`. A falsified premise leads to replanning. |

Use one example across `design-verification`, `create-verifier`, `execute-work`, `systematic-debugging` and `review-work`. Trace a failing CLI invocation through diagnosis, calibration and review. Show which claims remain unproved.

## 0.3.5 · Ready, merged and verified remain distinct

| Work | Review | Owner in the codebase | Exit evidence |
|---|---|---|---|
| J | 09 · E10/E26 | `integration.mjs` | Test missing required checks despite CLEAN, matching job names in distinct workflows, green file versus live red, changed head, CLOSED, DIRTY and REVIEW_REQUIRED. Compare with an eligible open PR and a genuine rerun. |
| K | 10 · E13/E32 | `task-graph.mjs`, `integration.mjs` | A head one commit ahead of trunk can be ready but cannot enter MERGED. Verify actual inclusion, then recheck after trunk advances and the branch disappears. |
| L | 15 · E09/E27 | `shipStack`, `mergeSwarm`, `ship-pr-stack` | Preserve the tested PENDING leaf compatibility for readiness inspection. Exclude it from merge candidates and from claims that the entire stack landed. Reject unresolved dependencies. |

Give `finish-work` and `route-pr-finishing` a conflict table. Preserve the existing Tier 5 compatibility test. Use local branches and simulated forge responses to test the decisions without remote writes.

## 0.3.6 · One task, one writer, bounded retries

| Work | Review | Owner in the codebase | Exit evidence |
|---|---|---|---|
| M | 02 · E02 | `evaluateWorkerScopeFence`, path helpers | Contract allows B, task allows A, worker touches A. Reject it. Also exercise narrower overlapping paths, a rename and explicit read-only scope. |
| N | 03 · E09 | `execSwarmTask`, graph store, `store-lock.mjs` | Hold one worker at a barrier and request the same task again through another caller. Exactly one dispatch. Demonstrate stale recovery after process death and rejection of a late result. |
| O | 14 · E03 | `runSwarm`, dispatch ledger | Zero retries allows one primary attempt even across three rounds. Resuming cannot reset consumed attempts. Distinguish a transport fallback from a new product fix. |

Update `orchestrate-program` and `route-autonomous-run` at the decision points for busy, cancelled, stalled and exhausted workers. Keep disjoint work runnable.

## 0.3.7 · A new session can reconstruct what landed

| Work | Review | Owner in the codebase | Exit evidence |
|---|---|---|---|
| P | 08 · E07/E31 | `mergeSwarm`, `reconcileGraph` | Merge the three-slice fixture, clean worktrees, restart and reconcile. All receipt paths and evidence artifacts resolve. An interrupted copy retains the original. Removing a required artifact prevents a clean success report. |
| Q | DEP · E27 | scheduler, `cross-harness-swarm` | A and B change different inputs consumed by C. Record what C reads. Keep ordering-only semantics for existing graphs. When C requires both changes, run it on a verified integrated base or report the missing prerequisite. |
| R | E08/E32 | merge recovery and `checkpoint-resume` | Stop after the first merge and before graph persistence. Resume without a duplicate merge, overwritten evidence or a silently skipped task. |

Run P–R together. The dry-run plan, durable graph, Git history and actual proof must agree. Preserve a recoverable worktree whenever reconciliation is uncertain.

## 0.3.8 · Decide whether to close the series

| Work | Review | Owner in the codebase | Exit evidence |
|---|---|---|---|
| S | E12/E22/E23 | skill references and integration guides | Run the example commands with actual required flags. Check the eleven route links. Replay review without a contract and formal replay with a missing driver. Fix only the guidance that misdirects a decision. |
| T | E14/E21 | `improve-workflow`, eval records | Freeze natural prompts, controls, grading and budgets from the [evaluation design](design.md#5-evaluate-decisions-before-expanding-the-plugin). Separate CLI evidence from live measurements and record unrun comparisons. |
| U | E07/E10/E31 | packaging and release owner | Repeat all regression cases on one clean candidate. Validate extracted bundles and report support per host. Attach exact SHA, failures, remaining risks, rollback target and a close or hold decision. |

**Evidence to close 0.3.x.** Reproduce every 01–11 failure on its affected baseline and retain a passing control. Resolve 12–16 or record a reviewed compatibility decision and consequences. Document the dependency decision (DEP). Run the full test command from `package.json`, strict validation, the complete deterministic eval suite, baseline and release checklist. Any incorrect permission, false PASS, lost proof or false MERGED keeps the series open. Report live measurements separately. Missing host evidence limits the support claim.

## Beyond the patch series

[Long-term design decisions](design.md) define three conditional bets. Try improved single-agent proof in 0.4 only if per-project verification is still the bottleneck. Consider 0.5 for guidance evaluation if the pilot shows repeatable judgment failures. Consider 0.6 for parallel throughput only when verified single-agent work queues materially. Reassess after each step. A version may be skipped or combined when its premise fails.
