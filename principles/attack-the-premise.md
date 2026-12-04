# Attack the Premise

**Rule of thumb:** Two same-premise failures at one gate require direct premise test.

## When It Applies
- Two consecutive repair attempts share the same causal assumption and fail at the same gate (`E03`).
- Evidence contradicts the current plan, environment assumption, or mental model of the defect.
- Repeated test/CI failures tempt a third incremental patch or gate relaxation (`E05`).

## Guidance
1. **Stop patching on the 2nd failure** sharing the same premise at the same gate (`E03`).
2. State the shared causal premise explicitly (for example: *"cache key omits tenant ID"* or *"driver uses legacy DOM selector"*).
3. Design and run a minimal **discriminating test** that directly proves or falsifies that premise before a 3rd edit.
4. If the premise is false, roll back or discard dependent patches and re-diagnose from observed evidence; preserve `non_goals` and gate thresholds.
5. If the premise holds, investigate the deeper mechanism, verifier/environment drift (`E04`, `E19`), or contract inconsistency—never auto-pass at a retry limit.

## Common Failure Modes
- Applying a 3rd, 4th, and 5th patch under the same broken hypothesis while burning budget (`E03`).
- Blaming the gate and weakening assertions or thresholds instead of questioning the premise (`E05`).
- Issuing an arbitrary reset that drops `non_goals`, rejected hypotheses, or failed-attempt records (`E08`).

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand scope, or bypass failing gates.
