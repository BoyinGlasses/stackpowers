# Browser QA Subagent & Dual-Driver Brief

On-demand execution brief for [design-verification](../SKILL.md) and
[Visual Parity Checklist](visual-parity-checklist.md) ([verifier.md](../../../roles/verifier.md)).
Runs real-browser visual and interactive QA through either a deterministic Playwright
`T0` script OR a host-native Browser Subagent, returning `BLOCKED` when neither runtime
exists (`E10`, `E31`).

## Pre-Dispatch Capability & Safety Check (`E10`, `E15`)
1. **Probe browser drivers before dispatch:**
   - **Playwright CLI/script (`T0` preferred):** Confirm Playwright binary and local
     preview server launch cleanly (`npx playwright --version` or repo E2E script).
   - **Host-native Browser Subagent:** Confirm the active host exposes a live browser
     tool capable of rendering the preview URL, reading console/network logs, executing
     clicks/typing/keyboard navigation, and capturing screenshots + DOM snapshots.
   - **Neither available:** Do NOT fall back to JSDOM, unit mocks, or static CSS/JSX
     reading. Emit `verdict: "BLOCKED"` citing the exact missing runtime (`E10`).
2. **Isolate target environment:** Point only at a local dev/preview server or seeded
   disposable test tenant—never production or real-user authenticated sessions.
3. **Pin artifact identity:** Capture exact `git rev-parse HEAD` before launching so
   every screenshot, DOM snapshot, and log maps to one commit (`E07`).

## Copy-Paste Host Browser Subagent Delegation Template

```text
<SUBAGENT-STOP>
You are the Browser QA Verifier (read-only against repo source; isolated preview only).
Never edit product code, weaken assertions (E05), or fake PASS without a live browser.

## Target & Scope
- Preview URL: <http://127.0.0.1:PORT> (seeded disposable state; zero prod writes)
- Target HEAD SHA: <exact-git-head-sha>
- Routes & flows: <exact routes, forms, modals, navigation, loading/empty/error states>
- Allowed negative-test HTTP statuses: <e.g., ["POST /api/login -> 401"] or []>
- Artifact output dir: .stackpowers/runs/<run-id>/visual/<head-sha>/

## Mandatory Browser Execution Protocol
1. Confirm live browser launch; if sandbox/runtime blocks browser or localhost access,
   STOP immediately and return verdict "BLOCKED" with the exact error (E10).
2. Capture console errors, uncaught pageerrors, and network >=400/failed requests from
   before first navigation through final teardown.
3. Exercise every listed interactive transition: form validation & submission, modal
   open/close + Escape + focus return, route/tab navigation + Back/Forward,
   loading/empty/error states, and Tab/Shift+Tab keyboard focus visibility.
4. Run the 4-cell matrix: desktop (1440x900) & mobile (390x844) x light & dark themes
   with reduced motion enabled; check horizontal overflow and contrast on each cell.
5. Save screenshots (<route>-<cell>.png), DOM/ARIA snapshots (<route>-<cell>.dom.txt),
   and console/network JSON logs under the artifact dir before stopping.
6. Compare against baseline artifacts if present; report pixel/layout regressions with
   exact cell IDs and artifact paths (do not silently overwrite baselines).

## Output Contract
Return ONLY the structured Browser QA Handoff JSON below after saving artifacts.
</SUBAGENT-STOP>
```

## Structured Browser QA Handoff JSON

```json
{
  "driver_used": "playwright | browser-subagent | none",
  "verdict": "PASS | FAIL | INCONCLUSIVE | BLOCKED",
  "head_sha": "<40-char-git-sha>",
  "base_url": "http://127.0.0.1:4173",
  "runtime_health": {
    "console_errors": 0,
    "page_errors": 0,
    "unexpected_network_failures": 0
  },
  "interactive_checks": [
    { "flow": "checkout-form-validation", "status": "PASS", "observed": "aria-invalid shown, submit saved after reload" }
  ],
  "matrix_results": [
    { "cell": "desktop-light", "viewport": "1440x900", "theme": "light", "status": "PASS", "baseline_diff": "0.00%" },
    { "cell": "desktop-dark", "viewport": "1440x900", "theme": "dark", "status": "PASS", "baseline_diff": "0.00%" },
    { "cell": "mobile-light", "viewport": "390x844", "theme": "light", "status": "PASS", "baseline_diff": "0.00%" },
    { "cell": "mobile-dark", "viewport": "390x844", "theme": "dark", "status": "PASS", "baseline_diff": "0.00%" }
  ],
  "artifacts": [
    ".stackpowers/runs/r-01/visual/<sha>/manifest.json",
    ".stackpowers/runs/r-01/visual/<sha>/home-desktop-light.png",
    ".stackpowers/runs/r-01/visual/<sha>/home-mobile-dark.dom.txt"
  ],
  "blocker_reason": null
}
```
Copy `verdict`, `head_sha`, `artifacts[]`, and exact failure/blocker observation into
[evidence-receipt.json](../../../templates/evidence-receipt.json).

## `<Good>` vs `<Bad>` Browser QA Handoffs

### `<Good>`: Grounded `BLOCKED` or `FAIL` with Artifacts
```text
- driver_used: "browser-subagent", verdict: "FAIL", head_sha: "a1b2c3d..."
- runtime_health: { console_errors: 1, page_errors: 0, unexpected_network_failures: 1 }
- Observed: POST /api/settings returned 500; console logged "TypeError: Cannot read id".
- mobile-dark: scrollWidth 428 > clientWidth 390 on /settings (saved settings-mobile-dark.png).
```
```text
- driver_used: "none", verdict: "BLOCKED", head_sha: "a1b2c3d..."
- blocker_reason: "E10: Playwright chromium missing and host lacks browser subagent tool."
```

### `<Bad>`: Hollow or Mocked Sign-Off
```text
- "Playwright wasn't installed, but React Testing Library passed and CSS classes look right -> PASS."
- "Desktop light screenshot looked clean, so skipping mobile and dark theme."
```
*Why `<Bad>` fails:* Violates `E06` (unit mocks != rendered browser), `E10` (faking
around missing browser), and `E31` (partial matrix marked `PASS` instead of `INCONCLUSIVE`).

## Rationalization Counter-Table

| Browser QA Excuse | Reality | Mechanical Action |
|---|---|---|
| "No browser binary here, mark PASS via JSDOM." | JSDOM skips CSS layout, fonts, themes, and real networking (`E06`). | Emit `BLOCKED` (`E10`) with exact missing driver error. |
| "Ignore one noisy 404/console error; UI rendered." | Unhandled errors mask broken assets, auth, or hydration (`E31`). | Fail unless explicitly allowlisted for a negative test. |
| "Desktop light passed; mobile/dark will match." | Overflow, focus contrast, and token bugs cluster in mobile/dark. | Run all 4 matrix cells or record `INCONCLUSIVE`. |
| "Visual toast appeared, so data was saved." | Optimistic UI can render even when persistence fails (`E06`). | Reload page or verify persisted API/DB state separately. |
| "Update baselines automatically on diff." | Auto-accepting diffs hides visual regressions (`E05`). | Save diff PNGs and require explicit review before baseline update. |

## References
- [Visual Parity Playbook](../../../playbooks/visual-parity.md)
- [Visual Parity Checklist](visual-parity-checklist.md)
- [Browser / Playwright Integration](../../../integrations/browser-playwright.md)
- [Design Verification Skill](../SKILL.md)
- [Evidence Receipt Template](../../../templates/evidence-receipt.json)
- [Prove It Works](../../../principles/prove-it-works.md)
