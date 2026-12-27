# Bot & Adversarial Review Triage Playbook

Triage human, automated bot, and adversarial subagent PR comments using a strict
`verify-before-agree` protocol (`fix | dismiss | ask`), grounding every patch or inline
rebuttal in direct codebase evidence while never auto-skipping high-risk safety domains.

## Applicability & Skip Rules
- **When:** Receiving PR review comments (human reviewers, CI/AI bots in `receiving-review`
  or `babysit-pr`) or evaluating adversarial subagent review claims.
- **Minimum Rigor:** `verified`.
- **Skip when:** Trivial `direct` local edits with no external review thread (`E01`).

## Roles & Authority
- **Primary Roles:** [Reviewer](../roles/reviewer.md) and [Worker/Owner](../roles/worker-owner.md).
- **Hard Safety Ban (`E20`):** **NEVER** auto-dismiss or pattern-skip comments touching
  **`auth`, `security`, `billing`, `data-loss`, `migration`, or `concurrency`** — every
  claim in those 6 domains requires direct code + test verification.

## Conditional Steps (`verify-before-agree`)
1. **Verify Directly Against Real Code Before Replying:**
   Read the exact `file:line`, surrounding callers, type/schema definitions, tests, and
   runtime constraints before agreeing or pushing back. Never judge a comment solely from
   its PR diff snippet.
2. **Demand Execution-Backed Proof for Runtime Blockers:**
   - When a reviewer or bot claims a runtime crash, race, or regression at `blocker`
     severity, write or run a `T0` reproduction check against real code.
   - Claims that cannot be reproduced or proven against actual callers/types downgrade to
     **`Unproven / Dropped`** instead of adding defensive `if (!x) return` clutter
     ([boundary-discipline.md](../principles/boundary-discipline.md)).
3. **Classify Every Comment into `fix | dismiss | ask`:**
   - **`fix`:** Verified bug, contract gap, or genuine boundary defect in scope -> apply
     minimal causal patch + targeted test, then re-verify on `HEAD` (`E07`).
   - **`dismiss`:** Factual false positive, YAGNI bloat (`E02`), or out-of-scope refactor ->
     post a concise inline rebuttal citing exact `file:line`, caller/type proof, and test
     output; log valid out-of-scope ideas to `.stackpowers/deferred-work.md` (`E25`).
   - **`ask`:** Genuine architectural trade-off, ambiguous spec, or One-Way Door (`E13`,
     `E16`) -> present concrete options and trade-offs to the human owner before editing.
4. **Track Bot False-Positive Noise (`candidate -> recurring -> strong`):**
   Record repeated false-positive bot signatures across runs by confidence tier:
   - `candidate`: 1st verified false alarm.
   - `recurring`: 2–3 verified repeats of the same false-positive rule/signature.
   - `strong`: `>=4` repeats; eligible for fast-triage with mandatory `file:line` check,
     never bypassing the 6 banned `E20` safety domains.

## 2-Stage Subagent Review
Run and triage review handoffs in strict order (`spec-reviewer` -> `quality-reviewer`)
before patching (`E02`, `E12`):

| Stage | Reviewer Role | Core Question | Handoff & Outcome |
|---|---|---|---|
| **Stage 1: Spec Compliance** | `spec-reviewer` | Does the claim prove a real contract, `acceptance[]`, invariant, or `E20` safety defect? | Verified -> `fix`; unproven/non-goal -> `dismiss` (`file:line`) or `ask`. Must clear before Stage 2. |
| **Stage 2: Code Quality** | `quality-reviewer` | Does it catch concrete complexity, coupling, reader-load, or perf debt in contract paths? | High-signal -> `fix`; nit/out-of-scope -> `dismiss` or defer (`E25`). |

Never run Stage 2 rewrites to appease a bot while Stage 1 spec blockers remain open.

## Adversarial & Cross-Model Interrogation
For `engineered` diffs, `E20` safety domains, or disputed `blocker` claims, run the full protocol in
[adversarial-interrogation.md](../skills/review-work/references/adversarial-interrogation.md):
- **Steel-man failure modes:** Challenge the patch from 3 adversarial angles—contract/edge inversion,
  `E20` trust/blast-radius attack, and `E05`/`E06` test/oracle gaming—rather than arguing strawmen.
- **Blind cross-model challenge:** Dispatch an independent actor (prefer a distinct model family; disclose
  same-model fallback with `independent_actor: false`, `E10`) using **only** `contract`, `git diff`,
  and `T0` outputs (strip author narrative to prevent anchoring).
- **Evidence-gated pushback:** Every adversarial `blocker` requires a runnable `T0` repro or exact
  `file:line` caller trace and emits the unified verdict JSON ([review-verdict-schema.md](../skills/review-work/references/review-verdict-schema.md)).
  Drop unproven claims; cap disputes at 2 evidence rounds before escalating trade-offs to `ask` (`E13`).

## Comment-Batch Triage Table
Before editing code or posting replies, classify the entire comment batch into one ledger:

| ID / Author | Domain / Risk | Direct Code Check (`file:line`, callers, tests) | Verdict | Action / Reply Evidence |
|---|---|---|---|---|
| `#101` (bot) | `auth` (`E20` ban) | `tools/lib/gate.mjs:44` skips token check if header absent | `fix` | Boundary reject + negative test; `sp verify run` |
| `#102` (bot) | Null guard / style | `tools/lib/scope.mjs:89` only called post-schema parse (`:21`) | `dismiss` | Inline reply citing `:21` + `tests/m2-scope.test.mjs` |
| `#103` (human) | Perf / scope | Suggests parser rewrite across 12 untouched files | `dismiss` | Cite contract boundary; log in `deferred-work.md` |
| `#104` (human) | API contract | Ambiguous if empty input returns `[]` or HTTP `400` | `ask` | Surface 2 options to owner before changing code |

## Inline Rebuttals: `<Good>` vs `<Bad>`

### `<Good>` Evidence-Backed Inline Replies
- **Dismissing a false-positive null guard (factual, zero sycophancy):**
  ```markdown
  Checked `tools/lib/scope.mjs:89`: `normalizeEntries(items)` is internal and only
  called from `reviewScope()` at `tools/lib/scope.mjs:21`, where `Array.isArray(items)`
  is already validated against `contract.schema.json`. Adding an internal
  `if (!items) return []` would mask caller bugs rather than guard untrusted input
  (verified via `node --test tests/m2-scope.test.mjs`, exit 0). Keeping as-is.
  ```
- **Confirming and fixing a verified `E20` defect (concise, direct):**
  ```markdown
  Verified at `tools/lib/gate.mjs:44`: missing `actor` fell through to the truthy
  default branch. Added explicit boundary rejection and a negative-control test in
  `<sha>`; `node --test tests/m3-gate.test.mjs` passes (exit 0).
  ```

### `<Bad>` Sycophantic or Unverified Replies
- **Performative agreement + defensive bloat:**
  ```markdown
  Great catch, thank you so much! You're totally right — I'll add
  `if (!items || !items.length) return []` everywhere just to be extra safe!
  ```
- **Hand-wavy dismissal without codebase proof:**
  ```markdown
  I don't think that can happen in practice, resolving this thread.
  ```
Why `<Bad>` fails: blindly mutates production code to silence a thread (adding silent
failure masks), substitutes performative praise for verification, or dismisses claims
without `file:line` and `T0` evidence.

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Easier to add guard & resolve" | Defensive clutter masks upstream bugs (`boundary-discipline`) | Verify caller invariant at `file:line` first |
| "Bot always cries wolf here" | Skipping `auth`/`migration`/`concurrency` hides outages | Enforce `E20` 6-domain Hard Safety Ban always |
| "Senior reviewer said so, obey" | Reviewers miss distant callers and hidden tests too | Cross-check `file:line`, callers, and `T0` tests |
| "Fix Stage 2 nits first" | Style churn wastes work if Stage 1 changes shape | Clear `spec-reviewer` before `quality-reviewer` |
| "Loosen test to please bot" | Weakening assertions hides real regressions (`E05`) | Reject any edit that skips/weakens tests (`E05`) |

## Scope & Non-Duplication Boundaries
- Core review lenses live in [review-work](../skills/review-work/SKILL.md); PR loop
  mechanics live in [finish-work](../skills/finish-work/SKILL.md).
- Never weaken tests (`E05`) or expand scope (`E29`) just to appease a review thread.
- Keep public inline replies grounded in codebase facts and `T0` outputs, never sycophancy.

## Exit Criteria & Evidence
- Every comment in the batch is triaged (`fix | dismiss | ask`) with concrete proof:
  `fix` verified by fresh `HEAD` receipt (`E07`), `dismiss` backed by `file:line` and `T0`
  repro evidence, and `ask` escalated cleanly with zero sycophancy.

## Canonical References
- [Boundary Discipline](../principles/boundary-discipline.md), [Laziness Protocol](../principles/laziness-protocol.md), [Reversible Autonomy](../principles/reversible-autonomy.md), [Minimize Reader Load](../principles/minimize-reader-load.md)
- [Correctness Lens](../lenses/correctness.md), [Security Lens](../lenses/security.md), [Scope Integrity Lens](../lenses/scope-integrity.md)
- [Reviewer Role](../roles/reviewer.md), [Worker/Owner Role](../roles/worker-owner.md), [Deferred Work Template](../templates/deferred-work.md)
- Skills: [review-work](../skills/review-work/SKILL.md), [finish-work](../skills/finish-work/SKILL.md), [execute-work](../skills/execute-work/SKILL.md)
- Review protocols: [review-verdict-schema.md](../skills/review-work/references/review-verdict-schema.md), [adversarial-interrogation.md](../skills/review-work/references/adversarial-interrogation.md)
