import {
  DEFAULT_PLAN_REL,
  PLAN_SCHEMA_VERSION,
  SLICE_ID_RE,
  checkSlicePathAgainstScope,
  inferRepoDir,
  isConcreteSpec,
  isNonEmptyString,
  pathsOverlap,
  readJsonFileSafe,
  resolveContractForPlan,
  resolveFileInput,
} from './helpers.mjs';

function detectCyclesAndWaves(slices, sliceById, errors) {
  const color = new Map();
  const stack = [];
  const reported = new Set();

  for (const s of slices) {
    if (s && isNonEmptyString(s.id) && sliceById.get(s.id) === s) color.set(s.id, 0);
  }

  function dfs(id) {
    color.set(id, 1);
    stack.push(id);
    const slice = sliceById.get(id);
    const deps = Array.isArray(slice?.depends_on) ? slice.depends_on : [];
    for (const dep of deps) {
      if (!sliceById.has(dep) || dep === id) continue;
      const state = color.get(dep);
      if (state === 1) {
        const idx = stack.indexOf(dep);
        const cycle = [...stack.slice(idx), dep];
        const key = cycle.join('->');
        if (!reported.has(key)) {
          reported.add(key);
          errors.push({
            code: 'DEPENDENCY_CYCLE',
            cycle,
            message: `Dependency cycle detected: ${cycle.join(' -> ')}`,
          });
        }
      } else if (state === 0) {
        dfs(dep);
      }
    }
    stack.pop();
    color.set(id, 2);
  }

  for (const id of color.keys()) {
    if (color.get(id) === 0) dfs(id);
  }

  if (reported.size > 0) return { waves: [], hasCycle: true };

  const inDegree = new Map();
  const dependents = new Map();
  const orderedIds = [...color.keys()];
  for (const id of orderedIds) {
    inDegree.set(id, 0);
    dependents.set(id, []);
  }
  for (const id of orderedIds) {
    const slice = sliceById.get(id);
    const uniqueDeps = [
      ...new Set((Array.isArray(slice?.depends_on) ? slice.depends_on : []).filter((d) => sliceById.has(d) && d !== id)),
    ];
    inDegree.set(id, uniqueDeps.length);
    for (const dep of uniqueDeps) {
      dependents.get(dep).push(id);
    }
  }

  const waves = [];
  let frontier = orderedIds.filter((id) => inDegree.get(id) === 0);
  let visited = 0;

  while (frontier.length > 0) {
    waves.push([...frontier]);
    visited += frontier.length;
    const next = [];
    for (const id of frontier) {
      for (const child of dependents.get(id)) {
        const rem = inDegree.get(child) - 1;
        inDegree.set(child, rem);
        if (rem === 0) next.push(child);
      }
    }
    frontier = next;
  }

  if (visited !== orderedIds.length) {
    return { waves: [], hasCycle: true };
  }
  return { waves, hasCycle: false };
}

function buildAncestorSets(orderedIds, sliceById) {
  const ancestors = new Map();
  for (const id of orderedIds) {
    const seen = new Set();
    const queue = [...(Array.isArray(sliceById.get(id)?.depends_on) ? sliceById.get(id).depends_on : [])];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (!sliceById.has(cur) || cur === id || seen.has(cur)) continue;
      seen.add(cur);
      const parents = Array.isArray(sliceById.get(cur)?.depends_on) ? sliceById.get(cur).depends_on : [];
      for (const p of parents) {
        if (!seen.has(p)) queue.push(p);
      }
    }
    ancestors.set(id, seen);
  }
  return ancestors;
}

function matchAcceptanceRef(ref, acceptanceList) {
  if (typeof ref === 'number' && Number.isInteger(ref)) {
    if (ref >= 0 && ref < acceptanceList.length) return { matched: [ref], invalid: false };
    return { matched: [], invalid: true };
  }
  if (!isNonEmptyString(ref)) return { matched: [], invalid: true };
  const trimmed = ref.trim();
  const lower = trimmed.toLowerCase();

  const exactIdx = acceptanceList.findIndex((ac) => ac.trim().toLowerCase() === lower);
  if (exactIdx >= 0) return { matched: [exactIdx], invalid: false };

  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (num >= 0 && num < acceptanceList.length) return { matched: [num], invalid: false };
    return { matched: [], invalid: true };
  }

  const prefixIdx = acceptanceList.findIndex((ac) => {
    const t = ac.trim().toLowerCase();
    return t.startsWith(`${lower}:`) || t.startsWith(`${lower} `) || t.startsWith(`${lower}-`);
  });
  if (prefixIdx >= 0) return { matched: [prefixIdx], invalid: false };

  const acMatch = trimmed.match(/^(?:ac[-_]?|#)(\d+)$/i);
  if (acMatch) {
    const oneBased = Number(acMatch[1]) - 1;
    if (oneBased >= 0 && oneBased < acceptanceList.length) return { matched: [oneBased], invalid: false };
  }
  return { matched: [], invalid: true };
}

export function validatePlan({
  planPath = null,
  plan: inlinePlan = null,
  contractPath = null,
  contract: inlineContract = null,
  repoDir = null,
} = {}) {
  const absRepo = inferRepoDir(repoDir, planPath);
  const errors = [];
  const warnings = [];

  let plan = inlinePlan;
  let resolvedPlanPath = null;
  if (!plan) {
    resolvedPlanPath = resolveFileInput(planPath, absRepo, DEFAULT_PLAN_REL);
    const loadedPlan = readJsonFileSafe(resolvedPlanPath);
    if (!loadedPlan.ok) {
      return {
        ok: false,
        valid: false,
        exitCode: 2,
        plan_id: null,
        contract_id: null,
        slice_count: 0,
        waves: [],
        errors: [{ code: 'PLAN_READ_ERROR', message: loadedPlan.error }],
        warnings: [],
      };
    }
    plan = loadedPlan.data;
  }

  let contract = inlineContract;
  if (!contract) {
    const loadedContract = resolveContractForPlan({ repoDir: absRepo, contractPath });
    if (!loadedContract.ok) {
      return {
        ok: false,
        valid: false,
        exitCode: 2,
        plan_id: plan?.plan_id ?? null,
        contract_id: plan?.contract_id ?? null,
        slice_count: Array.isArray(plan?.slices) ? plan.slices.length : 0,
        waves: [],
        errors: [{ code: 'CONTRACT_READ_ERROR', message: loadedContract.error }],
        warnings: [],
      };
    }
    contract = loadedContract.contract;
  }

  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    return {
      ok: false,
      valid: false,
      exitCode: 1,
      plan_id: null,
      contract_id: null,
      slice_count: 0,
      waves: [],
      errors: [{ code: 'SCHEMA_INVALID', message: 'Plan must be a JSON object' }],
      warnings: [],
    };
  }

  if (plan.schema_version !== PLAN_SCHEMA_VERSION) {
    errors.push({
      code: 'SCHEMA_INVALID_VERSION',
      field: 'schema_version',
      message: `schema_version must be "${PLAN_SCHEMA_VERSION}"`,
    });
  }
  if (!isNonEmptyString(plan.plan_id) || !SLICE_ID_RE.test(plan.plan_id.trim())) {
    errors.push({
      code: 'SCHEMA_BAD_FIELD',
      field: 'plan_id',
      message: 'plan_id must match ^[a-z0-9][a-z0-9._-]*$',
    });
  }
  if (!isNonEmptyString(plan.contract_id)) {
    errors.push({ code: 'SCHEMA_MISSING_FIELD', field: 'contract_id', message: 'contract_id must be a non-empty string' });
  }
  if (!isNonEmptyString(plan.intent)) {
    errors.push({ code: 'SCHEMA_MISSING_FIELD', field: 'intent', message: 'intent must be a non-empty string' });
  }
  if (plan.design_path !== undefined && !isNonEmptyString(plan.design_path)) {
    errors.push({ code: 'SCHEMA_BAD_FIELD', field: 'design_path', message: 'design_path must be a non-empty string when present' });
  }

  if (!Array.isArray(plan.slices) || plan.slices.length === 0) {
    errors.push({ code: 'EMPTY_SLICES', field: 'slices', message: 'slices must be a non-empty array' });
    return {
      ok: false,
      valid: false,
      exitCode: 1,
      plan_id: plan.plan_id ?? null,
      contract_id: plan.contract_id ?? null,
      slice_count: 0,
      waves: [],
      errors,
      warnings,
    };
  }

  const sliceById = new Map();
  const validSlices = [];

  for (let i = 0; i < plan.slices.length; i++) {
    const slice = plan.slices[i];
    if (!slice || typeof slice !== 'object' || Array.isArray(slice)) {
      errors.push({ code: 'SCHEMA_INVALID_SLICE', index: i, message: `Slice at index ${i} must be an object` });
      continue;
    }
    const sid = isNonEmptyString(slice.id) ? slice.id.trim() : null;
    if (!sid || !SLICE_ID_RE.test(sid)) {
      errors.push({
        code: 'SCHEMA_BAD_FIELD',
        index: i,
        field: 'id',
        message: `Slice at index ${i} id must match ^[a-z0-9][a-z0-9._-]*$`,
      });
      continue;
    }
    if (sliceById.has(sid)) {
      errors.push({ code: 'DUPLICATE_SLICE_ID', slice_id: sid, message: `Duplicate slice id: "${sid}"` });
    } else {
      sliceById.set(sid, slice);
      validSlices.push(slice);
    }

    if (!isNonEmptyString(slice.title)) {
      errors.push({ code: 'SCHEMA_BAD_FIELD', slice_id: sid, field: 'title', message: `Slice "${sid}" requires a non-empty title` });
    }
    if (!isNonEmptyString(slice.goal)) {
      errors.push({ code: 'SCHEMA_BAD_FIELD', slice_id: sid, field: 'goal', message: `Slice "${sid}" requires a non-empty goal` });
    }
    if (!Array.isArray(slice.depends_on) || slice.depends_on.some((d) => !isNonEmptyString(d))) {
      errors.push({ code: 'SCHEMA_BAD_FIELD', slice_id: sid, field: 'depends_on', message: `Slice "${sid}" depends_on must be an array of slice IDs` });
    }
    if (!Array.isArray(slice.allowed_paths) || slice.allowed_paths.length === 0 || slice.allowed_paths.some((p) => !isNonEmptyString(p))) {
      errors.push({
        code: 'MISSING_ALLOWED_PATHS',
        slice_id: sid,
        field: 'allowed_paths',
        message: `Slice "${sid}" must declare a non-empty allowed_paths array`,
      });
    }
    if (!isConcreteSpec(slice.red_test)) {
      errors.push({
        code: 'MISSING_RED_TEST',
        slice_id: sid,
        field: 'red_test',
        message: `Slice "${sid}" must define a concrete non-empty red_test`,
      });
    }
    if (!isConcreteSpec(slice.verify_driver)) {
      errors.push({
        code: 'MISSING_VERIFY_DRIVER',
        slice_id: sid,
        field: 'verify_driver',
        message: `Slice "${sid}" must define a concrete non-empty verify_driver`,
      });
    }
    if (
      !Array.isArray(slice.acceptance_refs) ||
      slice.acceptance_refs.some((r) => !(Number.isInteger(r) && r >= 0) && !isNonEmptyString(r))
    ) {
      errors.push({
        code: 'SCHEMA_BAD_FIELD',
        slice_id: sid,
        field: 'acceptance_refs',
        message: `Slice "${sid}" acceptance_refs must be an array of non-negative integers or non-empty strings`,
      });
    }
    if (slice.owner_role !== undefined && !isNonEmptyString(slice.owner_role)) {
      errors.push({ code: 'SCHEMA_BAD_FIELD', slice_id: sid, field: 'owner_role', message: `Slice "${sid}" owner_role must be non-empty when set` });
    }
    if (slice.notes !== undefined && typeof slice.notes !== 'string') {
      errors.push({ code: 'SCHEMA_BAD_FIELD', slice_id: sid, field: 'notes', message: `Slice "${sid}" notes must be a string when set` });
    }
  }

  for (const slice of validSlices) {
    if (!Array.isArray(slice.depends_on)) continue;
    for (const dep of slice.depends_on) {
      if (!isNonEmptyString(dep)) continue;
      if (dep === slice.id) {
        errors.push({ code: 'SELF_DEPENDENCY', slice_id: slice.id, message: `Slice "${slice.id}" cannot depend on itself` });
      } else if (!sliceById.has(dep)) {
        errors.push({
          code: 'UNKNOWN_DEPENDENCY',
          slice_id: slice.id,
          dependency: dep,
          message: `Slice "${slice.id}" depends_on unknown slice "${dep}"`,
        });
      }
    }
  }

  const { waves } = detectCyclesAndWaves(validSlices, sliceById, errors);
  const orderedIds = validSlices.map((s) => s.id);
  const ancestors = buildAncestorSets(orderedIds, sliceById);

  for (let i = 0; i < validSlices.length; i++) {
    for (let j = i + 1; j < validSlices.length; j++) {
      const a = validSlices[i];
      const b = validSlices[j];
      const serialized = ancestors.get(a.id).has(b.id) || ancestors.get(b.id).has(a.id);
      if (serialized) continue;
      const pathsA = Array.isArray(a.allowed_paths) ? a.allowed_paths.filter(isNonEmptyString) : [];
      const pathsB = Array.isArray(b.allowed_paths) ? b.allowed_paths.filter(isNonEmptyString) : [];
      for (const pA of pathsA) {
        for (const pB of pathsB) {
          if (pathsOverlap(pA, pB)) {
            errors.push({
              code: 'PARALLEL_PATH_COLLISION',
              slices: [a.id, b.id],
              paths: [pA, pB],
              message: `Concurrent slices "${a.id}" (${pA}) and "${b.id}" (${pB}) have overlapping allowed_paths`,
            });
          }
        }
      }
    }
  }

  if (contract && typeof contract === 'object') {
    if (isNonEmptyString(contract.id) && isNonEmptyString(plan.contract_id) && plan.contract_id.trim() !== contract.id.trim()) {
      warnings.push({
        code: 'CONTRACT_ID_MISMATCH',
        message: `Plan contract_id "${plan.contract_id}" differs from contract.id "${contract.id}"`,
      });
    }

    const acceptanceList = Array.isArray(contract.acceptance) ? contract.acceptance.filter(isNonEmptyString) : [];
    if (acceptanceList.length > 0) {
      const covered = new Set();
      for (const slice of validSlices) {
        if (!Array.isArray(slice.acceptance_refs)) continue;
        for (const ref of slice.acceptance_refs) {
          const match = matchAcceptanceRef(ref, acceptanceList);
          if (match.invalid) {
            errors.push({
              code: 'INVALID_ACCEPTANCE_REF',
              slice_id: slice.id,
              ref,
              message: `Slice "${slice.id}" references unknown acceptance criterion: ${JSON.stringify(ref)}`,
            });
          } else {
            for (const idx of match.matched) covered.add(idx);
          }
        }
      }
      for (let idx = 0; idx < acceptanceList.length; idx++) {
        if (!covered.has(idx)) {
          errors.push({
            code: 'UNCOVERED_ACCEPTANCE',
            acceptance_index: idx,
            acceptance: acceptanceList[idx],
            message: `Contract acceptance[${idx}] is not mapped to any slice: "${acceptanceList[idx]}"`,
          });
        }
      }
    }

    if (contract.scope && typeof contract.scope === 'object') {
      for (const slice of validSlices) {
        if (!Array.isArray(slice.allowed_paths)) continue;
        for (const p of slice.allowed_paths) {
          if (!isNonEmptyString(p)) continue;
          const res = checkSlicePathAgainstScope(p, contract.scope);
          if (res.denied) {
            errors.push({
              code: 'SLICE_PATH_DENIED',
              slice_id: slice.id,
              path: p,
              denied_by: res.matchedDenied,
              message: `Slice "${slice.id}" path "${p}" is denied by contract scope (${res.matchedDenied})`,
            });
          } else if (!res.allowed) {
            errors.push({
              code: 'SLICE_PATH_OUTSIDE_CONTRACT_SCOPE',
              slice_id: slice.id,
              path: p,
              message: `Slice "${slice.id}" path "${p}" falls outside contract.scope.allowed_paths`,
            });
          }
        }
      }
    }
  }

  const valid = errors.length === 0;
  return {
    ok: valid,
    valid,
    exitCode: valid ? 0 : 1,
    plan_id: plan.plan_id ?? null,
    contract_id: plan.contract_id ?? null,
    slice_count: plan.slices.length,
    waves,
    errors,
    warnings,
    ...(resolvedPlanPath ? { plan_path: resolvedPlanPath } : {}),
  };
}
