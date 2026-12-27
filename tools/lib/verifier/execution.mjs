import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { resolveRuntimeInvocation } from '../fault-probe.mjs';
import { readableControl } from './out-path.mjs';
import { prepareVerifierExecution } from './prepare.mjs';
import {
  evaluateNegativeControlResult,
  finalizeVerifierExecution,
  formatDoctorFailure,
  interpretChildResult,
  persistBlockedReceipt,
  writeLogAndPrepareArtifacts,
} from './finalize.mjs';

function persistDoctorBlock(ctx, error) {
  if (!ctx.outPath) return null;
  return persistBlockedReceipt({
    outPath: ctx.outPath,
    resolvedRepo: ctx.resolvedRepo,
    contract: ctx.contract,
    contractPath: ctx.contractPath,
    hasVerifySpec: ctx.hasVerifySpec,
    effectiveDriverArg: ctx.effectiveDriverArg,
    preArgs: ctx.preArgs,
    baseExtraArgs: ctx.baseExtraArgs,
    absDriver: ctx.absDriver,
    runtime: ctx.posInv.runtime,
    featureIds: ctx.featureIds,
    actor: ctx.actor,
    scenario: ctx.scenario,
    surfaceId: ctx.surfaceId,
    phase: 'doctor',
    code: 'E10_DOCTOR_BLOCKED',
    error,
  });
}

function buildDoctorBlockResponse(ctx, detail, docFail = null) {
  if (ctx.doctorUndeclared) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      phase: 'doctor',
      code: 'E33_UNDECLARED_DOCTOR',
      driver: ctx.effectiveDriverArg,
      doctor: ctx.doctorPath,
      ...(docFail?.doctor_exit_status !== undefined ? { doctor_exit_status: docFail.doctor_exit_status } : {}),
      error: `E33_UNDECLARED_DOCTOR: Undeclared --doctor "${ctx.doctorPath}" failed and cannot produce a BLOCKED receipt for active contract "${ctx.contract?.id || 'current'}" (${detail})`,
      receipt_path: null,
    };
  }
  if (docFail) return { ...docFail, ...(persistDoctorBlock(ctx, docFail.error) || {}) };
  return {
    ok: false,
    verdict: 'BLOCKED',
    exitCode: 2,
    phase: 'doctor',
    code: 'E10_DOCTOR_BLOCKED',
    error: detail,
    ...(persistDoctorBlock(ctx, detail) || {}),
  };
}

export function spawnAsync(command, args, { cwd, env, timeout = 30000 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let timer = null;
    let killTimer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
    } catch (error) {
      finish({ status: null, signal: null, stdout: '', stderr: '', error });
      return;
    }

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
    }

    if (Number.isFinite(timeout) && timeout > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 250);
        killTimer.unref?.();
      }, timeout);
      timer.unref?.();
    }

    child.on('error', (error) => {
      finish({ status: null, signal: null, stdout, stderr, error });
    });

    child.on('close', (code, signal) => {
      const error = timedOut
        ? Object.assign(new Error(`spawn ${command} ETIMEDOUT`), { code: 'ETIMEDOUT' })
        : null;
      finish({ status: code, signal: signal || null, stdout, stderr, error });
    });
  });
}

function normalizeVerifierOptions(options) {
  if (
    options &&
    typeof options.outPath === 'string' &&
    options.outPath.trim() &&
    typeof options.repoDir === 'string' &&
    options.repoDir.trim() &&
    !path.isAbsolute(options.outPath.trim())
  ) {
    return { ...options, outPath: path.resolve(options.repoDir, options.outPath.trim()) };
  }
  return options;
}

export function runVerifier(options = {}) {
  const prep = prepareVerifierExecution(normalizeVerifierOptions(options));
  if (prep.earlyReturn) return prep.earlyReturn;
  const { ctx } = prep;

  // Phase 1: Doctor preflight (environment/port/DB/service check -> BLOCKED exit 2 on failure)
  if (ctx.absDoctor) {
    const docInv = resolveRuntimeInvocation(ctx.absDoctor);
    if (!docInv.ok) return buildDoctorBlockResponse(ctx, docInv.error);
    const docProc = spawnSync(docInv.command, docInv.args, {
      cwd: ctx.execCwd,
      env: ctx.childEnv,
      encoding: 'utf8',
      shell: false,
      timeout: ctx.timeoutMs,
    });
    const docFail = formatDoctorFailure(ctx, docProc);
    if (docFail) return buildDoctorBlockResponse(ctx, docFail.error, docFail);
  }

  // Phase 2: Execute positive driver deterministically (shell: false)
  const driverStartMs = performance.now();
  const driverProc = spawnSync(ctx.posInv.command, ctx.posInv.args, {
    cwd: ctx.execCwd,
    env: ctx.childEnv,
    encoding: 'utf8',
    shell: false,
    timeout: ctx.timeoutMs,
  });
  const driverDurationMs = Math.max(1, Math.round(performance.now() - driverStartMs));
  const driverOutcome = { ...interpretChildResult(driverProc), durationMs: driverDurationMs };

  // Phase 3: Negative control calibration (Mode A — driver must catch negative control itself)
  let negRun = null;
  if (ctx.absNeg) {
    const controlArg = ctx.posInv.runtime === 'node' && /\.[cm]?js$/i.test(ctx.absNeg)
      ? pathToFileURL(ctx.absNeg).href : ctx.absNeg;
    negRun = readableControl(ctx.absNeg, ctx.resolvedRepo) === ctx.absNeg
      ? spawnSync(ctx.posInv.command, [...ctx.posInv.args, controlArg], {
          cwd: ctx.execCwd,
          env: { ...ctx.childEnv, SP_NEGATIVE_CONTROL_PATH: ctx.absNeg },
          encoding: 'utf8',
          shell: false,
          timeout: ctx.timeoutMs,
        })
      : { error: new Error('Negative control became unavailable') };
  }
  const negState = evaluateNegativeControlResult(ctx, driverOutcome, negRun);
  const logState = writeLogAndPrepareArtifacts(ctx, driverProc, driverOutcome, negState);

  // Phase 4: Optional Cleanup hook
  let cleanupExitStatus = null;
  if (ctx.absCleanup) {
    const cleanInv = resolveRuntimeInvocation(ctx.absCleanup);
    if (cleanInv.ok) {
      const cleanProc = spawnSync(cleanInv.command, cleanInv.args, {
        cwd: ctx.execCwd,
        env: { ...ctx.childEnv, SP_VERIFY_LOG_PATH: logState.logPath },
        encoding: 'utf8',
        shell: false,
        timeout: ctx.timeoutMs,
      });
      cleanupExitStatus = cleanProc.status ?? 1;
    }
  }

  return finalizeVerifierExecution(ctx, driverOutcome, logState, cleanupExitStatus);
}

export async function runVerifierAsync(options = {}) {
  const prep = prepareVerifierExecution(normalizeVerifierOptions(options));
  if (prep.earlyReturn) return prep.earlyReturn;
  const { ctx } = prep;

  // Phase 1: Doctor preflight (non-blocking)
  if (ctx.absDoctor) {
    const docInv = resolveRuntimeInvocation(ctx.absDoctor);
    if (!docInv.ok) return buildDoctorBlockResponse(ctx, docInv.error);
    const docProc = await spawnAsync(docInv.command, docInv.args, {
      cwd: ctx.execCwd,
      env: ctx.childEnv,
      timeout: ctx.timeoutMs,
    });
    const docFail = formatDoctorFailure(ctx, docProc);
    if (docFail) return buildDoctorBlockResponse(ctx, docFail.error, docFail);
  }

  // Phase 2: Execute positive driver deterministically without blocking the event loop
  const driverStartMs = performance.now();
  const driverProc = await spawnAsync(ctx.posInv.command, ctx.posInv.args, {
    cwd: ctx.execCwd,
    env: ctx.childEnv,
    timeout: ctx.timeoutMs,
  });
  const driverDurationMs = Math.max(1, Math.round(performance.now() - driverStartMs));
  const driverOutcome = { ...interpretChildResult(driverProc), durationMs: driverDurationMs };

  // Phase 3: Negative control calibration (non-blocking)
  let negRun = null;
  if (ctx.absNeg) {
    const controlArg = ctx.posInv.runtime === 'node' && /\.[cm]?js$/i.test(ctx.absNeg)
      ? pathToFileURL(ctx.absNeg).href : ctx.absNeg;
    negRun = readableControl(ctx.absNeg, ctx.resolvedRepo) === ctx.absNeg
      ? await spawnAsync(ctx.posInv.command, [...ctx.posInv.args, controlArg], {
          cwd: ctx.execCwd,
          env: { ...ctx.childEnv, SP_NEGATIVE_CONTROL_PATH: ctx.absNeg },
          timeout: ctx.timeoutMs,
        })
      : { error: new Error('Negative control became unavailable') };
  }
  const negState = evaluateNegativeControlResult(ctx, driverOutcome, negRun);
  const logState = writeLogAndPrepareArtifacts(ctx, driverProc, driverOutcome, negState);

  // Phase 4: Optional Cleanup hook (non-blocking)
  let cleanupExitStatus = null;
  if (ctx.absCleanup) {
    const cleanInv = resolveRuntimeInvocation(ctx.absCleanup);
    if (cleanInv.ok) {
      const cleanProc = await spawnAsync(cleanInv.command, cleanInv.args, {
        cwd: ctx.execCwd,
        env: { ...ctx.childEnv, SP_VERIFY_LOG_PATH: logState.logPath },
        timeout: ctx.timeoutMs,
      });
      cleanupExitStatus = cleanProc.status ?? 1;
    }
  }

  return finalizeVerifierExecution(ctx, driverOutcome, logState, cleanupExitStatus);
}
