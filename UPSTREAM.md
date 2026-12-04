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
