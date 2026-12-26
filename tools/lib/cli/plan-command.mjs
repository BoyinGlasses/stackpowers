import { initPlan, validatePlan, compilePlanToGraph } from '../plan/index.mjs';
import { emit, requireNonEmptyFlag, resolveOptionalRepoDir } from './helpers.mjs';

const PLAN_USAGE_LINES = [
  'Usage:',
  '  sp plan init [--repo <dir>] [--contract <path>] [--out <path>] [--design <path>] [--dry-run] [--json]',
  '  sp plan validate [--repo <dir>] [--plan <path>] [--contract <path>] [--json]',
  '  sp plan to-graph [--repo <dir>] [--plan <path>] [--contract <path>] [--out <path>] [--trunk <branch>] [--dry-run] [--json]',
  '',
  'Exit codes: 0 = PASS / OK, 1 = FAIL (validation failed), 2 = BLOCKED / invalid CLI usage',
  '',
  'Examples:',
  '  sp plan init --repo . --dry-run --json',
  '  sp plan validate --plan .stackpowers/plan.json --contract .stackpowers/contract.json --json',
  '  sp plan to-graph --plan .stackpowers/plan.json --out .stackpowers/task-graph.json --json',
];

function emitPlanHelp(jsonMode) {
  emit(
    {
      ok: true,
      command: 'plan',
      usage: PLAN_USAGE_LINES.join('\n'),
      exit_codes: { 0: 'PASS', 1: 'FAIL', 2: 'BLOCKED_OR_USAGE' },
      examples: PLAN_USAGE_LINES.slice(-3).map((l) => l.trim()),
    },
    jsonMode,
    PLAN_USAGE_LINES,
  );
  return 0;
}

export async function handlePlanCommand({ cmd, sub, flags = {}, jsonMode = false, dryRun = false }) {
  if (cmd !== 'plan') return undefined;

  if (flags.help) {
    return emitPlanHelp(jsonMode);
  }

  const validSubs = new Set(['init', 'validate', 'to-graph']);
  if (!sub || !validSubs.has(sub)) {
    const hint = 'sp plan init --repo . --dry-run --json';
    emit(
      {
        ok: false,
        command: 'plan',
        error: `plan requires subcommand init|validate|to-graph (got "${sub || '(none)'}")`,
        hint,
      },
      jsonMode,
      ['Error: plan requires subcommand init|validate|to-graph', `Hint: ${hint}`],
    );
    return 2;
  }

  const repoDir = resolveOptionalRepoDir(flags, jsonMode, `plan ${sub}`) || process.cwd();
  const contractPath = requireNonEmptyFlag(flags, 'contract', jsonMode, `plan ${sub}`);

  if (sub === 'init') {
    const outPath = requireNonEmptyFlag(flags, 'out', jsonMode, 'plan init');
    const designOutPath =
      requireNonEmptyFlag(flags, 'design', jsonMode, 'plan init') ||
      requireNonEmptyFlag(flags, 'design-out', jsonMode, 'plan init');

    const res = initPlan({
      repoDir,
      contractPath,
      outPath,
      designOutPath,
      dryRun,
    });
    emit(res, jsonMode, [
      res.ok
        ? `plan init: contract=${res.contract_id} plan=${res.plan_path} design=${res.design_path}${res.dry_run ? ' (dry-run)' : ''}`
        : `plan init: ERROR ${res.error}`,
    ]);
    return res.exitCode;
  }

  if (sub === 'validate') {
    const planPath = requireNonEmptyFlag(flags, 'plan', jsonMode, 'plan validate');
    const res = validatePlan({
      repoDir,
      planPath,
      contractPath,
    });
    const waveSummary = (res.waves || []).map((w, idx) => `w${idx}=[${w.join(',')}]`).join(' ');
    emit(res, jsonMode, [
      `plan validate: valid=${res.valid} slices=${res.slice_count} errors=${res.errors.length} warnings=${res.warnings.length}${waveSummary ? ` waves=${waveSummary}` : ''}`,
      ...(res.errors || []).map((e) => `  ERROR [${e.code}]: ${e.message}`),
      ...(res.warnings || []).map((w) => `  WARN [${w.code}]: ${w.message}`),
    ]);
    return res.exitCode;
  }

  if (sub === 'to-graph') {
    const planPath = requireNonEmptyFlag(flags, 'plan', jsonMode, 'plan to-graph');
    const outPath = requireNonEmptyFlag(flags, 'out', jsonMode, 'plan to-graph');
    const integrationBranch =
      requireNonEmptyFlag(flags, 'trunk', jsonMode, 'plan to-graph') ||
      requireNonEmptyFlag(flags, 'integration-branch', jsonMode, 'plan to-graph') ||
      'main';

    const res = compilePlanToGraph({
      repoDir,
      planPath,
      contractPath,
      outPath,
      integrationBranch,
      dryRun,
    });
    emit(res, jsonMode, [
      res.ok
        ? `plan to-graph: graph=${res.graph_id} nodes=${res.node_count} waves=${res.waves.length} target=${res.dry_run ? res.would_write : res.out_path}${res.dry_run ? ' (dry-run)' : ''}`
        : `plan to-graph: FAILED ${res.error}`,
      ...(!res.ok ? (res.errors || []).map((e) => `  ERROR [${e.code}]: ${e.message}`) : []),
    ]);
    return res.exitCode;
  }

  return 2;
}
