import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { contractIntentDigest } from './contract-identity.mjs';
import { routePreflight } from './trigger-lint.mjs';

const HEX_SHA_RE = /^[0-9a-f]{40,64}$/i;
const PLUGIN_SP_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'sp.mjs');

function canonicalRealPath(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function sameFilePath(a, b) {
  const ca = canonicalRealPath(a);
  const cb = canonicalRealPath(b);
  return process.platform === 'win32' ? ca.toLowerCase() === cb.toLowerCase() : ca === cb;
}

function formatNodeCli(cliPath) {
  const clean = String(cliPath || '').trim();
  if (!clean) return 'node bin/sp.mjs';
  if (/^node(?:\.exe)?\s+/i.test(clean)) return clean;
  const normalized = clean.replace(/\\/g, '/');
  return /\s/.test(normalized) ? `node "${normalized}"` : `node ${normalized}`;
}

export function resolveSpCliCommand(repoDir = null, env = process.env) {
  const envCli = typeof env?.STACKPOWERS_CLI === 'string' ? env.STACKPOWERS_CLI.trim() : '';
  if (envCli) return formatNodeCli(envCli);
  const baseDir = repoDir ? path.resolve(repoDir) : process.cwd();
  const localBin = path.join(baseDir, 'bin', 'sp.mjs');
  if (fs.existsSync(localBin) && sameFilePath(localBin, PLUGIN_SP_BIN)) {
    return 'node bin/sp.mjs';
  }
  return formatNodeCli(PLUGIN_SP_BIN);
}

function readPackedRef(gitDir, refRel) {
  try {
    const packedPath = path.join(gitDir, 'packed-refs');
    if (!fs.existsSync(packedPath)) return null;
    const raw = fs.readFileSync(packedPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const spaceIdx = line.indexOf(' ');
      if (spaceIdx <= 0) continue;
      const sha = line.slice(0, spaceIdx).trim();
      const ref = line.slice(spaceIdx + 1).trim();
      if (ref === refRel && HEX_SHA_RE.test(sha)) return sha;
    }
  } catch {
    // ignore packed-refs read errors
  }
  return null;
}

function findGitMetadata(startDir) {
  if (!startDir) return null;
  let dir = path.resolve(startDir);
  while (true) {
    const dotGit = path.join(dir, '.git');
    const stat = fs.statSync(dotGit, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      return { gitDir: dotGit, commonDir: dotGit, worktreeRoot: dir };
    }
    if (stat?.isFile()) {
      try {
        const raw = fs.readFileSync(dotGit, 'utf8').trim();
        const match = raw.match(/^gitdir:\s*(.+)$/i);
        if (match) {
          const gitDir = path.resolve(dir, match[1].trim());
          let commonDir = gitDir;
          const commonFile = path.join(gitDir, 'commondir');
          if (fs.existsSync(commonFile)) {
            const rel = fs.readFileSync(commonFile, 'utf8').trim();
            if (rel) commonDir = path.resolve(gitDir, rel);
          }
          return { gitDir, commonDir, worktreeRoot: dir };
        }
      } catch {
        return null;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function resolveRepoBaseSha(repoDir) {
  if (!repoDir) return null;
  const absRepo = path.resolve(repoDir);
  const meta = findGitMetadata(absRepo);
  if (!meta) return null;
  try {
    const headRaw = fs.readFileSync(path.join(meta.gitDir, 'HEAD'), 'utf8').trim();
    if (HEX_SHA_RE.test(headRaw)) return headRaw;
    if (headRaw.startsWith('ref:')) {
      const refRel = headRaw.slice(4).trim();
      for (const base of [meta.gitDir, meta.commonDir]) {
        if (!base) continue;
        const refPath = path.join(base, refRel);
        if (fs.existsSync(refPath)) {
          const sha = fs.readFileSync(refPath, 'utf8').trim();
          if (HEX_SHA_RE.test(sha)) return sha;
        }
        const packed = readPackedRef(base, refRel);
        if (packed) return packed;
      }
    }
  } catch {
    // fall back to git rev-parse
  }
  try {
    const out = execFileSync('git', ['-C', absRepo, 'rev-parse', '--verify', '--quiet', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      shell: false,
    }).trim();
    return HEX_SHA_RE.test(out) ? out : null;
  } catch {
    return null;
  }
}

function readStoredBaseSha(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.hasOwn(parsed, 'base_sha')) {
      return typeof parsed.base_sha === 'string' && parsed.base_sha.trim() ? parsed.base_sha.trim() : null;
    }
  } catch {
    // ignore unreadable existing contract
  }
  return undefined;
}

export function loadContract(contractPath) {
  const absPath = path.resolve(contractPath);
  const parsed = JSON.parse(fs.readFileSync(absPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid contract JSON at ${absPath}`);
  }
  return parsed;
}

export function reviseContract({
  contract = null,
  contractPath = null,
  updates = {},
  save = false,
} = {}) {
  const existing = contract || (contractPath ? loadContract(contractPath) : null);
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
    throw new Error('reviseContract requires an existing contract object or contractPath');
  }
  const patch = updates && typeof updates === 'object' && !Array.isArray(updates) ? updates : {};
  const nextRevision =
    Number.isInteger(patch.revision) && patch.revision >= (existing.revision || 1)
      ? patch.revision
      : (Number.isInteger(existing.revision) ? existing.revision : 1) + 1;

  const revised = {
    ...existing,
    ...patch,
    id: existing.id,
    revision: nextRevision,
  };
  // Never advance or drop an already-recorded base_sha during contract revision.
  if (Object.hasOwn(existing, 'base_sha')) {
    revised.base_sha = existing.base_sha;
  }

  if (save && contractPath) {
    const absPath = path.resolve(contractPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, `${JSON.stringify(revised, null, 2)}\n`, 'utf8');
  }
  return revised;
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
  baseSha = undefined,
} = {}) {
  const startedAt = performance.now();
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) {
    const cliCmd = resolveSpCliCommand(repoDir);
    return {
      ok: false,
      exitCode: 2,
      error: 'contract init requires a non-empty --prompt <text>',
      hint: `${cliCmd} contract init --prompt "Fix CSV quote escaping bug" --repo . --json`,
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

  const targetOut = outPath
    ? path.resolve(outPath)
    : path.join(resolvedRepo || process.cwd(), '.stackpowers', 'contract.json');

  const storedBaseSha =
    baseSha !== undefined
      ? (typeof baseSha === 'string' && baseSha.trim() ? baseSha.trim() : null)
      : (outPath ? readStoredBaseSha(targetOut) : undefined) ??
        (preflight.active_contract && resolvedRepo
          ? readStoredBaseSha(path.join(resolvedRepo, '.stackpowers', 'contract.json'))
          : undefined);
  const resolvedBaseSha = storedBaseSha !== undefined ? storedBaseSha : resolveRepoBaseSha(resolvedRepo);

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
    base_sha: resolvedBaseSha,
    route: preflight.route,
    rigor: preflight.rigor,
    created_at: new Date().toISOString(),
  };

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
