import fs from 'node:fs';
import path from 'node:path';
import { checkFreshness, resolveContractOwners, validateReceipt } from '../evidence.mjs';
import { endpointRank, resolveAuthority } from '../authority.mjs';
import { checkIntegration } from '../integration/merge-eligibility.mjs';
import { isMergedViaNonFirstParent } from '../integration/rebase.mjs';
import {
  TASK_STATES, TASK_STATE_SET, OWNER_REQUIRED_STATES, ACTIVE_BRANCH_STATES,
  SATISFIED_DEP_STATES, ALLOWED_TRANSITIONS, isNonEmptyString, canonicalTrunkRef,
  matchesReadyCandidate, resolveBranchSha, isCommitAncestor, hasConfiguredGitRemote,
  resolveEffectiveVerifierRef, cloneGraph, readJsonSafe, inferGraphBaseDir,
  resolveRefFile, normalizeWorktreeKey,
} from './helpers.mjs';
import { validateTaskGraph, inspectBaseInputs } from './schema-ops.mjs';

export function prepareTransition({
  graph = null,
  graphPath = null,
  id,
  to,
  owner = null,
  branch = null,
  worktree = undefined,
  evidenceRef = null,
  contract = null,
  contractPath = null,
  receipt = null,
  receiptPath = null,
  ciData = null,
  ciPath = null,
  trunk = null,
  baseRef = null,
  repoDir = null,
  baseDir = null,
  reason = null,
  clearInvalidation = false,
  now = null,
  dryRun = false,
} = {}) {
  let workingGraph = graph ? cloneGraph(graph) : null;
  const resolvedGraphPath = graphPath ? path.resolve(graphPath) : null;

  if (!workingGraph && resolvedGraphPath) {
    const loaded = readJsonSafe(resolvedGraphPath);
    if (!loaded.ok) {
      return { ok: false, exitCode: 2, error: loaded.error };
    }
    workingGraph = loaded.data;
  }

  if (!workingGraph || !Array.isArray(workingGraph.nodes)) {
    return { ok: false, exitCode: 2, error: 'Missing or invalid task graph' };
  }

  if (!isNonEmptyString(id)) {
    return { ok: false, exitCode: 2, error: 'transitionTask requires --id <task-id>' };
  }
  if (!isNonEmptyString(to) || !TASK_STATE_SET.has(to)) {
    return {
      ok: false,
      exitCode: 2,
      error: `Invalid target state "${to}": expected one of ${TASK_STATES.join('|')}`,
    };
  }

  const node = workingGraph.nodes.find((n) => n.id === id);
  if (!node) {
    return { ok: false, exitCode: 2, id, error: `Task node "${id}" not found in graph` };
  }

  const reject = (exitCode, errorMsg, extra = {}) => ({
    ok: false,
    exitCode,
    id: node.id,
    state: node.state,
    previous_state: node.state,
    attempted_to: to,
    error: errorMsg,
    ...extra,
  });

  // Andon hold cord enforcement: freeze write/advance transitions while hold is active
  if (workingGraph.hold && workingGraph.hold.active === true && to !== 'BLOCKED' && to !== 'NEEDS_DECISION') {
    return reject(
      2,
      `ANDON_HOLD_ACTIVE: Task graph "${workingGraph.graph_id || 'unknown'}" is frozen under Andon hold ("${workingGraph.hold.reason || 'emergency freeze'}"); release via "sp graph hold --release" before transitioning "${id}" to ${to}.`,
      { hold: workingGraph.hold },
    );
  }

  // Validate graph structural health first
  const graphBaseDir = inferGraphBaseDir(resolvedGraphPath);
  const wtValidationBase = baseDir ? path.resolve(baseDir) : repoDir ? path.resolve(repoDir) : graphBaseDir;
  const validation = validateTaskGraph(workingGraph, { baseDir: wtValidationBase });
  if (!validation.valid) {
    return reject(1, validation.errors.map((e) => e.message).join('; '), {
      violations: validation.errors,
    });
  }

  const from = node.state;
  const nodeById = new Map(workingGraph.nodes.map((n) => [n.id, n]));

  const isAcceptOrShip = ['ACCEPTED', 'MERGE_READY', 'MERGED'].includes(to);
  if (evidenceRef !== null && evidenceRef !== undefined && !isNonEmptyString(evidenceRef)) {
    return reject(1, 'Invalid --evidence path: must be a non-empty string');
  }

  const integrationContextProvided = Boolean(repoDir || ciData || ciPath);
  const effectiveBase = baseDir || repoDir || graphBaseDir || process.cwd();
  let effectiveRepoDir = repoDir ? path.resolve(repoDir) : null;
  let missingWorktreePath = null;
  const rawEarlyWorktree = worktree !== undefined ? worktree : node.worktree;
  if (integrationContextProvided && isNonEmptyString(rawEarlyWorktree)) {
    const wtCandidate = path.isAbsolute(rawEarlyWorktree.trim())
      ? rawEarlyWorktree.trim()
      : path.resolve(effectiveBase, rawEarlyWorktree.trim());
    if (fs.existsSync(wtCandidate) && fs.statSync(wtCandidate).isDirectory()) {
      effectiveRepoDir = wtCandidate;
    } else {
      missingWorktreePath = rawEarlyWorktree.trim();
    }
  }
  const refRepoDir = effectiveRepoDir || repoDir;
  const hasInvalidation = Array.isArray(node.invalidated_by) && node.invalidated_by.length > 0;
  if (hasInvalidation && isAcceptOrShip && !(from === 'VERIFYING' && to === 'ACCEPTED')) {
    return reject(
      1,
      `Blocked: task "${id}" is invalidated by [${node.invalidated_by.join(', ')}] and must be re-verified before transitioning to ${to}.`,
      { invalidated_by: node.invalidated_by },
    );
  }

  // Resolve contract and receipt (prioritize control-plane repoDir over worker worktree so workers cannot tamper with contracts)
  const contractRepoDir = repoDir ? path.resolve(repoDir) : refRepoDir;
  let resolvedContract = contract;
  if (!resolvedContract && contractPath) {
    const cLoaded = readJsonSafe(
      resolveRefFile(contractPath, { repoDir: contractRepoDir, graphPath: resolvedGraphPath, baseDir }) ||
        resolveRefFile(contractPath, { repoDir: refRepoDir, graphPath: resolvedGraphPath, baseDir }) ||
        contractPath,
    );
    if (!cLoaded.ok) return reject(2, cLoaded.error);
    resolvedContract = cLoaded.data;
  } else if (!resolvedContract && isNonEmptyString(node.contract_ref)) {
    const cFile =
      resolveRefFile(node.contract_ref, { repoDir: contractRepoDir, graphPath: resolvedGraphPath, baseDir }) ||
      resolveRefFile(node.contract_ref, { repoDir: refRepoDir, graphPath: resolvedGraphPath, baseDir });
    if (cFile) {
      const cLoaded = readJsonSafe(cFile);
      if (!cLoaded.ok) return reject(1, `Cannot transition "${id}" to ${to}: ${cLoaded.error}`, { contract_ref: node.contract_ref });
      resolvedContract = cLoaded.data;
    } else if (repoDir && isAcceptOrShip) {
      return reject(1, `Cannot transition "${id}" to ${to}: contract_ref not found: ${node.contract_ref}`, {
        contract_ref: node.contract_ref,
      });
    }
  }

  const effectiveEvidenceRef = isNonEmptyString(evidenceRef) ? evidenceRef.trim() : node.evidence_ref;
  let resolvedReceipt = receipt;
  let resolvedReceiptPath = null;
  if (!resolvedReceipt && receiptPath) {
    resolvedReceiptPath = resolveRefFile(receiptPath, { repoDir: refRepoDir, graphPath: resolvedGraphPath, baseDir }) || receiptPath;
    const rLoaded = readJsonSafe(resolvedReceiptPath);
    if (!rLoaded.ok) return reject(2, rLoaded.error);
    resolvedReceipt = rLoaded.data;
  } else if (!resolvedReceipt && isAcceptOrShip) {
    if (effectiveEvidenceRef !== null && effectiveEvidenceRef !== undefined && !isNonEmptyString(effectiveEvidenceRef)) {
      return reject(1, `Cannot transition "${id}" to ${to}: invalid evidence_ref`);
    }
    if (isNonEmptyString(effectiveEvidenceRef)) {
      const rFile = resolveRefFile(effectiveEvidenceRef, { repoDir: refRepoDir, graphPath: resolvedGraphPath, baseDir });
      if (!rFile) {
        return reject(1, `Cannot transition "${id}" to ${to}: evidence receipt not found: ${effectiveEvidenceRef}`, {
          evidence_ref: effectiveEvidenceRef,
        });
      }
      const rLoaded = readJsonSafe(rFile);
      if (!rLoaded.ok) {
        return reject(1, `Cannot transition "${id}" to ${to}: ${rLoaded.error}`, {
          evidence_ref: effectiveEvidenceRef,
        });
      }
      resolvedReceiptPath = rFile;
      resolvedReceipt = rLoaded.data;
    }
  } else if (!resolvedReceipt && isNonEmptyString(effectiveEvidenceRef)) {
    const rFile = resolveRefFile(effectiveEvidenceRef, { repoDir: refRepoDir, graphPath: resolvedGraphPath, baseDir });
    if (rFile) {
      resolvedReceiptPath = rFile;
      const rLoaded = readJsonSafe(rFile);
      if (rLoaded.ok) resolvedReceipt = rLoaded.data;
    }
  }

  // 1. Invalidation guard (E27)
  if (hasInvalidation && isAcceptOrShip) {
    const canAttemptClear = from === 'VERIFYING' && to === 'ACCEPTED' && Boolean(resolvedReceipt);
    if (!canAttemptClear) {
      return reject(
        1,
        from === 'VERIFYING' && to === 'ACCEPTED'
          ? `Blocked: task "${id}" is invalidated by [${node.invalidated_by.join(', ')}] and requires a valid fresh PASS evidence receipt to clear invalidation and transition to ${to}.`
          : `Blocked: task "${id}" is invalidated by [${node.invalidated_by.join(', ')}] and must be re-verified before transitioning to ${to}.`,
        { invalidated_by: node.invalidated_by },
      );
    }
  }
  const canClearInvalidationOnNonAccept =
    Boolean(clearInvalidation) && !isAcceptOrShip && ['READY', 'RUNNING', 'NEEDS_FIX'].includes(to);
  if (hasInvalidation && canClearInvalidationOnNonAccept) {
    const unsatisfiedInv = node.invalidated_by.filter((invId) => {
      const invNode = nodeById.get(invId);
      return Boolean(invNode && !SATISFIED_DEP_STATES.has(invNode.state));
    });
    if (unsatisfiedInv.length > 0) {
      return reject(
        1,
        `Cannot clear invalidation on "${id}": invalidating upstream(s) [${unsatisfiedInv.join(', ')}] are not yet accepted/merged.`,
        { invalidated_by: node.invalidated_by, unsatisfied_invalidators: unsatisfiedInv },
      );
    }
  }

  // 2. Authority boundary check (E13) when contract is available for ACCEPTED/MERGE_READY/MERGED
  if (resolvedContract && ['ACCEPTED', 'MERGE_READY', 'MERGED'].includes(to)) {
    const targetEndpoint = to === 'MERGED' ? 'merged' : to === 'MERGE_READY' ? 'merge-ready' : 'accepted';
    const authRes = resolveAuthority({ contract: resolvedContract });
    if (!authRes.ok) {
      return reject(1, authRes.error || `Invalid contract authority for "${id}".`);
    }
    if (endpointRank(targetEndpoint) > endpointRank(authRes.allowed_endpoint)) {
      return reject(
        1,
        `Authority boundary violation (E13): contract endpoint/authority "${authRes.allowed_endpoint}" blocks transition of "${id}" to ${to}.`,
        { allowed_endpoint: authRes.allowed_endpoint, requested_endpoint: targetEndpoint },
      );
    }
  }

  // 3. State machine transition rule
  const allowedTargets = ALLOWED_TRANSITIONS[from];
  if (!allowedTargets || !allowedTargets.has(to)) {
    return reject(1, `Invalid state transition for "${id}": ${from} -> ${to} is not permitted.`);
  }

  // 4. Dependency gating for READY/RUNNING/VERIFYING/ACCEPTED/MERGE_READY/MERGED
  if (['READY', 'RUNNING', 'VERIFYING', 'ACCEPTED', 'MERGE_READY', 'MERGED'].includes(to)) {
    const unmet = (node.depends_on || []).filter((depId) => {
      const dep = nodeById.get(depId);
      return !dep || !SATISFIED_DEP_STATES.has(dep.state);
    });
    if (unmet.length > 0) {
      return reject(
        1,
        `Cannot transition "${id}" to ${to}: blocked by unmet dependencies [${unmet.join(', ')}] (must be ACCEPTED, MERGE_READY, or MERGED).`,
        { unmet_dependencies: unmet },
      );
    }
    if (to === 'RUNNING' && repoDir && Array.isArray(node.input_dependencies) && node.input_dependencies.length > 0) {
      const baseCheck = inspectBaseInputs(workingGraph, node, { repoDir, baseRef });
      if (!baseCheck.ok) {
        return reject(
          2,
          `Cannot transition "${id}" to RUNNING (MISSING_INTEGRATED_INPUTS): required upstream input(s) [${baseCheck.missing_required.join(', ')}] are not present on base "${baseCheck.base_ref}".`,
          {
            code: 'MISSING_INTEGRATED_INPUTS',
            missing_inputs: baseCheck.missing_required,
            base_inputs: baseCheck,
          },
        );
      }
    }
  }

  // 5. Owner and branch/worktree lock validation
  const rawNextOwner = isNonEmptyString(owner) ? owner.trim() : node.owner;
  const nextOwner = isNonEmptyString(rawNextOwner) ? rawNextOwner.trim() : null;
  const nextBranch = isNonEmptyString(branch) ? branch.trim() : isNonEmptyString(node.branch) ? node.branch.trim() : node.branch;
  const rawNextWorktree = worktree !== undefined ? worktree : node.worktree;
  if (rawNextWorktree !== null && rawNextWorktree !== undefined && typeof rawNextWorktree !== 'string') {
    return reject(1, `Task "${id}" worktree must be a string or null.`);
  }
  const nextWorktree = isNonEmptyString(rawNextWorktree) ? rawNextWorktree.trim() : null;

  if (OWNER_REQUIRED_STATES.has(to) && !isNonEmptyString(nextOwner)) {
    return reject(1, `Task "${id}" requires a non-empty owner to enter ${to}.`);
  }

  if (ACTIVE_BRANCH_STATES.has(to)) {
    const nextWorktreeKey = normalizeWorktreeKey(nextWorktree, wtValidationBase);
    const conflicting = workingGraph.nodes.filter((other) => {
      if (other.id === id || !ACTIVE_BRANCH_STATES.has(other.state)) return false;
      const otherBranch = isNonEmptyString(other.branch) ? other.branch.trim() : null;
      const otherWorktreeKey = normalizeWorktreeKey(other.worktree, wtValidationBase);
      return (
        (isNonEmptyString(nextBranch) && otherBranch === nextBranch) ||
        (nextWorktreeKey !== null && otherWorktreeKey === nextWorktreeKey)
      );
    });
    if (conflicting.length > 0) {
      return reject(
        1,
        `Ownership lock conflict (E09): branch/worktree for "${id}" conflicts with active task(s) [${conflicting.map((c) => c.id).join(', ')}].`,
        { ownership_conflicts: conflicting.map((c) => ({ id: c.id, branch: c.branch, worktree: c.worktree })) },
      );
    }
  }

  // 6. Evidence & integration gate checks for VERIFYING->ACCEPTED or MERGE_READY/MERGED when context provided
  if (missingWorktreePath) {
    return reject(1, `Cannot transition "${id}" to ${to}: worktree "${missingWorktreePath}" does not exist on disk.`);
  }

  const readyTarget = to === 'MERGED' && isNonEmptyString(node.ready_into) ? node.ready_into : null;
  const effectiveTrunk = isNonEmptyString(trunk) ? trunk.trim() : readyTarget ?? workingGraph.integration_branch?.trim() ?? 'main';
  const shipping = to === 'MERGE_READY' || to === 'MERGED';
  const trunkRef = shipping ? canonicalTrunkRef(effectiveTrunk) : null;
  if (shipping && workingGraph.integration_branch != null && canonicalTrunkRef(workingGraph.integration_branch) !== trunkRef) {
    return reject(1, `E32: Trunk "${effectiveTrunk}" differs from integration branch "${workingGraph.integration_branch}".`);
  }
  const trunkSha = resolveBranchSha(effectiveRepoDir, trunkRef);
  let branchSha = null;
  let recoveredDeletedMergedBranch = false;
  if (effectiveRepoDir && isNonEmptyString(nextBranch)) {
    const branchName = nextBranch.trim();
    if (!branchName.startsWith('-')) branchSha = resolveBranchSha(effectiveRepoDir, `refs/heads/${branchName}`);
    if (!branchSha && shipping && isNonEmptyString(resolvedReceipt?.artifact?.identity)) {
      const candidateSha = resolvedReceipt.artifact.identity.trim();
      if (isCommitAncestor(effectiveRepoDir, candidateSha, trunkSha)) {
        const canRecover =
          to === 'MERGED' ||
          Boolean(
            trunkSha &&
              candidateSha !== trunkSha &&
              isMergedViaNonFirstParent(effectiveRepoDir, candidateSha, trunkSha),
          );
        if (canRecover) {
          branchSha = candidateSha;
          recoveredDeletedMergedBranch = true;
        }
      }
    }
  }

  const independentRequired =
    typeof resolvedContract?.verification === 'object' &&
    resolvedContract?.verification?.independent_required === true;

  if (isAcceptOrShip && !resolvedReceipt) {
    if (independentRequired) {
      return reject(
        1,
        `Cannot transition "${id}" to ${to} (E05_INDEPENDENT_RECEIPT_REQUIRED): contract requires independent verification receipt (provide --evidence/--receipt or node.evidence_ref).`,
        {
          violations: [
            {
              code: 'E05_INDEPENDENT_RECEIPT_REQUIRED',
              message: `Task "${id}" requires an independent verification evidence receipt to enter ${to}`,
            },
          ],
        },
      );
    }
    return reject(
      1,
      `Cannot transition "${id}" to ${to}: missing evidence receipt (provide --evidence/--receipt or node.evidence_ref).`,
      {
        violations: [
          {
            code: 'E07_RECEIPT_REQUIRED',
            message: `Task "${id}" requires a valid PASS evidence receipt to enter ${to}`,
          },
        ],
      },
    );
  }

  if (isAcceptOrShip && effectiveRepoDir && isNonEmptyString(nextBranch) && !branchSha) {
    return reject(
      1,
      `Cannot transition "${id}" to ${to}: branch "${nextBranch.trim()}" does not exist in ${effectiveRepoDir}.`,
    );
  }

  if (
    isAcceptOrShip &&
    branchSha &&
    (repoDir || effectiveRepoDir) &&
    Array.isArray(node.input_dependencies) &&
    node.input_dependencies.length > 0
  ) {
    const inputCheck = inspectBaseInputs(workingGraph, node, {
      repoDir: repoDir ? path.resolve(repoDir) : effectiveRepoDir,
      candidateSha: branchSha,
    });
    if (!inputCheck.ok) {
      return reject(
        1,
        `Cannot transition "${id}" to ${to} (INPUT_DEPENDENCY_DRIFT): commit ${branchSha.slice(0, 8)} is missing required upstream input revision(s): [${inputCheck.missing_required.join(', ')}].`,
        {
          code: 'INPUT_DEPENDENCY_DRIFT',
          missing_inputs: inputCheck.missing_required,
          base_inputs: inputCheck,
        },
      );
    }
  }

  if (isAcceptOrShip && resolvedReceipt) {
    const receiptBase = effectiveRepoDir || effectiveBase;
    const val = validateReceipt(resolvedReceipt, { baseDir: receiptBase });
    if (!val.valid) {
      return reject(1, `Cannot accept "${id}": invalid evidence receipt (${val.errors.map((e) => e.message).join('; ')})`, {
        violations: val.errors,
      });
    }
    if (resolvedReceipt.verdict !== 'PASS') {
      const code = resolvedReceipt.verdict === 'FAIL' ? 1 : 2;
      return reject(code, `Cannot accept "${id}": evidence receipt verdict is ${resolvedReceipt.verdict}`);
    }
    if (independentRequired) {
      const receiptActor = isNonEmptyString(resolvedReceipt.actor) ? resolvedReceipt.actor.trim() : '';
      const owners = new Set(
        [
          ...resolveContractOwners(resolvedContract),
          isNonEmptyString(nextOwner) ? nextOwner.trim() : null,
          isNonEmptyString(node.owner) ? node.owner.trim() : null,
          ...(Array.isArray(node.owner_history)
            ? node.owner_history.map((o) => (isNonEmptyString(o) ? o.trim() : null))
            : []),
        ].filter(Boolean),
      );
      if (receiptActor && owners.has(receiptActor)) {
        return reject(
          1,
          `Cannot accept "${id}" (E05_SELF_APPROVAL): actor "${receiptActor}" cannot self-approve when independent verification is required.`,
          {
            violations: [
              {
                code: 'E05_SELF_APPROVAL',
                message: `Actor "${receiptActor}" cannot self-approve task "${id}" requiring independent verification`,
              },
            ],
          },
        );
      }
    }
    const mergedIntoTrunk = Boolean(
      effectiveRepoDir && branchSha && trunkSha && isCommitAncestor(effectiveRepoDir, branchSha, trunkSha),
    );
    const fresh = checkFreshness({
      receipt: resolvedReceipt,
      contract: resolvedContract,
      repoDir: effectiveRepoDir,
      verifierBaseDir: effectiveRepoDir || effectiveBase,
      verifierRef: resolveEffectiveVerifierRef(effectiveRepoDir, branchSha, {
        forceRef: to === 'MERGED' && mergedIntoTrunk,
      }),
      headSha: branchSha,
      owner: nextOwner ?? node.owner ?? null,
      ownerHistory: [
        ...(isNonEmptyString(node.owner) ? [node.owner.trim()] : []),
        ...(Array.isArray(node.owner_history) ? node.owner_history : []),
      ],
    });
    if (!fresh.fresh) {
      if (!effectiveRepoDir && (to === 'MERGE_READY' || to === 'MERGED') &&
          fresh.mismatches.length === 1 && fresh.mismatches[0].field === 'artifact.head') {
        const missingHead = fresh.mismatches[0].message;
        return reject(2, `Integration gate blocked transition of "${id}" to ${to}: ${missingHead}`, {
          blockers: [missingHead], violations: fresh.mismatches,
        });
      }
      return reject(1, `Cannot accept "${id}": stale evidence (${fresh.mismatches.map((m) => m.message).join('; ')})`, {
        violations: fresh.mismatches,
      });
    }
  }

  if (shipping) {
    if (effectiveRepoDir && !trunkSha) {
      return reject(1, `E32: Trunk branch "${effectiveTrunk}" does not exist in ${effectiveRepoDir}.`);
    }
    if (resolvedReceipt.artifact.kind !== 'git-commit') {
      return reject(1, `E07: Task "${id}" requires git-commit evidence to enter ${to}.`);
    }
    if (to === 'MERGED' && (nextBranch !== node.branch.trim() || !matchesReadyCandidate(node, branchSha, trunkRef))) {
      return reject(1, `E32: Task "${id}" head or target changed after MERGE_READY; recheck readiness.`);
    }
    const targetEndpoint = to === 'MERGED' ? 'merged' : 'merge-ready';
    const hasRemote = Boolean(effectiveRepoDir && hasConfiguredGitRemote(effectiveRepoDir));
    const isRemoteTrunk = Boolean(trunkRef && trunkRef.startsWith('refs/remotes/'));
    const hasConfiguredRemotePrCi = hasRemote || isRemoteTrunk || Boolean(node.pr || workingGraph.pr);
    const requireCiExplicit =
      (typeof resolvedContract?.verification === 'object' &&
        (resolvedContract.verification?.require_ci === true ||
          (Array.isArray(resolvedContract.verification?.ci_checks) && resolvedContract.verification.ci_checks.length > 0) ||
          (Array.isArray(resolvedContract.verification?.required_checks) && resolvedContract.verification.required_checks.length > 0))) ||
      workingGraph.require_ci === true ||
      node.require_ci === true;
    const requireCiDisabledExplicit =
      typeof resolvedContract?.verification === 'object' && resolvedContract?.verification?.require_ci === false;
    const branchMergedAdvance = Boolean(
      effectiveRepoDir &&
        branchSha &&
        trunkSha &&
        branchSha !== trunkSha &&
        isCommitAncestor(effectiveRepoDir, branchSha, trunkSha),
    );
    const localDagCiOptional =
      Boolean(effectiveRepoDir) &&
      !requireCiExplicit &&
      (requireCiDisabledExplicit ||
        (!hasConfiguredRemotePrCi &&
          (isNonEmptyString(workingGraph.integration_branch) ||
            workingGraph.nodes.length > 1 ||
            ['implement-and-verify', 'accepted'].includes(String(resolvedContract?.endpoint || '').trim()) ||
            branchMergedAdvance ||
            recoveredDeletedMergedBranch)));
    const intRes = checkIntegration({
      repoDir: effectiveRepoDir,
      prHead: branchSha,
      expectedHead: branchSha,
      trunk: trunkRef,
      endpoint: targetEndpoint,
      ciData,
      ciPath,
      contract: resolvedContract,
      receipt: resolvedReceipt,
      baseDir: effectiveRepoDir || effectiveBase,
      owner: nextOwner,
      ownerHistory: [
        ...(isNonEmptyString(node.owner) ? [node.owner.trim()] : []),
        ...(Array.isArray(node.owner_history) ? node.owner_history : []),
      ],
      allowMergedAncestry: true,
      requireMergeParent: to === 'MERGE_READY',
      requireCi: !localDagCiOptional,
    });
    if (to === 'MERGED') {
      // Check feature -> trunk in the integration repo, not the task worktree.
      // A CI wait cannot mask known non-inclusion; an unknown HEAD stays blocked.
      const targetSha = resolveBranchSha(repoDir, trunkRef);
      const waitWithRefs = intRes.blocked && intRes.head_fresh && branchSha && targetSha;
      if ((intRes.exitCode === 0 || waitWithRefs) && !isCommitAncestor(repoDir, branchSha, targetSha)) {
        return reject(1, `E32: Task "${id}" head is not included in trunk "${effectiveTrunk}".`);
      }
    }
    if (intRes.exitCode !== 0) {
      return reject(
        intRes.exitCode,
        `Integration gate blocked transition of "${id}" to ${to}: ${intRes.blockers.join('; ') || intRes.status}`,
        { blockers: intRes.blockers, integration: intRes },
      );
    }
  }
  return { ok: true, id, from, to, node, workingGraph, resolvedGraphPath, effectiveBase, wtValidationBase, nextOwner, nextBranch, nextWorktree, effectiveTrunk, trunkRef, branchSha, evidenceRef, resolvedReceipt, canClearInvalidationOnNonAccept, isAcceptOrShip, reason, repoDir, dryRun, now };
}
