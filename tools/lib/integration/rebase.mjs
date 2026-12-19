import path from 'node:path';
import { getNodeRequiredCodeInputs } from '../graph/helpers.mjs';
import { runGit, shasMatch, resolveTrunk } from './helpers.mjs';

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

export function isIntraGraphBatchDriftOnly(absRepo, branchSha, trunk, intraGraphMergedShas, node) {
  if (!absRepo || !branchSha || !intraGraphMergedShas || intraGraphMergedShas.size === 0) return false;
  const trunkVerify = resolveTrunk(absRepo, trunk);
  if (!trunkVerify.ok || !trunkVerify.stdout) return false;
  const trunkSha = trunkVerify.stdout;
  if (shasMatch(branchSha, trunkSha)) return false;
  if (runGit(absRepo, ['merge-base', '--is-ancestor', trunkSha, branchSha]).ok) return false;
  if (getNodeRequiredCodeInputs(node).length > 0) {
    // Nodes declaring code input_dependencies / code_inputs must never waive trunk drift for unmerged inputs.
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
