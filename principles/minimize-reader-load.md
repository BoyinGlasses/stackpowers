# Minimize Reader Load

**Rule of thumb:** Delete ~99% of self-narrating comments; rename or re-type unclear code, and keep comments strictly for external constraints code cannot express.

## When It Applies
- Writing or reviewing code diffs (`review-work`, `deslop`) and PR descriptions.
- Auditing confession comments (`"DO NOT REMOVE"`, `"HACK"`) via `sp garden audit`.

## Guidance
1. A comment explaining confusing code you just wrote is a signal to clarify names, types, or control flow instead.
2. Turn `"IMPORTANT: do not remove"` warnings into types, lints, or executable regression tests (`E14`).
3. Keep comments **only** for the 5 external-constraint exceptions: (a) external bug/issue URLs, (b) RFC/spec citations, (c) OS/hardware/runtime quirks, (d) measured hot-path/perf invariants, or (e) legal/license/security notices.
4. Strip AI rhetorical slop (`"not just X, but Y"`, inflated filler) from docs and PR notes.

## Common Failure Modes
- Restating line-by-line what syntax already says (`// increment counter`).
- Deleting a genuine OS-quirk or license notice comment along with noise.

## Scope & Workflow Boundary (`E29`)
Non-workflow guidance (`E29`): Loading this principle informs local judgment only. It is **not** permission or authorization to initiate extra work, expand task scope, or perform broad unrequested refactors.
