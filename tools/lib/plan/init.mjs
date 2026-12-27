import fs from 'node:fs';
import path from 'node:path';
import { isReadOnlyContract } from '../authority.mjs';
import { guardCliWritePath } from '../verifier/out-path.mjs';
import {
  DEFAULT_DESIGN_REL,
  DEFAULT_PLAN_REL,
  PLAN_SCHEMA_VERSION,
  isNonEmptyString,
  resolveContractForPlan,
  resolveOutTarget,
  slugifyId,
  toRepoRelativePosix,
} from './helpers.mjs';

function deriveVerifyDriver(contract) {
  if (!contract || !contract.verification) return 'node --test';
  if (typeof contract.verification === 'string' && contract.verification.trim()) {
    return contract.verification.trim();
  }
  if (typeof contract.verification === 'object') {
    if (isNonEmptyString(contract.verification.driver)) return contract.verification.driver.trim();
    if (Array.isArray(contract.verification.surfaces) && contract.verification.surfaces.length > 0) {
      const first = contract.verification.surfaces[0];
      if (isNonEmptyString(first?.driver)) return first.driver.trim();
    }
    if (isNonEmptyString(contract.verification.strategy)) return contract.verification.strategy.trim();
  }
  return 'node --test';
}

function deriveAllowedPaths(contract) {
  const scopePaths = Array.isArray(contract?.scope?.allowed_paths)
    ? contract.scope.allowed_paths.filter((p) => isNonEmptyString(p) && !p.trim().startsWith('!')).map((p) => p.trim())
    : [];
  return scopePaths.length > 0 ? scopePaths : ['src/', 'tests/'];
}

function deriveDefaultRedTest(allowedPaths, absRepo) {
  const norm = (Array.isArray(allowedPaths) ? allowedPaths : [])
    .map((p) => String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter(Boolean);
  const hasTopTests = norm.some((p) => /^tests(?:\/|$)/.test(p));
  const hasTopTest = norm.some((p) => /^test(?:\/|$)/.test(p));
  const repoHasTest = fs.statSync(path.join(absRepo, 'test'), { throwIfNoEntry: false })?.isDirectory();
  const repoHasTests = fs.statSync(path.join(absRepo, 'tests'), { throwIfNoEntry: false })?.isDirectory();
  if (hasTopTests && !hasTopTest) return 'tests/slice-1.test.mjs';
  if (hasTopTest && !hasTopTests) return 'test/slice-1.test.mjs';
  if (hasTopTests && hasTopTest) {
    return repoHasTest && !repoHasTests ? 'test/slice-1.test.mjs' : 'tests/slice-1.test.mjs';
  }
  for (const p of norm) {
    const m = /^(.+?\/)(tests?)(?:\/|$)/.exec(p);
    if (m) return `${m[1]}${m[2]}/slice-1.test.mjs`;
  }
  return repoHasTest && !repoHasTests ? 'test/slice-1.test.mjs' : 'tests/slice-1.test.mjs';
}

function buildDesignMarkdown({ contract, contractId, intent, goal, acceptance }) {
  const nonGoals = Array.isArray(contract?.non_goals) && contract.non_goals.length > 0
    ? contract.non_goals.map((g) => `- ${g}`).join('\n')
    : '- Preserve unrelated modules and runtime dependency budget.';
  const invariants = Array.isArray(contract?.invariants) && contract.invariants.length > 0
    ? contract.invariants.map((inv) => `- ${inv}`).join('\n')
    : '- Concurrent slices own strictly disjoint allowed_paths.';
  const acList = acceptance.map((ac, idx) => `- [${idx}] ${ac}`).join('\n');

  return [
    `# Design Memo: ${contractId}`,
    '',
    '## 1. Problem Reframing & Premise Risks',
    `- **Intent (immutable):** ${intent}`,
    `- **Goal:** ${goal}`,
    '- **Premise risks to falsify before editing:**',
    '  - Hidden coupling with existing schemas, hooks, or CLI flags.',
    '  - Overlapping write ownership between parallel slices.',
    '- **Non-goals:**',
    nonGoals,
    '',
    '## 2. Caller-First 2-Shape Boundary Candidates & Deletion Test',
    '- **Candidate A (Deep Module):** Single cohesive pipeline boundary with deterministic validation and thin CLI adapter.',
    '- **Candidate B (Ad-hoc Scripts):** Separate disconnected helper scripts per subcommand (rejected: duplicates graph and scope logic).',
    '- **Deletion test:** Remove redundant shims, duplicate state, and prose that can be enforced mechanically in T0.',
    '',
    '## 3. Selected Deep-Module Boundary & Invariants',
    '- **Selected boundary:** Candidate A — schema-validated slice plan compiled directly into `.stackpowers/task-graph.json`.',
    '- **Invariants:**',
    invariants,
    '- **Acceptance traceability:**',
    acList,
    '',
  ].join('\n');
}

export function initPlan({
  repoDir = process.cwd(),
  contractPath = null,
  outPath = null,
  designOutPath = null,
  dryRun = false,
} = {}) {
  const absRepo = path.resolve(repoDir || process.cwd());
  if (!fs.existsSync(absRepo) || !fs.statSync(absRepo).isDirectory()) {
    return {
      ok: false,
      exitCode: 2,
      error: `Repository directory does not exist: ${repoDir}`,
    };
  }

  const loaded = resolveContractForPlan({ repoDir: absRepo, contractPath });
  if (!loaded.ok) {
    return {
      ok: false,
      exitCode: loaded.exitCode,
      error: loaded.error,
    };
  }

  const contract = loaded.contract;
  const contractId = isNonEmptyString(contract?.id) ? contract.id.trim() : 'unassigned-contract';
  const intent = isNonEmptyString(contract?.intent)
    ? contract.intent.trim()
    : 'Define immutable user outcome and acceptance criteria in .stackpowers/contract.json.';
  const goal = isNonEmptyString(contract?.goal) ? contract.goal.trim() : intent;
  const acceptance = Array.isArray(contract?.acceptance) && contract.acceptance.length > 0
    ? contract.acceptance.filter(isNonEmptyString).map((a) => a.trim())
    : ['Verify slice behavior against automated test driver'];

  const planAbs = resolveOutTarget(outPath, absRepo, DEFAULT_PLAN_REL);
  const designAbs = resolveOutTarget(designOutPath, absRepo, DEFAULT_DESIGN_REL);
  const designRel = toRepoRelativePosix(designAbs, absRepo);
  const planId = slugifyId(`plan-${contractId}`, 'plan-slice');

  if (!dryRun) {
    if (contract && isReadOnlyContract(contract)) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E15_READ_ONLY_CONTRACT',
        error: `E15_READ_ONLY_CONTRACT: sp plan init refuses to write under a Read-Only contract (${contractId})`,
      };
    }
    for (const target of [planAbs, designAbs]) {
      const guard = guardCliWritePath(target, {
        repoDir: absRepo,
        contractPath: loaded.contractPath,
        toolName: 'sp plan init',
      });
      if (!guard.ok) return guard;
    }
  }

  const allowedPaths = deriveAllowedPaths(contract);
  const plan = {
    schema_version: PLAN_SCHEMA_VERSION,
    plan_id: planId,
    contract_id: contractId,
    intent,
    design_path: designRel,
    created_at: new Date().toISOString(),
    slices: [
      {
        id: 'slice-1',
        title: goal,
        goal,
        depends_on: [],
        allowed_paths: allowedPaths,
        red_test: deriveDefaultRedTest(allowedPaths, absRepo),
        verify_driver: deriveVerifyDriver(contract),
        acceptance_refs: acceptance.map((_, idx) => idx),
        owner_role: 'worker-owner',
        notes: 'Split into disjoint vertical slices before compiling with sp plan to-graph.',
      },
    ],
  };

  const designMarkdown = buildDesignMarkdown({ contract, contractId, intent, goal, acceptance });

  if (dryRun) {
    return {
      ok: true,
      exitCode: 0,
      dry_run: true,
      contract_bound: Boolean(contract),
      contract_id: contractId,
      would_write: [planAbs, designAbs],
      plan_path: planAbs,
      design_path: designAbs,
      plan,
      design_markdown: designMarkdown,
    };
  }

  fs.mkdirSync(path.dirname(planAbs), { recursive: true });
  fs.mkdirSync(path.dirname(designAbs), { recursive: true });
  fs.writeFileSync(planAbs, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
  fs.writeFileSync(designAbs, designMarkdown, 'utf8');

  return {
    ok: true,
    exitCode: 0,
    dry_run: false,
    contract_bound: Boolean(contract),
    contract_id: contractId,
    plan_path: planAbs,
    design_path: designAbs,
    plan,
  };
}
