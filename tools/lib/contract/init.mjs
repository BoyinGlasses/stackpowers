import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { contractIntentDigest } from '../contract-identity.mjs';
import { ENDPOINT_ORDER } from '../authority.mjs';
import { inspectPromptAuthority, routePreflight } from '../trigger-lint.mjs';
import { readStoredBaseSha, resolveRepoBaseSha, resolveSpCliCommand } from './git-meta.mjs';
import { inferAllowedPaths, inspectPolyglotRepo, normalizePathList } from './repo-inspect.mjs';
import { archiveClosedContract, writeFileAtomic } from './lifecycle.mjs';
import { guardCliWritePath, readReplaceableClosedContract } from '../verifier/out-path.mjs';

const VALID_ROUTES = [
  'investigation',
  'review-only',
  'feature',
  'bug-fix',
  'refactor',
  'performance',
  'verifier-maintenance',
  'workflow-eval',
  'program-orchestration',
  'autonomous-run',
  'pr-finishing',
];
const READ_ONLY_ROUTES = new Set(['investigation', 'review-only']);
const WRITABLE_VERIFIED_ROUTES = new Set(['feature', 'bug-fix', 'refactor', 'performance']);
const VALID_RIGORS = ['direct', 'verified', 'engineered', 'orchestrated', 'product-engineering'];
const READ_ONLY_ENDPOINTS = new Set(['explain', 'plan', 'review']);

// Pre-warm OpenSSL SHA-256 and V8 Windows timezone init at module load (zero I/O).
createHash('sha256').update('').digest('hex');
new Date(0).toISOString();

function detectStarterVerifierDriver(resolvedRepo) {
  if (!resolvedRepo) return null;
  const verifyDir = path.join(resolvedRepo, '.stackpowers', 'verify');
  try {
    if (!fs.statSync(verifyDir, { throwIfNoEntry: false })?.isDirectory()) return null;
    const files = fs
      .readdirSync(verifyDir, { withFileTypes: true })
      .filter((ent) => ent.isFile() && ent.name.endsWith('.mjs') && !ent.name.startsWith('.'))
      .map((ent) => ent.name)
      .sort((a, b) => a.localeCompare(b));
    if (files.length === 0) return null;
    const preferred = files.includes('node.mjs') ? 'node.mjs' : files[0];
    return `.stackpowers/verify/${preferred}`;
  } catch {
    return null;
  }
}

function slugifyPrompt(prompt) {
  const slug = String(prompt || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 42)
    .replace(/-+$/, '');
  const digest = contractIntentDigest(prompt).split(':')[1].slice(0, 16);
  return `${slug || 'task-contract'}-${digest}`;
}

export function initContract({
  prompt = '',
  repoDir = null,
  host = null,
  id = null,
  owner = 'worker-1',
  outPath = null,
  dryRun = false,
  baseSha = undefined,
  route = null,
  endpoint = null,
  allowPaths = null,
  deniedPaths = null,
  driver = null,
  rigor = null,
  saveReadonly = false,
  treeEquivalence = false,
} = {}) {
  const startedAt = performance.now();
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) {
    const cliCmd = resolveSpCliCommand(repoDir);
    return {
      ok: false,
      exitCode: 2,
      saved: false,
      error: 'contract init requires a non-empty --prompt <text>',
      hint: `${cliCmd} contract init --prompt "Fix CSV quote escaping bug" --repo . --json`,
    };
  }

  const failUsage = (error) => ({ ok: false, exitCode: 2, saved: false, error });

  if (typeof treeEquivalence !== 'boolean') {
    return failUsage('Invalid --tree-equivalence: value must be true or false');
  }

  const explicitRoute = route == null ? null : String(route).trim();
  if (explicitRoute !== null && !VALID_ROUTES.includes(explicitRoute)) {
    return failUsage(`Invalid --route "${explicitRoute}": expected one of ${VALID_ROUTES.join('|')}`);
  }
  const explicitEndpoint = endpoint == null ? null : String(endpoint).trim();
  if (explicitEndpoint !== null && !ENDPOINT_ORDER.includes(explicitEndpoint)) {
    return failUsage(`Invalid --endpoint "${explicitEndpoint}": expected one of ${ENDPOINT_ORDER.join('|')}`);
  }
  const explicitRigor = rigor == null ? null : String(rigor).trim();
  if (explicitRigor !== null && !VALID_RIGORS.includes(explicitRigor)) {
    return failUsage(`Invalid --rigor "${explicitRigor}": expected one of ${VALID_RIGORS.join('|')}`);
  }
  const explicitDriver = driver == null ? null : String(driver).trim();
  if (explicitDriver !== null && !explicitDriver) {
    return failUsage('Invalid --driver: value must be non-empty');
  }
  const explicitAllowPaths = allowPaths == null ? null : normalizePathList(allowPaths);
  if (explicitAllowPaths !== null && explicitAllowPaths.length === 0) {
    return failUsage('Invalid --allow-paths: provide at least one path or glob');
  }
  const explicitDeniedPaths = deniedPaths == null ? null : normalizePathList(deniedPaths);
  if (explicitDeniedPaths !== null && explicitDeniedPaths.length === 0) {
    return failUsage('Invalid --denied-paths: provide at least one path or glob');
  }

  const hasExplicitRoute = explicitRoute !== null;
  const hasExplicitEndpoint = explicitEndpoint !== null;
  if (hasExplicitRoute && hasExplicitEndpoint && READ_ONLY_ROUTES.has(explicitRoute) !== READ_ONLY_ENDPOINTS.has(explicitEndpoint)) {
    return failUsage(`E15: Conflicting --route "${explicitRoute}" and --endpoint "${explicitEndpoint}"`);
  }

  const resolvedRepo = repoDir ? path.resolve(repoDir) : null;
  if (resolvedRepo && !fs.statSync(resolvedRepo, { throwIfNoEntry: false })?.isDirectory()) {
    return failUsage(`Repository directory does not exist: ${repoDir}`);
  }

  const preflight = routePreflight({
    prompt: cleanPrompt,
    repoDir: resolvedRepo || process.cwd(),
    host,
    skipHostProbe: !host,
  });

  const requestedReadOnly =
    (hasExplicitEndpoint && READ_ONLY_ENDPOINTS.has(explicitEndpoint)) ||
    (hasExplicitRoute && READ_ONLY_ROUTES.has(explicitRoute));
  const requestedWritable =
    (hasExplicitEndpoint && !READ_ONLY_ENDPOINTS.has(explicitEndpoint)) ||
    (hasExplicitRoute && !READ_ONLY_ROUTES.has(explicitRoute));

  let effectiveRoute = preflight.route;
  let effectiveEndpoint = preflight.endpoint;
  let effectiveAuthority = { ...preflight.authority };
  let clarificationNeeded = preflight.clarification_needed;
  const ambiguityReasons = [...preflight.ambiguity_reasons];

  if (requestedReadOnly) {
    effectiveEndpoint = explicitEndpoint || (explicitRoute === 'review-only' ? 'review' : 'explain');
    effectiveRoute = explicitRoute || (effectiveEndpoint === 'review' ? 'review-only' : 'investigation');
    effectiveAuthority = { allow_write: false, allow_merge: false, allow_deploy: false };
  } else if (requestedWritable || saveReadonly) {
    const guard = inspectPromptAuthority(cleanPrompt, resolvedRepo || process.cwd());
    if (requestedWritable) {
      if (guard.pendingApproval) {
        return failUsage(guard.reason || 'E13: Explicit flags cannot override pending approval.');
      }
      if (guard.conflict || preflight.authority_conflict) {
        return failUsage(preflight.authority_conflict || guard.reason || 'E15/E13: Explicit flags cannot override conflicting instructions.');
      }
      if (guard.readOnlyLimit) {
        return failUsage('E15: Explicit writable flags cannot override a read-only prompt or prohibition.');
      }
      if (explicitEndpoint === 'merged' && !preflight.authority.allow_merge) {
        return failUsage('E13: Explicit --endpoint merged cannot exceed prompt merge authority.');
      }
      if (explicitEndpoint === 'deployed' && (!preflight.authority.allow_merge || !preflight.authority.allow_deploy)) {
        return failUsage('E13: Explicit --endpoint deployed cannot exceed prompt deploy authority.');
      }
      if (!preflight.authority.allow_write && !guard.neutral) {
        return failUsage(guard.reason || 'E13/E15: Explicit writable flags cannot override prompt authority ceiling.');
      }
      if (!preflight.authority.allow_write && guard.neutral) {
        effectiveAuthority = { allow_write: true, allow_merge: false, allow_deploy: false };
        clarificationNeeded = false;
      }
      effectiveEndpoint = explicitEndpoint || (preflight.authority.allow_write ? preflight.endpoint : 'implement-and-verify');
      effectiveRoute = explicitRoute || (READ_ONLY_ROUTES.has(preflight.route) ? 'feature' : preflight.route);
    }
    if (saveReadonly && effectiveAuthority.allow_write) {
      return failUsage('E15: --save-readonly requires a read-only prompt or --endpoint explain|plan|review.');
    }
  }

  const polyRepo = resolvedRepo ? inspectPolyglotRepo(resolvedRepo) : null;
  const mergedSignals = [...new Set([...(preflight.repo_context?.signals || []), ...(polyRepo?.signals || [])])];
  const baseRigor =
    hasExplicitRoute && WRITABLE_VERIFIED_ROUTES.has(explicitRoute) && preflight.rigor === 'direct'
      ? 'verified'
      : preflight.rigor;
  const effectiveRigor = explicitRigor || baseRigor;

  const explicitId = typeof id === 'string' && /^[a-z0-9][a-z0-9._-]*$/.test(id.trim()) ? id.trim() : null;

  const readOnly = !effectiveAuthority.allow_write;
  const shouldSaveReadonly = Boolean(saveReadonly) || (hasExplicitEndpoint && READ_ONLY_ENDPOINTS.has(explicitEndpoint));

  const targetOut = outPath
    ? path.resolve(outPath)
    : path.join(resolvedRepo || process.cwd(), '.stackpowers', 'contract.json');

  const existingClosed = readReplaceableClosedContract(targetOut);
  const storedBaseSha =
    baseSha !== undefined
      ? (typeof baseSha === 'string' && baseSha.trim() ? baseSha.trim() : null)
      : (outPath && !existingClosed ? readStoredBaseSha(targetOut) : undefined) ??
        (preflight.active_contract && resolvedRepo
          ? readStoredBaseSha(path.join(resolvedRepo, '.stackpowers', 'contract.json'))
          : undefined);
  const resolvedBaseSha = storedBaseSha !== undefined ? storedBaseSha : resolveRepoBaseSha(resolvedRepo);

  const allowedPaths = readOnly
    ? []
    : (explicitAllowPaths || inferAllowedPaths(cleanPrompt, resolvedRepo, polyRepo, { route: effectiveRoute }));
  const effectiveDriver = explicitDriver || (!readOnly ? detectStarterVerifierDriver(resolvedRepo) : null);

  const contract = {
    id: explicitId || `${effectiveRoute}-${slugifyPrompt(cleanPrompt)}`,
    revision: 1,
    intent: cleanPrompt,
    ...(explicitId ? { intent_digest: contractIntentDigest(cleanPrompt) } : {}),
    goal: cleanPrompt,
    non_goals: [
      'No unrequested abstractions, speculative registries, or out-of-scope refactors (E02, E29)',
    ],
    invariants: [
      'Existing public contracts, tests, and access-control guards remain intact (E05, E20)',
    ],
    acceptance: [
      readOnly
        ? `Deliver accurate ${effectiveEndpoint} output grounded in repository evidence with zero product writes (E15)`
        : `Real product path satisfies "${cleanPrompt}" and passes fresh HEAD verification (E06, E07)`,
      ...(preflight.quality_constraints?.includes('performance')
        ? ['Record the representative workload and measured baseline before claiming that the performance constraint is met (E18).']
        : []),
    ],
    verification: {
      strategy: readOnly ? 'read-only-evidence' : 'cli',
      ...(effectiveDriver ? { driver: effectiveDriver } : {}),
      independent_required: effectiveRigor === 'engineered' || effectiveRigor === 'product-engineering',
      ...(treeEquivalence ? { tree_equivalence: true } : {}),
    },
    scope: {
      rule: readOnly ? 'read-only (zero product writes)' : 'authorized paths only',
      allowed_paths: allowedPaths,
      ...(explicitDeniedPaths ? { denied_paths: explicitDeniedPaths } : {}),
      forbidden_writes: readOnly,
    },
    endpoint: effectiveEndpoint,
    authority: {
      ...effectiveAuthority,
      allow_gate_change: false,
      owner: owner || 'worker-1',
    },
    budget: {
      max_retries: 2,
      stop_on_blocked: true,
    },
    base_sha: resolvedBaseSha,
    route: effectiveRoute,
    rigor: effectiveRigor,
    created_at: new Date().toISOString(),
  };

  let saved = false;
  let error = null;
  let hint = null;
  let guardCode = null;
  let guardVerdict = null;
  let archivedContractPath = null;
  if (preflight.authority_conflict) {
    if (dryRun) hint = preflight.authority_conflict;
    else error = preflight.authority_conflict;
  } else if (!dryRun && !(readOnly && !shouldSaveReadonly)) {
    const guard = guardCliWritePath(targetOut, {
      repoDir: resolvedRepo,
      allowNewContractInit: true,
      toolName: 'sp contract init',
    });
    if (!guard.ok) {
      error = guard.error;
      guardCode = guard.code;
      guardVerdict = guard.verdict;
    } else if (preflight.active_contract) {
      error = 'An active contract already exists. Close or revise it instead of reinitializing.';
    } else {
      const targetStat = fs.lstatSync(targetOut, { throwIfNoEntry: false });
      if (!targetStat) {
        try {
          fs.mkdirSync(path.dirname(targetOut), { recursive: true });
          fs.writeFileSync(targetOut, `${JSON.stringify(contract, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
          saved = true;
        } catch (cause) {
          if (cause.code !== 'EEXIST') throw cause;
          error = 'A contract output already exists. Choose a new path; initialization only replaces a valid closed contract.';
        }
      } else {
        const replaceableClosed = readReplaceableClosedContract(targetOut);
        if (!replaceableClosed) {
          error = 'A contract output already exists. Choose a new path; initialization only replaces a valid closed contract.';
        } else {
          try {
            const archiveResult = archiveClosedContract(targetOut, replaceableClosed);
            archivedContractPath = archiveResult.archivePath;
            writeFileAtomic(targetOut, `${JSON.stringify(contract, null, 2)}\n`, '.contract.init');
            saved = true;
          } catch (cause) {
            error = `Failed to archive closed contract before reinitializing: ${cause.message}`;
          }
        }
      }
    }
  } else if (preflight.active_contract) {
    const message = 'An active contract already exists. Close or revise it instead of reinitializing.';
    if (dryRun) hint = message;
    else error = message;
  } else if (readOnly && !shouldSaveReadonly) {
    hint = 'Read-only proposal. No active contract: report missing evidence and continue without writing files.';
  }

  const durationMs = Number((performance.now() - startedAt).toFixed(2));
  return {
    ok: !error,
    exitCode: error ? 2 : 0,
    ...(guardVerdict ? { verdict: guardVerdict } : {}),
    ...(guardCode ? { code: guardCode } : {}),
    saved,
    ...(error ? { error } : {}),
    ...(hint ? { hint } : {}),
    ...(dryRun ? { dry_run: true, would_write: hint ? null : targetOut } : {}),
    ...(saved ? { contract_file: targetOut } : {}),
    ...(archivedContractPath ? { archived_contract: archivedContractPath } : {}),
    duration_ms: durationMs,
    route: effectiveRoute,
    rigor: effectiveRigor,
    clarification_needed: clarificationNeeded,
    ambiguity_reasons: ambiguityReasons,
    repo_context: {
      ...(preflight.repo_context || {}),
      ecosystems: polyRepo?.ecosystems || [],
      manifests: polyRepo?.manifests || [],
      workspace_dirs: polyRepo?.workspace_dirs || [],
      python_packages: polyRepo?.python_packages || [],
      signals: mergedSignals,
    },
    contract,
  };
}
