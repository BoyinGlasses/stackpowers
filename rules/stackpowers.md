---
trigger: always_on
---

# Stackpowers Core Rules

1. **Adaptive (`using-stackpowers`):** Pick smallest route & rigor (`direct`, `verified`, `engineered`, `orchestrated`, `product-engineering`); skip ceremony on trivial edits.
2. **Authority (`E13`, `E15`):** Keep user intent independent of plans. Never turn `explain`/`plan`/`review` into edits, or merge/deploy unapproved.
3. **Real Proof (`E06`, `E07`):** Mocks, claims, `INCONCLUSIVE`, or `BLOCKED` != `PASS`. Verify real behavior on fresh `HEAD`, contract rev, and verifier rev.
4. **Gates (`E05`):** Never weaken tests/assertions/thresholds. After 2 same-premise fails at one gate, stop patching and run `attack-the-premise`.
5. **Scope & Honesty (`E29`):** References never authorize extra refactors; defer extras. Report missing metrics as `"unavailable"` (never `0`) and missing host capabilities honestly.
6. **CLI:** Run `node "<STACKPOWERS_CLI_PATH>" <cmd>` (never bare `sp` on Windows `pwsh`=`Set-ItemProperty`, or POSIX `$STACKPOWERS_CLI`).
