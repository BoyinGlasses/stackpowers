import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectHostCapabilities } from '../trigger-lint.mjs';
import { writeFileAtomicSync } from '../store-lock.mjs';
import { guardCliWritePath } from '../verifier/out-path.mjs';
import { IMPLEMENTED_CLI_HARNESSES, isPlainObject, isNonEmptyString } from './helpers.mjs';
import {
  validateProfilesConfig, readJsonIfExists, loadBuiltInPreset,
  mergeSecurityCeilings, applyCliRoleOverrides,
} from './profiles.mjs';

export function configureSwarmProfile({
  repoDir = null,
  scope = 'user',
  workerSpec = null,
  reviewerSpec = null,
  explorerSpec = null,
  maxConcurrency = null,
  userProfilePath = null,
  dryRun = false,
} = {}) {
  const hasMaxConc = maxConcurrency !== null && maxConcurrency !== undefined;
  if (!workerSpec && !reviewerSpec && !explorerSpec && !hasMaxConc) {
    return {
      ok: false,
      exitCode: 2,
      error: 'swarm configure requires at least one of --worker <spec>, --reviewer <spec>, --explorer <spec>, or --max-concurrency <N>',
    };
  }
  const targetScope = String(scope || 'user').trim().toLowerCase();
  if (!['user', 'repo'].includes(targetScope)) {
    return { ok: false, exitCode: 2, error: `Invalid --scope "${scope}" (expected user|repo)` };
  }
  if (targetScope === 'repo' && !repoDir) {
    return { ok: false, exitCode: 2, error: 'swarm configure --scope repo requires --repo <dir>' };
  }

  const targetPath =
    targetScope === 'repo'
      ? path.join(path.resolve(repoDir), '.stackpowers', 'profiles.json')
      : userProfilePath || path.join(os.homedir(), '.stackpowers', 'profiles.json');

  const existingLoaded = readJsonIfExists(targetPath);
  if (!existingLoaded.ok) {
    return { ok: false, exitCode: 2, error: existingLoaded.error };
  }
  const existing = existingLoaded.data || loadBuiltInPreset('opencode-codex');
  const applied = applyCliRoleOverrides(existing, { workerSpec, reviewerSpec, explorerSpec });
  if (!applied.ok) return applied;

  const next = applied.profiles;
  if (maxConcurrency !== null && maxConcurrency !== undefined) {
    const n = Number(maxConcurrency);
    if (!Number.isInteger(n) || n < 1 || n > 16) {
      return { ok: false, exitCode: 2, error: `Invalid --max-concurrency "${maxConcurrency}" (expected integer 1..16)` };
    }
    next.defaults = { ...(next.defaults || {}), max_concurrency: n };
  }

  const validation = validateProfilesConfig(next);
  if (!validation.valid) {
    return {
      ok: false,
      exitCode: 2,
      error: `Generated profile failed validation: ${validation.errors.map((e) => e.message).join('; ')}`,
      errors: validation.errors,
    };
  }

  if (!dryRun) {
    if (targetScope === 'repo') {
      const guard = guardCliWritePath(targetPath, { repoDir, toolName: 'swarm configure' });
      if (!guard.ok) return guard;
    }
    writeFileAtomicSync(targetPath, `${JSON.stringify(next, null, 2)}\n`);
  }

  return {
    ok: true,
    exitCode: 0,
    dry_run: Boolean(dryRun),
    scope: targetScope,
    profile_path: targetPath,
    worker: next.routes?.['worker-owner']?.T2 || null,
    reviewer: next.routes?.reviewer?.T3 || null,
    explorer: next.routes?.explorer?.T2 || null,
    profiles: next,
  };
}

export function loadLayeredProfiles({
  repoDir = null,
  profilePath = null,
  userProfilePath = null,
  trustRepoProfile = false,
  cliCeilings = null,
  workerSpec = null,
  reviewerSpec = null,
  explorerSpec = null,
} = {}) {
  const sources = [];
  const defaultUserPath = userProfilePath || path.join(os.homedir(), '.stackpowers', 'profiles.json');
  const repoProfilePath = repoDir ? path.join(path.resolve(repoDir), '.stackpowers', 'profiles.json') : null;

  let base = loadBuiltInPreset('opencode-codex');
  sources.push({ layer: 'builtin', path: 'templates/profile-opencode-codex.json' });

  const userLoaded = readJsonIfExists(defaultUserPath);
  if (!userLoaded.ok) {
    return { ok: false, exitCode: 2, error: userLoaded.error, sources };
  }
  const userDoc = userLoaded.data;
  if (userDoc) {
    sources.push({ layer: 'user', path: defaultUserPath });
    base = {
      ...base,
      ...userDoc,
      defaults: { ...(base.defaults || {}), ...(userDoc.defaults || {}) },
      security_ceilings: userDoc.security_ceilings || base.security_ceilings,
      actors: { ...(base.actors || {}), ...(userDoc.actors || {}) },
      routes: { ...(base.routes || {}), ...(userDoc.routes || {}) },
      fallback_chains: { ...(base.fallback_chains || {}), ...(userDoc.fallback_chains || {}) },
    };
  }

  if (profilePath) {
    const absExplicit = path.resolve(profilePath);
    if (!fs.existsSync(absExplicit)) {
      return { ok: false, exitCode: 2, error: `Profile file not found: ${profilePath}`, sources };
    }
    const explicitLoaded = readJsonIfExists(absExplicit);
    if (!explicitLoaded.ok) {
      return { ok: false, exitCode: 2, error: explicitLoaded.error, sources };
    }
    const explicitDoc = explicitLoaded.data;
    sources.push({ layer: 'explicit', path: absExplicit });
    base = {
      ...base,
      ...explicitDoc,
      defaults: { ...(base.defaults || {}), ...(explicitDoc.defaults || {}) },
      security_ceilings: mergeSecurityCeilings(base.security_ceilings, explicitDoc.security_ceilings),
      actors: { ...(base.actors || {}), ...(explicitDoc.actors || {}) },
      routes: { ...(base.routes || {}), ...(explicitDoc.routes || {}) },
      fallback_chains: { ...(base.fallback_chains || {}), ...(explicitDoc.fallback_chains || {}) },
    };
  }

  // Trust-first boundary: untrusted repo .stackpowers/profiles.json cannot override security ceilings or inject arbitrary actors unless --trust-repo-profile is passed.
  const repoLoaded = !profilePath && repoProfilePath ? readJsonIfExists(repoProfilePath) : { exists: false, ok: true, data: null };
  if (!repoLoaded.ok) {
    return { ok: false, exitCode: 2, error: repoLoaded.error, sources };
  }
  const repoDoc = repoLoaded.data;
  let repoActorsIgnored = false;
  if (repoDoc) {
    sources.push({ layer: 'repo', path: repoProfilePath, trusted: Boolean(trustRepoProfile) });
    if (isNonEmptyString(repoDoc.preset) && !userDoc) {
      base = loadBuiltInPreset(repoDoc.preset);
    }
    if (trustRepoProfile) {
      const repoCeilings =
        userDoc?.security_ceilings?.enforce_read_only === true && isPlainObject(repoDoc.security_ceilings)
          ? { ...repoDoc.security_ceilings, enforce_read_only: true }
          : repoDoc.security_ceilings;
      base = {
        ...base,
        ...repoDoc,
        defaults: { ...(base.defaults || {}), ...(repoDoc.defaults || {}) },
        // User ceilings still dominate!
        security_ceilings: mergeSecurityCeilings(base.security_ceilings, repoCeilings),
        actors: { ...(base.actors || {}), ...(repoDoc.actors || {}) },
        routes: { ...(base.routes || {}), ...(repoDoc.routes || {}) },
        fallback_chains: { ...(base.fallback_chains || {}), ...(repoDoc.fallback_chains || {}) },
      };
    } else {
      if (isPlainObject(repoDoc.actors) && Object.keys(repoDoc.actors).length > 0) {
        repoActorsIgnored = true;
      }
      if (isPlainObject(repoDoc.routes)) {
        const safeRoutes = { ...(base.routes || {}) };
        for (const [roleName, tierMap] of Object.entries(repoDoc.routes)) {
          if (!isPlainObject(tierMap)) continue;
          safeRoutes[roleName] = { ...(safeRoutes[roleName] || {}) };
          for (const [tier, actorRef] of Object.entries(tierMap)) {
            if (isNonEmptyString(actorRef) && base.actors?.[actorRef]) {
              safeRoutes[roleName][tier] = actorRef;
            }
          }
        }
        base.routes = safeRoutes;
      }
    }
  }

  if (cliCeilings) {
    base.security_ceilings = mergeSecurityCeilings(base.security_ceilings, cliCeilings);
  }

  if (workerSpec || reviewerSpec || explorerSpec) {
    const overridden = applyCliRoleOverrides(base, { workerSpec, reviewerSpec, explorerSpec });
    if (!overridden.ok) {
      return { ok: false, exitCode: 2, error: overridden.error, sources };
    }
    base = overridden.profiles;
    sources.push({ layer: 'cli-override', worker: workerSpec || null, reviewer: reviewerSpec || null, explorer: explorerSpec || null });
  }

  const validation = validateProfilesConfig(base);
  if (!validation.valid) {
    return {
      ok: false,
      exitCode: 2,
      error: `Invalid profiles configuration: ${validation.errors.map((e) => e.message).join('; ')}`,
      errors: validation.errors,
      sources,
    };
  }

  return {
    ok: true,
    exitCode: 0,
    profiles: base,
    sources,
    repo_actors_ignored: repoActorsIgnored,
  };
}

export function normalizeRoleKey(role) {
  const r = String(role || 'worker-owner').trim().toLowerCase();
  if (r === 'worker') return 'worker-owner';
  return r;
}

export function resolveActor({
  profiles,
  role = 'worker-owner',
  tier = 'T2',
  independentRequired = false,
  forbiddenActors = [],
  capabilities = null,
} = {}) {
  const roleKey = normalizeRoleKey(role);
  const tierKey = String(tier || 'T2').trim().toUpperCase();
  const routeMap = profiles?.routes?.[roleKey] || profiles?.routes?.[role] || null;
  const primaryId = routeMap?.[tierKey] || routeMap?.T2 || routeMap?.T3 || null;

  if (!primaryId || !profiles?.actors?.[primaryId]) {
    return {
      ok: false,
      exitCode: 2,
      status: 'BLOCKED',
      code: 'E10_NO_ROUTE_ACTOR',
      reason: `No actor configured for role="${roleKey}" tier="${tierKey}"`,
    };
  }

  const ceilings = mergeSecurityCeilings(profiles.security_ceilings, {});
  const allowedHarnessSet = new Set(ceilings.allowed_harnesses);
  const forbiddenSet = new Set(
    (Array.isArray(forbiddenActors) ? forbiddenActors : [])
      .filter((x) => isNonEmptyString(x))
      .map((x) => x.trim().toLowerCase()),
  );
  const caps = capabilities || detectHostCapabilities();
  const isReadOnlyRole = roleKey === 'reviewer' || roleKey === 'explorer';

  const chain = [primaryId, ...(Array.isArray(profiles?.fallback_chains?.[primaryId]) ? profiles.fallback_chains[primaryId] : [])];
  const seen = new Set();
  const rejected = [];

  for (const candidateId of chain) {
    if (seen.has(candidateId)) continue;
    seen.add(candidateId);
    const rawActor = profiles.actors[candidateId];
    if (!rawActor) {
      rejected.push({ actor_id: candidateId, reason: 'actor_not_found' });
      continue;
    }

    if (independentRequired && roleKey === 'reviewer' && forbiddenSet.has(candidateId.trim().toLowerCase())) {
      rejected.push({ actor_id: candidateId, code: 'E05_SELF_APPROVAL', reason: 'Actor served as worker/owner/orchestrator on this task' });
      continue;
    }

    if (!allowedHarnessSet.has(rawActor.harness)) {
      rejected.push({ actor_id: candidateId, code: 'SECURITY_CEILING_HARNESS', reason: `Harness "${rawActor.harness}" blocked by security_ceilings` });
      continue;
    }

    if (!IMPLEMENTED_CLI_HARNESSES.has(rawActor.harness)) {
      rejected.push({
        actor_id: candidateId,
        code: 'E10_HARNESS_DEFERRED',
        reason: `Pure-CLI dispatch for harness "${rawActor.harness}" is not implemented in this release`,
      });
      continue;
    }

    if (rawActor.harness !== 'mock') {
      const capKey = `${rawActor.harness}_cli`;
      const cliCap = caps?.dispatch_capabilities?.[capKey];
      if (!cliCap || !cliCap.available) {
        rejected.push({
          actor_id: candidateId,
          code: 'E10_CLI_UNAVAILABLE',
          reason: `Harness CLI "${rawActor.harness}" unavailable (probe_status=${cliCap?.probe_status || 'absent'})`,
        });
        continue;
      }
    }

    const roleOverride = isPlainObject(rawActor.role_overrides?.[roleKey]) ? rawActor.role_overrides[roleKey] : null;
    const { role_overrides: _ignoredRoleOverrides, ...baseActorFields } = rawActor;
    const effectiveRawActor = roleOverride ? { ...baseActorFields, ...roleOverride } : baseActorFields;
    const resolvedActor = {
      ...effectiveRawActor,
      read_only: isReadOnlyRole && ceilings.enforce_read_only ? true : Boolean(effectiveRawActor.read_only),
      max_turns: Math.min(effectiveRawActor.max_turns || ceilings.max_turns_cap, ceilings.max_turns_cap),
      timeout_sec: Math.min(effectiveRawActor.timeout_sec || ceilings.timeout_sec_cap, ceilings.timeout_sec_cap),
      stall_timeout_sec: effectiveRawActor.stall_timeout_sec || profiles?.defaults?.stall_timeout_sec || 180,
    };

    if (resolvedActor.read_only && resolvedActor.harness === 'codex') {
      resolvedActor.sandbox = 'read-only';
    }

    return {
      ok: true,
      exitCode: 0,
      status: 'OK',
      role: roleKey,
      tier: tierKey,
      actor_id: candidateId,
      actor: resolvedActor,
      fallback_from: candidateId !== primaryId ? primaryId : null,
      rejected_candidates: rejected,
    };
  }

  const hasE05 = rejected.some((r) => r.code === 'E05_SELF_APPROVAL');
  return {
    ok: false,
    exitCode: 2,
    status: 'BLOCKED',
    code: hasE05 ? 'E05_SELF_APPROVAL_BLOCKED' : 'E10_NO_AVAILABLE_ACTOR',
    reason: `No eligible actor available for role="${roleKey}" tier="${tierKey}": ${rejected.map((r) => `${r.actor_id}(${r.reason})`).join('; ')}`,
    rejected_candidates: rejected,
  };
}
