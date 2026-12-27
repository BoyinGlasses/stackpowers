# Browser / Playwright Integration (Optional)

Optional dual-driver integration for real-product UI runtime verification (zero
console/page/network errors, interactive state transitions, persistence across
reload, and desktop/mobile x light/dark visual parity). Reuses project-local
Playwright CLI/scripts or host-native Browser Subagent tools without bundling a
custom Stackpowers browser server (`E06`, `E10`, `E31`).

## Availability Detection & Driver Selection

Probe live browser capability before claiming UI verification (`E10`):
1. **Driver A — Playwright CLI / Script (`T0`, preferred):**
   - Check `package.json` or test configs for `@playwright/test`, `playwright`, or
     existing browser E2E scripts, and confirm binary launch (`npx playwright --version`).
   - Run through `sp verify run --driver <path> --repo <dir> --json` (or polyglot
     `playwright test` command-form) against a local preview/test server.
2. **Driver B — Host-Native Browser Subagent:**
   - When the repo lacks Playwright or exploratory visual/DOM QA is needed, confirm the
     active host exposes a live browser tool able to open the local preview URL, read
     console/network events, drive clicks/forms/keyboard focus, and save screenshots +
     DOM snapshots. Dispatch with [Browser QA Brief](../skills/design-verification/references/browser-qa-brief.md).
3. **Neither Available -> Honest `BLOCKED` (`E10`):**
   - Never treat unit tests, JSDOM renders, or static CSS/JSX inspection as live
     browser execution (`E06`). Emit `BLOCKED` with the exact runtime/sandbox blocker.

## Driver A: Playwright CLI / Script Pattern (`T0`)

Attach zero-error listeners **before** navigation, exercise interactive flows, run the
4-cell viewport x theme matrix, and write SHA-bound artifacts before teardown:

```js
// Minimal Playwright T0 verifier pattern (.stackpowers/verifiers/ui-visual.mjs)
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
  // 1) Interactive flows: forms, modals (Escape + focus return), nav, loading/empty/error, Tab focus
  // 2) Overflow check on mobile: scrollWidth <= clientWidth
  // 3) Save `${outDir}/${route}-${c.id}.png` & `${outDir}/${route}-${c.id}.dom.txt` + diff vs baseline
  await ctx.close();
}
// Exit 1 with {"verdict":"FAIL","observed":"..."} if any error or baseline drift exceeds threshold.
```

Run positive + known-bad negative control via `sp verify run`:
```sh
sp verify run --driver .stackpowers/verifiers/ui-visual.mjs \
  --negative-control .stackpowers/verifiers/ui-visual.neg.json --contract <c> --repo . --json
```

## Driver B: Host-Native Browser Subagent Protocol

1. Start the local preview server on `127.0.0.1:<port>` with seeded disposable state.
2. Dispatch the host browser subagent using
   [Browser QA Brief](../skills/design-verification/references/browser-qa-brief.md) and
   [Visual Parity Checklist](../skills/design-verification/references/visual-parity-checklist.md).
3. Require the subagent to capture console/page/network logs, execute real interactive
   flows, render all 4 viewport x theme cells, and save screenshots + DOM snapshots
   under `.stackpowers/runs/<run-id>/visual/<head-sha>/`.
4. Record `driver_used: "browser-subagent"`, `head_sha`, `artifacts[]`, and exact
   observed results into [evidence-receipt.json](../templates/evidence-receipt.json).

## Read-Only Default, Test Isolation & Authorization Rules

- **Read-only observation by default:** Inspecting rendered pages, console logs,
  network responses, screenshots, and accessibility trees on local previews is read-only.
- **Isolated local/test environments for interactions:** Form submissions, state
  mutations, and reload persistence checks in [Feature Map Template](../templates/feature-map.json)
  MUST run against local dev servers or disposable seeded test environments with cleanup.
- **Zero production/real-user mutations:** Never drive authenticated real-user accounts
  or production web apps to test writes, deletes, or billing/account flows.
- **Explicit authorization & credential hygiene:** Testing auth-gated staging or
  test-tenant UI flows requires explicit user authorization and dedicated synthetic
  test credentials. Never commit session cookies, storage-state JSON, or bearer
  headers into the repo or `.stackpowers/` logs.

## Honest `E10` Fallback Behavior

- **Missing Playwright/browser binary & no host browser subagent:** Emit
  `verdict: "BLOCKED"` (`E10`, `E31`) in evidence receipts with exact missing-driver
  details—never mark UI behavior `PASS` based on code reading, static CSS/JSX
  inspection, or mocked component tests.
- **Headless/OS sandbox limits:** If the host sandbox blocks browser launch or
  localhost binding, report the exact runtime blocker and leave UI runtime
  verification explicitly `BLOCKED` (`E10`).
- **Partial matrix execution:** If only desktop/light ran (mobile or dark skipped),
  report `INCONCLUSIVE` (`E31`), never `PASS`.

## Canonical References
- [Visual Parity Playbook](../playbooks/visual-parity.md)
- [Visual Parity Checklist](../skills/design-verification/references/visual-parity-checklist.md)
- [Browser QA Brief](../skills/design-verification/references/browser-qa-brief.md)
- [Optional Integrations Overview](README.md)
- [Design Verification Skill](../skills/design-verification/SKILL.md)
- [Create Verifier Playbook](../playbooks/create-verifier.md)
- [Feature Map Template](../templates/feature-map.json), [Evidence Receipt Template](../templates/evidence-receipt.json)
- [Prove It Works](../principles/prove-it-works.md), [Verifier Role](../roles/verifier.md)
