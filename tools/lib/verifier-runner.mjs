import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createReceipt, isIgnorableUntrackedStateLine, resolveGitHead, validateReceipt } from './evidence.mjs';
import { probeGitState } from './checkpoint.mjs';
import { hasValidIntentBinding } from './contract-identity.mjs';
import { normalizePosix, pathMatchesAllowed, resolveGitWorktreeRoot, verifyGitRef } from './diff-core.mjs';
import { resolveRuntimeInvocation } from './fault-probe.mjs';
import { sanitizeSecrets } from './store-lock.mjs';

const SCRUB_ENV_KEY_RE = /^(?:AWS_|GITHUB_TOKEN$|GH_TOKEN$|OPENAI_API_KEY$|ANTHROPIC_API_KEY$|GEMINI_API_KEY$|GOOGLE_API_KEY$|DATABASE_URL$|NPM_TOKEN$|NODE_AUTH_TOKEN$|.*_SECRET$|.*_API_KEY$|.*_TOKEN$|.*_PASSWORD$|.*_PASSWD$|.*_PRIVATE_KEY$)/i;

function buildScrubbedEnv(extraEnv = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (SCRUB_ENV_KEY_RE.test(k)) continue;
    clean[k] = v;
  }
  return { ...clean, ...extraEnv };
}

const VALID_DRIVER_VERDICTS = new Set(['PASS', 'FAIL', 'INCONCLUSIVE', 'BLOCKED']);

function parseJsonFromStdout(stdout) {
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

function interpretChildResult(res) {
  if (res.error) {
    return {
      verdict: 'BLOCKED',
      exitCode: 2,
      status: res.status ?? 2,
      parsedJson: null,
      detail: res.error.message,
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

function featureDriver(feat) {
  if (typeof feat?.driver?.command === 'string' && feat.driver.command.trim()) {
    const { args = [] } = feat.driver;
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) return null;
    return {
      driverPath: path.normalize(feat.driver.command.trim()),
      runtime: feat.driver.runtime || null,
      extraArgs: args,
    };
  }
  // Support simple argv recipes only. Never run shell text or silently discard variant arguments.
  const recipe = typeof feat?.verifier_recipe === 'string' ? feat.verifier_recipe.trim() : '';
  const match = /^(?:(node|python|go run|sh|pwsh)\s+)?([\w./\\:-]+\.(?:mjs|js|cjs|py|go|sh|ps1))((?:\s+[\w./\\:=+-]+)*)$/.exec(recipe);
  if (!match) return null;
  return {
    driverPath: path.normalize(match[2]),
    runtime: match[1] === 'go run' ? 'go' : match[1] || null,
    extraArgs: match[3].trim().split(/\s+/).filter(Boolean),
  };
}

function resolvePathAgainst(baseDir, inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return null;
  const trimmed = inputPath.trim();
  if (!trimmed) return null;
  if (path.isAbsolute(trimmed)) return path.resolve(trimmed);
  return path.resolve(baseDir || process.cwd(), trimmed);
}

function safeRealPath(p) {
  if (!p || typeof p !== 'string') return null;
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function normalizePathKey(p) {
  const real = safeRealPath(p);
  if (!real) return null;
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function readableControl(file, repo) {
  try {
    const target = fs.realpathSync(file);
    const nativeTarget = fs.realpathSync.native(file);
    if (repo) {
      const realRepo = fs.realpathSync.native(repo);
      const rel =
        process.platform === 'win32'
          ? path.relative(realRepo.toLowerCase(), nativeTarget.toLowerCase())
          : path.relative(realRepo, nativeTarget);
      if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) return null;
    }
    if (!fs.statSync(nativeTarget).isFile()) return null;
    fs.accessSync(nativeTarget, fs.constants.R_OK);
    return target;
  } catch {
    return null;
  }
}

export function runVerifier({
  driverPath = null,
  verifySpec = null,
  runtime = null,
  driverArgs = [],
  doctorPath = null,
  cleanupPath = null,
  negativeControlPath = null,
  contract = null,
  featureMap = null,
  featureMapPath = null,
  repoDir = null,
  outPath = null,
  actor = 'verifier-runner',
  scenario = null,
  timeoutMs = 30000,
  dryRun = false,
  scrubEnv = false,
} = {}) {
  if (!hasValidIntentBinding(contract)) {
    return { ok: false, verdict: 'BLOCKED', exitCode: 2, error: 'Contract intent does not match its declared digest.' };
  }
  const resolvedRepo = repoDir ? path.resolve(repoDir) : null;
  if (resolvedRepo && (!fs.existsSync(resolvedRepo) || !fs.statSync(resolvedRepo).isDirectory())) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: `Repository directory does not exist: ${repoDir}`,
    };
  }

  const baseResolveDir = resolvedRepo || process.cwd();
  const hasVerifySpec = Boolean(verifySpec && typeof verifySpec === 'object' && typeof verifySpec.command === 'string' && verifySpec.command.trim());
  const features = Array.isArray(featureMap?.features) ? featureMap.features : [];
  const featureIds = features.map((f) => f?.id).filter((id) => typeof id === 'string' && id.trim());
  const specs = features.map(featureDriver);
  const mapSpec = specs[0];
  const explicit = resolvePathAgainst(baseResolveDir, driverPath);
  let mapRoot = baseResolveDir;
  if (featureMap !== null || featureMapPath) {
    // Without --repo, resolve a portable map from its own project, never by suffix.
    if (!resolvedRepo && featureMapPath) {
      const dir = path.dirname(path.resolve(featureMapPath));
      mapRoot = path.basename(dir) === '.stackpowers' ? path.dirname(dir) : dir;
    }
    const mapped = resolvePathAgainst(mapRoot, mapSpec?.driverPath);
    const matchesDriver = !explicit || normalizePathKey(explicit) === normalizePathKey(mapped);
    if (!mapSpec || new Set(featureIds).size !== features.length || new Set(specs.map((s) => JSON.stringify(s))).size !== 1 ||
        hasVerifySpec || !matchesDriver || (runtime && mapSpec.runtime && runtime !== mapSpec.runtime) || driverArgs?.length) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E06_UNRESOLVED_DRIVER',
        error: 'Feature map requires one unambiguous driver invocation; verify distinct mappings separately.',
        uncovered_features: featureIds,
      };
    }
  }
  const effectiveDriverArg = hasVerifySpec
    ? verifySpec.command.trim()
    : (typeof driverPath === 'string' && driverPath.trim() ? driverPath.trim() : null) ||
      mapSpec?.driverPath ||
      null;
  const effectiveRuntime = hasVerifySpec ? 'verify-spec' : runtime || mapSpec?.runtime || null;
  const baseExtraArgs = hasVerifySpec
    ? [...(Array.isArray(verifySpec.args) ? verifySpec.args.map(String) : []), ...(Array.isArray(driverArgs) ? driverArgs : [])]
    : [
        ...(mapSpec?.extraArgs || []),
        ...(Array.isArray(driverArgs) ? driverArgs : []),
      ];

  if (!effectiveDriverArg) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: 'Missing required --driver <path>',
    };
  }

  let absDriver = null;
  if (!hasVerifySpec) {
    absDriver = explicit || resolvePathAgainst(mapRoot, effectiveDriverArg);
    if (effectiveRuntime !== 'cargo' && (!absDriver || !fs.existsSync(absDriver) || !fs.statSync(absDriver).isFile())) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        driver: effectiveDriverArg,
        error: `Driver file not found: ${effectiveDriverArg}`,
      };
    }
  } else {
    const cmdBase = path.basename(effectiveDriverArg).toLowerCase();
    if (/^(?:cmd|cmd\.exe|sh|bash|zsh|pwsh|pwsh\.exe|powershell|powershell\.exe)$/.test(cmdBase)) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E15_SHELL_VERIFIER_FORBIDDEN',
        driver: effectiveDriverArg,
        error: `verifySpec.command forbids raw shell interpreter "${effectiveDriverArg}"; specify direct executable + args[]`,
      };
    }
  }

  let absNeg = null;
  if (negativeControlPath !== null && negativeControlPath !== undefined) {
    if (typeof negativeControlPath !== 'string' || !negativeControlPath.trim()) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        driver: effectiveDriverArg,
        negative_control_caught: false,
        error: 'Invalid empty --negative-control path',
      };
    }
    absNeg = readableControl(resolvePathAgainst(baseResolveDir, negativeControlPath), resolvedRepo);
    if (!absNeg) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        driver: effectiveDriverArg,
        negative_control: negativeControlPath,
        negative_control_caught: false,
        error: `Negative control file not found or unreadable within scope: ${negativeControlPath}`,
      };
    }
  }

  let absDoctor = null;
  if (doctorPath) {
    absDoctor = resolvePathAgainst(baseResolveDir, doctorPath);
    if (!absDoctor || !fs.existsSync(absDoctor) || !fs.statSync(absDoctor).isFile()) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        phase: 'doctor',
        code: 'E10_DOCTOR_BLOCKED',
        error: `Doctor file not found: ${doctorPath}`,
      };
    }
  }

  let absCleanup = null;
  if (cleanupPath) {
    absCleanup = resolvePathAgainst(baseResolveDir, cleanupPath);
    if (!absCleanup || !fs.existsSync(absCleanup) || !fs.statSync(absCleanup).isFile()) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        phase: 'cleanup',
        error: `Cleanup file not found: ${cleanupPath}`,
      };
    }
  }

  const posInv = hasVerifySpec
    ? {
        ok: true,
        runtime: 'verify-spec',
        command: effectiveDriverArg === 'node' ? process.execPath : effectiveDriverArg,
        args: baseExtraArgs,
      }
    : resolveRuntimeInvocation(absDriver, { runtime: effectiveRuntime, extraArgs: baseExtraArgs });
  if (!posInv.ok) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      phase: 'runtime-probe',
      code: 'E10_RUNTIME_UNAVAILABLE',
      runtime: posInv.runtime,
      driver: effectiveDriverArg,
      error: posInv.error,
    };
  }

  const execCwd = resolvedRepo || (absDriver ? path.dirname(absDriver) : process.cwd());
  const childEnv = scrubEnv ? buildScrubbedEnv() : { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.NODE_TEST_WORKER_ID;

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      verdict: 'PASS',
      exitCode: 0,
      driver: effectiveDriverArg,
      runtime: posInv.runtime,
      command: posInv.command,
      args: posInv.args,
      cwd: execCwd,
      phases: [
        ...(absDoctor ? ['doctor'] : []),
        'positive-driver',
        ...(absNeg ? ['negative-control'] : []),
        ...(absCleanup ? ['cleanup', 'artifact-survival'] : []),
      ],
      would_write: outPath ? path.resolve(outPath) : null,
    };
  }

  // Phase 1: Doctor preflight (environment/port/DB/service check -> BLOCKED exit 2 on failure)
  if (absDoctor) {
    const docInv = resolveRuntimeInvocation(absDoctor);
    if (!docInv.ok) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        phase: 'doctor',
        code: 'E10_DOCTOR_BLOCKED',
        error: docInv.error,
      };
    }
    const docProc = spawnSync(docInv.command, docInv.args, {
      cwd: execCwd,
      env: childEnv,
      encoding: 'utf8',
      shell: false,
      timeout: timeoutMs,
    });
    if (docProc.error || docProc.status !== 0) {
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
        driver: effectiveDriverArg,
        doctor: doctorPath,
        doctor_exit_status: docProc.status ?? 2,
        error: `Environment doctor check blocked execution: ${detail}`,
      };
    }
  }

  // Phase 2: Execute positive driver deterministically (shell: false)
  const driverProc = spawnSync(posInv.command, posInv.args, {
    cwd: execCwd,
    env: childEnv,
    encoding: 'utf8',
    shell: false,
    timeout: timeoutMs,
  });
  const driverOutcome = interpretChildResult(driverProc);

  // Phase 3: Negative control calibration (Mode A — driver must catch negative control itself)
  let overallVerdict = driverOutcome.verdict;
  let overallExitCode = driverOutcome.exitCode;
  let negativeControlCaught = null;
  let negDetails = '';
  if (absNeg) {
    // Data drivers open argv from cwd; module drivers use import.meta.url.
    // Both forms must refer to the same readable file as the environment.
    const controlArg = posInv.runtime === 'node' && /\.[cm]?js$/i.test(absNeg)
      ? pathToFileURL(absNeg).href : absNeg;
    const negRun = readableControl(absNeg, resolvedRepo) === absNeg
      ? spawnSync(posInv.command, [...posInv.args, controlArg], {
          cwd: execCwd,
          env: { ...childEnv, SP_NEGATIVE_CONTROL_PATH: absNeg },
          encoding: 'utf8',
          shell: false,
          timeout: timeoutMs,
        })
      : { error: new Error('Negative control became unavailable') };
    const neg = interpretChildResult(negRun);
    // Preserve legacy Node value comparisons, not generic assert.ok setup checks.
    const comparison = posInv.runtime === 'node' && !neg.parsedJson &&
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

  // A single-purpose driver may omit properties on a conclusive run. A
  // shared driver must name the mapped features it actually checked.
  const reported = driverOutcome.parsedJson?.properties;
  const claims = Array.isArray(reported) && reported.every((id) => typeof id === 'string' && id.trim())
    ? reported : [];
  const conclusive = driverOutcome.verdict === 'PASS' || driverOutcome.parsedJson?.verdict === 'FAIL';
  const covered = featureIds.length === 1 && reported === undefined && conclusive
    ? featureIds
    : featureIds.filter((id) => claims.includes(id));
  const uncovered = featureIds.filter((id) => !covered.includes(id));
  if (overallVerdict === 'PASS' && (uncovered.length || (reported !== undefined && !claims.length))) {
    overallVerdict = 'INCONCLUSIVE';
    overallExitCode = 2;
  }

  // Probe git cleanliness after driver run and before writing verify.log
  const gitState = resolvedRepo ? probeGitState(resolvedRepo) : null;
  const dirtyRepoFiles = gitState?.isGitRepo
    ? gitState.dirtyFiles.filter((line) => !isIgnorableUntrackedStateLine(line, resolvedRepo))
    : [];
  const isDirtyGitRepo = Boolean(gitState?.isGitRepo && dirtyRepoFiles.length > 0);

  let logDir;
  if (outPath) {
    logDir = path.dirname(path.resolve(outPath));
  } else if (resolvedRepo) {
    logDir = path.join(resolvedRepo, '.stackpowers', 'runs', `verify-${Date.now()}-${process.pid}`);
  } else {
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-verify-'));
  }
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, 'verify.log');
  const logLines = [
    `driver=${absDriver || effectiveDriverArg}`,
    `runtime=${posInv.runtime}`,
    `cwd=${execCwd}`,
    `driver_exit_status=${driverOutcome.status}`,
    `driver_verdict=${driverOutcome.verdict}`,
    ...(absDoctor ? [`doctor=${absDoctor}`] : []),
    ...(absNeg ? [`negative_control=${absNeg}`, negDetails] : []),
    `overall_verdict=${overallVerdict}`,
    `stdout=${sanitizeSecrets(String(driverProc.stdout || '').trim())}`,
    `stderr=${sanitizeSecrets(String(driverProc.stderr || '').trim())}`,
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

  const extraDriverArtifacts = Array.isArray(driverOutcome.parsedJson?.artifacts)
    ? driverOutcome.parsedJson.artifacts.filter((a) => typeof a === 'string' && a.trim())
    : [];
  const allArtifacts = [...new Set([artifactRef, ...extraDriverArtifacts])];

  // Phase 4: Optional Cleanup hook
  let cleanupExitStatus = null;
  if (absCleanup) {
    const cleanInv = resolveRuntimeInvocation(absCleanup);
    if (cleanInv.ok) {
      const cleanProc = spawnSync(cleanInv.command, cleanInv.args, {
        cwd: execCwd,
        env: { ...childEnv, SP_VERIFY_LOG_PATH: logPath },
        encoding: 'utf8',
        shell: false,
        timeout: timeoutMs,
      });
      cleanupExitStatus = cleanProc.status ?? 1;
    }
  }

  // Phase 5: Post-Cleanup Artifact Survival Check (E31)
  const deletedByCleanup = [];
  for (const art of allArtifacts) {
    const absArt = path.isAbsolute(art) ? art : path.resolve(baseForValidation, art);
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

  const headSha = gitState?.isGitRepo ? gitState.head : resolvedRepo ? resolveGitHead(resolvedRepo) : null;
  const artifactKind = headSha && !isDirtyGitRepo ? 'git-commit' : 'working-tree';
  const artifactIdentity = headSha ? (isDirtyGitRepo ? `working-tree@${headSha}` : headSha) : 'working-tree';

  // The receipt requires a nonempty property, even for a blocked run.
  const observedProperties = featureIds.length ? covered : claims;
  const properties = observedProperties.length ? observedProperties : ['driver-exit-status'];

  // Freshness compares command strings. Keep plain tokens unchanged but
  // distinguish one argument containing spaces from multiple arguments.
  const tokens = hasVerifySpec
    ? [effectiveDriverArg, ...baseExtraArgs]
    : [posInv.runtime, effectiveDriverArg, ...baseExtraArgs, ...(negativeControlPath ? ['--negative-control', negativeControlPath] : [])];
  const commandStr = tokens.map((arg) => !arg || /[\s"']/.test(arg) ? JSON.stringify(arg) : arg).join(' ');
  const verifierSpecDigest = hasVerifySpec
    ? `sha256:${crypto.createHash('sha256').update(JSON.stringify({ command: effectiveDriverArg, args: baseExtraArgs })).digest('hex')}`
    : null;
  const expectedStr = absNeg
    ? 'Positive driver exits 0 with PASS and rejects the negative control (FAIL or value comparison, exit 1)'
    : 'Positive driver exits 0 with PASS';
  const observedStr = survivalError
    ? survivalError
    : absNeg
      ? `driver=${driverOutcome.verdict} (exit ${driverOutcome.status}), negative_control_caught=${negativeControlCaught}`
      : `driver=${driverOutcome.verdict} (exit ${driverOutcome.status})`;

  const receipt = createReceipt({
    contractId: contract?.id || 'ad-hoc-verify',
    contractRevision: contract?.revision || 1,
    contractIntentDigest: contract?.intent_digest,
    artifactKind,
    artifactIdentity,
    repoDir: resolvedRepo,
    verifierId: hasVerifySpec ? `verify-spec:${path.basename(effectiveDriverArg)}` : path.basename(absDriver),
    verifierPath: absDriver,
    ...(verifierSpecDigest ? { verifierRevision: verifierSpecDigest } : {}),
    scenario: scenario || (absNeg ? 'positive-and-negative-control' : 'driver-verification'),
    properties,
    environment: `${process.platform} ${posInv.runtime} node ${process.version}`,
    command: commandStr,
    exitStatus: overallExitCode,
    expected: expectedStr,
    observed: observedStr,
    artifacts: allArtifacts,
    verdict: overallVerdict,
    actor: actor || 'verifier-runner',
  });

  if (overallVerdict === 'BLOCKED' && typeof contract?.task_id === 'string' && contract.task_id.trim()) {
    receipt.task_id = contract.task_id;
  }
  const receiptValidation = validateReceipt(receipt, { baseDir: baseForValidation });
  if (!receiptValidation.valid && overallVerdict === 'PASS') {
    overallVerdict = 'FAIL';
    overallExitCode = 1;
    receipt.verdict = 'FAIL';
    receipt.exit_status = 1;
  }

  let resolvedOutPath = null;
  if (outPath) {
    resolvedOutPath = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolvedOutPath), { recursive: true });
    fs.writeFileSync(resolvedOutPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  }

  return {
    ok: overallVerdict === 'PASS',
    verdict: overallVerdict,
    exitCode: overallExitCode,
    runtime: posInv.runtime,
    driver: effectiveDriverArg,
    driver_exit_status: driverOutcome.status,
    ...(uncovered.length ? { uncovered_features: uncovered } : {}),
    doctor: doctorPath || null,
    cleanup: cleanupPath || null,
    cleanup_exit_status: cleanupExitStatus,
    artifacts_survived_cleanup: deletedByCleanup.length === 0,
    ...(survivalError ? { code: 'E31_ARTIFACT_DELETED_BY_CLEANUP', error: survivalError } : {}),
    negative_control: negativeControlPath || null,
    negative_control_caught: negativeControlCaught,
    receipt,
    receipt_valid: receiptValidation.valid,
    receipt_path: resolvedOutPath,
    log_path: logPath,
    feature_map: featureMap || null,
  };
}

export function checkVerifierDrift({
  featureMap,
  receipt = null,
  sinceSha = null,
  repoDir = null,
} = {}) {
  if (!featureMap || typeof featureMap !== 'object' || !Array.isArray(featureMap.features)) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: 'Valid --feature-map with features[] is required',
    };
  }

  const resolvedRepo = path.resolve(repoDir || process.cwd());
  const gitRoot = resolveGitWorktreeRoot(resolvedRepo);
  if (!gitRoot) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: `Not a git repository: ${resolvedRepo}`,
    };
  }

  const baseSha =
    (typeof sinceSha === 'string' && sinceSha.trim()) ||
    (receipt?.artifact?.kind === 'git-commit' ? receipt.artifact.identity : null) ||
    'HEAD~1';

  const refCheck = verifyGitRef(gitRoot, baseSha);
  if (!refCheck.ok) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: refCheck.error,
    };
  }

  let changedFiles = [];
  try {
    const diffOut = execFileSync('git', ['-C', gitRoot, '-c', 'core.quotePath=false', 'diff', '--name-only', baseSha, 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    const wtOut = execFileSync('git', ['-C', gitRoot, '-c', 'core.quotePath=false', 'diff', '--name-only', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    changedFiles = [...new Set([...diffOut.split(/\r?\n/), ...wtOut.split(/\r?\n/)].map((s) => normalizePosix(s.trim())).filter(Boolean))];
  } catch (err) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: `git diff failed: ${err.message}`,
    };
  }

  const impactedFeatures = [];
  const driftedHarnesses = [];

  for (const feat of featureMap.features) {
    if (!feat || typeof feat !== 'object') continue;
    const watched = Array.isArray(feat.watched_paths) && feat.watched_paths.length > 0
      ? feat.watched_paths
      : feat.command_or_path
        ? [String(feat.command_or_path).split(/\s+/)[0]]
        : [];
    const recipe = typeof feat.verifier_recipe === 'string' ? feat.verifier_recipe : '';
    const harnessMatch = recipe.match(/([^\s"'`]+\.(?:mjs|js|cjs|py|go|sh|ps1))\b/);
    const harnessPath = feat.driver?.command || (harnessMatch ? harnessMatch[1] : null);

    const matchedWatched = watched.length > 0 ? changedFiles.filter((cf) => pathMatchesAllowed(cf, watched)) : [];
    const harnessChanged = harnessPath ? changedFiles.includes(normalizePosix(harnessPath)) : false;

    if (harnessChanged) {
      driftedHarnesses.push({
        feature_id: feat.id,
        harness: normalizePosix(harnessPath),
        product_also_changed: matchedWatched.length > 0,
      });
    }
    if (matchedWatched.length > 0 || harnessChanged) {
      impactedFeatures.push({
        feature_id: feat.id,
        surface: feat.surface,
        matched_paths: matchedWatched,
        harness_changed: harnessChanged,
        classification:
          harnessChanged && matchedWatched.length > 0
            ? 'verifier_and_product_drift'
            : harnessChanged
              ? 'verifier_drift'
              : 'product_surface_changed',
      });
    }
  }

  const hasVerifierDrift = driftedHarnesses.length > 0;
  const needsReverify = impactedFeatures.length > 0;
  const status = hasVerifierDrift
    ? 'verifier_drift'
    : needsReverify
      ? 'reverify_required'
      : 'clean_reusable';

  return {
    ok: !needsReverify,
    verdict: needsReverify ? 'FAIL' : 'PASS',
    exitCode: needsReverify ? 1 : 0,
    status,
    since_sha: baseSha,
    changed_files: changedFiles,
    impacted_features: impactedFeatures,
    drifted_harnesses: driftedHarnesses,
    receipt_reusable: !needsReverify,
  };
}
