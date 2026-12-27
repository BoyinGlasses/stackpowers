# Visual Parity & Interactive Browser QA Checklist

On-demand verification reference for [design-verification](../SKILL.md) and
[Browser / Playwright Integration](../../../integrations/browser-playwright.md).
Defines concrete runtime-health, interactive-state, viewport/theme baseline, and
SHA-bound artifact checks for rendered UI surfaces (`E06`, `E07`, `E19`, `E31`).

## Scope Boundary: Visual Parity vs Persistence
- **Proves:** Rendered layout, typography/theme parity, zero runtime browser errors,
  accessible interactive DOM transitions, and live API response health.
- **Does NOT prove alone:** Durable backend writes or server-side authorization. For
  mutations, pair UI interaction with a full page reload or DB/API readback (`E06`).

## 1. Zero-Error Runtime Health Gate
Attach listeners **before** `page.goto()` (or before navigating in a host browser
subagent) and fail the run if any disallowed signal occurs:

| Signal | Zero-Tolerance Rule | Allowed Exception |
|---|---|---|
| `console.error` | Count MUST equal `0` across all routes & actions | None (fix or suppress only via explicit contract waiver) |
| Uncaught `pageerror` | Count MUST equal `0` (includes unhandled rejections) | None |
| Network `4xx` / `5xx` | `0` unexpected failed document/XHR/fetch/asset responses | Scenario-scoped allowlist for intentional negative tests (e.g., invalid-login `401`, validation `422`) |
| Request failures | `0` aborted/CORS/DNS failures on required app assets | Explicit offline-mode simulation scenario only |
| Hydration / crash UI | `0` React/Vue hydration mismatches or error boundaries | Explicit error-boundary fault-injection test only |

## 2. Interactive State Transition Matrix
Exercise every in-scope interactive control on the live rendered DOM (never mocked
component renders) and assert observable DOM + ARIA outcomes:

| Surface | Required Real-Browser Checks | Observable Proof |
|---|---|---|
| **Forms** | Empty/invalid submit -> field error -> valid submit -> success state | Validation messages visible (`aria-invalid`), payload sent, UI reflects saved result (and survives reload if persisted) |
| **Modals / Drawers** | Trigger open -> backdrop/content visible -> `Escape` & close button dismiss | Focus moves inside dialog on open, restores to trigger on close, scroll lock resets |
| **Navigation** | Click links/tabs/breadcrumbs -> browser Back/Forward -> direct URL load | URL updates, active tab/nav (`aria-current`), no broken route or stale state |
| **Async States** | Loading indicator, empty-data state, API error + retry recovery | Deterministic loading/empty/error UI renders without layout collapse or spinner hang |
| **Keyboard Focus** | `Tab` / `Shift+Tab` traversal, `Enter` / `Space` activation | Logical tab order, visible focus ring in light & dark themes, no keyboard trap |

## 3. Desktop/Mobile x Light/Dark Visual Parity Matrix
Capture every critical route and key interactive state across the 4-cell matrix:

| Cell ID | Viewport | Device Scale | `colorScheme` | Mandatory Checks |
|---|---|---|---|---|
| `desktop-light` | `1440x900` | `1` | `light` | Primary layout grid, alignment, contrast, no clipped text |
| `desktop-dark` | `1440x900` | `1` | `dark` | Dark surface tokens, border/focus contrast, inverted icons/SVG legibility |
| `mobile-light` | `390x844` | `2` | `light` | Zero horizontal overflow (`scrollWidth <= clientWidth`), touch targets >=44px, nav drawer |
| `mobile-dark` | `390x844` | `2` | `dark` | Mobile dark contrast, sticky headers/modals unobstructed, zero horizontal scroll |

### Determinism Controls (Required Before Baseline Capture)
1. **Freeze motion:** Set `reducedMotion: 'reduce'` and disable CSS transitions/caret
   blink during capture so diffs do not flake on mid-frame animations.
2. **Wait for stability:** Await `document.fonts.ready`, critical images decoded, and
   target state predicates (never blind `sleep` waits).
3. **Stabilize dynamic data:** Seed deterministic fixtures, fixed clock/timezone
   (`UTC`), fixed locale (`en-US`), and mask volatile regions (live timestamps, UUIDs).
4. **Compare against pinned baseline:** Diff new captures against stored baseline
   screenshots and ARIA/DOM snapshots; record pixel/structural diff metrics and inspect
   every exceeding region before approving any baseline update (`E05`).

## 4. SHA-Bound Evidence Layout & Receipt Mapping
Persist all visual QA artifacts **before** cleanup so failures remain inspectable (`E31`):
```text
.stackpowers/runs/<run-id>/visual/<head-sha>/
  manifest.json                  # head_sha, driver, base_url, viewport/theme matrix, verdict
  console.json                   # captured console events (errors, warnings)
  pageerrors.json                # uncaught exceptions / unhandled rejections
  network.json                   # status >= 400 & requestfailed entries + allowlist matches
  <route>-<cell>.png             # full-page or scoped screenshots per matrix cell
  <route>-<cell>.dom.txt         # normalized ARIA / DOM structure snapshot
  diffs/<route>-<cell>.diff.png  # generated when baseline comparison diverges
```
Map results into [evidence-receipt.json](../../../templates/evidence-receipt.json)
([schema](../../../schemas/evidence-receipt.schema.json)):
- `artifact`: `{ "kind": "git-commit", "identity": "<actual-git-head-sha>" }`
- `scenario`: `"ui-visual-parity:<route-group>"`
- `properties`: `["ui-runtime-health", "interactive-state-transitions", "visual-parity-matrix"]`
- `artifacts`: relative paths to `manifest.json`, screenshots, DOM snapshots, and logs
- `verdict`: `PASS` only when all cells + zero-error gates pass; `FAIL` on any defect;
  `BLOCKED` when no live browser runtime is available (`E10`); `INCONCLUSIVE` on partial
  matrix coverage (`E31`).

## 5. Negative Control Calibration (`E04`, `E19`)
Prove the UI verifier rejects real defects before trusting green output:
1. Inject one known-bad condition (e.g., throw an unhandled client error, return HTTP
   `500` on a required API call, or introduce a mobile horizontal overflow / broken theme token).
2. Run the same verifier command with `--negative-control <fixture>`.
3. Confirm structured `FAIL` (`exit 1`) citing the exact failing signal—not a crash.

## References
- [Visual Parity Playbook](../../../playbooks/visual-parity.md)
- [Browser QA Brief](browser-qa-brief.md)
- [Design Verification Skill](../SKILL.md)
- [Browser / Playwright Integration](../../../integrations/browser-playwright.md)
- [Create Verifier Playbook](../../../playbooks/create-verifier.md)
- [Feature Map Template](../../../templates/feature-map.json)
- [Prove It Works](../../../principles/prove-it-works.md), [Test Behavior](../../../principles/test-behavior.md)
- [Verifier Role](../../../roles/verifier.md)
