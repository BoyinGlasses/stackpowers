import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectHostCapabilities, resolveDirectExecutableFromShim } from './trigger-lint.mjs';
import { appendNdjsonAtomicSync, sanitizeSecrets, writeFileAtomicSync } from './store-lock.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGE_ROOT = path.resolve(__dirname, '..', '..');

export const ALLOWED_HARNESSES = new Set(['opencode', 'codex', 'claude', 'agy', 'mock']);
export const IMPLEMENTED_CLI_HARNESSES = new Set(['opencode', 'codex', 'claude', 'agy', 'mock']);
const ALLOWED_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export const ALLOWED_EFFORTS_BY_HARNESS = {
  claude: new Set(['low', 'medium', 'high', 'xhigh', 'max']),
  agy: new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']),
  codex: new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']),
  opencode: new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
  mock: new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
};

function getAllowedEffortsForHarness(harness) {
  return ALLOWED_EFFORTS_BY_HARNESS[String(harness || '').trim().toLowerCase()] || ALLOWED_EFFORTS;
}

function serializeOutputSchema(schema) {
  if (!schema) return null;
  if (isPlainObject(schema)) {
    return JSON.stringify(schema);
  }
  if (isNonEmptyString(schema)) {
    try {
      const parsed = JSON.parse(schema);
      if (isPlainObject(parsed)) return JSON.stringify(parsed);
    } catch {
      return null;
    }
  }
  return null;
}
const SAFE_FLAG_VALUE_RE = /^[A-Za-z0-9._:/@#=-]+$/;
const FORBIDDEN_SECRET_KEY_RE = /^(?:api[_-]?key|secret|token|password|headers|authorization|auth[_-]?header|bearer)$/i;
const INFRA_ERROR_RE = /provider\.transport|provider\.quota|rate[_ -]?limit|429|502|503|504|ECONNREFUSED|ETIMEDOUT|overloaded|out of credits/i;
const TELEMETRY_UNAVAILABLE = 'unavailable';
const RAW_FINAL_MESSAGE_MAX_CHARS = 256 * 1024;
const MAX_STDOUT_BUF_CHARS = 256 * 1024;
const MAX_STDERR_BUF_CHARS = 64 * 1024;

const activeSignalHandlers = new Set();
const dispatchParentSignal = () => {
  for (const handler of [...activeSignalHandlers]) {
    try {
      handler();
    } catch {
      // ignore handler errors during parent signal shutdown
    }
  }
};

function registerSignalHandler(handler) {
  if (activeSignalHandlers.size === 0) {
    process.on('SIGINT', dispatchParentSignal);
    process.on('SIGTERM', dispatchParentSignal);
  }
  activeSignalHandlers.add(handler);
}

function unregisterSignalHandler(handler) {
  activeSignalHandlers.delete(handler);
  if (activeSignalHandlers.size === 0) {
    process.removeListener('SIGINT', dispatchParentSignal);
    process.removeListener('SIGTERM', dispatchParentSignal);
  }
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function toStrictPositiveOrUnavailable(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  return TELEMETRY_UNAVAILABLE;
}

function scanForbiddenSecretKeys(obj, prefix = '', errors = []) {
  if (!obj || typeof obj !== 'object') return errors;
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => scanForbiddenSecretKeys(item, `${prefix}[${idx}]`, errors));
    return errors;
  }
  for (const [k, v] of Object.entries(obj)) {
    const field = prefix ? `${prefix}.${k}` : k;
    if (FORBIDDEN_SECRET_KEY_RE.test(k)) {
      errors.push({ code: 'PROFILE_SECRET_KEY_FORBIDDEN', field, message: `Forbidden credential key "${field}" in profiles config` });
    }
    if (v && typeof v === 'object') {
      scanForbiddenSecretKeys(v, field, errors);
    }
  }
  return errors;
}

export function validateProfilesConfig(config) {
  const errors = [];
  if (!isPlainObject(config)) {
    return { valid: false, errors: [{ code: 'SCHEMA_INVALID', message: 'Profiles config must be a JSON object' }] };
  }

  scanForbiddenSecretKeys(config, '', errors);

  if (config.schema_version !== 1) {
    errors.push({ code: 'SCHEMA_BAD_VERSION', field: 'schema_version', message: 'schema_version must be 1' });
  }
  if (!isPlainObject(config.actors) || Object.keys(config.actors).length === 0) {
    errors.push({ code: 'SCHEMA_MISSING_ACTORS', field: 'actors', message: 'actors must be a non-empty object' });
  } else {
    for (const [actorId, actor] of Object.entries(config.actors)) {
      if (!isPlainObject(actor)) {
        errors.push({ code: 'SCHEMA_BAD_ACTOR', field: `actors.${actorId}`, message: `Actor "${actorId}" must be an object` });
        continue;
      }
      if (!ALLOWED_HARNESSES.has(actor.harness)) {
        errors.push({ code: 'SCHEMA_BAD_HARNESS', field: `actors.${actorId}.harness`, message: `Unsupported harness "${actor.harness}"` });
      }
      for (const flagKey of ['model', 'fallback_model', 'agent']) {
        if (actor[flagKey] !== undefined) {
          if (!isNonEmptyString(actor[flagKey]) || !SAFE_FLAG_VALUE_RE.test(actor[flagKey].trim())) {
            errors.push({
              code: 'SCHEMA_UNSAFE_FLAG_VALUE',
              field: `actors.${actorId}.${flagKey}`,
              message: `Actor "${actorId}".${flagKey} contains unsafe characters`,
            });
          }
        }
      }
      if (actor.effort !== undefined) {
        const harnessEfforts = getAllowedEffortsForHarness(actor.harness);
        if (!harnessEfforts.has(actor.effort)) {
          errors.push({
            code: 'SCHEMA_BAD_EFFORT',
            field: `actors.${actorId}.effort`,
            message: `Invalid effort "${actor.effort}" for harness "${actor.harness}" (allowed: ${[...harnessEfforts].join('|')})`,
          });
        }
      }
      for (const numKey of ['max_turns', 'timeout_sec', 'stall_timeout_sec']) {
        if (actor[numKey] !== undefined && (!Number.isInteger(actor[numKey]) || actor[numKey] <= 0)) {
          errors.push({ code: 'SCHEMA_BAD_INT', field: `actors.${actorId}.${numKey}`, message: `${numKey} must be a positive integer` });
        }
      }
    }
  }

  if (!isPlainObject(config.routes)) {
    errors.push({ code: 'SCHEMA_MISSING_ROUTES', field: 'routes', message: 'routes must be an object' });
  } else if (isPlainObject(config.actors)) {
    for (const [roleName, tierMap] of Object.entries(config.routes)) {
      if (!isPlainObject(tierMap)) {
        errors.push({ code: 'SCHEMA_BAD_ROUTE', field: `routes.${roleName}`, message: `Route "${roleName}" must be an object` });
        continue;
      }
      for (const [tier, actorRef] of Object.entries(tierMap)) {
        if (!['T1', 'T2', 'T3', 'T4'].includes(tier)) {
          errors.push({ code: 'SCHEMA_BAD_TIER', field: `routes.${roleName}.${tier}`, message: `Invalid tier "${tier}"` });
        }
        if (!isNonEmptyString(actorRef) || !config.actors[actorRef]) {
          errors.push({
            code: 'SCHEMA_UNKNOWN_ACTOR_REF',
            field: `routes.${roleName}.${tier}`,
            message: `Route "${roleName}.${tier}" references unknown actor "${actorRef}"`,
          });
        }
      }
    }
  }

  if (config.fallback_chains !== undefined) {
    if (!isPlainObject(config.fallback_chains)) {
      errors.push({ code: 'SCHEMA_BAD_FALLBACKS', field: 'fallback_chains', message: 'fallback_chains must be an object' });
    } else if (isPlainObject(config.actors)) {
      for (const [actorId, chain] of Object.entries(config.fallback_chains)) {
        if (!Array.isArray(chain)) {
          errors.push({ code: 'SCHEMA_BAD_FALLBACK_LIST', field: `fallback_chains.${actorId}`, message: 'Fallback chain must be an array' });
          continue;
        }
        for (const target of chain) {
          if (!isNonEmptyString(target) || !config.actors[target]) {
            errors.push({
              code: 'SCHEMA_UNKNOWN_FALLBACK_ACTOR',
              field: `fallback_chains.${actorId}`,
              message: `Fallback chain references unknown actor "${target}"`,
            });
          }
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

function readJsonIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { exists: false, ok: true, data: null, error: null };
  }
  try {
    return { exists: true, ok: true, data: JSON.parse(fs.readFileSync(filePath, 'utf8')), error: null };
  } catch (err) {
    return {
      exists: true,
      ok: false,
      data: null,
      error: `Invalid JSON in profile file "${filePath}": ${err.message}`,
    };
  }
}

function loadBuiltInPreset(presetName = 'opencode-codex') {
  const safeName = String(presetName || 'opencode-codex').replace(/[^a-z0-9_-]/gi, '');
  const map = {
    'opencode-codex': 'profile-opencode-codex.json',
    'codex-single-host': 'profile-single-host.json',
    'single-host': 'profile-single-host.json',
  };
  const fileName = map[safeName] || 'profile-opencode-codex.json';
  const fullPath = path.join(PACKAGE_ROOT, 'templates', fileName);
  return JSON.parse(fs.readFileSync(fullPath, 'utf8'));
}

export function mergeSecurityCeilings(baseCeilings = {}, overrideCeilings = {}) {
  const base = isPlainObject(baseCeilings) ? baseCeilings : {};
  const over = isPlainObject(overrideCeilings) ? overrideCeilings : {};

  let allowedHarnesses = Array.isArray(base.allowed_harnesses) ? [...base.allowed_harnesses] : [...ALLOWED_HARNESSES];
  if (Array.isArray(over.allowed_harnesses)) {
    const overSet = new Set(over.allowed_harnesses);
    allowedHarnesses = allowedHarnesses.filter((h) => overSet.has(h));
  }

  const minPositive = (a, b, fallback) => {
    const vals = [a, b].filter((x) => Number.isInteger(x) && x > 0);
    return vals.length > 0 ? Math.min(...vals) : fallback;
  };

  const enforceReadOnly =
    over.enforce_read_only === false
      ? false
      : over.enforce_read_only === true
        ? true
        : base.enforce_read_only !== false;

  return {
    allowed_harnesses: allowedHarnesses,
    max_turns_cap: minPositive(base.max_turns_cap, over.max_turns_cap, 80),
    timeout_sec_cap: minPositive(base.timeout_sec_cap, over.timeout_sec_cap, 1200),
    enforce_read_only: enforceReadOnly,
  };
}

export function parseActorSpec(spec, { readOnly = false } = {}) {
  if (!isNonEmptyString(spec)) {
    return { ok: false, error: 'Actor spec must be a non-empty string (<harness>[:<model>][#<effort>][@<agent>])' };
  }
  const raw = spec.trim();
  let rest = raw;
  let agent = null;
  let effort = null;

  const atIdx = rest.lastIndexOf('@');
  if (atIdx > 0) {
    agent = rest.slice(atIdx + 1).trim();
    rest = rest.slice(0, atIdx).trim();
    if (!agent || !SAFE_FLAG_VALUE_RE.test(agent)) {
      return { ok: false, error: `Invalid @agent value "${agent}" in actor spec "${raw}"` };
    }
  }

  const hashIdx = rest.lastIndexOf('#');
  if (hashIdx > 0) {
    effort = rest.slice(hashIdx + 1).trim().toLowerCase();
    rest = rest.slice(0, hashIdx).trim();
  }

  const colonIdx = rest.indexOf(':');
  const harness = (colonIdx >= 0 ? rest.slice(0, colonIdx) : rest).trim().toLowerCase();
  const model = colonIdx >= 0 ? rest.slice(colonIdx + 1).trim() : null;

  if (!ALLOWED_HARNESSES.has(harness)) {
    return {
      ok: false,
      error: `Unsupported harness "${harness}" in actor spec "${raw}" (allowed: ${[...ALLOWED_HARNESSES].join('|')})`,
    };
  }
  if (effort !== null) {
    const allowedForHarness = getAllowedEffortsForHarness(harness);
    if (!allowedForHarness.has(effort)) {
      return {
        ok: false,
        error: `Invalid #effort "${effort}" for harness "${harness}" in actor spec "${raw}" (allowed: ${[...allowedForHarness].join('|')})`,
      };
    }
  }
  if (model !== null) {
    if (!model || !SAFE_FLAG_VALUE_RE.test(model)) {
      return { ok: false, error: `Invalid model "${model}" in actor spec "${raw}"` };
    }
  }

  const modelSlug = model ? model.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) : '';
  const actorId = `cli_${harness}${modelSlug ? `_${modelSlug}` : ''}`;
  const actor = {
    harness,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(agent ? { agent } : {}),
    ...(harness === 'codex' ? { sandbox: readOnly ? 'read-only' : 'workspace-write' } : {}),
    read_only: Boolean(readOnly),
  };

  return { ok: true, actor_id: actorId, actor };
}

export function applyCliRoleOverrides(profiles, { workerSpec = null, reviewerSpec = null, explorerSpec = null } = {}) {
  if (!workerSpec && !reviewerSpec && !explorerSpec) {
    return { ok: true, profiles };
  }
  const next = {
    ...profiles,
    actors: { ...(profiles.actors || {}) },
    routes: { ...(profiles.routes || {}) },
    fallback_chains: { ...(profiles.fallback_chains || {}) },
  };

  let workerActorId = null;
  if (workerSpec) {
    const parsed = parseActorSpec(workerSpec, { readOnly: false });
    if (!parsed.ok) return { ok: false, exitCode: 2, error: `Invalid --worker spec: ${parsed.error}` };
    workerActorId = parsed.actor_id;
    const existing = next.actors[parsed.actor_id];
    next.actors[parsed.actor_id] = {
      ...(existing || {}),
      ...parsed.actor,
      read_only: false,
    };
    next.routes['worker-owner'] = {
      T1: parsed.actor_id,
      T2: parsed.actor_id,
      T3: parsed.actor_id,
    };
    if (!next.fallback_chains[parsed.actor_id]) {
      next.fallback_chains[parsed.actor_id] = [];
    }
  }

  if (reviewerSpec) {
    const parsed = parseActorSpec(reviewerSpec, { readOnly: true });
    if (!parsed.ok) return { ok: false, exitCode: 2, error: `Invalid --reviewer spec: ${parsed.error}` };
    // Preserve canonical actor_id so E05 catches identical worker+reviewer overrides while still updating effort/agent/read_only/sandbox.
    const existing = next.actors[parsed.actor_id];
    const workerRouteIds = new Set(Object.values(next.routes?.['worker-owner'] || {}));
    const sharesWorkerActor =
      (workerActorId !== null && workerActorId === parsed.actor_id) ||
      (Boolean(existing) && workerRouteIds.has(parsed.actor_id));
    if (!existing || !sharesWorkerActor) {
      const mergedActor = {
        ...(existing || {}),
        ...parsed.actor,
        read_only: true,
      };
      if (isPlainObject(mergedActor.role_overrides)) {
        const restOverrides = { ...mergedActor.role_overrides };
        delete restOverrides.reviewer;
        if (Object.keys(restOverrides).length > 0) mergedActor.role_overrides = restOverrides;
        else delete mergedActor.role_overrides;
      }
      next.actors[parsed.actor_id] = mergedActor;
    } else {
      const reviewerOverride = {
        ...(parsed.actor.effort ? { effort: parsed.actor.effort } : {}),
        ...(parsed.actor.agent ? { agent: parsed.actor.agent } : {}),
        ...(parsed.actor.sandbox ? { sandbox: parsed.actor.sandbox } : {}),
        read_only: true,
      };
      next.actors[parsed.actor_id] = {
        ...existing,
        role_overrides: {
          ...(isPlainObject(existing.role_overrides) ? existing.role_overrides : {}),
          reviewer: reviewerOverride,
        },
      };
    }
    next.routes.reviewer = {
      T3: parsed.actor_id,
      T4: parsed.actor_id,
    };
    if (!next.fallback_chains[parsed.actor_id]) {
      next.fallback_chains[parsed.actor_id] = [];
    }
  }

  if (explorerSpec) {
    const parsed = parseActorSpec(explorerSpec, { readOnly: true });
    if (!parsed.ok) return { ok: false, exitCode: 2, error: `Invalid --explorer spec: ${parsed.error}` };
    // Namespace explorer actor_id so --explorer never overwrites --worker effort/agent/sandbox
    const explorerActorId = `cli_explorer_${parsed.actor_id.replace(/^cli_/, '')}`;
    next.actors[explorerActorId] = {
      ...parsed.actor,
      read_only: true,
    };
    next.routes.explorer = {
      T1: explorerActorId,
      T2: explorerActorId,
      T3: explorerActorId,
    };
    if (!next.fallback_chains[explorerActorId]) {
      next.fallback_chains[explorerActorId] = [];
    }
  }

  return { ok: true, profiles: next };
}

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

function normalizeRoleKey(role) {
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

export function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 5000,
        shell: false,
      });
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        process.kill(pid, 'SIGKILL');
      }
    }
  } catch {
    // Process may have already exited
  }
}

const REVIEW_LENS = /^(?:#{1,6}\s+)?(?:correctness|scope integrity|verification gap|intent alignment|(?:regression & )?blast radius|security|performance|architecture|simplicity)(?: lens)?(?:\s*[:=–—-]\s*(.*))?$/i;

function isStandaloneVerdictJson(body) {
  try {
    const parsed = JSON.parse(String(body || '').trim());
    return Boolean(
      parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        typeof parsed.verdict === 'string' &&
        ['PASS', 'FAIL', 'INCONCLUSIVE', 'BLOCKED'].includes(parsed.verdict.trim().toUpperCase()),
    );
  } catch {
    return false;
  }
}

function stripReviewNonDecisionRegions(text) {
  const out = [];
  const lines = String(text || '').split(/\r?\n/);
  let fence = '';
  let fenceInfo = '';
  let fenceLines = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (fence) {
      if (line === fence) {
        const body = fenceLines.join('\n');
        const lang = fenceInfo.trim().toLowerCase();
        if ((!lang || lang === 'json') && isStandaloneVerdictJson(body)) {
          out.push(body);
        }
        fence = '';
        fenceInfo = '';
        fenceLines = [];
      } else {
        fenceLines.push(rawLine);
      }
      continue;
    }
    if (line.startsWith('>')) continue;
    const opening = line.match(/^(`{3,}|~{3,})(.*)$/);
    if (opening) {
      fence = opening[1];
      fenceInfo = opening[2] || '';
      fenceLines = [];
      continue;
    }
    out.push(rawLine.replace(/`[^`]*`/g, ''));
  }

  if (fence) {
    out.push(fenceLines.join('\n'));
  }
  return out.join('\n');
}

function isCleanBlockerNegation(statement, labelMatch) {
  const prefix = statement.slice(0, labelMatch.index);
  const tail = labelMatch[1].trim();
  if (/(?:^|[\s(,;–—-])(?:no|zero|0|without|not\s+a)\s+$/i.test(prefix)) {
    return !/^(?:FAIL|BLOCKED|INCONCLUSIVE)\b/i.test(tail);
  }
  if (/^(?:none|n\/a|nil|null|0|\[\s*\]|no\s+blockers?(?:\s+found)?)\.?$/i.test(tail)) {
    return true;
  }
  if (
    /^(?:none|n\/a|0|\[\s*\])(?:\s*[—–:,(-].*)$/i.test(tail) &&
    !/\b(?:except|but|however|fail(?:ed|s|ing)?|broken|missing|bug|issue|error|blocked)\b/i.test(tail)
  ) {
    return true;
  }
  return false;
}

function hasNegativeReview(text) {
  let fence = '';
  let pendingLens = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (fence) {
      if (line === fence) fence = '';
      continue;
    }
    if (line.startsWith('>')) continue;
    const opening = line.match(/^(?:`{3,}|~{3,})/);
    if (opening) {
      fence = opening[0];
      continue;
    }

    // A named lens can put its verdict on the label or the next line.
    const plain = line.replace(/^(?:[-+*]|\d+[.)])\s+/, '').replace(/[*_]/g, '').trim();
    const lens = plain.match(REVIEW_LENS);
    const lensStatus = lens?.[1] ?? (pendingLens ? plain : '');
    if (/^(?:FAIL|BLOCKED|INCONCLUSIVE)\b/i.test(lensStatus)) return true;
    if (plain) pendingLens = Boolean(lens && !lens[1]);

    const statement = plain.replace(/`/g, '').trim();
    if (/^(?:#{1,6}\s+.*?[:=–—-]\s*)?(?:FAIL|BLOCKED|INCONCLUSIVE)(?:$|\s*[:;.=–—-])/i.test(statement)) return true;
    const label = statement.match(/(?:\bblockers?\s*[:=–—-]|\[blockers?\])(.*)$/i);
    if (label && !isCleanBlockerNegation(statement, label)) return true;
  }
  return Boolean(fence); // Never approve a marker inside an unfinished sample.
}

function unescapeJsonUnicode(text) {
  return String(text || '').replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function conflictingApproval(raw, decision, preface, decisionSource = raw) {
  // JSON.parse keeps only the last duplicate key. Count declarations in the
  // terminal decision (including escaped field names) and check non-quoted preface separately.
  const decodedDecision = unescapeJsonUnicode(decisionSource);
  const decisionVerdicts = decodedDecision.match(/"verdict"\s*:|\bVERDICT\s*[:=]/gi) || [];
  const decisionBlockers = decodedDecision.match(/"blockers?"\s*:/gi) || [];
  if (decisionVerdicts.length !== 1 || decisionBlockers.length !== Number(Object.hasOwn(decision, 'blockers'))) {
    return true;
  }
  if (preface) {
    const cleanedPreface = unescapeJsonUnicode(stripReviewNonDecisionRegions(preface));
    if (/"verdict"\s*:|\bVERDICT\s*[:=]|"blockers?"\s*:/i.test(cleanedPreface)) {
      return true;
    }
  }
  return hasNegativeReview(preface) || (typeof decision.summary === 'string' && hasNegativeReview(decision.summary));
}

export function parseReviewVerdictFromText(text) {
  const raw = String(text || '').trim();
  if (!raw) return { verdict: 'INCONCLUSIVE', blockers: [], summary: 'Empty reviewer output' };

  // The review brief asks for a terminal JSON decision. Keep standalone
  // legacy markers, but never approve quoted, ambiguous or partial output.
  const unknown = { verdict: 'INCONCLUSIVE', blockers: [], summary: raw.slice(0, 300) };
  const marker = raw.match(/(?:^|\n)[ \t]*VERDICT[ \t]*[:=][ \t]*(PASS|FAIL|INCONCLUSIVE|BLOCKED)$/i);
  let decision;
  let preface = '';
  let decisionSource = raw;
  if (marker) {
    preface = raw.slice(0, marker.index);
    decisionSource = marker[0];
    decision = { verdict: marker[1] };
  } else {
    // A preceding code sample is not part of the terminal decision.
    const fence = raw.match(/(?:^|\n)[ \t]*```(?:json)?\s*(\{(?:(?!\n[ \t]*```)[\s\S])*\})\s*```$/i);
    try {
      if (fence) {
        preface = raw.slice(0, fence.index);
        decisionSource = fence[1];
      }
      decision = JSON.parse(fence ? fence[1] : raw);
    } catch {
      return unknown;
    }
  }
  if (typeof decision?.verdict !== 'string') return unknown;
  const verdict = decision.verdict.trim().toUpperCase();
  if (!['PASS', 'FAIL', 'INCONCLUSIVE', 'BLOCKED'].includes(verdict)) return unknown;
  const { blockers = [], summary } = decision;
  if (verdict === 'PASS') {
    if (!Array.isArray(blockers) || blockers.length || conflictingApproval(raw, decision, preface, decisionSource)) {
      return { ...unknown, blockers: Array.isArray(blockers) ? blockers : [] };
    }
  }
  return {
    verdict,
    blockers: Array.isArray(blockers) ? blockers : [],
    summary: typeof summary === 'string' ? summary : unknown.summary,
  };
}

export function recordDispatchEvent(ledgerPath, event) {
  if (!isNonEmptyString(ledgerPath)) return null;
  return appendNdjsonAtomicSync(ledgerPath, event);
}

function resolveHarnessExecutable(harness, capabilities = null) {
  const caps = capabilities || detectHostCapabilities();
  const cap = caps?.dispatch_capabilities?.[`${harness}_cli`];
  if (!cap?.path) {
    return { ok: false, code: 'E10_CLI_ABSENT', error: `Harness binary "${harness}" not found on PATH` };
  }
  const direct = resolveDirectExecutableFromShim(cap.path);
  if (!direct) {
    return {
      ok: false,
      code: 'E10_SHIM_UNRESOLVED',
      error: `Refusing to invoke Windows shim "${cap.path}" via cmd.exe; direct executable could not be resolved`,
    };
  }
  return { ok: true, command: direct.command, prefixArgs: direct.prefixArgs, binPath: cap.path };
}

const HARNESS_ALLOWED_API_KEYS = {
  claude: new Set(['ANTHROPIC_API_KEY']),
  codex: new Set(['OPENAI_API_KEY']),
  agy: new Set(['GEMINI_API_KEY', 'GOOGLE_API_KEY']),
  opencode: new Set(['OPENCODE_API_KEY']),
  mock: new Set(),
};

export function buildScrubbedChildEnv(harness, sourceEnv = process.env) {
  const allowedKeys = HARNESS_ALLOWED_API_KEYS[String(harness || '').trim().toLowerCase()] || new Set();
  const clean = {};
  for (const [k, v] of Object.entries(sourceEnv || {})) {
    const upper = k.toUpperCase();
    if (allowedKeys.has(upper)) {
      clean[k] = v;
      continue;
    }
    if (
      /^(?:AWS_|GITHUB_TOKEN$|GH_TOKEN$|DATABASE_URL$|NPM_TOKEN$|NODE_AUTH_TOKEN$|NODE_TEST_CONTEXT$|NODE_TEST_WORKER_ID$)/i.test(k) ||
      /(?:_API_KEY|_SECRET|_TOKEN|_PASSWORD)$/i.test(k)
    ) {
      continue;
    }
    clean[k] = v;
  }
  return clean;
}

function writeLiveStatusSafe(liveStatusPath, payload, { allowedDispatchIds = null, canWrite = null, requireMatchingId = false } = {}) {
  if (!isNonEmptyString(liveStatusPath)) return;
  try {
    if (typeof canWrite === 'function' && !canWrite()) return;
    if (requireMatchingId && Array.isArray(allowedDispatchIds) && allowedDispatchIds.length > 0 && fs.existsSync(liveStatusPath)) {
      try {
        const existing = JSON.parse(fs.readFileSync(liveStatusPath, 'utf8'));
        if (existing && isNonEmptyString(existing.dispatch_id) && !allowedDispatchIds.includes(existing.dispatch_id)) {
          return;
        }
      } catch {
        // overwrite corrupt live file only if caller still holds ownership
      }
    }
    writeFileAtomicSync(liveStatusPath, `${JSON.stringify(payload, null, 2)}\n`);
  } catch {
    // Non-fatal: telemetry watchboard failure must never fail worker execution
  }
}

function spawnMonitoredCli({
  reviewer,
  command,
  args,
  cwd,
  env,
  stdinText = null,
  harness,
  timeoutSec = 900,
  stallTimeoutSec = 180,
  maxTurns = 60,
  onProgress = null,
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    let stdoutTruncated = false;
    let stderrBuf = '';
    let lineRemainder = '';
    let turns = 0;
    let tokensIn = null;
    let tokensOut = null;
    let costUsd = null;
    let finalMessage = '';
    let meaningfulOutput = false;
    let terminationReason = null;
    let infraErrorDetail = null;
    let settled = false;
    let lastProgressAt = 0;
    let lastEventLabel = 'started';

    const emitProgress = (label, force = false) => {
      if (typeof onProgress !== 'function') return;
      const now = Date.now();
      if (!force && now - lastProgressAt < 350) return;
      lastProgressAt = now;
      lastEventLabel = label || lastEventLabel;
      onProgress({
        pid: child.pid || null,
        turns,
        max_turns: maxTurns,
        elapsed_ms: Math.max(0, now - startedAt),
        last_event: lastEventLabel,
        status: terminationReason ? 'terminating' : 'running',
      });
    };

    emitProgress('started', true);

    const killAndMark = (reason, detail = null) => {
      if (terminationReason) return;
      terminationReason = reason;
      if (detail) infraErrorDetail = detail;
      killProcessTree(child.pid);
    };

    const hardTimer = setTimeout(() => killAndMark('timeout', `Exceeded timeout_sec=${timeoutSec}`), Math.max(1, timeoutSec) * 1000);
    let stallTimer = setTimeout(
      () => killAndMark('stalled', `No output activity for stall_timeout_sec=${stallTimeoutSec}`),
      Math.max(1, stallTimeoutSec) * 1000,
    );

    const resetStallTimer = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(
        () => killAndMark('stalled', `No output activity for stall_timeout_sec=${stallTimeoutSec}`),
        Math.max(1, stallTimeoutSec) * 1000,
      );
    };

    const onSignal = () => killAndMark('timeout', 'Interrupted by parent signal');
    registerSignalHandler(onSignal);

    // Provisional text is only meaningful within its own complete turn.
    // Keep the plain legacy format separate from event streams.
    let hasEvents = false;
    let invalidStream = false;
    let pendingResult = false;
    let resultSeen = false;
    let reviewTurnId;
    const hasDecision = (text) => {
      if (!isNonEmptyString(text)) return false;
      const cleaned = stripReviewNonDecisionRegions(text);
      return /"verdict"\s*:|\bVERDICT\s*[:=]/i.test(cleaned) || hasNegativeReview(text);
    };
    const observeReview = (ev) => {
      if (!isNonEmptyString(ev?.type)) {
        invalidStream = true;
        return;
      }
      hasEvents = true;
      const failed = typeof ev.status === 'string' && /^(?:failed|error)$/i.test(ev.status.trim());
      if (ev.is_error || ev.type === 'error' || ev.type === 'turn.failed' ||
          /^error(?:_|$)/i.test(ev.subtype)) invalidStream = true;

      if (harness === 'claude' || harness === 'agy') {
        if (ev.type === 'result' || (harness === 'agy' && ev.type === 'step_finish')) {
          let payload = harness === 'agy' && typeof ev.result !== 'string' ? ev.text : ev.result;
          if (!isNonEmptyString(payload) && isPlainObject(ev.structured_output)) {
            payload = JSON.stringify(ev.structured_output);
          }
          pendingResult = !isNonEmptyString(payload);
          if (failed || resultSeen || (ev.type === 'result' && pendingResult)) invalidStream = true;
          resultSeen = ev.type === 'result' || hasDecision(payload);
        } else if (['assistant', 'turn', 'step_start'].includes(ev.type)) {
          if (resultSeen) invalidStream = true;
          pendingResult = true;
        }
        return;
      }

      const turn = harness === 'codex';
      const message = turn ? ev.type === 'item.completed' && ev.item?.type === 'agent_message' : ev.type === 'text';
      if (turn && (ev.type === 'turn.started' || ev.type === 'turn.completed' || message)) {
        if (ev.type === 'turn.started') reviewTurnId = undefined;
        if (isNonEmptyString(ev.turn_id) || Number.isSafeInteger(ev.turn_id)) {
          if (reviewTurnId !== undefined && reviewTurnId !== ev.turn_id) invalidStream = true;
          reviewTurnId = ev.turn_id;
        }
      }
      if (ev.type === (turn ? 'turn.started' : 'step_start')) {
        if (pendingResult || hasDecision(finalMessage)) invalidStream = true;
        finalMessage = '';
        pendingResult = true;
      } else if (ev.type === (turn ? 'turn.completed' : 'step_finish')) {
        if (failed || !pendingResult) invalidStream = true;
        pendingResult = false;
      } else if (message) {
        const payload = turn ? ev.item.text : ev.part?.text;
        if (!pendingResult) {
          invalidStream = true;
        } else if (!isNonEmptyString(payload)) {
          // Ignore empty/whitespace-only intermediate text chunks without poisoning the stream.
          return;
        } else if (hasDecision(finalMessage)) {
          invalidStream = true;
        }
      }
    };

    const processJsonLine = (trimmed) => {
      if (!trimmed) return;
      if (!trimmed.startsWith('{')) {
        if (reviewer) observeReview(null);
        return;
      }
      const prevTurns = turns;
      try {
        const ev = JSON.parse(trimmed);
        if (reviewer) observeReview(ev);
        if (harness === 'opencode') {
          if (ev.type === 'step_start') {
            turns++;
            if (turns > maxTurns) {
              killAndMark('max_turns', `Reached max_turns=${maxTurns}`);
            }
          } else if (ev.type === 'retry') {
            const errMsg = `${ev.error?.type || ''} ${ev.error?.message || ''}`.trim();
            emitProgress(`retry:${ev.attempt || '?'}`, false);
            if (Number(ev.attempt || 0) >= 3 && !meaningfulOutput) {
              killAndMark('infra_failed', `Provider retry storm (attempt ${ev.attempt}): ${errMsg}`);
            }
          } else if (ev.type === 'error') {
            const errMsg = `${ev.error?.type || ''} ${ev.error?.message || ''}`.trim();
            if (INFRA_ERROR_RE.test(errMsg)) {
              killAndMark('infra_failed', errMsg);
            }
          } else if (ev.type === 'text' && typeof ev.part?.text === 'string' && ev.part.text.trim()) {
            meaningfulOutput = true;
            finalMessage = ev.part.text;
          } else if (ev.type === 'step_finish') {
            const u = ev.part?.tokens || ev.usage;
            if (u) {
              if (typeof u.input === 'number' && u.input > 0) tokensIn = (tokensIn || 0) + u.input;
              if (typeof u.output === 'number' && u.output > 0) tokensOut = (tokensOut || 0) + u.output;
            }
            if (typeof ev.part?.cost === 'number' && ev.part.cost > 0) {
              costUsd = (costUsd || 0) + ev.part.cost;
            }
          }
        } else if (harness === 'codex') {
          if (ev.type === 'turn.started') {
            turns++;
            if (turns > maxTurns) {
              killAndMark('max_turns', `Reached max_turns=${maxTurns}`);
            }
          } else if (ev.type === 'turn.completed' && ev.usage) {
            if (typeof ev.usage.input_tokens === 'number' && ev.usage.input_tokens > 0) {
              tokensIn = (tokensIn || 0) + ev.usage.input_tokens;
            }
            if (typeof ev.usage.output_tokens === 'number' && ev.usage.output_tokens > 0) {
              tokensOut = (tokensOut || 0) + ev.usage.output_tokens;
            }
          } else if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string' && ev.item.text.trim()) {
            meaningfulOutput = true;
            finalMessage = ev.item.text;
          }
        } else if (harness === 'claude') {
          if (ev.type === 'assistant') {
            turns++;
            if (turns > maxTurns) {
              killAndMark('max_turns', `Reached max_turns=${maxTurns}`);
            }
            const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
            const texts = blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text);
            if (texts.length > 0) {
              meaningfulOutput = true;
              finalMessage = texts.join('\n');
            }
          } else if (ev.type === 'result') {
            if (typeof ev.result === 'string' && ev.result.trim()) {
              meaningfulOutput = true;
              finalMessage = ev.result;
            } else if (isPlainObject(ev.structured_output)) {
              meaningfulOutput = true;
              finalMessage = JSON.stringify(ev.structured_output);
            }
            if (ev.usage) {
              if (typeof ev.usage.input_tokens === 'number' && ev.usage.input_tokens > 0) {
                tokensIn = (tokensIn || 0) + ev.usage.input_tokens;
              }
              if (typeof ev.usage.output_tokens === 'number' && ev.usage.output_tokens > 0) {
                tokensOut = (tokensOut || 0) + ev.usage.output_tokens;
              }
            }
            if (typeof ev.total_cost_usd === 'number' && ev.total_cost_usd > 0) {
              costUsd = (costUsd || 0) + ev.total_cost_usd;
            }
            if (ev.is_error && INFRA_ERROR_RE.test(String(ev.result || ''))) {
              killAndMark('infra_failed', String(ev.result || 'claude provider error'));
            }
          }
        } else if (harness === 'agy') {
          if (ev.type === 'assistant' || ev.type === 'turn' || ev.type === 'step_start') {
            turns++;
            if (turns > maxTurns) {
              killAndMark('max_turns', `Reached max_turns=${maxTurns}`);
            }
            const text =
              typeof ev.text === 'string'
                ? ev.text
                : typeof ev.part?.text === 'string'
                  ? ev.part.text
                  : Array.isArray(ev.message?.content)
                    ? ev.message.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
                    : '';
            if (text.trim()) {
              meaningfulOutput = true;
              finalMessage = text;
            }
          } else if (ev.type === 'result' || ev.type === 'step_finish') {
            const resText =
              typeof ev.result === 'string' && ev.result.trim()
                ? ev.result
                : typeof ev.text === 'string' && ev.text.trim()
                  ? ev.text
                  : isPlainObject(ev.structured_output)
                    ? JSON.stringify(ev.structured_output)
                    : '';
            if (resText.trim()) {
              meaningfulOutput = true;
              finalMessage = resText;
            }
            const u = ev.usage || ev.part?.tokens;
            if (u) {
              const inTok = u.input_tokens ?? u.input;
              const outTok = u.output_tokens ?? u.output;
              if (typeof inTok === 'number' && inTok > 0) tokensIn = (tokensIn || 0) + inTok;
              if (typeof outTok === 'number' && outTok > 0) tokensOut = (tokensOut || 0) + outTok;
            }
            const c = ev.total_cost_usd ?? ev.cost ?? ev.part?.cost;
            if (typeof c === 'number' && c > 0) costUsd = (costUsd || 0) + c;
            if (ev.is_error && INFRA_ERROR_RE.test(resText)) {
              killAndMark('infra_failed', resText);
            }
          }
        }
        if (ev.type) {
          emitProgress(turns > prevTurns ? `turn:${turns}` : String(ev.type), turns > prevTurns);
        }
      } catch {
        if (reviewer) observeReview(null);
      }
    };

    child.stdout.on('data', (chunk) => {
      resetStallTimer();
      const text = chunk.toString('utf8');
      if (stdoutBuf.length + text.length > MAX_STDOUT_BUF_CHARS) {
        stdoutTruncated = true;
        stdoutBuf = (stdoutBuf + text).slice(-MAX_STDOUT_BUF_CHARS);
      } else {
        stdoutBuf += text;
      }
      lineRemainder += text;
      const lines = lineRemainder.split(/\r?\n/);
      lineRemainder = lines.pop() ?? '';
      for (const line of lines) {
        processJsonLine(line.trim());
      }
    });

    child.stderr.on('data', (chunk) => {
      resetStallTimer();
      const errText = chunk.toString('utf8');
      if (stderrBuf.length + errText.length > MAX_STDERR_BUF_CHARS) {
        stderrBuf = (stderrBuf + errText).slice(-MAX_STDERR_BUF_CHARS);
      } else {
        stderrBuf += errText;
      }
    });

    if (stdinText !== null && child.stdin) {
      child.stdin.on('error', () => {
        // ignore EPIPE if child exited early
      });
      child.stdin.end(stdinText, 'utf8');
    }

    const finalize = (exitCode, spawnErr = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      clearTimeout(stallTimer);
      unregisterSignalHandler(onSignal);

      if (lineRemainder.trim()) processJsonLine(lineRemainder.trim());
      const durationMs = Math.max(0, Date.now() - startedAt);
      const combinedErr = `${infraErrorDetail || ''}\n${stderrBuf}`.trim();
      const incomplete = reviewer && hasEvents && (invalidStream || pendingResult || !finalMessage);
      const rawBase = incomplete
        ? 'Incomplete or ambiguous review stream'
        : sanitizeSecrets(finalMessage || stdoutBuf);
      const rawTruncated =
        rawBase.length > RAW_FINAL_MESSAGE_MAX_CHARS || (!finalMessage && stdoutTruncated);
      const rawFinalMessage = rawTruncated
        ? rawBase.slice(0, RAW_FINAL_MESSAGE_MAX_CHARS - 12) + '\n[truncated]'
        : rawBase;
      const message = incomplete ? 'Incomplete or ambiguous review stream' : sanitizeSecrets(finalMessage || stdoutBuf.slice(-1000));
      const truncated = message.length > 3000 || (!finalMessage && (stdoutTruncated || stdoutBuf.length > 1000));

      let status = 'ok';
      if (spawnErr) {
        status = 'blocked';
      } else if (terminationReason) {
        status = terminationReason;
      } else if (exitCode !== 0) {
        status = INFRA_ERROR_RE.test(combinedErr) && !meaningfulOutput ? 'infra_failed' : 'failed';
      }

      resolve({
        ok: status === 'ok',
        status,
        exit_code: exitCode,
        turns,
        duration_ms: durationMs,
        tokens_in: toStrictPositiveOrUnavailable(tokensIn),
        tokens_out: toStrictPositiveOrUnavailable(tokensOut),
        cost_usd: toStrictPositiveOrUnavailable(costUsd),
        final_message: truncated ? message.slice(0, 2980) + '\n[truncated]' : message,
        raw_final_message: rawFinalMessage,
        stderr_excerpt: sanitizeSecrets(combinedErr).slice(0, 1000),
        error: spawnErr ? spawnErr.message : infraErrorDetail || null,
      });
    };

    child.on('error', (err) => finalize(2, err));
    child.on('close', (code) => finalize(code ?? 1, null));
  });
}

async function runSingleAttempt({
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
}) {
  const effectiveModel = modelOverride || actor.model || null;

  if (actor.harness === 'mock') {
    const startedAt = Date.now();
    if (typeof mockHandler === 'function') {
      const res = await mockHandler({ actor, model: effectiveModel, cwd, briefPath, briefText });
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

  const env = buildScrubbedChildEnv(actor.harness);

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
  const makeLiveReporter = (dispId, modelUsed, parentDispId = parentDispatchId, { initial = false } = {}) => (prog) => {
    writeLiveStatusSafe(
      liveStatusPath,
      {
        task_id: taskId,
        dispatch_id: dispId,
        parent_dispatch_id: parentDispId || null,
        role,
        tier,
        attempt,
        actor: actorId,
        harness: actor.harness,
        model: modelUsed || null,
        parent_pid: process.pid,
        pid: prog.pid ?? null,
        status: prog.status || 'running',
        turns: prog.turns ?? 0,
        max_turns: prog.max_turns ?? actor.max_turns ?? 60,
        elapsed_ms: prog.elapsed_ms ?? 0,
        last_event: prog.last_event || 'running',
        started_at: startedAtIso,
        updated_at: new Date().toISOString(),
      },
      { allowedDispatchIds: ownedIds, canWrite: shouldContinue, requireMatchingId: !initial },
    );
  };
  const finalizeLiveStatus = (dispId, modelUsed, res, parentDispId = parentDispatchId) => {
    writeLiveStatusSafe(
      liveStatusPath,
      {
        task_id: taskId,
        dispatch_id: dispId,
        parent_dispatch_id: parentDispId || null,
        role,
        tier,
        attempt,
        actor: actorId,
        harness: actor.harness,
        model: modelUsed || null,
        pid: null,
        status: res.status,
        turns: res.turns ?? 0,
        max_turns: actor.max_turns ?? 60,
        elapsed_ms: res.duration_ms ?? 0,
        last_event: res.status,
        started_at: startedAtIso,
        updated_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
      },
      { allowedDispatchIds: ownedIds, canWrite: shouldContinue, requireMatchingId: true },
    );
  };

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
