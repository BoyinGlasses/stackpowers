# Browser / Playwright Integration (Optional)

Optional integration for real-product UI runtime verification (DOM state, user interactions, console/network errors, persistence across reload, and visual states). Reuses project-local Playwright/browser test runners or already-configured host browser MCP tools without introducing a custom Stackpowers browser server.

## Availability Detection

1. Inspect the target repository before claiming browser runtime capability:
   - Check `package.json` or test configs for `@playwright/test`, `playwright`, or existing browser E2E scripts.
   - Probe whether the browser binary and local test server/preview entrypoint actually launch in the current environment (`node bin/sp.mjs verify run --driver <path> --json`).
   - Check whether the active host exposes a native browser/Playwright tool when interactive inspection is needed.
2. Never treat unit tests, mocked DOM renders, or static HTML reads as live browser execution (`E06`).

## Read-Only Default, Test Isolation & Authorization Rules

- **Read-only observation by default:** Inspecting rendered pages, console logs, network responses, and accessibility trees on reference or local preview URLs is read-only.
- **Isolated local/test environments for interactions:** Form submissions, state mutations, and persistence-after-reload checks in [Feature Map Template](../templates/feature-map.json) MUST run against local dev servers or disposable seeded test environments with cleanup.
- **Zero production/real-user mutations:** Never drive authenticated real-user accounts or production web apps to test writes, deletes, or billing/account flows.
- **Explicit authorization & credential hygiene:** Testing auth-gated staging or test-tenant UI flows requires explicit user authorization and dedicated synthetic test credentials. Never commit session cookies, storage-state JSON, or bearer headers into the repo or `.stackpowers/` logs.

## Honest `E10` Fallback Behavior

- **Missing Playwright/browser binary or unlaunchable UI server:** Record UI acceptance verification as `INCONCLUSIVE` or `BLOCKED` (`E31`) in evidence receipts—never mark UI behavior `PASS` based on code reading, static CSS/JSX inspection, or mocked component tests.
- **Headless/OS sandbox limits:** If the host sandbox blocks browser launch or localhost binding, report the exact runtime blocker and leave UI runtime verification explicitly unverified (`E10`).

## Canonical References
- [Optional Integrations Overview](README.md)
- [Design Verification Skill](../skills/design-verification/SKILL.md)
- [Create Verifier Playbook](../playbooks/create-verifier.md)
- [Feature Map Template](../templates/feature-map.json)
- [Prove It Works](../principles/prove-it-works.md)
- [Verifier Role](../roles/verifier.md)
