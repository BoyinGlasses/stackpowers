import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createReceipt, isIgnorableUntrackedStateLine, resolveGitHead, validateReceipt } from '../evidence.mjs';
import { probeGitState } from '../checkpoint.mjs';
import { sanitizeSecrets } from '../store-lock.mjs';
import { storeBlob, tailExcerpt } from '../blob-store.mjs';
import { appendTraceEvent } from '../trace-ledger.mjs';
import { isReadOnlyContract } from '../authority.mjs';
import { computeExecutionWitness } from '../witness.mjs';
import {
  checkReadOnlyActiveContract,
  normalizePathKey,
  resolvePathAgainst,
  safeRealPath,
  validateVerifierOutPath,
} from './out-path.mjs';

const VALID_DRIVER_VERDICTS = new Set(['PASS', 'FAIL', 'INCONCLUSIVE', 'BLOCKED']);

function formatCommandTokens(tokens) {
  return tokens
    .filter((arg) => arg !== undefined && arg !== null)
    .map((arg) => (!arg || /[\s"']/.test(arg) ? JSON.stringify(arg) : arg))
    .join(' ');
}

export function persistBlockedReceipt({
  outPath = null,
  resolvedRepo = null,
  contract = null,
  contractPath = null,
  hasVerifySpec = false,
  effectiveDriverArg = null,
  preArgs = [],
  baseExtraArgs = [],
  absDriver = null,
  runtime = null,
  featureIds = [],
  actor = 'verifier-runner',
  scenario = null,
  surfaceId = null,
  phase = 'preflight',
  code = 'E10_RUNTIME_UNAVAILABLE',
  error = 'Verification blocked before execution',
} = {}) {
  if (!outPath || typeof outPath !== 'string' || !outPath.trim()) return null;
  const resolvedOutPath = resolvePathAgainst(resolvedRepo, outPath);
  const logDir = path.dirname(resolvedOutPath);

  if (contract && isReadOnlyContract(contract)) return null;
  if (!checkReadOnlyActiveContract([resolvedRepo, logDir], 'sp verify run').ok) return null;
  if (!validateVerifierOutPath(outPath, { repoDir: resolvedRepo, contractPath }).ok) return null;

  // Probe git state before writing verify.log so the log itself does not dirty status.
  const gitState = resolvedRepo ? probeGitState(resolvedRepo) : null;
  const dirtyRepoFiles = gitState?.isGitRepo
    ? gitState.dirtyFiles.filter((line) => !isIgnorableUntrackedStateLine(line, resolvedRepo))
    : [];
  const isDirtyGitRepo = Boolean(gitState?.isGitRepo && dirtyRepoFiles.length > 0);
  const headSha = gitState?.isGitRepo ? gitState.head : resolvedRepo ? resolveGitHead(resolvedRepo) : null;
  const artifactKind = headSha && !isDirtyGitRepo ? 'git-commit' : 'working-tree';
  const artifactIdentity = headSha ? (isDirtyGitRepo ? `working-tree@${headSha}` : headSha) : 'working-tree';

  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, surfaceId ? `${surfaceId}.verify.log` : 'verify.log');
  const safeError = sanitizeSecrets(String(error || 'Verification blocked'));
  const safeRuntime = runtime || 'exec';
  const logLines = [
    `code=${code}`,
    `phase=${phase}`,
    `driver=${absDriver || effectiveDriverArg || 'unknown'}`,
    `runtime=${safeRuntime}`,
    `error=${safeError}`,
  ];
  fs.writeFileSync(logPath, `${logLines.join('\n')}\n`, 'utf8');

  const resolvedLogPath = path.resolve(logPath);
  const realLogPath = safeRealPath(resolvedLogPath);
  const realRepoPath = resolvedRepo ? safeRealPath(resolvedRepo) : null;
  const repoKey = normalizePathKey(realRepoPath);
  const logKey = normalizePathKey(realLogPath);
  const logInsideRepo = Boolean(repoKey && (logKey === repoKey || logKey.startsWith(`${repoKey}${path.sep}`)));
  const baseForValidation = logInsideRepo ? realRepoPath : safeRealPath(logDir);
  const artifactRef = logInsideRepo ? path.relative(realRepoPath, realLogPath).replace(/\\/g, '/') : resolvedLogPath;

  const safePreArgs = Array.isArray(preArgs) ? preArgs : [];
  const safeExtraArgs = Array.isArray(baseExtraArgs) ? baseExtraArgs : [];
  const driverToken = effectiveDriverArg || (absDriver ? path.basename(absDriver) : 'verifier');
  const tokens = hasVerifySpec
    ? [driverToken, ...safeExtraArgs]
    : [safeRuntime, ...safePreArgs, driverToken, ...safeExtraArgs];
  const commandStr = formatCommandTokens(tokens);
  const verifierSpecDigest = hasVerifySpec
    ? `sha256:${crypto.createHash('sha256').update(JSON.stringify({ command: driverToken, args: safeExtraArgs })).digest('hex')}`
    : null;
  const properties = Array.isArray(featureIds) && featureIds.length ? featureIds : ['runtime-availability'];

  const receipt = createReceipt({
    contractId: contract?.id || 'ad-hoc-verify',
    contractRevision: contract?.revision || 1,
    contractIntentDigest: contract?.intent_digest,
    artifactKind,
    artifactIdentity,
    repoDir: resolvedRepo,
    verifierId: hasVerifySpec ? `verify-spec:${path.basename(driverToken)}` : path.basename(absDriver || driverToken),
    verifierPath: hasVerifySpec ? null : absDriver,
    ...(verifierSpecDigest ? { verifierRevision: verifierSpecDigest } : {}),
    scenario: scenario || (phase === 'doctor' ? 'doctor-preflight' : 'driver-verification'),
    properties,
    environment: `${process.platform} ${safeRuntime} node ${process.version}`,
    command: commandStr,
    exitStatus: 2,
    expected:
      phase === 'doctor'
        ? 'Environment doctor check exits 0 before positive driver execution'
        : 'Positive driver runtime is available and exits 0 with PASS',
    observed: `${code}: ${safeError}`,
    artifacts: [artifactRef],
    verdict: 'BLOCKED',
    actor: actor || 'verifier-runner',
  });

  if (typeof contract?.task_id === 'string' && contract.task_id.trim()) {
    receipt.task_id = contract.task_id;
  }
  if (surfaceId) receipt.surface_id = surfaceId;
  receipt.execution_witness = computeExecutionWitness(receipt);

  const validation = validateReceipt(receipt, { baseDir: baseForValidation });
  fs.writeFileSync(resolvedOutPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');

  return {
    receipt,
    receipt_valid: validation.valid,
    receipt_path: resolvedOutPath,
    log_path: logPath,
  };
}

export function parseJsonFromStdout(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
        try {
          return JSON.parse(lines[i]);
        } catch {
          // continue searching earlier lines
        }
      }
    }
    return null;
  }
}

export function interpretChildResult(res) {
  if (res.error) {
    return {
      verdict: 'BLOCKED',
      exitCode: 2,
      status: res.status ?? 2,
      parsedJson: null,
      detail: res.error.message,
      errorCode: res.error.code || null,
    };
  }

  const parsedJson = parseJsonFromStdout(res.stdout);
  const status = typeof res.status === 'number' ? res.status : 1;

  if (parsedJson && typeof parsedJson === 'object' && VALID_DRIVER_VERDICTS.has(parsedJson.verdict)) {
    if (parsedJson.verdict === 'INCONCLUSIVE' || parsedJson.verdict === 'BLOCKED') {
      return { verdict: parsedJson.verdict, exitCode: 2, status, parsedJson, detail: null };
    }
    if (parsedJson.verdict === 'FAIL') {
      return { verdict: 'FAIL', exitCode: 1, status, parsedJson, detail: null };
    }
    if (parsedJson.verdict === 'PASS') {
      if (status === 0) return { verdict: 'PASS', exitCode: 0, status, parsedJson, detail: null };
      if (status === 2) return { verdict: 'INCONCLUSIVE', exitCode: 2, status, parsedJson, detail: 'Driver exited 2 despite PASS' };
      return { verdict: 'FAIL', exitCode: 1, status, parsedJson, detail: `Driver exited ${status} despite PASS` };
    }
  }

  if (status === 2) return { verdict: 'INCONCLUSIVE', exitCode: 2, status, parsedJson, detail: null };
  if (status !== 0) return { verdict: 'FAIL', exitCode: 1, status, parsedJson, detail: null };
  return { verdict: 'PASS', exitCode: 0, status, parsedJson, detail: null };
}

export function formatDoctorFailure(ctx, docProc) {
  if (!docProc.error && docProc.status === 0) return null;
  const detail =
    docProc.error?.message ||
    String(docProc.stderr || docProc.stdout || '').trim() ||
    `Doctor exited ${docProc.status}`;
  return {
    ok: false,
    verdict: 'BLOCKED',
    exitCode: 2,
    phase: 'doctor',
    code: 'E10_DOCTOR_BLOCKED',
    driver: ctx.effectiveDriverArg,
    doctor: ctx.doctorPath,
    doctor_exit_status: docProc.status ?? 2,
    error: `Environment doctor check blocked execution: ${detail}`,
  };
}

export function evaluateNegativeControlResult(ctx, driverOutcome, negRun) {
  let overallVerdict = driverOutcome.verdict;
  let overallExitCode = driverOutcome.exitCode;
  let negativeControlCaught = null;
  let negDetails = '';
  if (ctx.absNeg) {
    const neg = interpretChildResult(negRun);
    // Preserve legacy Node value comparisons, not generic assert.ok setup checks.
    const comparison = ctx.posInv.runtime === 'node' && !neg.parsedJson &&
      /^AssertionError \[ERR_ASSERTION\]/m.test(negRun.stderr) &&
      /^\s+operator: '(strictEqual|deepStrictEqual|notStrictEqual|notDeepStrictEqual|match|doesNotMatch)'/m.exec(negRun.stderr);
    negativeControlCaught = negRun.status === 1 && (neg.parsedJson?.verdict === 'FAIL' || Boolean(comparison));
    negDetails = `negative_control mode=driver-arg exit=${neg.status} verdict=${neg.verdict} caught=${negativeControlCaught}`;
    if (comparison) negDetails += '\nnegative_comparison=' + comparison[1];
    const observed = neg.parsedJson?.receipt?.observed ?? neg.parsedJson?.observed;
    if (typeof observed === 'string') negDetails += '\nnegative_observed=' + sanitizeSecrets(observed);
    if (!negativeControlCaught && overallVerdict === 'PASS') {
      // A clean pass on broken input disproves the verifier. A broken run does not.
      overallVerdict = neg.verdict === 'BLOCKED' ? 'BLOCKED' : 'INCONCLUSIVE';
      if (neg.verdict === 'PASS') overallVerdict = 'FAIL';
      overallExitCode = overallVerdict === 'FAIL' ? 1 : 2;
    }
  }
  return { overallVerdict, overallExitCode, negativeControlCaught, negDetails };
}

export function writeLogAndPrepareArtifacts(ctx, driverProc, driverOutcome, negState) {
  let { overallVerdict, overallExitCode } = negState;

  // A single-purpose driver may omit properties on a conclusive run. A
  // shared driver must name the mapped features it actually checked.
  const reported = driverOutcome.parsedJson?.properties;
  const claims = Array.isArray(reported) && reported.every((id) => typeof id === 'string' && id.trim())
    ? reported : [];
  const conclusive = driverOutcome.verdict === 'PASS' || driverOutcome.parsedJson?.verdict === 'FAIL';
  const covered = ctx.featureIds.length === 1 && reported === undefined && conclusive
    ? ctx.featureIds
    : ctx.featureIds.filter((id) => claims.includes(id));
  const uncovered = ctx.featureIds.filter((id) => !covered.includes(id));
  if (overallVerdict === 'PASS' && (uncovered.length || (reported !== undefined && !claims.length))) {
    overallVerdict = 'INCONCLUSIVE';
    overallExitCode = 2;
  }

  // Probe git cleanliness after driver run and before writing verify.log
  const gitState = ctx.resolvedRepo ? probeGitState(ctx.resolvedRepo) : null;
  const dirtyRepoFiles = gitState?.isGitRepo
    ? gitState.dirtyFiles.filter((line) => !isIgnorableUntrackedStateLine(line, ctx.resolvedRepo))
    : [];
  const isDirtyGitRepo = Boolean(gitState?.isGitRepo && dirtyRepoFiles.length > 0);

  let logDir;
  if (ctx.outPath) {
    logDir = path.dirname(resolvePathAgainst(ctx.resolvedRepo, ctx.outPath));
  } else if (ctx.resolvedRepo) {
    logDir = path.join(ctx.resolvedRepo, '.stackpowers', 'runs', `verify-${Date.now()}-${process.pid}`);
  } else {
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-verify-'));
  }
  fs.mkdirSync(logDir, { recursive: true });
  // Raw output goes to a content-addressed blob; the log and receipt keep bounded tails.
  const stdoutText = sanitizeSecrets(String(driverProc.stdout || '').trim());
  const stderrText = sanitizeSecrets(String(driverProc.stderr || '').trim());
  const rawOutput = `--- stdout ---\n${String(driverProc.stdout || '')}\n--- stderr ---\n${String(driverProc.stderr || '')}\n`;
  const blob = ctx.resolvedRepo ? storeBlob(ctx.resolvedRepo, rawOutput) : null;
  const excerpt = blob ? blob.excerpt : tailExcerpt(sanitizeSecrets(rawOutput));
  // Surface receipts share one directory, so each keeps its own log.
  const logPath = path.join(logDir, ctx.surfaceId ? `${ctx.surfaceId}.verify.log` : 'verify.log');
  const logLines = [
    `driver=${ctx.absDriver || ctx.effectiveDriverArg}`,
    `runtime=${ctx.posInv.runtime}`,
    `cwd=${ctx.execCwd}`,
    `driver_exit_status=${driverOutcome.status}`,
    `driver_verdict=${driverOutcome.verdict}`,
    ...(ctx.absDoctor ? [`doctor=${ctx.absDoctor}`] : []),
    ...(ctx.absNeg ? [`negative_control=${ctx.absNeg}`, negState.negDetails] : []),
    `overall_verdict=${overallVerdict}`,
    ...(blob ? [`blob_path=${blob.blob_path}`, `blob_sha256=${blob.blob_sha256}`] : []),
    `stdout=${tailExcerpt(stdoutText)}`,
    `stderr=${tailExcerpt(stderrText)}`,
  ];
  fs.writeFileSync(logPath, `${logLines.join('\n')}\n`, 'utf8');

  const resolvedLogPath = path.resolve(logPath);
  const realLogPath = safeRealPath(resolvedLogPath);
  const realRepoPath = ctx.resolvedRepo ? safeRealPath(ctx.resolvedRepo) : null;
  const repoKey = normalizePathKey(realRepoPath);
  const logKey = normalizePathKey(realLogPath);
  const logInsideRepo = Boolean(repoKey && (logKey === repoKey || logKey.startsWith(`${repoKey}${path.sep}`)));
  const baseForValidation = logInsideRepo ? realRepoPath : safeRealPath(logDir);
  const artifactRef = logInsideRepo ? path.relative(realRepoPath, realLogPath).replace(/\\/g, '/') : resolvedLogPath;

  const extraDriverArtifacts = Array.isArray(driverOutcome.parsedJson?.artifacts)
    ? driverOutcome.parsedJson.artifacts.filter((a) => typeof a === 'string' && a.trim())
    : [];
  const allArtifacts = [...new Set([artifactRef, ...extraDriverArtifacts])];

  return {
    overallVerdict,
    overallExitCode,
    negativeControlCaught: negState.negativeControlCaught,
    claims,
    covered,
    uncovered,
    gitState,
    isDirtyGitRepo,
    logPath,
    baseForValidation,
    allArtifacts,
    blob,
    excerpt,
  };
}

export function finalizeVerifierExecution(ctx, driverOutcome, state, cleanupExitStatus) {
  let { overallVerdict, overallExitCode } = state;

  // Phase 5: Post-Cleanup Artifact Survival Check (E31)
  const deletedByCleanup = [];
  for (const art of state.allArtifacts) {
    const absArt = path.isAbsolute(art) ? art : path.resolve(state.baseForValidation, art);
    if (!fs.existsSync(absArt)) {
      deletedByCleanup.push(art);
    }
  }
  let survivalError = null;
  if (deletedByCleanup.length > 0) {
    overallVerdict = 'FAIL';
    overallExitCode = 1;
    survivalError = `E31_ARTIFACT_DELETED_BY_CLEANUP: Receipt artifact(s) missing after cleanup: ${deletedByCleanup.join(', ')}`;
  }

  const headSha = state.gitState?.isGitRepo ? state.gitState.head : ctx.resolvedRepo ? resolveGitHead(ctx.resolvedRepo) : null;
  const artifactKind = headSha && !state.isDirtyGitRepo ? 'git-commit' : 'working-tree';
  const artifactIdentity = headSha ? (state.isDirtyGitRepo ? `working-tree@${headSha}` : headSha) : 'working-tree';

  // The receipt requires a nonempty property, even for a blocked run.
  const observedProperties = ctx.featureIds.length ? state.covered : state.claims;
  const properties = observedProperties.length ? observedProperties : ['driver-exit-status'];

  // Freshness compares command strings. Keep plain tokens unchanged but
  // distinguish one argument containing spaces from multiple arguments.
  // The negative control is a runner phase, not a driver argument: keep it out
  // of the command so the receipt still matches the declared driver. Scenario
  // and observed record that the control ran and was caught.
  const tokens = ctx.hasVerifySpec
    ? [ctx.effectiveDriverArg, ...ctx.baseExtraArgs]
    : [ctx.posInv.runtime, ...ctx.preArgs, ctx.effectiveDriverArg, ...ctx.baseExtraArgs];
  const commandStr = formatCommandTokens(tokens);
  const verifierSpecDigest = ctx.hasVerifySpec
    ? `sha256:${crypto.createHash('sha256').update(JSON.stringify({ command: ctx.effectiveDriverArg, args: ctx.baseExtraArgs })).digest('hex')}`
    : null;
  const expectedStr = ctx.absNeg
    ? 'Positive driver exits 0 with PASS and rejects the negative control (FAIL or value comparison, exit 1)'
    : 'Positive driver exits 0 with PASS';
  const observedStr = survivalError
    ? survivalError
    : ctx.absNeg
      ? `driver=${driverOutcome.verdict} (exit ${driverOutcome.status}), negative_control=${ctx.negativeControlPath}, negative_control_caught=${state.negativeControlCaught}`
      : `driver=${driverOutcome.verdict} (exit ${driverOutcome.status})`;

  const receipt = createReceipt({
    contractId: ctx.contract?.id || 'ad-hoc-verify',
    contractRevision: ctx.contract?.revision || 1,
    contractIntentDigest: ctx.contract?.intent_digest,
    artifactKind,
    artifactIdentity,
    repoDir: ctx.resolvedRepo,
    verifierId: ctx.hasVerifySpec ? `verify-spec:${path.basename(ctx.effectiveDriverArg)}` : path.basename(ctx.absDriver),
    verifierPath: ctx.absDriver,
    ...(verifierSpecDigest ? { verifierRevision: verifierSpecDigest } : {}),
    scenario: ctx.scenario || (ctx.absNeg ? 'positive-and-negative-control' : 'driver-verification'),
    properties,
    environment: `${process.platform} ${ctx.posInv.runtime} node ${process.version}`,
    command: commandStr,
    exitStatus: overallExitCode,
    expected: expectedStr,
    observed: observedStr,
    artifacts: state.allArtifacts,
    verdict: overallVerdict,
    actor: ctx.actor || 'verifier-runner',
  });

  if (overallVerdict === 'BLOCKED' && typeof ctx.contract?.task_id === 'string' && ctx.contract.task_id.trim()) {
    receipt.task_id = ctx.contract.task_id;
  }
  if (ctx.surfaceId) receipt.surface_id = ctx.surfaceId;
  if (state.blob) {
    receipt.blob_path = state.blob.blob_path;
    receipt.blob_sha256 = state.blob.blob_sha256;
  }
  receipt.execution_witness = computeExecutionWitness(receipt);
  const receiptValidation = validateReceipt(receipt, { baseDir: state.baseForValidation });
  if (!receiptValidation.valid && overallVerdict === 'PASS') {
    overallVerdict = 'FAIL';
    overallExitCode = 1;
    receipt.verdict = 'FAIL';
    receipt.exit_status = 1;
    receipt.execution_witness = computeExecutionWitness(receipt);
  }

  let resolvedOutPath = null;
  if (overallVerdict !== 'PASS' && state.excerpt) receipt.failure_excerpt = state.excerpt;
  if (ctx.outPath) {
    const outCheck = validateVerifierOutPath(ctx.outPath, { repoDir: ctx.resolvedRepo, contractPath: ctx.contractPath });
    if (!outCheck.ok) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: outCheck.code,
        error: outCheck.error,
      };
    }
    resolvedOutPath = resolvePathAgainst(ctx.resolvedRepo, ctx.outPath);
    fs.mkdirSync(path.dirname(resolvedOutPath), { recursive: true });
    fs.writeFileSync(resolvedOutPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  }

  if (ctx.resolvedRepo && !isReadOnlyContract(ctx.contract)) {
    const durationMs = Number.isFinite(driverOutcome.durationMs)
      ? Math.max(1, Math.round(driverOutcome.durationMs))
      : 1;
    appendTraceEvent(ctx.resolvedRepo, {
      event_type: 'verify_run',
      decision: overallVerdict,
      contract_id: ctx.contract?.id || null,
      contract_rev: Number.isInteger(ctx.contract?.revision) ? ctx.contract.revision : null,
      head_sha: receipt.artifact?.kind === 'git-commit' ? receipt.artifact.identity : null,
      duration_ms: durationMs,
    });
  }

  return {
    ok: overallVerdict === 'PASS',
    verdict: overallVerdict,
    exitCode: overallExitCode,
    runtime: ctx.posInv.runtime,
    driver: ctx.effectiveDriverArg,
    driver_exit_status: driverOutcome.status,
    ...(state.uncovered.length ? { uncovered_features: state.uncovered } : {}),
    doctor: ctx.doctorPath || null,
    cleanup: ctx.cleanupPath || null,
    cleanup_exit_status: cleanupExitStatus,
    artifacts_survived_cleanup: deletedByCleanup.length === 0,
    ...(survivalError ? { code: 'E31_ARTIFACT_DELETED_BY_CLEANUP', error: survivalError } : {}),
    ...(!survivalError && (driverOutcome.errorCode === 'ENOENT' || driverOutcome.errorCode === 'EACCES')
      ? { code: 'E10_RUNTIME_UNAVAILABLE', error: driverOutcome.detail }
      : {}),
    negative_control: ctx.negativeControlPath || null,
    negative_control_caught: state.negativeControlCaught,
    receipt,
    receipt_valid: receiptValidation.valid,
    receipt_path: resolvedOutPath,
    log_path: state.logPath,
    blob_path: state.blob?.blob_path || null,
    blob_sha256: state.blob?.blob_sha256 || null,
    feature_map: ctx.featureMap || null,
  };
}
