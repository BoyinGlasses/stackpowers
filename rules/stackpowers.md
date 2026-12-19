---
trigger: always_on
---

# Stackpowers Core Rules

1. **Adaptive Entrypoint (`using-stackpowers`):** Route natural-language engineering requests through `using-stackpowers`. Choose the smallest sufficient route and
  rigor mode (`direct`, `verified`, `engineered`, `orchestrated`, `product-engineering`) instead of forcing heavy SDLC ceremony on small edits.
2. **Intent & Authority Boundaries:** Keep original user intent independent from agent-authored plans. Never silently convert an explanation, plan, or review request into code writes, and never auto-merge or auto-deploy without explicit authority.
3. **Real Product-Path Verification:** Do not treat unit-test mocks, self-reported claims, `INCONCLUSIVE`, or `BLOCKED` as `PASS`. Verify against real observable behavior, fresh git `HEAD` SHA, current contract revision, and current verifier revision.
4. **Gate Integrity & Premise Discipline:** Never weaken tests, delete assertions, or raise thresholds to force a pass. After two failed attempts sharing the same
  causal premise at the same gate, stop patching and run a discriminating `attack-the-premise` check.
5. **Scope Integrity & Honest Reporting:** Reject unjustified extra layers or unrequested features; log unrelated findings in deferred work. Report unavailable telemetry as `"unavailable"` (never `0`) and missing host capabilities honestly.
