# Socratic Assumption Interrogation & Framing Pre-Mortem

On-demand framing depth reference for [frame-task](../SKILL.md).
Surface blocking hidden assumptions and realistic failure modes **before** locking `contract.intent`, `acceptance[]`, and `non_goals[]`.

## Apply / Skip
- **Apply:** `verified`+ tasks with ambiguous scope, user-facing flows, external integrations, migrations, or security/authority boundaries (`E13`, `E18`).
- **Skip (`E01`):** Obvious `direct` edits, mechanical typos, or read-only factual lookups already settled by reading code ([laziness-protocol.md](../../../principles/laziness-protocol.md)).

## 1. Experience-First Surface Check
Apply [experience-first.md](../../../principles/experience-first.md) before discussing internal modules:
1. State the exact user or caller entry point (CLI flags, HTTP request, UI view, or function call).
2. Pin down observable **happy**, **empty**, **invalid-input**, and **failure/recovery** outcomes.
3. For wireframes, design memos, or Mermaid flows, inspect the rendered experience early with `sp plan preview --file <path> --no-open --once` (or live browser preview) before writing production code.

## 2. Socratic Hidden-Assumption Interrogation
Never dump a 15-question questionnaire. First inspect the repo (`sp context recall --git`, existing callers/tests) to answer non-blocking questions yourself.
Ask **only** blocking questions whose answer changes `contract.intent`, `non_goals[]`, `acceptance[]`, or `scope`—ideally 1–3 focused questions at a time with concrete default proposals.

### Five Probe Axes
| Axis | Hidden Assumption to Challenge | Concrete Socratic Question |
|---|---|---|
| **Experience & Edge States** | "Only the happy path matters." | What should the user see on empty input, invalid format, timeout, or partial failure? |
| **State & Compatibility** | "Callers can migrate atomically." | Which existing callers, files, or schemas must keep working unchanged during rollout? |
| **Failure & Reversibility** | "Partial writes can just be retried." | If step 2 fails after step 1 writes, how do we recover without corrupting state? |
| **Workload & Evidence (`E18`)** | "It must be fast / handle scale." | What representative workload and baseline exist today? (If absent, record `"unavailable"`.) |
| **Authority & Boundaries (`E13`, `E15`)** | "Implement implies merge/deploy." | Where does authority stop (`plan`, `review`, `implement-and-verify`, `merge-ready`) and what is explicitly a `non_goal`? |

### Compact Assumption Ledger
Record unverified assumptions before initializing `.stackpowers/contract.json`:

| Assumption | Status | Falsifying Check or Question | Impact If Wrong |
|---|---|---|---|
| `<claim>` | `verified \| inferred \| unverified` | `<code check, probe, or user question>` | `<contract field or slice affected>` |

*Stop rule:* If an `unverified` assumption blocks `acceptance[]` or crosses a One-Way Door (`E13`), emit `BLOCKED` and ask the owner instead of guessing.

## 3. Framing Pre-Mortem (Before Locking Contract)
Run a 2-minute failure simulation before finalizing [contract.schema.json](../../../schemas/contract.schema.json):

> **Pre-Mortem Prompt:** *"Assume this task shipped cleanly, passed local checks, and failed painfully in production or review two weeks later. Name the 3 most plausible causes."*

Translate each plausible cause into a concrete framing safeguard:

| Failure Mode Category | Pre-Mortem Question | Contract / Plan Safeguard |
|---|---|---|
| **Wrong Problem (`E16`)** | Did we optimize an internal metric while breaking the real user journey? | Tighten `contract.intent` and add an entry-surface `acceptance[]` check. |
| **Silent Scope Creep (`E02`)** | Which tempting refactor or adjacent feature could sneak into the diff? | Add explicit entries to `contract.non_goals[]` and `scope.denied_paths`. |
| **False-Green Proof (`E06`)** | Could tests pass while the real CLI/API/UI path stays broken? | Require real-surface verification plus a negative-control / fault-probe check. |
| **Integration / Env Drift (`E19`)** | What Windows/POSIX path, encoding, network, or permission quirk could break CI? | Encode platform invariant in `contract.invariants[]` or run an [architecture-spike.md](../../../playbooks/architecture-spike.md). |
| **Irreversible Side Effect (`E13`)** | Could a retry overwrite user data, active state, or destructive DB tables? | Require `--dry-run`, backup/archive guard, or explicit owner confirmation. |

## Anti-Rationalization Counter-Table
| Framing Shortcut | Why It Fails | Required Counter |
|---|---|---|
| "The prompt is short, so I'll infer all edge cases." | Silent guesses cause Misunderstood diffs (`E16`). | Log inferred defaults in the assumption ledger; ask on blocking ambiguity. |
| "Let's ask 12 questions upfront to be thorough." | Interrogation theater burns user time (`E01`). | Resolve code-checkable facts first; ask only blocking contract deltas. |
| "We'll figure out error UX during implementation." | Internals harden before UX is checked. | Specify empty/error/recovery behavior first ([experience-first.md](../../../principles/experience-first.md)). |
| "Pre-mortem is overkill for a medium feature." | 3 missed failure modes cost 10x more in rework (`E03`). | List top 3 failure causes in 60 seconds and fold into `invariants[]`/`non_goals[]`. |

## References
- [frame-task](../SKILL.md), [experience-first.md](../../../principles/experience-first.md), [intent-alignment.md](../../../lenses/intent-alignment.md)
- [attack-the-premise.md](../../../principles/attack-the-premise.md), [architecture-spike.md](../../../playbooks/architecture-spike.md)
