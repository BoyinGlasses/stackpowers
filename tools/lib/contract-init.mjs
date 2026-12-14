import fs from 'node:fs';
import path from 'node:path';
import { contractIntentDigest } from './contract-identity.mjs';
import { routePreflight } from './trigger-lint.mjs';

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

function inferAllowedPaths(prompt, repoDir) {
  const paths = [];
  for (const m of String(prompt || '').matchAll(/\b([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.*-]+)+)\b/g)) {
    if (!m[1].startsWith('http')) paths.push(m[1]);
  }
  if (paths.length > 0) return [...new Set(paths)];
  if (repoDir) {
    try {
      const topSet = new Set(fs.readdirSync(repoDir));
      const candidates = ['src/**', 'lib/**', 'app/**', 'tools/**', 'bin/**', 'tests/**', 'test/**', 'verify/**'];
      const found = candidates.filter((pat) => topSet.has(pat.split('/')[0]));
      if (found.length > 0) return found;
    } catch {
      // fall back to wildcard
    }
  }
  return ['**'];
}

export function initContract({
  prompt = '',
  repoDir = null,
  host = null,
  id = null,
  owner = 'worker-1',
  outPath = null,
  dryRun = false,
} = {}) {
  const startedAt = performance.now();
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) {
    return {
      ok: false,
      exitCode: 2,
      error: 'contract init requires a non-empty --prompt <text>',
      hint: 'node bin/sp.mjs contract init --prompt "Fix CSV quote escaping bug" --repo . --json',
    };
  }

  const resolvedRepo = repoDir ? path.resolve(repoDir) : null;
  if (resolvedRepo && (!fs.existsSync(resolvedRepo) || !fs.statSync(resolvedRepo).isDirectory())) {
    return {
      ok: false,
      exitCode: 2,
      error: `Repository directory does not exist: ${repoDir}`,
    };
  }

  const preflight = routePreflight({
    prompt: cleanPrompt,
    repoDir: resolvedRepo || process.cwd(),
    host,
    skipHostProbe: !host,
  });

  const explicitId = typeof id === 'string' && /^[a-z0-9][a-z0-9._-]*$/.test(id.trim()) ? id.trim() : null;

  const { endpoint, authority } = preflight;
  const readOnly = !authority.allow_write;

  const contract = {
    id: explicitId || `${preflight.route}-${slugifyPrompt(cleanPrompt)}`,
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
        ? `Deliver accurate ${endpoint} output grounded in repository evidence with zero product writes (E15)`
        : `Real product path satisfies "${cleanPrompt}" and passes fresh HEAD verification (E06, E07)`,
      ...(preflight.quality_constraints?.includes('performance')
        ? ['Record the representative search workload and measured baseline before claiming that the speed constraint is met (E18).']
        : []),
    ],
    verification: {
      strategy: readOnly ? 'read-only-evidence' : 'cli',
      independent_required: preflight.rigor === 'engineered' || preflight.rigor === 'product-engineering',
    },
    scope: {
      rule: readOnly ? 'read-only (zero product writes)' : 'authorized paths only',
      allowed_paths: readOnly ? [] : inferAllowedPaths(cleanPrompt, resolvedRepo),
      forbidden_writes: readOnly,
    },
    endpoint,
    authority: {
      ...authority,
      allow_gate_change: false,
      owner: owner || 'worker-1',
    },
    budget: {
      max_retries: 2,
      stop_on_blocked: true,
    },
    route: preflight.route,
    rigor: preflight.rigor,
    created_at: new Date().toISOString(),
  };

  const targetOut = outPath
    ? path.resolve(outPath)
    : path.join(resolvedRepo || process.cwd(), '.stackpowers', 'contract.json');

  let saved = false;
  let error = null;
  let hint = null;
  if (preflight.authority_conflict) {
    if (dryRun) hint = preflight.authority_conflict;
    else error = preflight.authority_conflict;
  } else if (readOnly) {
    hint = preflight.active_contract
      ? 'Read-only proposal. Existing task state was not changed.'
      : 'Read-only proposal. No active contract: report missing evidence and continue without writing files.';
  } else if (preflight.active_contract) {
    const message = 'An active contract already exists. Review and explicitly revise it instead of reinitializing.';
    if (dryRun) hint = message;
    else error = message;
  } else if (!dryRun) {
    try {
      fs.mkdirSync(path.dirname(targetOut), { recursive: true });
      fs.writeFileSync(targetOut, `${JSON.stringify(contract, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      saved = true;
    } catch (cause) {
      if (cause.code !== 'EEXIST') throw cause;
      error = 'A contract output already exists. Choose a new path; initialization never replaces a file.';
    }
  }

  const durationMs = Number((performance.now() - startedAt).toFixed(2));
  return {
    ok: !error,
    exitCode: error ? 2 : 0,
    saved,
    ...(error ? { error } : {}),
    ...(hint ? { hint } : {}),
    ...(dryRun ? { dry_run: true, would_write: hint ? null : targetOut } : {}),
    ...(saved ? { contract_file: targetOut } : {}),
    duration_ms: durationMs,
    route: preflight.route,
    rigor: preflight.rigor,
    clarification_needed: preflight.clarification_needed,
    ambiguity_reasons: preflight.ambiguity_reasons,
    contract,
  };
}
