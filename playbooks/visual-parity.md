# Visual Parity & UI Verification Checklist Playbook

Structured UI/visual verification checklist for rendered web interfaces: zero runtime errors,
interactive state transitions, desktop/mobile x light/dark parity, and SHA-bound artifacts
(`E06`, `E07`, `E10`, `E19`, `E31`). **Stackpowers does not bundle a Playwright runner or
browser harness**—execute this checklist with the project's own browser test suite, a
host-native browser tool, or human manual verification (emitting `BLOCKED` when no live
browser runtime is available).

## Applicability, Roles & Execution Modes (`E01`, `E10`, `E15`)
- **Apply (`verified`+ / `engineered` for pixel/DOM sign-off):** UI layouts, tokens,
  themes, forms, modals, nav, client state, responsive views. **Skip:** backend/CLI-only
  changes or read-only routes without UI preview. Pair UI writes with reload or API/DB
  readback via [Create Verifier](create-verifier.md) (`E06`).
- **Roles:** [Verifier](../roles/verifier.md) captures browser evidence; never edits
  product code (`E04`) or silently overwrites baselines (`E05`).
- **Execution options (honest `E10` hierarchy):** (1) Repo-installed Playwright/E2E script
  authored and maintained by the project ([Browser Checklist](../integrations/browser-playwright.md));
  (2) Host-native Browser tool ([Browser QA Brief](../skills/design-verification/references/browser-qa-brief.md));
  (3) Neither available -> emit `BLOCKED` (`E10`) for automated claims and hand off manual
  checklist items to the operator; never claim `PASS` from JSDOM (`E31`).

## 6-Step UI Verification Checklist
1. **Start isolated preview:** Launch the project's local server with disposable seeded data;
   pin exact `git rev-parse HEAD`.
2. **Check zero-error runtime gates first:** Inspect or attach `console`, `pageerror`,
   `response`, and `requestfailed` listeners before navigation; require `0` `console.error`,
   `0` `pageerror`, and `0` unexpected `4xx`/`5xx`
   ([Visual Parity Checklist](../skills/design-verification/references/visual-parity-checklist.md)).
3. **Exercise interactive transitions:** Verify real clicks/typing/keyboard across forms
   (invalid -> valid -> reload), modals (focus trap + `Escape` focus return), navigation
   (tabs/Back/Forward/deep-link), async states (loading/empty/error+retry), and `Tab` focus rings.
4. **Check 4-cell Viewport x Theme matrix:** With `reducedMotion: 'reduce'`, loaded fonts,
   and deterministic fixtures, verify `desktop-light`/`desktop-dark` (`1440x900`) and
   `mobile-light`/`mobile-dark` (`390x844`): `scrollWidth <= clientWidth`, contrast/tokens,
   and screenshot + DOM/ARIA parity.
5. **Calibrate negative control (`E04`, `E19`):** When using a user-authored browser script,
   prove exit `1` + structured `FAIL` on a known-bad variant (injected `console.error`, `500`
   route, or overflow).
6. **Persist SHA-bound artifacts (`E07`, `E31`):** Save screenshots, DOM snapshots,
   `console.json`, `network.json`, and diff PNGs under `.stackpowers/runs/<run-id>/visual/<head-sha>/`
   before teardown; record observed results in [evidence-receipt.json](../templates/evidence-receipt.json).

## `<Good>` vs `<Bad>` Visual Verification Runs
- **`<Good>`:** Project's own browser test or live host browser on `127.0.0.1:4173` at pinned
  `HEAD`, listeners attached before `goto()`, interactive form/modal/nav/Tab checks, 4-cell
  matrix `0` errors saved under `.stackpowers/runs/`, negative control (`500`) fails exit `1`
  — or honest `BLOCKED` when no browser runtime is installed.
- **`<Bad>`:** JSDOM + reading Tailwind classes -> `PASS`; claiming a bundled Playwright
  runner ran when none exists; desktop light only; ignored console errors or 404 assets.

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "JSDOM passes, so UI works" | JSDOM skips layout, themes, focus, network (`E06`) | Use project browser runner / host browser; else `BLOCKED` (`E10`) |
| "Browser missing; mark PASS from code" | Unexecuted checks cannot prove rendered UI (`E31`) | Emit `verdict: "BLOCKED"` with exact error |
| "One console error or 404 is harmless" | Signals broken assets, hydration, or API wiring | Enforce zero console/page/4xx/5xx gate |
| "Desktop light is fine; skip mobile/dark" | Overflow & contrast bugs hide in mobile/dark | Complete all 4 matrix cells or mark `INCONCLUSIVE` |
| "Add `sleep(2000)` for flaky shots" | Fixed sleeps flake and mask slow states | Wait on `fonts.ready`, network, and DOM predicates |
| "Auto-update baselines on diff" | Blind re-snapshotting codifies regressions (`E05`) | Write `diffs/*.png`, fail gate, require review |
| "Toast confirmed save worked" | Optimistic toasts hide failed writes (`E06`) | Assert persistence across reload or API/DB readback |
| "Skip negative control for UI scripts" | Broken selectors stay green forever (`E04`) | Run `--negative-control` and assert `FAIL` (`E19`) |

## Exit Criteria & Canonical References
- Zero disallowed errors, interactive transitions + 4-cell matrix verified, SHA-bound
  artifacts preserved, fresh receipt emitted (or honest `BLOCKED` when browser runtime is
  absent). Route product bugs to [Systematic Debugging](systematic-debugging.md); intentional
  selector updates to [Maintain Verifier](maintain-verifier.md).
- [design-verification](../skills/design-verification/SKILL.md), [Verification Gap Lens](../lenses/verification-gap.md),
  [Prove It Works](../principles/prove-it-works.md), [Test Behavior](../principles/test-behavior.md),
  [Policies](../principles/policies.md), [Feature Map](../templates/feature-map.json),
  [Contract Schema](../schemas/contract.schema.json)
