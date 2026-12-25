#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateBundle } from '../tools/lib/manifest-validator.mjs';
import { routePreflight } from '../tools/lib/trigger-lint.mjs';
import { checkFreshness, createReceipt, validateReceipt } from '../tools/lib/evidence.mjs';
import { evaluateGate, evaluateGateReceipts, loadReceiptSet } from '../tools/lib/gate.mjs';
import { reviewScope } from '../tools/lib/scope-diff.mjs';
import { checkVerifierDrift, runSurfaces, runVerifier } from '../tools/lib/verifier-runner.mjs';
import { runFaultProbe } from '../tools/lib/fault-probe.mjs';
import { checkStatechartPreservation } from '../tools/lib/statechart-check.mjs';
import { runGardenAudit } from '../tools/lib/garden.mjs';
import { loadCheckpoint, reconcileCheckpoint, saveCheckpoint } from '../tools/lib/checkpoint.mjs';
import { compileBrief, packContextAnchor, recallContext, recallGitHistory } from '../tools/lib/context-compiler.mjs';
import { closeContract, initContract, loadContract, reviseContract } from '../tools/lib/contract-init.mjs';
import { hasValidIntentBinding } from '../tools/lib/contract-identity.mjs';
import { vetPerfBenchmark } from '../tools/lib/perf-vet.mjs';
import { generateBudgetReport, routeBudget } from '../tools/lib/budget.mjs';
import {
  computeReadyQueue,
  detectWaitVsStall,
  getGraphStatus,
  holdGraph,
  invalidateDownstream,
  listTasks,
  reconcileGraph,
  transitionTask,
  validateTaskGraph,
} from '../tools/lib/task-graph.mjs';
import { generateKetchupBrief } from '../tools/lib/ketchup.mjs';
import { runProseAblation } from '../tools/lib/prose-ablation.mjs';
import { buildPrPacket, evaluateCiGate } from '../tools/lib/pr-packet.mjs';
import { summarizeTrace } from '../tools/lib/trace-ledger.mjs';
import {
  babysitPR,
  checkIntegration,
  postMergeAudit,
  shipStack,
} from '../tools/lib/integration.mjs';
import {
  cancelSwarmTask,
  execSwarmTask,
  exploreSwarm,
  getSwarmStatus,
  mergeSwarm,
  prepareSwarm,
  recoverSwarmTask,
  runSwarm,
  runSwarmDoctor,
  steerSwarmTask,
} from '../tools/lib/swarm-runner.mjs';
import { configureSwarmProfile } from '../tools/lib/dispatch.mjs';
import { MCP_TOOLS, runDoctor, runInitRepo, startMcpServer } from '../tools/lib/mcp-server.mjs';
import { installGitHooks } from '../tools/lib/git-hooks.mjs';
import { scaffoldStarterDrivers } from '../tools/lib/init-detect.mjs';
import { checkStackpowersMigration } from '../tools/lib/migrate.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const FUTURE_COMMANDS = new Set([]);
const BOOLEAN_FLAGS = new Set([
  'json',
  'strict',
  'escalate',
  'clear-invalidation',
  'help',
  'dry-run',
  'all',
  'unauthorized-probe',
  'diff-only',
  'git',
  'release',
  'save',
  'smart-rebase',
  'require-replay',
  'no-pilot',
  'trust-repo-profile',
  'reset',
  'live',
  'no-cleanup',
  'board',
  'no-cancel',
  'list-tools',
  'version',
  'git-hooks',
  'force',
  'detect',
  'check',
  'save-readonly',
  'archive',
]);

const REPEATABLE_FLAGS = new Set(['allow-paths', 'denied-paths']);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  const setFlag = (key, val) => {
    if (REPEATABLE_FLAGS.has(key) && typeof val === 'string') {
      if (Array.isArray(flags[key])) flags[key].push(val);
      else if (typeof flags[key] === 'string') flags[key] = [flags[key], val];
      else flags[key] = val;
    } else {
      flags[key] = val;
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        const key = token.slice(2, eqIdx);
        const value = token.slice(eqIdx + 1);
        // --json=false / --dry-run=0 switch a boolean flag off; unknown values stay strings.
        const bool = BOOLEAN_FLAGS.has(key) ? parseBooleanFlag(value) : null;
        setFlag(key, bool === null ? value : bool);
      } else {
        const key = token.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith('--')) {
            setFlag(key, next);
            i++;
          } else {
            flags[key] = true;
          }
        }
      }
    } else if (token === '-h') {
      flags.help = true;
    } else if (token === '-v') {
      flags.version = true;
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function readJsonFile(filePath, baseDir = null) {
  let abs = path.resolve(filePath);
  if (!fs.existsSync(abs) && baseDir && !path.isAbsolute(filePath)) {
    const alt = path.resolve(baseDir, filePath);
    if (fs.existsSync(alt)) abs = alt;
  }
  if (!fs.existsSync(abs)) {
    throw new Error(`File not found: ${filePath}`);
  }
  return JSON.parse(fs.readFileSync(abs, 'utf8'));
}

// Relative state paths prefer --repo (then cwd) so `--repo X --receipt .stackpowers/r.json` reads X's receipt.
function resolveRepoRelativePath(rawPath, repoDir) {
  const fromCwd = path.resolve(rawPath);
  if (path.isAbsolute(rawPath) || !repoDir) return fromCwd;
  const fromRepo = path.resolve(repoDir, rawPath);
  return fs.existsSync(fromRepo) || !fs.existsSync(fromCwd) ? fromRepo : fromCwd;
}

// Nested argument helpers already emitted the command-specific error before unwinding.
class ReportedUsageError extends Error {}

function resolveOptionalRepoDir(flags, jsonMode, cmdName) {
  if (flags.repo === undefined) return null;
  if (typeof flags.repo !== 'string' || !flags.repo.trim()) {
    emit({ ok: false, error: `${cmdName} --repo requires a valid directory path` }, jsonMode, [
      `Error: --repo requires a valid directory path`,
    ]);
    throw new ReportedUsageError();
  }
  const resolved = path.resolve(flags.repo);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    emit(
      { ok: false, error: `Repository directory does not exist: ${flags.repo}`, repo: resolved },
      jsonMode,
      [`Error: Repository directory does not exist: ${flags.repo}`],
    );
    throw new ReportedUsageError();
  }
  return resolved;
}

function requireNonEmptyFlag(flags, name, jsonMode, cmdName) {
  if (flags[name] === undefined) return null;
  if (typeof flags[name] !== 'string' || !flags[name].trim()) {
    emit({ ok: false, error: `${cmdName} --${name} requires a non-empty value` }, jsonMode, [
      `Error: --${name} requires a non-empty value`,
    ]);
    throw new ReportedUsageError();
  }
  return flags[name].trim();
}

function parseIntFlag(flags, name, jsonMode, cmdName, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = requireNonEmptyFlag(flags, name, jsonMode, cmdName);
  if (raw === null) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    emit(
      { ok: false, error: `${cmdName} --${name} must be an integer between ${min} and ${max} (got "${raw}")` },
      jsonMode,
      [`Error: --${name} must be an integer between ${min} and ${max} (got "${raw}")`],
    );
    throw new ReportedUsageError();
  }
  return n;
}

function parseBooleanFlag(value, defaultValue = false) {
  if (value === undefined) return defaultValue;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const norm = value.trim().toLowerCase();
    if (norm === 'true' || norm === '1' || norm === 'yes') return true;
    if (norm === 'false' || norm === '0' || norm === 'no') return false;
    return null;
  }
  return Boolean(value);
}

const COMMAND_EXAMPLES = {
  init: [
    'node bin/sp.mjs init --repo . --json',
    'node bin/sp.mjs init --repo /path/to/external-repo --dry-run --json',
  ],
  doctor: [
    'node bin/sp.mjs doctor --repo . --json',
    'node bin/sp.mjs doctor --json',
  ],
  mcp: [
    'node bin/sp.mjs mcp --repo .',
    'node bin/sp.mjs mcp --list-tools --json',
  ],
  validate: [
    'node bin/sp.mjs validate --strict --json',
    'node bin/sp.mjs validate --root ./dist/unified --strict --json',
  ],
  'route-preflight': [
    'node bin/sp.mjs route-preflight --prompt "Fix CSV quote escaping bug" --repo . --json',
    'node bin/sp.mjs route-preflight --prompt "Explain how gate.mjs works" --json',
  ],
  evidence: [
    'sp evidence validate --receipt .stackpowers/receipt.json --json',
    'sp evidence check-freshness --receipt .stackpowers/receipt.json --contract .stackpowers/contract.json --repo . --json',
  ],
  gate: [
    'sp gate evaluate --contract .stackpowers/contract.json --receipt .stackpowers/receipt.json --repo . --json',
    'sp gate evaluate --contract .stackpowers/contract.json --receipt .stackpowers/receipt.json --diff-base HEAD~1 --json',
  ],
  scope: [
    'sp scope review --contract .stackpowers/contract.json --repo . --json',
    'sp scope review --contract .stackpowers/contract.json --base HEAD~1 --head HEAD --repo . --json',
  ],
  verify: [
    'sp verify run --driver verify/run.mjs --negative-control verify/bad.mjs --out .stackpowers/receipt.json --json',
    'sp verify fault-probe --driver verify/test_app.py --runtime python --mode base-red --repo . --json',
    'sp verify check-drift --feature-map .stackpowers/feature-map.json --repo . --json',
    'sp verify statechart-check --model verify/model.json --mermaid docs/state.mmd --json',
  ],
  checkpoint: [
    'sp checkpoint save --contract .stackpowers/contract.json --repo . --json',
    'sp checkpoint save --contract .stackpowers/contract.json --dry-run --json',
    'sp checkpoint reconcile --repo . --strict --json',
  ],
  context: [
    'sp context compile --task task-1 --repo . --json',
    'sp context recall --git --symbol evaluateGate --repo . --json',
    'sp context pack --repo . --max-tokens 500 --json',
  ],
  'pr-packet': [
    'sp pr-packet --contract .stackpowers/contract.json --receipts .stackpowers/runs --repo . --json',
  ],
  'ci-gate': [
    'sp ci-gate --pr-head HEAD --contract .stackpowers/contract.json --receipts .stackpowers/runs --repo . --json',
  ],
  trace: [
    'sp trace summary --repo . --json',
  ],
  budget: [
    'sp budget route --step-type tool --risk low --json',
    'sp budget report --metrics .stackpowers/metrics.json --json',
  ],
  task: [
    'sp task ready --graph .stackpowers/task-graph.json --json',
    'sp task transition --graph .stackpowers/task-graph.json --id t1 --to RUNNING --owner w1 --dry-run --json',
  ],
  graph: [
    'sp graph status --graph .stackpowers/task-graph.json --json',
    'sp graph hold --graph .stackpowers/task-graph.json --reason "Andon freeze" --json',
  ],
  integration: [
    'sp integration check --repo . --trunk main --endpoint merge-ready --json',
    'sp integration check --repo . --pr 42 --trunk main --json',
  ],
  eval: [
    'sp eval run --tier all --json',
    'sp eval baseline --json',
    'sp eval ablate-prose --json',
    'sp eval ablate-prose --strict --json',
  ],
  garden: [
    'sp garden audit --repo . --json',
    'sp garden audit --repo . --diff-only --json',
  ],
  contract: [
    'sp contract init --prompt "Fix CSV escaping bug" --repo . --json',
    'sp contract init --prompt "Add search endpoint" --route feature --allow-paths src/,tests/ --driver "node --test" --dry-run --json',
    'sp contract init --prompt "Review auth flow" --save-readonly --repo . --json',
    'sp contract revise --repo . --allowed-paths src/,tests/ --approved-by alice --reason "Add tests dir" --dry-run --json',
    'sp contract close --repo . --reason "Verified and merged" --archive --json',
  ],
  perf: [
    'sp perf vet --report .stackpowers/perf-report.json --json',
  ],
  ketchup: [
    'sp ketchup --repo . --json',
  ],
  migrate: [
    'sp migrate --check --repo . --json',
  ],
  swarm: [
    'sp swarm doctor --repo . --json',
    'sp swarm configure --worker opencode:provider/model#high --explorer opencode:provider/model#medium --reviewer codex:gpt-5.4#max --scope user --json',
    'sp swarm explore --prompt "Map auth flow and existing tests" --paths src/,tests/ --explorer opencode:provider/model#medium --repo . --json',
    'sp swarm prepare --graph .stackpowers/task-graph.json --worker claude:sonnet#medium --repo . --json',
    'sp swarm exec --graph .stackpowers/task-graph.json --task slice-1 --role worker-owner --worker claude:sonnet --repo . --json',
    'sp swarm run --graph .stackpowers/task-graph.json --worker opencode:deepseek/r1#high --reviewer codex:gpt-5.4#max --max-concurrency 3 --stagger-ms 1000 --repo . --json',
    'sp swarm status --graph .stackpowers/task-graph.json --board --repo .',
    'sp swarm steer --task slice-1 --note "Export createStore instead of Store class" --repo . --json',
    'sp swarm cancel --task slice-1 --reason "Stalled worker" --repo . --json',
    'sp swarm recover --task slice-1 --repo . --dry-run --json',
    'sp swarm merge --graph .stackpowers/task-graph.json --repo . --dry-run --json',
  ],
};

function emitCommandHelp(cmd, jsonMode) {
  const synopsisLines = usageText()
    .split('\n')
    .filter((l) => l.startsWith('Usage:') || l.includes(`  ${cmd} `) || l.startsWith(`  ${cmd}`));
  const examples = COMMAND_EXAMPLES[cmd] || [`node bin/sp.mjs ${cmd} --json`];
  const exitCodes = '0 = PASS / OK, 1 = FAIL (gate or validation failed), 2 = BLOCKED / invalid CLI usage';
  const lines = [
    ...synopsisLines,
    '',
    `Exit codes: ${exitCodes}`,
    '',
    'Examples:',
    ...examples.map((ex) => `  ${ex}`),
  ];
  emit(
    {
      ok: true,
      command: cmd,
      usage: lines.join('\n'),
      exit_codes: { 0: 'PASS', 1: 'FAIL', 2: 'BLOCKED_OR_USAGE' },
      examples,
    },
    jsonMode,
    lines,
  );
  return 0;
}

function emit(result, jsonMode, humanLines = []) {
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const line of humanLines) {
      process.stdout.write(`${line}\n`);
    }
  }
}

function usageText() {
  return [
    'Usage: node bin/sp.mjs <command> [subcommand] [--json] [options]',
    '       node bin/sp.mjs --version | -v [--json]',
    '',
    'Implemented commands:',
    '  init [--repo <dir>] [--detect] [--git-hooks] [--force] [--dry-run] [--json]',
    '  migrate --check [--repo <dir>] [--json]',
    '  doctor [--repo <dir>] [--json]',
    '  mcp [--repo <dir>] [--list-tools] [--json]',
    '  validate [--root <dir>] [--strict] [--json]',
    '  route-preflight --prompt <text> [--repo <dir>] [--root <dir>] [--host <name>] [--json]',
    '  contract init --prompt <text> [--repo <dir>] [--id <id>] [--owner <name>] [--host <name>] [--out <path>] [--route <route>] [--endpoint <ep>] [--allow-paths <csv>] [--denied-paths <csv>] [--driver <cmd>] [--rigor <level>] [--save-readonly] [--dry-run] [--json]',
    '  contract revise --approved-by <actor> [--repo <dir>] [--contract <path>] [--goal <text>] [--endpoint <ep>] [--allow-write <bool>] [--allow-merge <bool>] [--allow-deploy <bool>] [--allowed-paths <csv>] [--denied-paths <csv>] [--reason <text>] [--dry-run] [--json]',
    '  contract close [--repo <dir>] [--contract <path>] [--receipt <path>] [--reason <text>] [--archive] [--force] [--dry-run] [--json]',
    '  evidence create --contract-id <id> --verifier-id <id> --scenario <name> --command <cmd> --exit-status <n> --expected <text> --observed <text> --verdict <PASS|FAIL|INCONCLUSIVE|BLOCKED> --actor <name> [--contract <path>] [--contract-revision <n>] [--artifact-kind <kind>] [--artifact-identity <id>] [--verifier-revision <rev>] [--verifier-path <p>] [--properties <csv>] [--environment <text>] [--artifacts <csv>] [--repo <dir>] [--base-dir <dir>] [--out <path>] [--dry-run] [--json]',
    '  evidence validate --receipt <path> [--base-dir <dir>] [--json]',
    '  evidence check-freshness --receipt <path> [--contract <path>] [--repo <dir>] [--base-dir <dir>] [--head <sha>] [--verifier-path <p>] [--verifier-rev <rev>] [--json]',
    '  gate evaluate --contract <path> (--receipt <path> | --receipts <dir|a,b>) [--repo <dir>] [--head <sha>] [--diff <path>] [--diff-base <ref>] [--history <path>] [--verifier-path <p>] [--verifier-rev <rev>] [--approved-by <actor>] [--base-dir <dir>] [--json]',
    '  scope review --contract <path> [--base <ref>] [--head <ref>] [--repo <dir>] [--diff <path>] [--json]',
    '  verify run [--driver <path>] [--runtime <node|python|go|cargo|pwsh|sh|exec>] [--doctor <path>] [--cleanup <path>] [--negative-control <path>] [--contract <path>] [--feature-map <path>] [--repo <dir>] [--out <path>] [--surface <id|all>] [--run <id>] [--actor <name>] [--scenario <name>] [--dry-run] [--json]',
    '  verify fault-probe --driver <path> [--runtime <rt>] [--mode <auto|base-red|negative-control|hunk-revert>] [--route <route>] [--base <ref>] [--negative-control <path>] [--unauthorized-probe] [--contract <path>] [--repo <dir>] [--json]',
    '  verify check-drift --feature-map <path> [--receipt <path>] [--since <sha>] [--repo <dir>] [--json]',
    '  verify statechart-check --model <path> [--mermaid <path>] [--emit-mermaid <path>] [--replay-driver <path>] [--require-replay] [--repo <dir>] [--dry-run] [--json]',
    '  checkpoint save [--file <path>] [--in <path>] [--contract <path>] [--repo <dir>] [--md <path>] [--owner <name>] [--branch <name>] [--stage <stage>] [--next-step <text>] [--dry-run] [--json]',
    '  checkpoint load [--file <path>] [--repo <dir>] [--json]',
    '  checkpoint reconcile [--file <path>] [--repo <dir>] [--contract <path>] [--base-dir <dir>] [--strict] [--json]',
    '  context compile --task <id> [--checkpoint <path>] [--contract <path>] [--graph <path>] [--ledger <path>] [--repo <dir>] [--max-bytes <n>] [--max-tokens <n>] [--out <path>] [--dry-run] [--json]',
    '  context recall [--checkpoint <path>] [--contract <path>] [--repo <dir>] [--query <text>] [--section <name>] [--max-bytes <n>] [--git] [--symbol <fn>] [--path <file>] [--max-commits <n>] [--json]',
    '  context pack [--repo <dir>] [--contract <path>] [--checkpoint <path>] [--receipt <path>] [--history <path>] [--max-tokens <n>] [--json]',
    '  pr-packet --contract <path> (--receipt <path> | --receipts <dir|a,b>) [--repo <dir>] [--pr-head <sha>] [--diff-base <ref>] [--base-dir <dir>] [--out <path>] [--json]',
    '  ci-gate --pr-head <sha> --contract <path> --receipts <dir|a,b> [--repo <dir>] [--diff-base <ref>] [--base-dir <dir>] [--json]',
    '  trace summary [--repo <dir>] [--run <id>] [--json]',
    '  budget route --step-type <tool|semantic> [--risk <low|med|high>] [--host <name>] [--metrics <path>] [--receipt <path>] [--contract <path>] [--repo <dir>] [--head <sha>] [--verifier-path <p>] [--verifier-rev <rev>] [--base-dir <dir>] [--escalate] [--json]',
    '  budget report [--metrics <path>] [--ledger <path>] [--repo <dir>] [--json]',
    '  task validate --graph <path> [--repo <dir>] [--json]',
    '  task ready --graph <path> [--base <ref>] [--repo <dir>] [--json]',
    '  task list [--graph <path>] [--repo <dir>] [--json]',
    '  task transition --graph <path> --id <id> --to <state> [--owner <name>] [--branch <name>] [--worktree <path>] [--evidence <path>] [--receipt <path>] [--contract <path>] [--ci <path>] [--trunk <ref>] [--base <ref>] [--repo <dir>] [--base-dir <dir>] [--reason <text>] [--clear-invalidation] [--dry-run] [--json]',
    '  task check-stall --graph <path> [--stale-ms <n>] [--ci <path>] [--now <iso>] [--json]',
    '  graph validate --graph <path> [--repo <dir>] [--json]',
    '  graph ready --graph <path> [--base <ref>] [--repo <dir>] [--json]',
    '  graph status [--graph <path>] [--repo <dir>] [--stale-ms <n>] [--ci <path>] [--now <iso>] [--json]',
    '  graph invalidate --graph <path> --id <id> [--reason <text>] [--dry-run] [--json]',
    '  graph hold --graph <path> [--reason <text>] [--release] [--actor <name>] [--repo <dir>] [--dry-run] [--json]',
    '  graph reconcile --graph <path> [--repo <dir>] [--base-dir <dir>] [--dry-run] [--json]',
    '  integration check --repo <dir> [--pr <num|url>] [--pr-head <sha>] [--gh-bin <path>] [--trunk <ref>] [--smart-rebase] [--rebase-count <n>] [--endpoint <ep>] [--authority <auth>] [--ci <path>] [--contract <path>] [--receipt <path>] [--verifier-path <p>] [--verifier-rev <rev>] [--base-dir <dir>] [--json]',
    '  integration babysit --repo <dir> [--pr <num|url>] [--pr-head <sha>] [--gh-bin <path>] [--trunk <ref>] [--smart-rebase] [--rebase-count <n>] [--endpoint <ep>] [--authority <auth>] [--ci <path>] [--contract <path>] [--receipt <path>] [--verifier-path <p>] [--verifier-rev <rev>] [--base-dir <dir>] [--json]',
    '  integration ship-stack --graph <path> [--repo <dir>] [--trunk <ref>] [--endpoint <ep>] [--authority <auth>] [--ci <path>] [--base-dir <dir>] [--dry-run] [--json]',
    '  integration audit --repo <dir> [--trunk <ref>] [--merge-sha <sha>] [--contract <path>] [--receipt <path>] [--base-dir <dir>] [--json]',
    '  ketchup [--repo <dir>] [--contract <path>] [--checkpoint <path>] [--graph <path>] [--receipt <path>] [--out <path>] [--dry-run] [--json]',
    '  eval run [--tier <all|structural|M0..M6>] [--filter <id>] [--root <dir>] [--out <path>] [--dry-run] [--json]',
    '  eval list [--tier <all|structural|M0..M6>] [--filter <id>] [--root <dir>] [--json]',
    '  eval baseline [--root <dir>] [--in <path>] [--out <path>] [--dry-run] [--json]',
    '  eval ablate-prose [--root <dir>] [--out <path>] [--strict] [--dry-run] [--json]',
    '  garden audit [--repo <dir>] [--diff-only] [--since <ref>] [--out <path>] [--save] [--dry-run] [--json]',
    '  perf vet --report <path> [--json]',
    '  swarm doctor [--worker <harness[:model][#effort][@agent]>] [--reviewer <spec>] [--explorer <spec>] [--profile <path>] [--trust-repo-profile] [--live] [--repo <dir>] [--json]',
    '  swarm configure [--worker <spec>] [--reviewer <spec>] [--explorer <spec>] [--max-concurrency <n>] [--scope <user|repo>] [--repo <dir>] [--dry-run] [--json]',
    '  swarm explore --prompt <text> [--paths <csv>] [--explorer <spec>] [--max-bytes <n>] [--out <path>] [--profile <path>] [--trust-repo-profile] [--worktree-root <dir>] [--repo <dir>] [--dry-run] [--json]',
    '  swarm prepare [--graph <path>] [--base <ref>] [--worker <spec>] [--reviewer <spec>] [--profile <path>] [--trust-repo-profile] [--max-concurrency <n>] [--no-pilot] [--worktree-root <dir>] [--reset] [--repo <dir>] [--dry-run] [--json]',
    '  swarm exec --task <id> [--role <worker-owner|reviewer>] [--tier <T1..T4>] [--base <ref>] [--worker <spec>] [--reviewer <spec>] [--graph <path>] [--profile <path>] [--trust-repo-profile] [--worktree-root <dir>] [--reset] [--repo <dir>] [--dry-run] [--json]',
    '  swarm run [--graph <path>] [--base <ref>] [--worker <spec>] [--reviewer <spec>] [--profile <path>] [--trust-repo-profile] [--max-concurrency <n>] [--stagger-ms <n>] [--backoff-ms <n>] [--no-pilot] [--max-rounds <n>] [--worktree-root <dir>] [--repo <dir>] [--dry-run] [--json]',
    '  swarm status [--graph <path>] [--limit <n>] [--board] [--repo <dir>] [--json]',
    '  swarm cancel --task <id> [--dispatch-id <id>] [--reason <text>] [--graph <path>] [--repo <dir>] [--dry-run] [--json]',
    '  swarm recover --task <id> [--role <auto|worker-owner|reviewer>] [--reason <text>] [--graph <path>] [--repo <dir>] [--dry-run] [--json]',
    '  swarm steer --task <id> --note <text> [--no-cancel] [--graph <path>] [--repo <dir>] [--dry-run] [--json]',
    '  swarm merge [--graph <path>] [--target <branch>] [--authority <ep>] [--ci <path>] [--profile <path>] [--trust-repo-profile] [--no-cleanup] [--repo <dir>] [--dry-run] [--json]',
  ].join('\n');
}

function inferGitRepoFromStateFile(explicitRepoDir, stateFilePath, hasExplicitFileFlag = false) {
  if (explicitRepoDir) return explicitRepoDir;
  if (stateFilePath) {
    const fileDir = path.dirname(path.resolve(stateFilePath));
    const rootCandidate = path.basename(fileDir) === '.stackpowers' ? path.dirname(fileDir) : fileDir;
    if (fs.existsSync(path.join(rootCandidate, '.git'))) {
      return rootCandidate;
    }
  }
  if (!hasExplicitFileFlag && fs.existsSync(path.join(process.cwd(), '.git'))) {
    return path.resolve(process.cwd());
  }
  return null;
}

function resolveGraphArgAndLoad(flags, repoDir, jsonMode, cmdLabel) {
  const graphArg = requireNonEmptyFlag(flags, 'graph', jsonMode, cmdLabel);
  const candidate = graphArg
    ? (path.isAbsolute(graphArg)
        ? graphArg
        : fs.existsSync(path.resolve(graphArg))
          ? path.resolve(graphArg)
          : repoDir
            ? path.resolve(repoDir, graphArg)
            : path.resolve(graphArg))
    : path.join(repoDir || process.cwd(), '.stackpowers', 'task-graph.json');

  if (!fs.existsSync(candidate)) {
    const msg = graphArg
      ? `Task graph file not found: ${graphArg}`
      : `Task graph file not found: ${candidate} (pass --graph <path>)`;
    emit({ ok: false, error: msg, graph_file: candidate }, jsonMode, [`Error: ${msg}`]);
    throw new ReportedUsageError();
  }
  const graph = readJsonFile(candidate, repoDir);
  return { graph, graphPath: candidate };
}

const CONTRACT_ENDPOINTS = ['explain', 'plan', 'review', 'implement-and-verify', 'accepted', 'merge-ready', 'merged', 'deployed'];
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// Explicit, approved revision of an existing contract. id, intent and base_sha never change; revision always advances.
function reviseContractCommand(flags, jsonMode, dryRun) {
  const name = 'contract revise';
  const fail = (error) => {
    emit({ ok: false, exitCode: 2, error }, jsonMode, [`Error: ${error}`]);
    return 2;
  };
  const repoDir = resolveOptionalRepoDir(flags, jsonMode, name) || process.cwd();
  const rawPath = requireNonEmptyFlag(flags, 'contract', jsonMode, name) || path.join(repoDir, '.stackpowers', 'contract.json');
  let contractPath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(repoDir, rawPath);
  if (!fs.existsSync(contractPath) && !path.isAbsolute(rawPath)) {
    const fromCwd = path.resolve(rawPath);
    if (fs.existsSync(fromCwd)) contractPath = fromCwd;
  }
  const approvedBy =
    requireNonEmptyFlag(flags, 'approved-by', jsonMode, name) || requireNonEmptyFlag(flags, 'approve-by', jsonMode, name);
  if (!approvedBy) return fail('contract revise requires --approved-by <actor> (alias --approve-by)');
  if (!fs.existsSync(contractPath)) return fail(`Contract not found: ${contractPath}`);
  let existing;
  try {
    existing = loadContract(contractPath);
  } catch (err) {
    return fail(`Unreadable contract: ${err.message}`);
  }

  const updates = {};
  const changed = [];
  const goal = requireNonEmptyFlag(flags, 'goal', jsonMode, name);
  if (goal !== null) {
    updates.goal = goal;
    changed.push('goal');
  }
  const endpoint = requireNonEmptyFlag(flags, 'endpoint', jsonMode, name);
  if (endpoint !== null) {
    if (!CONTRACT_ENDPOINTS.includes(endpoint)) return fail(`--endpoint must be one of ${CONTRACT_ENDPOINTS.join('|')}`);
    updates.endpoint = endpoint;
    changed.push('endpoint');
  }

  const authorityPatch = {};
  for (const key of ['write', 'merge', 'deploy']) {
    if (flags[`allow-${key}`] === undefined) continue;
    const value = parseBooleanFlag(flags[`allow-${key}`]);
    if (value === null) return fail(`--allow-${key} must be true or false`);
    authorityPatch[`allow_${key}`] = value;
  }
  if (Object.keys(authorityPatch).length > 0) {
    if (!isPlainObject(existing.authority)) return fail('A string authority cannot be revised by flag; rewrite it as an object first');
    updates.authority = { ...existing.authority, ...authorityPatch };
    changed.push(...Object.keys(authorityPatch).map((k) => `authority.${k}`));
  }

  const scopePatch = {};
  for (const key of ['allowed', 'denied']) {
    const raw = requireNonEmptyFlag(flags, `${key}-paths`, jsonMode, name);
    if (raw !== null) scopePatch[`${key}_paths`] = raw.split(',').map((s) => s.trim()).filter(Boolean);
  }
  const pathKeys = Object.keys(scopePatch);
  if (pathKeys.length > 0 && !isPlainObject(existing.scope)) return fail('A string scope cannot be revised by flag; rewrite it as an object first');
  if ('allow_write' in authorityPatch && isPlainObject(existing.scope) && Object.hasOwn(existing.scope, 'forbidden_writes')) {
    scopePatch.forbidden_writes = !authorityPatch.allow_write;
  }
  if (Object.keys(scopePatch).length > 0) {
    updates.scope = { ...existing.scope, ...scopePatch };
    changed.push(...Object.keys(scopePatch).map((k) => `scope.${k}`));
  }

  if (changed.length === 0) {
    return fail('contract revise needs a change: --goal, --endpoint, --allow-write, --allow-merge, --allow-deploy, --allowed-paths or --denied-paths');
  }
  const reason = requireNonEmptyFlag(flags, 'reason', jsonMode, name);
  const previousRevision = Number.isInteger(existing.revision) ? existing.revision : 1;
  updates.revision_history = [
    ...(Array.isArray(existing.revision_history) ? existing.revision_history : []),
    { revision: previousRevision + 1, approved_by: approvedBy, ...(reason ? { reason } : {}), changed, revised_at: new Date().toISOString() },
  ];
  const revised = reviseContract({ contract: existing, contractPath, updates, save: !dryRun });
  const res = {
    ok: true,
    exitCode: 0,
    saved: !dryRun,
    ...(dryRun ? { dry_run: true, would_write: contractPath } : { contract_file: contractPath }),
    previous_revision: previousRevision,
    revision: revised.revision,
    changed,
    approved_by: approvedBy,
    contract: revised,
  };
  emit(res, jsonMode, [
    `contract revise: id=${revised.id} revision=${previousRevision}->${revised.revision} changed=${changed.join(',')} approved_by=${approvedBy}${dryRun ? ' (dry-run)' : ` file=${contractPath}`}`,
  ]);
  return 0;
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const jsonMode = Boolean(flags.json);
  const dryRun = Boolean(flags['dry-run']);
  const cmd = positionals[0];
  const sub = positionals[1];

  if (flags.help && !cmd) {
    emit({ ok: true, usage: usageText() }, jsonMode, [usageText()]);
    return 0;
  }
  if (flags.version && !cmd) {
    const { name, version } = JSON.parse(fs.readFileSync(path.join(DEFAULT_ROOT, 'package.json'), 'utf8'));
    emit({ ok: true, name, version }, jsonMode, [`${name} ${version}`]);
    return 0;
  }
  if (flags.help && cmd && COMMAND_EXAMPLES[cmd]) {
    return emitCommandHelp(cmd, jsonMode);
  }

  if (!cmd) {
    emit({ ok: false, error: 'Missing command', usage: usageText() }, jsonMode, [usageText()]);
    return 2;
  }

  if (FUTURE_COMMANDS.has(cmd)) {
    const payload = {
      ok: false,
      status: 'UNIMPLEMENTED',
      command: cmd,
      message: `Command "${cmd}" is reserved for a later milestone (M2-M5) and is not implemented in M1.`,
    };
    emit(payload, jsonMode, [`[UNIMPLEMENTED] ${payload.message}`]);
    return 2;
  }

  try {
    if (cmd === 'init') {
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'init') || path.resolve(process.cwd());
      const res = runInitRepo({ repoDir, dryRun, cliPath: path.resolve(__filename) });
      if (!res.ok) {
        emit(res, jsonMode, [`Error: ${res.error}`]);
        return 2;
      }
      const starterDrivers = flags.detect ? scaffoldStarterDrivers({ repoDir, dryRun }) : [];
      const gitHooks = flags['git-hooks']
        ? installGitHooks({ repoDir, force: Boolean(flags.force), dryRun, cliPath: path.resolve(__filename) })
        : null;
      const payload = {
        ...res,
        ...(flags.detect ? { starter_drivers: starterDrivers } : {}),
        ...(gitHooks ? { git_hooks: gitHooks } : {}),
        ...(gitHooks && !gitHooks.ok ? { ok: false, error: gitHooks.error } : {}),
      };
      const spState = res.stackpowers_created ? 'created' : dryRun && !fs.existsSync(res.stackpowers_dir) ? 'would-create' : 'exists';
      emit(payload, jsonMode, [
        `init: ready=${payload.ok} repo=${res.repo}${dryRun ? ' (dry-run)' : ''}`,
        `  stackpowers_dir: ${res.stackpowers_dir} (${spState})`,
        `  gitignore: ${res.gitignore_status} (${res.gitignore_path})`,
        `  detected_stacks: ${res.detected_stacks.length > 0 ? res.detected_stacks.join(', ') : 'none'}${res.is_monorepo ? ' (monorepo)' : ''}`,
        ...(starterDrivers.length > 0 ? [`  starter_drivers: ${starterDrivers.map((d) => `${d.path}(${d.status})`).join(', ')}`] : []),
        ...(gitHooks ? [`  git_hooks: ${gitHooks.ok ? `${gitHooks.status} (${gitHooks.hook_path})` : gitHooks.error}`] : []),
        `  STACKPOWERS_CLI=${res.cli_path}`,
      ]);
      return gitHooks && !gitHooks.ok ? (gitHooks.exitCode ?? 1) : 0;
    }

    if (cmd === 'migrate') {
      if (!flags.check) {
        const err = { ok: false, exitCode: 2, error: 'Usage: sp migrate --check [--repo <dir>] [--json]' };
        emit(err, jsonMode, [err.error]);
        return 2;
      }
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'migrate') || path.resolve(process.cwd());
      const res = checkStackpowersMigration({ repoDir });
      emit(res, jsonMode, [
        `migrate --check: ${res.ok ? 'CLEAN' : 'ISSUES'} (checked=${res.checked?.length ?? 0}, issues=${res.issues?.length ?? 0})`,
        ...(res.issues || []).map((i) => `  [${i.severity}] ${i.code} ${i.file}: ${i.message}`),
        ...(res.error ? [`Error: ${res.error}`] : []),
      ]);
      return res.exitCode;
    }

    if (cmd === 'doctor') {
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'doctor') || path.resolve(process.cwd());
      const res = runDoctor({ repoDir, pluginRoot: DEFAULT_ROOT, cliPath: path.resolve(__filename) });
      if (!res.ok && res.error) {
        emit(res, jsonMode, [`Error: ${res.error}`]);
        return 2;
      }
      emit(res, jsonMode, [
        `doctor: ${res.ok ? 'HEALTHY' : 'UNHEALTHY'} (node=${res.node.version}, git=${res.git.available ? res.git.version : 'missing'}, hooks=${res.hooks.all_present_and_valid ? 'ok' : 'invalid'})`,
        `  cli_path: ${res.cli.path}`,
        `  repo: ${res.repo.path} (git=${res.repo.has_git}, .stackpowers=${res.repo.has_stackpowers_dir}, stacks=${res.repo.detected_stacks.join(',') || 'none'})`,
        `  hosts: claude=${res.hosts.claude.available} agy=${res.hosts.agy.available} codex=${res.hosts.codex.available} opencode=${res.hosts.opencode.status} cursor=${res.hosts.cursor.status}`,
        ...res.issues.map((i) => `  ISSUE: ${i}`),
        ...res.warnings.map((w) => `  WARN: ${w}`),
      ]);
      return res.ok ? 0 : 1;
    }

    if (cmd === 'mcp') {
      if (sub) {
        emit({ ok: false, error: `Unknown mcp subcommand: ${sub}` }, jsonMode, [`Unknown mcp subcommand: ${sub}`]);
        return 2;
      }
      if (flags['list-tools']) {
        const payload = { ok: true, server: 'stackpowers', count: MCP_TOOLS.length, tools: MCP_TOOLS };
        emit(payload, jsonMode, [
          `mcp tools (${MCP_TOOLS.length}):`,
          ...MCP_TOOLS.map((t) => `  ${t.name}: ${t.description}`),
        ]);
        return 0;
      }
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'mcp') || path.resolve(process.cwd());
      await startMcpServer({ defaultRepoDir: repoDir, stdin: process.stdin, stdout: process.stdout });
      return 0;
    }

    if (cmd === 'validate') {
      const rootDir = requireNonEmptyFlag(flags, 'root', jsonMode, 'validate') || DEFAULT_ROOT;
      const strict = Boolean(flags.strict);
      const res = validateBundle({ rootDir, strict });
      emit(res, jsonMode, [
        `validate (${res.root}): ${res.valid ? 'PASS' : 'FAIL'} (errors=${res.errors.length}, warnings=${res.warnings.length}, skills=${res.skillsCount}, capabilities=${res.capabilitiesCount})`,
        ...res.errors.map((e) => `  ERROR [${e.code}] ${e.message}`),
        ...res.warnings.map((w) => `  WARN  [${w.code}] ${w.message}`),
      ]);
      return res.valid ? 0 : 1;
    }

    if (cmd === 'route-preflight') {
      if (typeof flags.prompt !== 'string') {
        const hint = 'node bin/sp.mjs route-preflight --prompt "<task description>" --json';
        emit({ ok: false, error: 'route-preflight requires --prompt <text>', hint }, jsonMode, [
          'Error: --prompt <text> is required',
          `Hint: ${hint}`,
        ]);
        return 2;
      }
      const rootDir = requireNonEmptyFlag(flags, 'root', jsonMode, 'route-preflight') || DEFAULT_ROOT;
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'route-preflight') || process.cwd();
      const host = requireNonEmptyFlag(flags, 'host', jsonMode, 'route-preflight');
      const res = routePreflight({ prompt: flags.prompt, repoDir, rootDir, host });
      emit(res, jsonMode, [
        `route-preflight: route=${res.route} rigor=${res.rigor} write_allowed=${res.write_allowed} endpoint=${res.endpoint} clarification_needed=${res.clarification_needed}`,
        ...res.ambiguity_reasons.map((r) => `  AMBIGUITY: ${r}`),
        ...res.notes.map((n) => `  NOTE: ${n}`),
      ]);
      return flags.prompt.trim() ? 0 : 2;
    }

    if (cmd === 'contract') {
      if (flags.help) return emitCommandHelp('contract', jsonMode);
      if (sub === 'revise') return reviseContractCommand(flags, jsonMode, dryRun);
      if (sub === 'close') {
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'contract close');
        const contractPath = requireNonEmptyFlag(flags, 'contract', jsonMode, 'contract close');
        const receiptPath = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'contract close');
        const reason = requireNonEmptyFlag(flags, 'reason', jsonMode, 'contract close');
        const res = closeContract({
          repoDir,
          contractPath,
          receiptPath,
          reason,
          archive: Boolean(flags.archive),
          force: Boolean(flags.force),
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `contract close: id=${res.contract.id} active=false${res.close_reason ? ` reason="${res.close_reason}"` : ''}${res.archive_file ? ` archive=${res.archive_file}` : ''}${res.dry_run ? ' (dry-run)' : ` file=${res.contract_file}`}`
            : `Error: ${res.error}`,
        ]);
        return res.exitCode;
      }
      if (!sub || sub !== 'init') {
        const hint = 'node bin/sp.mjs contract init --prompt "<task description>" --repo . --json';
        emit(
          { ok: false, error: `contract requires subcommand "init", "revise", or "close" (got "${sub || '(none)'}")`, hint },
          jsonMode,
          ['Error: contract requires subcommand "init", "revise", or "close"', `Hint: ${hint}`],
        );
        return 2;
      }
      if (typeof flags.prompt !== 'string') {
        const hint = 'node bin/sp.mjs contract init --prompt "<task description>" --repo . --json';
        emit({ ok: false, error: 'contract init requires --prompt <text>', hint }, jsonMode, [
          'Error: --prompt <text> is required',
          `Hint: ${hint}`,
        ]);
        return 2;
      }
      const requirePathListFlag = (flagName) => {
        const raw = flags[flagName];
        if (raw === undefined) return null;
        const items = Array.isArray(raw) ? raw : [raw];
        if (items.some((v) => typeof v !== 'string' || !v.trim())) {
          emit({ ok: false, error: `contract init --${flagName} requires a non-empty value` }, jsonMode, [
            `Error: --${flagName} requires a non-empty value`,
          ]);
          throw new ReportedUsageError();
        }
        return items.map((v) => v.trim());
      };
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'contract init');
      const host = requireNonEmptyFlag(flags, 'host', jsonMode, 'contract init');
      const id = requireNonEmptyFlag(flags, 'id', jsonMode, 'contract init');
      const owner = requireNonEmptyFlag(flags, 'owner', jsonMode, 'contract init') || 'worker-1';
      const outPath = requireNonEmptyFlag(flags, 'out', jsonMode, 'contract init');
      const route = requireNonEmptyFlag(flags, 'route', jsonMode, 'contract init');
      const endpoint = requireNonEmptyFlag(flags, 'endpoint', jsonMode, 'contract init');
      const allowPaths = requirePathListFlag('allow-paths');
      const deniedPaths = requirePathListFlag('denied-paths');
      const driver = requireNonEmptyFlag(flags, 'driver', jsonMode, 'contract init');
      const rigor = requireNonEmptyFlag(flags, 'rigor', jsonMode, 'contract init');
      const saveReadonly = Boolean(flags['save-readonly']);
      const res = initContract({
        prompt: flags.prompt,
        repoDir,
        host,
        id,
        owner,
        outPath,
        dryRun,
        route,
        endpoint,
        allowPaths,
        deniedPaths,
        driver,
        rigor,
        saveReadonly,
      });
      emit(res, jsonMode, [
        res.ok
          ? `contract init: id=${res.contract.id} route=${res.route} rigor=${res.rigor} endpoint=${res.contract.endpoint} write_allowed=${res.contract.authority.allow_write} saved=${res.saved} duration=${res.duration_ms}ms${res.contract_file ? ` file=${res.contract_file}` : ''}`
          : `Error: ${res.error}`,
        ...(res.hint ? [`Hint: ${res.hint}`] : []),
      ]);
      return res.exitCode;
    }

    if (cmd === 'evidence') {
      if (sub === 'create') {
        const requiredFlags = ['contract-id', 'verifier-id', 'scenario', 'command', 'expected', 'observed', 'verdict', 'actor'];
        const missing = requiredFlags.filter((k) => typeof flags[k] !== 'string' || !flags[k].trim());
        if (missing.length > 0 || flags['exit-status'] === undefined) {
          const msg = `Missing required flags for evidence create: ${[...missing, ...(flags['exit-status'] === undefined ? ['exit-status'] : [])].join(', ')}`;
          emit({ ok: false, error: msg }, jsonMode, [`Error: ${msg}`]);
          return 2;
        }
        const contractPath = requireNonEmptyFlag(flags, 'contract', jsonMode, 'evidence create');
        const repoDir = typeof flags.repo === 'string' ? flags.repo : null;
        const contract = contractPath ? readJsonFile(contractPath, repoDir) : null;
        const contractRevision = contractPath
          ? parseIntFlag(flags, 'contract-revision', jsonMode, 'evidence create', { min: 1 }) ?? contract?.revision
          : (flags['contract-revision'] ? Number(flags['contract-revision']) : 1);
        if (contractPath && (contract?.id !== flags['contract-id'] ||
            !Number.isSafeInteger(contractRevision) || contractRevision < 1 || contract.revision !== contractRevision ||
            typeof contract.intent !== 'string' || !contract.intent.trim() || !hasValidIntentBinding(contract))) {
          const msg = 'evidence create requires a matching contract ID, revision and valid intent binding';
          emit({ ok: false, error: msg }, jsonMode, ['Error: ' + msg]);
          return 2;
        }
        const exitNum = Number(flags['exit-status']);
        const receipt = createReceipt({
          contractId: flags['contract-id'],
          contractRevision,
          contractIntentDigest: contract?.intent_digest,
          artifactKind: typeof flags['artifact-kind'] === 'string' ? flags['artifact-kind'] : 'git-commit',
          artifactIdentity: typeof flags['artifact-identity'] === 'string' ? flags['artifact-identity'] : null,
          repoDir,
          verifierId: flags['verifier-id'],
          verifierRevision: typeof flags['verifier-revision'] === 'string' ? flags['verifier-revision'] : null,
          verifierPath: typeof flags['verifier-path'] === 'string' ? flags['verifier-path'] : null,
          scenario: flags.scenario,
          properties: typeof flags.properties === 'string' ? flags.properties.split(',').map((s) => s.trim()).filter(Boolean) : ['functional-correctness'],
          environment: typeof flags.environment === 'string' ? flags.environment : `${process.platform} node ${process.version}`,
          command: flags.command,
          exitStatus: Number.isNaN(exitNum) ? String(flags['exit-status']) : exitNum,
          expected: flags.expected,
          observed: flags.observed,
          artifacts: typeof flags.artifacts === 'string' ? flags.artifacts.split(',').map((s) => s.trim()).filter(Boolean) : [],
          verdict: flags.verdict,
          actor: flags.actor,
        });

        const baseDir = typeof flags['base-dir'] === 'string' ? path.resolve(flags['base-dir']) : (typeof flags.repo === 'string' ? path.resolve(flags.repo) : process.cwd());
        const validation = validateReceipt(receipt, { baseDir });

        let outAbs = null;
        if (typeof flags.out === 'string') {
          outAbs = path.resolve(flags.out);
          if (!dryRun) {
            fs.mkdirSync(path.dirname(outAbs), { recursive: true });
            fs.writeFileSync(outAbs, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
          }
        }

        const outPayload = {
          valid: validation.valid,
          ...(dryRun ? { dry_run: true, would_write: outAbs } : {}),
          receipt,
          errors: validation.errors,
        };
        emit(outPayload, jsonMode, [
          `evidence create: valid=${validation.valid} verdict=${receipt.verdict}${typeof flags.out === 'string' ? ` out=${flags.out}` : ''}`,
          ...validation.errors.map((e) => `  ERROR [${e.code}] ${e.message}`),
        ]);
        return validation.valid ? 0 : 1;
      }

      if (sub === 'validate') {
        if (typeof flags.receipt !== 'string') {
          emit({ ok: false, error: 'evidence validate requires --receipt <path>' }, jsonMode, ['Error: --receipt <path> is required']);
          return 2;
        }
        const receipt = readJsonFile(flags.receipt);
        const baseDir = typeof flags['base-dir'] === 'string' ? path.resolve(flags['base-dir']) : path.dirname(path.resolve(flags.receipt));
        const res = validateReceipt(receipt, { baseDir });
        emit(res, jsonMode, [
          `evidence validate: valid=${res.valid} verdict=${res.verdict} pass_eligible=${res.pass_eligible}`,
          ...res.errors.map((e) => `  ERROR [${e.code}] ${e.message}`),
        ]);
        return res.valid ? 0 : 1;
      }

      if (sub === 'check-freshness') {
        if (typeof flags.receipt !== 'string') {
          emit({ ok: false, error: 'evidence check-freshness requires --receipt <path>' }, jsonMode, ['Error: --receipt <path> is required']);
          return 2;
        }
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'evidence check-freshness');
        const baseDirArg = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'evidence check-freshness');
        const verifierBaseDir = baseDirArg ? path.resolve(baseDirArg) : null;
        const receipt = readJsonFile(flags.receipt);
        const contract = typeof flags.contract === 'string' ? readJsonFile(flags.contract) : null;
        const res = checkFreshness({
          receipt,
          contract,
          repoDir,
          verifierBaseDir,
          headSha: typeof flags.head === 'string' ? flags.head : null,
          verifierPath: typeof flags['verifier-path'] === 'string' ? flags['verifier-path'] : null,
          verifierRevision: typeof flags['verifier-rev'] === 'string' ? flags['verifier-rev'] : null,
        });
        emit(res, jsonMode, [
          `evidence check-freshness: fresh=${res.fresh} justified=${res.justified}`,
          ...res.mismatches.map((m) => `  MISMATCH [${m.field}] ${m.message}`),
        ]);
        return res.fresh ? 0 : 1;
      }

      emit({ ok: false, error: `Unknown evidence subcommand: ${sub || '(none)'}` }, jsonMode, [`Unknown evidence subcommand: ${sub || '(none)'}`]);
      return 2;
    }

    if (cmd === 'gate') {
      if (sub !== 'evaluate') {
        emit({ ok: false, error: `Unknown gate subcommand: ${sub || '(none)'}` }, jsonMode, [`Unknown gate subcommand: ${sub || '(none)'}`]);
        return 2;
      }
      if (typeof flags.contract !== 'string' || (typeof flags.receipt !== 'string' && typeof flags.receipts !== 'string')) {
        const hint = 'node bin/sp.mjs gate evaluate --contract .stackpowers/contract.json --receipt .stackpowers/receipt.json --repo . --json';
        emit({ ok: false, error: 'gate evaluate requires --contract <path> and --receipt <path> (or --receipts <dir|list>)', hint }, jsonMode, [
          'Error: --contract <path> and --receipt <path> are required',
          `Hint: ${hint}`,
        ]);
        return 2;
      }
      if (flags['diff-base'] !== undefined && (typeof flags['diff-base'] !== 'string' || !flags['diff-base'].trim())) {
        emit({ ok: false, error: 'gate evaluate --diff-base requires a non-empty git ref' }, jsonMode, [
          'Error: --diff-base requires a non-empty git ref',
        ]);
        return 2;
      }
      if (flags.diff !== undefined && (typeof flags.diff !== 'string' || !flags.diff.trim())) {
        emit({ ok: false, error: 'gate evaluate --diff requires a non-empty file path' }, jsonMode, [
          'Error: --diff requires a non-empty file path',
        ]);
        return 2;
      }
      if (flags.history !== undefined && (typeof flags.history !== 'string' || !flags.history.trim())) {
        emit({ ok: false, error: 'gate evaluate --history requires a non-empty file path' }, jsonMode, [
          'Error: --history requires a non-empty file path',
        ]);
        return 2;
      }
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'gate evaluate');
      const contract = readJsonFile(resolveRepoRelativePath(flags.contract, repoDir));
      const receiptSet = typeof flags.receipts === 'string'
        ? loadReceiptSet(flags.receipts.split(',').map((p) => resolveRepoRelativePath(p.trim(), repoDir)).filter(Boolean).join(','))
        : null;
      const receiptPath = receiptSet ? null : resolveRepoRelativePath(flags.receipt, repoDir);
      const receipt = receiptSet ? null : readJsonFile(receiptPath);
      const diffText = typeof flags.diff === 'string' ? fs.readFileSync(path.resolve(flags.diff), 'utf8') : null;
      const history = typeof flags.history === 'string' ? readJsonFile(flags.history) : null;
      if (flags.history !== undefined && !Array.isArray(history)) {
        throw new Error('gate evaluate --history requires a JSON array of attempts');
      }
      for (const [index, entry] of (history ?? []).entries()) {
        if (typeof entry?.premise !== 'string' || !entry.premise.trim() ||
            (entry.gate !== undefined && (typeof entry.gate !== 'string' || !entry.gate.trim()))) {
          throw new Error(`gate evaluate --history[${index}] requires a non-empty premise and optional gate name`);
        }
        const probe = entry.type === 'premise_test' || entry.attack_the_premise === true || entry.premise_tested === true;
        if (entry.premise_holds !== undefined) {
          if (!probe || typeof entry.premise_holds !== 'boolean') {
            throw new Error(`gate evaluate --history[${index}] requires premise_holds to be a boolean on a premise test`);
          }
          if (entry.verdict === undefined) continue;
          if (entry.verdict !== (entry.premise_holds ? 'PASS' : 'FAIL')) {
            throw new Error(`gate evaluate --history[${index}] verdict conflicts with premise_holds`);
          }
        }
        if (!['PASS', 'FAIL', 'BLOCKED', 'INCONCLUSIVE'].includes(entry.verdict)) {
          throw new Error(`gate evaluate --history[${index}] requires PASS, FAIL, BLOCKED or INCONCLUSIVE`);
        }
      }
      const baseDir =
        typeof flags['base-dir'] === 'string'
          ? path.resolve(flags['base-dir'])
          : repoDir || (receiptSet ? null : path.dirname(receiptPath));

      const res = (receiptSet ? evaluateGateReceipts : evaluateGate)({
        contract,
        receipt,
        receipts: receiptSet,
        repoDir,
        headSha: typeof flags.head === 'string' ? flags.head : null,
        verifierPath: typeof flags['verifier-path'] === 'string' ? flags['verifier-path'] : null,
        verifierRevision: typeof flags['verifier-rev'] === 'string' ? flags['verifier-rev'] : null,
        diffText,
        diffBase: typeof flags['diff-base'] === 'string' ? flags['diff-base'] : null,
        history,
        baseDir,
        gateChangeApprovedBy: typeof flags['approved-by'] === 'string' ? flags['approved-by'] : null,
      });

      emit(res, jsonMode, [
        `gate evaluate: verdict=${res.verdict} exit=${res.exitCode}${res.action_required ? ` action_required=${res.action_required}` : ''}`,
        ...(res.uncovered_surfaces?.length ? [`  UNCOVERED ${res.uncovered_surfaces.join(', ')}`] : []),
        ...(res.failed_surfaces?.length ? [`  FAILED ${res.failed_surfaces.join(', ')}`] : []),
        ...res.violations.map((v) => `  VIOLATION [${v.code}] ${v.message || v.detail || ''}`),
      ]);
      return res.exitCode;
    }

    if (cmd === 'scope') {
      if (!sub) {
        const payload = {
          ok: false,
          status: 'UNIMPLEMENTED',
          command: 'scope',
          message: 'Bare "sp scope" requires a subcommand; use "sp scope review --contract <path>".',
        };
        emit(payload, jsonMode, [payload.message]);
        return 2;
      }
      if (sub !== 'review') {
        emit({ ok: false, error: `Unknown scope subcommand: ${sub}` }, jsonMode, [`Unknown scope subcommand: ${sub}`]);
        return 2;
      }
      const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'scope review');
      if (!contractArg) {
        emit({ ok: false, error: 'scope review requires --contract <path>' }, jsonMode, [
          'Error: --contract <path> is required',
        ]);
        return 2;
      }
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'scope review');
      const base = requireNonEmptyFlag(flags, 'base', jsonMode, 'scope review');
      const head = requireNonEmptyFlag(flags, 'head', jsonMode, 'scope review');
      const diffArg = requireNonEmptyFlag(flags, 'diff', jsonMode, 'scope review');

      const contract = readJsonFile(contractArg, repoDir);
      let diffText = null;
      if (diffArg) {
        let diffAbs = path.resolve(diffArg);
        if (!fs.existsSync(diffAbs) && repoDir && !path.isAbsolute(diffArg)) {
          const alt = path.resolve(repoDir, diffArg);
          if (fs.existsSync(alt)) diffAbs = alt;
        }
        if (!fs.existsSync(diffAbs)) {
          throw new Error(`Diff file not found: ${diffArg}`);
        }
        diffText = fs.readFileSync(diffAbs, 'utf8');
      }

      const resolvedContractAbs = path.resolve(contractArg);
      const contractParent = path.dirname(resolvedContractAbs);
      const fallbackRepoDir =
        path.basename(contractParent) === '.stackpowers'
          ? path.dirname(contractParent)
          : contractParent;

      const res = reviewScope({
        contract,
        repoDir: repoDir || fallbackRepoDir,
        base,
        head,
        diffText,
      });
      emit(res, jsonMode, [
        `scope review: verdict=${res.verdict} missing=${res.missing?.length ?? 0} extra=${res.extra?.length ?? 0} misunderstood=${res.misunderstood?.length ?? 0} weakening=${res.threshold_weakening?.length ?? 0} blast=${res.blast_radius?.length ?? 0} deferred=${res.deferred_suggestions?.length ?? 0}`,
        ...(res.error ? [`  ERROR: ${res.error}`] : []),
      ]);
      return res.exitCode;
    }

    if (cmd === 'verify') {
      if (!sub) {
        const payload = {
          ok: false,
          status: 'UNIMPLEMENTED',
          command: 'verify',
          message: 'Bare "sp verify" requires a subcommand; use run|fault-probe|check-drift|statechart-check.',
          hint: 'node bin/sp.mjs verify run --driver verify/run.mjs --json',
        };
        emit(payload, jsonMode, [payload.message]);
        return 2;
      }

      if (sub === 'run') {
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'verify run');
        const driverPath = requireNonEmptyFlag(flags, 'driver', jsonMode, 'verify run');
        const runtime = requireNonEmptyFlag(flags, 'runtime', jsonMode, 'verify run');
        const doctorPath = requireNonEmptyFlag(flags, 'doctor', jsonMode, 'verify run');
        const cleanupPath = requireNonEmptyFlag(flags, 'cleanup', jsonMode, 'verify run');
        const negativeControlPath = requireNonEmptyFlag(flags, 'negative-control', jsonMode, 'verify run');
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'verify run');
        const featureMapArg = requireNonEmptyFlag(flags, 'feature-map', jsonMode, 'verify run');
        const outPath = requireNonEmptyFlag(flags, 'out', jsonMode, 'verify run');
        const actor = requireNonEmptyFlag(flags, 'actor', jsonMode, 'verify run') || 'verifier-runner';
        const scenario = requireNonEmptyFlag(flags, 'scenario', jsonMode, 'verify run');
        const surface = requireNonEmptyFlag(flags, 'surface', jsonMode, 'verify run');
        const runId = requireNonEmptyFlag(flags, 'run', jsonMode, 'verify run');

        const contract = contractArg ? readJsonFile(contractArg, repoDir) : null;
        const featureMap = featureMapArg ? readJsonFile(featureMapArg, repoDir) : null;

        if (surface) {
          if (!contract || driverPath || featureMap || outPath) {
            emit({ ok: false, error: 'verify run --surface requires --contract and excludes --driver, --feature-map and --out' }, jsonMode, [
              'Error: --surface reads drivers from contract.verification.surfaces[]',
            ]);
            return 2;
          }
          const sres = runSurfaces({ contract, surface, repoDir, runId, runtime, doctorPath, cleanupPath, negativeControlPath, actor, scenario, dryRun });
          emit(sres, jsonMode, [
            `verify run: verdict=${sres.verdict}${sres.run_id ? ` run=${sres.run_id}` : ''}`,
            ...(sres.surfaces || []).map((s) => `  ${s.surface_id}: ${s.verdict}${s.receipt_path ? ` receipt=${s.receipt_path}` : ''}`),
            ...(sres.error ? [`  ERROR: ${sres.error}`] : []),
          ]);
          return sres.exitCode;
        }

        const res = runVerifier({
          driverPath,
          runtime,
          doctorPath,
          cleanupPath,
          negativeControlPath,
          contract,
          featureMap,
          featureMapPath: featureMapArg,
          repoDir,
          outPath,
          actor,
          scenario,
          dryRun,
        });
        emit(res, jsonMode, [
          `verify run: verdict=${res.verdict}${res.runtime ? ` runtime=${res.runtime}` : ''}${res.dry_run ? ' dry_run=true' : ''}${res.negative_control ? ` negative_control_caught=${res.negative_control_caught}` : ''}${res.log_path ? ` log=${res.log_path}` : ''}${res.receipt_path ? ` receipt=${res.receipt_path}` : ''}`,
          ...(res.error ? [`  ERROR: ${res.error}`] : []),
        ]);
        return res.exitCode;
      }

      if (sub === 'fault-probe') {
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'verify fault-probe');
        const driverPath = requireNonEmptyFlag(flags, 'driver', jsonMode, 'verify fault-probe');
        const runtime = requireNonEmptyFlag(flags, 'runtime', jsonMode, 'verify fault-probe');
        const mode = requireNonEmptyFlag(flags, 'mode', jsonMode, 'verify fault-probe') || 'auto';
        const route = requireNonEmptyFlag(flags, 'route', jsonMode, 'verify fault-probe');
        const base = requireNonEmptyFlag(flags, 'base', jsonMode, 'verify fault-probe') || 'HEAD~1';
        const negativeControlPath = requireNonEmptyFlag(flags, 'negative-control', jsonMode, 'verify fault-probe');
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'verify fault-probe');
        const contract = contractArg ? readJsonFile(contractArg, repoDir) : null;

        const res = runFaultProbe({
          repoDir,
          driverPath,
          runtime,
          mode,
          route,
          base,
          negativeControlPath,
          unauthorizedProbe: Boolean(flags['unauthorized-probe']),
          contract,
        });
        emit(res, jsonMode, [
          `verify fault-probe: verdict=${res.verdict} mode=${res.mode || mode}${res.code ? ` code=${res.code}` : ''}`,
          ...(res.error ? [`  ERROR: ${res.error}`] : []),
        ]);
        return res.exitCode;
      }

      if (sub === 'check-drift') {
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'verify check-drift');
        const featureMapArg = requireNonEmptyFlag(flags, 'feature-map', jsonMode, 'verify check-drift');
        if (!featureMapArg) {
          const hint = 'node bin/sp.mjs verify check-drift --feature-map .stackpowers/feature-map.json --repo . --json';
          emit({ ok: false, error: 'verify check-drift requires --feature-map <path>', hint }, jsonMode, [
            'Error: --feature-map <path> is required',
            `Hint: ${hint}`,
          ]);
          return 2;
        }
        const receiptArg = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'verify check-drift');
        const sinceSha = requireNonEmptyFlag(flags, 'since', jsonMode, 'verify check-drift');
        const featureMap = readJsonFile(featureMapArg, repoDir);
        const receipt = receiptArg ? readJsonFile(receiptArg, repoDir) : null;

        const res = checkVerifierDrift({ featureMap, receipt, sinceSha, repoDir });
        emit(res, jsonMode, [
          `verify check-drift: status=${res.status || res.verdict} reusable=${res.receipt_reusable ?? false} impacted=${res.impacted_features?.length ?? 0}`,
          ...(res.error ? [`  ERROR: ${res.error}`] : []),
        ]);
        return res.exitCode;
      }

      if (sub === 'statechart-check') {
        const modelPath = requireNonEmptyFlag(flags, 'model', jsonMode, 'verify statechart-check');
        if (!modelPath) {
          const hint = 'node bin/sp.mjs verify statechart-check --model verify/model.json --json';
          emit({ ok: false, error: 'verify statechart-check requires --model <path>', hint }, jsonMode, [
            'Error: --model <path> is required',
            `Hint: ${hint}`,
          ]);
          return 2;
        }
        const mermaidPath = requireNonEmptyFlag(flags, 'mermaid', jsonMode, 'verify statechart-check');
        const emitMermaidPath = requireNonEmptyFlag(flags, 'emit-mermaid', jsonMode, 'verify statechart-check');
        const replayDriverPath = requireNonEmptyFlag(flags, 'replay-driver', jsonMode, 'verify statechart-check');
        const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'verify statechart-check');
        const res = checkStatechartPreservation({
          modelPath,
          mermaidPath,
          emitMermaidPath,
          replayDriverPath,
          requireReplay: Boolean(flags['require-replay']),
          repoDir,
          dryRun,
        });
        emit(res, jsonMode, [
          `verify statechart-check: verdict=${res.verdict} exit=${res.exitCode}${res.format ? ` format=${res.format}` : ''}`,
          ...(res.error ? [`  ERROR: ${res.error}`] : []),
          ...(res.violations || []).map((v) => `  VIOLATION [${v.code}] ${v.message}`),
        ]);
        return res.exitCode;
      }

      emit({ ok: false, error: `Unknown verify subcommand: ${sub}` }, jsonMode, [`Unknown verify subcommand: ${sub}`]);
      return 2;
    }

    if (cmd === 'checkpoint') {
      if (flags.help) return emitCommandHelp('checkpoint', jsonMode);
      if (!sub) {
        const payload = {
          ok: false,
          status: 'UNIMPLEMENTED',
          command: 'checkpoint',
          message: 'Bare "sp checkpoint" requires a subcommand; use save|load|reconcile.',
        };
        emit(payload, jsonMode, [payload.message]);
        return 2;
      }

      const explicitRepoDir = resolveOptionalRepoDir(flags, jsonMode, `checkpoint ${sub}`);
      const fileArg = requireNonEmptyFlag(flags, 'file', jsonMode, `checkpoint ${sub}`);
      const repoDir = inferGitRepoFromStateFile(explicitRepoDir, fileArg, flags.file !== undefined);

      if (sub === 'save') {
        const inArg = requireNonEmptyFlag(flags, 'in', jsonMode, 'checkpoint save');
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'checkpoint save');
        const mdArg = requireNonEmptyFlag(flags, 'md', jsonMode, 'checkpoint save');
        const owner = requireNonEmptyFlag(flags, 'owner', jsonMode, 'checkpoint save');
        const branch = requireNonEmptyFlag(flags, 'branch', jsonMode, 'checkpoint save');
        const stage = requireNonEmptyFlag(flags, 'stage', jsonMode, 'checkpoint save');
        const nextStep = requireNonEmptyFlag(flags, 'next-step', jsonMode, 'checkpoint save');
        let contract = null;
        if (contractArg) {
          contract = readJsonFile(contractArg, repoDir);
        } else if (!inArg) {
          const defaultContractPath = path.join(repoDir || process.cwd(), '.stackpowers', 'contract.json');
          if (fs.existsSync(defaultContractPath)) {
            contract = readJsonFile(defaultContractPath, repoDir);
          }
        }

        const res = saveCheckpoint({
          filePath: fileArg,
          inputPath: inArg,
          contract,
          repoDir,
          mdOutPath: mdArg,
          owner,
          branch,
          stage,
          nextStep,
          dryRun,
        });
        emit(res, jsonMode, [
          `checkpoint save: ok=${res.ok} valid=${res.valid} file=${res.file}${res.md_file ? ` md=${res.md_file}` : ''}`,
          ...(res.error ? [`  ERROR: ${res.error}`] : []),
          ...(res.errors || []).map((e) => `  ERROR [${e.code || 'E08'}] ${e.message}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'load') {
        const res = loadCheckpoint({ filePath: fileArg, repoDir: explicitRepoDir });
        emit(res, jsonMode, [
          `checkpoint load: valid=${res.valid} file=${res.file}`,
          ...(res.error ? [`  ERROR: ${res.error}`] : []),
          ...(res.errors || []).map((e) => `  ERROR [${e.code || 'E08'}] ${e.message}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'reconcile') {
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'checkpoint reconcile');
        const baseDirArg = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'checkpoint reconcile');
        let contract = null;
        if (contractArg) {
          contract = readJsonFile(contractArg, repoDir);
        } else {
          const defaultContractPath = path.join(repoDir || process.cwd(), '.stackpowers', 'contract.json');
          if (fs.existsSync(defaultContractPath)) {
            contract = readJsonFile(defaultContractPath, repoDir);
          }
        }
        const res = reconcileCheckpoint({
          filePath: fileArg,
          repoDir,
          contract,
          baseDir: baseDirArg,
          strict: Boolean(flags.strict),
        });
        emit(res, jsonMode, [
          `checkpoint reconcile: valid=${res.valid} reconciled=${res.reconciled} head=${res.git_head || 'none'} dirty=${res.git_dirty} drift=${res.drift.length} warnings=${res.warnings.length}`,
          ...(res.error ? [`  ERROR: ${res.error}`] : []),
          ...(res.errors || []).map((e) => `  ERROR [${e.code || 'E08'}] ${e.message}`),
          ...(res.drift || []).map((d) => `  DRIFT [${d.code}] ${d.message}`),
          ...(res.warnings || []).map((w) => `  WARN  [${w.code}] ${w.message}`),
        ]);
        return res.exitCode;
      }

      emit(
        { ok: false, error: `Unknown checkpoint subcommand: ${sub}` },
        jsonMode,
        [`Unknown checkpoint subcommand: ${sub}`],
      );
      return 2;
    }

    if (cmd === 'context') {
      if (flags.help) return emitCommandHelp('context', jsonMode);
      if (!sub) {
        const payload = {
          ok: false,
          status: 'UNIMPLEMENTED',
          command: 'context',
          message: 'Bare "sp context" requires a subcommand; use compile|recall|pack.',
        };
        emit(payload, jsonMode, [payload.message]);
        return 2;
      }

      const repoDir = resolveOptionalRepoDir(flags, jsonMode, `context ${sub}`);

      if (sub === 'pack') {
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'context pack');
        const checkpointArg = requireNonEmptyFlag(flags, 'checkpoint', jsonMode, 'context pack');
        const receiptArg = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'context pack');
        const historyArg = requireNonEmptyFlag(flags, 'history', jsonMode, 'context pack');
        const maxTokens = flags['max-tokens'] !== undefined ? Number(flags['max-tokens']) : 500;
        const res = packContextAnchor({
          repoDir: repoDir || process.cwd(),
          contractPath: contractArg ? resolveRepoRelativePath(contractArg, repoDir) : null,
          checkpointPath: checkpointArg ? resolveRepoRelativePath(checkpointArg, repoDir) : null,
          receiptPath: receiptArg ? resolveRepoRelativePath(receiptArg, repoDir) : null,
          historyPath: historyArg ? resolveRepoRelativePath(historyArg, repoDir) : null,
          maxTokens,
        });
        emit(res, jsonMode, [res.ok ? res.anchor : `Error: ${res.error}`]);
        return res.exitCode;
      }

      if (sub === 'compile') {
        const taskId = requireNonEmptyFlag(flags, 'task', jsonMode, 'context compile');
        if (!taskId) {
          emit({ ok: false, error: 'context compile requires --task <id>' }, jsonMode, [
            'Error: --task <id> is required',
          ]);
          return 2;
        }
        const cpArg = requireNonEmptyFlag(flags, 'checkpoint', jsonMode, 'context compile');
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'context compile');
        const graphArg = requireNonEmptyFlag(flags, 'graph', jsonMode, 'context compile');
        const outArg = requireNonEmptyFlag(flags, 'out', jsonMode, 'context compile');
        const maxBytesArg = requireNonEmptyFlag(flags, 'max-bytes', jsonMode, 'context compile');
        const maxTokensArg = requireNonEmptyFlag(flags, 'max-tokens', jsonMode, 'context compile');

        let checkpoint = null;
        if (cpArg) {
          const loaded = loadCheckpoint({ filePath: cpArg, repoDir });
          if (loaded.exitCode !== 0) {
            emit(
              { ok: false, error: loaded.error || 'Checkpoint failed validation', file: loaded.file, errors: loaded.errors },
              jsonMode,
              [`Error: ${loaded.error || 'Checkpoint failed validation'}`],
            );
            return loaded.exitCode;
          }
          checkpoint = loaded.checkpoint;
        } else {
          const defaultCpPath = path.join(repoDir || process.cwd(), '.stackpowers', 'checkpoint.json');
          if (fs.existsSync(defaultCpPath)) {
            const loaded = loadCheckpoint({ filePath: defaultCpPath, repoDir });
            if (loaded.valid) checkpoint = loaded.checkpoint;
          }
        }

        let contract = null;
        if (contractArg) {
          contract = readJsonFile(contractArg, repoDir);
        } else {
          const defaultContractPath = path.join(repoDir || process.cwd(), '.stackpowers', 'contract.json');
          if (fs.existsSync(defaultContractPath)) {
            contract = readJsonFile(defaultContractPath, repoDir);
          }
        }

        const taskGraph = graphArg ? readJsonFile(graphArg, repoDir) : null;
        const ledgerArg = requireNonEmptyFlag(flags, 'ledger', jsonMode, 'context compile');
        const resolvedLedger = ledgerArg
          ? path.isAbsolute(ledgerArg)
            ? ledgerArg
            : path.resolve(repoDir || process.cwd(), ledgerArg)
          : null;
        const res = compileBrief({
          taskId,
          checkpoint,
          contract,
          taskGraph,
          ledgerPath: resolvedLedger,
          maxBytes: maxBytesArg,
          maxTokens: maxTokensArg,
        });

        if (!res.ok) {
          emit(res, jsonMode, [`Error: ${res.error}`]);
          return res.exitCode;
        }

        if (outArg) {
          const outAbs = path.resolve(outArg);
          if (dryRun) {
            res.dry_run = true;
            res.would_write = outAbs;
          } else {
            fs.mkdirSync(path.dirname(outAbs), { recursive: true });
            fs.writeFileSync(outAbs, `${res.brief}\n`, 'utf8');
            res.out_file = outAbs;
          }
        }

        emit(res, jsonMode, [
          `context compile: task=${res.task_id} bytes=${res.byte_count}/${res.max_bytes} truncated=${res.truncated}${res.out_file ? ` out=${res.out_file}` : ''}`,
          res.brief,
        ]);
        return res.exitCode;
      }

      if (sub === 'recall') {
        const query = requireNonEmptyFlag(flags, 'query', jsonMode, 'context recall');
        const maxBytesArg = requireNonEmptyFlag(flags, 'max-bytes', jsonMode, 'context recall');

        if (flags.git) {
          const symbol = requireNonEmptyFlag(flags, 'symbol', jsonMode, 'context recall --git');
          const filePath = requireNonEmptyFlag(flags, 'path', jsonMode, 'context recall --git');
          const maxCommitsArg = requireNonEmptyFlag(flags, 'max-commits', jsonMode, 'context recall --git');
          const res = recallGitHistory({
            repoDir,
            symbol,
            filePath,
            query,
            maxCommits: maxCommitsArg ? Number(maxCommitsArg) : 5,
            maxBytes: maxBytesArg ?? undefined,
          });
          emit(res, jsonMode, [
            res.ok
              ? `context recall --git: records=${res.record.length} inferences=${res.inference.length} unrecorded=${res.unrecorded.length} bytes=${res.byte_count}/${res.max_bytes}`
              : `Error: ${res.error}`,
            ...(res.ok ? [res.brief] : []),
          ]);
          return res.exitCode;
        }

        const cpArg = requireNonEmptyFlag(flags, 'checkpoint', jsonMode, 'context recall');
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'context recall');
        const section = requireNonEmptyFlag(flags, 'section', jsonMode, 'context recall') || 'all';

        let checkpoint = null;
        if (cpArg) {
          const loaded = loadCheckpoint({ filePath: cpArg, repoDir });
          if (loaded.exitCode !== 0) {
            emit(
              { ok: false, error: loaded.error || 'Checkpoint failed validation', file: loaded.file, errors: loaded.errors },
              jsonMode,
              [`Error: ${loaded.error || 'Checkpoint failed validation'}`],
            );
            return loaded.exitCode;
          }
          checkpoint = loaded.checkpoint;
        } else {
          const defaultCpPath = path.join(repoDir || process.cwd(), '.stackpowers', 'checkpoint.json');
          if (fs.existsSync(defaultCpPath)) {
            const loaded = loadCheckpoint({ filePath: defaultCpPath, repoDir });
            if (loaded.valid) checkpoint = loaded.checkpoint;
          }
        }

        let contract = null;
        if (contractArg) {
          contract = readJsonFile(contractArg, repoDir);
        } else {
          const defaultContractPath = path.join(repoDir || process.cwd(), '.stackpowers', 'contract.json');
          if (fs.existsSync(defaultContractPath)) {
            contract = readJsonFile(defaultContractPath, repoDir);
          }
        }

        const res = recallContext({
          checkpoint,
          contract,
          query,
          section,
          maxBytes: maxBytesArg ?? undefined,
        });
        emit(res, jsonMode, [
          res.ok
            ? `context recall: section=${res.section} bytes=${res.byte_count}/${res.max_bytes} truncated=${res.truncated}`
            : `Error: ${res.error}`,
          ...(res.ok ? [res.brief] : []),
        ]);
        return res.exitCode;
      }

      emit({ ok: false, error: `Unknown context subcommand: ${sub}` }, jsonMode, [`Unknown context subcommand: ${sub}`]);
      return 2;
    }

    if (cmd === 'budget') {
      if (flags.help) return emitCommandHelp('budget', jsonMode);
      if (!sub) {
        const payload = {
          ok: false,
          status: 'UNIMPLEMENTED',
          command: 'budget',
          message: 'Bare "sp budget" requires a subcommand; use route|report.',
        };
        emit(payload, jsonMode, [payload.message]);
        return 2;
      }

      const repoDir = resolveOptionalRepoDir(flags, jsonMode, `budget ${sub}`);

      if (sub === 'route') {
        const stepType = requireNonEmptyFlag(flags, 'step-type', jsonMode, 'budget route');
        if (!stepType) {
          emit({ ok: false, error: 'budget route requires --step-type <tool|semantic>' }, jsonMode, [
            'Error: --step-type <tool|semantic> is required',
          ]);
          return 2;
        }
        const risk = requireNonEmptyFlag(flags, 'risk', jsonMode, 'budget route') || 'med';
        const host = requireNonEmptyFlag(flags, 'host', jsonMode, 'budget route');
        const metricsArg = requireNonEmptyFlag(flags, 'metrics', jsonMode, 'budget route');
        const receiptArg = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'budget route');
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'budget route');
        const headSha = requireNonEmptyFlag(flags, 'head', jsonMode, 'budget route');
        const verifierPath = requireNonEmptyFlag(flags, 'verifier-path', jsonMode, 'budget route');
        const verifierRevision = requireNonEmptyFlag(flags, 'verifier-rev', jsonMode, 'budget route');
        const baseDirArg = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'budget route');

        const metrics = metricsArg ? readJsonFile(metricsArg, repoDir) : null;
        const receipt = receiptArg ? readJsonFile(receiptArg, repoDir) : null;
        const contract = contractArg ? readJsonFile(contractArg, repoDir) : null;
        const baseDir = baseDirArg ? path.resolve(baseDirArg) : repoDir || process.cwd();
        const escalate = parseBooleanFlag(flags.escalate, false);
        if (escalate === null) {
          emit(
            { ok: false, error: `budget route --escalate invalid value "${flags.escalate}": expected true|false` },
            jsonMode,
            [`Error: --escalate invalid value "${flags.escalate}": expected true|false`],
          );
          return 2;
        }

        const res = routeBudget({
          stepType,
          risk,
          host,
          escalate,
          metrics,
          receipt,
          contract,
          repoDir,
          headSha,
          verifierPath,
          verifierRevision,
          baseDir,
        });
        emit(res, jsonMode, [
          res.ok
            ? `budget route: tier=${res.tier} executor=${res.executor} step_type=${res.step_type} risk=${res.risk} cost_per_accepted_pr=${res.cost_per_accepted_pr}`
            : `budget route: status=${res.status} ${res.reason || res.error}`,
        ]);
        return res.exitCode;
      }

      if (sub === 'report') {
        const metricsArg = requireNonEmptyFlag(flags, 'metrics', jsonMode, 'budget report');
        const ledgerArg = requireNonEmptyFlag(flags, 'ledger', jsonMode, 'budget report');
        const metrics = metricsArg ? readJsonFile(metricsArg, repoDir) : null;
        const resolvedLedger = ledgerArg
          ? path.isAbsolute(ledgerArg)
            ? ledgerArg
            : path.resolve(repoDir || process.cwd(), ledgerArg)
          : null;
        const res = generateBudgetReport({ metrics, ledgerPath: resolvedLedger });
        emit(res, jsonMode, [
          `budget report: cost_per_accepted_pr=${res.cost_per_accepted_pr} tokens_in=${res.metrics.tokens_in} tokens_out=${res.metrics.tokens_out} cost_usd=${res.metrics.cost_usd}${res.ledger ? ` invocations=${res.ledger.invocations_count} accepted=${res.ledger.accepted_tasks}` : ''}`,
        ]);
        return res.exitCode;
      }

      emit({ ok: false, error: `Unknown budget subcommand: ${sub}` }, jsonMode, [`Unknown budget subcommand: ${sub}`]);
      return 2;
    }

    if (cmd === 'task') {
      if (flags.help) return emitCommandHelp('task', jsonMode);
      if (!sub) {
        const payload = {
          ok: false,
          status: 'UNIMPLEMENTED',
          command: 'task',
          message: 'Bare "sp task" requires a subcommand; use validate|ready|list|transition|check-stall.',
        };
        emit(payload, jsonMode, [payload.message]);
        return 2;
      }

      const repoDir = resolveOptionalRepoDir(flags, jsonMode, `task ${sub}`);

      if (sub === 'validate') {
        const { graph } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'task validate');
        const res = validateTaskGraph(graph, { repoDir });
        emit(res, jsonMode, [
          `task validate: valid=${res.valid} nodes=${res.node_count} cycle=${res.cycle_detected} conflicts=${res.ownership_conflicts.length}`,
          ...res.errors.map((e) => `  ERROR [${e.code}] ${e.message}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'ready') {
        const { graph } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'task ready');
        const baseRef = requireNonEmptyFlag(flags, 'base', jsonMode, 'task ready');
        const res = computeReadyQueue(graph, { repoDir, baseRef });
        emit(res, jsonMode, [
          `task ready: graph=${res.graph_id || 'unknown'} ready=[${res.ready.join(', ')}]`,
          ...(res.errors || []).map((e) => `  ERROR [${e.code}] ${e.message}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'list') {
        const { graph } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'task list');
        const res = listTasks(graph, { repoDir });
        emit(res, jsonMode, [
          `task list: graph=${res.graph_id || 'unknown'} total=${res.node_count} ready=[${res.ready.join(', ')}]`,
          ...res.tasks.map((t) => `  ${t.id}: state=${t.state} owner=${t.owner || 'none'} branch=${t.branch}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'transition') {
        const { graph, graphPath } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'task transition');
        const effectiveRepoDir = inferGitRepoFromStateFile(repoDir, graphPath, flags.graph !== undefined);
        const id = requireNonEmptyFlag(flags, 'id', jsonMode, 'task transition');
        const to = requireNonEmptyFlag(flags, 'to', jsonMode, 'task transition');
        if (!id || !to) {
          const msg = 'task transition requires --id <task-id> and --to <state>';
          emit({ ok: false, error: msg }, jsonMode, [`Error: ${msg}`]);
          return 2;
        }
        const owner = requireNonEmptyFlag(flags, 'owner', jsonMode, 'task transition');
        const branch = requireNonEmptyFlag(flags, 'branch', jsonMode, 'task transition');
        const rawWorktree = flags.worktree !== undefined ? requireNonEmptyFlag(flags, 'worktree', jsonMode, 'task transition') : undefined;
        const worktree = rawWorktree === undefined ? undefined : rawWorktree === 'null' ? null : rawWorktree;
        const evidenceRef = requireNonEmptyFlag(flags, 'evidence', jsonMode, 'task transition');
        const receiptArg = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'task transition');
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'task transition');
        const ciArg = requireNonEmptyFlag(flags, 'ci', jsonMode, 'task transition');
        const trunk = requireNonEmptyFlag(flags, 'trunk', jsonMode, 'task transition');
        const baseRef = requireNonEmptyFlag(flags, 'base', jsonMode, 'task transition');
        const baseDirArg = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'task transition');
        const reason = requireNonEmptyFlag(flags, 'reason', jsonMode, 'task transition');
        const clearInvalidation = parseBooleanFlag(flags['clear-invalidation'], false);

        const res = transitionTask({
          graph,
          graphPath,
          id,
          to,
          owner,
          branch,
          worktree,
          evidenceRef,
          receiptPath: receiptArg,
          contractPath: contractArg,
          ciPath: ciArg,
          trunk,
          baseRef,
          repoDir: effectiveRepoDir,
          baseDir: baseDirArg,
          reason,
          clearInvalidation: Boolean(clearInvalidation),
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `task transition: ${res.id} ${res.previous_state} -> ${res.state} (saved ${res.graph_file || 'in-memory'})`
            : `task transition BLOCKED/FAILED (${res.id || id} stays ${res.state || 'unknown'}): ${res.error}`,
          ...(res.blockers || []).map((b) => `  BLOCKER: ${b}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'check-stall') {
        const { graph } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'task check-stall');
        const staleMsArg = requireNonEmptyFlag(flags, 'stale-ms', jsonMode, 'task check-stall');
        const ciArg = requireNonEmptyFlag(flags, 'ci', jsonMode, 'task check-stall');
        const nowArg = requireNonEmptyFlag(flags, 'now', jsonMode, 'task check-stall');
        const ciData = ciArg ? readJsonFile(ciArg, repoDir) : null;
        const res = detectWaitVsStall(graph, {
          ciData,
          stallThresholdMs: staleMsArg !== null ? Number(staleMsArg) : 300000,
          now: nowArg,
          repoDir,
        });
        emit(res, jsonMode, [
          res.error
            ? `task check-stall error: ${res.error}`
            : `task check-stall: stalled=${res.stalled.length} waiting=${res.waiting.length} active=${res.active.length}`,
          ...res.stalled.map((s) => `  STALLED: ${s.id} (owner=${s.owner || 'none'}, age=${s.heartbeat_age_ms}ms)`),
          ...res.waiting.map((w) => `  WAITING: ${w.id} (${w.reason})`),
        ]);
        return res.exitCode;
      }

      emit({ ok: false, error: `Unknown task subcommand: ${sub}` }, jsonMode, [`Unknown task subcommand: ${sub}`]);
      return 2;
    }

    if (cmd === 'graph') {
      if (flags.help) return emitCommandHelp('graph', jsonMode);
      if (!sub) {
        const payload = {
          ok: false,
          status: 'UNIMPLEMENTED',
          command: 'graph',
          message: 'Bare "sp graph" requires a subcommand; use validate|ready|status|invalidate|hold|reconcile.',
        };
        emit(payload, jsonMode, [payload.message]);
        return 2;
      }

      const repoDir = resolveOptionalRepoDir(flags, jsonMode, `graph ${sub}`);

      if (sub === 'validate') {
        const { graph } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'graph validate');
        const res = validateTaskGraph(graph, { repoDir });
        emit(res, jsonMode, [
          `graph validate: valid=${res.valid} nodes=${res.node_count} cycle=${res.cycle_detected} conflicts=${res.ownership_conflicts.length}`,
          ...res.errors.map((e) => `  ERROR [${e.code}] ${e.message}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'ready') {
        const { graph } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'graph ready');
        const baseRef = requireNonEmptyFlag(flags, 'base', jsonMode, 'graph ready');
        const res = computeReadyQueue(graph, { repoDir, baseRef });
        emit(res, jsonMode, [
          `graph ready: graph=${res.graph_id || 'unknown'} ready=[${res.ready.join(', ')}]`,
          ...(res.errors || []).map((e) => `  ERROR [${e.code}] ${e.message}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'status') {
        const { graph } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'graph status');
        const staleMsArg = requireNonEmptyFlag(flags, 'stale-ms', jsonMode, 'graph status');
        const ciArg = requireNonEmptyFlag(flags, 'ci', jsonMode, 'graph status');
        const nowArg = requireNonEmptyFlag(flags, 'now', jsonMode, 'graph status');
        const ciData = ciArg ? readJsonFile(ciArg, repoDir) : null;
        const res = getGraphStatus(graph, {
          ciData,
          stallThresholdMs: staleMsArg !== null ? Number(staleMsArg) : 300000,
          now: nowArg,
          repoDir,
        });
        emit(res, jsonMode, [
          res.error
            ? `graph status error: ${res.error}`
            : `graph status: graph=${res.graph_id || 'unknown'} valid=${res.valid} nodes=${res.node_count} ready=[${res.ready.join(', ')}] stalled=${res.stalled.length} waiting=${res.waiting.length}`,
          ...res.errors.map((e) => `  ERROR [${e.code}] ${e.message}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'invalidate') {
        const { graph, graphPath } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'graph invalidate');
        const id = requireNonEmptyFlag(flags, 'id', jsonMode, 'graph invalidate');
        if (!id) {
          const msg = 'graph invalidate requires --id <task-id>';
          emit({ ok: false, error: msg }, jsonMode, [`Error: ${msg}`]);
          return 2;
        }
        const reason = requireNonEmptyFlag(flags, 'reason', jsonMode, 'graph invalidate');
        const res = invalidateDownstream({ graph, graphPath, id, reason, dryRun });
        emit(res, jsonMode, [
          res.ok
            ? `graph invalidate: root=${res.target_id} invalidated=[${res.invalidated.join(', ')}] saved=${res.graph_file}`
            : `graph invalidate error: ${res.error}`,
        ]);
        return res.exitCode;
      }

      if (sub === 'hold') {
        const { graph, graphPath } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'graph hold');
        const reason = requireNonEmptyFlag(flags, 'reason', jsonMode, 'graph hold');
        const actor = requireNonEmptyFlag(flags, 'actor', jsonMode, 'graph hold') || 'orchestrator';
        const res = holdGraph({
          graph,
          graphPath,
          reason,
          release: Boolean(flags.release),
          actor,
          repoDir,
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `graph hold: held=${res.held} graph=${res.graph_id || 'unknown'} reason="${res.hold?.reason || ''}"`
            : `graph hold error: ${res.error}`,
        ]);
        return res.exitCode;
      }

      if (sub === 'reconcile') {
        const { graph, graphPath } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'graph reconcile');
        const effectiveRepoDir = inferGitRepoFromStateFile(repoDir, graphPath, flags.graph !== undefined);
        const baseDirArg = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'graph reconcile');
        const res = reconcileGraph(graph, { repoDir: effectiveRepoDir, baseDir: baseDirArg });
        if (dryRun) res.dry_run = true;
        emit(res, jsonMode, [
          `graph reconcile: reconciled=${res.reconciled} drifts=${res.drifts.length}`,
          ...res.drifts.map((d) => `  DRIFT [${d.code}] ${d.id}: ${d.message}`),
        ]);
        return res.exitCode;
      }

      emit({ ok: false, error: `Unknown graph subcommand: ${sub}` }, jsonMode, [`Unknown graph subcommand: ${sub}`]);
      return 2;
    }

    if (cmd === 'integration') {
      if (flags.help) return emitCommandHelp('integration', jsonMode);
      if (!sub) {
        const payload = {
          ok: false,
          status: 'UNIMPLEMENTED',
          command: 'integration',
          message: 'Bare "sp integration" requires a subcommand; use check|babysit|ship-stack|audit.',
        };
        emit(payload, jsonMode, [payload.message]);
        return 2;
      }

      const repoDir = resolveOptionalRepoDir(flags, jsonMode, `integration ${sub}`);

      if (sub === 'check' || sub === 'babysit') {
        const pr = requireNonEmptyFlag(flags, 'pr', jsonMode, `integration ${sub}`);
        const ghBin = requireNonEmptyFlag(flags, 'gh-bin', jsonMode, `integration ${sub}`);
        const rebaseCountArg = requireNonEmptyFlag(flags, 'rebase-count', jsonMode, `integration ${sub}`);
        const prHead = requireNonEmptyFlag(flags, 'pr-head', jsonMode, `integration ${sub}`);
        const trunk = requireNonEmptyFlag(flags, 'trunk', jsonMode, `integration ${sub}`) || 'main';
        const endpoint = requireNonEmptyFlag(flags, 'endpoint', jsonMode, `integration ${sub}`);
        const authority = requireNonEmptyFlag(flags, 'authority', jsonMode, `integration ${sub}`);
        const ciArg = requireNonEmptyFlag(flags, 'ci', jsonMode, `integration ${sub}`);
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, `integration ${sub}`);
        const receiptArg = requireNonEmptyFlag(flags, 'receipt', jsonMode, `integration ${sub}`);
        const baseDirArg = requireNonEmptyFlag(flags, 'base-dir', jsonMode, `integration ${sub}`);
        const verifierPath = requireNonEmptyFlag(flags, 'verifier-path', jsonMode, `integration ${sub}`);
        const verifierRevision = requireNonEmptyFlag(flags, 'verifier-rev', jsonMode, `integration ${sub}`);

        const opts = {
          repoDir,
          pr,
          ghBin,
          smartRebase: Boolean(flags['smart-rebase']),
          rebaseCount: rebaseCountArg ? Number(rebaseCountArg) : 0,
          prHead,
          trunk,
          endpoint,
          authority,
          ciPath: ciArg,
          contractPath: contractArg,
          receiptPath: receiptArg,
          baseDir: baseDirArg,
          verifierPath,
          verifierRevision,
        };
        const res = sub === 'babysit' ? babysitPR(opts) : checkIntegration(opts);
        emit(res, jsonMode, [
          `integration ${sub}: status=${res.status} ready=${res.ready} endpoint=${res.requested_endpoint || 'n/a'} allowed=${res.allowed_endpoint || 'n/a'} head_fresh=${res.head_fresh} trunk_drift=${res.trunk_drift} ci=${res.ci_status}`,
          ...(res.blockers || []).map((b) => `  BLOCKER: ${b}`),
          ...(res.warnings || []).map((w) => `  WARN: ${w}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'ship-stack') {
        const { graph } = resolveGraphArgAndLoad(flags, repoDir, jsonMode, 'integration ship-stack');
        const trunk = requireNonEmptyFlag(flags, 'trunk', jsonMode, 'integration ship-stack');
        const endpoint = requireNonEmptyFlag(flags, 'endpoint', jsonMode, 'integration ship-stack') || 'merge-ready';
        const authority = requireNonEmptyFlag(flags, 'authority', jsonMode, 'integration ship-stack');
        const ciArg = requireNonEmptyFlag(flags, 'ci', jsonMode, 'integration ship-stack');
        const baseDirArg = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'integration ship-stack');
        const res = shipStack({
          graph,
          repoDir,
          trunk,
          endpoint,
          authority,
          ciPath: ciArg,
          baseDir: baseDirArg,
        });
        if (dryRun) res.dry_run = true;
        emit(res, jsonMode, [
          `integration ship-stack: ready=${res.ready} order=[${(res.order || []).join(', ')}] ` +
            `candidates=[${(res.merge_order || []).map((n) => n.id).join(', ')}] pending=[${(res.pending || []).join(', ')}]` +
            (res.blocked_at ? ` blocked_at=${res.blocked_at}` : ''),
          ...(res.results || []).flatMap((r) => (r.blockers || []).map((b) => `  BLOCKER [${r.id}]: ${b}`)),
        ]);
        return res.exitCode;
      }

      if (sub === 'audit') {
        const trunk = requireNonEmptyFlag(flags, 'trunk', jsonMode, 'integration audit') || 'main';
        const mergeSha = requireNonEmptyFlag(flags, 'merge-sha', jsonMode, 'integration audit');
        const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'integration audit');
        const receiptArg = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'integration audit');
        const baseDirArg = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'integration audit');
        const res = postMergeAudit({
          repoDir,
          trunk,
          mergeSha,
          contractPath: contractArg,
          receiptPath: receiptArg,
          baseDir: baseDirArg,
        });
        emit(res, jsonMode, [
          `integration audit: ok=${res.ok} merged_into_trunk=${res.merged_into_trunk} trunk=${res.trunk}`,
          ...(res.blockers || []).map((b) => `  BLOCKER: ${b}`),
        ]);
        return res.exitCode;
      }

      emit({ ok: false, error: `Unknown integration subcommand: ${sub}` }, jsonMode, [`Unknown integration subcommand: ${sub}`]);
      return 2;
    }

    if (cmd === 'eval') {
      if (flags.help) return emitCommandHelp('eval', jsonMode);
      if (!sub) {
        const msg = 'Bare "sp eval" requires a subcommand; use run|list|baseline|ablate-prose.';
        emit({ ok: false, error: msg, command: 'eval' }, jsonMode, [msg]);
        return 2;
      }

      if (sub === 'ablate-prose') {
        const rootArg = requireNonEmptyFlag(flags, 'root', jsonMode, 'eval ablate-prose');
        const rootDir = rootArg ? path.resolve(rootArg) : DEFAULT_ROOT;
        const outPath = flags.out !== undefined ? requireNonEmptyFlag(flags, 'out', jsonMode, 'eval ablate-prose') : null;
        const strict = Boolean(flags.strict);
        const res = runProseAblation({ rootDir, outPath, dryRun, strict });
        emit(res, jsonMode, [
          res.error
            ? `Error: ${res.error}`
            : `eval ablate-prose: verdict=${res.verdict} armA=${res.arms.arm_a_full.estimated_tokens}tok armB=${res.arms.arm_b_router_plus_t0.estimated_tokens}tok (-${res.arms.arm_b_router_plus_t0.token_reduction_vs_full_pct}%) armC=${res.arms.arm_c_minimal_rule.estimated_tokens}tok (-${res.arms.arm_c_minimal_rule.token_reduction_vs_full_pct}%) candidates=${res.ablation_candidates_count}`,
        ]);
        return res.exitCode;
      }

      const { listEvals, runEvals } = await import('../tools/lib/eval-runner.mjs');
      const rootArg = requireNonEmptyFlag(flags, 'root', jsonMode, `eval ${sub}`);
      const rootDir = rootArg ? path.resolve(rootArg) : DEFAULT_ROOT;
      const tier = flags.tier !== undefined ? requireNonEmptyFlag(flags, 'tier', jsonMode, `eval ${sub}`) : 'all';
      const filter = flags.filter !== undefined ? requireNonEmptyFlag(flags, 'filter', jsonMode, `eval ${sub}`) : null;

      if (sub === 'list' || sub === 'run') {
        const scenariosPath = path.join(rootDir, 'evals', 'scenarios.json');
        if (fs.existsSync(rootDir) && fs.statSync(rootDir).isDirectory() && !fs.existsSync(scenariosPath)) {
          const msg = `Eval scenarios unavailable in "${rootDir}": missing evals/scenarios.json (lean single-host bundle excludes evals/).`;
          emit(
            { ok: false, verdict: 'BLOCKED', status: 'BLOCKED', command: 'eval', subcommand: sub, root: rootDir, error: msg },
            jsonMode,
            [`Error [BLOCKED]: ${msg}`],
          );
          return 2;
        }
      }

      if (sub === 'list') {
        const res = listEvals({ rootDir, tier, filter });
        if (!res.ok) {
          emit(res, jsonMode, [`Error: ${res.error}`]);
          return res.exitCode;
        }
        emit(res, jsonMode, [
          `eval list (tier=${res.tier}): ${res.total} scenario(s)`,
          ...res.scenarios.map((s) => `  ${s.id} [${s.tiers.join(',')}] ${s.title}`),
        ]);
        return 0;
      }

      if (sub === 'run') {
        const outPath = flags.out !== undefined ? requireNonEmptyFlag(flags, 'out', jsonMode, 'eval run') : null;
        const res = await runEvals({ rootDir, tier, filter, outPath: dryRun ? null : outPath });
        if (dryRun && outPath) {
          res.dry_run = true;
          res.would_write = path.resolve(outPath);
        }
        if (!res.ok && res.exitCode === 2) {
          emit(res, jsonMode, [`Error: ${res.error}`]);
          return 2;
        }
        emit(res, jsonMode, [
          `eval run (${res.tier}): ${res.ok ? 'PASS' : 'FAIL'} (total=${res.total}, passed=${res.passed}, failed=${res.failed}, skipped=${res.skipped})`,
          ...(res.out_path ? [`  saved=${res.out_path}`] : []),
          ...res.results
            .filter((r) => r.verdict !== 'PASS')
            .map((r) => `  FAIL ${r.eval_id}: ${r.failures.join('; ')}`),
        ]);
        return res.exitCode;
      }

      if (sub === 'baseline') {
        const inPath = flags.in !== undefined ? requireNonEmptyFlag(flags, 'in', jsonMode, 'eval baseline') : null;
        const outPath = flags.out !== undefined ? requireNonEmptyFlag(flags, 'out', jsonMode, 'eval baseline') : null;
        const targetBaselinePath = path.join(rootDir, 'evals', 'baseline-comparison.mjs');
        const defaultBaselinePath = path.join(DEFAULT_ROOT, 'evals', 'baseline-comparison.mjs');
        const modulePath = fs.existsSync(targetBaselinePath)
          ? targetBaselinePath
          : rootArg
            ? null
            : fs.existsSync(defaultBaselinePath)
              ? defaultBaselinePath
              : null;
        if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
          const msg = `Root directory does not exist: ${rootArg || rootDir}`;
          emit({ ok: false, verdict: 'BLOCKED', status: 'BLOCKED', command: 'eval', subcommand: 'baseline', root: rootDir, error: msg }, jsonMode, [`Error: ${msg}`]);
          return 2;
        }
        if (!modulePath) {
          const msg = `Eval baseline unavailable in "${rootDir}": missing evals/baseline-comparison.mjs (lean single-host bundle excludes evals/).`;
          emit(
            { ok: false, verdict: 'BLOCKED', status: 'BLOCKED', command: 'eval', subcommand: 'baseline', root: rootDir, error: msg },
            jsonMode,
            [`Error [BLOCKED]: ${msg}`],
          );
          return 2;
        }
        const { runBaselineComparison } = await import(pathToFileURL(modulePath).href);
        const res = runBaselineComparison({ rootDir, inPath, outPath: dryRun ? null : outPath });
        if (dryRun && outPath) {
          res.dry_run = true;
          res.would_write = path.resolve(outPath);
        }
        if (!res.ok && res.exitCode === 2) {
          emit(res, jsonMode, [`Error: ${res.error}`]);
          return 2;
        }
        emit(res, jsonMode, [
          `eval baseline: ${res.ok ? 'PASS' : 'FAIL'}`,
          ...Object.entries(res.variants || {}).map(([name, v]) =>
            v.executed === false
              ? `  ${name}: not-executed (accepted=${v.accepted_count}, reg_escape=${v.regression_escape}, cost=${v.metrics?.cost_usd})`
              : `  ${name}: accepted=${v.accepted_count}/${v.total_checks} (${v.accepted_rate}) reg_escape=${v.regression_escape} cost=${v.metrics?.cost_usd}`,
          ),
          ...(res.out_path ? [`  saved=${res.out_path}`] : []),
        ]);
        return res.exitCode ?? 0;
      }

      emit({ ok: false, error: `Unknown eval subcommand: ${sub}` }, jsonMode, [`Unknown eval subcommand: ${sub}`]);
      return 2;
    }

    if (cmd === 'garden') {
      if (flags.help) return emitCommandHelp('garden', jsonMode);
      if (!sub || sub !== 'audit') {
        const hint = 'node bin/sp.mjs garden audit --repo . --json';
        emit(
          { ok: false, error: `garden requires subcommand "audit" (got "${sub || '(none)'}")`, hint },
          jsonMode,
          [`Error: garden requires subcommand "audit"`, `Hint: ${hint}`],
        );
        return 2;
      }
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'garden audit');
      const sinceRef = requireNonEmptyFlag(flags, 'since', jsonMode, 'garden audit');
      // Fail closed: an unresolvable --since would silently audit nothing and report PASS.
      if (sinceRef !== null && !sinceRef.startsWith('-') && spawnSync('git', ['rev-parse', '--verify', '--quiet', `${sinceRef}^{commit}`], {
        cwd: repoDir || process.cwd(), stdio: 'ignore',
      }).status !== 0) {
        const error = `garden audit --since ref does not resolve to a commit: ${sinceRef}`;
        emit({ ok: false, verdict: 'BLOCKED', exitCode: 2, error }, jsonMode, [`Error: ${error}`]);
        return 2;
      }
      const outPath = requireNonEmptyFlag(flags, 'out', jsonMode, 'garden audit');
      const res = runGardenAudit({
        repoDir,
        diffOnly: Boolean(flags['diff-only']),
        sinceRef,
        outPath,
        saveQueue: Boolean(flags.save),
        dryRun,
      });
      emit(res, jsonMode, [
        `garden audit (${res.mode || 'repo'}): contagion=${res.summary?.contagion_total ?? 0} fault_clusters=${res.summary?.fault_cluster_count ?? 0} rule_gaps=${res.summary?.rule_enforcer_gap_count ?? 0}${res.queue_file ? ` queue=${res.queue_file}` : ''}`,
        ...(res.error ? [`  ERROR: ${res.error}`] : []),
      ]);
      return res.exitCode;
    }

    if (cmd === 'perf') {
      if (flags.help) return emitCommandHelp('perf', jsonMode);
      if (!sub || sub !== 'vet') {
        const hint = 'node bin/sp.mjs perf vet --report .stackpowers/perf-report.json --json';
        emit(
          { ok: false, error: `perf requires subcommand "vet" (got "${sub || '(none)'}")`, hint },
          jsonMode,
          ['Error: perf requires subcommand "vet"', `Hint: ${hint}`],
        );
        return 2;
      }
      const reportPath = requireNonEmptyFlag(flags, 'report', jsonMode, 'perf vet');
      if (!reportPath) {
        const hint = 'node bin/sp.mjs perf vet --report .stackpowers/perf-report.json --json';
        emit({ ok: false, error: 'perf vet requires --report <path>', hint }, jsonMode, [
          'Error: --report <path> is required',
          `Hint: ${hint}`,
        ]);
        return 2;
      }
      const res = vetPerfBenchmark({ reportPath });
      emit(res, jsonMode, [
        `perf vet: verdict=${res.verdict} exit=${res.exitCode}${res.stats ? ` medianA=${res.stats.median_a} medianB=${res.stats.median_b} speedup=${res.stats.speedup_ratio}x` : ''}`,
        ...(res.error ? [`  ERROR: ${res.error}`] : []),
        ...(res.reason ? [`  REASON: ${res.reason}`] : []),
        ...(res.violations || []).map((v) => `  VIOLATION [${v.code}] (${v.gate}) ${v.message}`),
      ]);
      return res.exitCode;
    }

    if (cmd === 'ketchup') {
      if (flags.help) return emitCommandHelp('ketchup', jsonMode);
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'ketchup');
      const contractPath = requireNonEmptyFlag(flags, 'contract', jsonMode, 'ketchup');
      const checkpointPath = requireNonEmptyFlag(flags, 'checkpoint', jsonMode, 'ketchup');
      const graphPath = requireNonEmptyFlag(flags, 'graph', jsonMode, 'ketchup');
      const receiptPath = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'ketchup');
      const outPath = requireNonEmptyFlag(flags, 'out', jsonMode, 'ketchup');
      const res = generateKetchupBrief({
        repoDir,
        contractPath,
        checkpointPath,
        graphPath,
        receiptPath,
        outPath,
        dryRun,
      });
      emit(res, jsonMode, [
        res.ok ? res.brief : `Error: ${res.error}`,
      ]);
      return res.exitCode;
    }

    if (cmd === 'swarm') {
      if (flags.help) return emitCommandHelp('swarm', jsonMode);
      const validSubs = new Set(['doctor', 'configure', 'explore', 'prepare', 'exec', 'run', 'status', 'cancel', 'recover', 'steer', 'merge']);
      if (!sub || !validSubs.has(sub)) {
        const hint = 'node bin/sp.mjs swarm doctor --repo . --json';
        emit(
          { ok: false, error: `swarm requires subcommand doctor|configure|explore|prepare|exec|run|status|cancel|recover|steer|merge (got "${sub || '(none)'}")`, hint },
          jsonMode,
          ['Error: swarm requires subcommand doctor|configure|explore|prepare|exec|run|status|cancel|recover|steer|merge', `Hint: ${hint}`],
        );
        return 2;
      }

      const repoDir = resolveOptionalRepoDir(flags, jsonMode, `swarm ${sub}`) || process.cwd();
      const graphPath = requireNonEmptyFlag(flags, 'graph', jsonMode, `swarm ${sub}`);
      const profilePath = requireNonEmptyFlag(flags, 'profile', jsonMode, `swarm ${sub}`);
      const worktreeRoot = requireNonEmptyFlag(flags, 'worktree-root', jsonMode, `swarm ${sub}`);
      const workerSpec = requireNonEmptyFlag(flags, 'worker', jsonMode, `swarm ${sub}`);
      const reviewerSpec = requireNonEmptyFlag(flags, 'reviewer', jsonMode, `swarm ${sub}`);
      const explorerSpec = requireNonEmptyFlag(flags, 'explorer', jsonMode, `swarm ${sub}`);
      const trustRepoProfile = Boolean(flags['trust-repo-profile']);

      if (sub === 'configure') {
        const scope = requireNonEmptyFlag(flags, 'scope', jsonMode, 'swarm configure') || 'user';
        const maxConc = parseIntFlag(flags, 'max-concurrency', jsonMode, 'swarm configure', { min: 1, max: 16 });
        const res = configureSwarmProfile({
          repoDir,
          scope,
          workerSpec,
          reviewerSpec,
          explorerSpec,
          maxConcurrency: maxConc,
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `swarm configure: scope=${res.scope} path=${res.profile_path} worker=${res.worker || 'unchanged'} reviewer=${res.reviewer || 'unchanged'} explorer=${res.explorer || 'unchanged'}${res.dry_run ? ' (dry-run)' : ''}`
            : `swarm configure: ERROR ${res.error}`,
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'explore') {
        const promptArg = requireNonEmptyFlag(flags, 'prompt', jsonMode, 'swarm explore');
        if (!promptArg) {
          emit({ ok: false, error: 'swarm explore requires --prompt "<question>"' }, jsonMode, [
            'Error: swarm explore requires --prompt "<question>"',
          ]);
          return 2;
        }
        const pathsArg = requireNonEmptyFlag(flags, 'paths', jsonMode, 'swarm explore');
        const maxBytes = parseIntFlag(flags, 'max-bytes', jsonMode, 'swarm explore', { min: 512, max: 8192 });
        const outArg = requireNonEmptyFlag(flags, 'out', jsonMode, 'swarm explore');
        const res = await exploreSwarm({
          repoDir,
          prompt: promptArg,
          paths: pathsArg ? pathsArg.split(',').map((s) => s.trim()).filter(Boolean) : [],
          explorerSpec,
          profilePath,
          trustRepoProfile,
          worktreeRoot,
          outPath: outArg,
          maxBytes: maxBytes ?? 2048,
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? (res.dry_run
                ? `swarm explore (dry-run): actor=${res.actor_id} (${res.harness}${res.model ? `:${res.model}` : ''}) head=${res.head_sha}`
                : `swarm explore: actor=${res.actor_id} (${res.byte_count}B)${res.out_path ? ` -> ${res.out_path}` : ''}\n${res.map || ''}`)
            : `swarm explore: FAILED (${res.code || res.status || 'error'}): ${res.error}`,
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'doctor') {
        const res = await runSwarmDoctor({
          repoDir,
          profilePath,
          trustRepoProfile,
          workerSpec,
          reviewerSpec,
          explorerSpec,
          live: Boolean(flags.live),
        });
        emit(res, jsonMode, [
          `swarm doctor: status=${res.status || (res.ok ? 'OK' : 'FAIL')}`,
          ...Object.entries(res.dispatch_capabilities || {}).map(
            ([k, v]) => `  ${k}: probe=${v.probe_status} available=${v.available}${v.version ? ` (${v.version})` : ''}`,
          ),
          ...(res.warnings || []).map((w) => `  WARN: ${w}`),
          ...(res.error ? [`  ERROR: ${res.error}`] : []),
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'prepare') {
        const maxConc = parseIntFlag(flags, 'max-concurrency', jsonMode, 'swarm prepare', { min: 1, max: 16 });
        const baseRef = requireNonEmptyFlag(flags, 'base', jsonMode, 'swarm prepare');
        const res = prepareSwarm({
          repoDir,
          graphPath,
          baseRef,
          profilePath,
          trustRepoProfile,
          workerSpec,
          reviewerSpec,
          maxConcurrency: maxConc,
          noPilot: Boolean(flags['no-pilot']),
          worktreeRoot,
          reset: Boolean(flags.reset),
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `swarm prepare: graph=${res.graph_id} pilot=${res.pilot_mode} prepared=${res.plans.length}/${res.ready_count}`
            : `swarm prepare: ERROR ${res.error || res.reason}`,
          ...(res.plans || []).map((p) => `  ${p.task_id}: actor=${p.actor_id} (${p.harness}) worktree=${p.worktree}`),
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'exec') {
        const taskId = requireNonEmptyFlag(flags, 'task', jsonMode, 'swarm exec');
        if (!taskId) {
          emit({ ok: false, error: 'swarm exec requires --task <id>' }, jsonMode, ['Error: swarm exec requires --task <id>']);
          return 2;
        }
        const role = requireNonEmptyFlag(flags, 'role', jsonMode, 'swarm exec') || 'worker-owner';
        const tier = requireNonEmptyFlag(flags, 'tier', jsonMode, 'swarm exec');
        const baseRef = requireNonEmptyFlag(flags, 'base', jsonMode, 'swarm exec');
        const res = await execSwarmTask({
          repoDir,
          graphPath,
          taskId,
          baseRef,
          role,
          tier,
          profilePath,
          trustRepoProfile,
          workerSpec,
          reviewerSpec,
          worktreeRoot,
          reset: Boolean(flags.reset),
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `swarm exec: task=${res.task_id} role=${res.role} state=${res.state || 'ok'}${res.verdict ? ` verdict=${res.verdict}` : ''}`
            : `swarm exec: task=${taskId} FAILED (${res.code || res.state || 'error'}): ${res.error || res.summary || 'failed'}`,
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'run') {
        const maxConc = parseIntFlag(flags, 'max-concurrency', jsonMode, 'swarm run', { min: 1, max: 16 });
        const maxRounds = parseIntFlag(flags, 'max-rounds', jsonMode, 'swarm run', { min: 1, max: 500 });
        const staggerMs = parseIntFlag(flags, 'stagger-ms', jsonMode, 'swarm run', { min: 0, max: 30000 });
        const backoffMs = parseIntFlag(flags, 'backoff-ms', jsonMode, 'swarm run', { min: 0, max: 60000 });
        const baseRef = requireNonEmptyFlag(flags, 'base', jsonMode, 'swarm run');
        const res = await runSwarm({
          repoDir,
          graphPath,
          baseRef,
          profilePath,
          trustRepoProfile,
          workerSpec,
          reviewerSpec,
          maxConcurrency: maxConc,
          staggerMs,
          backoffMs,
          noPilot: Boolean(flags['no-pilot']),
          maxRounds: maxRounds ?? 12,
          worktreeRoot,
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `swarm run: graph=${res.graph_id} all_accepted=${res.all_accepted} rounds=${res.rounds_completed} backoffs=${res.adaptive_backoffs || 0}`
            : `swarm run: graph=${res.graph_id || 'unknown'} held=${res.held || false} all_accepted=${res.all_accepted || false}${res.error ? ` error=${res.error}` : ''}`,
          ...(res.node_states || []).map((n) => `  ${n.id}: state=${n.state} owner=${n.owner || 'none'}`),
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'status') {
        const limit = parseIntFlag(flags, 'limit', jsonMode, 'swarm status', { min: 1, max: 1000 });
        const res = getSwarmStatus({
          repoDir,
          graphPath,
          limit: limit ?? 15,
        });
        const boardLines = res.ok && flags.board
          ? [
              `SWARM BOARD  graph=${res.graph_id}  rev=${res.graph_revision}  held=${res.held}  seq=${res.board_last_seq}  cost/PR=${res.budget?.cost_per_accepted_pr}`,
              'TASK                 STATE           LIVE         TURNS    ELAPSED  HARNESS/MODEL                    LAST EVENT',
              ...(res.board_rows || []).map((r) =>
                `${r.id.slice(0, 20).padEnd(20)} ${String(r.state).padEnd(15)} ${String(r.live_status).padEnd(12)} ${String(r.turns).padEnd(8)} ${String(r.elapsed_sec !== null ? `${r.elapsed_sec}s` : '-').padEnd(8)} ${`${r.harness}/${r.model}`.slice(0, 32).padEnd(32)} ${r.last_event}`,
              ),
            ]
          : [
              res.ok
                ? `swarm status: graph=${res.graph_id} rev=${res.graph_revision} held=${res.held} seq=${res.board_last_seq} cost_per_pr=${res.budget?.cost_per_accepted_pr}`
                : `swarm status: ERROR ${res.error}`,
              ...(res.nodes || []).map((n) => `  ${n.id}: ${n.state} owner=${n.owner || 'none'} branch=${n.branch}`),
            ];
        emit(res, jsonMode, boardLines);
        return res.exitCode ?? 0;
      }

      if (sub === 'cancel') {
        const taskId = requireNonEmptyFlag(flags, 'task', jsonMode, 'swarm cancel');
        if (!taskId) {
          emit({ ok: false, error: 'swarm cancel requires --task <id>' }, jsonMode, ['Error: swarm cancel requires --task <id>']);
          return 2;
        }
        const dispatchIdArg = requireNonEmptyFlag(flags, 'dispatch-id', jsonMode, 'swarm cancel');
        const reasonArg = requireNonEmptyFlag(flags, 'reason', jsonMode, 'swarm cancel') || 'Canceled by orchestrator';
        const res = cancelSwarmTask({
          repoDir,
          graphPath,
          taskId,
          dispatchId: dispatchIdArg,
          reason: reasonArg,
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `swarm cancel: task=${res.task_id} state=${res.state || res.target_state} killed_pid=${res.killed_pid || res.would_kill_pid || 'none'}`
            : `swarm cancel: ERROR ${res.error}`,
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'recover') {
        const taskId = requireNonEmptyFlag(flags, 'task', jsonMode, 'swarm recover');
        if (!taskId) {
          emit({ ok: false, error: 'swarm recover requires --task <id>' }, jsonMode, ['Error: swarm recover requires --task <id>']);
          return 2;
        }
        const roleArg = requireNonEmptyFlag(flags, 'role', jsonMode, 'swarm recover') || 'auto';
        const reasonArg = requireNonEmptyFlag(flags, 'reason', jsonMode, 'swarm recover') || 'Recovered stale claim after process death';
        const res = recoverSwarmTask({
          repoDir,
          graphPath,
          taskId,
          role: roleArg,
          reason: reasonArg,
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `swarm recover: task=${res.task_id} recovered=${res.recovered} state=${res.state || res.target_state}${res.dead_pid ? ` dead_pid=${res.dead_pid}` : ''}`
            : `swarm recover: BLOCKED (${res.code || 'error'}): ${res.error}`,
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'steer') {
        const taskId = requireNonEmptyFlag(flags, 'task', jsonMode, 'swarm steer');
        const noteArg = requireNonEmptyFlag(flags, 'note', jsonMode, 'swarm steer');
        if (!taskId || !noteArg) {
          emit({ ok: false, error: 'swarm steer requires --task <id> and --note "<instruction>"' }, jsonMode, [
            'Error: swarm steer requires --task <id> and --note "<instruction>"',
          ]);
          return 2;
        }
        const res = steerSwarmTask({
          repoDir,
          graphPath,
          taskId,
          note: noteArg,
          cancelActive: !Boolean(flags['no-cancel']),
          dryRun,
        });
        emit(res, jsonMode, [
          res.ok
            ? `swarm steer: task=${res.task_id} state=${res.state} canceled=${res.canceled || false} note="${res.note}"`
            : `swarm steer: ERROR ${res.error}`,
        ]);
        return res.exitCode ?? 0;
      }

      if (sub === 'merge') {
        const targetBranch = requireNonEmptyFlag(flags, 'target', jsonMode, 'swarm merge');
        const authority = requireNonEmptyFlag(flags, 'authority', jsonMode, 'swarm merge');
        const ciPath = requireNonEmptyFlag(flags, 'ci', jsonMode, 'swarm merge');
        const res = mergeSwarm({
          repoDir,
          graphPath,
          targetBranch,
          authority,
          ciPath,
          profilePath,
          trustRepoProfile,
          dryRun,
          cleanupWorktrees: flags['no-cleanup'] ? false : undefined,
        });
        emit(res, jsonMode, [
          res.ok
            ? `swarm merge: target=${res.target_branch} ` + (res.dry_run
                ? `dry-run planned=${res.merge_order.length}${res.reconcile_order?.length ? ` reconcile=${res.reconcile_order.length}` : ''} pending=[${res.pending.join(', ')}]`
                : `merged=${res.merged_count}${res.reconciled_count ? ` reconciled=${res.reconciled_count}` : ''} pending=[${res.pending.join(', ')}] stack_landed=${res.stack_landed}`)
            : `swarm merge: BLOCKED (${res.code || 'error'}): ${res.error}`,
        ]);
        return res.exitCode ?? 0;
      }
    }

    if (cmd === 'pr-packet') {
      if (flags.help) return emitCommandHelp('pr-packet', jsonMode);
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'pr-packet');
      const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'pr-packet');
      const receiptArg = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'pr-packet');
      const receiptsArg = requireNonEmptyFlag(flags, 'receipts', jsonMode, 'pr-packet');
      const prHead = requireNonEmptyFlag(flags, 'pr-head', jsonMode, 'pr-packet');
      const diffBase = requireNonEmptyFlag(flags, 'diff-base', jsonMode, 'pr-packet');
      const baseDir = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'pr-packet');
      const outArg = requireNonEmptyFlag(flags, 'out', jsonMode, 'pr-packet');
      if (!contractArg || (!receiptArg && !receiptsArg)) {
        emit({ ok: false, error: 'pr-packet requires --contract <path> and --receipt or --receipts' }, jsonMode, [
          'Error: pr-packet requires --contract <path> and --receipt or --receipts',
        ]);
        return 2;
      }
      const res = buildPrPacket({
        contractPath: resolveRepoRelativePath(contractArg, repoDir),
        receiptPath: receiptArg ? resolveRepoRelativePath(receiptArg, repoDir) : null,
        receiptsPath: receiptsArg ? resolveRepoRelativePath(receiptsArg, repoDir) : null,
        repoDir: repoDir || process.cwd(),
        prHead: prHead || null,
        diffBase: diffBase || null,
        baseDir: baseDir ? path.resolve(baseDir) : null,
      });
      if (outArg && !dryRun) {
        const absOut = path.resolve(outArg);
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, res.markdown, 'utf8');
        res.out_path = absOut;
      }
      emit(res, jsonMode, [res.markdown.trimEnd()]);
      return res.exitCode;
    }

    if (cmd === 'ci-gate') {
      if (flags.help) return emitCommandHelp('ci-gate', jsonMode);
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'ci-gate');
      const prHead = requireNonEmptyFlag(flags, 'pr-head', jsonMode, 'ci-gate');
      const contractArg = requireNonEmptyFlag(flags, 'contract', jsonMode, 'ci-gate');
      const receiptsArg = requireNonEmptyFlag(flags, 'receipts', jsonMode, 'ci-gate');
      const receiptArg = requireNonEmptyFlag(flags, 'receipt', jsonMode, 'ci-gate');
      const diffBase = requireNonEmptyFlag(flags, 'diff-base', jsonMode, 'ci-gate');
      const baseDir = requireNonEmptyFlag(flags, 'base-dir', jsonMode, 'ci-gate');
      const res = evaluateCiGate({
        prHead,
        contractPath: contractArg ? resolveRepoRelativePath(contractArg, repoDir) : null,
        receiptsPath: (receiptsArg || receiptArg) ? resolveRepoRelativePath(receiptsArg || receiptArg, repoDir) : null,
        repoDir: repoDir || process.cwd(),
        diffBase: diffBase || null,
        baseDir: baseDir ? path.resolve(baseDir) : null,
      });
      emit(res, jsonMode, [
        res.markdown ? res.markdown.trimEnd() : `ci-gate: ${res.verdict} ${JSON.stringify(res.violations)}`,
      ]);
      return res.exitCode;
    }

    if (cmd === 'trace') {
      if (flags.help) return emitCommandHelp('trace', jsonMode);
      if (sub !== 'summary') {
        emit({ ok: false, error: 'trace requires subcommand "summary"' }, jsonMode, [
          'Error: trace requires subcommand "summary" (sp trace summary [--repo <dir>] [--run <id>] [--json])',
        ]);
        return 2;
      }
      const repoDir = resolveOptionalRepoDir(flags, jsonMode, 'trace summary') || process.cwd();
      const runId = requireNonEmptyFlag(flags, 'run', jsonMode, 'trace summary') || null;
      const res = summarizeTrace(repoDir, { runId });
      emit(res, jsonMode, [
        `trace summary: events=${res.event_count} premise_locks=${res.premise_locks} verifier_runs=${res.verifier.runs} avg_ms=${res.verifier.avg_duration_ms} cost_usd=${res.total_cost_usd}`,
      ]);
      return res.exitCode;
    }

    emit({ ok: false, error: `Unknown command: ${cmd}` }, jsonMode, [`Unknown command: ${cmd}`, usageText()]);
    return 2;
  } catch (err) {
    if (err instanceof ReportedUsageError) return 2;
    emit({ ok: false, exitCode: 2, error: err.message }, jsonMode, [`Error: ${err.message}`]);
    return 2;
  }
}

// Let Node flush pending output, including slow pipes, before exiting.
process.exitCode = await main();
