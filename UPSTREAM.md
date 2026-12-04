# Upstream Provenance, License Notices & Capability Matrix

Stackpowers synthesizes engineering workflows, verification discipline, and plugin packaging patterns from two primary open-source foundations and four supporting references. No upstream repository is vendored wholesale; all reused ideas are adapted cleanly under compatible licensing.

---

## 1. Primary Foundations (MIT)

### 1.1 `obra/superpowers`
- **Repository:** `https://github.com/obra/superpowers`
- **Pinned Snapshot:** Version `7.0.2`, commit `22f0b463e7a5e579904dd6211a520321035526f7` (`2026-11-03`)
- **Local Observation Note:** Local clone at `C:\Users\habayakka\.superpowers` is at commit `6fd4507659784c351abbd2bc264c7162cfd386dc` (`v5.1.0`+1), while the installed official plugin cache holds `7.0.2`.
- **License:** MIT License (`Copyright (c) 2025 Jesse Vincent`)
- **Verbatim Upstream Notice:**
  ```text
  MIT License

  Copyright (c) 2025 Jesse Vincent
  ```

### 1.2 `cursor/plugins/pstack`
- **Repository:** `https://github.com/cursor/plugins/tree/main/pstack`
- **Pinned Snapshot:** Version `0.15.50`, commit `ee0b0d82edfc0b352f78943a4703b7866d0f98e6`
- **Snapshot Caveat:** Counts, file paths, and commit hash originate from the Stackpowers handoff `07-sources.md` research notes; no local clone of `pstack` exists in this workspace environment.
- **License:** MIT License (recorded at pinned snapshot `ee0b0d82edfc0b352f78943a4703b7866d0f98e6` in `07-sources.md`; re-verify before copying any literal upstream code).

---

## 2. Supporting References

| Reference | Repository / Source | Role in Stackpowers |
|---|---|---|
| **Matt Pocock** | `https://github.com/mattpocock/skills` | Deep modules, deletion test, vertical slices (with horizontal/codemod exception), domain glossary, state-based routing (`ask-matt`), separation of reference docs from executable workflows. |
| **Addy Osmani** | `https://github.com/addyosmani/agent-skills` | Approachable meta-skill UX (`using-agent-skills`), concise skill anatomy, progressive adoption, tiered check cadences, task acceptance vs. Definition of Done, test/threshold weakening checks, lexical trigger + behavioral evals. |
| **BMAD Method** | `https://github.com/bmad-code-org/bmad-method`, `bmad-loop` | Progressive rigor tuning, composable review lenses (including verification gap), deferred-work backlog, control-vs-semantic split without copying `bmad-loop` runtime. |
| **GitHub Spec Kit** | `https://github.com/github/spec-kit` | Project constitution as stable constraints, requirement validation checklist, traceability for large programs, read-only cross-artifact drift analysis, convergence on unmet requirements, YAML step executor/context hints. |

---

## 3. Explicit Exclusions & Guardrails

Stackpowers intentionally excludes or replaces the following upstream patterns:
1. **No proprietary outer-loop factory:** Do not replicate Grok Bot, Slack bots, X report ingestion, or Cursor cloud-bot org charts from pstack talks.
2. **No unverified throughput/ratio targets:** Reported pstack numbers (e.g., 3,000 / 11,000 PRs, 0.5% revert rate, 70% verification token ratio) are anecdotal context, NOT Stackpowers SLAs or targets.
3. **No mandatory SDLC ceremony on small tasks:** Do not force TDD, design docs, 6 lifecycle phases, BMAD personas/epics/stories, or Spec Kit constitution/spec/plan/tasks docs on trivial edits (`E01`).
4. **No hardcoded retry/reviewer dogma:** Do not hardcode a 5-round fix loop or mandate a single combined model/reviewer without measured eval evidence.
5. **No standalone runtime/workflow engine:** Do not replicate `bmad-loop`, Spec Kit's runner, or a custom agent server/daemon/scheduler; reuse host execution, subagents, shells, worktrees, and CI.
6. **No blind refactoring from reference reads:** Reading design/architecture references never authorizes unrequested refactors (`E29`).

---

## 4. Capability Matrix

Allowed decisions: `inherit | merge | improve | replace | exclude | extend`

| Capability / Concept | Upstream Source(s) & Path/Ref | Decision | Stackpowers Target (M1..M6) | Rationale | Verification / Eval Test |
|---|---|---|---|---|---|
| Entrypoint & adaptive router (`using-stackpowers`) | `obra/superpowers` (`skills/using-superpowers/SKILL.md`), `pstack` (`skills/poteto-mode/SKILL.md`), Addy (`using-agent-skills`), Matt (`ask-matt`) | merge | M1 (`skills/using-stackpowers/`), `tools/lib/trigger-lint.mjs` | Combine Superpowers discipline, pstack principle indexing, Addy concise anatomy, and state-based intent routing without forcing heavy workflow on small tasks. | `E01`, `E15`, `E18`, `E22`, `E28`, `tests/m1-hooks-route.test.mjs` |
| Multi-host plugin packaging & Windows-safe hooks | `obra/superpowers` (`.claude-plugin/`, `.codex-plugin/`, `.opencode/`, `hooks/`) | improve | M1 (`.claude-plugin/`, `plugin.json`, `hooks.json`, `.codex-plugin/`, `.opencode/`, `hooks/session-start.mjs`) | Standardize native Node ESM hooks across Claude Code, Antigravity, Codex, and OpenCode without `bash`/`python3`/`jq` Windows failures or duplicate injections. | `sp validate --strict`, `claude plugin validate`, `agy plugin validate`, `tests/m1-manifest.test.mjs` |
| Skill metadata & internal registry | `obra/superpowers` (`SKILL.md` frontmatter), `pstack` (`poteto-mode`) | extend | M1 (`registry/capabilities.json`, `schemas/capabilities.schema.json`) | Keep `SKILL.md` YAML frontmatter strictly `name` + `description` for host compatibility while storing routes, rigor, executor tier, and provenance in `registry/capabilities.json`. | `sp validate --strict`, `E22`, `E23`, `tests/m1-manifest.test.mjs` |
| Task framing & durable contract | `obra/superpowers` (`skills/brainstorming/SKILL.md`), Spec Kit (`specify`/`clarify`), `pstack` (`docs/guide/04-design.md`) | merge | M1 (`schemas/contract.schema.json`, `templates/contract.*`), M2 (`skills/frame-task/`) | Separate immutable original user `intent` from revisable plans and explicit `non_goals`/`endpoint`/`authority`. | `E16`, `E18`, `tests/m1-evidence-gate.test.mjs` |
| Real-product verification harness & feature map | `pstack` (`create-verification-skill`, `maintain-verification-skill`, `feature-map`) | inherit | M1 (`templates/feature-map.json`, `fixtures/mini-app-csv/`), M2 (`skills/design-verification/`) | Require project-local reproducible drivers that exercise real product paths and prove known-bad variants fail (`E06`). | `E04`, `E06`, `E19`, `tests/m1-evidence-gate.test.mjs` |
| 14-field Evidence Receipt & freshness identity | `pstack` (`show-me-your-work`), `obra/superpowers` (`verification-before-completion`) | extend | M1 (`schemas/evidence-receipt.schema.json`, `tools/lib/evidence.mjs`) | Bind verification claims to exact git HEAD SHA, contract revision, verifier revision, command, observed output, and on-disk artifact files. | `E07`, `E31`, `tests/m1-evidence-gate.test.mjs` |
| Acceptance gate integrity & test-weakening guard | Addy Osmani (threshold/test weakening), `obra/superpowers` (`Rules and Gates`), `pstack` (`autopilot-full`) | improve | M1 (`tools/lib/gate.mjs`), M2 (`skills/review-work/`) | Enforce `INCONCLUSIVE`/`BLOCKED != PASS`, block owner self-approval of gate changes, and detect assertion deletion or threshold relaxation in diffs. | `E05`, `E31`, `tests/m1-evidence-gate.test.mjs` |
| 2-failure premise check (`attack-the-premise`) | `pstack` (`skills/principle-attack-the-premise/SKILL.md`) | inherit | M1 (`tools/lib/gate.mjs`), M2 (`principles/attack-the-premise.md`) | Block a 3rd same-premise patch at the same gate until a discriminating premise test runs (`E03`). | `E03`, `tests/m1-evidence-gate.test.mjs` |
| Engineering execution (TDD, debugging, slicing, architecture) | `obra/superpowers` (`test-driven-development`, `systematic-debugging`), `pstack` (`tdd`, `architect`), Matt Pocock (`codebase-design`) | merge | M2 (`skills/design-architecture/`, `skills/execute-work/`, `principles/`, `playbooks/`) | Default to vertical slices, deep modules, and behavior-focused tests without forcing TDD/architecture panels on trivial tasks. | `E01`, `E17`, `E20`, `E29`, `E30` |
| Scope & quality review lenses | `obra/superpowers` (`task-reviewer-prompt.md`), `pstack` (`deslop`, `blast-radius`, `interrogate`), BMAD (review lenses & deferred work) | merge | M1 (`templates/deferred-work.md`), M2 (`skills/review-work/`, `lenses/`, `tools/lib/scope-diff.mjs`) | Check Missing/Extra/Misunderstood against actual diff + contract, use selective risk lenses, and capture out-of-scope findings in `deferred-work.md`. | `E02`, `E12`, `E17`, `E25` |
| Context compilation, checkpoints & T0-T4 routing | `pstack` (`recall`, `guard-context`, `pause-safely`, `session-pickup`), `obra/superpowers` (SDD ledger), Spec Kit (YAML executor hints) | improve | M1 (`schemas/checkpoint.schema.json`, `templates/checkpoint.md`), M3 (`tools/lib/{checkpoint,context-compiler,budget}.mjs`, `adapters/`) | Preserve 10-field durable checkpoints reconciled against git, compile targeted worker briefs, and route deterministic T0 steps off LLMs. | `E08`, `E10`, `E11`, `E21`, `E24` |
| Multi-task DAG orchestration & PR/CI shipping | `pstack` (`orchestrate`, `shipping`, `autopilot-stack`), `obra/superpowers` (`subagent-driven-development`, `finishing-a-development-branch`, `using-git-worktrees`) | merge | M1 (`schemas/task-graph.schema.json`), M4 (`skills/{orchestrate-program,finish-work}/`, `tools/lib/{task-graph,integration}.mjs`) | Enforce 1 writer per branch, dependency-aware ready queue, upstream invalidation, and explicit completion endpoint boundaries. | `E09`, `E13`, `E26`, `E27`, `E32` |
| Continuous improvement & E01-E32 evals | `pstack` (`correct`, `reflect`, `hillclimb`, `eval`), Addy Osmani (lexical + behavioral evals) | improve | M1 (`schemas/eval-result.schema.json`), M5 (`skills/improve-workflow/`, `evals/`) | Hold snapshots/rubrics fixed, compare baselines fairly, record missing metrics as `"unavailable"` (never `0`), and validate checks on historical faults. | `E14`, `E22`, M5 eval suite |
| Proprietary Grok Bot / Slack / X / `bmad-loop` / Spec Kit runtime | `pstack` outer-loop talks, `bmad-loop`, `github/spec-kit` engine | exclude | Excluded | Stackpowers is a pure plugin + deterministic T0 CLI; hosts provide runtime execution, scheduling, and forge credentials. | `E10`, structural review |

### 4.1 M2 Core Engineering Skills (5)

| Capability / Concept | Upstream Source(s) & Path/Ref | Decision | Stackpowers Target | Rationale | Verification / Eval Test |
|---|---|---|---|---|---|
| `frame-task` (intent, `brainstorming`, `requirement-validation`, `intent-alignment`) | `obra/superpowers` (`skills/brainstorming/SKILL.md`), Spec Kit (`specify`/`clarify`), `pstack` (`docs/guide/04-design.md`) | merge | M2.3 (`skills/frame-task/SKILL.md`) | Preserve immutable `contract.intent`, bound brainstorming to uncertainty, validate observable acceptance, and reject `E18` ambiguity/contradictions. | `E01`, `E16`, `E18`, `E28`, `sp validate --strict` |
| `design-architecture` (`architecture`, `prototype`, `arena`, `decompose`, `replan`, `traceability`, `convergence`, drift) | `pstack` (`architect`, `prototype`, `arena`), Matt Pocock (`codebase-design`), Spec Kit (`plan`/`analyze`/`converge`), `obra/superpowers` (`writing-plans`) | merge | M2.3 (`skills/design-architecture/SKILL.md`) | Structure deep modules, vertical slices, falsifying spikes, candidate comparisons, and read-only drift checks without triggering unrequested rewrites (`E29`). | `E01`, `E02`, `E29`, `E30`, `sp validate --strict` |
| `design-verification` (6-part lifecycle, `feature-map`, `create/maintain-verifier`, `formal/mutation/visual/regression/performance`) | `pstack` (`create-verification-skill`, `maintain-verification-skill`, `feature-map`, `formal-verification`, `mutation-testing`) | improve | M2.3 (`skills/design-verification/SKILL.md`), M2.4 (`tools/lib/verifier-runner.mjs`) | Bind 6-part real-product verification and negative-control calibration to 14-field SHA-anchored receipts (`sp verify run`). | `E04`, `E05`, `E06`, `E07`, `E19`, `E21`, `E31` |
| `execute-work` (`test-driven-development`, `systematic-debugging`, `root-cause-analysis`, `attack-the-premise`, `refactoring`, `git-worktrees`, `subagent-development`) | `obra/superpowers` (`test-driven-development`, `systematic-debugging`, `using-git-worktrees`, `subagent-driven-development`), `pstack` (`tdd`, `principle-attack-the-premise`), Matt Pocock (`refactor`) | merge | M2.3 (`skills/execute-work/SKILL.md`) | Deliver minimal causal fixes, enforce 2-fail premise traps (`E03`), pin behavior before refactoring (`E17`, `E30`), and report worktree/subagent limits honestly (`E10`). | `E01`, `E03`, `E05`, `E09`, `E10`, `E15`, `E17`, `E30` |
| `review-work` (`scope-review`, `deslop`, `blast-radius`, `interrogate`, `architecture-review`, `receiving-review`, `requesting-review`, `deferred-work`) | `obra/superpowers` (`task-reviewer-prompt.md`, `receiving-code-review`, `requesting-code-review`), `pstack` (`deslop`, `blast-radius`, `interrogate`), BMAD (lenses & deferred work) | merge | M2.3 (`skills/review-work/SKILL.md`), M2.4 (`tools/lib/scope-diff.mjs`) | Classify diffs read-only via `Missing/Extra/Misunderstood`, selective lenses, `E12` severity discipline, and `deferred-work.md` (`sp scope review`). | `E02`, `E12`, `E15`, `E17`, `E20`, `E25` |

### 4.2 M2 Core & Engineering Route Playbooks (16)

| Capability / Concept | Upstream Source(s) & Path/Ref | Decision | Stackpowers Target | Rationale | Verification / Eval Test |
|---|---|---|---|---|---|
| `architecture-spike` (`prototype`) | `pstack` (`prototype` / spike pattern) | merge | M2.2 (`playbooks/architecture-spike.md`) | Falsify risky technical assumptions via time-boxed throwaway prototypes before committing design. | `E01`, `E02`, `sp validate --strict` |
| `test-driven-development` | `obra/superpowers` (`skills/test-driven-development/SKILL.md`), `pstack` (`tdd`) | merge | M2.2 (`playbooks/test-driven-development.md`) | Run red-green-refactor cycles where unit/contract tests fit without forcing TDD on trivial `direct` edits. | `E01`, `E06`, `sp validate --strict` |
| `systematic-debugging` (`root-cause-analysis`) | `obra/superpowers` (`skills/systematic-debugging/SKILL.md`), `pstack` (`debug`) | merge | M2.2 (`playbooks/systematic-debugging.md`) | Reproduce real-path symptoms, isolate root cause at `file:line`, and link to 2-fail `attack-the-premise`. | `E03`, `E06`, `sp validate --strict` |
| `create-verifier` | `pstack` (`create-verification-skill`) | inherit | M2.2 (`playbooks/create-verifier.md`) | Construct independent project-local `T0` drivers and negative-control checks over real product surfaces. | `E04`, `E06`, `E19`, `E21` |
| `maintain-verifier` | `pstack` (`maintain-verification-skill`) | inherit | M2.2 (`playbooks/maintain-verifier.md`) | Classify verifier drift vs real defects and repair harnesses without editing product code or loosening promises. | `E04`, `E05`, `E19` |
| `formal-verification` | `pstack` (`formal-verification`) | improve | M2.2 (`playbooks/formal-verification.md`) | Scope bounded state/concurrency/access models with explicit code traceability and `BLOCKED` fallback when provers lack. | `E10`, `E20`, `sp validate --strict` |
| `blast-radius` | `pstack` (`blast-radius`) | improve | M2.2 (`playbooks/blast-radius.md`) | Trace downstream consumers, schema/API compatibility, shared state, and unauthorized-actor impact (`E20`). | `E20`, `E32`, `sp validate --strict` |
| `deslop` | `pstack` (`deslop`) | improve | M2.2 (`playbooks/deslop.md`) | Identify and strip speculative wrappers, dead abstractions, and unused registries against `contract.non_goals[]`. | `E02`, `E17`, `sp validate --strict` |
| `compare-solutions` (`arena`) | `pstack` (`arena`) | improve | M2.2 (`playbooks/compare-solutions.md`) | Compare 2–3 concrete candidates against fixed invariants and baselines without premature abstraction. | `E02`, `E18`, `sp validate --strict` |
| `route-investigation` | Stackpowers route composition | extend | M2.2 (`playbooks/route-investigation.md`) | Enforce strict read-only `explain` boundary (`E15`) grounded in `file:line` and command output. | `E15`, `E28`, `route-preflight` |
| `route-bug-fix` | `obra/superpowers` (`systematic-debugging`), `pstack` (`debug`) | merge | M2.2 (`playbooks/route-bug-fix.md`) | Compose `frame-task`, `execute-work`, and `review-work` from causal repro to minimal fix and regression proof. | `E03`, `E06`, `E20` |
| `route-feature` | `obra/superpowers` (`brainstorming`, `writing-plans`), `pstack` (`04-design`) | merge | M2.2 (`playbooks/route-feature.md`) | Compose contract framing, optional `engineered` design, proof design, vertical slice delivery, and review. | `E01`, `E02`, `E16`, `E18` |
| `route-refactor` | Matt Pocock (`codebase-design` / `refactor`) | improve | M2.2 (`playbooks/route-refactor.md`) | Pin observable behavior before restructuring, honor `E17` refactor fairness, and enforce `E05` gate integrity. | `E05`, `E17`, `E30` |
| `route-performance` | `pstack` (`explain-the-number`) | improve | M2.2 (`playbooks/route-performance.md`) | Require matched workload and baseline (`"unavailable"` never `0`) before optimizing while preserving correctness. | `E18`, `E28`, `sp validate --strict` |
| `route-verifier-maintenance` | `pstack` (`maintain-verification-skill`) | inherit | M2.2 (`playbooks/route-verifier-maintenance.md`) | Isolate harness/map/model repairs from product writes (`E04`) and calibrate with known-bad variants (`E19`). | `E04`, `E05`, `E19` |
| `route-review-only` | BMAD (lens review), `obra/superpowers` (`task-reviewer-prompt.md`) | merge | M2.2 (`playbooks/route-review-only.md`) | Run `direct` (small diff) to `verified` (PR) read-only review with zero edits (`E15`) and `E12` verdict discipline. | `E01`, `E12`, `E15`, `E25` |

### 4.3 M2 Principles (12), Policies (1), Lenses (9) & Roles (7)

| Capability / Concept | Upstream Source(s) & Path/Ref | Decision | Stackpowers Target | Rationale | Verification / Eval Test |
|---|---|---|---|---|---|
| `laziness-protocol` & `subtract-before-add` | `pstack` (`principle-laziness-protocol`, `principle-subtract-before-add`), Matt Pocock (`deletion test`) | inherit / improve | M2.1 (`principles/laziness-protocol.md`, `principles/subtract-before-add.md`) | Prefer reuse and smallest sufficient solution; require layers to pass the deletion test (`E02`, `E29`). | `E01`, `E02`, `E17`, `E29` |
| `foundational-thinking` & `model-the-domain` | `pstack` (`principle-foundational-thinking`, `principle-model-the-domain`), Matt Pocock (`domain glossary`) | improve | M2.1 (`principles/foundational-thinking.md`, `principles/model-the-domain.md`) | Inspect shared primitives and express invalid-state boundaries in domain types/schemas before writing glue (`E29`). | `E02`, `E29`, `sp validate --strict` |
| `attack-the-premise` & `build-the-lever` | `pstack` (`principle-attack-the-premise`, `principle-build-the-lever`) | inherit | M2.1 (`principles/attack-the-premise.md`, `principles/build-the-lever.md`) | Halt after 2 same-premise gate failures (`E03`) and encode repeatable checks into structural `T0` levers (`E14`). | `E03`, `E14`, `tests/m1-evidence-gate.test.mjs` |
| `prove-it-works` & `test-behavior` | `pstack` (`principle-prove-it-works`, `principle-test-behavior`) | merge / inherit | M2.1 (`principles/prove-it-works.md`, `principles/test-behavior.md`) | Verify real end-to-end behavior over mock-only assertions without coupling tests to fragile internals (`E06`). | `E05`, `E06`, `E31` |
| `verifiable-units` & `explain-the-number` | Matt Pocock (`vertical slices`), `pstack` (`principle-explain-the-number`) | merge / improve | M2.1 (`principles/verifiable-units.md`, `principles/explain-the-number.md`) | Slice work into independently testable units and require units, workloads, and `"unavailable"` baselines for numbers (`E18`). | `E18`, `E30`, `sp validate --strict` |
| `context-discipline` & `encode-lessons` | `pstack` (`principle-context-discipline`, `principle-encode-lessons`) | merge | M2.1 (`principles/context-discipline.md`, `principles/encode-lessons.md`) | Keep context lean via progressive disclosure and out-of-chat artifacts; turn recurring faults into `T0` checks (`E14`). | `E08`, `E14`, `E22` |
| `cross-cutting-policies` (8 policies + 4 dimensions) | Stackpowers synthesis of `pstack`, `obra/superpowers`, Addy Osmani, BMAD | merge | M2.1 (`principles/policies.md`) | Consolidate non-workflow cross-cutting rules (`verification-first`..`correct-at-the-source`, `E29` boundary). | `E05`, `E13`, `E15`, `E29` |
| 9 Composable Review Lenses (`intent-alignment`, `scope-integrity`, `correctness`, `architecture`, `verification-gap`, `regression-blast-radius`, `security`, `performance`, `simplicity`) | BMAD (composable lenses), `obra/superpowers` (`task-reviewer-prompt.md`), `pstack` (`blast-radius`, `deslop`), Matt Pocock (`deep modules`) | merge / improve | M2.1 (`lenses/*.md`) | Decouple orthogonal inspection criteria with explicit applicability, evidence rules, and `E12` per-lens verdicts. | `E02`, `E12`, `E16`, `E17`, `E20` |
| 7 Logical Roles (`orchestrator`, `architect`, `worker-owner`, `verifier`, `reviewer`, `integration`, `evaluator`) | `pstack` (owner/verifier separation), `obra/superpowers` (`task-reviewer`, SDD roles) | merge / improve | M2.1 (`roles/*.md`) | Define clear authority boundaries (`1 writer per branch`, `Verifier` cannot edit product code, non-sandbox disclaimer). | `E04`, `E05`, `E09`, `E10`, `E13` |

### 4.4 M3 Context, Reasoning Routing & Host Adapters

| Capability / Concept | Upstream Source(s) & Path/Ref | Decision | Stackpowers Target | Rationale | Verification / Eval Test |
|---|---|---|---|---|---|
| `checkpoint-engine` & `checkpoint-resume` (`checkpoint`, `session-pickup`) | `pstack` (`pause-safely`, `session-pickup`, `recall`), `obra/superpowers` (SDD ledger) | improve | M3.1 ([`tools/lib/checkpoint.mjs`](tools/lib/checkpoint.mjs)), M3.2 ([`playbooks/checkpoint-resume.md`](playbooks/checkpoint-resume.md)) | Persist 10-field durable checkpoints in JSON+MD and reconcile against live git `HEAD`, working tree, contract revision, and disk artifacts before resuming workers. | `E08`, `tests/m3-checkpoint.test.mjs`, `sp checkpoint` |
| `context-compiler` (`recall`) | `pstack` (`guard-context`, `recall`) | improve | M3.1 ([`tools/lib/context-compiler.mjs`](tools/lib/context-compiler.mjs)) | Compile bounded, task-scoped worker briefs preserving `non_goals`, `invariants`, `decisions`, `rejected_hypotheses`, and `files_to_read` without transcript bloat. | `E08`, `tests/m3-context-budget.test.mjs`, `sp context` |
| `budget-router`, `model-routing` & `budget-management` | `pstack` (T0–T4 capability tiers & whole-task cost) | extend | M3.1 ([`tools/lib/budget.mjs`](tools/lib/budget.mjs)), M3.2 ([`playbooks/model-routing.md`](playbooks/model-routing.md)) | Route deterministic tools to `T0` (`model_required: false`), reuse fresh independent `PASS` receipts (`E24`), compute full `(coord+impl+verify+review+repair)/accepted`, and mark missing telemetry `"unavailable"`. | `E10`, `E11`, `E21`, `E24`, `tests/m3-context-budget.test.mjs` |
| `execution-routing` (`guard-context`) | GitHub Spec Kit (YAML executor hints), `pstack` (split/gather rules) | improve | M3.2 ([`playbooks/execution-routing.md`](playbooks/execution-routing.md)) | Split deterministic `T0` execution from semantic actors, gather compatible review lenses over shared context, route wide mechanical edits to `T0`, and degrade honestly when host capabilities lack. | `E05`, `E10`, `E21`, `E30`, `sp validate --strict` |
| Honest Host Adapters (`adapter-matrix`, `claude`, `agy`, `codex`, `opencode`, `cursor`) | `obra/superpowers` (multi-host adapters) | improve / exclude | M3.2 ([`adapters/MATRIX.md`](adapters/MATRIX.md), [`adapters/claude/README.md`](adapters/claude/README.md), [`adapters/agy/README.md`](adapters/agy/README.md), [`adapters/codex/README.md`](adapters/codex/README.md), [`adapters/opencode/README.md`](adapters/opencode/README.md), [`adapters/cursor/README.md`](adapters/cursor/README.md)) | Map all 8 catalog areas honestly across live-tested (`claude`, `agy`, `codex`), `unverified-live` (`opencode`), and `unsupported` (`cursor`) hosts without fabricating capabilities. | `E10`, `E23`, `tests/m3-adapters.test.mjs` |

