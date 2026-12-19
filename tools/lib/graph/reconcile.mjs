import fs from 'node:fs';
import path from 'node:path';
import { checkFreshness, resolveContractOwners, validateReceipt } from '../evidence.mjs';
import { endpointRank, resolveAuthority } from '../authority.mjs';
import { isMergedViaNonFirstParent } from '../integration/rebase.mjs';
import {
  ACTIVE_BRANCH_STATES, isNonEmptyString, canonicalTrunkRef, matchesReadyCandidate,
  resolveBranchSha, isCommitAncestor, resolveEffectiveVerifierRef, readJsonSafe, resolveRefFile,
} from './helpers.mjs';
import { inspectBaseInputs } from './schema-ops.mjs';

export function reconcileGraph(graph, { repoDir = null, baseDir = null, nodeIds = null } = {}) {
  if (!graph || !Array.isArray(graph.nodes)) {
    return { ok: false, exitCode: 2, error: 'Invalid graph object', drifts: [] };
  }

  const absRepo = repoDir ? path.resolve(repoDir) : null;
  const effectiveBase = baseDir ? path.resolve(baseDir) : absRepo || process.cwd();
  const filterSet = Array.isArray(nodeIds) ? new Set(nodeIds) : nodeIds instanceof Set ? nodeIds : null;
  const drifts = [];
  const nodeReports = [];

  for (const node of graph.nodes) {
    if (filterSet && !filterSet.has(node?.id)) continue;
    const nodeIssues = [];
    if (node.state === 'MERGED' && !absRepo) {
      nodeIssues.push({ code: 'EVIDENCE_STALE', message: 'Cannot verify target inclusion without a repository.' });
    }
    let nodeRepoDir = absRepo;
    if (isNonEmptyString(node.worktree) && ACTIVE_BRANCH_STATES.has(node.state)) {
      const wtAbs = path.isAbsolute(node.worktree.trim())
        ? node.worktree.trim()
        : path.resolve(effectiveBase, node.worktree.trim());
      if (fs.existsSync(wtAbs) && fs.statSync(wtAbs).isDirectory()) {
        nodeRepoDir = wtAbs;
      } else {
        nodeRepoDir = null;
        nodeIssues.push({ code: 'WORKTREE_MISSING', message: `Worktree path "${node.worktree}" missing on disk` });
      }
    }

    let branchSha = null;
    if (nodeRepoDir && isNonEmptyString(node.branch)) {
      const branchName = node.branch.trim();
      if (!branchName.startsWith('-')) branchSha = resolveBranchSha(nodeRepoDir, `refs/heads/${branchName}`);
      if (!branchSha && ACTIVE_BRANCH_STATES.has(node.state)) {
        nodeIssues.push({ code: 'BRANCH_MISSING', message: `Active branch "${node.branch}" does not exist in ${nodeRepoDir}` });
      }
    }

    if (['ACCEPTED', 'MERGE_READY', 'MERGED'].includes(node.state)) {
      const evRefDir = nodeRepoDir || absRepo;
      let resolvedContract = null;
      const effectiveContractRef = node.contract_ref ?? graph.contract_ref ?? null;
      if (isNonEmptyString(effectiveContractRef)) {
        const cFile =
          resolveRefFile(effectiveContractRef, { repoDir: absRepo, baseDir: effectiveBase }) ||
          resolveRefFile(effectiveContractRef, { repoDir: evRefDir, baseDir: effectiveBase });
        if (cFile) {
          const cLoaded = readJsonSafe(cFile);
          if (!cLoaded.ok) {
            nodeIssues.push({ code: 'CONTRACT_INVALID', message: cLoaded.error });
          } else {
            resolvedContract = cLoaded.data;
          }
        } else if (absRepo) {
          nodeIssues.push({ code: 'CONTRACT_MISSING', message: `Contract ref not found: ${effectiveContractRef}` });
        }
      } else if (absRepo) {
        nodeIssues.push({ code: 'CONTRACT_MISSING', message: `Task "${node.id}" is missing contract_ref` });
      }

      if (resolvedContract) {
        const targetEndpoint = node.state === 'MERGED' ? 'merged' : node.state === 'MERGE_READY' ? 'merge-ready' : 'accepted';
        const authRes = resolveAuthority({ contract: resolvedContract });
        if (!authRes.ok) {
          nodeIssues.push({
            code: 'E13_AUTHORITY_EXCEEDED',
            message: authRes.error || `Invalid contract authority for task "${node.id}"`,
          });
        } else if (endpointRank(targetEndpoint) > endpointRank(authRes.allowed_endpoint)) {
          nodeIssues.push({
            code: 'E13_AUTHORITY_EXCEEDED',
            message: `Authority boundary violation (E13): contract endpoint/authority "${authRes.allowed_endpoint}" blocks state "${node.state}" for task "${node.id}"`,
          });
        }
      }

      if (!isNonEmptyString(node.evidence_ref)) {
        if (absRepo) {
          nodeIssues.push({
            code: 'EVIDENCE_MISSING',
            message: `Task "${node.id}" in state ${node.state} is missing required evidence_ref`,
          });
        }
      } else {
        const evAbs =
          resolveRefFile(node.evidence_ref, { repoDir: evRefDir, baseDir: effectiveBase }) ||
          (path.isAbsolute(node.evidence_ref) ? node.evidence_ref : path.resolve(effectiveBase, node.evidence_ref));
        const rLoaded = readJsonSafe(evAbs);
        if (!rLoaded.ok) {
          nodeIssues.push({ code: 'EVIDENCE_MISSING', message: rLoaded.error });
        } else {
          const val = validateReceipt(rLoaded.data, { baseDir: evRefDir || effectiveBase });
          if (!val.valid) {
            nodeIssues.push({ code: 'EVIDENCE_INVALID', message: val.errors.map((e) => e.message).join('; ') });
          } else if (rLoaded.data.verdict !== 'PASS') {
            nodeIssues.push({ code: 'E31_NON_PASS_VERDICT', message: `Evidence receipt verdict is ${rLoaded.data.verdict}, expected PASS` });
          } else {
            const independentRequired =
              typeof resolvedContract?.verification === 'object' &&
              resolvedContract?.verification?.independent_required === true;
            if (independentRequired) {
              const receiptActor = isNonEmptyString(rLoaded.data?.actor) ? rLoaded.data.actor.trim() : '';
              const owners = new Set(
                [
                  ...resolveContractOwners(resolvedContract),
                  isNonEmptyString(node.owner) ? node.owner.trim() : null,
                  ...(Array.isArray(node.owner_history)
                    ? node.owner_history.map((o) => (isNonEmptyString(o) ? o.trim() : null))
                    : []),
                ].filter(Boolean),
              );
              if (receiptActor && owners.has(receiptActor)) {
                nodeIssues.push({
                  code: 'E05_SELF_APPROVAL',
                  message: `Actor "${receiptActor}" cannot self-approve task "${node.id}" requiring independent verification`,
                });
              }
            }

            // A missing active branch already has a drift. Detached graphs still
            // need a freshness check: reading a receipt does not establish HEAD.
            const missingBranch = nodeRepoDir && isNonEmptyString(node.branch) && !branchSha;
            if (node.state === 'MERGED' ? absRepo : !missingBranch) {
              let effectiveHeadSha = branchSha;
              let landedIncluded = false;
              if (node.state === 'MERGED' || node.state === 'MERGE_READY') {
                const landed = node.state === 'MERGED';
                const recorded = landed && (Object.hasOwn(node, 'merged_into') || Object.hasOwn(node, 'merged_sha') ||
                  Object.hasOwn(node, 'ready_sha'));
                const target = recorded ? node.merged_into : node.ready_into ?? graph.integration_branch ?? 'main';
                const trunkRef = canonicalTrunkRef(target);
                if (landed) effectiveHeadSha = recorded ? node.merged_sha : branchSha ?? rLoaded.data.artifact.identity;
                if (rLoaded.data.artifact.kind !== 'git-commit') {
                  nodeIssues.push({ code: 'EVIDENCE_STALE', message: `${node.state} requires git-commit evidence.` });
                }
                if ((graph.integration_branch != null && canonicalTrunkRef(graph.integration_branch) !== trunkRef) ||
                    !matchesReadyCandidate(node, effectiveHeadSha, trunkRef)) {
                  nodeIssues.push({ code: 'EVIDENCE_STALE', message: 'Task head or target conflicts with the readiness decision.' });
                }
                if (!landed && Object.hasOwn(node, 'ready_into') && !resolveBranchSha(absRepo, trunkRef)) {
                  nodeIssues.push({ code: 'EVIDENCE_STALE', message: `Ready target branch "${target}" is missing.` });
                }
                if (landed) {
                  landedIncluded = isCommitAncestor(nodeRepoDir, effectiveHeadSha, resolveBranchSha(nodeRepoDir, trunkRef));
                  if (!landedIncluded) {
                    nodeIssues.push({ code: 'EVIDENCE_STALE', message: `Merged head is not included in trunk "${target}".` });
                  }
                }
              }
              const fresh = checkFreshness({
                receipt: rLoaded.data,
                contract: resolvedContract,
                repoDir: nodeRepoDir,
                verifierBaseDir: nodeRepoDir || effectiveBase,
                verifierRef: resolveEffectiveVerifierRef(nodeRepoDir, effectiveHeadSha, { forceRef: landedIncluded }),
                headSha: effectiveHeadSha,
                owner: node.owner ?? null,
                ownerHistory: Array.isArray(node.owner_history) ? node.owner_history : [],
              });
              if (!fresh.fresh) {
                nodeIssues.push({ code: 'EVIDENCE_STALE', message: fresh.mismatches.map((m) => m.message).join('; ') });
              }
              if (absRepo && effectiveHeadSha && (node.state === 'ACCEPTED' || node.state === 'MERGE_READY')) {
                const mergeTarget = isNonEmptyString(node.ready_into)
                  ? node.ready_into.trim()
                  : isNonEmptyString(graph.integration_branch)
                    ? graph.integration_branch.trim()
                    : null;
                const mergeTargetRef = mergeTarget ? canonicalTrunkRef(mergeTarget) : null;
                const mergeTargetSha = mergeTargetRef ? resolveBranchSha(absRepo, mergeTargetRef) : null;
                const sameBranchAsTarget =
                  Boolean(mergeTargetRef && isNonEmptyString(node.branch) && canonicalTrunkRef(node.branch) === mergeTargetRef);
                if (mergeTargetSha && !sameBranchAsTarget) {
                  const nonFirstParent = isMergedViaNonFirstParent(absRepo, effectiveHeadSha, mergeTargetSha);
                  const knownZeroCommitBranch =
                    isNonEmptyString(node.base_sha) && node.base_sha.trim() === effectiveHeadSha;
                  const includedWithoutMergeParent =
                    !nonFirstParent &&
                    !knownZeroCommitBranch &&
                    isCommitAncestor(absRepo, effectiveHeadSha, mergeTargetSha);
                  if (nonFirstParent || includedWithoutMergeParent) {
                    nodeIssues.push({
                      code: 'MERGE_STATE_DRIFT',
                      certain_merge_parent: nonFirstParent,
                      target_branch: mergeTarget,
                      merged_sha: effectiveHeadSha,
                      message: nonFirstParent
                        ? `Task "${node.id}" is ${node.state} in graph, but commit ${effectiveHeadSha.slice(0, 8)} is already merged into "${mergeTarget}"; resume mergeSwarm to reconcile without duplicate merge.`
                        : `Task "${node.id}" is ${node.state} in graph, and commit ${effectiveHeadSha.slice(0, 8)} is an ancestor of "${mergeTarget}" without a merge-commit parent; reconciliation is uncertain (preserve worktree).`,
                    });
                  }
                }
              }
              if (absRepo && effectiveHeadSha && Array.isArray(node.input_dependencies) && node.input_dependencies.length > 0) {
                const depInputCheck = inspectBaseInputs(graph, node, { repoDir: absRepo, candidateSha: effectiveHeadSha });
                if (!depInputCheck.ok) {
                  nodeIssues.push({
                    code: 'INPUT_DEPENDENCY_DRIFT',
                    missing_inputs: depInputCheck.missing_required,
                    message: `Task "${node.id}" commit ${effectiveHeadSha.slice(0, 8)} is missing required upstream input revision(s): [${depInputCheck.missing_required.join(', ')}]`,
                  });
                }
              }
            }
          }
        }
      }
    }

    for (const iss of nodeIssues) {
      drifts.push({ id: node.id, state: node.state, ...iss });
    }
    nodeReports.push({ id: node.id, state: node.state, clean: nodeIssues.length === 0, issues: nodeIssues });
  }

  const reconciled = drifts.length === 0;
  return {
    ok: reconciled,
    exitCode: reconciled ? 0 : 1,
    reconciled,
    graph_id: graph.graph_id ?? null,
    drifts,
    nodes: nodeReports,
  };
}
