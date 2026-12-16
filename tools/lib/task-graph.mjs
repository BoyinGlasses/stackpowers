import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkFreshness, resolveContractOwners, validateReceipt } from './evidence.mjs';
import { checkIntegration, endpointRank, evaluateCiStatus, isMergedViaNonFirstParent, resolveAuthority } from './integration.mjs';
import { updateJsonAtomicSync, withFileLockSync } from './store-lock.mjs';

export const TASK_STATES = [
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
];

const TASK_STATE_SET = new Set(TASK_STATES);

export const REQUIRED_NODE_FIELDS = [
  'id',
  'title',
  'state',
  'owner',
  'branch',
  'worktree',
  'depends_on',
  'contract_ref',
  'evidence_ref',
  'invalidated_by',
];

const OWNER_REQUIRED_STATES = new Set(['RUNNING', 'VERIFYING', 'ACCEPTED', 'MERGE_READY', 'MERGED']);
const ACTIVE_BRANCH_STATES = new Set(['RUNNING', 'VERIFYING', 'NEEDS_FIX', 'ACCEPTED', 'MERGE_READY']);
const SATISFIED_DEP_STATES = new Set(['ACCEPTED', 'MERGE_READY', 'MERGED']);

const ALLOWED_TRANSITIONS = {
  PENDING: new Set(['READY', 'RUNNING', 'BLOCKED', 'NEEDS_DECISION']),
  READY: new Set(['RUNNING', 'BLOCKED', 'NEEDS_DECISION', 'NEEDS_FIX']),
  RUNNING: new Set(['VERIFYING', 'NEEDS_FIX', 'BLOCKED', 'NEEDS_DECISION']),
  VERIFYING: new Set(['ACCEPTED', 'NEEDS_FIX', 'BLOCKED', 'NEEDS_DECISION']),
  ACCEPTED: new Set(['MERGE_READY', 'NEEDS_FIX', 'BLOCKED', 'NEEDS_DECISION']),
  MERGE_READY: new Set(['MERGED', 'NEEDS_FIX', 'BLOCKED', 'NEEDS_DECISION']),
  NEEDS_FIX: new Set(['READY', 'RUNNING', 'VERIFYING', 'BLOCKED', 'NEEDS_DECISION']),
  BLOCKED: new Set(['READY', 'RUNNING', 'NEEDS_FIX', 'NEEDS_DECISION']),
  NEEDS_DECISION: new Set(['READY', 'RUNNING', 'NEEDS_FIX', 'BLOCKED']),
  MERGED: new Set([]),
};

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

// Only branch refs can be integration targets. Resolve with show-ref --verify:
// rev-parse can select a tag ahead of the same-named branch or expand a revision.
export function canonicalTrunkRef(trunk) {
  if (!isNonEmptyString(trunk)) return null;
  const name = trunk.trim();
  const ref = name.startsWith('refs/') ? name : `refs/heads/${name}`;
  if (!/^refs\/(?:heads|remotes\/[^/]+)\/[^/-]/.test(ref) ||
      /\/HEAD$|[\s~^:]|@\{|\.\./.test(ref) || /^(?:[\da-f]{40}|[\da-f]{64})$/i.test(name)) return null;
  return ref;
}

function matchesReadyCandidate(node, headSha, trunkRef) {
  // Graphs written before the readiness pins still require independent landing proof.
  if (!Object.hasOwn(node, 'ready_into') && !Object.hasOwn(node, 'ready_sha')) return true;
  return Boolean(headSha && trunkRef && node.ready_sha === headSha && canonicalTrunkRef(node.ready_into) === trunkRef);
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

function resolveCommitSha(repoDir, ref) {
  if (!repoDir || !isNonEmptyString(ref)) return null;
  const trimmed = ref.trim();
  if (trimmed.startsWith('-')) return null;
  const branchRef = canonicalTrunkRef(trimmed);
  if (branchRef) {
    const sha = resolveBranchSha(repoDir, branchRef);
    if (sha) return sha;
  }
  try {
    const out = execFileSync(
      'git',
      ['-C', path.resolve(repoDir), 'rev-parse', '--verify', '--quiet', `${trimmed}^{commit}`],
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
    // --is-ancestor also accepts a tag object that peels to a commit. Comparing
    // the merge base itself checks both ancestry and the exact commit identity.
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

function hasConfiguredGitRemote(repoDir) {
  if (!repoDir) return false;
  try {
    const out = execFileSync('git', ['-C', path.resolve(repoDir), 'remote'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3000,
      shell: false,
    }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

function resolveEffectiveVerifierRef(targetRepoDir, targetHeadSha, { forceRef = false } = {}) {
  if (!targetRepoDir || !isNonEmptyString(targetHeadSha)) return null;
  const cleanSha = targetHeadSha.trim();
  if (forceRef) return cleanSha;
  const checkedOutHead = resolveCommitSha(targetRepoDir, 'HEAD');
  return checkedOutHead && checkedOutHead !== cleanSha ? cleanSha : null;
}

function cloneGraph(graph) {
  return JSON.parse(JSON.stringify(graph));
}

function resolveStackpowersDir(repoDir = null, graphPath = null) {
  if (repoDir && fs.existsSync(repoDir)) {
    return path.join(path.resolve(repoDir), '.stackpowers');
  }
  if (graphPath) {
    const dir = path.dirname(path.resolve(graphPath));
    if (path.basename(dir) === '.stackpowers') return dir;
    return path.join(dir, '.stackpowers');
  }
  return null;
}

export function appendDecisionLog({ repoDir = null, graphPath = null, graphId = '-', taskId = '-', action, actor = 'orchestrator', detail = '' }) {
  const spDir = resolveStackpowersDir(repoDir, graphPath);
  if (!spDir) return null;
  const runsDir = path.join(spDir, 'runs');
  const tsvPath = path.join(runsDir, 'decisions.tsv');
  const sanitize = (v) => String(v ?? '-').replace(/[\t\r\n]+/g, ' ').trim() || '-';
  const header = 'timestamp\tgraph_id\ttask_id\taction\tactor\tdetail\n';
  const row = `${new Date().toISOString()}\t${sanitize(graphId)}\t${sanitize(taskId)}\t${sanitize(action)}\t${sanitize(actor)}\t${sanitize(detail)}\n`;
  try {
    fs.mkdirSync(runsDir, { recursive: true });
    withFileLockSync(`${tsvPath}.lock`, () => {
      const needsHeader = !fs.existsSync(tsvPath) || fs.statSync(tsvPath).size === 0;
      const fd = fs.openSync(tsvPath, 'a', 0o600);
      try {
        fs.writeSync(fd, needsHeader ? header + row : row, null, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    });
    return tsvPath;
  } catch {
    return null;
  }
}

function readJsonSafe(filePath) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    return { ok: false, error: `File not found: ${filePath}`, data: null, path: abs };
  }
  try {
    return { ok: true, error: null, data: JSON.parse(fs.readFileSync(abs, 'utf8')), path: abs };
  } catch (err) {
    return { ok: false, error: `Invalid JSON in ${filePath}: ${err.message}`, data: null, path: abs };
  }
}

function inferGraphBaseDir(resolvedGraphPath) {
  if (!resolvedGraphPath) return null;
  const graphDir = path.dirname(path.resolve(resolvedGraphPath));
  return path.basename(graphDir) === '.stackpowers' ? path.dirname(graphDir) : graphDir;
}

function resolveRefFile(refPath, { repoDir = null, graphPath = null, baseDir = null } = {}) {
  if (!isNonEmptyString(refPath)) return null;
  if (path.isAbsolute(refPath)) {
    return fs.existsSync(refPath) ? refPath : null;
  }
  const candidates = [];
  if (repoDir) candidates.push(path.resolve(repoDir, refPath));
  if (baseDir) candidates.push(path.resolve(baseDir, refPath));
  if (graphPath) {
    const graphDir = path.dirname(path.resolve(graphPath));
    candidates.push(path.resolve(graphDir, refPath));
    if (path.basename(graphDir) === '.stackpowers') {
      candidates.push(path.resolve(path.dirname(graphDir), refPath));
    }
  }
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return c;
    }
  }
  return null;
}

export function normalizeWorktreeKey(wt, baseDir = null) {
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

export function validateTaskGraph(graph, { repoDir = null, baseDir = null } = {}) {
  const errors = [];
  const ownershipConflicts = [];
  const cycles = [];

  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) {
    return {
      ok: false,
      exitCode: 1,
      valid: false,
      graph_id: null,
      node_count: 0,
      cycle_detected: false,
      cycles: [],
      ownership_conflicts: [],
      errors: [{ code: 'SCHEMA_INVALID', message: 'Task graph must be a JSON object' }],
    };
  }

  if (!isNonEmptyString(graph.graph_id)) {
    errors.push({ code: 'SCHEMA_MISSING_FIELD', field: 'graph_id', message: 'graph_id must be a non-empty string' });
  }
  if (!isNonEmptyString(graph.contract_ref)) {
    errors.push({ code: 'SCHEMA_MISSING_FIELD', field: 'contract_ref', message: 'contract_ref must be a non-empty string' });
  }
  if (
    graph.integration_branch !== undefined &&
    graph.integration_branch !== null &&
    !isNonEmptyString(graph.integration_branch)
  ) {
    errors.push({
      code: 'SCHEMA_BAD_FIELD',
      field: 'integration_branch',
      message: 'integration_branch must be a non-empty string when present',
    });
  }
  if (!Array.isArray(graph.nodes)) {
    errors.push({ code: 'SCHEMA_MISSING_FIELD', field: 'nodes', message: 'nodes must be an array' });
    return {
      ok: false,
      exitCode: 1,
      valid: false,
      graph_id: graph.graph_id ?? null,
      node_count: 0,
      cycle_detected: false,
      cycles: [],
      ownership_conflicts: [],
      errors,
    };
  }

  const nodeById = new Map();
  for (let i = 0; i < graph.nodes.length; i++) {
    const node = graph.nodes[i];
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      errors.push({ code: 'SCHEMA_INVALID_NODE', index: i, message: `Node at index ${i} must be an object` });
      continue;
    }

    for (const reqField of REQUIRED_NODE_FIELDS) {
      if (node[reqField] === undefined) {
        errors.push({
          code: 'SCHEMA_MISSING_NODE_FIELD',
          id: node.id ?? `index:${i}`,
          field: reqField,
          message: `Node "${node.id ?? i}" missing required field: ${reqField}`,
        });
      }
    }

    if (!isNonEmptyString(node.id)) {
      errors.push({ code: 'SCHEMA_BAD_FIELD', index: i, field: 'id', message: `Node at index ${i} must have non-empty id` });
      continue;
    }

    if (nodeById.has(node.id)) {
      errors.push({ code: 'DUPLICATE_NODE_ID', id: node.id, message: `Duplicate task node id: "${node.id}"` });
    } else {
      nodeById.set(node.id, node);
    }

    if (node.title !== undefined && !isNonEmptyString(node.title)) {
      errors.push({ code: 'SCHEMA_BAD_FIELD', id: node.id, field: 'title', message: `Node "${node.id}" title must be non-empty` });
    }
    if (!isNonEmptyString(node.state) || !TASK_STATE_SET.has(node.state)) {
      errors.push({
        code: 'SCHEMA_BAD_STATE',
        id: node.id,
        field: 'state',
        message: `Node "${node.id}" has invalid state "${node.state}"`,
      });
    }
    if (node.owner !== null && typeof node.owner !== 'string') {
      errors.push({ code: 'SCHEMA_BAD_FIELD', id: node.id, field: 'owner', message: `Node "${node.id}" owner must be string or null` });
    }
    if (node.branch !== undefined && !isNonEmptyString(node.branch)) {
      errors.push({ code: 'SCHEMA_BAD_FIELD', id: node.id, field: 'branch', message: `Node "${node.id}" branch must be a non-empty string` });
    }
    if (node.worktree !== undefined && node.worktree !== null && typeof node.worktree !== 'string') {
      errors.push({ code: 'SCHEMA_BAD_FIELD', id: node.id, field: 'worktree', message: `Node "${node.id}" worktree must be string or null` });
    }
    if (!Array.isArray(node.depends_on) || node.depends_on.some((d) => !isNonEmptyString(d))) {
      errors.push({ code: 'SCHEMA_BAD_FIELD', id: node.id, field: 'depends_on', message: `Node "${node.id}" depends_on must be an array of non-empty strings` });
    }
    if (
      node.input_dependencies !== undefined &&
      (!Array.isArray(node.input_dependencies) || node.input_dependencies.some((d) => !isNonEmptyString(d)))
    ) {
      errors.push({
        code: 'SCHEMA_BAD_FIELD',
        id: node.id,
        field: 'input_dependencies',
        message: `Node "${node.id}" input_dependencies must be an array of non-empty strings`,
      });
    }
    if (
      node.input_paths !== undefined &&
      (!Array.isArray(node.input_paths) || node.input_paths.some((p) => !isNonEmptyString(p)))
    ) {
      errors.push({
        code: 'SCHEMA_BAD_FIELD',
        id: node.id,
        field: 'input_paths',
        message: `Node "${node.id}" input_paths must be an array of non-empty strings`,
      });
    }
    if (node.contract_ref !== undefined && !isNonEmptyString(node.contract_ref)) {
      errors.push({ code: 'SCHEMA_BAD_FIELD', id: node.id, field: 'contract_ref', message: `Node "${node.id}" contract_ref must be a non-empty string` });
    }
    if (node.evidence_ref !== undefined && node.evidence_ref !== null && typeof node.evidence_ref !== 'string') {
      errors.push({ code: 'SCHEMA_BAD_FIELD', id: node.id, field: 'evidence_ref', message: `Node "${node.id}" evidence_ref must be string or null` });
    }
    if (!Array.isArray(node.invalidated_by) || node.invalidated_by.some((inv) => !isNonEmptyString(inv))) {
      errors.push({ code: 'SCHEMA_BAD_FIELD', id: node.id, field: 'invalidated_by', message: `Node "${node.id}" invalidated_by must be an array of non-empty strings` });
    }

    if (OWNER_REQUIRED_STATES.has(node.state) && !isNonEmptyString(node.owner)) {
      errors.push({
        code: 'OWNER_REQUIRED',
        id: node.id,
        field: 'owner',
        message: `Task "${node.id}" in state ${node.state} requires a non-empty owner`,
      });
    }
  }

  // Dependency reference & self-dependency checks
  for (const node of graph.nodes) {
    if (!node || !isNonEmptyString(node.id) || !Array.isArray(node.depends_on)) continue;
    for (const dep of node.depends_on) {
      if (dep === node.id) {
        cycles.push([node.id, node.id]);
        errors.push({
          code: 'SELF_DEPENDENCY',
          id: node.id,
          message: `Task "${node.id}" cannot depend on itself`,
        });
      } else if (!nodeById.has(dep)) {
        errors.push({
          code: 'MISSING_DEPENDENCY',
          id: node.id,
          dependency: dep,
          message: `Task "${node.id}" depends_on unknown node "${dep}"`,
        });
      }
    }
    if (Array.isArray(node.input_dependencies)) {
      const depSet = new Set(node.depends_on);
      for (const reqDep of node.input_dependencies) {
        if (!isNonEmptyString(reqDep)) continue;
        if (!depSet.has(reqDep)) {
          errors.push({
            code: 'INVALID_INPUT_DEPENDENCY',
            id: node.id,
            dependency: reqDep,
            message: `Task "${node.id}" input_dependencies entry "${reqDep}" must also be listed in depends_on`,
          });
        }
      }
    }
  }

  // 3-color DFS cycle detection (0=unvisited, 1=visiting, 2=visited)
  const color = new Map();
  const stack = [];
  for (const node of graph.nodes) {
    if (node && isNonEmptyString(node.id)) color.set(node.id, 0);
  }

  function dfs(nodeId) {
    color.set(nodeId, 1);
    stack.push(nodeId);
    const node = nodeById.get(nodeId);
    const deps = Array.isArray(node?.depends_on) ? node.depends_on : [];
    for (const dep of deps) {
      if (!nodeById.has(dep) || dep === nodeId) continue;
      const c = color.get(dep);
      if (c === 1) {
        const idx = stack.indexOf(dep);
        const cyclePath = [...stack.slice(idx), dep];
        cycles.push(cyclePath);
        errors.push({
          code: 'DEPENDENCY_CYCLE',
          cycle: cyclePath,
          message: `Dependency cycle detected: ${cyclePath.join(' -> ')}`,
        });
      } else if (c === 0) {
        dfs(dep);
      }
    }
    stack.pop();
    color.set(nodeId, 2);
  }

  for (const node of graph.nodes) {
    if (node && isNonEmptyString(node.id) && color.get(node.id) === 0) {
      dfs(node.id);
    }
  }

  // Branch & worktree active-writer ownership locks (E09)
  const wtBase = baseDir ? path.resolve(baseDir) : repoDir ? path.resolve(repoDir) : null;
  const byBranch = new Map();
  const byWorktree = new Map();
  for (const node of graph.nodes) {
    if (!node || !isNonEmptyString(node.id) || !ACTIVE_BRANCH_STATES.has(node.state)) continue;
    if (isNonEmptyString(node.branch)) {
      const key = node.branch.trim();
      if (!byBranch.has(key)) byBranch.set(key, []);
      byBranch.get(key).push(node);
    }
    if (isNonEmptyString(node.worktree)) {
      const wkey = normalizeWorktreeKey(node.worktree, wtBase);
      if (!byWorktree.has(wkey)) byWorktree.set(wkey, []);
      byWorktree.get(wkey).push(node);
    }
  }

  for (const [branchName, holders] of byBranch.entries()) {
    if (holders.length > 1) {
      const conflict = {
        type: 'branch',
        branch: branchName,
        task_ids: holders.map((h) => h.id),
        owners: holders.map((h) => h.owner),
        message: `Branch "${branchName}" has competing active writers: ${holders.map((h) => `${h.id} (${h.state}, owner=${h.owner || 'none'})`).join(', ')}`,
      };
      ownershipConflicts.push(conflict);
      errors.push({ code: 'E09_BRANCH_CONFLICT', ...conflict });
    }
  }

  for (const [wtPath, holders] of byWorktree.entries()) {
    if (holders.length > 1) {
      const conflict = {
        type: 'worktree',
        worktree: wtPath,
        task_ids: holders.map((h) => h.id),
        owners: holders.map((h) => h.owner),
        message: `Worktree "${wtPath}" has competing active writers: ${holders.map((h) => `${h.id} (${h.state})`).join(', ')}`,
      };
      ownershipConflicts.push(conflict);
      errors.push({ code: 'E09_WORKTREE_CONFLICT', ...conflict });
    }
  }

  const cycleDetected = cycles.length > 0;
  const valid = errors.length === 0 && !cycleDetected && ownershipConflicts.length === 0;

  return {
    ok: valid,
    exitCode: valid ? 0 : 1,
    valid,
    graph_id: graph.graph_id ?? null,
    node_count: graph.nodes.length,
    cycle_detected: cycleDetected,
    cycles,
    ownership_conflicts: ownershipConflicts,
    errors,
  };
}

export function inspectBaseInputs(graph, node, { repoDir = null, baseRef = null, candidateSha = null } = {}) {
  const absRepo = repoDir && fs.existsSync(repoDir) ? path.resolve(repoDir) : null;
  const nodeById = new Map((graph?.nodes || []).filter((n) => n && isNonEmptyString(n.id)).map((n) => [n.id, n]));
  const deps = Array.isArray(node?.depends_on) ? node.depends_on.filter(isNonEmptyString) : [];
  const requiredSet = new Set(Array.isArray(node?.input_dependencies) ? node.input_dependencies.filter(isNonEmptyString) : []);
  const inputPaths = Array.isArray(node?.input_paths) ? node.input_paths.filter(isNonEmptyString).map((p) => p.trim()) : [];
  const effectiveBaseRef = isNonEmptyString(baseRef)
    ? baseRef.trim()
    : isNonEmptyString(graph?.integration_branch)
      ? graph.integration_branch.trim()
      : 'HEAD';
  const effectiveBaseSha = isNonEmptyString(candidateSha)
    ? candidateSha.trim()
    : absRepo
      ? resolveCommitSha(absRepo, effectiveBaseRef)
      : null;

  const dependencies = [];
  const missingFromBase = [];
  const missingRequired = [];

  for (const depId of deps) {
    const depNode = nodeById.get(depId) || null;
    const depState = depNode?.state || 'MISSING';
    const depBranch = isNonEmptyString(depNode?.branch) ? depNode.branch.trim() : null;
    const depSatisfied = Boolean(depNode && SATISFIED_DEP_STATES.has(depNode.state));
    const requiredInBase = requiredSet.has(depId);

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
        const rFile = evDir ? resolveRefFile(depNode.evidence_ref, { repoDir: evDir }) : null;
        if (rFile) {
          const loaded = readJsonSafe(rFile);
          if (loaded.ok && loaded.data?.artifact?.kind === 'git-commit' && isNonEmptyString(loaded.data?.artifact?.identity)) {
            depRevision = loaded.data.artifact.identity.trim();
          }
        }
      }
    }

    let includedInBase = null;
    if (absRepo) {
      if (effectiveBaseSha && depRevision) {
        includedInBase = isCommitAncestor(absRepo, depRevision, effectiveBaseSha);
      } else {
        includedInBase = false;
      }
    } else if (depNode) {
      includedInBase = depNode.state === 'MERGED' ? null : false;
    } else {
      includedInBase = false;
    }

    const depPaths = Array.isArray(depNode?.allowed_paths)
      ? depNode.allowed_paths.filter(isNonEmptyString).map((p) => p.trim())
      : [];

    dependencies.push({
      id: depId,
      state: depState,
      branch: depBranch,
      revision: depRevision,
      required_in_base: requiredInBase,
      included_in_base: includedInBase,
      paths: depPaths,
    });

    if (includedInBase !== true) {
      missingFromBase.push(depId);
    }
    if (requiredInBase) {
      const satisfiedOnBase = absRepo
        ? depSatisfied && Boolean(effectiveBaseSha) && Boolean(depRevision) && includedInBase === true
        : depNode?.state === 'MERGED';
      if (!satisfiedOnBase) {
        missingRequired.push(depId);
      }
    }
  }

  const requiredDeps = dependencies.filter((d) => d.required_in_base);
  const verifiedIntegratedBase = Boolean(
    effectiveBaseSha &&
      (requiredDeps.length > 0
        ? requiredDeps.every((d) => SATISFIED_DEP_STATES.has(d.state) && d.included_in_base === true)
        : dependencies.length > 0 && dependencies.every((d) => SATISFIED_DEP_STATES.has(d.state) && d.included_in_base === true)),
  );

  return {
    ok: missingRequired.length === 0,
    base_ref: effectiveBaseRef,
    base_sha: effectiveBaseSha,
    verified_integrated_base: verifiedIntegratedBase,
    required_inputs_satisfied: missingRequired.length === 0,
    missing_from_base: missingFromBase,
    missing_required: missingRequired,
    input_paths: inputPaths,
    dependencies,
  };
}

export function computeReadyQueue(graph, { repoDir = null, baseDir = null, baseRef = null } = {}) {
  const validation = validateTaskGraph(graph, { repoDir, baseDir });
  if (!validation.valid) {
    return {
      ok: false,
      exitCode: 1,
      graph_id: validation.graph_id,
      valid: false,
      ready: [],
      ready_ids: [],
      ready_nodes: [],
      blocked: [],
      errors: validation.errors,
    };
  }

  const wtBase = baseDir ? path.resolve(baseDir) : repoDir ? path.resolve(repoDir) : null;
  if (graph.hold && graph.hold.active === true) {
    const holdBlocked = graph.nodes
      .filter((n) => n.state === 'PENDING' || n.state === 'READY')
      .map((n) => ({
        id: n.id,
        state: n.state,
        reasons: [`Andon hold active: ${graph.hold.reason || 'graph frozen'}`],
      }));
    return {
      ok: true,
      exitCode: 0,
      graph_id: graph.graph_id,
      hold: graph.hold,
      ready: [],
      ready_ids: [],
      ready_nodes: [],
      blocked: holdBlocked,
    };
  }

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const lockedBranches = new Set();
  const lockedWorktrees = new Set();

  for (const n of graph.nodes) {
    if (ACTIVE_BRANCH_STATES.has(n.state)) {
      if (isNonEmptyString(n.branch)) lockedBranches.add(n.branch.trim());
      if (isNonEmptyString(n.worktree)) {
        const wkey = normalizeWorktreeKey(n.worktree, wtBase);
        if (wkey) lockedWorktrees.add(wkey);
      }
    }
  }

  const readyNodes = [];
  const blocked = [];

  for (const node of graph.nodes) {
    if (node.state !== 'PENDING' && node.state !== 'READY') {
      continue;
    }

    const reasons = [];
    if (Array.isArray(node.invalidated_by) && node.invalidated_by.length > 0) {
      reasons.push(`invalidated by [${node.invalidated_by.join(', ')}]`);
    }

    const unmetDeps = (node.depends_on || []).filter((depId) => {
      const depNode = nodeById.get(depId);
      return !depNode || !SATISFIED_DEP_STATES.has(depNode.state);
    });
    if (unmetDeps.length > 0) {
      reasons.push(`waiting on dependencies [${unmetDeps.join(', ')}]`);
    }

    let missingIntegratedInputs = null;
    if (unmetDeps.length === 0 && Array.isArray(node.input_dependencies) && node.input_dependencies.length > 0) {
      const baseCheck = inspectBaseInputs(graph, node, { repoDir, baseRef });
      if (!baseCheck.ok) {
        missingIntegratedInputs = baseCheck;
        reasons.push(
          `missing required integrated input(s) on base "${baseCheck.base_ref}": [${baseCheck.missing_required.join(', ')}]`,
        );
      }
    }

    if (isNonEmptyString(node.branch) && lockedBranches.has(node.branch.trim())) {
      reasons.push(`branch "${node.branch}" locked by active writer`);
    }
    const nodeWtKey = isNonEmptyString(node.worktree) ? normalizeWorktreeKey(node.worktree, wtBase) : null;
    if (nodeWtKey && lockedWorktrees.has(nodeWtKey)) {
      reasons.push(`worktree "${node.worktree}" locked by active writer`);
    }

    if (reasons.length === 0) {
      readyNodes.push(node);
    } else {
      blocked.push({
        id: node.id,
        state: node.state,
        reasons,
        ...(missingIntegratedInputs
          ? {
              code: 'MISSING_INTEGRATED_INPUTS',
              missing_inputs: missingIntegratedInputs.missing_required,
              base_ref: missingIntegratedInputs.base_ref,
              base_sha: missingIntegratedInputs.base_sha,
            }
          : {}),
      });
    }
  }

  const readyIds = readyNodes.map((n) => n.id);
  return {
    ok: true,
    exitCode: 0,
    graph_id: graph.graph_id,
    ready: readyIds,
    ready_ids: readyIds,
    ready_nodes: readyNodes,
    blocked,
  };
}

export const getReadyQueue = computeReadyQueue;

function probePhysicalSideEffectMs(node, repoDir) {
  if (!repoDir || !fs.existsSync(repoDir)) return NaN;
  const absRepo = path.resolve(repoDir);
  let latestMs = NaN;
  const consider = (ms) => {
    if (Number.isFinite(ms) && (!Number.isFinite(latestMs) || ms > latestMs)) {
      latestMs = ms;
    }
  };

  if (isNonEmptyString(node.evidence_ref)) {
    const evPath = path.isAbsolute(node.evidence_ref) ? node.evidence_ref : path.join(absRepo, node.evidence_ref);
    if (fs.existsSync(evPath)) {
      try {
        consider(fs.statSync(evPath).mtimeMs);
      } catch {
        // ignore stat race
      }
    }
  }

  const targetDir =
    isNonEmptyString(node.worktree) && fs.existsSync(path.resolve(absRepo, node.worktree))
      ? path.resolve(absRepo, node.worktree)
      : absRepo;
  if (isNonEmptyString(node.branch)) {
    try {
      const iso = execFileSync('git', ['-C', targetDir, 'log', '-1', '--format=%cI', node.branch.trim()], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 2000,
        shell: false,
      }).trim();
      if (iso) consider(new Date(iso).getTime());
    } catch {
      // ignore missing branch during stall probe
    }
  }

  return latestMs;
}

export function detectWaitVsStall(graph, { ciData = null, stallThresholdMs = 300000, now = null, repoDir = null } = {}) {
  if (!graph || !Array.isArray(graph.nodes)) {
    return { ok: false, exitCode: 2, error: 'Invalid graph object', waiting: [], stalled: [], active: [] };
  }

  let nowMs = Date.now();
  if (now !== null && now !== undefined) {
    if ((typeof now !== 'string' && typeof now !== 'number' && !(now instanceof Date)) || (typeof now === 'string' && !now.trim())) {
      return { ok: false, exitCode: 2, error: `Invalid --now timestamp: "${now}"`, waiting: [], stalled: [], active: [] };
    }
    nowMs = new Date(now).getTime();
    if (!Number.isFinite(nowMs)) {
      return { ok: false, exitCode: 2, error: `Invalid --now timestamp: "${now}"`, waiting: [], stalled: [], active: [] };
    }
  }

  let threshold = 300000;
  if (stallThresholdMs !== null && stallThresholdMs !== undefined) {
    const parsed = typeof stallThresholdMs === 'string' && stallThresholdMs.trim() === '' ? NaN : Number(stallThresholdMs);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return {
        ok: false,
        exitCode: 2,
        error: `Invalid --stale-ms threshold "${stallThresholdMs}": expected non-negative finite number`,
        waiting: [],
        stalled: [],
        active: [],
      };
    }
    threshold = parsed;
  }

  const ciEval = ciData !== null && ciData !== undefined ? evaluateCiStatus(ciData) : null;
  const ciPending = Boolean(ciEval && ciEval.ci_status === 'pending');

  const ciScope = { taskIds: new Set(), branches: new Set(), shas: new Set(), hasExplicitScope: false };
  if (ciPending && ciData && typeof ciData === 'object') {
    const collectScope = (obj) => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
      for (const tk of [obj.task_id, obj.taskId]) {
        if (isNonEmptyString(tk)) ciScope.taskIds.add(tk.trim());
      }
      for (const br of [obj.branch, obj.ref]) {
        if (isNonEmptyString(br)) ciScope.branches.add(br.trim().replace(/^refs\/heads\//, ''));
      }
      for (const sha of [obj.head_sha, obj.commit_sha, obj.sha, obj.commit?.oid]) {
        if (isNonEmptyString(sha)) ciScope.shas.add(sha.trim().toLowerCase());
      }
    };
    collectScope(ciData);
    if (isNonEmptyString(ciEval?.ci_sha)) ciScope.shas.add(ciEval.ci_sha.trim().toLowerCase());
    const rawChecks = Array.isArray(ciData) ? ciData : Array.isArray(ciData.checks) ? ciData.checks : [];
    for (const item of rawChecks) collectScope(item);
    ciScope.hasExplicitScope = ciScope.taskIds.size > 0 || ciScope.branches.size > 0 || ciScope.shas.size > 0;
  }

  const verifyingNodes = graph.nodes.filter((n) => n && n.state === 'VERIFYING');
  const hasExplicitWaitingVerifying = verifyingNodes.some((n) => isNonEmptyString(n.waiting_on));

  const ciPendingAppliesToNode = (node) => {
    if (!ciPending || node.state !== 'VERIFYING') return false;
    // Active local reviewer claim means this node is running local review, not waiting on remote CI.
    if (node.reviewer_claim || isNonEmptyString(node.reviewer_dispatch_id)) return false;
    if (ciScope.hasExplicitScope) {
      if (isNonEmptyString(node.id) && ciScope.taskIds.has(node.id.trim())) return true;
      if (isNonEmptyString(node.branch)) {
        const cleanBranch = node.branch.trim().replace(/^refs\/heads\//, '');
        if (ciScope.branches.has(cleanBranch)) return true;
      }
      const candidateShas = [node.ready_sha, node.merged_sha];
      if (repoDir && isNonEmptyString(node.branch) && !node.branch.trim().startsWith('-')) {
        candidateShas.push(resolveBranchSha(repoDir, `refs/heads/${node.branch.trim()}`));
      }
      if (candidateShas.some((s) => isNonEmptyString(s) && ciScope.shas.has(s.trim().toLowerCase()))) {
        return true;
      }
      return false;
    }
    return !hasExplicitWaitingVerifying && verifyingNodes.length === 1;
  };

  const waiting = [];
  const stalled = [];
  const active = [];

  for (const node of graph.nodes) {
    const waitingOnCi = ciPendingAppliesToNode(node);
    if (node.state === 'BLOCKED' || node.state === 'NEEDS_DECISION' || isNonEmptyString(node.waiting_on) || waitingOnCi) {
      waiting.push({
        id: node.id,
        state: node.state,
        classification: 'WAITING',
        stalled: false,
        waiting_on: node.waiting_on || (waitingOnCi ? 'ci' : node.state.toLowerCase()),
        reason: node.waiting_reason || (waitingOnCi ? (ciEval.blockers[0] || 'CI checks pending') : `Waiting in ${node.state}`),
      });
      continue;
    }

    if (node.state === 'RUNNING' || node.state === 'VERIFYING') {
      const hbRaw = node.last_heartbeat_at ?? node.last_heartbeat ?? node.updated_at ?? null;
      const hbMs = isNonEmptyString(hbRaw) || typeof hbRaw === 'number' ? new Date(hbRaw).getTime() : NaN;
      if (!Number.isFinite(hbMs)) {
        stalled.push({
          id: node.id,
          state: node.state,
          owner: node.owner,
          classification: 'STALLED',
          stalled: true,
          heartbeat_age_ms: null,
          stall_threshold_ms: threshold,
          invalid_heartbeat: hbRaw !== null,
          reason: hbRaw !== null ? `Invalid heartbeat timestamp "${hbRaw}"` : 'Missing heartbeat timestamp',
          action_required: 'recover-worker',
        });
        continue;
      }

      const ageMs = Math.max(0, nowMs - hbMs);
      const sideEffectMs = ageMs > threshold && repoDir ? probePhysicalSideEffectMs(node, repoDir) : NaN;
      const sideEffectAgeMs = Number.isFinite(sideEffectMs) ? Math.max(0, nowMs - sideEffectMs) : null;

      if (ageMs > threshold && (sideEffectAgeMs === null || sideEffectAgeMs > threshold)) {
        stalled.push({
          id: node.id,
          state: node.state,
          owner: node.owner,
          classification: 'STALLED',
          stalled: true,
          heartbeat_age_ms: ageMs,
          ...(sideEffectAgeMs !== null ? { side_effect_age_ms: sideEffectAgeMs } : {}),
          stall_threshold_ms: threshold,
          action_required: 'recover-worker',
        });
      } else {
        active.push({
          id: node.id,
          state: node.state,
          owner: node.owner,
          classification: 'ACTIVE',
          stalled: false,
          heartbeat_age_ms: ageMs,
          ...(sideEffectAgeMs !== null ? { side_effect_age_ms: sideEffectAgeMs, liveness_source: 'physical-side-effect' } : {}),
        });
      }
    }
  }

  return {
    ok: stalled.length === 0,
    exitCode: stalled.length > 0 ? 1 : 0,
    graph_id: graph.graph_id ?? null,
    stall_threshold_ms: threshold,
    waiting,
    stalled,
    active,
  };
}

export const checkStalls = detectWaitVsStall;

export function getGraphStatus(graph, { ciData = null, stallThresholdMs = 300000, now = null, repoDir = null, baseDir = null } = {}) {
  const validation = validateTaskGraph(graph, { repoDir, baseDir });
  const counts = {};
  for (const st of TASK_STATES) counts[st] = 0;
  for (const n of graph?.nodes || []) {
    if (n && typeof n.state === 'string' && Object.hasOwn(counts, n.state)) {
      counts[n.state]++;
    }
  }

  const readyRes = validation.valid ? computeReadyQueue(graph, { repoDir, baseDir }) : { ready: [], blocked: [] };
  const stallRes = detectWaitVsStall(graph, { ciData, stallThresholdMs, now, repoDir });
  const invalidatedNodes = (graph?.nodes || []).filter((n) => Array.isArray(n.invalidated_by) && n.invalidated_by.length > 0).map((n) => n.id);
  const ok = validation.valid && stallRes.exitCode !== 2;
  const exitCode = stallRes.exitCode === 2 ? 2 : validation.valid ? 0 : 1;

  return {
    ok,
    exitCode,
    ...(stallRes.error ? { error: stallRes.error } : {}),
    graph_id: graph?.graph_id ?? null,
    ...(graph?.hold?.active ? { hold: graph.hold } : {}),
    contract_ref: graph?.contract_ref ?? null,
    updated_at: graph?.updated_at ?? null,
    valid: validation.valid,
    cycle_detected: validation.cycle_detected,
    ownership_conflicts: validation.ownership_conflicts,
    errors: validation.errors,
    node_count: validation.node_count,
    counts,
    ready: readyRes.ready,
    blocked: readyRes.blocked,
    waiting: stallRes.waiting,
    stalled: stallRes.stalled,
    invalidated_nodes: invalidatedNodes,
    nodes: graph?.nodes || [],
  };
}

export function listTasks(graph, { repoDir = null, baseDir = null } = {}) {
  const status = getGraphStatus(graph, { repoDir, baseDir });
  return {
    ok: status.ok,
    exitCode: status.exitCode,
    graph_id: status.graph_id,
    valid: status.valid,
    node_count: status.node_count,
    counts: status.counts,
    ready: status.ready,
    tasks: (graph?.nodes || []).map((n) => ({
      id: n.id,
      title: n.title,
      state: n.state,
      owner: n.owner,
      branch: n.branch,
      depends_on: n.depends_on,
      invalidated_by: n.invalidated_by,
    })),
    errors: status.errors,
  };
}

class GraphMutationAbortError extends Error {
  constructor(result) {
    super(result?.error || 'Graph mutation aborted');
    this.name = 'GraphMutationAbortError';
    this.result = result;
  }
}

function applyInvalidationInPlace(targetGraph, id, reason, ts) {
  if (!targetGraph || !Array.isArray(targetGraph.nodes)) {
    return {
      ok: false,
      result: { ok: false, exitCode: 2, error: 'Missing or invalid task graph', invalidated: [] },
    };
  }

  const targetNode = targetGraph.nodes.find((n) => n && n.id === id);
  if (!targetNode) {
    return {
      ok: false,
      result: {
        ok: false,
        exitCode: 1,
        error: `Task node "${id}" not found in graph "${targetGraph.graph_id || 'unknown'}"`,
        target_id: id,
        invalidated: [],
      },
    };
  }

  // Build reverse dependency map: upstream -> direct dependents
  const dependentsByUpstream = new Map();
  const nodeById = new Map();
  for (const n of targetGraph.nodes) {
    if (!n || !isNonEmptyString(n.id)) continue;
    nodeById.set(n.id, n);
    if (!dependentsByUpstream.has(n.id)) dependentsByUpstream.set(n.id, []);
  }
  for (const n of targetGraph.nodes) {
    if (!n || !isNonEmptyString(n.id)) continue;
    for (const dep of n.depends_on || []) {
      if (!dependentsByUpstream.has(dep)) dependentsByUpstream.set(dep, []);
      dependentsByUpstream.get(dep).push(n.id);
    }
  }

  // BFS over transitive downstream dependents
  const queue = [...(dependentsByUpstream.get(id) || [])];
  const visited = new Set([id]);
  const invalidatedIds = [];
  const resetToNeedsFix = [];

  while (queue.length > 0) {
    const curId = queue.shift();
    if (visited.has(curId)) continue;
    visited.add(curId);

    const depNode = nodeById.get(curId);
    if (!depNode) continue;

    if (depNode.state !== 'MERGED') {
      if (!Array.isArray(depNode.invalidated_by)) depNode.invalidated_by = [];
      if (!depNode.invalidated_by.includes(id)) {
        depNode.invalidated_by.push(id);
      }
      if (['VERIFYING', 'ACCEPTED', 'MERGE_READY'].includes(depNode.state)) {
        depNode.state = 'NEEDS_FIX';
        delete depNode.ready_into;
        delete depNode.ready_sha;
        delete depNode.reviewer_claim;
        delete depNode.reviewer_dispatch_id;
        resetToNeedsFix.push(depNode.id);
      }
      if (isNonEmptyString(reason)) {
        depNode.invalidation_reason = reason.trim();
      }
      depNode.updated_at = ts;
      invalidatedIds.push(depNode.id);
    }

    for (const nextId of dependentsByUpstream.get(curId) || []) {
      if (!visited.has(nextId)) queue.push(nextId);
    }
  }

  targetGraph.updated_at = ts;
  return { ok: true, invalidatedIds, resetToNeedsFix };
}

export function invalidateDownstream({ graph = null, graphPath = null, id, reason = null, dryRun = false } = {}) {
  let workingGraph = graph ? cloneGraph(graph) : null;
  const resolvedGraphPath = graphPath ? path.resolve(graphPath) : null;
  const ts = new Date().toISOString();

  if (resolvedGraphPath && !dryRun) {
    if (!fs.existsSync(resolvedGraphPath)) {
      return { ok: false, exitCode: 2, error: `File not found: ${graphPath}`, invalidated: [] };
    }
    let invalidatedIds = [];
    let resetToNeedsFix = [];
    try {
      workingGraph = updateJsonAtomicSync(resolvedGraphPath, (latest) => {
        const applied = applyInvalidationInPlace(latest, id, reason, ts);
        if (!applied.ok) {
          throw new GraphMutationAbortError(applied.result);
        }
        invalidatedIds = applied.invalidatedIds;
        resetToNeedsFix = applied.resetToNeedsFix;
        return latest;
      });
    } catch (err) {
      if (err instanceof GraphMutationAbortError) {
        return err.result;
      }
      return { ok: false, exitCode: 2, error: `Invalid JSON in ${graphPath}: ${err.message}`, invalidated: [] };
    }
    appendDecisionLog({
      graphPath: resolvedGraphPath,
      graphId: workingGraph.graph_id,
      taskId: id,
      action: 'INVALIDATE_DOWNSTREAM',
      detail: `invalidated=[${invalidatedIds.join(',')}] reason=${reason || '-'}`,
    });
    return {
      ok: true,
      exitCode: 0,
      graph_id: workingGraph.graph_id,
      target_id: id,
      reason: isNonEmptyString(reason) ? reason.trim() : null,
      invalidated: invalidatedIds,
      reset_to_needs_fix: resetToNeedsFix,
      graph_file: resolvedGraphPath,
      graph: workingGraph,
    };
  }

  if (!workingGraph && resolvedGraphPath) {
    const loaded = readJsonSafe(resolvedGraphPath);
    if (!loaded.ok) {
      return { ok: false, exitCode: 2, error: loaded.error, invalidated: [] };
    }
    workingGraph = loaded.data;
  }

  const applied = applyInvalidationInPlace(workingGraph, id, reason, ts);
  if (!applied.ok) {
    return applied.result;
  }

  return {
    ok: true,
    exitCode: 0,
    ...(dryRun ? { dry_run: true, would_write: resolvedGraphPath } : {}),
    graph_id: workingGraph.graph_id,
    target_id: id,
    reason: isNonEmptyString(reason) ? reason.trim() : null,
    invalidated: applied.invalidatedIds,
    reset_to_needs_fix: applied.resetToNeedsFix,
    graph_file: resolvedGraphPath,
    graph: workingGraph,
  };
}

export function transitionTask({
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

  // All checks passed -> apply mutation and persist
  const ts = now || new Date().toISOString();
  const applyNodeTransition = (targetNode, currentFrom) => {
    const targetHasInvalidation = Array.isArray(targetNode.invalidated_by) && targetNode.invalidated_by.length > 0;
    if (isNonEmptyString(targetNode.owner) && targetNode.owner.trim() !== nextOwner) {
      const prevOwners = Array.isArray(targetNode.owner_history)
        ? targetNode.owner_history.filter(isNonEmptyString).map((o) => o.trim())
        : [];
      const oldOwner = targetNode.owner.trim();
      if (!prevOwners.includes(oldOwner)) {
        prevOwners.push(oldOwner);
      }
      targetNode.owner_history = prevOwners;
    }
    targetNode.state = to;
    targetNode.owner = nextOwner ?? null;
    targetNode.branch = nextBranch;
    targetNode.worktree = nextWorktree ?? null;
    if (to === 'MERGE_READY') {
      targetNode.ready_into = effectiveTrunk;
      targetNode.ready_sha = branchSha;
    } else if (to === 'MERGED') {
      targetNode.merged_into = effectiveTrunk;
      targetNode.merged_sha = branchSha;
    } else if (currentFrom === 'MERGE_READY') {
      delete targetNode.ready_into;
      delete targetNode.ready_sha;
    }
    if (isNonEmptyString(evidenceRef)) {
      targetNode.evidence_ref = evidenceRef.trim();
    }
    if (
      targetHasInvalidation &&
      ((currentFrom === 'VERIFYING' && to === 'ACCEPTED' && resolvedReceipt && resolvedReceipt.verdict === 'PASS') ||
        canClearInvalidationOnNonAccept)
    ) {
      targetNode.invalidated_by = [];
      delete targetNode.invalidation_reason;
    }
    if (to === 'RUNNING') {
      targetNode.last_heartbeat_at = ts;
    }
    if (isNonEmptyString(reason)) {
      targetNode.last_transition_reason = reason.trim();
    }
    targetNode.updated_at = ts;
  };

  if (resolvedGraphPath && !dryRun) {
    let persistedNode = null;
    try {
      workingGraph = updateJsonAtomicSync(resolvedGraphPath, (latest) => {
        if (!latest || !Array.isArray(latest.nodes)) {
          throw new GraphMutationAbortError({ ok: false, exitCode: 2, error: 'Missing or invalid task graph' });
        }
        const latestNode = latest.nodes.find((n) => n && n.id === id);
        if (!latestNode) {
          throw new GraphMutationAbortError({ ok: false, exitCode: 2, id, error: `Task node "${id}" not found in graph` });
        }
        const abortReject = (exitCode, errorMsg, extra = {}) => {
          throw new GraphMutationAbortError({
            ok: false,
            exitCode,
            id: latestNode.id,
            state: latestNode.state,
            previous_state: latestNode.state,
            attempted_to: to,
            error: errorMsg,
            ...extra,
          });
        };

        // Re-validate Andon hold inside the atomic lock
        if (latest.hold && latest.hold.active === true && to !== 'BLOCKED' && to !== 'NEEDS_DECISION') {
          abortReject(
            2,
            `ANDON_HOLD_ACTIVE: Task graph "${latest.graph_id || 'unknown'}" is frozen under Andon hold ("${latest.hold.reason || 'emergency freeze'}"); release via "sp graph hold --release" before transitioning "${id}" to ${to}.`,
            { hold: latest.hold },
          );
        }

        // Re-validate structural graph health inside the atomic lock
        const latestVal = validateTaskGraph(latest, { baseDir: wtValidationBase });
        if (!latestVal.valid) {
          abortReject(1, latestVal.errors.map((e) => e.message).join('; '), {
            violations: latestVal.errors,
          });
        }

        // Protect MERGED nodes and guard against concurrent state changes (TOCTOU)
        if (latestNode.state === 'MERGED') {
          abortReject(1, `Invalid state transition for "${id}": MERGED -> ${to} is not permitted.`);
        }
        if (latestNode.state !== from) {
          abortReject(
            1,
            `Concurrent state change for "${id}": expected ${from}, found ${latestNode.state} while transitioning to ${to}.`,
            { code: 'CONCURRENT_STATE_CHANGE', expected_state: from, actual_state: latestNode.state },
          );
        }
        const latestAllowed = ALLOWED_TRANSITIONS[latestNode.state];
        if (!latestAllowed || !latestAllowed.has(to)) {
          abortReject(1, `Invalid state transition for "${id}": ${latestNode.state} -> ${to} is not permitted.`);
        }

        const latestNodeById = new Map(latest.nodes.filter((n) => n && isNonEmptyString(n.id)).map((n) => [n.id, n]));

        // Re-validate invalidation state inside the atomic lock
        const latestHasInvalidation = Array.isArray(latestNode.invalidated_by) && latestNode.invalidated_by.length > 0;
        if (latestHasInvalidation && isAcceptOrShip) {
          const canClearNow = latestNode.state === 'VERIFYING' && to === 'ACCEPTED' && Boolean(resolvedReceipt) && resolvedReceipt.verdict === 'PASS';
          if (!canClearNow) {
            abortReject(
              1,
              `Blocked: task "${id}" is invalidated by [${latestNode.invalidated_by.join(', ')}] and must be re-verified before transitioning to ${to}.`,
              { invalidated_by: latestNode.invalidated_by },
            );
          }
        }
        if (latestHasInvalidation && canClearInvalidationOnNonAccept) {
          const unsatisfiedInv = latestNode.invalidated_by.filter((invId) => {
            const invNode = latestNodeById.get(invId);
            return Boolean(invNode && !SATISFIED_DEP_STATES.has(invNode.state));
          });
          if (unsatisfiedInv.length > 0) {
            abortReject(
              1,
              `Cannot clear invalidation on "${id}": invalidating upstream(s) [${unsatisfiedInv.join(', ')}] are not yet accepted/merged.`,
              { invalidated_by: latestNode.invalidated_by, unsatisfied_invalidators: unsatisfiedInv },
            );
          }
        }

        // Re-validate dependencies inside the atomic lock
        if (['READY', 'RUNNING', 'VERIFYING', 'ACCEPTED', 'MERGE_READY', 'MERGED'].includes(to)) {
          const unmetLatest = (latestNode.depends_on || []).filter((depId) => {
            const dep = latestNodeById.get(depId);
            return !dep || !SATISFIED_DEP_STATES.has(dep.state);
          });
          if (unmetLatest.length > 0) {
            abortReject(
              1,
              `Cannot transition "${id}" to ${to}: blocked by unmet dependencies [${unmetLatest.join(', ')}] (must be ACCEPTED, MERGE_READY, or MERGED).`,
              { unmet_dependencies: unmetLatest },
            );
          }
        }

        // Re-validate E09 branch/worktree active-writer ownership locks inside the atomic lock
        if (ACTIVE_BRANCH_STATES.has(to)) {
          const nextWorktreeKey = normalizeWorktreeKey(nextWorktree, wtValidationBase);
          const conflictingLatest = latest.nodes.filter((other) => {
            if (!other || other.id === id || !ACTIVE_BRANCH_STATES.has(other.state)) return false;
            const otherBranch = isNonEmptyString(other.branch) ? other.branch.trim() : null;
            const otherWorktreeKey = normalizeWorktreeKey(other.worktree, wtValidationBase);
            return (
              (isNonEmptyString(nextBranch) && otherBranch === nextBranch) ||
              (nextWorktreeKey !== null && otherWorktreeKey === nextWorktreeKey)
            );
          });
          if (conflictingLatest.length > 0) {
            abortReject(
              1,
              `Ownership lock conflict (E09): branch/worktree for "${id}" conflicts with active task(s) [${conflictingLatest.map((c) => c.id).join(', ')}].`,
              { ownership_conflicts: conflictingLatest.map((c) => ({ id: c.id, branch: c.branch, worktree: c.worktree })) },
            );
          }
        }

        // Re-validate readiness pins before MERGED inside the atomic lock
        if (to === 'MERGED' && (nextBranch !== latestNode.branch.trim() || !matchesReadyCandidate(latestNode, branchSha, trunkRef))) {
          abortReject(1, `E32: Task "${id}" head or target changed after MERGE_READY; recheck readiness.`);
        }

        applyNodeTransition(latestNode, latestNode.state);
        latest.updated_at = ts;
        persistedNode = cloneGraph(latestNode);
        return latest;
      });
    } catch (err) {
      if (err instanceof GraphMutationAbortError) {
        return err.result;
      }
      throw err;
    }

    appendDecisionLog({
      repoDir,
      graphPath: resolvedGraphPath,
      graphId: workingGraph.graph_id,
      taskId: id,
      action: `TRANSITION_${from}_TO_${to}`,
      actor: nextOwner || 'orchestrator',
      detail: reason || `branch=${nextBranch || '-'}`,
    });

    return {
      ok: true,
      exitCode: 0,
      id: persistedNode.id,
      previous_state: from,
      state: persistedNode.state,
      node: persistedNode,
      graph_file: resolvedGraphPath,
      graph: workingGraph,
    };
  }

  applyNodeTransition(node, from);
  workingGraph.updated_at = ts;

  return {
    ok: true,
    exitCode: 0,
    ...(dryRun ? { dry_run: true, would_write: resolvedGraphPath } : {}),
    id: node.id,
    previous_state: from,
    state: node.state,
    node,
    graph_file: resolvedGraphPath,
    graph: workingGraph,
  };
}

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

export function holdGraph({
  graph = null,
  graphPath = null,
  reason = null,
  release = false,
  actor = 'orchestrator',
  repoDir = null,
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

  const ts = new Date().toISOString();
  if (release) {
    workingGraph.hold = {
      active: false,
      released_at: ts,
      released_by: actor || 'orchestrator',
      reason: isNonEmptyString(reason) ? reason.trim() : 'Andon hold released',
    };
  } else {
    workingGraph.hold = {
      active: true,
      held_at: ts,
      actor: actor || 'orchestrator',
      reason: isNonEmptyString(reason) ? reason.trim() : 'Andon cord pulled: emergency DAG freeze',
    };
  }
  workingGraph.updated_at = ts;

  let decisionLogPath = null;
  if (resolvedGraphPath && !dryRun) {
    const nextHold = cloneGraph(workingGraph.hold);
    workingGraph = updateJsonAtomicSync(resolvedGraphPath, (latest) => {
      latest.hold = nextHold;
      latest.updated_at = ts;
      return latest;
    });
    decisionLogPath = appendDecisionLog({
      repoDir,
      graphPath: resolvedGraphPath,
      graphId: workingGraph.graph_id,
      taskId: '*',
      action: release ? 'ANDON_RELEASE' : 'ANDON_HOLD',
      actor: actor || 'orchestrator',
      detail: workingGraph.hold.reason,
    });
  }

  return {
    ok: true,
    exitCode: 0,
    ...(dryRun ? { dry_run: true, would_write: resolvedGraphPath } : {}),
    graph_id: workingGraph.graph_id ?? null,
    held: !release,
    hold: workingGraph.hold,
    ready: release ? computeReadyQueue(workingGraph, { repoDir }).ready : [],
    ...(decisionLogPath ? { decisions_log: decisionLogPath } : {}),
    graph_file: resolvedGraphPath,
    graph: workingGraph,
  };
}
