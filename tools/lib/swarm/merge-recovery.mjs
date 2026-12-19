import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { endpointRank, minEndpoint, resolveAuthority } from '../authority.mjs';
import { loadLayeredProfiles } from '../dispatch.mjs';
import { validateReceipt } from '../evidence.mjs';
import { evaluateCiStatus, isMergedViaNonFirstParent, parseCiReport, shipStack } from '../integration.mjs';
import { containsRawCredentials, copyFileAtomicExclSync, isCredentialArtifactPath, readNdjsonSafe } from '../store-lock.mjs';
import { canonicalTrunkRef, inspectBaseInputs, reconcileGraph } from '../task-graph.mjs';
import { getNodeRequiredCodeInputs } from '../graph/helpers.mjs';
import { isNonEmptyString, runGit, validateGitBranchRef, isInsideDir } from './helpers.mjs';
import { resolveGraphAndLedgerPaths, loadControlPlaneContract } from './state.mjs';
import { executeMergePlan } from './merge-execute.mjs';

export function retainWorkerEvidence(
  repoDir,
  node,
  expectedSha,
  { inspectOnly = false, onTempWritten = null } = {},
) {
  const dest = fs.realpathSync.native(repoDir);
  const source = node.worktree ? fs.realpathSync.native(path.resolve(repoDir, node.worktree)) : dest;
  if (node.worktree && isInsideDir(source, dest)) throw new Error('Expected a separate worker worktree');
  const runs = source === dest ? source : path.join(source, '.stackpowers', 'runs');
  function sourceFile(ref) {
    const file = path.resolve(source, ref);
    if ((source !== dest && path.isAbsolute(ref)) || !isInsideDir(file, runs) ||
        !isInsideDir(fs.realpathSync.native(file), runs) || !fs.lstatSync(file).isFile()) {
      throw new Error('Cannot retain proof outside the worktree run store');
    }
    return file;
  }
  const receiptFile = sourceFile(node.evidence_ref);
  if (isCredentialArtifactPath(node.evidence_ref)) {
    throw Object.assign(new Error(`Credential artifact rejected from evidence retention: ${node.evidence_ref}`), {
      code: 'EVIDENCE_CREDENTIAL_REJECTED',
    });
  }
  const receiptRaw = fs.readFileSync(receiptFile, 'utf8');
  if (containsRawCredentials(receiptRaw)) {
    throw Object.assign(new Error(`Credential payload detected in proof file: ${node.evidence_ref}`), {
      code: 'EVIDENCE_CREDENTIAL_REJECTED',
    });
  }
  const receipt = JSON.parse(receiptRaw);
  if (!expectedSha || receipt.artifact?.kind !== 'git-commit' || receipt.artifact.identity !== expectedSha ||
      !validateReceipt(receipt, { baseDir: source }).pass_eligible) {
    throw new Error('Missing valid PASS proof for the exact slice commit');
  }

  const orderedRefs = [...new Set([...receipt.artifacts, node.evidence_ref])];
  for (const ref of orderedRefs) {
    const from = sourceFile(ref);
    if (isCredentialArtifactPath(ref)) {
      throw Object.assign(new Error(`Credential artifact rejected from evidence retention: ${ref}`), {
        code: 'EVIDENCE_CREDENTIAL_REJECTED',
      });
    }
    const content = fs.readFileSync(from, 'utf8');
    if (containsRawCredentials(content)) {
      throw Object.assign(new Error(`Credential payload detected in proof file: ${ref}`), {
        code: 'EVIDENCE_CREDENTIAL_REJECTED',
      });
    }
    if (source !== dest) {
      const to = path.resolve(dest, ref);
      if (!isInsideDir(to, path.join(dest, '.stackpowers', 'runs'))) throw new Error('Invalid proof destination');
      if (fs.existsSync(to)) {
        if (!fs.lstatSync(to).isFile() || !fs.readFileSync(from).equals(fs.readFileSync(to))) {
          throw new Error(`Conflicting proof file: ${ref}`);
        }
      }
    }
  }
  if (inspectOnly || source === dest) return receipt;

  // Publish referenced files first via atomic temp-file + exclusive link so an
  // interrupted transfer never leaves partial destination files or loses source proof.
  for (const ref of orderedRefs) {
    const from = sourceFile(ref);
    const to = path.resolve(dest, ref);
    if (!isInsideDir(to, path.join(dest, '.stackpowers', 'runs'))) throw new Error('Invalid proof destination');
    let dir = dest;
    for (const segment of path.relative(dest, path.dirname(to)).split(path.sep)) {
      dir = path.join(dir, segment);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir);
      if (!fs.lstatSync(dir).isDirectory()) throw new Error('Invalid proof destination directory');
    }
    try {
      copyFileAtomicExclSync(from, to, {
        onTempWritten:
          typeof onTempWritten === 'function'
            ? (tmpPath) => onTempWritten({ ref, from, to, tmpPath })
            : null,
      });
    } catch (err) {
      if (err?.code === 'EVIDENCE_CONFLICT') {
        throw new Error(`Conflicting proof file: ${ref}`);
      }
      throw err;
    }
  }
  const retained = JSON.parse(fs.readFileSync(path.resolve(dest, node.evidence_ref), 'utf8'));
  if (!validateReceipt(retained, { baseDir: dest }).pass_eligible || JSON.stringify(retained) !== JSON.stringify(receipt)) {
    throw new Error('Retained proof did not validate');
  }
  return retained;
}

export function isGitCommitAncestor(repoDir, ancestorSha, descendantSha) {
  if (!repoDir || !isNonEmptyString(ancestorSha) || !isNonEmptyString(descendantSha)) return false;
  const mb = runGit(repoDir, ['merge-base', ancestorSha.trim(), descendantSha.trim()]);
  return mb.ok && mb.stdout === ancestorSha.trim();
}

export function hasRecordedMergedEvent(ledgerPath, graphId, taskId, mergedSha) {
  const { records } = readNdjsonSafe(ledgerPath);
  return records.some(
    (r) =>
      r &&
      r.kind === 'MERGED' &&
      r.graph_id === graphId &&
      r.task_id === taskId &&
      r.refs?.merged_sha === mergedSha,
  );
}

export const STRUCTURAL_OR_DEP_SHIP_BLOCKER_RE =
  /\b(?:depends on unaccepted|invalidated|SCHEMA_[A-Z0-9_]*|OWNER_REQUIRED|(?:E05|E09|E13)(?:_[A-Z0-9_]*)?)\b/;

export function isStructuralOrDepShipBlocker(blocker) {
  return typeof blocker === 'string' && STRUCTURAL_OR_DEP_SHIP_BLOCKER_RE.test(blocker);
}

export function resolveShipStackFailure({ shipRes, uncertainRecovery = null } = {}) {
  // If shipStack failed only on trunk-drift fallout from an uncertain (ff/non-merge-parent) commit already on target, surface MERGE_RECOVERY_UNCERTAIN.
  const hasStructuralOrDepBlocker = (shipRes?.results || []).some((r) =>
    (r?.blockers || []).some((b) => isStructuralOrDepShipBlocker(b)),
  );
  if (uncertainRecovery && !hasStructuralOrDepBlocker) {
    return uncertainRecovery;
  }
  return {
    ok: false,
    exitCode: shipRes?.exitCode || 1,
    status: 'BLOCKED',
    code: 'SHIP_STACK_BLOCKED',
    error: `shipStack blocked merge: ${shipRes?.blocked_at || 'validation failed'}`,
    ship_stack: shipRes,
  };
}

export function mergeSwarm({
  repoDir,
  graphPath = null,
  targetBranch = null,
  authority = null,
  ciPath = null,
  ciData = null,
  profilePath = null,
  userProfilePath = null,
  trustRepoProfile = false,
  dryRun = false,
  cleanupWorktrees = undefined,
  onRetentionTempWritten = null,
  onAfterGitMerge = null,
} = {}) {
  const { absRepo, absGraph, ledgerPath, gitLockPath } = resolveGraphAndLedgerPaths(repoDir, graphPath);
  if (!fs.existsSync(absGraph)) {
    return { ok: false, exitCode: 2, error: `Task graph not found: ${absGraph}` };
  }

  let effectiveCleanupWorktrees = typeof cleanupWorktrees === 'boolean' ? cleanupWorktrees : true;
  if (cleanupWorktrees === undefined) {
    let profRes;
    try {
      profRes = loadLayeredProfiles({ repoDir: absRepo, profilePath, userProfilePath, trustRepoProfile });
    } catch (err) {
      return {
        ok: false,
        exitCode: 2,
        status: 'BLOCKED',
        code: 'PROFILE_LOAD_FAILED',
        error: `Failed to load layered profiles: ${err?.message || String(err)}`,
      };
    }
    if (!profRes.ok) {
      return {
        ...profRes,
        exitCode: profRes.exitCode || 2,
        status: 'BLOCKED',
        code: profRes.code || 'PROFILE_LOAD_FAILED',
      };
    }
    if (typeof profRes.profiles?.defaults?.cleanup_worktree_on_merge === 'boolean') {
      effectiveCleanupWorktrees = profRes.profiles.defaults.cleanup_worktree_on_merge;
    }
  }

  const graph = JSON.parse(fs.readFileSync(absGraph, 'utf8'));
  if (graph.hold?.active === true) {
    return { ok: false, exitCode: 1, status: 'BLOCKED', code: 'ANDON_HOLD', error: `Graph is on Andon hold: ${graph.hold.reason}` };
  }

  const contractRes = loadControlPlaneContract(absRepo, graph, null);
  if (!contractRes.ok || !contractRes.contract) {
    return { ok: false, exitCode: 2, error: contractRes.error || 'Missing control-plane contract' };
  }

  // E13: the CLI can narrow an existing graph grant, not create one.
  const graphGrant = resolveAuthority({ contract: contractRes.contract });
  const cliCap = resolveAuthority({ authority });
  if (!graphGrant.ok || !cliCap.ok) return { ok: false, exitCode: 2, error: graphGrant.error || cliCap.error };
  const allowed = minEndpoint(graphGrant.allowed_endpoint, cliCap.explicit_authority);
  if (endpointRank(allowed) < endpointRank('merged')) {
    return {
      ok: false,
      exitCode: 2,
      status: 'BLOCKED',
      code: 'E13_MERGE_NOT_AUTHORIZED',
      allowed_endpoint: graphGrant.contract_authority ? allowed : null,
      error: 'E13: Both the graph contract and the requested authority must allow merge',
    };
  }

  const effectiveTarget = isNonEmptyString(targetBranch)
    ? targetBranch.trim()
    : isNonEmptyString(graph.integration_branch)
      ? graph.integration_branch.trim()
      : 'main';
  // Git checks out a fully qualified ref detached. Validate the exact local
  // target first, then switch using only the branch name.
  const targetRef = canonicalTrunkRef(effectiveTarget);
  const targetHeadRes = targetRef?.startsWith('refs/heads/')
    ? runGit(absRepo, ['show-ref', '--verify', '--hash', targetRef])
    : { ok: false, stdout: '' };
  if (!targetRef?.startsWith('refs/heads/') ||
      (graph.integration_branch != null && canonicalTrunkRef(graph.integration_branch) !== targetRef) ||
      !targetHeadRes.ok || !targetHeadRes.stdout) {
    return { ok: false, exitCode: 2, status: 'BLOCKED', code: 'E32_TARGET_INVALID',
      error: 'Merge requires an existing local branch matching the declared target' };
  }
  const targetSha = targetHeadRes.stdout;
  const branchCheck = validateGitBranchRef(absRepo, targetRef.slice('refs/heads/'.length));
  if (!branchCheck.ok) return { ok: false, exitCode: 2, error: branchCheck.error };

  const decisions = (graph.nodes || []).filter((node) => node && (node.state === 'MERGED' || node.state === 'MERGE_READY'));
  const historical = decisions.filter((node) => node.state === 'MERGED');

  // Target-first inspection of MERGED / ACCEPTED / MERGE_READY nodes to detect interrupted merges cleanly.
  const knownGraphMergedShas = new Set();
  for (const h of historical) {
    let hSha = isNonEmptyString(h.merged_sha) ? h.merged_sha.trim() : null;
    if (!hSha && isNonEmptyString(h.evidence_ref)) {
      const evPath = path.resolve(absRepo, h.evidence_ref);
      if (fs.existsSync(evPath)) {
        try {
          const rec = JSON.parse(fs.readFileSync(evPath, 'utf8'));
          if (rec?.artifact?.kind === 'git-commit' && isNonEmptyString(rec?.artifact?.identity)) {
            hSha = rec.artifact.identity.trim();
          }
        } catch {
          // ignored; validated by reconcileGraph below
        }
      }
    }
    if (hSha && isGitCommitAncestor(absRepo, hSha, targetSha)) {
      knownGraphMergedShas.add(hSha);
    }
  }

  const recoveryByNode = new Map();
  let uncertainRecovery = null;
  for (const node of graph.nodes || []) {
    if (!node || (node.state !== 'ACCEPTED' && node.state !== 'MERGE_READY')) continue;
    const branchSha =
      isNonEmptyString(node.branch) && !node.branch.trim().startsWith('-')
        ? runGit(absRepo, ['show-ref', '--verify', '--hash', `refs/heads/${node.branch.trim()}`]).stdout
        : '';
    if (!branchSha) continue;
    const sameBranchAsTarget = canonicalTrunkRef(node.branch) === targetRef;
    if (sameBranchAsTarget) continue;
    const nonFirstParent = isMergedViaNonFirstParent(absRepo, branchSha, targetSha);
    if (nonFirstParent) {
      recoveryByNode.set(node.id, { action: 'reconcile', head: branchSha });
      knownGraphMergedShas.add(branchSha);
      continue;
    }
    const knownZeroCommitBranch = isNonEmptyString(node.base_sha) && node.base_sha.trim() === branchSha;
    if (!knownZeroCommitBranch && isGitCommitAncestor(absRepo, branchSha, targetSha)) {
      if (!uncertainRecovery) {
        uncertainRecovery = {
          ok: false,
          exitCode: 1,
          status: 'BLOCKED',
          code: 'MERGE_RECOVERY_UNCERTAIN',
          blocked_task: node.id,
          worktree_preserved: Boolean(node.worktree),
          error: `Task "${node.id}" commit ${branchSha.slice(0, 8)} is an ancestor of "${branchCheck.value}" without a merge-commit parent; refusing ambiguous recovery and preserving worktree.`,
        };
      }
      continue;
    }
    recoveryByNode.set(node.id, { action: 'merge', head: branchSha });
  }

  // A local opt-out skips CI, never supplies a passing CI check to a stricter slice.
  const graphCi = contractRes.contract.verification?.require_ci;
  const report = parseCiReport(ciData ?? ciPath, absRepo);
  if (!report.ok) return { ok: false, exitCode: 2, status: 'BLOCKED', error: report.error };
  const effectiveCiData = report.ciData;
  const shipRes = shipStack({
    graph,
    graphPath: absGraph,
    repoDir: absRepo,
    trunk: branchCheck.value,
    endpoint: 'merged',
    authority: 'merged',
    requireCi: graphCi !== false,
    ciPath,
    ciData: effectiveCiData,
    allowMergedAncestry: true,
    intraGraphMergedShas: knownGraphMergedShas,
  });

  if (!shipRes.ok) {
    return resolveShipStackFailure({ shipRes, uncertainRecovery });
  }

  if (uncertainRecovery) {
    return uncertainRecovery;
  }

  // Check every recorded MERGED / MERGE_READY decision against this target before checkout.
  if (decisions.length) {
    const prior = reconcileGraph(
      { ...graph, integration_branch: targetRef },
      { repoDir: absRepo, nodeIds: decisions.map((n) => n.id) },
    );
    if (!prior.reconciled) {
      const landed = prior.drifts.some((d) => d.state === 'MERGED');
      if (landed) {
        return {
          ok: false,
          exitCode: 1,
          status: 'BLOCKED',
          code: 'MERGED_EVIDENCE_INVALID',
          drifts: prior.drifts,
          error: 'Cannot confirm the recorded slice head and target',
        };
      }
      const uncertainMergeDrift = prior.drifts.find(
        (d) => d.code === 'MERGE_STATE_DRIFT' && d.certain_merge_parent !== true,
      );
      const nonRecoverableDrifts = prior.drifts.filter(
        (d) => !(d.code === 'MERGE_STATE_DRIFT' && d.certain_merge_parent === true),
      );
      if (nonRecoverableDrifts.length > 0) {
        return {
          ok: false,
          exitCode: 1,
          status: 'BLOCKED',
          code: uncertainMergeDrift && nonRecoverableDrifts.every((d) => d.code === 'MERGE_STATE_DRIFT')
            ? 'MERGE_RECOVERY_UNCERTAIN'
            : 'MERGE_READY_EVIDENCE_INVALID',
          worktrees_preserved: true,
          drifts: prior.drifts,
          error: uncertainMergeDrift
            ? uncertainMergeDrift.message
            : 'Cannot confirm the recorded slice head and target',
        };
      }
    }
  }

  const { merge_order: rawShipOrder, pending } = shipRes;
  const plan = rawShipOrder.map(({ id, branch }) => {
    const recInfo = recoveryByNode.get(id);
    if (recInfo?.action === 'reconcile') {
      return { id, branch, action: 'reconcile', merged_sha: recInfo.head };
    }
    return { id, branch, action: 'merge' };
  });
  const reconcile_order = plan
    .filter((p) => p.action === 'reconcile')
    .map(({ id, branch, merged_sha }) => ({ id, branch, merged_sha }));
  const merge_order = plan
    .filter((p) => p.action === 'merge')
    .map(({ id, branch }) => ({ id, branch }));
  const leftoverMergedWorktrees = effectiveCleanupWorktrees
    ? historical.filter((n) => isNonEmptyString(n.worktree))
    : [];

  if (plan.length && graphCi === true && !evaluateCiStatus(effectiveCiData, { requireChecks: true }).ci_passed) {
    return { ok: false, exitCode: 2, status: 'BLOCKED', code: 'E26_REQUIRED_CI',
      error: 'The graph requires named passing CI checks' };
  }

  // A worker snapshot cannot grant more than the control-plane agreement.
  // Bind that same agreement to audit and both transitions after checkout.
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const candidates = new Map();
  for (const item of plan) {
    const { id } = item;
    const node = byId.get(id);
    const active = loadControlPlaneContract(absRepo, graph, node);
    const grant = resolveAuthority({ contract: active.contract });
    if (!active.ok || !grant.ok || endpointRank(grant.allowed_endpoint) < endpointRank('merged')) {
      return { ok: false, exitCode: 1, status: 'BLOCKED', code: 'E13_MERGE_NOT_AUTHORIZED',
        blocked_task: id, error: active.error || grant.error || 'Control-plane contract does not authorize merge' };
    }
    if (node.worktree) {
      const worker = loadControlPlaneContract(path.resolve(absRepo, node.worktree), graph, node);
      if (fs.existsSync(worker.path) && (!worker.ok || !isDeepStrictEqual(worker.contract, active.contract))) {
        return { ok: false, exitCode: 1, status: 'BLOCKED', code: 'E07_STALE_CONTRACT',
          blocked_task: id, error: 'Worker and control-plane contracts disagree' };
      }
    }
    // A readiness-equivalent proof is not necessarily retainable for this
    // exact Git head. Check the entire batch without copying any files.
    const head = runGit(absRepo, ['show-ref', '--verify', '--hash', `refs/heads/${node.branch}`]).stdout;
    if (getNodeRequiredCodeInputs(node).length > 0 && head) {
      const depInputCheck = inspectBaseInputs(graph, node, { repoDir: absRepo, candidateSha: head });
      if (!depInputCheck.ok) {
        return {
          ok: false,
          exitCode: 1,
          status: 'BLOCKED',
          code: 'INPUT_DEPENDENCY_DRIFT',
          blocked_task: id,
          missing_inputs: depInputCheck.missing_required,
          base_inputs: depInputCheck,
          merged: [],
          reconciled: [],
          worktrees_preserved: true,
          error: `Task "${id}" commit ${head.slice(0, 8)} is missing required upstream input revision(s): [${depInputCheck.missing_required.join(', ')}]`,
        };
      }
    }
    try {
      retainWorkerEvidence(absRepo, node, head, { inspectOnly: true });
    } catch (err) {
      return { ok: false, exitCode: 1, status: 'BLOCKED', code: err?.code === 'EVIDENCE_CREDENTIAL_REJECTED' ? 'EVIDENCE_CREDENTIAL_REJECTED' : 'EVIDENCE_RETENTION_FAILED',
        blocked_task: id, merged: [], reconciled: [], worktrees_preserved: true, error: err.message };
    }
    candidates.set(id, { contract: active.contract, head, action: item.action });
  }

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      target_branch: branchCheck.value,
      merge_order,
      reconcile_order,
      plan,
      pending,
      ...(leftoverMergedWorktrees.length > 0 ? { cleanup_pending: leftoverMergedWorktrees.map((n) => n.id) } : {}),
      ship_stack: shipRes,
    };
  }

  if (!plan.length && !leftoverMergedWorktrees.length && (pending.length || !historical.length)) {
    return { ok: false, exitCode: 2, status: 'BLOCKED', code: 'NO_MERGE_CANDIDATES',
      error: 'No accepted or merge-ready tasks to merge', pending, stack_landed: false,
      merged_count: 0, merged: [], reconciled_count: 0, reconciled: [] };
  }
  return executeMergePlan({
    absRepo, absGraph, ledgerPath, gitLockPath, graph, targetRef, branchCheck,
    plan, merge_order, reconcile_order, leftoverMergedWorktrees, historical,
    byId, candidates, pending, effectiveCleanupWorktrees, ciPath, effectiveCiData,
    onRetentionTempWritten, onAfterGitMerge, retainWorkerEvidence, hasRecordedMergedEvent,
  });
}
