import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createReceipt, resolveGitHead, validateReceipt } from './evidence.mjs';
import { probeGitState } from './checkpoint.mjs';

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

function extractDriverFromFeatureMap(featureMap) {
  const features = Array.isArray(featureMap?.features) ? featureMap.features : [];
  for (const feat of features) {
    const recipe = typeof feat?.verifier_recipe === 'string' ? feat.verifier_recipe : '';
    const m = recipe.match(/([^\s"'`]+\.(?:mjs|js|cjs))\b/);
    if (m) return m[1];
  }
  return null;
}

function resolvePathAgainst(baseDir, inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return null;
  const trimmed = inputPath.trim();
  if (!trimmed) return null;
  if (path.isAbsolute(trimmed)) return path.resolve(trimmed);
  return path.resolve(baseDir || process.cwd(), trimmed);
}

export function runVerifier({
  driverPath = null,
  negativeControlPath = null,
  contract = null,
  featureMap = null,
  repoDir = null,
  outPath = null,
  actor = 'verifier-runner',
  scenario = null,
  timeoutMs = 30000,
} = {}) {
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
  const effectiveDriverArg =
    (typeof driverPath === 'string' && driverPath.trim() ? driverPath.trim() : null) ||
    extractDriverFromFeatureMap(featureMap);

  if (!effectiveDriverArg) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: 'Missing required --driver <path>',
    };
  }

  const absDriver = resolvePathAgainst(baseResolveDir, effectiveDriverArg);
  if (!absDriver || !fs.existsSync(absDriver) || !fs.statSync(absDriver).isFile()) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      driver: effectiveDriverArg,
      error: `Driver file not found: ${effectiveDriverArg}`,
    };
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
    absNeg = resolvePathAgainst(baseResolveDir, negativeControlPath);
    if (!absNeg || !fs.existsSync(absNeg) || !fs.statSync(absNeg).isFile()) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        driver: effectiveDriverArg,
        negative_control: negativeControlPath,
        negative_control_caught: false,
        error: `Negative control file not found: ${negativeControlPath}`,
      };
    }
  }

  const execCwd = resolvedRepo || path.dirname(absDriver);

  // 1. Execute positive driver deterministically
  const driverProc = spawnSync(process.execPath, [absDriver], {
    cwd: execCwd,
    encoding: 'utf8',
    shell: false,
    timeout: timeoutMs,
  });
  const driverOutcome = interpretChildResult(driverProc);

  // 2. Dual-mode negative control calibration (if requested)
  let negativeControlCaught = null;
  let negDetails = '';
  if (absNeg) {
    let relPosixNeg = path.relative(path.dirname(absDriver), absNeg).replace(/\\/g, '/');
    if (!relPosixNeg.startsWith('.')) relPosixNeg = `./${relPosixNeg}`;

    // Mode A: pass relative POSIX module/target path to driver via argv[2]
    const negRun1 = spawnSync(process.execPath, [absDriver, relPosixNeg], {
      cwd: execCwd,
      encoding: 'utf8',
      shell: false,
      timeout: timeoutMs,
    });
    const out1 = interpretChildResult(negRun1);
    const caughtByDriver = out1.verdict === 'FAIL' || out1.exitCode === 1;

    if (caughtByDriver) {
      negativeControlCaught = true;
      negDetails = `negative_control mode=driver-arg exit=${out1.status} verdict=${out1.verdict}`;
    } else {
      // Mode B: execute standalone negative-control script directly
      const negRun2 = spawnSync(process.execPath, [absNeg], {
        cwd: execCwd,
        encoding: 'utf8',
        shell: false,
        timeout: timeoutMs,
      });
      const out2 = interpretChildResult(negRun2);
      const caughtByDirectExec = out2.verdict === 'FAIL' || out2.exitCode === 1;
      negativeControlCaught = caughtByDirectExec;
      negDetails = `negative_control mode=dual exit1=${out1.status} exit2=${out2.status} caught=${negativeControlCaught}`;
    }
  }

  let overallVerdict = driverOutcome.verdict;
  let overallExitCode = driverOutcome.exitCode;
  if (absNeg && negativeControlCaught === false && overallVerdict === 'PASS') {
    overallVerdict = 'FAIL';
    overallExitCode = 1;
  }

  // Probe git cleanliness after driver run and before writing verify.log so our own log never poisons cleanliness.
  const gitState = resolvedRepo ? probeGitState(resolvedRepo) : null;
  const dirtyRepoFiles = gitState?.isGitRepo
    ? gitState.dirtyFiles.filter((line) => {
        if (!line.startsWith('?? ')) return true;
        const rel = line.slice(3).trim().replace(/^"|"$/g, '').replace(/\\/g, '/').replace(/^\.\//, '');
        return !(
          rel.startsWith('.stackpowers/runs/') ||
          rel === '.stackpowers/receipt.json' ||
          rel === '.stackpowers/history.json' ||
          rel === '.stackpowers/checkpoint.json' ||
          rel === '.stackpowers/contract.json' ||
          rel === '.stackpowers/feature-map.json' ||
          rel === '.stackpowers/deferred-work.md'
        );
      })
    : [];
  const isDirtyGitRepo = Boolean(gitState?.isGitRepo && dirtyRepoFiles.length > 0);

  // 3. Write real verification log artifact without polluting Stackpowers repo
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
    `driver=${absDriver}`,
    `cwd=${execCwd}`,
    `driver_exit_status=${driverOutcome.status}`,
    `driver_verdict=${driverOutcome.verdict}`,
    ...(absNeg ? [`negative_control=${absNeg}`, negDetails] : []),
    `overall_verdict=${overallVerdict}`,
    `stdout=${String(driverProc.stdout || '').trim()}`,
    `stderr=${String(driverProc.stderr || '').trim()}`,
  ];
  fs.writeFileSync(logPath, `${logLines.join('\n')}\n`, 'utf8');

  // 4. Emit and validate 14-field Evidence Receipt
  const headSha = gitState?.isGitRepo ? gitState.head : (resolvedRepo ? resolveGitHead(resolvedRepo) : null);
  const artifactKind = headSha && !isDirtyGitRepo ? 'git-commit' : 'working-tree';
  const artifactIdentity = headSha
    ? (isDirtyGitRepo ? `working-tree@${headSha}` : headSha)
    : 'working-tree';
  const normalizedRepoPrefix = resolvedRepo ? `${resolvedRepo}${path.sep}` : null;
  const logInsideRepo = Boolean(normalizedRepoPrefix && path.resolve(logPath).startsWith(normalizedRepoPrefix));
  const baseForValidation = logInsideRepo ? resolvedRepo : logDir;
  const artifactRef = logInsideRepo
    ? path.relative(resolvedRepo, logPath).replace(/\\/g, '/')
    : logPath;

  const featureIds = Array.isArray(featureMap?.features)
    ? featureMap.features.map((f) => f.id).filter(Boolean)
    : [];
  const properties = featureIds.length > 0 ? featureIds : ['real-product-path'];

  const commandStr = `node ${effectiveDriverArg}${negativeControlPath ? ` --negative-control ${negativeControlPath}` : ''}`;
  const expectedStr = absNeg
    ? 'Positive driver exits 0 with PASS and negative control fails (non-zero)'
    : 'Positive driver exits 0 with PASS';
  const observedStr = absNeg
    ? `driver=${driverOutcome.verdict} (exit ${driverOutcome.status}), negative_control_caught=${negativeControlCaught}`
    : `driver=${driverOutcome.verdict} (exit ${driverOutcome.status})`;

  const receipt = createReceipt({
    contractId: contract?.id || 'ad-hoc-verify',
    contractRevision: contract?.revision || 1,
    artifactKind,
    artifactIdentity,
    repoDir: resolvedRepo,
    verifierId: path.basename(absDriver),
    verifierPath: absDriver,
    scenario: scenario || (absNeg ? 'positive-and-negative-control' : 'driver-verification'),
    properties,
    environment: `${process.platform} node ${process.version}`,
    command: commandStr,
    exitStatus: overallExitCode,
    expected: expectedStr,
    observed: observedStr,
    artifacts: [artifactRef],
    verdict: overallVerdict,
    actor: actor || 'verifier-runner',
  });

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
    driver: effectiveDriverArg,
    driver_exit_status: driverOutcome.status,
    negative_control: negativeControlPath || null,
    negative_control_caught: negativeControlCaught,
    receipt,
    receipt_valid: receiptValidation.valid,
    receipt_path: resolvedOutPath,
    log_path: logPath,
    feature_map: featureMap || null,
  };
}
