import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkFreshness, resolveContractOwner, resolveContractOwners, resolveGitHead, validateReceipt } from './evidence.mjs';
import { canonicalTrunkRef, inspectBaseInputs, normalizeWorktreeKey } from './task-graph.mjs';
import { resolveDirectExecutableFromShim } from './trigger-lint.mjs';

import { ENDPOINT_ORDER, endpointRank, resolveAuthority } from './authority.mjs';
export { ENDPOINT_ORDER, endpointRank, resolveAuthority, resolveAllowedEndpoint } from './authority.mjs';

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

function normalizeCheckStatus(raw) {
  if (!isNonEmptyString(raw)) return null;
  const s = raw.trim().toLowerCase();
  if (PASS_STATUSES.has(s)) return 'pass';
  if (FAIL_STATUSES.has(s)) return 'fail';
  if (PENDING_STATUSES.has(s)) return 'pending';
  return 'unknown';
}

function checkOutcome(status, conclusion, state) {
  const signals = [status, conclusion, state].map(normalizeCheckStatus);
  return ['fail', 'pending', 'unknown', 'pass'].find((signal) => signals.includes(signal)) ?? null;
}

const CI_SHA_KEYS = ['head_sha', 'commit_sha', 'sha'];

function extractCiSha(obj, expectedSha) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { present: false, value: null };
  const values = CI_SHA_KEYS.filter((key) => Object.hasOwn(obj, key)).map((key) => obj[key]);
  if (obj.commit && Object.hasOwn(obj.commit, 'oid')) values.push(obj.commit.oid);
  // Keep a mismatch visible through rollup grouping and report evaluation.
  for (const value of values) {
    if (isNonEmptyString(expectedSha) && !shasMatch(value, expectedSha)) return { present: true, value };
  }
  return { present: values.length > 0, value: values[0] };
}

function shasMatch(actual, expected) {
  return isNonEmptyString(actual) && isNonEmptyString(expected)
    && actual.trim().toLowerCase() === expected.trim().toLowerCase();
}

export function evaluateCiStatus(ciData, { expectedSha = null, requireChecks = false } = {}) {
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
  const topStatus = Array.isArray(ciData) ? null : checkOutcome(ciData.status, ciData.conclusion, ciData.state);
  const topShaInfo = extractCiSha(ciData, expectedSha);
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
      const identity = item.name || item.check || item.id;
      if (requireChecks && !isNonEmptyString(identity) && !Number.isInteger(identity)) {
        unknownChecks.push('unnamed-check');
        continue;
      }
      const name = String(identity || 'unnamed-check');
      const st = checkOutcome(item.status, item.conclusion, item.state);
      normalizedChecks.push({ name, status: st || 'unknown', ...(item.workflow ? { workflow: item.workflow } : {}) });
      if (st === 'fail') failedChecks.push(name);
      else if (st === 'pending') pendingChecks.push(name);
      else if (st === 'pass') passedChecks.push(name);
      else unknownChecks.push(name);

      if (isNonEmptyString(expectedSha)) {
        const itemShaInfo = extractCiSha(item, expectedSha);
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

  if (passedChecks.length > 0 || (!requireChecks && topStatus === 'pass')) {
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
    blockers: [requireChecks ? 'Required CI checks are unavailable (E10).' : 'CI report contains neither status nor checks'],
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

function unresolvedReviewCount(nodes, complete) {
  if (!Array.isArray(nodes) || nodes.some((thread) => typeof thread?.isResolved !== 'boolean')) return 'unavailable';
  const open = nodes.filter((thread) => !thread.isResolved).length;
  // A partial page can prove an open thread, never that all threads are resolved.
  return open > 0 || complete ? open : 'unavailable';
}

// Only the legacy, entirely unnumbered shape can rely on chronology alone.
function retryAttempt(item, runUrl, urlAttempt) {
  for (const id of [item.runId, item.run_id]) {
    if (id !== undefined && String(id) !== runUrl?.split('/').at(-1)) return NaN;
  }
  const fields = [urlAttempt, item.runAttempt, item.run_attempt].filter((x) => x !== undefined);
  if (!fields.length) return null;
  const attempt = Number(fields[0]);
  return Number.isSafeInteger(attempt) && attempt > 0 && fields.every((value) => String(value) === String(attempt))
    ? attempt : NaN;
}

function resolveGhCommand(bin) {
  if (process.platform !== 'win32') {
    return { command: bin, prefixArgs: [] };
  }
  const isWinCmd = /\.(cmd|bat)$/i.test(bin);
  if (!isWinCmd) {
    return { command: bin, prefixArgs: [] };
  }
  const direct = resolveDirectExecutableFromShim(bin);
  if (direct) {
    return { command: direct.command, prefixArgs: direct.prefixArgs };
  }
  try {
    const resolved = path.resolve(bin);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      const raw = fs.readFileSync(resolved, 'utf8');
      const shimDir = path.dirname(resolved);
      const expand = (s) =>
        s.replace(/%~dp0\\?/gi, `${shimDir}${path.sep}`).replace(/%dp0%\\?/gi, `${shimDir}${path.sep}`);
      const exeAndScript = raw.match(
        /(?:"([^"\r\n]+\.exe)"|([^\s"\r\n]+\.exe))\s+"([^"\r\n]+\.(?:m?js|cjs))"\s+%\*/i,
      );
      if (exeAndScript) {
        const exeAbs = path.resolve(shimDir, expand(exeAndScript[1] || exeAndScript[2]));
        const scriptAbs = path.resolve(shimDir, expand(exeAndScript[3]));
        if (
          fs.existsSync(exeAbs) &&
          fs.statSync(exeAbs).isFile() &&
          fs.existsSync(scriptAbs) &&
          fs.statSync(scriptAbs).isFile()
        ) {
          return { command: exeAbs, prefixArgs: [scriptAbs] };
        }
      }
      const bareExe = raw.match(/(?:^|\r?\n)\s*(?:@?call\s+)?([^\s"\r\n]+\.exe)\s+%\*/i);
      if (bareExe) {
        const exeAbs = path.resolve(shimDir, expand(bareExe[1]));
        if (fs.existsSync(exeAbs) && fs.statSync(exeAbs).isFile()) {
          return { command: exeAbs, prefixArgs: [] };
        }
      }
    }
  } catch {
    // Fall back to cmd.exe only for pure batch scripts without a wrapped executable
  }
  return { command: 'cmd.exe', prefixArgs: ['/d', '/c', bin] };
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

  const ghInv = resolveGhCommand(bin);
  const execGh = (ghArgs) => {
    const exe = ghInv.command;
    const args = [...ghInv.prefixArgs, ...ghArgs];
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
    'number,url,state,isDraft,headRefOid,baseRefName,mergeStateStatus,reviewDecision,statusCheckRollup',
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
  if (!headRefOid) {
    return { ok: false, blocked: true, error: 'Blocked (E10): GitHub PR headRefOid is unavailable.' };
  }
  const rollup = Array.isArray(prData?.statusCheckRollup) ? prData.statusCheckRollup : [];

  // gh identifies a job by its workflow, run URL and name. A display name
  // alone can suggest a retry, but cannot supersede another job's result.
  const byRun = new Map();
  for (const item of rollup) {
    const name = item?.name || item?.context;
    if (!isNonEmptyString(name)) {
      return { ok: false, blocked: true, error: 'Blocked (E10): missing GitHub check name or status context.' };
    }
    const binding = extractCiSha(item, headRefOid);
    const commitOid = binding.present ? binding.value : headRefOid;
    const workflow = item.workflowName || '';
    const job = String(item.detailsUrl || '').match(
      /^(https?:\/\/[^/]+\/[^/]+\/[^/]+\/actions\/runs\/\d+)\/(?:attempts\/(\d+)\/)?job\/(\d+)(?:[/?#]|$)/i,
    );
    const runUrl = job?.[1];
    const attempt = retryAttempt(item, runUrl, job?.[2]);
    const jobId = item.__typename === 'CheckRun' && item.status === 'COMPLETED' && isNonEmptyString(workflow)
      ? job?.[3] : null;
    const key = JSON.stringify([item.__typename, workflow, name, commitOid, runUrl || item.detailsUrl || item.targetUrl]);
    // GitHub's COMPLETED describes lifecycle, not success.
    const status = checkOutcome(item.status === 'COMPLETED' ? null : item.status, item.conclusion, item.state) || 'unknown';
    const check = { name, status, head_sha: commitOid, ...(workflow ? { workflow } : {}) };
    if (!byRun.has(key)) byRun.set(key, []);
    byRun.get(key).push({ check, jobId, attempt, start: Date.parse(item.startedAt), end: Date.parse(item.completedAt) });
  }

  const synthesizedChecks = [];
  const flakyReruns = [];
  for (const runs of byRun.values()) {
    runs.sort((a, b) => a.end - b.end);
    const latest = runs.at(-1);
    const prior = runs.slice(0, -1);
    const ordered = runs.every((r) => r.attempt === null) ||
      runs.every((r, i) => Number.isSafeInteger(r.attempt) && (i === 0 || runs[i - 1].attempt < r.attempt));
    const recovered = ordered && latest.check.status === 'pass' &&
      prior.some((r) => r.check.status === 'fail' && r.end < latest.end);
    if (recovered) flakyReruns.push(latest.check.name);
    // A plausible flake is diagnostic. Only distinct, ordered jobs can clear red.
    const verifiedRetry = recovered && new Set(runs.map((r) => r.jobId)).size === runs.length &&
      runs.every((r, i) => r.jobId && ['pass', 'fail'].includes(r.check.status) &&
        r.start <= r.end && (i === 0 || runs[i - 1].end < r.start));
    if (verifiedRetry) synthesizedChecks.push(latest.check);
    else synthesizedChecks.push(...runs.map((r) => r.check));
  }

  let unresolvedThreads = 'unavailable';
  const inline = prData?.reviewThreads;
  if (Array.isArray(inline?.nodes)) {
    unresolvedThreads = unresolvedReviewCount(inline.nodes, inline.pageInfo?.hasNextPage === false);
  } else if (Array.isArray(inline)) {
    unresolvedThreads = unresolvedReviewCount(inline, true);
  } else {
    const urlMatch = String(prData?.url || target).match(/https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/(\d+)/i);
    if (urlMatch) {
      const [, ownerName, repoName, prNum] = urlMatch;
      const gqlQuery =
        'query($owner:String!,$repo:String!,$num:Int!,$cursor:String){repository(owner:$owner,name:$repo){pullRequest(number:$num){headRefOid reviewThreads(first:100,after:$cursor){nodes{isResolved}pageInfo{hasNextPage endCursor}}}}}';
      const MAX_REVIEW_PAGES = 50;
      const allNodes = [];
      const seenCursors = new Set();
      let cursor = null;
      let complete = false;
      let failed = false;
      let reviewHead = undefined;
      let headMismatch = false;

      for (let pageIdx = 0; pageIdx < MAX_REVIEW_PAGES; pageIdx++) {
        const gqlArgs = [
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
          ...(cursor ? ['-f', `cursor=${cursor}`] : []),
        ];
        const gqlRes = execGh(gqlArgs);
        if (!gqlRes.ok) {
          failed = true;
          break;
        }
        let gqlParsed;
        try {
          gqlParsed = JSON.parse(gqlRes.stdout);
        } catch {
          failed = true;
          break;
        }
        if (gqlParsed?.errors != null && (!Array.isArray(gqlParsed.errors) || gqlParsed.errors.length > 0)) {
          failed = true;
          break;
        }
        const pull = gqlParsed?.data?.repository?.pullRequest;
        const page = pull?.reviewThreads;
        if (pull?.headRefOid !== undefined) {
          reviewHead = pull.headRefOid;
          if (!shasMatch(reviewHead, headRefOid)) {
            headMismatch = true;
          }
        }
        if (!Array.isArray(page?.nodes) || page.nodes.some((thread) => typeof thread?.isResolved !== 'boolean')) {
          failed = true;
          break;
        }
        allNodes.push(...page.nodes);
        if (page?.pageInfo?.hasNextPage === false) {
          complete = true;
          break;
        }
        if (page?.pageInfo?.hasNextPage === true) {
          const nextCursor = page?.pageInfo?.endCursor;
          if (!isNonEmptyString(nextCursor) || seenCursors.has(nextCursor)) {
            complete = false;
            break;
          }
          seenCursors.add(nextCursor);
          cursor = nextCursor;
          continue;
        }
        complete = false;
        break;
      }

      if (headMismatch) {
        return { ok: false, blocked: true, error: 'Blocked (E10): PR headRefOid changed or is unavailable during review lookup.' };
      }

      if (!failed) {
        unresolvedThreads = unresolvedReviewCount(allNodes, complete);
        if (unresolvedThreads === 0) {
          // Never combine green checks from one revision with clear threads from another.
          if (reviewHead === undefined) {
            const current = execGh(['pr', 'view', target, '--json', 'headRefOid']);
            if (current.ok) {
              try {
                reviewHead = JSON.parse(current.stdout)?.headRefOid;
              } catch {
                reviewHead = null;
              }
            }
          }
          if (!shasMatch(reviewHead, headRefOid)) {
            return { ok: false, blocked: true, error: 'Blocked (E10): PR headRefOid changed or is unavailable during review lookup.' };
          }
        }
      }
    }
  }

  // A clean merge state says nothing about which checks actually ran.
  return {
    ok: true,
    blocked: false,
    pr: {
      number: prData?.number ?? null,
      url: prData?.url ?? null,
      state: prData?.state ?? null,
      is_draft: prData?.isDraft === true,
      head_ref_oid: headRefOid,
      base_ref_name: prData?.baseRefName ?? null,
      merge_state_status: prData?.mergeStateStatus ?? null,
      review_decision: prData?.reviewDecision ?? null,
      unresolved_threads: unresolvedThreads,
      flaky_reruns: flakyReruns,
    },
    ciData: {
      ...(headRefOid ? { head_sha: headRefOid } : {}),
      checks: synthesizedChecks,
    },
  };
}

export function isMergedViaNonFirstParent(absRepo, targetSha, trunkSha) {
  const mergesRes = runGit(absRepo, ['rev-list', '--merges', '--parents', `${targetSha}..${trunkSha}`]);
  if (!mergesRes.ok || !mergesRes.stdout) return false;
  for (const line of mergesRes.stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const firstParent = parts[1];
    // Reject merges where targetSha was already on the first-parent line (fast-forward or 0-commit branch).
    if (firstParent === targetSha || runGit(absRepo, ['merge-base', '--is-ancestor', targetSha, firstParent]).ok) {
      continue;
    }
    for (let i = 2; i < parts.length; i++) {
      if (parts[i] === targetSha || runGit(absRepo, ['merge-base', '--is-ancestor', targetSha, parts[i]]).ok) {
        return true;
      }
    }
  }
  return false;
}

function resolveTrunk(repoDir, trunk) {
  const ref = canonicalTrunkRef(trunk);
  return ref ? runGit(repoDir, ['show-ref', '--verify', '--hash', ref]) : { ok: false };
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
  const trunkVerify = resolveTrunk(absRepo, trunk);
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
  verifierBaseDir = null,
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
  let liveCiData = null;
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
    liveCiData = probed.ciData;
  }

  const ciLoaded = parseCiReport(ciData ?? ciPath, effectiveBaseDir);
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
      verifierBaseDir: verifierBaseDir || (absRepo ? null : effectiveBaseDir),
      headSha: resolvedPrSha || repoHead,
      verifierPath,
      verifierRevision,
      owner,
      ownerHistory,
    });
    const wrongKind = repoHead && RECEIPT_REQUIRED_ENDPOINTS.has(requestedEndpoint) &&
      resolvedReceipt.artifact?.kind !== 'git-commit';
    receiptFresh = freshness.fresh && !wrongKind;
    if (wrongKind) blockers.push('Git shipping requires a git-commit receipt (E07).');
    if (!receiptFresh) {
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
    const base = livePrReport.base_ref_name;
    if (!isNonEmptyString(base)) {
      hasWaitOrBlock = true;
      blockers.push('GitHub PR baseRefName is unavailable (E10).');
    } else if (base !== String(trunk).replace(/^refs\/heads\//, '')) {
      hasHardFailure = true;
      blockers.push(`GitHub PR baseRefName "${base}" does not match requested trunk "${trunk}".`);
    }
    const state = String(livePrReport.state || 'UNKNOWN').toUpperCase();
    const mergeState = String(livePrReport.merge_state_status || 'UNKNOWN').toUpperCase();
    const review = String(livePrReport.review_decision || '').toUpperCase();
    if (state !== 'OPEN') {
      if (state === 'CLOSED' || state === 'MERGED') hasHardFailure = true;
      else hasWaitOrBlock = true;
      blockers.push(`GitHub PR state is ${state}; only OPEN pull requests can be ready.`);
    }
    if (livePrReport.is_draft || mergeState !== 'CLEAN') {
      if (mergeState === 'DIRTY') hasHardFailure = true;
      else hasWaitOrBlock = true;
      blockers.push(`GitHub PR is not mergeable: ${livePrReport.is_draft ? 'DRAFT' : mergeState}.`);
    }
    if (typeof livePrReport.unresolved_threads === 'number' && livePrReport.unresolved_threads > 0) {
      hasHardFailure = true;
      blockers.push(`Unresolved GitHub PR review thread(s): ${livePrReport.unresolved_threads} open thread(s) must be resolved or rebutted.`);
    } else if (livePrReport.unresolved_threads === 'unavailable') {
      hasWaitOrBlock = true;
      const message = 'REVIEW_THREADS_UNAVAILABLE: GitHub reviewThreads could not be verified (E10).';
      warnings.push(message);
      blockers.push(message);
    }
    if (review && review !== 'APPROVED') {
      if (review === 'CHANGES_REQUESTED') hasHardFailure = true;
      else hasWaitOrBlock = true;
      blockers.push(`GitHub PR reviewDecision is ${review}; resolve required reviews before shipping.`);
    }
    if (livePrReport.flaky_reruns.length > 0) {
      warnings.push(`CI_FLAKE_RERUN_DETECTED: failure followed by success for [${livePrReport.flaky_reruns.join(', ')}]; ambiguous attempts stay separate.`);
    }
  }

  // CI check & Forge availability honesty (E10, E26, E07/E32 SHA freshness)
  const requireChecks = resolvedContract?.verification?.require_ci === true;
  const effectiveRequireCi =
    Boolean(requireCi) ||
    ciLoaded.ciData !== null ||
    isNonEmptyString(ciPath) ||
    Boolean(pr !== null && pr !== undefined && String(pr).trim() !== '') ||
    requireChecks;
  // A file may supplement a live probe, never replace or certify it.
  const reports = livePrReport ? [liveCiData] : [];
  if (!livePrReport || ciData != null || isNonEmptyString(ciPath)) reports.push(ciLoaded.ciData);
  const evaluations = reports.map((data) => evaluateCiStatus(data, { expectedSha: resolvedPrSha, requireChecks }));
  const ciEval = evaluations.find((e) => e.ci_status === 'fail')
    ?? evaluations.find((e) => e.ci_status === 'unavailable')
    ?? evaluations.find((e) => e.ci_status === 'pending')
    ?? evaluations[0];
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
    ci_checks: evaluations.flatMap((e) => e.checks),
    ...(evaluations.some((e) => e.ci_sha_fresh !== undefined)
      ? { ci_sha_fresh: !evaluations.some((e) => e.ci_sha_fresh === false) } : {}),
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

function isIntraGraphBatchDriftOnly(absRepo, branchSha, trunk, intraGraphMergedShas, node) {
  if (!absRepo || !branchSha || !intraGraphMergedShas || intraGraphMergedShas.size === 0) return false;
  const trunkVerify = resolveTrunk(absRepo, trunk);
  if (!trunkVerify.ok || !trunkVerify.stdout) return false;
  const trunkSha = trunkVerify.stdout;
  if (shasMatch(branchSha, trunkSha)) return false;
  if (runGit(absRepo, ['merge-base', '--is-ancestor', trunkSha, branchSha]).ok) return false;
  if (Array.isArray(node?.input_dependencies) && node.input_dependencies.length > 0) {
    // Nodes declaring code input_dependencies must never waive trunk drift for unmerged inputs.
    return false;
  }
  const mbRes = runGit(absRepo, ['merge-base', branchSha, trunkSha]);
  if (!mbRes.ok || !mbRes.stdout) return false;
  const revRes = runGit(absRepo, ['rev-list', '--first-parent', '--parents', `${mbRes.stdout}..${trunkSha}`]);
  if (!revRes.ok || !revRes.stdout) return false;
  const lines = revRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  for (const line of lines) {
    const parts = line.split(/\s+/);
    if (parts.length < 3) return false;
    const mergedParents = parts.slice(2);
    if (!mergedParents.every((p) => intraGraphMergedShas.has(p))) return false;
  }
  return true;
}

export function shipStack({
  graph,
  repoDir = null,
  trunk = null,
  endpoint = 'merge-ready',
  authority = null,
  ciPath = null,
  ciData = null,
  requireCi = true,
  baseDir = null,
  allowMergedAncestry = false,
  intraGraphMergedShas = null,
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
    for (const field of ['depends_on', 'invalidated_by']) {
      if (!Array.isArray(n[field]) || !n[field].every(isNonEmptyString)) {
        return {
          ok: false, exitCode: 1, ready: false, blocked_at: n.id, merge_order: [],
          error: `SCHEMA_BAD_FIELD: Task "${n.id}" ${field} must be an array of non-empty IDs.`,
          results: [],
        };
      }
    }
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
    const unmetDeps = node.depends_on.filter((id) =>
      !['ACCEPTED', 'MERGE_READY', 'MERGED'].includes(stateById.get(id)));
    // Historical rows skip readiness checks, not dependency or invalidation gates.
    if (node.state === 'MERGED' && !unmetDeps.length && !node.invalidated_by.length) {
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

    if (node.invalidated_by.length > 0) {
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

    if (
      node.input_dependencies !== undefined &&
      (!Array.isArray(node.input_dependencies) ||
        !node.input_dependencies.every(isNonEmptyString) ||
        node.input_dependencies.some((depId) => !node.depends_on.includes(depId)))
    ) {
      const entry = {
        id: node.id,
        state: node.state,
        ready: false,
        exitCode: 1,
        blockers: [
          ...ownershipBlockers,
          `INVALID_INPUT_DEPENDENCY: Task "${node.id}" input_dependencies must be an array of IDs listed in depends_on.`,
        ],
      };
      results.push(entry);
      if (!blockedAt) blockedAt = node.id;
      overallExit = 1;
      continue;
    }

    const requiredInputDeps = Array.isArray(node.input_dependencies) ? node.input_dependencies : [];
    if (
      node.state === 'PENDING' &&
      requiredInputDeps.length > 0 &&
      node.evidence_ref === null &&
      !isNonEmptyString(node.worktree) &&
      ownershipBlockers.length === 0
    ) {
      const unmergedInputDeps = requiredInputDeps.filter((depId) => stateById.get(depId) !== 'MERGED');
      results.push({
        id: node.id,
        state: node.state,
        branch: node.branch,
        ready: true,
        exitCode: 0,
        skipped: true,
        deferred_pending_wave: true,
        waiting_for_integrated_inputs: unmergedInputDeps,
        blockers: [],
      });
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

    if (
      !worktreeMissing &&
      node.state !== 'PENDING' &&
      node.state !== 'MERGED' &&
      requiredInputDeps.length > 0 &&
      branchSha &&
      (repoDir || targetRepoDir)
    ) {
      const inputDepCheck = inspectBaseInputs(graph, node, {
        repoDir: repoDir ? path.resolve(repoDir) : targetRepoDir,
        candidateSha: branchSha,
      });
      if (!inputDepCheck.ok) {
        preBlockers.push(
          `INPUT_DEPENDENCY_DRIFT: Task "${node.id}" commit ${branchSha.slice(0, 8)} is missing required upstream input revision(s): [${inputDepCheck.missing_required.join(', ')}].`,
        );
      }
    }

    const waiveIntraGraphDrift =
      !worktreeMissing &&
      node.state !== 'PENDING' &&
      isIntraGraphBatchDriftOnly(
        repoDir ? path.resolve(repoDir) : targetRepoDir,
        branchSha,
        effectiveTrunk,
        intraGraphMergedShas,
        node,
      );

    const checkRes = worktreeMissing
      ? { ready: false, exitCode: 1, blockers: [] }
      : checkIntegration({
          repoDir: targetRepoDir,
          prHead: branchSha,
          expectedHead: branchSha,
          trunk: effectiveTrunk,
          // PENDING is inspected, never executed. Every actual candidate needs its own grant.
          endpoint: node.state === 'PENDING' && endpoint === 'merged' ? 'merge-ready' : endpoint,
          authority,
          ciPath,
          ciData,
          requireCi,
          smartRebase: waiveIntraGraphDrift,
          allowMergedAncestry: Boolean(allowMergedAncestry && node.state !== 'PENDING'),
          requireMergeParent: Boolean(allowMergedAncestry && node.state !== 'PENDING'),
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
    // Inspection visits every node. Only ready, accepted work can enter the plan.
    order: order.map((n) => n.id),
    pending: order.filter((n) => n.state === 'PENDING').map((n) => n.id),
    merge_order: overallExit === 0 && endpointRank(endpoint) >= endpointRank('merge-ready')
      ? order.filter((n) => n.state === 'ACCEPTED' || n.state === 'MERGE_READY')
        .map(({ id, branch }) => ({ id, branch }))
      : [],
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
  verifierBaseDir = null,
  verifierRef = null,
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
  const trunkVerify = resolveTrunk(absRepo, trunk);
  if (!trunkVerify.ok || !trunkVerify.stdout) {
    return {
      ok: false,
      exitCode: 2,
      error: `Trunk ref "${trunk}" does not exist`,
      blockers: [`Trunk ref "${trunk}" does not exist`],
    };
  }

  const head = resolveGitHead(absRepo);
  const targetSha = mergeSha ?? head;
  const blockers = [];

  let mergedIntoTrunk = false;
  if (!targetSha) {
    blockers.push('Repository has no HEAD commit.');
  } else if (typeof targetSha !== 'string' || !/^(?:[\da-f]{40}|[\da-f]{64})$/i.test(targetSha)) {
    blockers.push('Post-merge audit requires a full commit SHA.');
  } else {
    // --is-ancestor alone also accepts a tag object after peeling it.
    const ancestorRes = runGit(absRepo, ['merge-base', targetSha, trunkVerify.stdout]);
    mergedIntoTrunk = ancestorRes.ok && shasMatch(ancestorRes.stdout, targetSha);
    if (!mergedIntoTrunk) {
      blockers.push(`Target commit ${targetSha.slice(0, 8)} is not an ancestor of trunk "${trunk}".`);
    }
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
    } else if (receiptLoaded.data.artifact?.kind !== 'git-commit') {
      receiptValid = false;
      blockers.push('Post-merge audit requires a git-commit receipt (E07).');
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
      const effectiveVerifierRef = isNonEmptyString(verifierRef)
        ? verifierRef.trim()
        : mergedIntoTrunk && isNonEmptyString(targetSha)
          ? targetSha
          : null;
      const fresh = checkFreshness({
        receipt: receiptLoaded.data,
        contract: contractLoaded.data,
        repoDir: absRepo,
        verifierBaseDir: verifierBaseDir || (absRepo ? null : effectiveBaseDir),
        verifierRef: effectiveVerifierRef,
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
