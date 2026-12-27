# Investigation Route Playbook

Answer technical questions (`explain`, `why`, `how`, `trace`, `analyze`) with grounded
`file:line` and read-only command evidence—zero file edits or unrequested refactors.

## Applicability & Roles (`E01`, `E15`, `E29`)
- **Route:** `investigation` ([routes.md](../skills/using-stackpowers/references/routes.md),
  [rigor-modes.md](../skills/using-stackpowers/references/rigor-modes.md) ); rigor `direct` (`verified` only for
  read-only repro); write boundary `none` ; endpoint `explain`
  ([contract.schema.json](../schemas/contract.schema.json)). Re-route explicit edits to `bug-fix` /`feature`/`refactor`
  or diff critiques to `review-only` .
- **Roles:** [Verifier](../roles/verifier.md) read-only investigator or [Architect](../roles/architect.md) for boundary
  analysis. Never escalate `explain` into edits or cleanups (`E15`, `E29` ).

## Conditional Steps
1. **Lock `explain` boundary:** Route via [using-stackpowers](../skills/using-stackpowers/SKILL.md) /
  `sp route-preflight --prompt "<text>" --json` ; keep zero-write boundary active.
2. **Read targeted files (`E22`):** Inspect directly relevant symbols, callers, configs, and schemas—skip repo-wide
  dumps and heavy SDLC ceremony (`E01`).
3. **Run read-only diagnostics (`T0`, `E15` ):** Use `git log` , `git diff` , `node --test` , or read-only CLI probes
  capturing stdout and exit status.
4. **Separate facts from hypotheses (`E18`, `E31` ):** Cite `file:line` spans and command output; mark unverified paths
  or missing telemetry `"unavailable"` .
5. **Defer incidental findings (`E25`, `E29` ):** Note unrelated bugs briefly or for
  [deferred-work.md](../templates/deferred-work.md) —never edit.

## Exit Criteria & References
- Grounded answer with `file:line` citations and zero modified tracked files (`git status` clean). Stop at `explain`.
- [Prove It Works](../principles/prove-it-works.md) , [Policies](../principles/policies.md) ,
  [Context Discipline](../principles/context-discipline.md)
