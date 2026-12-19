import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveDirectExecutableFromShim } from '../trigger-lint.mjs';
import { isNonEmptyString, checkOutcome, extractCiSha, shasMatch } from './helpers.mjs';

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

export function unresolvedReviewCount(nodes, complete) {
  if (!Array.isArray(nodes) || nodes.some((thread) => typeof thread?.isResolved !== 'boolean')) return 'unavailable';
  const open = nodes.filter((thread) => !thread.isResolved).length;
  // A partial page can prove an open thread, never that all threads are resolved.
  return open > 0 || complete ? open : 'unavailable';
}

// Only the legacy, entirely unnumbered shape can rely on chronology alone.
export function retryAttempt(item, runUrl, urlAttempt) {
  for (const id of [item.runId, item.run_id]) {
    if (id !== undefined && String(id) !== runUrl?.split('/').at(-1)) return NaN;
  }
  const fields = [urlAttempt, item.runAttempt, item.run_attempt].filter((x) => x !== undefined);
  if (!fields.length) return null;
  const attempt = Number(fields[0]);
  return Number.isSafeInteger(attempt) && attempt > 0 && fields.every((value) => String(value) === String(attempt))
    ? attempt : NaN;
}

export function resolveGhCommand(bin) {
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
