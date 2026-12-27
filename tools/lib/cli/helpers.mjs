import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateGate } from '../gate.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_ROOT = path.resolve(__dirname, '..', '..', '..');

export const FUTURE_COMMANDS = new Set([]);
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
  'tree-equivalence',
  'archive',
  'update-feature-map',
  'no-open',
  'once',
]);

const REPEATABLE_FLAGS = new Set(['allow-paths', 'denied-paths']);

export function parseArgs(argv) {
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

export function readJsonFile(filePath, baseDir = null) {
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
export function resolveRepoRelativePath(rawPath, repoDir) {
  const fromCwd = path.resolve(rawPath);
  if (path.isAbsolute(rawPath) || !repoDir) return fromCwd;
  const fromRepo = path.resolve(repoDir, rawPath);
  return fs.existsSync(fromRepo) || !fs.existsSync(fromCwd) ? fromRepo : fromCwd;
}

// Nested argument helpers already emitted the command-specific error before unwinding.
export class ReportedUsageError extends Error {}

export function resolveOptionalRepoDir(flags, jsonMode, cmdName) {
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

export function requireNonEmptyFlag(flags, name, jsonMode, cmdName) {
  if (flags[name] === undefined) return null;
  if (typeof flags[name] !== 'string' || !flags[name].trim()) {
    emit({ ok: false, error: `${cmdName} --${name} requires a non-empty value` }, jsonMode, [
      `Error: --${name} requires a non-empty value`,
    ]);
    throw new ReportedUsageError();
  }
  return flags[name].trim();
}

export function parseIntFlag(flags, name, jsonMode, cmdName, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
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

export function parseBooleanFlag(value, defaultValue = false) {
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

export const COMMAND_EXAMPLES = {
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
    'sp verify scaffold --surface cli --id smoke --update-feature-map --repo . --dry-run --json',
    'sp verify run --driver verify/run.mjs --negative-control verify/bad.mjs --out .stackpowers/receipt.json --json',
    'sp verify fault-probe --driver verify/test_app.py --runtime python --mode base-red --repo . --json',
    'sp verify check-drift --feature-map .stackpowers/feature-map.json --repo . --json',
    'sp verify statechart-check --model verify/model.json --max-states 10000 --bridge off --json',
    'sp verify bisect-polluter --target tests/failing.test.mjs --dir tests --dry-run --json',
  ],
  plan: [
    'sp plan init --repo . --dry-run --json',
    'sp plan validate --plan .stackpowers/plan.json --contract .stackpowers/contract.json --json',
    'sp plan to-graph --plan .stackpowers/plan.json --out .stackpowers/task-graph.json --json',
    'sp plan preview --plan .stackpowers/plan.json --no-open --once --json',
  ],
  arena: [
    'sp arena prepare --candidates a,b --repo . --dry-run --json',
    'sp arena evaluate --arena <id> --driver "node --test" --repo . --json',
    'sp arena cleanup --arena <id> --repo . --json',
  ],
  learn: [
    'sp learn add --kind forbidden-pattern --pattern "eval\\\\(" --message "Avoid eval" --positive-sample "eval(x)" --negative-sample "parse(x)" --repo . --dry-run --json',
    'sp learn list --repo . --json',
    'sp learn verify --repo . --json',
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
    'sp trace diagnose --repo . --json',
    'sp trace diagnose --repo . --run <id> --transcript session.jsonl --out .stackpowers/diagnosis.json --json',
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

export function emitCommandHelp(cmd, jsonMode) {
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

export function emit(result, jsonMode, humanLines = []) {
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const line of humanLines) {
      process.stdout.write(`${line}\n`);
    }
  }
}

export function usageText() {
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
    '  contract init --prompt <text> [--repo <dir>] [--id <id>] [--owner <name>] [--host <name>] [--out <path>] [--route <route>] [--endpoint <ep>] [--allow-paths <csv>] [--denied-paths <csv>] [--driver <cmd>] [--rigor <level>] [--save-readonly] [--tree-equivalence] [--dry-run] [--json]',
    '  contract revise --approved-by <actor> [--repo <dir>] [--contract <path>] [--goal <text>] [--endpoint <ep>] [--allow-write <bool>] [--allow-merge <bool>] [--allow-deploy <bool>] [--allowed-paths <csv>] [--denied-paths <csv>] [--reason <text>] [--dry-run] [--json]',
    '  contract close [--repo <dir>] [--contract <path>] [--receipt <path>] [--reason <text>] [--archive] [--force] [--dry-run] [--json]',
    '  evidence create --contract-id <id> --verifier-id <id> --scenario <name> --command <cmd> --exit-status <n> --expected <text> --observed <text> --verdict <PASS|FAIL|INCONCLUSIVE|BLOCKED> --actor <name> [--contract <path>] [--contract-revision <n>] [--artifact-kind <kind>] [--artifact-identity <id>] [--verifier-revision <rev>] [--verifier-path <p>] [--properties <csv>] [--environment <text>] [--artifacts <csv>] [--repo <dir>] [--base-dir <dir>] [--out <path>] [--dry-run] [--json]',
    '  evidence validate --receipt <path> [--base-dir <dir>] [--json]',
    '  evidence check-freshness --receipt <path> [--contract <path>] [--repo <dir>] [--base-dir <dir>] [--head <sha>] [--verifier-path <p>] [--verifier-rev <rev>] [--json]',
    '  gate evaluate --contract <path> (--receipt <path> | --receipts <dir|a,b>) [--repo <dir>] [--head <sha>] [--diff <path>] [--diff-base <ref>] [--history <path>] [--verifier-path <p>] [--verifier-rev <rev>] [--approved-by <actor>] [--base-dir <dir>] [--json]',
    '  scope review --contract <path> [--base <ref>] [--head <ref>] [--repo <dir>] [--diff <path>] [--json]',
    '  verify scaffold [--surface <cli|api|ui|db|library>] [--id <id>] [--out <path>] [--update-feature-map] [--force] [--repo <dir>] [--dry-run] [--json]',
    '  verify run [--driver <path>] [--runtime <node|python|go|cargo|pwsh|sh|exec>] [--doctor <path>] [--cleanup <path>] [--negative-control <path>] [--contract <path>] [--feature-map <path>] [--repo <dir>] [--out <path>] [--surface <id|all>] [--run <id>] [--actor <name>] [--scenario <name>] [--dry-run] [--json]',
    '  verify fault-probe --driver <path> [--runtime <rt>] [--mode <auto|base-red|negative-control|hunk-revert>] [--route <route>] [--base <ref>] [--negative-control <path>] [--unauthorized-probe] [--contract <path>] [--repo <dir>] [--json]',
    '  verify check-drift --feature-map <path> [--receipt <path>] [--since <sha>] [--repo <dir>] [--json]',
    '  verify statechart-check --model <path> [--mermaid <path>] [--emit-mermaid <path>] [--replay-driver <path>] [--require-replay] [--max-states <n>] [--bridge <off|auto|tlc|lean>] [--tla-cfg <path>] [--repo <dir>] [--dry-run] [--json]',
    '  verify bisect-polluter --target <testFile> (--candidates <csv> | --dir <dir>) [--cmd <runner>] [--repo <dir>] [--timeout-ms <n>] [--dry-run] [--json]',
    '  plan init [--repo <dir>] [--contract <path>] [--out <path>] [--design <path>] [--dry-run] [--json]',
    '  plan validate [--repo <dir>] [--plan <path>] [--contract <path>] [--json]',
    '  plan to-graph [--repo <dir>] [--plan <path>] [--contract <path>] [--out <path>] [--trunk <branch>] [--dry-run] [--json]',
    '  plan preview [--repo <dir>] [--file <path> | --plan <path>] [--host <addr>] [--port <n>] [--no-open] [--once] [--dry-run] [--json]',
    '  arena prepare --candidates <a,b[,c]> [--id <id>] [--repo <dir>] [--dry-run] [--json]',
    '  arena evaluate --arena <id|path> [--contract <path>] [--driver <cmd>] [--perf-cmd <cmd>] [--trials <n>] [--out <path>] [--repo <dir>] [--dry-run] [--json]',
    '  arena cleanup --arena <id|path> [--repo <dir>] [--dry-run] [--json]',
    '  learn add --kind <layer-boundary|forbidden-package|canonical-helper|forbidden-pattern> [--id <id>] [--from-glob <g>] [--forbid-import <g>] [--package <name>] [--pattern <re>] [--prefer <text>] [--glob <g>] [--message <text>] [--positive-sample <s>] [--negative-sample <s>] [--repo <dir>] [--dry-run] [--json]',
    '  learn list [--repo <dir>] [--json]',
    '  learn verify [--diff-base <ref>] [--contract <path>] [--repo <dir>] [--json]',
    '  checkpoint save [--file <path>] [--in <path>] [--contract <path>] [--repo <dir>] [--md <path>] [--owner <name>] [--branch <name>] [--stage <stage>] [--next-step <text>] [--dry-run] [--json]',
    '  checkpoint load [--file <path>] [--repo <dir>] [--json]',
    '  checkpoint reconcile [--file <path>] [--repo <dir>] [--contract <path>] [--base-dir <dir>] [--strict] [--json]',
    '  context compile --task <id> [--checkpoint <path>] [--contract <path>] [--graph <path>] [--ledger <path>] [--repo <dir>] [--max-bytes <n>] [--max-tokens <n>] [--out <path>] [--dry-run] [--json]',
    '  context recall [--checkpoint <path>] [--contract <path>] [--repo <dir>] [--query <text>] [--section <name>] [--max-bytes <n>] [--git] [--symbol <fn>] [--path <file>] [--max-commits <n>] [--json]',
    '  context pack [--repo <dir>] [--contract <path>] [--checkpoint <path>] [--receipt <path>] [--history <path>] [--max-tokens <n>] [--json]',
    '  pr-packet --contract <path> (--receipt <path> | --receipts <dir|a,b>) [--repo <dir>] [--pr-head <sha>] [--diff-base <ref>] [--base-dir <dir>] [--out <path>] [--json]',
    '  ci-gate --pr-head <sha> --contract <path> --receipts <dir|a,b> [--repo <dir>] [--diff-base <ref>] [--base-dir <dir>] [--json]',
    '  trace summary [--repo <dir>] [--run <id>] [--json]',
    '  trace diagnose [--repo <dir>] [--run <id>] [--transcript <path>] [--out <path>] [--json]',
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

export function inferGitRepoFromStateFile(explicitRepoDir, stateFilePath, hasExplicitFileFlag = false) {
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

export function resolveGraphArgAndLoad(flags, repoDir, jsonMode, cmdLabel) {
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

export const CONTRACT_ENDPOINTS = ['explain', 'plan', 'review', 'implement-and-verify', 'accepted', 'merge-ready', 'merged', 'deployed'];
export const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
