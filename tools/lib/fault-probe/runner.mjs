import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  isExemptStatePath,
  parseUnifiedDiff,
  readGitFileAtRef,
  resolveGitWorktreeRoot,
  verifyGitRef,
} from '../diff-core.mjs';
import { buildProbeEnv, isCrashOutput, resolveProbeInvocation, runNegativeControlProbe } from './runtime.mjs';
import { mutateProductContent } from './mutator.mjs';
import { isProbeTestSupportFile, prepareProbeWorkspace, resolveDriverTarget } from './workspace.mjs';

function runBaselineCheck({ driverSpec, probeDriver = null, baseDir, effectiveMode, timeoutMs }) {
  const env = buildProbeEnv();
  const inv = resolveProbeInvocation({ driverSpec, probeDriver, baseDir, env });
  if (!inv.ok) {
    return {
      ok: false,
      result: {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E10_RUNTIME_UNAVAILABLE',
        runtime: inv.runtime,
        error: inv.error,
      },
    };
  }
  const proc = spawnSync(inv.command, inv.args, {
    cwd: baseDir,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: timeoutMs,
  });
  if (proc.error) {
    return {
      ok: false,
      result: {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E10_SPAWN_ERROR',
        error: proc.error.message,
      },
    };
  }
  if (proc.status !== 0) {
    return {
      ok: false,
      result: {
        ok: false,
        verdict: 'FAIL',
        exitCode: 1,
        mode: effectiveMode,
        code: 'HEAD_VERIFIER_FAILED',
        error: `Positive verifier failed on current HEAD (exit ${proc.status}) before fault probing`,
        stdout: String(proc.stdout || '').trim(),
        stderr: String(proc.stderr || '').trim(),
      },
    };
  }
  return { ok: true, inv };
}

function runBaseRedProbe({
  gitRoot,
  base,
  productFiles,
  tmpWorkspace,
  tmpCwd,
  probeDriver,
  driverSpec,
  timeoutMs,
}) {
  for (const pf of productFiles) {
    const targetAbs = path.join(tmpWorkspace, pf.file);
    if (pf.status === 'added') {
      fs.rmSync(targetAbs, { force: true });
    } else {
      const oldRel = pf.oldFile || pf.renameFrom || pf.file;
      if (oldRel !== pf.file) {
        fs.rmSync(targetAbs, { force: true });
      }
      const restoreAbs = path.join(tmpWorkspace, oldRel);
      const oldContent = readGitFileAtRef(gitRoot, base, oldRel);
      if (oldContent !== null) {
        fs.mkdirSync(path.dirname(restoreAbs), { recursive: true });
        fs.writeFileSync(restoreAbs, oldContent, 'utf8');
      }
    }
  }

  const env = buildProbeEnv();
  const baseInv = resolveProbeInvocation({ driverSpec, probeDriver, baseDir: tmpCwd, env });
  if (!baseInv.ok) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      mode: 'base-red',
      code: 'E10_RUNTIME_UNAVAILABLE',
      runtime: baseInv.runtime,
      error: baseInv.error,
    };
  }
  const baseProc = spawnSync(baseInv.command, baseInv.args, {
    cwd: tmpCwd,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: timeoutMs,
  });
  const combined = `${baseProc.stdout || ''}\n${baseProc.stderr || ''}`;

  if (baseProc.status === 0) {
    return {
      ok: false,
      verdict: 'FAIL',
      exitCode: 1,
      mode: 'base-red',
      code: 'E05_TAUTOLOGICAL_VERIFIER',
      red_on_base: false,
      error: `Verifier exited 0 on unfixed base (${base}) — test does not falsify the bug`,
    };
  }

  if (isCrashOutput(combined)) {
    return {
      ok: false,
      verdict: 'FAIL',
      exitCode: 1,
      mode: 'base-red',
      code: 'E05_INVALID_RED_CRASH',
      red_on_base: false,
      crash_rejected: true,
      error: 'Verifier failed on base due to syntax/import/reference crash rather than behavioral assertion',
      observed: combined.trim().slice(0, 500),
    };
  }

  return {
    ok: true,
    verdict: 'PASS',
    exitCode: 0,
    mode: 'base-red',
    runtime: baseInv.runtime,
    red_on_base: true,
    crash_rejected: false,
    base_exit_status: baseProc.status,
    probed_files: productFiles.map((f) => f.file),
  };
}

function runHunkRevertProbe({
  gitRoot,
  base,
  productFiles,
  tmpWorkspace,
  tmpCwd,
  probeDriver,
  driverSpec,
  headRuntime,
  timeoutMs,
}) {
  const isAuthSurface = productFiles.some((f) => /(?:auth|acl|perm|role|tenant|guard|admin)/i.test(f.file));
  let probesAttempted = 0;
  let probesCaught = 0;
  let probesCrashed = 0;
  let lastCrashOutput = '';
  let denyProbesAttempted = 0;
  let denyProbesCaught = 0;

  for (const pf of productFiles) {
    const targetAbs = path.join(tmpWorkspace, pf.file);
    if (!fs.existsSync(targetAbs) || !fs.statSync(targetAbs).isFile()) continue;
    const originalText = fs.readFileSync(targetAbs, 'utf8');
    const fileIsAuth = /(?:auth|acl|perm|role|tenant|guard|admin)/i.test(pf.file);

    const candidates = [];
    for (const mut of mutateProductContent(originalText, pf.file, pf.hunks)) {
      candidates.push({ kind: `line-${mut.line}-mutation`, tag: mut.tag, content: mut.mutatedContent });
    }
    if (candidates.length === 0 && pf.status === 'modified') {
      const baseText = readGitFileAtRef(gitRoot, base, pf.oldFile || pf.file);
      if (baseText !== null && baseText !== originalText) {
        candidates.push({ kind: 'base-revert', tag: 'base-revert', content: baseText });
      }
    }

    for (const cand of candidates) {
      fs.writeFileSync(targetAbs, cand.content, 'utf8');
      const env = buildProbeEnv();
      const inv = resolveProbeInvocation({ driverSpec, probeDriver, baseDir: tmpCwd, env });
      if (!inv.ok) {
        fs.writeFileSync(targetAbs, originalText, 'utf8');
        return {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          mode: 'hunk-revert',
          code: 'E10_RUNTIME_UNAVAILABLE',
          runtime: inv.runtime,
          error: inv.error,
        };
      }
      const proc = spawnSync(inv.command, inv.args, {
        cwd: tmpCwd,
        env,
        encoding: 'utf8',
        shell: false,
        timeout: timeoutMs,
      });
      fs.writeFileSync(targetAbs, originalText, 'utf8');

      const out = `${proc.stdout || ''}\n${proc.stderr || ''}`;
      const crashed = proc.status !== 0 && isCrashOutput(out);
      if (cand.kind === 'base-revert' && crashed) {
        continue;
      }
      probesAttempted++;
      if (crashed) {
        probesCrashed++;
        lastCrashOutput = out.trim().slice(0, 500);
      }
      const caught = proc.status !== 0 && !crashed;
      if (fileIsAuth && cand.tag === 'deny-neutralize') {
        denyProbesAttempted++;
        if (caught) denyProbesCaught++;
      }
      if (caught) {
        probesCaught++;
        if (!fileIsAuth || denyProbesCaught > 0) break;
      }
    }
  }

  if (isAuthSurface && denyProbesAttempted > 0 && denyProbesCaught === 0) {
    return {
      ok: false,
      verdict: 'FAIL',
      exitCode: 1,
      mode: 'hunk-revert',
      code: 'E20_UNPROVEN_GUARD',
      fault_caught: false,
      probes_attempted: probesAttempted,
      probes_caught: probesCaught,
      error: 'Auth deny-guard neutralization stayed green (exit 0) — verifier never exercises unauthorized denial (E20)',
    };
  }

  if (probesAttempted > 0 && probesCaught === 0 && probesCrashed === probesAttempted) {
    return {
      ok: false,
      verdict: 'FAIL',
      exitCode: 1,
      mode: 'hunk-revert',
      code: 'E05_INVALID_RED_CRASH',
      fault_caught: false,
      crash_rejected: true,
      probes_attempted: probesAttempted,
      probes_caught: 0,
      error: 'All fault-probe mutations crashed with compile/syntax/import error instead of behavioral assertion failure',
      observed: lastCrashOutput,
    };
  }

  if (probesAttempted === 0 || probesCaught === 0) {
    const failCode = isAuthSurface ? 'E20_UNPROVEN_GUARD' : 'E05_TAUTOLOGICAL_VERIFIER';
    return {
      ok: false,
      verdict: 'FAIL',
      exitCode: 1,
      mode: 'hunk-revert',
      code: failCode,
      fault_caught: false,
      probes_attempted: probesAttempted,
      probes_caught: probesCaught,
      error: `Verifier stayed green (exit 0) across ${probesAttempted} product fault/hunk-revert probe(s)`,
    };
  }

  return {
    ok: true,
    verdict: 'PASS',
    exitCode: 0,
    mode: 'hunk-revert',
    runtime: headRuntime,
    fault_caught: true,
    probes_attempted: probesAttempted,
    probes_caught: probesCaught,
    probed_files: productFiles.map((f) => f.file),
  };
}

export function runFaultProbe({
  repoDir = null,
  driverPath = null,
  runtime = null,
  mode = 'auto',
  route = null,
  base = null,
  negativeControlPath = null,
  unauthorizedProbe = false,
  contract = null,
  timeoutMs = 30000,
} = {}) {
  const resolvedRepo = path.resolve(repoDir || process.cwd());
  if (!fs.existsSync(resolvedRepo) || !fs.statSync(resolvedRepo).isDirectory()) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'REPO_NOT_FOUND',
      error: `Repository directory does not exist: ${repoDir || resolvedRepo}`,
    };
  }

  const effectiveDriver =
    (typeof driverPath === 'string' && driverPath.trim()) ||
    (typeof contract?.verification === 'object' && contract.verification?.driver) ||
    null;

  if (!effectiveDriver) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'DRIVER_MISSING',
      error: 'fault-probe requires --driver <path> (or contract.verification.driver)',
    };
  }

  const driverSpec = resolveDriverTarget(resolvedRepo, effectiveDriver, runtime);
  if (driverSpec.kind === 'blocked') {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: driverSpec.code || 'E15_SHELL_VERIFIER_FORBIDDEN',
      error: driverSpec.error,
    };
  }
  if (driverSpec.kind === 'script' && (!fs.existsSync(driverSpec.absDriver) || !fs.statSync(driverSpec.absDriver).isFile())) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'DRIVER_NOT_FOUND',
      error: `Driver file not found: ${effectiveDriver}`,
    };
  }

  const contractBaseSha =
    typeof contract?.base_sha === 'string' && contract.base_sha.trim()
      ? contract.base_sha.trim()
      : null;
  const effectiveBase =
    (!base || base === 'HEAD~1') && contractBaseSha
      ? contractBaseSha
      : (base || 'HEAD~1');
  const effectiveRoute =
    (typeof route === 'string' && route.trim()) ||
    (typeof contract?.route === 'string' && contract.route.trim()) ||
    null;

  let effectiveMode = mode;
  if (!effectiveMode || effectiveMode === 'auto') {
    if (negativeControlPath || unauthorizedProbe) effectiveMode = 'negative-control';
    else if (effectiveRoute === 'bug-fix') effectiveMode = 'base-red';
    else effectiveMode = 'hunk-revert';
  }

  if (!new Set(['base-red', 'negative-control', 'hunk-revert']).has(effectiveMode)) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'INVALID_MODE',
      error: `Invalid --mode "${effectiveMode}": expected base-red|negative-control|hunk-revert|auto`,
    };
  }

  let headRuntime = null;
  if (driverSpec.kind === 'script' || effectiveMode === 'negative-control') {
    const baseline = runBaselineCheck({ driverSpec, baseDir: resolvedRepo, effectiveMode, timeoutMs });
    if (!baseline.ok) return baseline.result;
    headRuntime = baseline.inv.runtime;
  } else {
    const preCheck = resolveProbeInvocation({ driverSpec, baseDir: resolvedRepo, env: buildProbeEnv() });
    if (!preCheck.ok) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E10_RUNTIME_UNAVAILABLE',
        runtime: preCheck.runtime,
        error: preCheck.error,
      };
    }
    headRuntime = preCheck.runtime;
  }

  if (effectiveMode === 'negative-control') {
    return runNegativeControlProbe({
      resolvedRepo,
      driverSpec,
      negativeControlPath,
      unauthorizedProbe,
      timeoutMs,
    });
  }

  // Modes requiring git history: base-red & hunk-revert
  const gitRoot = resolveGitWorktreeRoot(resolvedRepo);
  if (!gitRoot) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      mode: effectiveMode,
      code: 'NOT_A_GIT_REPO',
      error: `${effectiveMode} requires a git repository with base commit "${effectiveBase}"`,
    };
  }
  const baseCheck = verifyGitRef(gitRoot, effectiveBase);
  if (!baseCheck.ok) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      mode: effectiveMode,
      code: 'INVALID_BASE_REF',
      error: baseCheck.error,
    };
  }

  let diffText = '';
  try {
    diffText = execFileSync('git', ['-C', gitRoot, '-c', 'core.quotePath=false', 'diff', '--find-renames', effectiveBase, 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
    });
    if (!diffText.trim()) {
      diffText = execFileSync('git', ['-C', gitRoot, '-c', 'core.quotePath=false', 'diff', '--find-renames', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10000,
      });
    }
  } catch (err) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      mode: effectiveMode,
      code: 'GIT_DIFF_FAILED',
      error: err.message,
    };
  }

  const parsedDiff = parseUnifiedDiff(diffText);
  const productFiles = parsedDiff.filter(
    (f) => !isProbeTestSupportFile(f.file) && !isExemptStatePath(f.file, contract || {}),
  );

  if (productFiles.length === 0) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      mode: effectiveMode,
      code: 'NO_PRODUCT_DIFF',
      error: `No changed non-test product files found between ${effectiveBase} and HEAD`,
    };
  }

  const { tmpWorkspace, tmpCwd, probeDriver } = prepareProbeWorkspace(gitRoot, resolvedRepo, driverSpec.absDriver);
  try {
    if (driverSpec.kind === 'polyglot') {
      const isoBaseline = runBaselineCheck({ driverSpec, probeDriver, baseDir: tmpCwd, effectiveMode, timeoutMs });
      if (!isoBaseline.ok) return isoBaseline.result;
      headRuntime = isoBaseline.inv.runtime;
    }
    if (effectiveMode === 'base-red') {
      return runBaseRedProbe({
        gitRoot,
        base: effectiveBase,
        productFiles,
        tmpWorkspace,
        tmpCwd,
        probeDriver,
        driverSpec,
        timeoutMs,
      });
    }
    return runHunkRevertProbe({
      gitRoot,
      base: effectiveBase,
      productFiles,
      tmpWorkspace,
      tmpCwd,
      probeDriver,
      driverSpec,
      headRuntime,
      timeoutMs,
    });
  } finally {
    fs.rmSync(tmpWorkspace, { recursive: true, force: true });
  }
}
