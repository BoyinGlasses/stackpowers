# Browser / UI Verification Checklist & Optional Playwright Guidance

Manual UI/visual verification checklist and optional guidance for repositories that already
install their own Playwright suite or run inside a host with a live browser tool (`E06`,
`E10`, `E31`). **Stackpowers does not bundle a Playwright runner, browser binary, or
auto-executing UI harness.**

## Honest Capability Boundary (`E10`, `E31`)

Probe live browser availability before claiming rendered UI verification:
1. **Project-installed Playwright / E2E suite (optional, user-maintained):**
   - Verify the target repo itself installs `@playwright/test` or `playwright` and launches
     cleanly (`npx playwright --version`) against a local preview/test server.
   - If you author a repo-local script, you may invoke it through `sp verify run --driver <path> --repo <dir> --json`
     (or polyglot `playwright test` command-form); Stackpowers executes only what the project provides.
2. **Host-native Browser tool (optional):**
   - If the active host exposes a live browser tool capable of opening a local preview URL,
     reading console/network logs, driving real clicks/forms/keyboard focus, and saving
     screenshots + DOM snapshots, guide it with
     [Browser QA Brief](../skills/design-verification/references/browser-qa-brief.md).
3. **Manual human checklist / Neither available -> Honest `BLOCKED` (`E10`):**
   - Without a project-installed browser runner or live host browser tool, automated UI runtime
     verification cannot run. Emit `verdict: "BLOCKED"` with the exact missing-runtime detail
     (or ask a human operator to complete the manual checklist below). Never mark UI `PASS`
     from unit tests, JSDOM renders, or static CSS/JSX reading (`E06`).

## Manual & Interactive Verification Checklist

Verify every applicable item against a local preview server pinned to `git rev-parse HEAD`:
- **Zero runtime errors:** Attach or inspect console, uncaught pageerror, failed network, and
  unexpected `4xx`/`5xx` checks before navigation (scenario-scoped negative tests allowlisted only).
- **Interactive state transitions:** Exercise forms (invalid -> valid -> reload persistence),
  modals/drawers (focus trap + `Escape` focus return), navigation (tabs/Back/Forward/deep-link),
  async states (loading/empty/error+retry), and `Tab` focus rings.
- **4-cell Viewport x Theme matrix:** Check `desktop-light` / `desktop-dark` (`1440x900`) and
  `mobile-light` / `mobile-dark` (`390x844`) with reduced motion and loaded fonts: verify
  `scrollWidth <= clientWidth`, contrast/tokens, and screenshot + DOM/ARIA parity
  ([Visual Parity Checklist](../skills/design-verification/references/visual-parity-checklist.md)).
- **SHA-bound artifacts:** Save screenshots, DOM snapshots, and console/network logs under
  `.stackpowers/runs/<run-id>/visual/<head-sha>/` and record exact observed results in
  [evidence-receipt.json](../templates/evidence-receipt.json).

## Optional Pattern: User-Authored Project Playwright Script

Only for repos with Playwright already installed and a local preview server running. Copy and
adapt into a repo-owned driver (for example `.stackpowers/verifiers/ui-visual.mjs`):

```js
// Illustrative user-authored script (requires project-installed playwright + running preview server)
const errors = { console: [], page: [], network: [] };
const allowStatus = new Set(['POST /api/login:401']); // scenario-scoped negative tests only
const cells = [
  { id: 'desktop-light', viewport: { width: 1440, height: 900 }, colorScheme: 'light', dpr: 1 },
  { id: 'desktop-dark',  viewport: { width: 1440, height: 900 }, colorScheme: 'dark',  dpr: 1 },
  { id: 'mobile-light',  viewport: { width: 390,  height: 844 }, colorScheme: 'light', dpr: 2 },
  { id: 'mobile-dark',   viewport: { width: 390,  height: 844 }, colorScheme: 'dark',  dpr: 2 },
];
for (const c of cells) {
  const ctx = await browser.newContext({
    viewport: c.viewport, deviceScaleFactor: c.dpr,
    colorScheme: c.colorScheme, reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'UTC',
  });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.console.push(m.text()); });
  page.on('pageerror', (e) => errors.page.push(String(e)));
  page.on('requestfailed', (r) => errors.network.push(`${r.method()} ${r.url()} FAILED`));
  page.on('response', (res) => {
    const key = `${res.request().method()} ${new URL(res.url()).pathname}:${res.status()}`;
    if (res.status() >= 400 && !allowStatus.has(key)) errors.network.push(key);
  });
  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  // Check interactive flows, mobile overflow (scrollWidth <= clientWidth), and save artifacts.
  await ctx.close();
}
// Exit 1 with {"verdict":"FAIL","observed":"..."} on any error or baseline drift.
```

When you maintain such a repo-local script, calibrate positive + negative control runs via:
```sh
sp verify run --driver .stackpowers/verifiers/ui-visual.mjs \
  --negative-control .stackpowers/verifiers/ui-visual.neg.json --contract <c> --repo . --json
```

## Read-Only Default, Test Isolation & Authorization Rules

- **Read-only observation by default:** Inspecting rendered pages, console logs, network
  responses, screenshots, and accessibility trees on local previews is read-only.
- **Isolated local/test environments for interactions:** Form submissions, state mutations,
  and reload persistence checks in [Feature Map Template](../templates/feature-map.json) MUST
  run against local dev servers or disposable seeded test environments with cleanup.
- **Zero production/real-user mutations:** Never drive authenticated real-user accounts or
  production web apps to test writes, deletes, or billing/account flows.
- **Explicit authorization & credential hygiene:** Testing auth-gated staging or test-tenant
  UI flows requires explicit user authorization and dedicated synthetic test credentials.
  Never commit session cookies, storage-state JSON, or bearer headers into the repo or logs.

## Honest `E10` Fallback Behavior

- **No project browser runner & no host browser tool:** Emit `verdict: "BLOCKED"` (`E10`, `E31`)
  in evidence receipts with exact missing-runtime details—never claim `PASS` from static CSS/JSX
  reading or mocked component tests.
- **Headless/OS sandbox limits:** If the host sandbox blocks browser launch or localhost
  binding, report the exact runtime blocker and leave UI verification `BLOCKED` (`E10`).
- **Partial matrix execution:** If only desktop/light ran (mobile or dark skipped), report
  `INCONCLUSIVE` (`E31`), never `PASS`.

## Canonical References
- [Visual Parity Playbook](../playbooks/visual-parity.md)
- [Visual Parity Checklist](../skills/design-verification/references/visual-parity-checklist.md)
- [Browser QA Brief](../skills/design-verification/references/browser-qa-brief.md)
- [Optional Integrations Overview](README.md)
- [Design Verification Skill](../skills/design-verification/SKILL.md)
- [Create Verifier Playbook](../playbooks/create-verifier.md)
- [Feature Map Template](../templates/feature-map.json), [Evidence Receipt Template](../templates/evidence-receipt.json)
- [Prove It Works](../principles/prove-it-works.md), [Verifier Role](../roles/verifier.md)
