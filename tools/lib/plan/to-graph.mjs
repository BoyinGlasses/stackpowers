import fs from 'node:fs';
import path from 'node:path';
import { isReadOnlyContract } from '../authority.mjs';
import { validateTaskGraph } from '../task-graph.mjs';
import { guardCliWritePath } from '../verifier/out-path.mjs';
import {
  DEFAULT_CONTRACT_REL,
  DEFAULT_GRAPH_REL,
  DEFAULT_PLAN_REL,
  inferRepoDir,
  isNonEmptyString,
  readJsonFileSafe,
  resolveContractForPlan,
  resolveFileInput,
  resolveOutTarget,
  toRepoRelativePosix,
} from './helpers.mjs';
import { validatePlan } from './validate.mjs';

export function compilePlanToGraph({
  planPath = null,
  plan: inlinePlan = null,
  contractPath = null,
  contract: inlineContract = null,
  outPath = null,
  repoDir = null,
  integrationBranch = 'main',
  dryRun = false,
} = {}) {
  const absRepo = inferRepoDir(repoDir, planPath);

  const validation = validatePlan({
    planPath,
    plan: inlinePlan,
    contractPath,
    contract: inlineContract,
    repoDir: absRepo,
  });

  if (!validation.ok) {
    return {
      ok: false,
      valid: false,
      exitCode: validation.exitCode,
      error: 'Plan validation failed; fix errors before compiling task-graph.json',
      validation,
      errors: validation.errors,
      warnings: validation.warnings,
    };
  }

  let plan = inlinePlan;
  if (!plan) {
    const resolvedPlan = resolveFileInput(planPath, absRepo, DEFAULT_PLAN_REL);
    const loaded = readJsonFileSafe(resolvedPlan);
    if (!loaded.ok) {
      return { ok: false, valid: false, exitCode: 2, error: loaded.error };
    }
    plan = loaded.data;
  }

  let loadedContractPath = contractPath ? resolveFileInput(contractPath, absRepo, DEFAULT_CONTRACT_REL) : null;
  let contract = inlineContract;
  if (!contract) {
    const res = resolveContractForPlan({ repoDir: absRepo, contractPath });
    if (res.ok) {
      contract = res.contract;
      loadedContractPath = res.contractPath;
    }
  }

  const contractRef = loadedContractPath
    ? toRepoRelativePosix(loadedContractPath, absRepo)
    : DEFAULT_CONTRACT_REL;

  const graphId = plan.plan_id.startsWith('graph-') ? plan.plan_id : `graph-${plan.plan_id}`;
  const cleanBranch = isNonEmptyString(integrationBranch) ? integrationBranch.trim() : 'main';

  const nodes = plan.slices.map((slice) => ({
    id: slice.id,
    title: slice.title,
    state: 'PENDING',
    owner: null,
    branch: `sp/${plan.plan_id}/${slice.id}`,
    worktree: null,
    depends_on: [...slice.depends_on],
    contract_ref: contractRef,
    evidence_ref: null,
    invalidated_by: [],
    allowed_paths: [...slice.allowed_paths],
    role: isNonEmptyString(slice.owner_role) ? slice.owner_role.trim() : 'worker-owner',
    verifier_driver: slice.verify_driver,
    verify_driver: slice.verify_driver,
    red_test: slice.red_test,
    goal: slice.goal,
    acceptance_refs: [...slice.acceptance_refs],
    ...(isNonEmptyString(slice.notes) ? { notes: slice.notes } : {}),
  }));

  const graph = {
    graph_id: graphId,
    graph_revision: 1,
    contract_ref: contractRef,
    integration_branch: cleanBranch,
    updated_at: new Date().toISOString(),
    nodes,
  };

  const graphValidation = validateTaskGraph(graph, { repoDir: absRepo });
  if (!graphValidation.valid) {
    return {
      ok: false,
      valid: false,
      exitCode: 1,
      error: 'Compiled task graph failed validateTaskGraph',
      graph_id: graphId,
      graph,
      graph_validation: graphValidation,
      errors: graphValidation.errors,
    };
  }

  const graphOutAbs = resolveOutTarget(outPath, absRepo, DEFAULT_GRAPH_REL);

  if (!dryRun) {
    if (contract && isReadOnlyContract(contract)) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E15_READ_ONLY_CONTRACT',
        error: `E15_READ_ONLY_CONTRACT: sp plan to-graph refuses to write under a Read-Only contract (${plan.contract_id})`,
      };
    }
    const guard = guardCliWritePath(graphOutAbs, {
      repoDir: absRepo,
      contractPath: loadedContractPath,
      toolName: 'sp plan to-graph',
    });
    if (!guard.ok) return guard;

    fs.mkdirSync(path.dirname(graphOutAbs), { recursive: true });
    fs.writeFileSync(graphOutAbs, `${JSON.stringify(graph, null, 2)}\n`, 'utf8');
  }

  return {
    ok: true,
    valid: true,
    exitCode: 0,
    dry_run: Boolean(dryRun),
    plan_id: plan.plan_id,
    contract_id: plan.contract_id,
    graph_id: graphId,
    node_count: nodes.length,
    waves: validation.waves,
    warnings: validation.warnings,
    graph_validation: graphValidation,
    ...(dryRun ? { would_write: graphOutAbs } : { out_path: graphOutAbs }),
    graph,
  };
}
