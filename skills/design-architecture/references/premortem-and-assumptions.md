# Architecture Pre-Mortem & Hidden-Assumption Stress Test

On-demand architectural depth reference for [design-architecture](../SKILL.md).
Challenge hidden structural assumptions and simulate concrete failure modes **before** committing module boundaries, schemas, or `.stackpowers/plan.json` slices.

## Apply / Skip
- **Apply:** `engineered`+ changes, new boundaries/APIs, multi-slice plans, migrations, or evidence-driven `replan`.
- **Skip (`E01`, `E29`):** Trivial `direct` edits or simple `verified` fixes with settled boundaries.

## 1. Experience-First `2-Shape` Gate
Pair the Caller-First `2-Shape Rule` with [experience-first.md](../../../principles/experience-first.md):
1. Write the real caller/user interaction (CLI invocation, HTTP request/response, or UI state transition) for both candidate shapes **before** naming internal helper files or storage layouts.
2. Compare how each shape handles empty states, malformed input, timeouts, and partial failures—not just the happy path.
3. Reject any candidate whose internal layering leaks implementation details onto callers ([boundary-discipline.md](../../../principles/boundary-discipline.md), [subtract-before-add.md](../../../principles/subtract-before-add.md)).

## 2. Socratic Architectural Assumption Interrogation
Before freezing a boundary, interrogate the hidden premises embedded in the chosen design (extending [socratic-premortem.md](../../frame-task/references/socratic-premortem.md)):

| Architectural Axis | Hidden Premise to Challenge | Concrete Falsifying Question |
|---|---|---|
| **Single Ownership** | "One module implicitly owns this state." | Which exact file/schema is the single source of truth if two slices or processes touch it? |
| **Failure Propagation** | "Downstream errors bubble cleanly." | What does the caller observe if the filesystem, network, subprocess, or parser fails mid-step? |
| **Cross-Platform / Runtime** | "It works on my shell." | Does this rely on POSIX-only paths, bash syntax, external binaries, or non-loopback ports that break on Windows/CI? |
| **Migration & Deletion (`E30`)** | "We can keep a compatibility shim forever." | How does the old path get deleted cleanly ([migrate-and-delete.md](../../../principles/migrate-and-delete.md)) without dual-write drift? |
| **Parallel Slice Disjointness** | "Slices look independent on paper." | Do two same-wave slices touch a shared registry, helper, or test fixture that causes merge/runtime collisions? |

## 3. Architecture Pre-Mortem Table
Simulate failure before writing production code:

> **Pre-Mortem Prompt:** *"Six weeks after merging this architecture, a painful regression or scaling outage traces directly back to our design choice. What broke, and what cheap structural guard would have prevented it?"*

Capture the top 3–5 concrete scenarios in `.stackpowers/design.md`:

| Failure Scenario | Likelihood / Impact | Early Signal | Structural Prevention (Type / Schema / Guard) | Spike Needed? |
|---|---|---|---|---|
| `<concrete failure>` | `High \| Med \| Low` | `<observable metric/error>` | `<schema invariant, type guard, or runtime check>` | `Yes (spike) \| No` |

### Decision Rules
- **High-impact + unverified premise -> Mandatory Spike:** Do not guess in production code; run a time-boxed falsifying probe via [architecture-spike.md](../../../playbooks/architecture-spike.md).
- **Mechanical prevention over prose:** Convert every recurring failure mode into a type, JSON schema, or deterministic check ([model-the-domain.md](../../../principles/model-the-domain.md)).
- **Respect `contract.intent` (`E16`, `E29`):** Pre-mortem findings tighten invariants and slice order; they never authorize unrequested rewrites or new features outside `contract.scope`.

## 4. Executable Plan Validation
Before executing slices, validate `.stackpowers/design.md` and `.stackpowers/plan.json` deterministically:
- Scaffold plan artifacts: `sp plan init --repo . --json`
- Validate slice acyclicity, disjoint `allowed_paths`, `red_test`, and `acceptance_refs`: `sp plan validate --plan .stackpowers/plan.json --contract .stackpowers/contract.json --json`

## References
- [design-architecture](../SKILL.md), [architecture-spike.md](../../../playbooks/architecture-spike.md), [architecture.md](../../../lenses/architecture.md)
- [experience-first.md](../../../principles/experience-first.md), [socratic-premortem.md](../../frame-task/references/socratic-premortem.md)
