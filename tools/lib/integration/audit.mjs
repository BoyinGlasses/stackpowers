import fs from 'node:fs';
import path from 'node:path';
import { checkFreshness } from '../evidence/freshness.mjs';
import { resolveContractOwners, validateReceipt } from '../evidence/receipt.mjs';
import { resolveGitHead } from '../evidence/git-digest.mjs';
import { isNonEmptyString, runGit, shasMatch, resolveTrunk, loadOptionalJson } from './helpers.mjs';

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
