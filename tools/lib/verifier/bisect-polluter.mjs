import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  SHELL_META_RE,
  parseSafeCommandForm,
  posixDriverPath,
  resolvePolyglotInvocation,
} from './command-form.mjs';

export const DEFAULT_BISECT_CMD = 'node --test';
const DEFAULT_TIMEOUT_MS = 60_000;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.stackpowers']);
const TEST_FILE_RE =
  /\.(?:test|spec)\.[cm]?[jt]sx?$|^test(?:[-_.].+)?\.[cm]?[jt]sx?$|^test_.+\.py$|_test\.(?:py|go)$/i;

function normalizeFileKey(absPath) {
  let canonical = path.resolve(absPath);
  try {
    canonical = fs.realpathSync.native(canonical);
  } catch {
    // Keep resolved path when file does not exist yet
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function toRunnerPath(absPath, repoDir) {
  const rel = path.relative(repoDir, absPath);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return posixDriverPath(rel);
  }
  return absPath;
}

function makeErrorResult(error, extra = {}) {
  return {
    ok: false,
    verdict: 'BLOCKED',
    exitCode: 2,
    error,
    ...extra,
  };
}

export function discoverTestFiles(dirPath, { repoDir, excludeKey = null } = {}) {
  const found = [];
  const walk = (cur) => {
    const entries = fs
      .readdirSync(cur, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && TEST_FILE_RE.test(ent.name)) {
        if (excludeKey && normalizeFileKey(full) === excludeKey) continue;
        found.push(toRunnerPath(full, repoDir));
      }
    }
  };
  walk(dirPath);
  return found.sort((a, b) => a.localeCompare(b));
}

function hasNodeConcurrencyFlag(args) {
  return args.some((tok) => tok === '--test-concurrency' || tok.startsWith('--test-concurrency='));
}

export function resolveBisectCommand(cmdTemplate = DEFAULT_BISECT_CMD, { baseDir = process.cwd(), env = process.env } = {}) {
  const raw = typeof cmdTemplate === 'string' && cmdTemplate.trim() ? cmdTemplate.trim() : DEFAULT_BISECT_CMD;
  if (SHELL_META_RE.test(raw)) {
    return makeErrorResult(`bisect-polluter --cmd contains forbidden shell metacharacters: "${raw}"`, {
      code: 'E15_SHELL_VERIFIER_FORBIDDEN',
    });
  }

  const tokens = raw.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return makeErrorResult('bisect-polluter --cmd must not be empty', { code: 'E06_INVALID_ARGS' });
  }

  let placeholderIndex = -1;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === '{files}') {
      if (placeholderIndex !== -1) {
        return makeErrorResult('bisect-polluter --cmd may contain at most one {files} placeholder', {
          code: 'E06_INVALID_ARGS',
        });
      }
      if (i === 0) {
        return makeErrorResult('bisect-polluter --cmd cannot start with {files}', {
          code: 'E06_INVALID_ARGS',
        });
      }
      placeholderIndex = i;
    } else if (/[{}]/.test(tok)) {
      return makeErrorResult(`bisect-polluter --cmd has unsupported placeholder token "${tok}"; use {files}`, {
        code: 'E06_INVALID_ARGS',
      });
    }
  }

  const baseTokens = placeholderIndex === -1 ? tokens : tokens.filter((_, idx) => idx !== placeholderIndex);
  const parsed = parseSafeCommandForm(baseTokens);
  if (parsed?.blocked) {
    return makeErrorResult(parsed.error, { code: parsed.code || 'E15_SHELL_VERIFIER_FORBIDDEN' });
  }
  if (!parsed) {
    return makeErrorResult(
      `Unsupported bisect-polluter --cmd "${raw}" (expected node --test, node <runner.mjs>, pytest, vitest, jest, bun test, deno test, go test, or cargo test)`,
      { code: 'E15_SHELL_VERIFIER_FORBIDDEN' },
    );
  }

  const rawArgInsert = placeholderIndex === -1 ? baseTokens.length - 1 : placeholderIndex - 1;
  if (parsed.kind === 'node-script') {
    const baseArgs = [...parsed.preArgs, parsed.script, ...parsed.args];
    const insertAt = Math.min(Math.max(rawArgInsert, 0), baseArgs.length);
    return {
      ok: true,
      template: raw,
      runtime: 'node',
      command: process.execPath,
      prefixArgs: baseArgs.slice(0, insertAt),
      suffixArgs: baseArgs.slice(insertAt),
      baseArgs,
    };
  }

  const inv = resolvePolyglotInvocation(parsed, { baseDir, env });
  if (!inv.ok) {
    return makeErrorResult(inv.error, { code: 'E10_RUNTIME_UNAVAILABLE' });
  }

  const extraPrefixCount = Math.max(0, inv.args.length - parsed.args.length);
  const resolvedArgs = [...inv.args];
  let insertAt = Math.min(extraPrefixCount + rawArgInsert, resolvedArgs.length);

  // Enforce sequential order for `node --test` unless caller already pinned concurrency.
  if (parsed.bin === 'node' && resolvedArgs.includes('--test') && !hasNodeConcurrencyFlag(resolvedArgs)) {
    const testFlagIdx = resolvedArgs.indexOf('--test');
    resolvedArgs.splice(testFlagIdx + 1, 0, '--test-concurrency=1');
    if (insertAt > testFlagIdx) insertAt += 1;
  }

  return {
    ok: true,
    template: raw,
    runtime: inv.runtime,
    command: inv.command,
    prefixArgs: resolvedArgs.slice(0, insertAt),
    suffixArgs: resolvedArgs.slice(insertAt),
    baseArgs: resolvedArgs,
  };
}

function resolveCandidateList({ candidates, dir, repoDir, targetKey }) {
  const hasCandidates = candidates !== undefined && candidates !== null && candidates !== '';
  const hasDir = typeof dir === 'string' && dir.trim().length > 0;
  if (!hasCandidates && !hasDir) {
    return makeErrorResult('bisect-polluter requires either --candidates <csv> or --dir <dir>', {
      code: 'E06_INVALID_ARGS',
    });
  }
  if (hasCandidates && hasDir) {
    return makeErrorResult('bisect-polluter accepts either --candidates or --dir, not both', {
      code: 'E06_INVALID_ARGS',
    });
  }

  if (hasDir) {
    const absDir = path.resolve(repoDir, dir.trim());
    if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
      return makeErrorResult(`Candidate directory does not exist: ${dir}`, {
        code: 'E06_INVALID_ARGS',
      });
    }
    const discovered = discoverTestFiles(absDir, { repoDir, excludeKey: targetKey });
    if (discovered.length === 0) {
      return makeErrorResult(`No candidate test files found in directory: ${dir}`, {
        code: 'E06_INVALID_ARGS',
      });
    }
    return { ok: true, candidates: discovered };
  }

  const rawItems = Array.isArray(candidates)
    ? candidates.map((s) => String(s).trim()).filter(Boolean)
    : String(candidates)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

  if (rawItems.length === 0) {
    return makeErrorResult('bisect-polluter --candidates must list at least one test file', {
      code: 'E06_INVALID_ARGS',
    });
  }

  const seen = new Set();
  const resolved = [];
  for (const item of rawItems) {
    const abs = path.resolve(repoDir, item);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return makeErrorResult(`Candidate test file does not exist: ${item}`, {
        code: 'E06_INVALID_ARGS',
      });
    }
    const key = normalizeFileKey(abs);
    if (key === targetKey || seen.has(key)) continue;
    seen.add(key);
    resolved.push(toRunnerPath(abs, repoDir));
  }

  if (resolved.length === 0) {
    return makeErrorResult('No candidate test files remain after excluding --target', {
      code: 'E06_INVALID_ARGS',
    });
  }
  return { ok: true, candidates: resolved };
}

export function computeMaxBisectRuns(candidateCount) {
  if (candidateCount <= 0) return 0;
  if (candidateCount === 1) return 2;
  return 2 + Math.ceil(Math.log2(candidateCount)) + 1;
}

export function bisectPolluter({
  target,
  candidates,
  dir,
  cmd = DEFAULT_BISECT_CMD,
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

  const theoreticalMaxRuns = computeMaxBisectRuns(candidateList.length);
  const runnerSummary = {
    template: inv.template,
    runtime: inv.runtime,
    command: inv.command,
    base_args: inv.baseArgs,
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
  const executeBatch = (phase, batchFiles) => {
    const runIndex = runs.length + 1;
    const argv = [...inv.prefixArgs, ...batchFiles, ...inv.suffixArgs];
    const childEnv = {
      ...env,
      SP_BISECT_RUN_ID: String(runIndex),
      SP_BISECT_PHASE: phase,
    };
    // Prevent nested `node --test` invocations from inheriting a parent runner context and silently exiting 0.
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

  // 1. Verify target passes in isolation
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

  // 2. Verify full candidate set reproduces the failure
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

  // 3. Binary search to isolate the polluting candidate in O(log N) runs
  let pool = [...candidateList];
  let lastFailedPool = candidateList;

  while (pool.length > 1) {
    const mid = Math.floor(pool.length / 2);
    const left = pool.slice(0, mid);
    const right = pool.slice(mid);
    const probe = executeBatch('bisect', [...left, targetRunnerPath]);
    if (probe.spawnFailed) {
      return makeErrorResult(`Failed to spawn test runner: ${probe.spawnError}`, {
        code: 'E10_SPAWN_FAILED',
        ...basePayload(),
      });
    }
    if (!probe.entry.passed) {
      pool = left;
      lastFailedPool = left;
    } else {
      pool = right;
    }
  }

  const suspect = pool[0];
  const alreadyConfirmed = lastFailedPool.length === 1 && lastFailedPool[0] === suspect;

  // 4. Confirm the isolated suspect reproduces the failure alone with target
  if (!alreadyConfirmed) {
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
