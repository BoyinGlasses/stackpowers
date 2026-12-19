import fs from 'node:fs';
import path from 'node:path';
import {
  TASK_STATE_SET, REQUIRED_NODE_FIELDS, OWNER_REQUIRED_STATES, ACTIVE_BRANCH_STATES,
  SATISFIED_DEP_STATES, isNonEmptyString, resolveBranchSha, resolveCommitSha,
  isCommitAncestor, readJsonSafe, resolveRefFile, normalizeWorktreeKey, getNodeRequiredCodeInputs,
} from './helpers.mjs';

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
      node.code_inputs !== undefined &&
      (!Array.isArray(node.code_inputs) || node.code_inputs.some((d) => !isNonEmptyString(d)))
    ) {
      errors.push({
        code: 'SCHEMA_BAD_FIELD',
        id: node.id,
        field: 'code_inputs',
        message: `Node "${node.id}" code_inputs must be an array of non-empty strings`,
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
    if (Array.isArray(node.code_inputs)) {
      for (const inp of node.code_inputs) {
        if (!isNonEmptyString(inp)) continue;
        if (inp === node.id) {
          cycles.push([node.id, node.id]);
          errors.push({
            code: 'SELF_DEPENDENCY',
            id: node.id,
            message: `Task "${node.id}" cannot list itself in code_inputs`,
          });
        } else if (!nodeById.has(inp)) {
          errors.push({
            code: 'MISSING_DEPENDENCY',
            id: node.id,
            dependency: inp,
            message: `Task "${node.id}" code_inputs entry "${inp}" references unknown node`,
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
    const deps = [...new Set([...(Array.isArray(node?.depends_on) ? node.depends_on : []), ...getNodeRequiredCodeInputs(node)])];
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
  const requiredList = getNodeRequiredCodeInputs(node);
  const deps = [...new Set([...(Array.isArray(node?.depends_on) ? node.depends_on.filter(isNonEmptyString) : []), ...requiredList])];
  const requiredSet = new Set(requiredList);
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

  const codeInputShas = {};
  for (const d of requiredDeps) {
    if (d.revision) codeInputShas[d.id] = d.revision;
  }

  return {
    ok: missingRequired.length === 0,
    base_ref: effectiveBaseRef,
    base_sha: effectiveBaseSha,
    verified_integrated_base: verifiedIntegratedBase,
    required_inputs_satisfied: missingRequired.length === 0,
    missing_from_base: missingFromBase,
    missing_required: missingRequired,
    input_paths: inputPaths,
    ...(Object.keys(codeInputShas).length > 0 ? { code_input_shas: codeInputShas } : {}),
    dependencies,
  };
}
