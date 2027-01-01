# Deep Debugging Techniques Reference

On-demand field guide for [execute-work](../SKILL.md) and
[systematic-debugging.md](../../../playbooks/systematic-debugging.md).
Apply these four techniques before patching production code or retrying flakes.

## 1. Root-Cause Backward Tracing
Start from the exact failing output and walk upstream until you reach the line
that first created or mutated the invalid value. Never patch where the crash lands.

### Procedure
1. Capture the exact invalid value and call stack at the failure site (`file:line`).
2. Inspect the immediate caller: did it pass bad data or omit a transform?
3. Repeat hop by hop (`emit -> domain -> adapter -> entrypoint`) until you find
   where valid input first turns invalid.
4. Fix that origin site, then add a regression test proving the real path fails
   before the fix and passes after (`E06`).

### `<Good>` vs `<Bad>`
```js
// <Good>: fix origin producer so invalid status never enters pipeline
export function parseRow(raw) {
  const status = String(raw?.status ?? '').trim().toLowerCase();
  if (!['active', 'inactive'].includes(status)) throw new Error(`Invalid status: ${status}`);
  return { id: raw.id, status };
}

// <Bad>: silent symptom guard downstream hides corrupt upstream caller (E04)
export function formatCsvRow(row) {
  return `${row?.id ?? ''},${row?.status ?? 'active'}`; // masks missing/invalid status
}
```

## 2. Defense-in-Depth Multi-Layer Validation
Fixing the origin stops today's bug; validating at three boundaries stops future
callers from reintroducing silent corruption.

| Layer | Boundary | Guard Responsibility | Failure Mode Prevented |
|---|---|---|---|
| **L1: Entry** | CLI flags, HTTP body, IPC, file parser | Reject missing, wrong-type, or unsafe tokens immediately (exit `2` / `400`) | Shell metachars, malformed configs, bad IDs entering core |
| **L2: Business** | Domain service, state transition, reducer | Enforce invariants and legal state transitions before mutation | Cross-caller misuse bypassing L1 or partial state writes |
| **L3: Storage / Emit** | DB write, artifact write, CSV/JSON emit | Verify serialized payload invariants and atomic write target | Corrupt files, leaked rows, half-written state on disk |

- Always pair L1/L2/L3 guards with an origin fix; a downstream guard alone is
  symptom masking unless the upstream bug is also fixed.

## 3. Condition-Based Waiting
Fixed sleeps (`sleep(500)`, `setTimeout(r, 1000)`) either waste time on fast hosts
or fail intermittently under CPU load. Always wait on a concrete state predicate.

### Portable Polling Helper (Zero-Dep ESM)
```js
export async function waitForCondition(predicate, {
  timeoutMs = 5000,
  intervalMs = 25,
  label = 'condition',
  describeState = () => 'unavailable',
} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}; last state: ${describeState()}`);
}
```

### `<Good>` vs `<Bad>`
```js
// <Good>: poll real observable readiness with bounded timeout + last state
await waitForCondition(() => fs.existsSync(receiptPath), {
  timeoutMs: 3000,
  label: 'receipt file written',
  describeState: () => `dir=${fs.readdirSync(runDir).join(',')}`,
});

// <Bad>: arbitrary sleep guesses timing and flakes on busy runners
await new Promise((r) => setTimeout(r, 250));
assert.ok(fs.existsSync(receiptPath));
```

## 4. Binary-Search Test-Pollution Bisection
When a test passes alone (`node --test tests/failing.test.mjs`) but fails inside
the suite, a preceding test is leaking shared state (files, DB rows, env vars,
singletons, timers). Isolate the polluter in `O(log N)` runs instead of guessing.

### CLI Usage (`sp verify bisect-polluter`)
```sh
# Auto-discover sorted test files in a directory (excludes --target automatically)
sp verify bisect-polluter --target tests/failing.test.mjs --dir tests --json

# Explicit ordered candidate list with custom runner template
sp verify bisect-polluter --target tests/failing.test.mjs \
  --candidates tests/a.test.mjs,tests/b.test.mjs,tests/c.test.mjs \
  --cmd "node --test --test-isolation=none --test-concurrency=1" --json

# Plan candidate set and theoretical max runs without executing tests
sp verify bisect-polluter --target tests/failing.test.mjs --dir tests --dry-run --json
```

### Interpreting Verdicts
| Verdict | Exit | Meaning & Next Action |
|---|---|---|
| `FOUND` | `0` | Exact `polluter` file isolated in `<= ceil(log2 N) + 3` runs. Backward-trace its leaked state and clean up in `after()` / `finally`. |
| `TARGET_FAILS_ALONE` | `1` | Target fails in isolation; not pollution. Debug the target directly via backward tracing. |
| `NO_POLLUTION` | `1` | Target passed after all candidates. Check runner flags (e.g. `--test-isolation=none`) or non-deterministic timing. |
| `INCONCLUSIVE` | `1` | Full suite failed, but single narrowed suspect passed. Indicates multi-file interaction or timing flake. |
| `BLOCKED` | `2` | Invalid flags, missing files, or unsafe `--cmd` (shell metacharacters/raw shells forbidden, `E15`). |

## Canonical References
- [systematic-debugging.md](../../../playbooks/systematic-debugging.md)
- [implementer-brief.md](implementer-brief.md)
- [attack-the-premise.md](../../../principles/attack-the-premise.md)
- [prove-it-works.md](../../../principles/prove-it-works.md)
