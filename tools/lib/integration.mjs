import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkFreshness, resolveContractOwner, resolveContractOwners, resolveGitHead, validateReceipt } from './evidence.mjs';
import { normalizeWorktreeKey } from './task-graph.mjs';

export const ENDPOINT_ORDER = [
  'explain',
  'plan',
  'review',
  'implement-and-verify',
  'accepted',
  'merge-ready',
  'merged',
  'deployed',
];

const ENDPOINT_RANK = new Map(ENDPOINT_ORDER.map((ep, idx) => [ep, idx]));
const RECEIPT_REQUIRED_ENDPOINTS = new Set(['merge-ready', 'merged', 'deployed']);

const PASS_STATUSES = new Set(['pass', 'passing', 'passed', 'success', 'succeeded', 'ok', 'green']);
const FAIL_STATUSES = new Set([
  'fail',
  'failing',
  'failed',
  'failure',
  'error',
  'errored',
  'cancelled',
  'canceled',
  'timed_out',
  'timeout',
  'red',
  'action_required',
]);
const PENDING_STATUSES = new Set(['pending', 'queued', 'in_progress', 'running', 'waiting', 'requested']);

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

export function endpointRank(endpoint) {
  if (!isNonEmptyString(endpoint)) return -1;
  const idx = ENDPOINT_RANK.get(endpoint.trim());
  return idx === undefined ? -1 : idx;
}

function minEndpoint(a, b) {
  const ra = endpointRank(a);
  const rb = endpointRank(b);
  if (ra < 0) return b;
  if (rb < 0) return a;
  return ra <= rb ? a : b;
}

function runGit(repoDir, args) {
  try {
    const stdout = execFileSync('git', ['-C', path.resolve(repoDir), ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
      shell: false,
    });
    return { ok: true, status: 0, stdout: stdout.trim(), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: String(err.stdout || '').trim(),
      stderr: String(err.stderr || '').trim() || err.message,
    };
  }
}

export function resolveAuthority({ authority = null, contract = null } = {}) {
  let explicitCap = null;
  if (authority !== null && authority !== undefined) {
    if (typeof authority !== 'string' || endpointRank(authority) < 0) {
      return {
        ok: false,
        error: `Invalid --authority "${authority}": expected one of ${ENDPOINT_ORDER.join('|')}`,
        allowed_endpoint: null,
      };
    }
    const trimmedAuth = authority.trim();
    explicitCap = trimmedAuth === 'implement-and-verify' ? 'accepted' : trimmedAuth;
  }

  let contractCap = null;
  if (contract && typeof contract === 'object') {
    let endpointCap = null;
    if (isNonEmptyString(contract.endpoint) && endpointRank(contract.endpoint) >= 0) {
      const ep = contract.endpoint.trim();
      const hasExplicitMergeObj =
        typeof contract.authority === 'object' &&
        contract.authority !== null &&
        !Array.isArray(contract.authority) &&
        contract.authority.allow_merge === true &&
        contract.authority.allow_write !== false;
      if ((ep === 'implement-and-verify' || ep === 'accepted') && hasExplicitMergeObj) {
        endpointCap = 'merged';
      } else {
        endpointCap = ep === 'implement-and-verify' ? 'accepted' : ep;
      }
    }

    let authObjCap = null;
    if (contract.authority !== undefined && contract.authority !== null) {
      if (typeof contract.authority === 'string') {
        const authStr = contract.authority.trim();
        if (!authStr) {
          return {
            ok: false,
            error: `Invalid contract.authority "${contract.authority}": expected one of ${ENDPOINT_ORDER.join('|')}|read-only|none`,
            allowed_endpoint: null,
          };
        }
        const authLower = authStr.toLowerCase();
        if (endpointRank(authStr) >= 0) {
          authObjCap = authStr === 'implement-and-verify' ? 'accepted' : authStr;
        } else if (authLower === 'read-only' || authLower === 'readonly') {
          authObjCap = 'review';
        } else if (authLower === 'none') {
          authObjCap = 'explain';
        } else {
          return {
            ok: false,
            error: `Invalid contract.authority "${contract.authority}": expected one of ${ENDPOINT_ORDER.join('|')}|read-only|none`,
            allowed_endpoint: null,
          };
        }
      } else if (typeof contract.authority === 'object' && !Array.isArray(contract.authority)) {
        const a = contract.authority;
        if (a.allow_deploy === true && a.allow_merge === true && a.allow_write !== false) {
          authObjCap = 'deployed';
        } else if (a.allow_merge === true && a.allow_write !== false) {
          authObjCap = 'merged';
        } else if (a.allow_write === true) {
          authObjCap = 'merge-ready';
        } else {
          authObjCap = 'review';
        }
      } else {
        return {
          ok: false,
          error: 'Invalid contract.authority: expected string or authority object',
          allowed_endpoint: null,
        };
      }
    }

    if (endpointCap && authObjCap) {
      contractCap = minEndpoint(endpointCap, authObjCap);
    } else {
      contractCap = endpointCap || authObjCap;
    }
  }

  let allowedEndpoint = 'merge-ready';
  if (explicitCap && contractCap) {
    allowedEndpoint = minEndpoint(explicitCap, contractCap);
  } else if (explicitCap) {
    allowedEndpoint = explicitCap;
  } else if (contractCap) {
    allowedEndpoint = contractCap;
  }

  return {
    ok: true,
    error: null,
    allowed_endpoint: allowedEndpoint,
    explicit_authority: explicitCap,
    contract_authority: contractCap,
  };
}

export const resolveAllowedEndpoint = resolveAuthority;

function normalizeCheckStatus(raw) {
  if (!isNonEmptyString(raw)) return null;
  const s = raw.trim().toLowerCase();
  if (PASS_STATUSES.has(s)) return 'pass';
  if (FAIL_STATUSES.has(s)) return 'fail';
  if (PENDING_STATUSES.has(s)) return 'pending';
  return 'unknown';
}

const CI_SHA_KEYS = ['head_sha', 'commit_sha', 'sha'];

function extractCiSha(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { present: false, value: null };
  for (const key of CI_SHA_KEYS) {
    if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined && obj[key] !== null) {
      return { present: true, value: obj[key] };
    }
  }
  return { present: false, value: null };
}

function shasMatch(actual, expected) {
  if (!isNonEmptyString(actual) || !isNonEmptyString(expected)) return false;
  const a = actual.trim().toLowerCase();
  const e = expected.trim().toLowerCase();
  if (a === e) return true;
  const hexRe = /^[0-9a-f]{7,64}$/;
  if (hexRe.test(a) && hexRe.test(e)) {
    return e.startsWith(a) || a.startsWith(e);
  }
  return false;
}

export function evaluateCiStatus(ciData, { expectedSha = null } = {}) {
  if (ciData === null || ciData === undefined) {
    return {
      ci_status: 'unavailable',
      ci_passed: false,
      checks: [],
      blockers: [],
    };
  }

  if (typeof ciData !== 'object') {
    return {
      ci_status: 'fail',
      ci_passed: false,
      checks: [],
      blockers: ['CI report must be a JSON object or array'],
    };
  }

  const rawChecks = Array.isArray(ciData) ? ciData : Array.isArray(ciData.checks) ? ciData.checks : [];
  const topStatus = Array.isArray(ciData) ? null : normalizeCheckStatus(ciData.status);
  const topShaInfo = extractCiSha(ciData);
  const ciSha = topShaInfo.present ? topShaInfo.value : null;
  let ciShaFresh = null;
  const staleShaBlockers = [];

  if (isNonEmptyString(expectedSha) && topShaInfo.present) {
    if (!shasMatch(topShaInfo.value, expectedSha)) {
      ciShaFresh = false;
      staleShaBlockers.push(
        `Stale CI report (E07/E32): CI commit SHA "${String(topShaInfo.value)}" does not match PR head "${expectedSha.trim().slice(0, 12)}".`,
      );
    } else {
      ciShaFresh = true;
    }
  }

  const failedChecks = [];
  const pendingChecks = [];
  const unknownChecks = [];
  const passedChecks = [];
  const normalizedChecks = [];

  for (const item of rawChecks) {
    if (typeof item === 'string') {
      const name = item.trim();
      if (!name) continue;
      const inferred = topStatus || 'unknown';
      normalizedChecks.push({ name, status: inferred });
      if (inferred === 'fail') failedChecks.push(name);
      else if (inferred === 'pending') pendingChecks.push(name);
      else if (inferred === 'pass') passedChecks.push(name);
      else unknownChecks.push(name);
      continue;
    }

    if (item && typeof item === 'object') {
      const name = String(item.name || item.check || item.id || 'unnamed-check');
      const rawState = item.status ?? item.conclusion ?? item.state ?? null;
      const st = normalizeCheckStatus(rawState);
      normalizedChecks.push({ name, status: st || 'unknown' });
      if (st === 'fail') failedChecks.push(name);
      else if (st === 'pending') pendingChecks.push(name);
      else if (st === 'pass') passedChecks.push(name);
      else unknownChecks.push(name);

      if (isNonEmptyString(expectedSha)) {
        const itemShaInfo = extractCiSha(item);
        if (itemShaInfo.present) {
          if (!shasMatch(itemShaInfo.value, expectedSha)) {
            ciShaFresh = false;
            staleShaBlockers.push(
              `Stale CI check "${name}" (E07/E32): commit SHA "${String(itemShaInfo.value)}" does not match PR head "${expectedSha.trim().slice(0, 12)}".`,
            );
          } else if (ciShaFresh === null) {
            ciShaFresh = true;
          }
        }
      }
    }
  }

  const shaFields = {
    ...(ciSha !== null ? { ci_sha: ciSha } : {}),
    ...(ciShaFresh !== null ? { ci_sha_fresh: ciShaFresh } : {}),
  };

  if (staleShaBlockers.length > 0) {
    return {
      ci_status: 'fail',
      ci_passed: false,
      ...shaFields,
      checks: normalizedChecks,
      blockers: staleShaBlockers,
    };
  }

  const blockers = [];
  if (failedChecks.length > 0 || topStatus === 'fail') {
    if (failedChecks.length > 0) {
      blockers.push(`CI check(s) failed: ${failedChecks.join(', ')}`);
    } else {
      blockers.push(`CI status reported failure (${ciData.status})`);
    }
    return {
      ci_status: 'fail',
      ci_passed: false,
      ...shaFields,
      checks: normalizedChecks,
      blockers,
    };
  }

  if (pendingChecks.length > 0 || topStatus === 'pending') {
    if (pendingChecks.length > 0) {
      blockers.push(`CI check(s) pending; waiting on: ${pendingChecks.join(', ')}`);
    } else {
      blockers.push(`CI status is pending (${ciData.status}); waiting for completion`);
    }
    return {
      ci_status: 'pending',
      ci_passed: false,
      ...shaFields,
      checks: normalizedChecks,
      blockers,
    };
  }

  if (unknownChecks.length > 0 || topStatus === 'unknown') {
    blockers.push(
      unknownChecks.length > 0
        ? `CI check(s) have unrecognized status: ${unknownChecks.join(', ')}`
        : `CI status is unrecognized (${ciData.status})`,
    );
    return {
      ci_status: 'fail',
      ci_passed: false,
      ...shaFields,
      checks: normalizedChecks,
      blockers,
    };
  }

  if (topStatus === 'pass' || (passedChecks.length > 0 && topStatus === null)) {
    return {
      ci_status: 'pass',
      ci_passed: true,
      ...shaFields,
      checks: normalizedChecks,
      blockers: [],
    };
  }

  return {
    ci_status: 'unavailable',
    ci_passed: false,
    ...shaFields,
    checks: normalizedChecks,
    blockers: ['CI report contains neither status nor checks'],
  };
}

export function parseCiReport(ciInput, baseDir = process.cwd()) {
  if (!ciInput) {
    return { ok: true, ciData: null, evaluation: evaluateCiStatus(null), path: null };
  }
  if (typeof ciInput === 'object') {
    return { ok: true, ciData: ciInput, evaluation: evaluateCiStatus(ciInput), path: null };
  }
  let resolved = path.resolve(ciInput);
  if (!fs.existsSync(resolved) && baseDir && !path.isAbsolute(ciInput)) {
    const alt = path.resolve(baseDir, ciInput);
    if (fs.existsSync(alt)) resolved = alt;
  }
  if (!fs.existsSync(resolved)) {
    return { ok: false, error: `CI report file not found: ${ciInput}`, ciData: null, evaluation: null, path: resolved };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    return { ok: true, ciData: parsed, evaluation: evaluateCiStatus(parsed), path: resolved };
  } catch (err) {
    return { ok: false, error: `Invalid JSON in CI report (${ciInput}): ${err.message}`, ciData: null, evaluation: null, path: resolved };
  }
}

export function probeGithubPr(prRef, { repoDir = null, ghBin = null } = {}) {
  if (!isNonEmptyString(String(prRef ?? ''))) {
    return { ok: false, blocked: true, error: 'Missing --pr <number|url> reference' };
  }
  const bin = isNonEmptyString(ghBin)
    ? ghBin.trim()
    : isNonEmptyString(process.env.SP_GH_BIN)
      ? process.env.SP_GH_BIN.trim()
      : 'gh';
  const cwd = repoDir && fs.existsSync(repoDir) ? path.resolve(repoDir) : process.cwd();
  const target = String(prRef).trim();

  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
  const execGh = (ghArgs) => {
    const exe = isWinCmd ? 'cmd.exe' : bin;
    const args = isWinCmd ? ['/d', '/c', bin, ...ghArgs] : ghArgs;
    try {
      const stdout = execFileSync(exe, args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10000,
        shell: false,
      });
      return { ok: true, stdout };
    } catch (err) {
      return {
        ok: false,
        code: err.code || null,
        stderr: String(err.stderr || '').trim() || err.message,
      };
    }
  };

  const rawRes = execGh([
    'pr',
    'view',
    target,
    '--json',
    'number,url,state,headRefOid,baseRefName,mergeStateStatus,reviewDecision,statusCheckRollup',
  ]);
  if (!rawRes.ok) {
    return {
      ok: false,
      blocked: true,
      error: `Blocked (E10): live GitHub PR probe unavailable (${rawRes.code === 'ENOENT' ? `gh binary "${bin}" not found` : rawRes.stderr})`,
    };
  }

  let prData = null;
  try {
    prData = JSON.parse(rawRes.stdout);
  } catch (err) {
    return {
      ok: false,
      blocked: true,
      error: `Blocked (E10): invalid JSON from gh pr view: ${err.message}`,
    };
  }

  const headRefOid = isNonEmptyString(prData?.headRefOid) ? prData.headRefOid.trim() : null;
  const rollup = Array.isArray(prData?.statusCheckRollup) ? prData.statusCheckRollup : [];

  // Group rollup runs by check name to distinguish flaky reruns (failed earlier, passed on latest) from real failures
  const byName = new Map();
  for (const item of rollup) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || item.context || 'unnamed-check');
    const rawState = item.conclusion || item.status || item.state || 'unknown';
    const norm = String(item.status || '').toUpperCase() === 'IN_PROGRESS' || String(item.status || '').toUpperCase() === 'QUEUED'
      ? 'pending'
      : normalizeCheckStatus(rawState) || 'unknown';
    const ts = item.completedAt || item.startedAt || '';
    const commitOid = item.commit?.oid || headRefOid;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push({ name, status: norm, ts, head_sha: commitOid });
  }

  const synthesizedChecks = [];
  const flakyReruns = [];
  for (const [name, runs] of byName.entries()) {
    runs.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
    const latest = runs[runs.length - 1];
    const hadEarlierFail = runs.slice(0, -1).some((r) => r.status === 'fail');
    if (hadEarlierFail && latest.status === 'pass') {
      flakyReruns.push(name);
    }
    synthesizedChecks.push({
      name,
      status: latest.status,
      ...(latest.head_sha ? { head_sha: latest.head_sha } : {}),
    });
  }

  let unresolvedThreads = 'unavailable';
  if (Array.isArray(prData?.reviewThreads?.nodes)) {
    unresolvedThreads = prData.reviewThreads.nodes.filter((t) => t && t.isResolved === false).length;
  } else if (Array.isArray(prData?.reviewThreads)) {
    unresolvedThreads = prData.reviewThreads.filter((t) => t && t.isResolved === false).length;
  } else {
    const urlMatch = String(prData?.url || target).match(/https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/(\d+)/i);
    if (urlMatch) {
      const [, ownerName, repoName, prNum] = urlMatch;
      const gqlQuery =
        'query($owner:String!,$repo:String!,$num:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$num){reviewThreads(first:100){nodes{isResolved}}}}}';
      const gqlRes = execGh([
        'api',
        'graphql',
        '-f',
        `query=${gqlQuery}`,
        '-f',
        `owner=${ownerName}`,
        '-f',
        `repo=${repoName}`,
        '-F',
        `num=${prNum}`,
      ]);
      if (gqlRes.ok) {
        try {
          const gqlParsed = JSON.parse(gqlRes.stdout);
          const nodes = gqlParsed?.data?.repository?.pullRequest?.reviewThreads?.nodes;
          if (Array.isArray(nodes)) {
            unresolvedThreads = nodes.filter((t) => t && t.isResolved === false).length;
          }
        } catch {
          unresolvedThreads = 'unavailable';
        }
      }
    }
  }

  const overallStatus =
    synthesizedChecks.length > 0
      ? undefined
      : String(prData?.mergeStateStatus || '').toUpperCase() === 'CLEAN'
        ? 'pass'
        : 'unavailable';

  return {
    ok: true,
    blocked: false,
    pr: {
      number: prData?.number ?? null,
      url: prData?.url ?? null,
      state: prData?.state ?? null,
      head_ref_oid: headRefOid,
      base_ref_name: prData?.baseRefName ?? null,
      merge_state_status: prData?.mergeStateStatus ?? null,
      review_decision: prData?.reviewDecision ?? null,
      unresolved_threads: unresolvedThreads,
      flaky_reruns: flakyReruns,
    },
    ciData: {
      ...(headRefOid ? { head_sha: headRefOid } : {}),
      ...(overallStatus ? { status: overallStatus } : {}),
      checks: synthesizedChecks,
    },
  };
}

export function isMergedViaNonFirstParent(absRepo, targetSha, trunkSha) {
  const mergesRes = runGit(absRepo, ['rev-list', '--merges', '--parents', `${targetSha}..${trunkSha}`]);
  if (!mergesRes.ok || !mergesRes.stdout) return false;
  for (const line of mergesRes.stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    for (let i = 2; i < parts.length; i++) {
      if (parts[i] === targetSha || runGit(absRepo, ['merge-base', '--is-ancestor', targetSha, parts[i]]).ok) {
        return true;
      }
    }
  }
  return false;
}

export function checkTrunkDrift(
  repoDir,
  prHead = null,
  trunk = 'main',
  { smartRebase = false, rebaseCount = 0, allowMergedAncestry = false, requireMergeParent = false } = {},
) {
  if (!repoDir) {
    return {
      ok: false,
      trunk,
      trunk_exists: false,
      trunk_drift: false,
      trunk_commits_ahead: 0,
      blockers: ['Missing repository directory for trunk drift check'],
    };
  }
  const absRepo = path.resolve(repoDir);
  const trunkVerify = runGit(absRepo, ['rev-parse', '--verify', '--quiet', trunk]);
  if (!trunkVerify.ok || !trunkVerify.stdout) {
    return {
      ok: false,
      trunk,
      trunk_exists: false,
      trunk_drift: false,
      trunk_commits_ahead: 0,
      blockers: [`Trunk ref "${trunk}" does not exist in ${absRepo}`],
    };
  }

  const targetRef = prHead || 'HEAD';
  const targetVerify = runGit(absRepo, ['rev-parse', '--verify', '--quiet', targetRef]);
  if (!targetVerify.ok || !targetVerify.stdout) {
    return {
      ok: false,
      trunk,
      trunk_exists: true,
      trunk_drift: false,
      trunk_commits_ahead: 0,
      blockers: [`Target PR head "${targetRef}" does not resolve in repository`],
    };
  }

  const ancestorCheck = runGit(absRepo, ['merge-base', '--is-ancestor', trunkVerify.stdout, targetVerify.stdout]);
  const escalationWarning =
    Number(rebaseCount) >= 3
      ? `FORCE_REBASE_ESCALATION: branch has already undergone ${rebaseCount} forced rebases; freeze mechanical rebase loop and escalate to merge-queue or human review.`
      : null;

  if (ancestorCheck.ok) {
    return {
      ok: true,
      trunk,
      trunk_exists: true,
      trunk_drift: false,
      trunk_commits_ahead: 0,
      rebase_impact: 'none',
      disjoint_trunk_changes: true,
      overlapping_files: [],
      rebase_escalation: Number(rebaseCount) >= 3,
      ...(escalationWarning ? { warning: escalationWarning } : {}),
      blockers: [],
    };
  }

  if (allowMergedAncestry) {
    const mergedIntoTrunk = runGit(absRepo, ['merge-base', '--is-ancestor', targetVerify.stdout, trunkVerify.stdout]);
    if (
      mergedIntoTrunk.ok &&
      (!requireMergeParent || isMergedViaNonFirstParent(absRepo, targetVerify.stdout, trunkVerify.stdout))
    ) {
      return {
        ok: true,
        trunk,
        trunk_exists: true,
        trunk_drift: false,
        merged_into_trunk: true,
        trunk_commits_ahead: 0,
        rebase_impact: 'none',
        disjoint_trunk_changes: true,
        overlapping_files: [],
        rebase_escalation: Number(rebaseCount) >= 3,
        ...(escalationWarning ? { warning: escalationWarning } : {}),
        blockers: [],
      };
    }
  }

  const aheadRes = runGit(absRepo, ['rev-list', '--count', `${targetVerify.stdout}..${trunkVerify.stdout}`]);
  const aheadCount = aheadRes.ok ? Number.parseInt(aheadRes.stdout, 10) || 1 : 1;

  // Compute Smart Rebase Impact: compare files changed on trunk vs PR branch since merge-base via 3-dot diff
  let overlappingFiles = [];
  let disjointChanges = false;
  const trunkFilesRes = runGit(absRepo, ['diff', '--name-only', `${targetVerify.stdout}...${trunkVerify.stdout}`]);
  const prFilesRes = runGit(absRepo, ['diff', '--name-only', `${trunkVerify.stdout}...${targetVerify.stdout}`]);
  if (trunkFilesRes.ok && prFilesRes.ok) {
    const trunkSet = new Set(trunkFilesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
    const prFiles = prFilesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    overlappingFiles = prFiles.filter((f) => trunkSet.has(f));
    disjointChanges = overlappingFiles.length === 0;
  }

  const rebaseImpact = disjointChanges ? 'disjoint-safe' : 'overlapping-conflict-risk';
  if (smartRebase && disjointChanges) {
    const skipNote = `SMART_REBASE_SKIPPED: "${trunk}" advanced ${aheadCount} commit(s) on disjoint files (0 overlapping paths); skipping unnecessary forced rebase.`;
    return {
      ok: true,
      trunk,
      trunk_exists: true,
      trunk_drift: false,
      trunk_drift_waived: true,
      trunk_commits_ahead: aheadCount,
      rebase_impact: rebaseImpact,
      disjoint_trunk_changes: true,
      overlapping_files: [],
      rebase_escalation: Number(rebaseCount) >= 3,
      warning: escalationWarning ? `${skipNote} ${escalationWarning}` : skipNote,
      blockers: [],
    };
  }

  return {
    ok: true,
    trunk,
    trunk_exists: true,
    trunk_drift: true,
    trunk_commits_ahead: aheadCount,
    rebase_impact: rebaseImpact,
    disjoint_trunk_changes: disjointChanges,
    overlapping_files: overlappingFiles,
    rebase_escalation: Number(rebaseCount) >= 3,
    ...(escalationWarning ? { warning: escalationWarning } : {}),
    blockers: [
      `Trunk drift detected: "${trunk}" is ${aheadCount} commit(s) ahead of ${targetVerify.stdout.slice(0, 8)}${overlappingFiles.length > 0 ? ` (overlapping files: ${overlappingFiles.slice(0, 5).join(', ')})` : ''}; rebase or merge "${trunk}" and re-verify.`,
    ],
  };
}

function loadOptionalJson(input, pathArg, baseDir, label) {
  if (input && typeof input === 'object') {
    return { ok: true, data: input, path: null };
  }
  if (!isNonEmptyString(pathArg)) {
    return { ok: true, data: null, path: null };
  }
  let resolved = path.resolve(pathArg);
  if (!fs.existsSync(resolved) && baseDir && !path.isAbsolute(pathArg)) {
    const alt = path.resolve(baseDir, pathArg);
    if (fs.existsSync(alt)) resolved = alt;
  }
  if (!fs.existsSync(resolved)) {
    return { ok: false, error: `${label} file not found: ${pathArg}`, data: null, path: resolved };
  }
  try {
    return { ok: true, data: JSON.parse(fs.readFileSync(resolved, 'utf8')), path: resolved };
  } catch (err) {
    return { ok: false, error: `Invalid JSON in ${label} (${pathArg}): ${err.message}`, data: null, path: resolved };
  }
}

export function checkIntegration({
  repoDir = null,
  pr = null,
  ghBin = null,
  smartRebase = false,
  rebaseCount = 0,
  prHead = null,
  expectedHead = null,
  trunk = 'main',
  endpoint = null,
  authority = null,
  ciData = null,
  ciPath = null,
  contract = null,
  contractPath = null,
  receipt = null,
  receiptPath = null,
  baseDir = null,
  verifierPath = null,
  verifierRevision = null,
  owner = null,
  ownerHistory = [],
  allowMergedAncestry = false,
  requireMergeParent = false,
  requireCi = true,
} = {}) {
  const absRepo = repoDir ? path.resolve(repoDir) : null;
  if (absRepo && (!fs.existsSync(absRepo) || !fs.statSync(absRepo).isDirectory())) {
    return {
      ok: false,
      status: 'BLOCKED',
      ready: false,
      blocked: true,
      exitCode: 2,
      error: `Repository directory does not exist: ${repoDir}`,
      blockers: [`Repository directory does not exist: ${repoDir}`],
    };
  }

  const effectiveBaseDir = baseDir ? path.resolve(baseDir) : absRepo || process.cwd();

  const contractLoaded = loadOptionalJson(contract, contractPath, effectiveBaseDir, 'Contract');
  if (!contractLoaded.ok) {
    return {
      ok: false,
      status: 'BLOCKED',
      ready: false,
      blocked: true,
      exitCode: 2,
      error: contractLoaded.error,
      blockers: [contractLoaded.error],
    };
  }
  const resolvedContract = contractLoaded.data;

  const receiptLoaded = loadOptionalJson(receipt, receiptPath, effectiveBaseDir, 'Receipt');
  if (!receiptLoaded.ok) {
    return {
      ok: false,
      status: 'BLOCKED',
      ready: false,
      blocked: true,
      exitCode: 2,
      error: receiptLoaded.error,
      blockers: [receiptLoaded.error],
    };
  }
  const resolvedReceipt = receiptLoaded.data;

  let livePrReport = null;
  let effectiveCiInput = ciData;
  if (pr !== null && pr !== undefined && String(pr).trim() !== '') {
    const probed = probeGithubPr(pr, { repoDir: absRepo, ghBin });
    if (!probed.ok) {
      return {
        ok: false,
        status: 'BLOCKED',
        ready: false,
        blocked: true,
        exitCode: 2,
        error: probed.error,
        blockers: [probed.error],
      };
    }
    livePrReport = probed.pr;
    if (effectiveCiInput === null || effectiveCiInput === undefined) {
      if (!isNonEmptyString(ciPath)) {
        effectiveCiInput = probed.ciData;
      }
    }
  }

  const ciLoaded = effectiveCiInput !== null && effectiveCiInput !== undefined
    ? parseCiReport(effectiveCiInput, effectiveBaseDir)
    : parseCiReport(ciPath, effectiveBaseDir);
  if (!ciLoaded.ok) {
    return {
      ok: false,
      status: 'BLOCKED',
      ready: false,
      blocked: true,
      exitCode: 2,
      error: ciLoaded.error,
      blockers: [ciLoaded.error],
    };
  }

  const requestedEndpoint = isNonEmptyString(endpoint)
    ? endpoint.trim()
    : isNonEmptyString(resolvedContract?.endpoint)
      ? resolvedContract.endpoint.trim()
      : 'merge-ready';

  if (endpointRank(requestedEndpoint) < 0) {
    const msg = `Invalid --endpoint "${requestedEndpoint}": expected one of ${ENDPOINT_ORDER.join('|')}`;
    return {
      ok: false,
      status: 'BLOCKED',
      ready: false,
      blocked: true,
      exitCode: 2,
      error: msg,
      blockers: [msg],
    };
  }

  const authRes = resolveAuthority({ authority, contract: resolvedContract });
  if (!authRes.ok) {
    return {
      ok: false,
      status: 'BLOCKED',
      ready: false,
      blocked: true,
      exitCode: 2,
      error: authRes.error,
      blockers: [authRes.error],
    };
  }

  const allowedEndpoint = authRes.allowed_endpoint;
  const authorityOk = endpointRank(requestedEndpoint) <= endpointRank(allowedEndpoint);

  const blockers = [];
  const warnings = [];
  let hasHardFailure = false;
  let hasWaitOrBlock = false;

  if (!authorityOk) {
    hasHardFailure = true;
    blockers.push(
      `Authority boundary violation (E13): requested endpoint "${requestedEndpoint}" exceeds allowed endpoint "${allowedEndpoint}".`,
    );
  }

  // Git head & remote checks
  let repoHead = null;
  let hasRemote = false;
  let headFresh = true;
  let resolvedPrSha = prHead ? prHead.trim() : null;

  if (absRepo) {
    repoHead = resolveGitHead(absRepo);
    if (!repoHead) {
      hasWaitOrBlock = true;
      headFresh = false;
      blockers.push(`Repository "${absRepo}" is not a git repository with a valid HEAD commit.`);
    } else {
      const remotesRes = runGit(absRepo, ['remote']);
      hasRemote = remotesRes.ok && remotesRes.stdout.length > 0;

      let targetHead = repoHead;
      const hasExpectedHead = isNonEmptyString(expectedHead);
      if (hasExpectedHead) {
        const expResolve = runGit(absRepo, ['rev-parse', '--verify', '--quiet', expectedHead.trim()]);
        targetHead = expResolve.ok && expResolve.stdout ? expResolve.stdout : expectedHead.trim();
      }

      if (resolvedPrSha) {
        const prResolve = runGit(absRepo, ['rev-parse', '--verify', '--quiet', resolvedPrSha]);
        const canonicalPrSha = prResolve.ok && prResolve.stdout ? prResolve.stdout : resolvedPrSha;
        resolvedPrSha = canonicalPrSha;
        if (canonicalPrSha !== targetHead) {
          headFresh = false;
          hasHardFailure = true;
          blockers.push(
            `Stale PR head (E07): --pr-head (${canonicalPrSha.slice(0, 8)}) does not match ${hasExpectedHead ? 'expected branch HEAD' : 'current repo HEAD'} (${targetHead.slice(0, 8)}).`,
          );
        }
      } else {
        resolvedPrSha = targetHead;
      }
    }
  } else {
    headFresh = false;
    hasWaitOrBlock = true;
    blockers.push(
      resolvedPrSha
        ? 'No --repo provided to verify --pr-head freshness against repository HEAD.'
        : 'No --repo or --pr-head provided to verify head freshness.',
    );
  }

  // Receipt validation & freshness check (E07)
  let receiptValid = null;
  let receiptFresh = null;
  let selfApproval = false;
  const independentRequired =
    typeof resolvedContract?.verification === 'object' &&
    resolvedContract?.verification?.independent_required === true;
  if (resolvedReceipt) {
    const val = validateReceipt(resolvedReceipt, { baseDir: effectiveBaseDir });
    receiptValid = val.valid;
    if (!val.valid) {
      hasHardFailure = true;
      headFresh = false;
      for (const e of val.errors) {
        blockers.push(`Invalid evidence receipt [${e.code}]: ${e.message}`);
      }
    } else if (resolvedReceipt.verdict === 'FAIL') {
      hasHardFailure = true;
      blockers.push(`Evidence receipt verdict is FAIL (${resolvedReceipt.observed}).`);
    } else if (resolvedReceipt.verdict === 'INCONCLUSIVE' || resolvedReceipt.verdict === 'BLOCKED') {
      hasWaitOrBlock = true;
      blockers.push(`Evidence receipt verdict is ${resolvedReceipt.verdict}; cannot authorize integration.`);
    }

    if (independentRequired) {
      const receiptActor = isNonEmptyString(resolvedReceipt.actor) ? resolvedReceipt.actor.trim() : '';
      const contractOwners = new Set(
        [
          resolveContractOwner(resolvedContract),
          isNonEmptyString(resolvedContract?.authority?.owner) ? resolvedContract.authority.owner.trim() : null,
          isNonEmptyString(owner) ? owner.trim() : null,
          ...(Array.isArray(ownerHistory)
            ? ownerHistory.map((o) => (isNonEmptyString(o) ? o.trim() : null))
            : []),
        ].filter(Boolean),
      );
      if (receiptActor && contractOwners.has(receiptActor)) {
        selfApproval = true;
        hasHardFailure = true;
        blockers.push(
          `Self-approval forbidden (E05_SELF_APPROVAL): actor "${receiptActor}" cannot approve contract requiring independent verification.`,
        );
      }
    }

    const freshness = checkFreshness({
      receipt: resolvedReceipt,
      contract: resolvedContract,
      repoDir: absRepo,
      headSha: resolvedPrSha || repoHead,
      verifierPath,
      verifierRevision,
      owner,
      ownerHistory,
    });
    receiptFresh = freshness.fresh;
    if (!freshness.fresh) {
      headFresh = false;
      hasHardFailure = true;
      for (const m of freshness.mismatches) {
        blockers.push(`Stale evidence receipt (E07): ${m.message}`);
      }
    }
  } else if (independentRequired) {
    hasHardFailure = true;
    receiptValid = false;
    receiptFresh = false;
    blockers.push(
      'Missing required independent evidence receipt (E05 / E07): contract requires verification.independent_required = true.',
    );
  } else if (RECEIPT_REQUIRED_ENDPOINTS.has(requestedEndpoint)) {
    hasWaitOrBlock = true;
    receiptValid = false;
    receiptFresh = false;
    blockers.push(
      `Missing required evidence receipt (E07): endpoint "${requestedEndpoint}" requires a valid, fresh PASS evidence receipt (pass --receipt <path>).`,
    );
  }

  // Trunk drift check (E32) + Smart Rebase Impact
  const effectiveSmartRebase = Boolean(smartRebase || resolvedContract?.integration?.smart_rebase === true);
  const effectiveRebaseCount = Number(rebaseCount || resolvedContract?.integration?.rebase_count || 0);
  let trunkDrift = false;
  let mergedIntoTrunk = false;
  let trunkCommitsAhead = 0;
  let rebaseImpact = 'none';
  let overlappingFiles = [];
  let rebaseEscalation = false;
  if (absRepo && repoHead) {
    const driftRes = checkTrunkDrift(absRepo, resolvedPrSha || repoHead, trunk, {
      smartRebase: effectiveSmartRebase,
      rebaseCount: effectiveRebaseCount,
      allowMergedAncestry,
      requireMergeParent,
    });
    trunkDrift = driftRes.trunk_drift;
    mergedIntoTrunk = Boolean(driftRes.merged_into_trunk);
    trunkCommitsAhead = driftRes.trunk_commits_ahead;
    rebaseImpact = driftRes.rebase_impact || 'none';
    overlappingFiles = driftRes.overlapping_files || [];
    rebaseEscalation = Boolean(driftRes.rebase_escalation);
    if (driftRes.warning) {
      warnings.push(driftRes.warning);
    }
    if (!driftRes.ok) {
      hasHardFailure = true;
      blockers.push(...driftRes.blockers);
    } else if (trunkDrift) {
      hasHardFailure = true;
      blockers.push(...driftRes.blockers);
    }
  }

  // Live PR head SHA & review thread enforcement
  if (livePrReport) {
    if (livePrReport.head_ref_oid && resolvedPrSha && !shasMatch(livePrReport.head_ref_oid, resolvedPrSha)) {
      headFresh = false;
      hasHardFailure = true;
      blockers.push(
        `Stale remote PR head (E07): GitHub PR #${livePrReport.number || pr} headRefOid (${livePrReport.head_ref_oid.slice(0, 8)}) does not match local target (${resolvedPrSha.slice(0, 8)}).`,
      );
    }
    if (typeof livePrReport.unresolved_threads === 'number' && livePrReport.unresolved_threads > 0) {
      hasHardFailure = true;
      blockers.push(`Unresolved GitHub PR review thread(s): ${livePrReport.unresolved_threads} open thread(s) must be resolved or rebutted.`);
    } else if (livePrReport.unresolved_threads === 'unavailable') {
      warnings.push(
        'REVIEW_THREADS_UNAVAILABLE: GitHub reviewThreads count could not be queried via GraphQL; verify review threads manually (E10).',
      );
    }
    if (String(livePrReport.review_decision || '').toUpperCase() === 'CHANGES_REQUESTED') {
      hasHardFailure = true;
      blockers.push('GitHub PR reviewDecision is CHANGES_REQUESTED; address requested changes before shipping.');
    }
    if (livePrReport.flaky_reruns.length > 0) {
      warnings.push(`CI_FLAKE_RERUN_DETECTED: checks [${livePrReport.flaky_reruns.join(', ')}] failed earlier and passed on rerun.`);
    }
  }

  // CI check & Forge availability honesty (E10, E26, E07/E32 SHA freshness)
  const effectiveRequireCi =
    Boolean(requireCi) ||
    ciLoaded.ciData !== null ||
    isNonEmptyString(ciPath) ||
    Boolean(pr !== null && pr !== undefined && String(pr).trim() !== '') ||
    (typeof resolvedContract?.verification === 'object' && resolvedContract?.verification?.require_ci === true);
  const ciEval = ciLoaded.ciData !== null
    ? evaluateCiStatus(ciLoaded.ciData, { expectedSha: resolvedPrSha })
    : ciLoaded.evaluation;
  let ciStatus = ciEval.ci_status;
  const ciPassed = ciEval.ci_passed;
  if (ciStatus === 'fail') {
    hasHardFailure = true;
    blockers.push(...ciEval.blockers);
  } else if (ciStatus === 'pending') {
    hasWaitOrBlock = true;
    blockers.push(...ciEval.blockers);
  } else if (ciStatus === 'unavailable') {
    if (effectiveRequireCi) {
      hasWaitOrBlock = true;
      blockers.push(
        ...(ciEval.blockers.length > 0
          ? ciEval.blockers
          : [
              hasRemote
                ? 'Blocked (E10): no --ci report provided and live forge CI polling is unavailable in offline mode.'
                : 'Blocked (E10): no git remote/forge configured and no --ci report provided; CI status is unavailable.',
            ]),
      );
    } else {
      ciStatus = 'skipped-local';
    }
  }

  let exitCode = 0;
  let status = 'READY';
  let ready = true;
  let blocked = false;

  if (hasHardFailure) {
    exitCode = 1;
    status = 'FAILED';
    ready = false;
    blocked = false;
  } else if (hasWaitOrBlock) {
    exitCode = 2;
    status = 'BLOCKED';
    ready = false;
    blocked = true;
  }

  return {
    ok: ready,
    status,
    ready,
    blocked,
    waiting: ciStatus === 'pending',
    exitCode,
    requested_endpoint: requestedEndpoint,
    allowed_endpoint: allowedEndpoint,
    authority_ok: authorityOk,
    head_fresh: headFresh,
    trunk_drift: trunkDrift,
    ...(mergedIntoTrunk ? { merged_into_trunk: true } : {}),
    trunk_commits_ahead: trunkCommitsAhead,
    rebase_impact: rebaseImpact,
    overlapping_files: overlappingFiles,
    rebase_escalation: rebaseEscalation,
    ...(livePrReport ? { live_pr: livePrReport } : {}),
    trunk,
    pr_head: resolvedPrSha,
    repo_head: repoHead,
    has_remote: hasRemote,
    ci_passed: ciPassed,
    ci_status: ciStatus,
    ci_checks: ciEval.checks,
    ...(ciEval.ci_sha_fresh !== undefined ? { ci_sha_fresh: ciEval.ci_sha_fresh } : {}),
    receipt_valid: receiptValid,
    receipt_fresh: receiptFresh,
    self_approval: selfApproval,
    blockers,
    warnings,
  };
}

export function babysitPR(options = {}) {
  const integration = checkIntegration(options);
  let action = 'ready-to-proceed';
  if (!integration.authority_ok) {
    action = 'stop-at-authority';
  } else if (integration.self_approval) {
    action = 'independent-verification-required';
  } else if (integration.ci_status === 'fail') {
    action = 'fix-ci';
  } else if (integration.trunk_drift || !integration.head_fresh) {
    action = 'rebase-and-reverify';
  } else if (integration.ci_status === 'pending') {
    action = 'wait-for-ci';
  } else if (integration.blocked || !integration.ready) {
    action = 'resolve-blocker';
  }

  return {
    ...integration,
    action,
    integration,
  };
}

export function shipPR(options = {}) {
  const endpoint = options.endpoint || 'merged';
  const res = babysitPR({ ...options, endpoint });
  return {
    ...res,
    shipped: false,
    ship_ready: res.ready,
  };
}

function topoSortNodes(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const visited = new Set();
  const visiting = new Set();
  const order = [];
  let hasCycle = false;

  function dfs(id) {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      hasCycle = true;
      return;
    }
    visiting.add(id);
    const node = byId.get(id);
    if (node) {
      for (const dep of node.depends_on || []) {
        if (byId.has(dep)) dfs(dep);
      }
      visiting.delete(id);
      visited.add(id);
      order.push(node);
    }
  }

  for (const n of nodes) {
    dfs(n.id);
  }
  return { hasCycle, order };
}

function resolveShipNodeRef(refVal, searchBases, nodeId, label) {
  if (refVal === null || refVal === undefined) {
    return { ok: true, path: null };
  }
  if (!isNonEmptyString(refVal)) {
    return { ok: false, path: null, error: `Invalid ${label} for "${nodeId}": must be a non-empty path or null` };
  }
  const trimmed = refVal.trim();
  const candidates = path.isAbsolute(trimmed)
    ? [trimmed]
    : [...new Set(searchBases.filter(Boolean).map((b) => path.resolve(b, trimmed)))];
  const found = candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
  if (!found) {
    return { ok: false, path: null, error: `Missing ${label} file for "${nodeId}": ${refVal}` };
  }
  try {
    JSON.parse(fs.readFileSync(found, 'utf8'));
    return { ok: true, path: found };
  } catch (err) {
    return { ok: false, path: null, error: `Invalid JSON in ${label} for "${nodeId}" (${refVal}): ${err.message}` };
  }
}

const SHIP_TASK_STATES = new Set([
  'PENDING',
  'READY',
  'RUNNING',
  'VERIFYING',
  'ACCEPTED',
  'MERGE_READY',
  'MERGED',
  'NEEDS_FIX',
  'BLOCKED',
  'NEEDS_DECISION',
]);
const NON_SHIPPABLE_SHIP_STATES = new Set([
  'READY',
  'RUNNING',
  'VERIFYING',
  'NEEDS_FIX',
  'BLOCKED',
  'NEEDS_DECISION',
]);

export function shipStack({
  graph,
  repoDir = null,
  trunk = null,
  endpoint = 'merge-ready',
  authority = null,
  ciPath = null,
  ciData = null,
  baseDir = null,
} = {}) {
  if (!graph || !Array.isArray(graph.nodes)) {
    return {
      ok: false,
      exitCode: 2,
      ready: false,
      error: 'Invalid or missing task graph for shipStack',
      results: [],
    };
  }

  const seenNodeIds = new Set();
  for (let i = 0; i < graph.nodes.length; i++) {
    const n = graph.nodes[i];
    if (!n || typeof n !== 'object' || Array.isArray(n)) {
      return {
        ok: false,
        exitCode: 1,
        ready: false,
        error: `SCHEMA_INVALID_NODE: Task node at index ${i} must be an object`,
        results: [],
      };
    }
    if (!isNonEmptyString(n.id)) {
      return {
        ok: false,
        exitCode: 1,
        ready: false,
        error: `MISSING_NODE_ID: Task node at index ${i} is missing a non-empty id`,
        results: [],
      };
    }
    const trimmedId = n.id.trim();
    if (seenNodeIds.has(trimmedId)) {
      return {
        ok: false,
        exitCode: 1,
        ready: false,
        error: `DUPLICATE_NODE_ID: Duplicate task node id "${trimmedId}" in task graph`,
        results: [],
      };
    }
    seenNodeIds.add(trimmedId);
  }

  if (!isNonEmptyString(graph.contract_ref)) {
    return {
      ok: false,
      exitCode: 1,
      ready: false,
      error: 'SCHEMA_MISSING_FIELD: Task graph contract_ref must be a non-empty string',
      results: [],
    };
  }

  const { hasCycle, order } = topoSortNodes(graph.nodes);
  if (hasCycle) {
    return {
      ok: false,
      exitCode: 1,
      ready: false,
      error: 'Cannot ship stack: dependency cycle detected in task graph',
      results: [],
    };
  }

  const effectiveTrunk = isNonEmptyString(trunk)
    ? trunk.trim()
    : isNonEmptyString(graph.integration_branch)
      ? graph.integration_branch.trim()
      : 'main';
  const resolvedBase = baseDir || repoDir || process.cwd();
  const stateById = new Map(graph.nodes.map((n) => [n.id, n.state]));
  const OWNER_REQUIRED_SHIP_STATES = new Set(['RUNNING', 'VERIFYING', 'ACCEPTED', 'MERGE_READY']);
  const branchHolders = new Map();
  const worktreeHolders = new Map();
  for (const n of graph.nodes) {
    if (!n || n.state === 'MERGED') continue;
    if (isNonEmptyString(n.branch)) {
      const bKey = n.branch.trim();
      if (!branchHolders.has(bKey)) branchHolders.set(bKey, []);
      branchHolders.get(bKey).push(n.id);
    }
    if (isNonEmptyString(n.worktree)) {
      const wtKey = normalizeWorktreeKey(n.worktree, resolvedBase);
      if (wtKey) {
        if (!worktreeHolders.has(wtKey)) worktreeHolders.set(wtKey, []);
        worktreeHolders.get(wtKey).push(n.id);
      }
    }
  }

  const results = [];
  let overallExit = 0;
  let blockedAt = null;

  for (const node of order) {
    if (node.state === 'MERGED') {
      results.push({ id: node.id, state: node.state, ready: true, exitCode: 0, skipped: true });
      continue;
    }

    const ownershipBlockers = [];
    if (!isNonEmptyString(node.branch)) {
      ownershipBlockers.push(
        `SCHEMA_MISSING_BRANCH: Task "${node.id}" in state ${node.state} requires a non-empty branch.`,
      );
    }
    if (OWNER_REQUIRED_SHIP_STATES.has(node.state) && !isNonEmptyString(node.owner)) {
      ownershipBlockers.push(`OWNER_REQUIRED: Task "${node.id}" in state ${node.state} requires a non-empty owner.`);
    }
    if (isNonEmptyString(node.branch)) {
      const holders = branchHolders.get(node.branch.trim()) || [];
      if (holders.length > 1) {
        ownershipBlockers.push(
          `E09_BRANCH_CONFLICT: Branch "${node.branch.trim()}" has competing non-MERGED tasks [${holders.join(', ')}].`,
        );
      }
    }
    if (isNonEmptyString(node.worktree)) {
      const wtKey = normalizeWorktreeKey(node.worktree, resolvedBase);
      const holders = (wtKey ? worktreeHolders.get(wtKey) : null) || [];
      if (holders.length > 1) {
        ownershipBlockers.push(
          `E09_WORKTREE_CONFLICT: Worktree "${node.worktree.trim()}" has competing non-MERGED tasks [${holders.join(', ')}].`,
        );
      }
    }

    if (!isNonEmptyString(node.state) || !SHIP_TASK_STATES.has(node.state) || NON_SHIPPABLE_SHIP_STATES.has(node.state)) {
      const stateMsg =
        !isNonEmptyString(node.state) || !SHIP_TASK_STATES.has(node.state)
          ? `SCHEMA_BAD_STATE: Task "${node.id}" has unknown state "${node.state}".`
          : `Task "${node.id}" is in non-shippable state "${node.state}".`;
      const entry = {
        id: node.id,
        state: node.state,
        ready: false,
        exitCode: 1,
        blockers: [...ownershipBlockers, stateMsg],
      };
      results.push(entry);
      if (!blockedAt) blockedAt = node.id;
      overallExit = 1;
      continue;
    }

    const unmetDeps = (node.depends_on || []).filter((d) => {
      const st = stateById.get(d);
      return !['ACCEPTED', 'MERGE_READY', 'MERGED'].includes(st);
    });

    if (node.invalidated_by && node.invalidated_by.length > 0) {
      const entry = {
        id: node.id,
        state: node.state,
        ready: false,
        exitCode: 1,
        blockers: [...ownershipBlockers, `Task "${node.id}" is invalidated by [${node.invalidated_by.join(', ')}].`],
      };
      results.push(entry);
      if (!blockedAt) blockedAt = node.id;
      overallExit = 1;
      continue;
    }

    if (unmetDeps.length > 0) {
      const entry = {
        id: node.id,
        state: node.state,
        ready: false,
        exitCode: 1,
        blockers: [...ownershipBlockers, `Task "${node.id}" depends on unaccepted task(s): ${unmetDeps.join(', ')}`],
      };
      results.push(entry);
      if (!blockedAt) blockedAt = node.id;
      overallExit = 1;
      continue;
    }

    let targetRepoDir = repoDir ? path.resolve(repoDir) : null;
    const preBlockers = [...ownershipBlockers];
    let worktreeMissing = false;
    if (isNonEmptyString(node.worktree)) {
      const wtCandidate = path.isAbsolute(node.worktree.trim())
        ? node.worktree.trim()
        : path.resolve(resolvedBase, node.worktree.trim());
      if (fs.existsSync(wtCandidate) && fs.statSync(wtCandidate).isDirectory()) {
        targetRepoDir = wtCandidate;
      } else {
        targetRepoDir = null;
        worktreeMissing = true;
        preBlockers.push(`Worktree "${node.worktree.trim()}" for "${node.id}" does not exist on disk.`);
      }
    }

    const refBases = worktreeMissing
      ? []
      : [targetRepoDir, resolvedBase, repoDir ? path.resolve(repoDir) : null];
    const effectiveContractRef = node.contract_ref ?? graph.contract_ref ?? null;
    const contractRefRes = worktreeMissing
      ? { ok: true, path: null }
      : !isNonEmptyString(effectiveContractRef)
        ? { ok: false, path: null, error: `Missing or empty contract_ref for "${node.id}"` }
        : resolveShipNodeRef(effectiveContractRef, refBases, node.id, 'contract_ref');
    const receiptRefRes = worktreeMissing
      ? { ok: true, path: null }
      : resolveShipNodeRef(node.evidence_ref, refBases, node.id, 'evidence_ref');

    if (!contractRefRes.ok) preBlockers.push(contractRefRes.error);
    if (!receiptRefRes.ok) preBlockers.push(receiptRefRes.error);

    let branchSha = null;
    if (!worktreeMissing && targetRepoDir && isNonEmptyString(node.branch) && resolveGitHead(targetRepoDir)) {
      const branchName = node.branch.trim();
      const headRefRes = runGit(targetRepoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`]);
      const rawRefRes = headRefRes.ok && headRefRes.stdout ? headRefRes : runGit(targetRepoDir, ['rev-parse', '--verify', '--quiet', branchName]);
      if (rawRefRes.ok && rawRefRes.stdout) {
        branchSha = rawRefRes.stdout;
      } else {
        preBlockers.push(`Branch "${branchName}" does not exist in ${targetRepoDir}`);
      }
    }

    const checkRes = worktreeMissing
      ? { ready: false, exitCode: 1, blockers: [] }
      : checkIntegration({
          repoDir: targetRepoDir,
          prHead: branchSha,
          expectedHead: branchSha,
          trunk: effectiveTrunk,
          endpoint,
          authority,
          ciPath,
          ciData,
          contractPath: contractRefRes.ok ? contractRefRes.path : null,
          receiptPath: receiptRefRes.ok ? receiptRefRes.path : null,
          baseDir: targetRepoDir || resolvedBase,
          owner: isNonEmptyString(node.owner) ? node.owner.trim() : null,
          ownerHistory: Array.isArray(node.owner_history) ? node.owner_history : [],
        });

    const nodeBlockers = [...preBlockers, ...checkRes.blockers];
    const nodeReady = preBlockers.length === 0 && checkRes.ready;
    const nodeExit = preBlockers.length > 0 ? 1 : checkRes.exitCode;

    results.push({
      id: node.id,
      state: node.state,
      branch: node.branch,
      worktree: targetRepoDir,
      ready: nodeReady,
      exitCode: nodeExit,
      blockers: nodeBlockers,
    });

    if (nodeExit !== 0) {
      if (!blockedAt) blockedAt = node.id;
      if (overallExit === 0 || nodeExit === 1) {
        overallExit = nodeExit;
      }
    }
  }

  return {
    ok: overallExit === 0,
    exitCode: overallExit,
    ready: overallExit === 0,
    order: order.map((n) => n.id),
    blocked_at: blockedAt,
    results,
  };
}

export function postMergeAudit({
  repoDir,
  trunk = 'main',
  mergeSha = null,
  contract = null,
  contractPath = null,
  receipt = null,
  receiptPath = null,
  baseDir = null,
  owner = null,
  ownerHistory = [],
} = {}) {
  if (!repoDir) {
    return {
      ok: false,
      exitCode: 2,
      error: 'postMergeAudit requires repoDir',
      blockers: ['Missing repository directory'],
    };
  }
  const absRepo = path.resolve(repoDir);
  if (!fs.existsSync(absRepo) || !fs.statSync(absRepo).isDirectory()) {
    return {
      ok: false,
      exitCode: 2,
      error: `Repository directory does not exist: ${repoDir}`,
      blockers: [`Repository directory does not exist: ${repoDir}`],
    };
  }

  const effectiveBaseDir = baseDir ? path.resolve(baseDir) : absRepo;
  const trunkVerify = runGit(absRepo, ['rev-parse', '--verify', '--quiet', trunk]);
  if (!trunkVerify.ok || !trunkVerify.stdout) {
    return {
      ok: false,
      exitCode: 2,
      error: `Trunk ref "${trunk}" does not exist`,
      blockers: [`Trunk ref "${trunk}" does not exist`],
    };
  }

  const head = resolveGitHead(absRepo);
  const targetSha = mergeSha || head;
  const blockers = [];

  let mergedIntoTrunk = false;
  if (targetSha) {
    const ancestorRes = runGit(absRepo, ['merge-base', '--is-ancestor', targetSha, trunkVerify.stdout]);
    mergedIntoTrunk = ancestorRes.ok;
    if (!mergedIntoTrunk) {
      blockers.push(`Target commit ${targetSha.slice(0, 8)} is not an ancestor of trunk "${trunk}".`);
    }
  } else {
    blockers.push('Repository has no HEAD commit.');
  }

  const contractLoaded = loadOptionalJson(contract, contractPath, effectiveBaseDir, 'Contract');
  if (!contractLoaded.ok) {
    return { ok: false, exitCode: 2, error: contractLoaded.error, blockers: [contractLoaded.error] };
  }
  const receiptLoaded = loadOptionalJson(receipt, receiptPath, effectiveBaseDir, 'Receipt');
  if (!receiptLoaded.ok) {
    return { ok: false, exitCode: 2, error: receiptLoaded.error, blockers: [receiptLoaded.error] };
  }

  let receiptValid = null;
  let selfApproval = false;
  const independentRequired =
    typeof contractLoaded.data?.verification === 'object' &&
    contractLoaded.data?.verification?.independent_required === true;
  if (receiptLoaded.data) {
    const val = validateReceipt(receiptLoaded.data, { baseDir: effectiveBaseDir });
    receiptValid = val.valid;
    if (!val.valid) {
      for (const e of val.errors) blockers.push(`Post-merge receipt invalid [${e.code}]: ${e.message}`);
    } else if (receiptLoaded.data.verdict !== 'PASS') {
      blockers.push(`Post-merge receipt verdict is ${receiptLoaded.data.verdict}, expected PASS.`);
    } else {
      if (independentRequired) {
        const receiptActor = isNonEmptyString(receiptLoaded.data.actor) ? receiptLoaded.data.actor.trim() : '';
        const contractOwners = new Set(
          [
            ...resolveContractOwners(contractLoaded.data),
            isNonEmptyString(owner) ? owner.trim() : null,
            ...(Array.isArray(ownerHistory)
              ? ownerHistory.map((o) => (isNonEmptyString(o) ? o.trim() : null))
              : []),
          ].filter(Boolean),
        );
        if (receiptActor && contractOwners.has(receiptActor)) {
          selfApproval = true;
          blockers.push(
            `Self-approval forbidden (E05_SELF_APPROVAL): actor "${receiptActor}" cannot approve contract requiring independent verification.`,
          );
        }
      }
      const fresh = checkFreshness({
        receipt: receiptLoaded.data,
        contract: contractLoaded.data,
        repoDir: absRepo,
        headSha: targetSha,
        owner,
        ownerHistory,
      });
      if (!fresh.fresh) {
        for (const m of fresh.mismatches) blockers.push(`Post-merge stale receipt: ${m.message}`);
      }
    }
  } else if (independentRequired) {
    receiptValid = false;
    blockers.push(
      'Missing required independent evidence receipt (E05 / E07): contract requires verification.independent_required = true.',
    );
  }

  const ok = blockers.length === 0 && mergedIntoTrunk;
  return {
    ok,
    exitCode: ok ? 0 : 1,
    trunk,
    trunk_head: trunkVerify.stdout,
    target_sha: targetSha,
    merged_into_trunk: mergedIntoTrunk,
    receipt_valid: receiptValid,
    self_approval: selfApproval,
    blockers,
  };
}
