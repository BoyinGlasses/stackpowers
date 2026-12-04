# Encode Lessons

**Rule of thumb:** Turn repeatable faults into executable/structural constraints.

## When It Applies
- Analyzing recurring review rejections, reverts, regressions, or escaped defects (`E14`).
- Deciding whether a failure warrants a permanent change vs one-off repair (`improve-workflow`).
- Reviewing candidate lint rules, static checks, schemas, or prompt rules before adoption.

## Guidance
1. Act on **repeatable failure classes**, not one-off accidents.
2. Apply the `correct-at-the-source` hierarchy from strongest to weakest:
   - **Architecture / Data Model / API**: make invalid states unrepresentable (`model-the-domain.md`).
   - **Static Enforcement / CI / Types**: catch violations deterministically before runtime.
   - **Executable Tests / Tools**: add regression controls or T0 levers (`build-the-lever.md`).
   - **Concise Prompt Guidance**: update skill/reference prose only when structural checks cannot express the rule.
3. Validate every new rule or check against historical faults (must catch the defect) and valid baselines (no unacceptable false positives) (`E14`).
4. Keep active-run acceptance gates frozen until candidate policy changes pass isolated evaluation (`roles/evaluator.md`).

## Common Failure Modes
- Appending a long prose rule after every single mistake, bloating prompts without preventing repeats.
- Shipping a rigid heuristic check that blocks legitimate refactors on line count alone (`E17`).
- Altering active-run gates mid-task instead of evaluating policy updates on frozen fixtures (`E14`).

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, modify active task gates, or refactor unrelated code.
