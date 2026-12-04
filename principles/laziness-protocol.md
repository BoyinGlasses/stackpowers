# Laziness Protocol

**Rule of thumb:** Smallest sufficient solution for current need.

## When It Applies
- Choosing between reusing existing code/APIs and introducing new layers or dependencies.
- Sizing process rigor for obvious edits (`direct`) versus risky or multi-unit changes (`E01`, `E28`).
- Reviewing proposed registries, queues, caches, or plugin layers against concrete evidence (`E02`).

## Guidance
1. Inspect existing project code, native commands, and tests before proposing new abstractions or infrastructure.
2. Solve the stated problem directly; defer speculative extensibility, extra output formats, and unrequested caches (`E02`).
3. Do not invent supporting infrastructure (`Elasticsearch`, `Redis`, background job queues, microservices) without observed need.
4. Distinguish genuine contract requirements (such as escaping, ordering, or access control) from bloat (`E02`, `E17`).
5. Match process ceremony to real uncertainty—skip multi-agent panels and design docs for trivial edits (`E01`).

## Common Failure Modes
- Building `ExportRegistry`, `JobQueue`, or `ExportCache` for a simple CSV export (`E02`).
- Running full design and review panels on a one-line typo or obvious config fix (`E01`).
- Over-provisioning infrastructure on a `"search bar"` prompt before checking whether data fits in memory (`E28`).

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand task scope, delete unrelated code, or trigger a workflow.
