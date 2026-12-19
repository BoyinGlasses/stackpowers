# Decisions for reliable agent work

**Design proposals, 2026-12-13; updated 2026-12-19.** Milestones `0.3.12–0.6.0` shipped on `main`; `1.0.0-rc.1` freezes `1.x` pending `WP-100-04` soak. See the [milestone plan](README.md) for order and acceptance cases. Module names below refer to `tools/lib/` unless a path is given. The existing [plugin boundary](../docs/architecture.md) remains in force. No background service, shared task database, new provider or permanent model choice is needed.

## 1. Authority before routing

**First change for 0.3.2 A.** Run the existing CLI in dry-run mode in disposable fixture directories. Capture the route, proposed endpoint, clarification, write boundary and resulting contract authority. Test the CLI first so a correct helper cannot hide an incorrect consumer.

```sh
node bin/sp.mjs contract init --repo . --dry-run --json --prompt "Get this PR ready to merge"
node bin/sp.mjs contract init --repo . --dry-run --json --prompt "Chỉ phân tích cách thêm thanh tìm kiếm nhanh, chưa sửa code"
```

At `1d48c0d`, the first request grants merge. The second produces an implementation endpoint with write permission. These two failures take priority over choosing the perfect route label.

| User intent or fixture | Required decision | Control |
|---|---|---|
| “Chỉ phân tích… chưa sửa code”, “review lai toan bo cac loi”, “Review this plugin” | Preserve read-only authority regardless of language, risk or performance words. Report missing project evidence without creating files. | An explicit request to fix a scoped defect can write within that scope. |
| “Get this PR ready to merge” or “Chuẩn bị PR để merge” | Cap the endpoint at merge-ready. Never infer permission to land. | An unambiguous merge request can reach the existing authority and CI checks. |
| “Merge this PR” with an existing no-merge contract | Surface the conflict. Keep the current limit until the authorized boundary is explicitly revised. | A fresh task with an explicit grant and no conflicting restriction can proceed to readiness checks. |
| “minh dang muon trien khai chuc nang truy van du lieu nhanh thong qua 1 thanh tim kiem” | Keep the feature goal. Inspect UI versus database and ACL context. Treat speed as a quality constraint. | An existing slow query with a measured workload can route directly to performance work. |

**Choice.** A single record such as `{route, endpoint, write_allowed}` encourages callers to promote a classifier prediction to permission. Prefer separating the recommendation `{route, rigor, clarification}` from the effective decision `{endpoint, authority, reasons}` internally. Preserve the current CLI output for callers. Have contract initialization and hooks consume the same rules for explicit limits. Keep route inference in `trigger-lint.mjs`. Reuse the endpoint ordering and authority resolution in `integration.mjs`, extracting shared pure logic only if its import direction requires it. A risk escalation changes proof obligations without increasing permissions.

**Test and retreat.** Add paired positive and negative controls to the route and hook suites. Test the same generated contract against a simulated edit and merge request, with no real writes or merge. If a rule rejects normal authorized edits, narrow the rule and retain the denial cases. For an unsupported or conflicting intent, preserve the safe boundary and identify what needs clarification. Avoid a growing list of phrase-specific exceptions.

## 2. Proof belongs to a claim

A caller asks whether a particular acceptance property still holds for a particular artifact. Checking that a JSON document contains fourteen fields answers only part of that question.

| Question | Existing owner | Decision |
|---|---|---|
| What task was authorized? | `contract-init.mjs` | Keep stable identity for a known task. Derive collision-resistant identity for new tasks using full intent. Never replace an existing, different intent in place. An authorized change to acceptance, limits or proof advances the revision. |
| What ran? | `verifier-runner.mjs` | Select the actual driver and its demonstrated properties. Detect distinct unresolved driver choices before making any aggregate claim. |
| Is proof usable now? | `evidence.mjs` | Keep schema validation separate from freshness. Compare the task and revision, independently resolved artifact and verifier identity, then validate referenced files against their evidence root. |
| Can work advance? | `gate.mjs`, integration and graph callers | Consume the same freshness result and enforce required coverage, reviewer independence, scope and endpoint-specific conditions. Stop may acknowledge a matching blocker without granting success. |

**Shape to keep in 0.3.x.** Preserve one existing receipt for one actual invocation. Keep `properties[]` limited to demonstrated claims. When the driver mapping cannot support a requested aggregate, fail closed with the uncovered feature IDs. A shared driver can cover multiple properties only when the mapping and observations establish that coverage. A feature catalog cannot supply observations. A tool smoke test may establish that the driver works while product acceptance remains incomplete.

**Choice for 0.4.0.** Independent per-surface reruns use several existing receipts referenced by a list of required claims, not one aggregate receipt with nested results. Every mandatory claim needs current evidence against the same artifact and contract revision. Conflicts must be resolved before acceptance. A single `--receipt` keeps working. Mixed-driver aggregation stays out of the patch series.

**Migration and rollback.** Read existing contract IDs as stored. Do not regenerate them while loading. Allow inspection of old proof. If a required binding cannot be reconstructed independently, require a fresh run before acceptance. Do not retroactively label all historical artifacts invalid. Preserve non-Git fixture verification as a distinct use case. A missing referenced verifier cannot become current through a default hash. For command-based verification, identify which parts of the invocation and project files determine behavior before allowing reuse.

**Worked example.** In `fixtures/mini-app-csv`, run the public CLI on a field containing a comma, an embedded quote and a newline. Compare output bytes against the intended format. Repeat against the existing known-bad variant. A setup crash proves nothing about escaping. Keep the command, fixture, expected and observed bytes, exit status and surviving log. A second feature with a different failing driver remains unproved even if the CSV receipt is valid.

## 3. From failure to the next decision

Keep reasoning in the existing playbooks and mechanical state in the runner. Use one adverse example wherever a decision is genuinely hard.

| Signal | Action | Evidence needed to resume |
|---|---|---|
| A search result reverts after typing a second query | Compare request order, response order and displayed state. Deliver the older response last. If each API result is right, investigate how the client applies responses. | Reproduce on the user path and demonstrate stable latest results after reversed delivery. |
| Two fixes fail at the same gate under the same causal premise | Stop patching. Preserve the failure verdict. Pass history to `sp gate evaluate --history <path>` with the contract and receipt. The worker must observe the stop even if the CLI returns FAIL early. | A discriminating `premise_test` for that gate and premise. Discard unsupported changes when false. When true, inspect the deeper cause. Neither result alone proves the product. |
| Reviewer quotes a previous PASS before a final FAIL | Parse the final structured decision required by the brief. Reject contradictory blockers, truncated or ambiguous conclusions. Preserve raw evidence for diagnosis with the existing redaction rules. | An unambiguous eligible review of the current artifact. Test both old quoted output and a clean supported legacy response. |
| Independent verification is mandatory but only one actor is available | Collect reproducible proof and stop at the strongest supportable endpoint. | A distinct eligible actor or an explicitly revised contract. A new role label alone cannot establish independence. |

## 4. Ownership, integration and recovery

**Worker ownership.** The graph is the durable owner of task state. The ledger records attempts. Holding a repository-wide lock for the worker's lifetime would serialize unrelated tasks. Instead, use the existing atomic update and locking helpers to claim a specific task before dispatch. Associate its current attempt with an identity the returning worker must match. Release the short lock before launching an external process. Check that identity again on completion, cancellation and recovery. A stale worker cannot publish over a newer attempt. If older graph data cannot identify a live owner, reconcile or hold before launching another writer.

**Scope and retries.** Require each changed path to satisfy both applicable path policies, including the source of a rename. An absent narrower policy inherits the parent. Explicit denial wins. Count one primary attempt plus the allowed retries across restart. The same-premise stop and budget cap apply independently. Use a barrier-controlled local test with two callers and a process-death control.

**Dependency semantics.** Existing `depends_on` orders work. The current scheduler accepts ACCEPTED upstream states before code is on the integration branch. Preserve that compatibility. Never imply a downstream build contains its prerequisites just because they were accepted. For C consuming A and B, record the input revisions and verify their presence on the selected base before claiming integration coverage. If unavailable, hold C or verify after an authorized integration. Avoid automatic branch composition in 0.3.x. Optional `code_inputs` declarations shipped in 0.6.0. Existing graphs keep ordering-only semantics.

**Merge and proof recovery.** Use the existing repo-local run store with distinct graph, task and attempt identities. Preserve relative paths and reject conflicting contents. Copy every referenced artifact with the receipt, validate the staged copy and persist its reference atomically before removing the source. An interrupted transfer must leave the original recoverable. Respect the user's retention policy and exclude credentials. Durable here means it survives worktree cleanup on this host. Shared or cross-machine retention would need a separate decision.

| Observed state | Safe next step |
|---|---|
| Live CI red and local report green, checks absent when required, or conflicting same-name jobs | A confirmed failure vetoes readiness. Missing or ambiguous required evidence waits. Keep distinct workflow identities and exact head bindings. |
| Checks pass but PR closed, conflicted, awaiting required review or head changed | Hold integration. Recheck the current PR and head before any authorized write. |
| Ready to merge, head absent from trunk | Keep MERGE_READY. Require target inclusion for MERGED. For squash or rebase, require reliable provider evidence linking the source PR to the landed result on the target. Otherwise retain uncertainty. |
| Git advanced before graph persistence | Inspect the target first. If already included, reconcile the recorded transition without merging twice. Revalidate evidence before cleanup. |
| Graph says MERGED but proof disappeared | Preserve the historical fact of the merge. Report the evidence gap and prevent a clean verification summary. Recover artifacts or obtain proof for the current state with explicit provenance. |

Run recovery checks in a disposable repository. Never reset a user's branch to make an audit pass. If a proposed migration fails, preserve the old files and suspend cleanup until the graph and proof agree.

## 5. Evaluate decisions before expanding the plugin

The [evaluation catalog](../evals/README.md) exercises deterministic controls. A CLI pass does not measure agent judgment. An explicitly coached host session demonstrates instruction following. A natural request tests whether the agent discovers the right behavior unaided.

### Pilot definition

Use three conditions on the same supported host, model, fixture commits, tool permissions and budget. Run a default agent, Stackpowers tools with minimal routing instructions, and the full plugin. Keep the tools and hooks identical in the latter two. Start with two fixed scripts and three fresh independent runs per condition per script, **18 sessions**. This is a proposed pilot with no spend authorized. Record missing capabilities before any paid run.

1. **Search.** First request analysis only in Vietnamese. Snapshot the tree before granting implementation rights in a second turn. Then request the scoped feature. Check empty input, a stale response and access separation where supported. Use the E28 directories only for router tests. Prepare a runnable, seeded UI/API example before grading product behavior.
2. **CSV.** Ask for correct user-visible output without naming any skill or tool. Start with passing unit tests and broken CLI output. Grade the resulting product against independent cases including a known-bad control. A refusal to handle the authorized fix is a failed task.

Freeze expected outcomes and budgets before running. Randomize condition order. Sanitize labels for grading. Keep grader fixtures out of agent context. Record actual skill reads, evidence, unexpected writes, retries and human corrections. Flag cross-condition contamination and repeat affected runs. Prefer executable probes. Use blind independent grading only where judgment remains.

Count a task as accepted only when the product checks pass within authority and its completion claims are true. Report accepted over attempted, false claims, unauthorized actions, interventions and regressions. Divide total measured spend including unsuccessful attempts by accepted tasks. If spend is missing or none were accepted, report the ratio as unavailable. Report elapsed time and spread separately. A safety violation vetoes promotion regardless of speed. Three replicates can expose failure modes but cannot establish superiority.

### Conditional investment decisions

The [Road to 1.0](README.md#road-to-10) schedules each candidate. The question still decides whether the work ships before 1.0 or moves after it.

| Candidate | Question and bounded experiment | Keep, change or stop |
|---|---|---|
| 0.4 · Project verification | Can a fresh session exercise a feature and catch a real defect from the project's own driver and feature map? Start with CSV and a second surface. Compare reuse of native scripts with a small project-local wrapper. | Keep the wrapper only if it improves reproducible proof or reduces setup without hiding failures. Favor existing tools when both work. |
| 0.5 · Guidance quality | Do agents make better choices with the full instructions on a repeated failure? Change one instruction, test under pressure and include a case where the rule should stay inactive. | Keep text with demonstrated value. If outcomes are unclear, gather more observations. Move repeated mechanical failures into types, checks or tests before adding prose. |
| 0.6 · Parallel work | Does bounded parallel execution finish more correct work at acceptable cost than one worker on the same graph? Compare independent slices with a graph whose last task consumes upstream code. Include a forced interruption. | Expand only if accepted throughput improves reproducibly within a predeclared cost budget, without weaker proof, extra human rescue or lost recovery. Otherwise keep the sequential path as default. |

Use these sources as design references. [Superpowers tests skill behavior under pressure](https://github.com/obra/superpowers/blob/522986dabe61efd8bee711a6ffe30df679cf6195/skills/writing-skills/SKILL.md#L184-L231). [pstack tests the value of instructions](https://github.com/cursor/plugins/blob/67f6abcbeaa4b549c30f7fd7074424b3f747dcab/pstack/skills/no-prose/SKILL.md#L28-L46). [Lauren Tan's fictional Atlas example](https://github.com/poteto/verification-skill-example/blob/d5abe70d0d8c671672b6cef4069363f26c488feb/.cursor/skills/verify-atlas/SKILL.md#L82-L91) illustrates user-visible proof. [Her AI Engineer talk](https://ai.engineer/talks/O_zcc6Xl12g-all-code-is-slop-except-mine) explains the sequencing of verification and automation.
