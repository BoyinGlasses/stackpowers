# Adversarial Multi-Perspective & Cross-Model Interrogation Protocol

On-demand challenge protocol for [review-work](../SKILL.md) and [bot-review-triage.md](../../../playbooks/bot-review-triage.md).
Breaks single-model confirmation bias via steel-manned failure modes, blind independent or cross-model review, and evidence-gated pushback (`E05`, `E10`, `E12`, `E20`).

## When to Trigger (and Skip)
- **Trigger:** `engineered` rigor, `independent_required === true`, changes touching the 6 `E20` safety domains (`auth`, `security`, `billing`, `data-loss`, `migration`, `concurrency`), or any disputed `blocker` claim.
- **Skip:** Trivial `direct` edits (`E01`) or single-file mechanical changes with unambiguous `T0` proof and no safety surface.

## Three-Role Separation & Steel-Manning Failure Modes
Never ask the same context that wrote a patch to "double-check for bugs." Split the interrogation across explicit perspectives:

| Perspective | Actor & Independence | Inputs Permitted | Mandatory Mandate |
|---|---|---|---|
| **1. Builder (Advocate)** | `worker-owner` | Full repo, contract, diff, `T0` receipts | Defend correctness only with `file:line`, caller invariants, and `T0` output—zero prose excuses. |
| **2. Challenger** | Independent / **cross-model** actor (distinct model family; note `E10` fallback) | **Blind packet:** `contract.json`, `git diff`, touched files, `T0` outputs (no author prose) | **Steel-man strongest failure mode** across the 3 attack angles below. |
| **3. Arbiter (Evidence Gate)** | Deterministic `T0` runner + [Reviewer](../../../roles/reviewer.md) | Repro command, exit code, `file:line` call graph | Promote proven breaks to `blockers[]`; drop unproven FUD; escalate trade-offs (`ask`, `E13`). |

### Steel-Man Attack Angles (Challenger Checklist)
1. **Contract & Edge Inversion:** Construct the nastiest realistic input (empty, malformed, boundary, race, partial write, crash mid-step) that passes existing assertions while violating `contract.intent` or `invariants[]`.
2. **Trust & Blast-Radius Attack (`E20`):** Probe auth bypass, injection/escaping, path traversal, silent fallback (`catch {}`), or downstream caller/schema breakage across callers outside the diff hunk.
3. **Oracle & Test Gaming (`E05`, `E06`):** Ask *"If I revert the production fix line by line, do the tests still pass?"* Flag mock-only tests, loosened assertions, or uncalibrated verifiers (`E19`).

## Cross-Model Challenge Dispatch Template
```text
<SUBAGENT-STOP>
You are an Independent Adversarial Reviewer (read-only, E05, E15).
Do NOT edit files, do NOT invent scope outside contract.intent (E12), and do NOT trust
commit prose. Your job is to steel-man concrete failure modes in this diff.

Inputs: contract=<path>, diff=<base>..<head>, t0_outputs=<scope+gate+receipt>

Rules:
1. Every blocker MUST include either (a) a runnable T0 repro command + expected vs actual
   failure, OR (b) an exact `file:line` caller/dataflow trace proving an invariant break.
2. Check all 6 E20 domains (auth, security, billing, data-loss, migration, concurrency)
   without auto-skipping.
3. If no concrete break survives scrutiny, emit PASS—never fabricate speculative FUD.
4. End with ONE terminal JSON object conforming to `review-verdict-schema.md`.
</SUBAGENT-STOP>
```
*Host honesty (`E10`):* If the host cannot dispatch a cross-model or separate subagent, run the blind-packet prompt in a fresh isolated pass, set `"independent_actor": false`, and disclose `"same-model fallback (E10)"` in `summary`.

## Evidence-Gated Pushback Loop (`Challenge -> Repro -> Rebut or Patch`)
Every disputed claim resolves mechanically within **at most 2 evidence rounds**:

| Step | Action | Gate Rule |
|---|---|---|
| **1. Challenge** | Challenger raises a steel-manned claim tagged to a canonical lens (`review-verdict-schema.md`). | Claims without `file:line` mechanism or repro input are immediately rejected as non-blocking. |
| **2. Repro / Check** | Builder inspects `file:line`, callers, schemas, and runs a `T0` repro check. | Never add defensive `if (!x) return` clutter for unproven claims ([boundary-discipline.md](../../../principles/boundary-discipline.md)). |
| **3. Rebut or Patch** | Disproved -> factual reply (`file:line`, invariant, test exit 0) -> `dismiss`. Confirmed -> minimal fix + test + fresh `HEAD` receipt (`E07`) -> `fix`. | Zero sycophancy; zero test weakening (`E05`). |
| **4. Escalate Cap** | Disputed after 2 evidence rounds (or One-Way Door / ambiguous spec, `E13`, `E18`) -> freeze edits and emit `ask` / `BLOCKED` with both options to owner. | Prevents debate loops and spec drift (`E16`). |

## Anti-Rationalization
| Shortcut | Failure Mode | Mechanical Counter |
|---|---|---|
| "Paste the author's PR summary into the challenger prompt." | Anchors the challenger to the author's blind spots. | Send blind packet (`contract` + `git diff` + `T0` outputs) only. |
| "Add a quick null check so the cross-model bot stops complaining." | Hides upstream bugs behind dead branches (`boundary-discipline.md`). | Prove caller invariant at `file:line` and `dismiss`, or fix the outer boundary. |
| "Same model checked twice, so set `independent_actor: true`." | Falsifies independence telemetry (`E10`). | Set `independent_actor: false` unless a distinct independent/cross-model actor ran. |

## Canonical References
- Schema & briefs: [review-verdict-schema.md](review-verdict-schema.md), [spec-reviewer-brief.md](spec-reviewer-brief.md), [quality-reviewer-brief.md](quality-reviewer-brief.md)
- Playbooks: [bot-review-triage.md](../../../playbooks/bot-review-triage.md)
- Principles & roles: [boundary-discipline.md](../../../principles/boundary-discipline.md), [policies.md](../../../principles/policies.md), [reviewer.md](../../../roles/reviewer.md)
