import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  DEFAULT_BISECT_CMD,
  computeMaxBisectRuns,
  diffRepoSnapshots,
  discoverTestFiles,
  makeErrorResult,
  normalizeFileKey,
  resolveBisectCommand,
  resolveCandidateList,
  resolveResetCommand,
  snapshotRepoTree,
  toRunnerPath,
} from './bisect-helpers.mjs';

export {
  DEFAULT_BISECT_CMD,
  computeMaxBisectRuns,
  discoverTestFiles,
  resolveBisectCommand,
  resolveResetCommand,
};

const DEFAULT_TIMEOUT_MS = 60_000;

export function bisectPolluter({
  target,
  candidates,
  dir,
  cmd = DEFAULT_BISECT_CMD,
  resetCmd = null,
  repoDir = process.cwd(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  dryRun = false,
  env = process.env,
} = {}) {
  const resolvedRepo = path.resolve(repoDir || process.cwd());
  if (!fs.existsSync(resolvedRepo) || !fs.statSync(resolvedRepo).isDirectory()) {
    return makeErrorResult(`Repository directory does not exist: ${repoDir}`, {
      code: 'E06_INVALID_ARGS',
    });
  }

  if (typeof target !== 'string' || !target.trim()) {
    return makeErrorResult('bisect-polluter requires --target <testFile>', {
      code: 'E06_INVALID_ARGS',
    });
  }

  const absTarget = path.resolve(resolvedRepo, target.trim());
  if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isFile()) {
    return makeErrorResult(`Target test file does not exist: ${target}`, {
      code: 'E06_INVALID_ARGS',
    });
  }

  const targetKey = normalizeFileKey(absTarget);
  const targetRunnerPath = toRunnerPath(absTarget, resolvedRepo);

  const candRes = resolveCandidateList({ candidates, dir, repoDir: resolvedRepo, targetKey });
  if (!candRes.ok) return candRes;
  const candidateList = candRes.candidates;

  const inv = resolveBisectCommand(cmd, { baseDir: resolvedRepo, env });
  if (!inv.ok) return inv;

  const resetInv = resolveResetCommand(resetCmd, { baseDir: resolvedRepo, env });
  if (!resetInv.ok) return resetInv;

  const theoreticalMaxRuns = computeMaxBisectRuns(candidateList.length);
  const runnerSummary = {
    template: inv.template,
    runtime: inv.runtime,
    command: inv.command,
    base_args: inv.baseArgs,
    ...(resetInv.enabled ? { reset_cmd: resetInv.template } : {}),
  };

  if (dryRun) {
    return {
      ok: true,
      verdict: 'DRY_RUN',
      dry_run: true,
      exitCode: 0,
      target: targetRunnerPath,
      candidates: candidateList,
      candidate_count: candidateList.length,
      planned_max_runs: theoreticalMaxRuns,
      complexity: 'O(log N)',
      runner: runnerSummary,
      runs: [],
    };
  }

  const runs = [];
  const basePayload = () => ({
    target: targetRunnerPath,
    candidates: candidateList,
    candidate_count: candidateList.length,
    runs_executed: runs.length,
    theoretical_max_runs: theoreticalMaxRuns,
    complexity: 'O(log N)',
    runner: runnerSummary,
    runs,
  });

  const runResetHook = (phase) => {
    if (!resetInv.enabled) return { ok: true };
    const proc = spawnSync(resetInv.command, resetInv.args, {
      cwd: resolvedRepo,
      env,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: timeoutMs,
    });
    if (proc.error || proc.status !== 0) {
      const detail = proc.error
        ? proc.error.message
        : String(proc.stderr || proc.stdout || '').trim() || `exit ${proc.status}`;
      return {
        ok: false,
        result: makeErrorResult(`bisect-polluter --reset-cmd failed before/after ${phase}: ${detail}`, {
          code: 'E10_RESET_FAILED',
          reset_cmd: resetInv.template,
          ...basePayload(),
        }),
      };
    }
    return { ok: true };
  };

  const executeBatch = (phase, batchFiles) => {
    const runIndex = runs.length + 1;
    const argv = [...inv.prefixArgs, ...batchFiles, ...inv.suffixArgs];
    const childEnv = {
      ...env,
      SP_BISECT_RUN_ID: String(runIndex),
      SP_BISECT_PHASE: phase,
    };
    delete childEnv.NODE_TEST_CONTEXT;
    const start = Date.now();
    const proc = spawnSync(inv.command, argv, {
      cwd: resolvedRepo,
      env: childEnv,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: timeoutMs,
    });
    const durationMs = Date.now() - start;
    const timedOut = proc.error?.code === 'ETIMEDOUT';
    const spawnFailed = Boolean(proc.error && !timedOut);
    const passed = !proc.error && proc.status === 0;
    const entry = {
      run: runIndex,
      phase,
      files: batchFiles,
      candidate_count: Math.max(0, batchFiles.length - 1),
      passed,
      exit_status: proc.status,
      timed_out: timedOut,
      duration_ms: durationMs,
      ...(spawnFailed ? { error: proc.error.message } : {}),
    };
    runs.push(entry);
    return { entry, spawnFailed, spawnError: spawnFailed ? proc.error.message : null };
  };

  const makeDiskPollutionBlock = (dirtyPaths, detail) => ({
    ok: false,
    verdict: 'BLOCKED',
    status: 'UNSUPPORTED_DISK_POLLUTION',
    code: 'E10_UNSUPPORTED_DISK_POLLUTION',
    exitCode: 2,
    polluter: null,
    polluter_index: -1,
    dirty_paths: dirtyPaths,
    error: detail,
    ...basePayload(),
  });

  const preBaselineReset = runResetHook('baseline');
  if (!preBaselineReset.ok) return preBaselineReset.result;
  const initialSnapshot = snapshotRepoTree(resolvedRepo);

  const baseline = executeBatch('baseline', [targetRunnerPath]);
  if (baseline.spawnFailed) {
    return makeErrorResult(`Failed to spawn test runner: ${baseline.spawnError}`, {
      code: 'E10_SPAWN_FAILED',
      ...basePayload(),
    });
  }
  if (!baseline.entry.passed) {
    return {
      ok: false,
      verdict: 'TARGET_FAILS_ALONE',
      exitCode: 1,
      polluter: null,
      polluter_index: -1,
      error: 'Target test fails in isolation; failure is not caused by preceding candidate pollution.',
      ...basePayload(),
    };
  }

  const preFullReset = runResetHook('full');
  if (!preFullReset.ok) return preFullReset.result;
  const fullRun = executeBatch('full', [...candidateList, targetRunnerPath]);
  if (fullRun.spawnFailed) {
    return makeErrorResult(`Failed to spawn test runner: ${fullRun.spawnError}`, {
      code: 'E10_SPAWN_FAILED',
      ...basePayload(),
    });
  }
  if (fullRun.entry.passed) {
    return {
      ok: false,
      verdict: 'NO_POLLUTION',
      exitCode: 1,
      polluter: null,
      polluter_index: -1,
      error: 'Target test passed after running all candidates; pollution could not be reproduced.',
      ...basePayload(),
    };
  }

  const postFullReset = runResetHook('post-full');
  if (!postFullReset.ok) return postFullReset.result;
  if (candidateList.length > 1) {
    const dirtyAfterFull = diffRepoSnapshots(initialSnapshot, snapshotRepoTree(resolvedRepo));
    if (dirtyAfterFull.length > 0) {
      const cleanCheck = executeBatch('clean-check', [targetRunnerPath]);
      if (cleanCheck.spawnFailed) {
        return makeErrorResult(`Failed to spawn test runner: ${cleanCheck.spawnError}`, {
          code: 'E10_SPAWN_FAILED',
          ...basePayload(),
        });
      }
      if (!cleanCheck.entry.passed) {
        return makeDiskPollutionBlock(
          dirtyAfterFull,
          `Residual disk pollution persisted after full run (${dirtyAfterFull.slice(0, 8).join(', ')}) and caused target to fail in isolation; pass --reset-cmd <cmd> to restore clean state between probes.`,
        );
      }
    }
  }

  let pool = [...candidateList];
  let lastFailedPool = candidateList;

  while (pool.length > 1) {
    const mid = Math.floor(pool.length / 2);
    const left = pool.slice(0, mid);
    const right = pool.slice(mid);
    const preProbeReset = runResetHook('bisect');
    if (!preProbeReset.ok) return preProbeReset.result;
    const probe = executeBatch('bisect', [...left, targetRunnerPath]);
    if (probe.spawnFailed) {
      return makeErrorResult(`Failed to spawn test runner: ${probe.spawnError}`, {
        code: 'E10_SPAWN_FAILED',
        ...basePayload(),
      });
    }
    if (!probe.entry.passed) {
      const postProbeReset = runResetHook('post-bisect');
      if (!postProbeReset.ok) return postProbeReset.result;
      if (left.length > 1) {
        const dirtyAfterProbe = diffRepoSnapshots(initialSnapshot, snapshotRepoTree(resolvedRepo));
        if (dirtyAfterProbe.length > 0) {
          const cleanCheck = executeBatch('clean-check', [targetRunnerPath]);
          if (cleanCheck.spawnFailed) {
            return makeErrorResult(`Failed to spawn test runner: ${cleanCheck.spawnError}`, {
              code: 'E10_SPAWN_FAILED',
              ...basePayload(),
            });
          }
          if (!cleanCheck.entry.passed) {
            return makeDiskPollutionBlock(
              dirtyAfterProbe,
              `Residual disk pollution persisted after bisect probe (${dirtyAfterProbe.slice(0, 8).join(', ')}) and caused target to fail in isolation; pass --reset-cmd <cmd> to restore clean state between probes.`,
            );
          }
        }
      }
      pool = left;
      lastFailedPool = left;
    } else {
      pool = right;
    }
  }

  const suspect = pool[0];
  const alreadyConfirmed = lastFailedPool.length === 1 && lastFailedPool[0] === suspect;

  if (!alreadyConfirmed) {
    const preConfirmReset = runResetHook('confirm');
    if (!preConfirmReset.ok) return preConfirmReset.result;
    const confirm = executeBatch('confirm', [suspect, targetRunnerPath]);
    if (confirm.spawnFailed) {
      return makeErrorResult(`Failed to spawn test runner: ${confirm.spawnError}`, {
        code: 'E10_SPAWN_FAILED',
        ...basePayload(),
      });
    }
    if (confirm.entry.passed) {
      return {
        ok: false,
        verdict: 'INCONCLUSIVE',
        exitCode: 1,
        polluter: null,
        polluter_index: -1,
        suspect,
        error: `Full suite failed, but isolated suspect "${suspect}" did not fail target (multi-polluter interaction or flake).`,
        ...basePayload(),
      };
    }
    const postConfirmReset = runResetHook('cleanup');
    if (!postConfirmReset.ok) return postConfirmReset.result;
  } else if (candidateList.length > 1) {
    const preRecheckReset = runResetHook('recheck-alone');
    if (!preRecheckReset.ok) return preRecheckReset.result;
    const recheck = executeBatch('clean-check', [targetRunnerPath]);
    if (recheck.spawnFailed) {
      return makeErrorResult(`Failed to spawn test runner: ${recheck.spawnError}`, {
        code: 'E10_SPAWN_FAILED',
        ...basePayload(),
      });
    }
    if (!recheck.entry.passed) {
      const dirtyFinal = diffRepoSnapshots(initialSnapshot, snapshotRepoTree(resolvedRepo));
      return makeDiskPollutionBlock(
        dirtyFinal,
        `Residual state pollution persisted across probes and caused target to fail in isolation after suspect "${suspect}"; pass --reset-cmd <cmd> to restore clean state between probes.`,
      );
    }
  }

  return {
    ok: true,
    verdict: 'FOUND',
    exitCode: 0,
    polluter: suspect,
    polluter_index: candidateList.indexOf(suspect),
    ...basePayload(),
  };
}
