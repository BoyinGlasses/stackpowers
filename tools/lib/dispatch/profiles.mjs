import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomicSync } from '../store-lock.mjs';
import {
  PACKAGE_ROOT, ALLOWED_HARNESSES, SAFE_FLAG_VALUE_RE, FORBIDDEN_SECRET_KEY_RE,
  getAllowedEffortsForHarness, isPlainObject, isNonEmptyString,
} from './helpers.mjs';

export function scanForbiddenSecretKeys(obj, prefix = '', errors = []) {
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

export function readJsonIfExists(filePath) {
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

export function loadBuiltInPreset(presetName = 'opencode-codex') {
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
