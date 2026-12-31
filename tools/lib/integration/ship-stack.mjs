import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveGitHead } from '../evidence/git-digest.mjs';
import { endpointRank } from '../authority.mjs';
import { isNonEmptyString, runGit } from './helpers.mjs';
import { isIntraGraphBatchDriftOnly } from './rebase.mjs';
import { checkIntegration } from './merge-eligibility.mjs';

const SATISFIED_DEP_STATES = new Set(['ACCEPTED', 'MERGE_READY', 'MERGED']);

function normalizeWorktreeKey(wt, baseDir = null) {
  if (!isNonEmptyString(wt)) return null;
  const trimmed = wt.trim();
  if (baseDir) {
    let resolved = path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(baseDir, trimmed);
    const root = path.parse(resolved).root;
    if (resolved.length > root.length && (resolved.endsWith(path.sep) || resolved.endsWith('/'))) {
      resolved = resolved.slice(0, -1);
    }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }
  let posix = trimmed.replace(/\\/g, '/');
  const isUnc = posix.startsWith('//');
  posix = path.posix.normalize(posix);
  if (isUnc && !posix.startsWith('//')) posix = `/${posix}`;
  if (posix.length > 1 && posix.endsWith('/') && !/^[A-Za-z]:\/$/.test(posix)) {
    posix = posix.slice(0, -1);
  }
  if (process.platform === 'win32' && (/^[A-Za-z]:(?:\/|$)/.test(posix) || posix.startsWith('//'))) {
    posix = posix.toLowerCase();
  }
  return posix;
}

function getNodeRequiredCodeInputs(node) {
  const out = [];
  const seen = new Set();
  for (const field of ['input_dependencies', 'code_inputs']) {
    if (!Array.isArray(node?.[field])) continue;
    for (const raw of node[field]) {
      if (!isNonEmptyString(raw)) continue;
      const id = raw.trim();
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

function resolveBranchSha(repoDir, ref) {
  if (!repoDir || !ref) return null;
  try {
    const out = execFileSync(
      'git',
      ['-C', repoDir, 'show-ref', '--verify', '--hash', ref],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000, shell: false },
    ).trim();
    return out || null;
  } catch {
    return null;
  }
}

function isCommitAncestor(repoDir, ancestorSha, descendantSha) {
  if (!repoDir || !isNonEmptyString(ancestorSha) || !isNonEmptyString(descendantSha) ||
      ancestorSha.length !== descendantSha.length || !/^[\da-f]+$/.test(ancestorSha)) return false;
  try {
    const base = execFileSync(
      'git',
      ['-C', repoDir, 'merge-base', ancestorSha, descendantSha],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000, shell: false },
    ).trim();
    return base === ancestorSha;
  } catch {
    return false;
  }
}

function inspectBaseInputs(graph, node, { repoDir = null, candidateSha = null } = {}) {
  const absRepo = repoDir && fs.existsSync(repoDir) ? path.resolve(repoDir) : null;
  const nodeById = new Map((graph?.nodes || []).filter((n) => n && isNonEmptyString(n.id)).map((n) => [n.id, n]));
  const requiredList = getNodeRequiredCodeInputs(node);
  const deps = [...new Set([...(Array.isArray(node?.depends_on) ? node.depends_on.filter(isNonEmptyString) : []), ...requiredList])];
  const requiredSet = new Set(requiredList);
  const effectiveBaseSha = isNonEmptyString(candidateSha) ? candidateSha.trim() : null;
  const missingRequired = [];

  for (const depId of deps) {
    if (!requiredSet.has(depId)) continue;
    const depNode = nodeById.get(depId) || null;
    const depBranch = isNonEmptyString(depNode?.branch) ? depNode.branch.trim() : null;
    const depSatisfied = Boolean(depNode && SATISFIED_DEP_STATES.has(depNode.state));
    let depRevision = null;
    if (depNode) {
      if (depNode.state === 'MERGED' && isNonEmptyString(depNode.merged_sha)) {
        depRevision = depNode.merged_sha.trim();
      } else if (absRepo && depBranch && !depBranch.startsWith('-')) {
        depRevision = resolveBranchSha(absRepo, `refs/heads/${depBranch}`);
      }
      if (!depRevision && isNonEmptyString(depNode.evidence_ref)) {
        const depWt = isNonEmptyString(depNode.worktree) ? depNode.worktree.trim() : null;
        const evDir = depWt && fs.existsSync(path.resolve(absRepo || process.cwd(), depWt))
          ? path.resolve(absRepo || process.cwd(), depWt)
          : absRepo;
        const rFile = evDir ? (path.isAbsolute(depNode.evidence_ref) ? depNode.evidence_ref : path.resolve(evDir, depNode.evidence_ref)) : null;
        if (rFile && fs.existsSync(rFile) && fs.statSync(rFile).isFile()) {
          try {
            const loaded = JSON.parse(fs.readFileSync(rFile, 'utf8'));
            if (loaded?.artifact?.kind === 'git-commit' && isNonEmptyString(loaded?.artifact?.identity)) {
              depRevision = loaded.artifact.identity.trim();
            }
          } catch {
          }
        }
      }
    }
    const includedInBase = absRepo && effectiveBaseSha && depRevision ? isCommitAncestor(absRepo, depRevision, effectiveBaseSha) : false;
    const satisfiedOnBase = absRepo
      ? depSatisfied && Boolean(effectiveBaseSha) && Boolean(depRevision) && includedInBase === true
      : depNode?.state === 'MERGED';
    if (!satisfiedOnBase) missingRequired.push(depId);
  }

  return { ok: missingRequired.length === 0, missing_required: missingRequired };
}

export function topoSortNodes(nodes) {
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

export function resolveShipNodeRef(refVal, searchBases, nodeId, label) {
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

export const SHIP_TASK_STATES = new Set([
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
export const NON_SHIPPABLE_SHIP_STATES = new Set([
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

    const requiredInputDeps = getNodeRequiredCodeInputs(node);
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
