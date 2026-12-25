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
  writeLogAndPrepareArtifacts,
} from './finalize.mjs';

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

export function runVerifier(options = {}) {
  const prep = prepareVerifierExecution(options);
  if (prep.earlyReturn) return prep.earlyReturn;
  const { ctx } = prep;

  // Phase 1: Doctor preflight (environment/port/DB/service check -> BLOCKED exit 2 on failure)
  if (ctx.absDoctor) {
    const docInv = resolveRuntimeInvocation(ctx.absDoctor);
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
      cwd: ctx.execCwd,
      env: ctx.childEnv,
      encoding: 'utf8',
      shell: false,
      timeout: ctx.timeoutMs,
    });
    const docFail = formatDoctorFailure(ctx, docProc);
    if (docFail) return docFail;
  }

  // Phase 2: Execute positive driver deterministically (shell: false)
  const driverProc = spawnSync(ctx.posInv.command, ctx.posInv.args, {
    cwd: ctx.execCwd,
    env: ctx.childEnv,
    encoding: 'utf8',
    shell: false,
    timeout: ctx.timeoutMs,
  });
  const driverOutcome = interpretChildResult(driverProc);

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
  const prep = prepareVerifierExecution(options);
  if (prep.earlyReturn) return prep.earlyReturn;
  const { ctx } = prep;

  // Phase 1: Doctor preflight (non-blocking)
  if (ctx.absDoctor) {
    const docInv = resolveRuntimeInvocation(ctx.absDoctor);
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
    const docProc = await spawnAsync(docInv.command, docInv.args, {
      cwd: ctx.execCwd,
      env: ctx.childEnv,
      timeout: ctx.timeoutMs,
    });
    const docFail = formatDoctorFailure(ctx, docProc);
    if (docFail) return docFail;
  }

  // Phase 2: Execute positive driver deterministically without blocking the event loop
  const driverProc = await spawnAsync(ctx.posInv.command, ctx.posInv.args, {
    cwd: ctx.execCwd,
    env: ctx.childEnv,
    timeout: ctx.timeoutMs,
  });
  const driverOutcome = interpretChildResult(driverProc);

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
