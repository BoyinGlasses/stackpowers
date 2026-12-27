# Runtime Forensics Playbook

Profile **target application runtime** CPU, heap allocations, memory leaks, goroutines,
and browser frame latency to pin exact `file:line` limiters before editing code, then
confirm gains statistically via `sp perf vet` (`E18`).

## Scope Boundary: App Runtime vs Agent Telemetry
Never conflate application profiling with Stackpowers session diagnostics:

| Dimension | `playbooks/runtime-forensics.md` (This Playbook) | `sp trace diagnose` (`tools/lib/trace/diagnose.mjs`) |
|---|---|---|
| **Target** | Target application runtime (CPU, heap, RSS, GC, frames) | Agent/hook/gate session telemetry (`trace.jsonl`) |
| **Inputs** | `.cpuprofile`, `.heapprofile`, `.heapsnapshot`, `pstats`, `pprof`, browser traces | `.stackpowers/runs/<run>/trace.jsonl`, checkpoints, host transcripts |
| **Findings** | Hot functions, retainer chains, goroutine leaks, long tasks (`file:line`) | Hook denials (`E09`/`E33`/`E07`/`E15`), `E03` loops, verifier latency |
| **Next Lever** | Minimal code optimization + `sp perf vet` (`E18`) | Workflow/contract/hook `recommended_levers[]` |

## Applicability, Roles & Honesty Guards
- **Apply:** `performance` route, CPU saturation, p95/p99 regressions, OOM/RSS growth,
  GC pauses, goroutine leaks, or browser jank (`engineered` rigor).
- **Skip:** Undefined workload/metric (`E18` — clarify first), speculative micro-tweaks
  without a measured limiter (`E01`, `E29`), or agent/hook slowness (use `sp trace diagnose`).
- **Roles:** [Worker/Owner](../roles/worker-owner.md) / [Architect](../roles/architect.md)
  profile and isolate; [Verifier](../roles/verifier.md) executes `T0` `sp perf vet`;
  [Reviewer](../roles/reviewer.md) audits [Performance Lens](../lenses/performance.md)
  and [Correctness Lens](../lenses/correctness.md).
- **Honesty (`E10`, `E15`, `E18`):** Missing profiler binary or telemetry -> report
  `BLOCKED` or literal `"unavailable"`, never `0` or guessed percentages. Under read-only
  `explain`, run profiling read-only and emit zero product edits.

## 6-Step Runtime Forensic Loop
1. **Freeze representative workload (`E18`):** Lock fixed inputs, warmup,
   `prod_config_parity: true` (never debug builds), and `work_counter > 0`.
2. **Capture baseline profile:** Record flamegraph, allocation profile, or 3-snapshot
   heap diff before touching code. Store captures under `.stackpowers/runs/prof/` (untracked).
3. **Pin `file:line` & physical limiter:** Identify the dominant limiter (`CPU`,
   `heap-alloc`, `memory-leak`, `lock`, `I/O`, `layout`) and its `component_share` in `(0, 1]`
   so Amdahl's Law bounds expected speedup (`1 / (1 - share)`).
4. **State one falsifiable hypothesis:** *"Changing X at `file:line` removes Y% of
   `<limiter>` while preserving all `contract.invariants[]` and `error_count: 0`."*
5. **Apply minimal causal change (`execute-work`):** Land the smallest change targeting
   the proven hotspot ([Laziness Protocol](../principles/laziness-protocol.md)); keep
   every auth guard and assertion intact (`E05`, `E20`).
6. **Confirm statistically (`sp perf vet`):** Run `>= 5` interleaved `A-B-A-B` paired
   rounds on `HEAD` and vet via `sp perf vet --report .stackpowers/perf-report.json --json`.
   `INCONCLUSIVE` (`exit 2`, noise overlap) is never `PASS` (`E31`); for iterative tuning
   (`hillclimb`), calibrate sensitivity and log every `kept` and `reverted` attempt.

## Runtime Profiling Procedures

### 1. Node.js / V8 (CPU, Allocations & Retainer-Chain Leaks)
- **CPU flamegraph:**
  `node --cpu-prof --cpu-prof-dir=.stackpowers/runs/prof <entry>`
  Inspect `.cpuprofile` Bottom-Up self-time (DevTools/speedscope) or run `node --prof` +
  `node --prof-process isolate-*.log` for CLI-only summaries.
- **Heap allocation profile (GC churn):**
  `node --heap-prof --heap-prof-dir=.stackpowers/runs/prof <entry>`
  Rank top allocating call sites in `.heapprofile` by retained/allocated bytes (`file:line`).
- **Memory-leak retainer-chain diff (3-snapshot rule):**
  Start `node --inspect=127.0.0.1:9229 --expose-gc <entry>` (or call `v8.writeHeapSnapshot()`).
  Warm up -> force GC -> save **S1** -> run N requests -> GC -> save **S2** -> run N -> GC -> save **S3**.
  Filter **"Objects allocated between S1 and S2"** still alive in **S3**; follow the
  shortest **Retainers** path to GC root (`file:line` closure, unbounded `Map`, or listener).

### 2. Python (`cProfile`, `py-spy`, `tracemalloc`)
- **Deterministic CPU:**
  `python -m cProfile -o .stackpowers/runs/prof/cpu.pstats <script>`
  Inspect with `python -c "import pstats; p=pstats.Stats('.stackpowers/runs/prof/cpu.pstats'); p.sort_stats('tottime').print_stats(20)"`.
- **Sampling CPU (low-overhead / C-extensions):**
  `py-spy record -o .stackpowers/runs/prof/flame.svg -- python <script>` (or `--pid <pid>`).
- **Heap & leak diff (`tracemalloc`):**
  Call `tracemalloc.start(25)`; capture `s1 = tracemalloc.take_snapshot()` post-warmup;
  run N workload iterations + `gc.collect()`; capture `s2 = tracemalloc.take_snapshot()`;
  print `s2.compare_to(s1, 'lineno')[:15]` (switch to `'traceback'` to pin allocating caller).

### 3. Go (`go tool pprof` CPU, Heap & Goroutine Leaks)
- **Capture:** Bind `net/http/pprof` to `127.0.0.1` only (never public interfaces) or run
  `go test -bench=<Name> -benchmem -cpuprofile=cpu.out -memprofile=mem.out ./...`.
- **CPU:** `go tool pprof -top -cum cpu.out` (or `.../debug/pprof/profile?seconds=30`).
- **Heap churn vs leak diff:** Use `-alloc_space` for GC pressure; for leaks capture
  post-warmup `base.heap` and post-load `after.heap` (`.../debug/pprof/heap`) and run
  `go tool pprof -base base.heap -inuse_space -top after.heap`.
- **Goroutine leak:** Poll `go tool pprof -top http://127.0.0.1:6060/debug/pprof/goroutine`
  across load cycles; monotonic count growth pins unclosed channels or missing `context.Context`.

### 4. Browser (DevTools Performance & Memory Traces)
- **CPU / frame latency:** Open DevTools **Performance** (clean profile, extensions off)
  or capture CDP/Playwright trace under fixed CPU/network throttling. Inspect Long Tasks
  (`>50ms`), Bottom-Up self-time, and purple Forced Reflow / Layout Thrash stacks (`file:line`).
- **Heap & detached DOM leaks:** DevTools **Memory** -> **Heap snapshot** using the same
  S1/S2/S3 flow; filter `Detached` or growing constructor counts and trace **Retainers**
  to unreleased DOM listeners, timers, or module-level stores.

## `<Good>` vs `<Bad>` Forensic Evidence

### `<Good>`: Pinned Retainer + Statistical Proof
```text
1. Workload: 5,000 JSON parse+route calls, prod flags, work_counter=5000, error_count=0.
2. Profile: Node --heap-prof + S1/S2/S3 diff -> 84% retained bytes in router.mjs:118
   (unbounded regexCache Map); --cpu-prof shows 62% self-time in compilePattern().
3. Change: Bound cache (LRU 256) at router.mjs:118 (+14 LOC), invariants 24/24 PASS.
4. Proof: 7 interleaved A-B rounds -> median -58.4% latency, RSS flat; sp perf vet PASS.
```

### `<Bad>`: Unprofiled Guesswork & Confused Telemetry
```text
1. Ran `sp trace diagnose` to debug slow HTTP endpoint (wrong tool — measures agent hooks).
2. Guessed "JSON.parse is slow", added worker pool without profiling or component_share.
3. Ran 2 batched AAAA/BBBB timings with debug logging on; reported 0ms for missing RSS.
```

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Hotspot is obvious from reading code" | Intuition misses GC, hidden copies, and locks | Require baseline flamegraph or retainer diff first |
| "Use `sp trace diagnose` for app latency" | `trace diagnose` inspects agent/hook sessions only | Separate app profiling from session forensics |
| "3 batched runs look 20% faster" | Thermal/JIT drift fakes wins in non-interleaved runs | `sp perf vet` enforces `>=5` interleaved `A-B` rounds |
| "Skip `work_counter`, output looks fine" | Dead-code elimination or un-awaited promises fake 0ms | `sp perf vet` fails `E05_ZERO_WORK_COUNTER` |
| "Claim 10x speedup on a 30% hotspot" | Amdahl ceiling caps speedup at `1/(1-0.3)=1.43x` | `sp perf vet` rejects `E18_AMDAHL_IMPOSSIBLE_SPEEDUP` |
| "Noise overlapped, call it close enough" | Variance overlap cannot prove improvement (`E31`) | Exit `2` (`INCONCLUSIVE`); widen N or isolate noise |

## Exit Criteria & Canonical References
- Baseline profile + exact `file:line` limiter recorded, minimal change verified with zero
  regressions, `sp perf vet --json` returns `PASS` on `HEAD` (`E07`, `E18`), and raw
  captures stay untracked under `.stackpowers/runs/prof/`.
- [Route Performance Playbook](route-performance.md), [Compare Solutions](compare-solutions.md),
  [Systematic Debugging](systematic-debugging.md), [Observability](../integrations/observability.md)
- [Explain the Number](../principles/explain-the-number.md), [Laziness Protocol](../principles/laziness-protocol.md),
  [Performance Lens](../lenses/performance.md), [Correctness Lens](../lenses/correctness.md)
- [Perf Vet (`tools/lib/perf-vet.mjs`)](../tools/lib/perf-vet.mjs),
  [Trace Diagnose (`tools/lib/trace/diagnose.mjs`)](../tools/lib/trace/diagnose.mjs)
