import fs from 'node:fs';
import path from 'node:path';
import { routePreflight } from './trigger-lint.mjs';

function slugifyPrompt(prompt) {
  const slug = String(prompt || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 42)
    .replace(/-+$/, '');
  return slug || 'task-contract';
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
    repoDir: resolvedRepo,
    host,
    skipHostProbe: !host,
  });

  const contractId =
    typeof id === 'string' && /^[a-z0-9][a-z0-9._-]*$/.test(id.trim())
      ? id.trim()
      : `${preflight.route}-${slugifyPrompt(cleanPrompt)}`;

  const readOnly = preflight.write_allowed === false;
  const endpoint = preflight.endpoint || (readOnly ? 'explain' : 'implement-and-verify');
  const allowMerge = endpoint === 'merged' || endpoint === 'deployed';
  const allowDeploy = endpoint === 'deployed';

  const contract = {
    id: contractId,
    revision: 1,
    intent: cleanPrompt,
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
      allow_write: !readOnly,
      allow_merge: allowMerge,
      allow_deploy: allowDeploy,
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

  if (!dryRun) {
    fs.mkdirSync(path.dirname(targetOut), { recursive: true });
    fs.writeFileSync(targetOut, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');
  }

  const durationMs = Number((performance.now() - startedAt).toFixed(2));
  return {
    ok: true,
    exitCode: 0,
    saved: !dryRun,
    ...(dryRun ? { dry_run: true, would_write: targetOut } : { contract_file: targetOut }),
    duration_ms: durationMs,
    route: preflight.route,
    rigor: preflight.rigor,
    clarification_needed: preflight.clarification_needed,
    ambiguity_reasons: preflight.ambiguity_reasons,
    contract,
  };
}
