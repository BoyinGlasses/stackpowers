import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildProbeEnv, resolveRuntimeInvocation } from '../fault-probe.mjs';
import { guardCliWritePath } from '../verifier/out-path.mjs';
import { evalExpr, parseExpr } from './expr.mjs';
import { compileBoundedMermaidStatechart, compileMermaidStatechart, verifyMermaidDiagram } from './mermaid.mjs';
import { analyzeReachabilityAndCounterexamples, parseModelInput } from './legacy-model.mjs';
import { exploreBoundedModel, isBoundedModel } from './bfs-explorer.mjs';
import { runProverBridge, VALID_BRIDGE_MODES } from './prover-bridge.mjs';

export { compileMermaidStatechart, exploreBoundedModel, parseExpr, evalExpr, runProverBridge };

function resolveOptionalSpecPath(specRef, baseDir) {
  if (!specRef || typeof specRef !== 'string') return null;
  const trimmed = specRef.trim();
  if (!trimmed) return null;
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(baseDir, trimmed);
}

function runReplayDriver({ replayDriverPath, requireReplay, counterexamples, runtimeReplayed, repoDir, dryRun }) {
  const replayViolations = [];
  let replayed = Boolean(runtimeReplayed);
  if (replayDriverPath) {
    const baseCwd = repoDir ? path.resolve(repoDir) : process.cwd();
    const absReplay = path.isAbsolute(replayDriverPath)
      ? path.resolve(replayDriverPath)
      : path.resolve(baseCwd, replayDriverPath);
    if (!fs.existsSync(absReplay) || !fs.statSync(absReplay).isFile()) {
      return { blocked: { ok: false, verdict: 'BLOCKED', exitCode: 2, error: `Replay driver file not found: ${replayDriverPath}` } };
    }
    const inv = resolveRuntimeInvocation(absReplay);
    if (!inv.ok) {
      return { blocked: { ok: false, verdict: 'BLOCKED', exitCode: 2, code: 'E10_RUNTIME_UNAVAILABLE', error: inv.error } };
    }
    if (!dryRun && counterexamples.length > 0) {
      const proc = spawnSync(inv.command, inv.args, {
        cwd: baseCwd,
        env: buildProbeEnv({ SP_COUNTEREXAMPLES_JSON: JSON.stringify(counterexamples) }),
        encoding: 'utf8',
        shell: false,
        timeout: 30000,
      });
      if (proc.error || proc.status !== 0) {
        replayViolations.push({
          code: 'COUNTEREXAMPLE_REPLAY_FAILED',
          driver: replayDriverPath,
          exit_status: proc.status ?? 2,
          message: `Shortest counterexample trace replay failed on real code (${replayDriverPath} exited ${proc.status ?? 'error'})`,
        });
      } else {
        replayed = true;
      }
    } else if (counterexamples.length === 0) {
      replayed = true;
    }
  }
  if (requireReplay && counterexamples.length > 0 && !replayed && !dryRun) {
    replayViolations.push({
      code: 'COUNTEREXAMPLE_REPLAY_REQUIRED',
      counterexample_count: counterexamples.length,
      message: `Model has ${counterexamples.length} reachable counterexample trace(s) requiring real-code replay (pass --replay-driver <path>)`,
    });
  }
  return { blocked: null, runtimeReplayed: replayed, replayViolations };
}

function maybeEmitMermaid({ emitMermaidPath, generatedMermaid, repoDir, dryRun }) {
  if (!emitMermaidPath || dryRun) return { blocked: null, savedMermaid: null };
  const absOut = path.resolve(emitMermaidPath);
  const outGuard = guardCliWritePath(absOut, { repoDir, toolName: 'sp verify statechart-check' });
  if (!outGuard.ok) return { blocked: outGuard, savedMermaid: null };
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, `${generatedMermaid}\n`, 'utf8');
  return { blocked: null, savedMermaid: absOut };
}

function runBoundedCheck({
  rawObj, baseDir, bridge, tlaCfgPath, maxStates, checkDeadlock,
  emitMermaidPath, replayDriverPath, requireReplay, repoDir, dryRun, env, proverBinaries, proverTimeoutMs,
}) {
  const bfs = exploreBoundedModel(rawObj, { maxStates, checkDeadlock });
  if (bfs.verdict === 'BLOCKED') return bfs;

  const generatedMermaid = compileBoundedMermaidStatechart(rawObj, bfs);
  const tlaSpecPath = resolveOptionalSpecPath(rawObj.tla_spec, baseDir);
  const leanSpecPath = resolveOptionalSpecPath(rawObj.lean_spec, baseDir);
  const resolvedCfg = resolveOptionalSpecPath(tlaCfgPath || rawObj.tla_cfg, baseDir);

  const bridgeRes = bridge !== 'off'
    ? runProverBridge({
        bridge, tlaSpecPath, tlaCfgPath: resolvedCfg, leanSpecPath,
        cwd: baseDir, env, proverBinaries, timeoutMs: proverTimeoutMs,
      })
    : null;

  if (bridgeRes && (bridge === 'tlc' || bridge === 'lean') && bridgeRes.verdict === 'BLOCKED') {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: bridgeRes.code || 'E10_PROVER_UNAVAILABLE',
      error: bridgeRes.error,
      format: 'json-bounded',
      mode: 'bounded-bfs',
      states_explored: bfs.states_explored,
      truncated: bfs.truncated,
      prover_bridge: bridgeRes,
      mermaid: generatedMermaid,
    };
  }

  let verdict = bfs.verdict;
  let exitCode = bfs.exitCode;
  let ok = bfs.ok;
  let code = bfs.code || null;
  let violatedInvariant = bfs.violated_invariant;
  let counterexampleTrace = bfs.counterexample_trace;
  let counterexamples = [...bfs.counterexamples];
  const violations = [...bfs.violations];

  if (bridgeRes && bridgeRes.verdict === 'FAIL') {
    ok = false;
    verdict = 'FAIL';
    exitCode = 1;
    code = null;
    if (!violatedInvariant && bridgeRes.violated_invariant) violatedInvariant = bridgeRes.violated_invariant;
    if (counterexampleTrace.length === 0 && Array.isArray(bridgeRes.counterexample_trace) && bridgeRes.counterexample_trace.length > 0) {
      counterexampleTrace = bridgeRes.counterexample_trace;
      counterexamples.push({ target: bridgeRes.violated_invariant || bridgeRes.prover, kind: 'PROVER_VIOLATION', shortest_trace: counterexampleTrace });
    }
    violations.push({
      code: 'PROVER_BRIDGE_FAILED',
      prover: bridgeRes.prover,
      message: bridgeRes.error || `External prover ${bridgeRes.prover} failed`,
    });
  }

  const replay = runReplayDriver({
    replayDriverPath, requireReplay, counterexamples, runtimeReplayed: Boolean(rawObj.runtime_replayed), repoDir, dryRun,
  });
  if (replay.blocked) return replay.blocked;
  if (replay.replayViolations.length > 0) {
    ok = false;
    verdict = 'PRESERVATION_VIOLATION';
    exitCode = 2;
    violations.push(...replay.replayViolations);
  }

  const emitted = maybeEmitMermaid({ emitMermaidPath, generatedMermaid, repoDir, dryRun });
  if (emitted.blocked) return emitted.blocked;

  return {
    ok,
    verdict,
    exitCode,
    ...(code ? { code } : {}),
    ...(bfs.message ? { message: bfs.message } : {}),
    ...(dryRun && emitMermaidPath ? { dry_run: true, would_write: path.resolve(emitMermaidPath) } : {}),
    ...(emitted.savedMermaid ? { emitted_mermaid: emitted.savedMermaid } : {}),
    format: 'json-bounded',
    mode: 'bounded-bfs',
    states_explored: bfs.states_explored,
    transitions_explored: bfs.transitions_explored,
    max_states: bfs.max_states,
    truncated: bfs.truncated,
    violated_invariant: violatedInvariant,
    violated_invariant_expr: bfs.violated_invariant_expr,
    initial_state: bfs.initial_state,
    counterexample_trace: counterexampleTrace,
    counterexample: counterexampleTrace,
    counterexamples,
    runtime_replay_required: counterexamples.length > 0,
    runtime_replayed: replay.runtimeReplayed,
    violations,
    ...(bridgeRes ? { prover_bridge: bridgeRes } : {}),
    mermaid: generatedMermaid,
  };
}

export function checkStatechartPreservation({
  model = null, modelPath = null, mermaidText = null, mermaidPath = null,
  emitMermaidPath = null, replayDriverPath = null, requireReplay = false, repoDir = null, dryRun = false,
  maxStates = null, checkDeadlock = null, bridge = 'off', tlaCfgPath = null,
  env = null, proverBinaries = null, proverTimeoutMs = 60000,
} = {}) {
  const bridgeMode = String(bridge || 'off').toLowerCase();
  if (!VALID_BRIDGE_MODES.has(bridgeMode)) {
    return {
      ok: false, verdict: 'BLOCKED', exitCode: 2, code: 'INVALID_BRIDGE_MODE',
      error: `Invalid bridge mode "${bridge}". Expected one of: off, auto, tlc, lean`,
    };
  }

  let rawModel = model;
  let resolvedModelPath = null;
  if (!rawModel && modelPath) {
    resolvedModelPath = path.resolve(modelPath);
    if (!fs.existsSync(resolvedModelPath)) {
      return { ok: false, verdict: 'BLOCKED', exitCode: 2, error: `Model file not found: ${modelPath}` };
    }
    rawModel = fs.readFileSync(resolvedModelPath, 'utf8');
  }
  if (!rawModel) {
    return { ok: false, verdict: 'BLOCKED', exitCode: 2, error: 'statechart-check requires --model <path>' };
  }

  const ext = resolvedModelPath ? path.extname(resolvedModelPath).toLowerCase() : '.json';
  const isRawExternalSpec = ext === '.tla' || ext === '.lean';
  const baseDir = resolvedModelPath ? path.dirname(resolvedModelPath) : (repoDir ? path.resolve(repoDir) : process.cwd());

  if (!isRawExternalSpec) {
    let rawObj;
    try {
      rawObj = typeof rawModel === 'object' && rawModel !== null ? rawModel : JSON.parse(String(rawModel));
    } catch (err) {
      return { ok: false, verdict: 'BLOCKED', exitCode: 2, error: `Failed to parse formal/statechart model: ${err.message}` };
    }
    if (isBoundedModel(rawObj)) {
      return runBoundedCheck({
        rawObj, baseDir, bridge: bridgeMode, tlaCfgPath, maxStates, checkDeadlock,
        emitMermaidPath, replayDriverPath, requireReplay, repoDir, dryRun, env, proverBinaries, proverTimeoutMs,
      });
    }
    rawModel = rawObj;
  }

  let parsedModel;
  try {
    parsedModel = parseModelInput(resolvedModelPath, rawModel);
  } catch (err) {
    return { ok: false, verdict: 'BLOCKED', exitCode: 2, error: `Failed to parse formal/statechart model: ${err.message}` };
  }

  const analysis = analyzeReachabilityAndCounterexamples(parsedModel);
  const generatedMermaid = compileMermaidStatechart(parsedModel, analysis);
  let diagramToVerify = mermaidText;
  if (!diagramToVerify && mermaidPath) {
    const absMermaid = path.resolve(mermaidPath);
    if (!fs.existsSync(absMermaid)) {
      return { ok: false, verdict: 'BLOCKED', exitCode: 2, error: `Mermaid file not found: ${mermaidPath}` };
    }
    diagramToVerify = fs.readFileSync(absMermaid, 'utf8');
  }

  const preservationViolations = diagramToVerify != null ? verifyMermaidDiagram(String(diagramToVerify), parsedModel, analysis) : [];

  const tlaSpecPath = ext === '.tla' ? resolvedModelPath : resolveOptionalSpecPath(parsedModel.tla_spec, baseDir);
  const leanSpecPath = ext === '.lean' ? resolvedModelPath : resolveOptionalSpecPath(parsedModel.lean_spec, baseDir);
  const resolvedCfg = resolveOptionalSpecPath(tlaCfgPath || parsedModel.tla_cfg, baseDir);
  const bridgeRes = bridgeMode !== 'off'
    ? runProverBridge({
        bridge: bridgeMode, tlaSpecPath, tlaCfgPath: resolvedCfg, leanSpecPath,
        cwd: baseDir, env, proverBinaries, timeoutMs: proverTimeoutMs,
      })
    : null;

  if (bridgeRes && bridgeRes.verdict === 'BLOCKED') {
    const mustBlock = isRawExternalSpec || bridgeMode === 'tlc' || bridgeMode === 'lean';
    if (mustBlock) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: bridgeRes.code || 'E10_PROVER_UNAVAILABLE',
        error: bridgeRes.error,
        format: parsedModel.format,
        prover_bridge: bridgeRes,
        mermaid: generatedMermaid,
      };
    }
  }

  const proverExecutedOnRaw = Boolean(isRawExternalSpec && bridgeRes && (bridgeRes.status === 'passed' || bridgeRes.status === 'failed'));
  const reachableSet = new Set(analysis.reachable);
  const reachableInvariantViolations = analysis.invariantViolations.filter((id) => !parsedModel.initial || reachableSet.has(id));
  const soundnessViolations = [
    ...(parsedModel.proof_holes.length > 0 ? [{ code: 'UNPROVED_PROOF_HOLE', holes: parsedModel.proof_holes, message: `Model contains unproved proof holes [${parsedModel.proof_holes.join(', ')}]` }] : []),
    ...(!proverExecutedOnRaw ? reachableInvariantViolations.map((state) => ({ code: 'REACHABLE_INVARIANT_VIOLATION', state, message: `Model has reachable invariant violation state "${state}"` })) : []),
    ...(!proverExecutedOnRaw ? analysis.deadlocks.map((state) => ({ code: 'REACHABLE_DEADLOCK', state, message: `Model has reachable non-terminal deadlock state "${state}"` })) : []),
    ...analysis.nondeterministicGuards,
    ...analysis.forbiddenTransitionViolations,
    ...analysis.traceViolations,
  ];
  if (bridgeRes && bridgeRes.verdict === 'FAIL') {
    soundnessViolations.push({
      code: bridgeRes.has_sorry ? 'UNPROVED_PROOF_HOLE' : 'PROVER_BRIDGE_FAILED',
      prover: bridgeRes.prover,
      message: bridgeRes.error || `External prover ${bridgeRes.prover} failed`,
    });
  }

  const replay = runReplayDriver({
    replayDriverPath, requireReplay, counterexamples: analysis.counterexamples,
    runtimeReplayed: parsedModel.runtime_replayed, repoDir, dryRun,
  });
  if (replay.blocked) return replay.blocked;
  preservationViolations.push(...replay.replayViolations);

  const emitted = maybeEmitMermaid({ emitMermaidPath, generatedMermaid, repoDir, dryRun });
  if (emitted.blocked) return emitted.blocked;

  const diagramPreserved = preservationViolations.length === 0;
  const modelSound = soundnessViolations.length === 0;
  const proverTrace = Array.isArray(bridgeRes?.counterexample_trace) ? bridgeRes.counterexample_trace : null;

  return {
    ok: diagramPreserved && modelSound,
    verdict: !diagramPreserved ? 'PRESERVATION_VIOLATION' : !modelSound ? 'FAIL' : 'PASS',
    exitCode: !diagramPreserved ? 2 : !modelSound ? 1 : 0,
    ...(dryRun && emitMermaidPath ? { dry_run: true, would_write: path.resolve(emitMermaidPath) } : {}),
    ...(emitted.savedMermaid ? { emitted_mermaid: emitted.savedMermaid } : {}),
    format: parsedModel.format,
    state_count: parsedModel.states.length,
    transition_count: parsedModel.transitions.length,
    diagram_fidelity: diagramPreserved ? 'PRESERVED' : 'PRESERVATION_VIOLATION',
    diagram_preserved: diagramPreserved,
    soundness_verdict: modelSound ? 'SOUND' : 'UNSOUND',
    model_sound: modelSound,
    proof_holes: parsedModel.proof_holes,
    unreachable_states: analysis.unreachableStates,
    deadlocks: analysis.deadlocks,
    deadlock_states: analysis.deadlocks,
    nondeterministic_guards: analysis.nondeterministicGuards,
    forbidden_transition_violations: analysis.forbiddenTransitionViolations,
    trace_results: analysis.traceResults,
    trace_violations: analysis.traceViolations,
    invariant_violations: analysis.invariantViolations,
    reachable_invariant_violations: reachableInvariantViolations,
    counterexamples: analysis.counterexamples,
    ...(bridgeRes?.violated_invariant ? { violated_invariant: bridgeRes.violated_invariant } : {}),
    ...(proverTrace ? { counterexample_trace: proverTrace, counterexample: proverTrace } : {}),
    ...(bridgeRes ? { prover_bridge: bridgeRes } : {}),
    runtime_replay_required: analysis.counterexamples.length > 0,
    runtime_replayed: replay.runtimeReplayed,
    preservation_violations: preservationViolations,
    soundness_violations: soundnessViolations,
    violations: !diagramPreserved ? [...preservationViolations, ...soundnessViolations] : soundnessViolations,
    mermaid: generatedMermaid,
  };
}
