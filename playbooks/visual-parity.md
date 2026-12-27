# Visual Parity & Browser QA Playbook

Verify rendered web/UI behavior on a real browser with zero runtime errors, live
interactive state transitions, desktop/mobile x light/dark visual parity baselines,
and SHA-bound evidence capture across Playwright CLI or host-native Browser Subagent
drivers (`E06`, `E07`, `E10`, `E19`, `E31`).

## Applicability & Skip Rules (`E01`, `E15`)
- **Apply:** Any `verified`+ change touching UI layouts, design tokens, themes, forms,
  modals, navigation, client state, or responsive views (`engineered` for baseline
  pixel/DOM parity sign-off).
- **Skip:** Backend/CLI-only changes with zero UI surface (`E01`) or read-only
  investigation routes where no UI preview is authorized (`E15`).
- **Proof boundary:** Visual parity proves rendered UI, runtime browser health, and
  DOM interaction—not backend persistence. Pair UI mutations with reload or API/DB
  readback via [Create Verifier](create-verifier.md) (`E06`).

## Roles & Authority
- [Verifier](../roles/verifier.md) owns real-browser evidence capture and baseline
  diffing; never edits product code to force `PASS` (`E04`) or auto-updates baselines
  to silence regressions (`E05`).
- When neither Playwright nor a host Browser Subagent can launch, emit `BLOCKED`
  (`E10`)—never claim `PASS` from JSDOM, unit mocks, or CSS inspection (`E31`).

## Dual-Driver Execution Selection (`E10`)

| Priority | Driver | Use When | Reference |
|---|---|---|---|
| **1 (`T0`)** | **Playwright CLI / Script** | Repo has Playwright (or custom `T0` Node driver) runnable via `sp verify run` | [Browser / Playwright Integration](../integrations/browser-playwright.md) |
| **2 (Host)** | **Host-Native Browser Subagent** | No project Playwright harness exists, or exploratory visual/DOM QA is needed on a local preview | [Browser QA Brief](../skills/design-verification/references/browser-qa-brief.md) |
| **3 (Stop)** | **Neither Available** | Browser binary missing, sandbox blocks launch/localhost, and host has no browser tool | Emit `BLOCKED` (`E10`); list exact blocker |

## 6-Step End-to-End UI Verification Workflow
1. **Probe driver & start isolated preview:** Confirm Playwright or host Browser
   Subagent launches against a local dev/preview server with seeded disposable data
   (zero production writes). Pin exact `git rev-parse HEAD` before navigating.
2. **Attach zero-error runtime health gates first:** Subscribe to `console`,
   `pageerror`, `response`, and `requestfailed` **before** first navigation. Require
   `0` `console.error`, `0` uncaught `pageerror`, and `0` unexpected `4xx`/`5xx`
   responses (allowlist only intentional negative-test statuses per scenario; see
   [Visual Parity Checklist](../skills/design-verification/references/visual-parity-checklist.md)).
3. **Exercise real interactive state transitions:** Drive real clicks, typing, and
   keyboard input across every affected flow:
   - **Forms:** invalid/empty validation errors -> valid submit -> saved state + reload.
   - **Modals / Drawers:** open -> focus trapped inside -> `Escape` & close button -> focus returns.
   - **Navigation:** links, tabs, breadcrumbs, Back/Forward, and direct deep-link load.
   - **Async states:** loading indicator, empty state, and API error + retry recovery.
   - **Keyboard focus:** `Tab`/`Shift+Tab` order and visible focus rings in both themes.
4. **Run the 4-cell Viewport x Theme parity matrix:** With `reducedMotion: 'reduce'`,
   fonts loaded, and deterministic fixtures/masked clocks, capture and compare:
   - `desktop-light` (`1440x900`, `light`) & `desktop-dark` (`1440x900`, `dark`)
   - `mobile-light` (`390x844`, `light`) & `mobile-dark` (`390x844`, `dark`)
   Assert zero mobile horizontal overflow (`scrollWidth <= clientWidth`), legible
   contrast/tokens, and baseline screenshot + DOM/ARIA snapshot parity.
5. **Calibrate negative control (`E04`, `E19`):** Verify the driver exits `1` with
   structured `FAIL` on a known-bad variant (injected `console.error`, broken `500`
   route, or layout overflow)—never trust an uncalibrated green UI script.
6. **Persist SHA-bound artifacts & emit receipt (`E07`, `E31`):** Save screenshots,
   DOM snapshots, `console.json`, `network.json`, and diff PNGs under
   `.stackpowers/runs/<run-id>/visual/<head-sha>/` **before** teardown. Emit
   [evidence-receipt.json](../templates/evidence-receipt.json) anchored to `HEAD`,
   `contract_revision`, and `verifier.revision` via `sp verify run` or `sp evidence`.

## `<Good>` vs `<Bad>` Visual QA Runs

### `<Good>`: Dual-Driver Matrix + Zero-Error Gate + SHA Evidence
```text
1. Launched local preview on http://127.0.0.1:4173 at HEAD 8a3f19c (Playwright T0).
2. Attached console/pageerror/response listeners before goto(); ran /settings form,
   modal Escape/focus return, tab nav, empty/error states, and Tab focus order.
3. Captured desktop (1440x900) & mobile (390x844) x light/dark screenshots + DOM
   snapshots under .stackpowers/runs/r-12/visual/8a3f19c/; 0 errors, 0.00% drift.
4. Negative control (injected 500 on /api/prefs) failed exit 1 with structured JSON.
```

### `<Bad>`: Static / Partial / Unanchored Check
```text
1. No Chromium installed; ran Jest + Testing Library and read Tailwind classes -> PASS.
2. Checked desktop light mode only; ignored 2 console errors and a 404 font request.
3. Overwrote baseline PNGs silently on diff without saving failure artifacts or SHA.
```

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "JSDOM component tests pass, so UI works" | JSDOM skips layout, CSS themes, focus rings, and live network (`E06`) | Run Playwright or Host Browser Subagent; else `BLOCKED` (`E10`) |
| "Browser binary is missing; mark PASS from code" | Unexecuted browser checks cannot prove rendered UI (`E10`, `E31`) | Return `verdict: "BLOCKED"` with exact environment error |
| "One console error or 404 is harmless" | Runtime errors signal broken assets, hydration, or API wiring | Enforce zero console/page/4xx/5xx gate unless allowlisted |
| "Desktop light looks fine; skip mobile & dark" | Overflow, sticky overlaps, and broken contrast hide in mobile/dark | Complete all 4 matrix cells or mark `INCONCLUSIVE` |
| "Add `sleep(2000)` to fix flaky screenshots" | Fixed sleeps flake across machines and mask slow states | Wait on `fonts.ready`, network settle, and DOM state predicates |
| "Auto-update baselines whenever diffs appear" | Blindly re-snapshotting codifies visual regressions (`E05`) | Write `diffs/*.png`, fail gate, and require explicit review |
| "UI toast confirmed the save worked" | Optimistic toasts render even if server write failed (`E06`) | Assert persistence across full page reload or API/DB readback |
| "Skip negative control for UI scripts" | Broken selectors or swallowed catches stay green forever (`E04`) | Run `--negative-control` and assert structured `FAIL` (`E19`) |

## Exit Criteria & Canonical References
- Zero disallowed console/page/network errors, all interactive transitions verified,
  4-cell desktop/mobile x light/dark parity captured, negative control calibrated,
  SHA-bound artifacts preserved, and fresh receipt emitted (or honest `BLOCKED` `E10`).
- **On failure:** Route product defects to [Systematic Debugging](systematic-debugging.md);
  route valid selector/token refactors to [Maintain Verifier](maintain-verifier.md).
- [Browser / Playwright Integration](../integrations/browser-playwright.md),
  [Visual Parity Checklist](../skills/design-verification/references/visual-parity-checklist.md),
  [Browser QA Brief](../skills/design-verification/references/browser-qa-brief.md)
- [Design Verification Skill](../skills/design-verification/SKILL.md),
  [Create Verifier](create-verifier.md), [Verification Gap Lens](../lenses/verification-gap.md)
- [Prove It Works](../principles/prove-it-works.md), [Test Behavior](../principles/test-behavior.md),
  [Policies](../principles/policies.md), [Verifier Role](../roles/verifier.md)
- [Feature Map Template](../templates/feature-map.json),
  [Evidence Receipt Template](../templates/evidence-receipt.json),
  [Contract Schema](../schemas/contract.schema.json)
