import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { detectHostCapabilities } from '../trigger-lint.mjs';
import { sanitizeSecrets, writeFileAtomicSync } from '../store-lock.mjs';
import {
  TELEMETRY_UNAVAILABLE, getAllowedEffortsForHarness, serializeOutputSchema,
  isNonEmptyString, toStrictPositiveOrUnavailable,
} from './helpers.mjs';
import { resolveHarnessExecutable, buildScrubbedChildEnv, spawnMonitoredCli } from './adapters.mjs';
import { recordDispatchEvent, createLiveStatusWriters } from './ledger.mjs';
import { loadLayeredProfiles } from './resolver.mjs';

export async function runSingleAttempt({
  role,
  actor,
  cwd,
  briefPath,
  briefText,
  modelOverride = null,
  mockHandler = null,
  allowUnverifiedReadOnly = false,
  capabilities = null,
  onProgress = null,
  outputSchema = null,
  extraEnv = null,
}) {
  const effectiveModel = modelOverride || actor.model || null;

  if (actor.harness === 'mock') {
    const startedAt = Date.now();
    if (typeof mockHandler === 'function') {
      const mockEnv = extraEnv && typeof extraEnv === 'object' ? { ...buildScrubbedChildEnv(actor.harness), ...extraEnv } : undefined;
      const res = await mockHandler({ actor, model: effectiveModel, cwd, briefPath, briefText, ...(mockEnv ? { env: mockEnv } : {}) });
      const durationMs = typeof res?.duration_ms === 'number' ? res.duration_ms : Math.max(1, Date.now() - startedAt);
      return {
        ok: res?.status === 'ok',
        status: res?.status || 'ok',
        exit_code: res?.exit_code ?? (res?.status === 'ok' ? 0 : 1),
        turns: res?.turns ?? 1,
        duration_ms: durationMs,
        tokens_in: toStrictPositiveOrUnavailable(res?.tokens_in),
        tokens_out: toStrictPositiveOrUnavailable(res?.tokens_out),
        cost_usd: toStrictPositiveOrUnavailable(res?.cost_usd),
        final_message: sanitizeSecrets(res?.final_message || 'mock completed'),
        raw_final_message: sanitizeSecrets(res?.raw_final_message ?? res?.final_message ?? 'mock completed'),
        stderr_excerpt: sanitizeSecrets(res?.stderr_excerpt || ''),
        error: res?.error || null,
      };
    }
    return {
      ok: true,
      status: 'ok',
      exit_code: 0,
      turns: 1,
      duration_ms: 5,
      tokens_in: TELEMETRY_UNAVAILABLE,
      tokens_out: TELEMETRY_UNAVAILABLE,
      cost_usd: TELEMETRY_UNAVAILABLE,
      final_message: 'mock worker completed',
      raw_final_message: 'mock worker completed',
      stderr_excerpt: '',
      error: null,
    };
  }

  if (actor.harness === 'opencode' && actor.read_only && !allowUnverifiedReadOnly) {
    return {
      ok: false,
      status: 'blocked',
      exit_code: 2,
      turns: 0,
      duration_ms: 0,
      tokens_in: TELEMETRY_UNAVAILABLE,
      tokens_out: TELEMETRY_UNAVAILABLE,
      cost_usd: TELEMETRY_UNAVAILABLE,
      final_message: '',
      stderr_excerpt: '',
      error: 'E10_READ_ONLY_UNVERIFIED: opencode run lacks OS-level read-only sandbox; use codex -s read-only for read-only roles',
    };
  }

  const exeRes = resolveHarnessExecutable(actor.harness, capabilities);
  if (!exeRes.ok) {
    return {
      ok: false,
      status: 'blocked',
      exit_code: 2,
      turns: 0,
      duration_ms: 0,
      tokens_in: TELEMETRY_UNAVAILABLE,
      tokens_out: TELEMETRY_UNAVAILABLE,
      cost_usd: TELEMETRY_UNAVAILABLE,
      final_message: '',
      stderr_excerpt: '',
      error: `${exeRes.code}: ${exeRes.error}`,
    };
  }

  const env = extraEnv && typeof extraEnv === 'object'
    ? { ...buildScrubbedChildEnv(actor.harness), ...extraEnv }
    : buildScrubbedChildEnv(actor.harness);

  const effectiveSchemaStr = serializeOutputSchema(outputSchema ?? actor.output_schema ?? actor.json_schema ?? null);
  const validEffort =
    actor.effort && getAllowedEffortsForHarness(actor.harness).has(actor.effort) ? actor.effort : null;

  if (actor.harness === 'opencode') {
    const modelArg =
      effectiveModel && validEffort && !effectiveModel.includes('#')
        ? `${effectiveModel}#${validEffort}`
        : effectiveModel;
    const args = [
      ...exeRes.prefixArgs,
      'run',
      ...(modelArg ? ['--model', modelArg] : []),
      ...(actor.agent ? ['--agent', actor.agent] : []),
      '--format',
      'json',
      '--archived',
      ...(actor.read_only ? [] : ['--auto']),
      '--file',
      path.resolve(briefPath),
      'Follow the attached task brief strictly.',
    ];
    return spawnMonitoredCli({
      command: exeRes.command,
      args,
      cwd,
      env,
      stdinText: null,
      harness: 'opencode',
      reviewer: role === 'reviewer',
      timeoutSec: actor.timeout_sec || 900,
      stallTimeoutSec: actor.stall_timeout_sec || 180,
      maxTurns: actor.max_turns || 60,
      onProgress,
    });
  }

  if (actor.harness === 'codex') {
    const sandbox = actor.read_only ? 'read-only' : actor.sandbox || 'workspace-write';
    let tempSchemaPath = null;
    if (effectiveSchemaStr) {
      tempSchemaPath = path.join(
        os.tmpdir(),
        `sp-output-schema-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`,
      );
      writeFileAtomicSync(tempSchemaPath, `${effectiveSchemaStr}\n`);
    }
    const args = [
      ...exeRes.prefixArgs,
      'exec',
      '--ephemeral',
      '--json',
      '-s',
      sandbox,
      '-C',
      path.resolve(cwd),
      ...(effectiveModel ? ['-m', effectiveModel] : []),
      ...(validEffort ? ['-c', `model_reasoning_effort=${validEffort}`] : []),
      ...(tempSchemaPath ? ['--output-schema', tempSchemaPath] : []),
      '-',
    ];
    try {
      return await spawnMonitoredCli({
        command: exeRes.command,
        args,
        cwd,
        env,
        stdinText: briefText,
        harness: 'codex',
        reviewer: role === 'reviewer',
        timeoutSec: actor.timeout_sec || 600,
        stallTimeoutSec: actor.stall_timeout_sec || 180,
        maxTurns: actor.max_turns || 60,
        onProgress,
      });
    } finally {
      if (tempSchemaPath) {
        try {
          fs.rmSync(tempSchemaPath, { force: true });
        } catch {
          // ignore temp schema cleanup error
        }
      }
    }
  }

  if (actor.harness === 'claude') {
    const args = [
      ...exeRes.prefixArgs,
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--no-session-persistence',
      '--disable-slash-commands',
      ...(effectiveModel ? ['--model', effectiveModel] : []),
      ...(validEffort ? ['--effort', validEffort] : []),
      ...(actor.fallback_model ? ['--fallback-model', actor.fallback_model] : []),
      ...(effectiveSchemaStr ? ['--json-schema', effectiveSchemaStr] : []),
      ...(actor.read_only
        ? ['--permission-mode', 'plan', '--disallowedTools', 'Edit,Write,NotebookEdit,Bash,PowerShell,MultiEdit,Agent']
        : ['--permission-mode', 'bypassPermissions']),
    ];
    return spawnMonitoredCli({
      command: exeRes.command,
      args,
      cwd,
      env,
      stdinText: briefText,
      harness: 'claude',
      reviewer: role === 'reviewer',
      timeoutSec: actor.timeout_sec || 900,
      stallTimeoutSec: actor.stall_timeout_sec || 180,
      maxTurns: actor.max_turns || 60,
      onProgress,
    });
  }

  if (actor.harness === 'agy') {
    const args = [
      ...exeRes.prefixArgs,
      '-p',
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      ...(effectiveModel ? ['--model', effectiveModel] : []),
      ...(validEffort ? ['--effort', validEffort] : []),
      ...(actor.agent ? ['--agent', actor.agent] : []),
      ...(actor.read_only
        ? ['--mode', 'plan', '--sandbox']
        : ['--mode', 'auto', '--dangerously-skip-permissions']),
    ];
    return spawnMonitoredCli({
      command: exeRes.command,
      args,
      cwd,
      env,
      stdinText: briefText,
      harness: 'agy',
      reviewer: role === 'reviewer',
      timeoutSec: actor.timeout_sec || 900,
      stallTimeoutSec: actor.stall_timeout_sec || 180,
      maxTurns: actor.max_turns || 60,
      onProgress,
    });
  }

  return {
    ok: false,
    status: 'blocked',
    exit_code: 2,
    turns: 0,
    duration_ms: 0,
    tokens_in: TELEMETRY_UNAVAILABLE,
    tokens_out: TELEMETRY_UNAVAILABLE,
    cost_usd: TELEMETRY_UNAVAILABLE,
    final_message: '',
    stderr_excerpt: '',
    error: `E10_HARNESS_UNSUPPORTED: Unsupported CLI harness "${actor.harness}"`,
  };
}

export async function executeDispatch({
  dispatchId = null,
  graphId = 'swarm',
  taskId,
  role = 'worker-owner',
  tier = 'T2',
  actorId,
  actor,
  cwd,
  briefPath,
  briefText = null,
  ledgerPath = null,
  liveStatusPath = null,
  attempt = 1,
  attemptKind = 'primary',
  parentDispatchId = null,
  mockHandler = null,
  allowUnverifiedReadOnly = false,
  dryRun = false,
  capabilities = null,
  shouldContinue = null,
  outputSchema = null,
  extraEnv = null,
} = {}) {
  const effectiveDispatchId =
    dispatchId || `dsp-${taskId}-a${attempt}-${crypto.randomBytes(4).toString('hex')}`;
  const effectiveBriefText =
    briefText !== null && briefText !== undefined
      ? String(briefText)
      : briefPath && fs.existsSync(briefPath)
        ? fs.readFileSync(briefPath, 'utf8')
        : '';

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      dispatch_id: effectiveDispatchId,
      status: 'ok',
      actor_id: actorId,
      harness: actor.harness,
      model: actor.model || null,
      cwd,
      brief_path: briefPath,
    };
  }

  const startedAtIso = new Date().toISOString();
  const ownedIds = [effectiveDispatchId, `${effectiveDispatchId}-fb`];
  const { makeLiveReporter, finalizeLiveStatus } = createLiveStatusWriters({
    liveStatusPath, taskId, effectiveDispatchId, parentDispatchId, role, tier, attempt, actorId, actor, startedAtIso, shouldContinue,
  });

  makeLiveReporter(effectiveDispatchId, actor.model, parentDispatchId, { initial: true })({
    pid: null,
    turns: 0,
    max_turns: actor.max_turns || 60,
    elapsed_ms: 0,
    last_event: 'starting',
    status: 'running',
  });

  if (ledgerPath) {
    recordDispatchEvent(ledgerPath, {
      kind: 'DISPATCH_STARTED',
      graph_id: graphId,
      task_id: taskId,
      dispatch_id: effectiveDispatchId,
      parent_dispatch_id: parentDispatchId,
      attempt,
      attempt_kind: attemptKind,
      role,
      tier,
      actor: actorId,
      harness: actor.harness,
      model: actor.model || null,
      summary: `Dispatched ${role} (${actorId}/${actor.harness}) attempt=${attempt}`,
    });
  }

  const primaryRes = await runSingleAttempt({
    role,
    actor,
    cwd,
    briefPath,
    briefText: effectiveBriefText,
    modelOverride: null,
    mockHandler,
    allowUnverifiedReadOnly,
    capabilities,
    onProgress: makeLiveReporter(effectiveDispatchId, actor.model),
    outputSchema,
    extraEnv,
  });
  finalizeLiveStatus(effectiveDispatchId, actor.model, primaryRes);

  if (ledgerPath) {
    const isStale = typeof shouldContinue === 'function' && !shouldContinue();
    recordDispatchEvent(ledgerPath, {
      kind: 'DISPATCH_RESULT',
      graph_id: graphId,
      task_id: taskId,
      dispatch_id: effectiveDispatchId,
      parent_dispatch_id: parentDispatchId,
      attempt,
      attempt_kind: attemptKind,
      role,
      tier,
      actor: actorId,
      harness: actor.harness,
      model: actor.model || null,
      status: primaryRes.status,
      ...(isStale ? { stale: true } : {}),
      summary: primaryRes.error || primaryRes.final_message.slice(0, 200) || `status=${primaryRes.status}`,
      tokens_in: primaryRes.tokens_in,
      tokens_out: primaryRes.tokens_out,
      cost_usd: primaryRes.cost_usd,
      duration_ms: primaryRes.duration_ms,
    });
  }

  // Automatic provider/model fallback on infrastructure failure (preserving primary row in ledger!)
  if (
    primaryRes.status === 'infra_failed' &&
    isNonEmptyString(actor.fallback_model) &&
    actor.fallback_model !== actor.model &&
    (typeof shouldContinue !== 'function' || shouldContinue())
  ) {
    const fbDispatchId = `${effectiveDispatchId}-fb`;
    makeLiveReporter(fbDispatchId, actor.fallback_model, effectiveDispatchId)({
      pid: null,
      turns: 0,
      max_turns: actor.max_turns || 60,
      elapsed_ms: 0,
      last_event: 'fallback_starting',
      status: 'running',
    });
    if (ledgerPath) {
      recordDispatchEvent(ledgerPath, {
        kind: 'DISPATCH_STARTED',
        graph_id: graphId,
        task_id: taskId,
        dispatch_id: fbDispatchId,
        parent_dispatch_id: effectiveDispatchId,
        attempt,
        attempt_kind: 'infra_fallback',
        role,
        tier,
        actor: actorId,
        harness: actor.harness,
        model: actor.fallback_model,
        summary: `Dispatched fallback ${role} (${actorId}/${actor.harness}:${actor.fallback_model}) attempt=${attempt}`,
      });
    }
    const fbRes = await runSingleAttempt({
      role,
      actor,
      cwd,
      briefPath,
      briefText: effectiveBriefText,
      modelOverride: actor.fallback_model,
      mockHandler,
      allowUnverifiedReadOnly,
      capabilities,
      onProgress: makeLiveReporter(fbDispatchId, actor.fallback_model, effectiveDispatchId),
      outputSchema,
      extraEnv,
    });
    finalizeLiveStatus(fbDispatchId, actor.fallback_model, fbRes, effectiveDispatchId);

    if (ledgerPath) {
      const isStale = typeof shouldContinue === 'function' && !shouldContinue();
      recordDispatchEvent(ledgerPath, {
        kind: 'DISPATCH_RESULT',
        graph_id: graphId,
        task_id: taskId,
        dispatch_id: fbDispatchId,
        parent_dispatch_id: effectiveDispatchId,
        attempt,
        attempt_kind: 'infra_fallback',
        role,
        tier,
        actor: actorId,
        harness: actor.harness,
        model: actor.fallback_model,
        status: fbRes.status,
        ...(isStale ? { stale: true } : {}),
        summary: fbRes.error || fbRes.final_message.slice(0, 200) || `fallback status=${fbRes.status}`,
        tokens_in: fbRes.tokens_in,
        tokens_out: fbRes.tokens_out,
        cost_usd: fbRes.cost_usd,
        duration_ms: fbRes.duration_ms,
      });
    }

    return {
      ...fbRes,
      dispatch_id: fbDispatchId,
      parent_dispatch_id: effectiveDispatchId,
      actor_id: actorId,
      harness: actor.harness,
      model: actor.fallback_model,
      fallback_used: true,
      primary_error: primaryRes.error || primaryRes.stderr_excerpt,
    };
  }

  return {
    ...primaryRes,
    dispatch_id: effectiveDispatchId,
    parent_dispatch_id: parentDispatchId,
    actor_id: actorId,
    harness: actor.harness,
    model: actor.model || null,
    fallback_used: false,
  };
}

export async function runSwarmDoctor({
  repoDir = null,
  profilePath = null,
  userProfilePath = null,
  trustRepoProfile = false,
  workerSpec = null,
  reviewerSpec = null,
  explorerSpec = null,
  live = false,
  capabilities = null,
} = {}) {
  const loaded = loadLayeredProfiles({
    repoDir,
    profilePath,
    userProfilePath,
    trustRepoProfile,
    workerSpec,
    reviewerSpec,
    explorerSpec,
  });
  const caps = capabilities || detectHostCapabilities();
  const warnings = [];
  const errors = [];

  if (!loaded.ok) {
    return {
      ok: false,
      exitCode: 2,
      status: 'BLOCKED',
      error: loaded.error,
      errors: loaded.errors || [{ code: 'PROFILE_LOAD_FAILED', message: loaded.error }],
      dispatch_capabilities: caps.dispatch_capabilities,
    };
  }

  if (loaded.repo_actors_ignored) {
    warnings.push('Repo .stackpowers/profiles.json actor definitions ignored (pass --trust-repo-profile to opt in).');
  }

  // Check E05 reviewer independence & read-only enforcement
  const profiles = loaded.profiles;
  const workerIds = new Set(Object.values(profiles.routes?.['worker-owner'] || {}));
  for (const [tier, revId] of Object.entries(profiles.routes?.reviewer || {})) {
    const revActor = profiles.actors[revId];
    if (workerIds.has(revId)) {
      warnings.push(`Reviewer route reviewer.${tier} ("${revId}") overlaps with a worker-owner actor; E05 independent_required will block self-approval.`);
    }
    if (revActor?.harness === 'opencode') {
      warnings.push(`Reviewer actor "${revId}" uses opencode which lacks OS read-only sandbox (blocked by default for read-only roles).`);
    }
  }

  const dispatchCaps = JSON.parse(JSON.stringify(caps.dispatch_capabilities));
  if (live && dispatchCaps.codex_cli?.available) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-doctor-live-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: tmp, stdio: 'ignore', shell: false });
      const res = await runSingleAttempt({
        actor: { harness: 'codex', read_only: true, sandbox: 'read-only', timeout_sec: 45, stall_timeout_sec: 30, max_turns: 4 },
        cwd: tmp,
        briefPath: null,
        briefText: 'Reply strictly with: VERDICT: PASS',
        capabilities: caps,
      });
      if (res.ok) {
        dispatchCaps.codex_cli.probe_status = 'live-smoke-verified';
      } else {
        warnings.push(`codex live smoke failed (${res.status}): ${res.error || res.stderr_excerpt}`);
      }
    } finally {
      try {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
      } catch {
        // ignore cleanup warning
      }
    }
  }

  return {
    ok: errors.length === 0,
    exitCode: errors.length === 0 ? 0 : 1,
    status: errors.length === 0 ? 'OK' : 'FAIL',
    sources: loaded.sources,
    security_ceilings: profiles.security_ceilings,
    dispatch_capabilities: dispatchCaps,
    warnings,
    errors,
  };
}
