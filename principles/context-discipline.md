# Context Discipline

**Rule of thumb:** Only needed context, durable state outside chat.

## When It Applies
- Bootstrapping sessions, compiling worker briefs, handling compaction, or resuming interrupted work (`E08`, `E22`).
- Preventing wasted reads across parallel workers or expensive reviewer models (`E11`, `E21`).
- Keeping coordinator state clean across multi-step or multi-task execution.

## Guidance
1. Use **progressive disclosure**: read discovery metadata -> active skill/playbook -> specific references or slices only as needed.
2. Persist durable work state outside chat: contract, `non_goals`, decisions, rejected hypotheses, and 10-field checkpoints ([checkpoint.md](../templates/checkpoint.md)) (`E08`).
3. Store large logs, traces, and diffs as artifacts on disk and pass concise pointers rather than raw dumps.
4. Separate coordinator context (intent, graph, blockers, pointers) from scoped worker briefs (task files, local invariants).
5. Never read every raw file or paste all principles and transcripts into every agent; read selectively and verify paths before citing.

## Common Failure Modes
- Pasting entire principles, transcripts, or multi-megabyte logs into every worker prompt.
- Losing `non_goals`, rejected hypotheses, or exact `HEAD` revisions across context compaction (`E08`).
- Inferring file contents from filenames alone without inspecting actual artifacts.

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand scope, or trigger unrequested compaction/handoffs.
