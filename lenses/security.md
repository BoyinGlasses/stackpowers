# Security Lens

Non-workflow review guidance (`E15`, `E29`): Informs security review judgment only; never authorizes writes or bypasses host/CI controls (`E13`).

## Purpose & Risk Question
Does the change preserve authorization boundaries, input sanitization, secret hygiene, and safe command/file handling (`E20`, `E13`)?

## Applicability & Skip Triggers
- **Apply (risk-triggered):** Diffs touching auth/permissions/access control (`E20`), parsing/escaping (CSV/SQL/HTML/shell), subprocess execution, secrets/credentials, network/DB/forge writes, file paths, or plugin hooks.
- **Skip:** Pure internal non-privileged refactors or documentation with no trust boundary exposure (`E01`).

## What to Inspect
- Preservation of access-control checks (such as tenant bounds and admin guards) across modified callers (`E20`).
- Secret hygiene: zero credentials/tokens in committed files, fixtures, or artifact logs.
- Injection/escaping hazards (shell invocation, Windows stubs, CSV formula/quote escaping, path traversal) and explicit endpoint authority (`E13`).

## Concrete Evidence Requirements
- Unauthorized-actor negative test output proving denial (`03` §5, `E20`), plus exact `file:line` of modified guard or parser.
- Remember role/skill prose is **not** an OS or security sandbox; verify real host/CI/auth enforcement rather than prompt claims.

## Verdict & Output Contract
- **Verdicts:** `PASS` | `FAIL` (`blocker`: auth bypass, secret leak, injection, unauthorized write/merge) | `INCONCLUSIVE` | `BLOCKED`.
- **Severity:** `blocker | suggestion | deferred`.

## Composition, Merging & `E12` Discipline
- Shares diff + caller context with [correctness.md](correctness.md) and [regression-blast-radius.md](regression-blast-radius.md); emits a dedicated `## Security` section (`E12`).
- Unrelated legacy hardening findings defer in the reply, or to `.stackpowers/deferred-work.md` ([deferred-work.md](../templates/deferred-work.md), `E25`) only with write authority; never invent new security requirements outside risk/contract.
