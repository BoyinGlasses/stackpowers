# Runtime Forensics Playbook

Profile **target application runtime** CPU, heap, memory leaks, goroutines, and browser frames to pin exact `file:line`
limiters before editing code, then verify statistically via `sp perf vet` (`E18`).

## Scope Boundary: App Runtime vs Agent Telemetry
| Dimension | `playbooks/runtime-forensics.md` | `sp trace diagnose` (`tools/lib/trace/diagnose.mjs`) |
|---|---|---|
| **Target** | Target app runtime (CPU, heap, RSS, GC, frames) | Agent/hook/gate telemetry (`trace.jsonl`) |
| **Inputs** | `.cpuprofile`, `.heapprofile`, `.heapsnapshot`, `pstats`, `pprof`, browser traces | `.stackpowers/runs/<run>/trace.jsonl`, checkpoints, host transcripts |
| **Findings** | Hot functions, retainers, goroutine leaks, long tasks (`file:line`) | Hook denials (`E09`/`E33`/`E07`/`E15`), `E03` loops, verifier latency |
| **Lever** | Minimal optimization + `sp perf vet` (`E18`) | Workflow/contract/hook `recommended_levers[]` |

## Applicability, Roles & Honesty (`E10`, `E15`, `E18`)
- **Apply:** `performance` route, CPU saturation, p95/p99 regressions, OOM/RSS growth, GC pauses, goroutine leaks,
  browser jank (`engineered`).
- **Skip:** Undefined workload (`E18`), unmeasured micro-tweaks (`E01`, `E29` ), or agent/hook latency (use
  `sp trace diagnose` ).
- **Roles:** [Worker/Owner](../roles/worker-owner.md) /[Architect](../roles/architect.md) isolate;
  [Verifier](../roles/verifier.md) runs `sp perf vet` ; [Reviewer](../roles/reviewer.md) audits
  [Performance](../lenses/performance.md) + [Correctness](../lenses/correctness.md) . Missing profiler -> `BLOCKED` /
  `"unavailable"` , never `0` . Under `explain` , emit zero edits.

## 6-Step Forensic Loop
1. **Freeze workload (`E18`):** Fixed inputs, warmup, `prod_config_parity: true`, `work_counter > 0`.
2. **Capture baseline:** Save flamegraph/alloc/3-snapshot diff under `.stackpowers/runs/prof/` (untracked).
3. **Pin `file:line` & limiter:** Name dominant limiter (`CPU`/`heap-alloc`/`memory-leak`/`lock`/`I/O`/`layout`) and
  `component_share` in `(0, 1]` (Amdahl ceiling `1 / (1 - share)` ).
4. **Falsifiable hypothesis:** *"Changing X at `file:line` removes Y% of `<limiter>` while preserving
  `contract.invariants[]` and `error_count: 0` ."*
5. **Minimal causal edit (`execute-work`):** Smallest change targeting the proven hotspot ([Laziness
  Protocol](../principles/laziness-protocol.md)); keep all guards/assertions (`E05`, `E20` ).
6. **Confirm (`sp perf vet`):** Run `>= 5` interleaved `A-B-A-B` rounds on `HEAD` ; run
  `sp perf vet --report .stackpowers/perf-report.json --json` . `INCONCLUSIVE` (`exit 2`) is never `PASS` (`E31`).

## Profiling Procedures
- **Node.js / V8:** CPU: `node --cpu-prof --cpu-prof-dir=.stackpowers/runs/prof <entry>` (or `--prof` + `--prof-process`
  ). Alloc: `node --heap-prof --heap-prof-dir=.stackpowers/runs/prof <entry>` . Leak (3-snapshot rule):
  `--inspect=127.0.0.1:9229 --expose-gc` -> warmup -> GC -> **S1** -> N reqs -> GC -> **S2** -> N reqs -> GC -> **S3**;
  inspect objects allocated S1..S2 retained in S3 via shortest Retainers path (`file:line`).
- **Python:** CPU: `python -m cProfile -o .stackpowers/runs/prof/cpu.pstats <script>` (`pstats.sort_stats('tottime')`)
  or `py-spy record -o .stackpowers/runs/prof/flame.svg -- python <script>` . Leak: `tracemalloc.start(25)` , `s1` /`s2`
  post-GC, `s2.compare_to(s1, 'lineno')[:15]` .
- **Go:** Bind `net/http/pprof` to `127.0.0.1` only or
  `go test -bench=<Name> -benchmem -cpuprofile=cpu.out -memprofile=mem.out ./...` . CPU:
  `go tool pprof -top -cum cpu.out` . Leak: `go tool pprof -base base.heap -inuse_space -top after.heap` ; goroutines:
  `.../debug/pprof/goroutine` monotonic growth.
- **Browser:** DevTools Performance / Playwright trace (fixed throttle, extensions off) -> Long Tasks (`>50ms`), Forced
  Reflow (`file:line`); Memory S1/S2/S3 -> `Detached` DOM retainers.

## `<Good>` vs `<Bad>` Evidence
- **`<Good>`:** 5,000 prod calls (`work_counter=5000`, `error_count=0` ); `--heap-prof` + S1/S2/S3 pins 84% retained
  bytes at `router.mjs:118` (unbounded `regexCache` ) + 62% self-time; LRU 256 (+14 LOC), invariants 24/24 PASS; 7
  interleaved A-B rounds -> -58.4% median, `sp perf vet` PASS.
- **`<Bad>`:** Ran `sp trace diagnose` on app HTTP endpoint; guessed "JSON.parse is slow" without profiling; 2 batched
  AAAA/BBBB debug runs; reported `0ms` for missing RSS.

## Anti-Rationalization
| Rationalization | Reality | Mechanical Counter |
|---|---|---|
| "Hotspot is obvious from reading code" | Intuition misses GC, copies, and locks | Require baseline flamegraph or retainer diff first |
| "Use `sp trace diagnose` for app latency" | `trace diagnose` inspects agent/hook sessions only | Separate app profiling from session forensics |
| "3 batched runs look 20% faster" | Thermal/JIT drift fakes non-interleaved wins | `sp perf vet` enforces `>=5` interleaved `A-B` rounds |
| "Skip `work_counter`" | Dead-code elimination fakes 0ms | `sp perf vet` fails `E05_ZERO_WORK_COUNTER` |
| "Claim 10x speedup on a 30% hotspot" | Amdahl caps speedup at `1/(1-0.3)=1.43x` | `sp perf vet` rejects `E18_AMDAHL_IMPOSSIBLE_SPEEDUP` |
| "Noise overlapped, call it close enough" | Overlap cannot prove win (`E31`) | Exit `2` (`INCONCLUSIVE`); widen N or isolate noise |

## Exit Criteria & References
- Pinned `file:line` limiter, zero regressions, `sp perf vet --json` PASS on `HEAD` (`E07`, `E18` ), captures untracked
  under `.stackpowers/runs/prof/` .
- [Route Performance](route-performance.md) , [Compare Solutions](compare-solutions.md) ,
  [Systematic Debugging](systematic-debugging.md) , [Observability](../integrations/observability.md) ,
  [Explain the Number](../principles/explain-the-number.md) , [Perf Vet](../tools/lib/perf-vet.mjs) ,
  [Trace Diagnose](../tools/lib/trace/diagnose.mjs)
