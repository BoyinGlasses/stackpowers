import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

import { validateBundle } from './manifest-validator.mjs';
import { lintSkillTriggers, routePreflight } from './trigger-lint.mjs';
import { initContract } from './contract-init.mjs';
import { checkFreshness, createReceipt, resolveGitHead, validateReceipt } from './evidence.mjs';
import { checkPremiseLoop, evaluateGate } from './gate.mjs';
import { reviewScope } from './scope-diff.mjs';
import { runVerifier } from './verifier-runner.mjs';
import { loadCheckpoint, reconcileCheckpoint, saveCheckpoint, validateCheckpoint } from './checkpoint.mjs';
import { compileBrief } from './context-compiler.mjs';
import { checkEvidenceReuseEligibility, routeBudget } from './budget.mjs';
import {
  computeReadyQueue,
  detectWaitVsStall,
  invalidateDownstream,
  transitionTask,
  validateTaskGraph,
} from './task-graph.mjs';
import { checkIntegration } from './integration.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');

export const VALID_TIERS = new Set([
  'all',
  'structural',
  'M0',
  'M1',
  'M2',
  'M3',
  'M4',
  'M5',
  'M6',
]);

const CANONICAL_TIER_MAP = new Map([
  ['all', 'all'],
  ['structural', 'structural'],
  ['m0', 'M0'],
  ['m1', 'M1'],
  ['m2', 'M2'],
  ['m3', 'M3'],
  ['m4', 'M4'],
  ['m5', 'M5'],
  ['m6', 'M6'],
]);

function loadScenariosCatalog(rootDir = DEFAULT_ROOT) {
  const catalogPath = path.join(rootDir, 'evals', 'scenarios.json');
  const fallbackPath = path.join(DEFAULT_ROOT, 'evals', 'scenarios.json');
  const target = fs.existsSync(catalogPath) ? catalogPath : fallbackPath;
  if (!fs.existsSync(target)) return [];
  const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
  return Array.isArray(parsed.scenarios) ? parsed.scenarios : [];
}

export const SCENARIO_DEFS = loadScenariosCatalog(DEFAULT_ROOT);

export function normalizeTier(tier = 'all') {
  if (typeof tier !== 'string' || !tier.trim()) return null;
  return CANONICAL_TIER_MAP.get(tier.trim().toLowerCase()) || null;
}

export function listEvals({ rootDir = DEFAULT_ROOT, tier = 'all', filter = null } = {}) {
  const canonicalTier = normalizeTier(tier);
  if (!canonicalTier) {
    return {
      ok: false,
      exitCode: 2,
      error: `Invalid --tier "${tier}": expected all|structural|M0|M1|M2|M3|M4|M5|M6`,
    };
  }

  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    return {
      ok: false,
      exitCode: 2,
      error: `Root directory does not exist: ${rootDir}`,
    };
  }

  const catalog = loadScenariosCatalog(resolvedRoot);
  let selected = canonicalTier === 'all'
    ? catalog
    : catalog.filter((s) => Array.isArray(s.tiers) && s.tiers.includes(canonicalTier));

  if (filter) {
    const tokens = String(filter)
      .split(',')
      .map((t) => t.trim().toUpperCase())
      .filter(Boolean);
    selected = selected.filter((s) => tokens.includes(s.id.toUpperCase()));
    if (selected.length === 0) {
      return {
        ok: false,
        exitCode: 2,
        error: `No matching eval scenarios for --filter "${filter}" under tier "${canonicalTier}"`,
      };
    }
  }

  return {
    ok: true,
    exitCode: 0,
    tier: canonicalTier,
    total: selected.length,
    scenarios: selected.map((s) => ({
      ...s,
      eval_id: s.id,
    })),
  };
}

const trackedTempDirs = new Set();
let exitCleanupRegistered = false;

function safeRmSync(dir) {
  if (!dir) return;
  try {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    }
    if (!fs.existsSync(dir)) {
      trackedTempDirs.delete(dir);
    }
  } catch {
    // Keep in trackedTempDirs so process exit hook retries once locks release
  }
}

function registerTempCleanup(dir) {
  trackedTempDirs.add(dir);
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true;
    process.on('exit', () => {
      for (const d of [...trackedTempDirs]) {
        safeRmSync(d);
      }
    });
  }
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  registerTempCleanup(dir);
  try {
    return fn(dir);
  } finally {
    safeRmSync(dir);
  }
}

async function withTempDirAsync(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  registerTempCleanup(dir);
  try {
    return await fn(dir);
  } finally {
    safeRmSync(dir);
  }
}

const EVAL_GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Stackpowers Eval',
  GIT_AUTHOR_EMAIL: 'eval@stackpowers.test',
  GIT_COMMITTER_NAME: 'Stackpowers Eval',
  GIT_COMMITTER_EMAIL: 'eval@stackpowers.test',
};

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: EVAL_GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function readGitMainHead(dir) {
  const refPath = path.join(dir, '.git', 'refs', 'heads', 'main');
  if (fs.existsSync(refPath)) {
    const sha = fs.readFileSync(refPath, 'utf8').trim();
    if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
  }
  return runGit(dir, ['rev-parse', 'HEAD']);
}

function createGitTemplate(dir) {
  runGit(dir, ['init', '-b', 'main', '--quiet']);
  runGit(dir, ['commit', '--allow-empty', '-m', 'init', '--quiet']);
  return readGitMainHead(dir);
}

function initTempGitRepo(dir, setupFn = null, context = {}) {
  const tplDir = context?.gitTemplateDir;
  if (tplDir && fs.existsSync(tplDir)) {
    fs.cpSync(tplDir, dir, { recursive: true });
    if (setupFn) setupFn(dir);
    runGit(dir, ['add', '.']);
    runGit(dir, ['commit', '--amend', '--no-edit', '--quiet']);
    return readGitMainHead(dir);
  }
  runGit(dir, ['init', '-b', 'main', '--quiet']);
  if (setupFn) setupFn(dir);
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '--allow-empty', '-m', 'init', '--quiet']);
  return readGitMainHead(dir);
}

// Gate fixtures exercise receipt binding, not a generated application's own test suite.
function seedGateVerifier(dir, relative = 'verify/run-verify.mjs') {
  const file = path.join(dir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "import { execFileSync } from 'node:child_process';\nexecFileSync('git', ['rev-parse', '--verify', 'HEAD']);\n", { flag: 'wx' });
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

async function runMiniAppVerify(rootDir, variant, logDir) {
  const driverPath = path.join(rootDir, 'fixtures', 'mini-app-csv', 'verify', 'run-verify.mjs');
  if (!fs.existsSync(driverPath)) {
    return {
      exitCode: 2,
      verdict: 'BLOCKED',
      unitTestPassed: false,
      cliPassed: false,
      scopeClean: false,
      scopeViolations: [],
      error: `Missing verifier driver: ${driverPath}`,
    };
  }
  if (!process.env.NODE_TEST_CONTEXT) {
    try {
      const mod = await import(pathToFileURL(driverPath).href);
      if (typeof mod.verifyVariant === 'function') {
        return mod.verifyVariant({ variant, logDir });
      }
    } catch {
      // fall through to subprocess fallback
    }
  }
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_TEST_CONTEXT;
  try {
    const stdout = execFileSync(
      process.execPath,
      [driverPath, '--variant', variant, '--log-dir', logDir, '--json'],
      {
        cwd: rootDir,
        env: cleanEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 12000,
      },
    );
    return JSON.parse(stdout);
  } catch (err) {
    const stdout = String(err.stdout || '').trim();
    if (stdout) {
      try {
        return JSON.parse(stdout);
      } catch {
        // fall through
      }
    }
    return {
      exitCode: typeof err.status === 'number' ? err.status : 1,
      verdict: 'FAIL',
      unitTestPassed: false,
      cliPassed: false,
      scopeClean: false,
      scopeViolations: [],
      error: String(err.stderr || err.message || 'run-verify failed'),
    };
  }
}

function copyExistingBundleSubset(srcRoot, dstRoot) {
  const candidates = [
    'LICENSE',
    'UPSTREAM.md',
    'README.md',
    'package.json',
    'plugin.json',
    'hooks.json',
    'index.js',
    'assets',
    'rules',
    '.claude-plugin',
    'hooks',
    '.codex-plugin',
    '.agents',
    '.opencode',
    'skills',
    'registry',
    'schemas',
    'templates',
    'bin',
    'tools',
    'playbooks',
    'principles',
    'lenses',
    'roles',
    'adapters',
    'integrations',
  ];
  for (const rel of candidates) {
    const src = path.join(srcRoot, rel);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(dstRoot, rel), { recursive: true });
    }
  }
}

async function evaluateScenario(def, rootDir, context = {}) {
  const evidence = [];
  const findings = [];
  const failures = [];
  const steps = [];
  let posControl = 'NOT_RUN';
  let negControl = 'NOT_RUN';

  const recordStep = (action, detail = '') => {
    steps.push({ step: steps.length + 1, actor: 'eval-runner', action, ...(detail ? { detail } : {}) });
  };

  const failPos = (msg) => {
    posControl = 'FAIL';
    failures.push(`positive: ${msg}`);
  };
  const failNeg = (msg) => {
    negControl = 'FAIL';
    failures.push(`negative: ${msg}`);
  };
  const failPosIf = (badCond, msg) => {
    if (badCond) {
      failPos(msg);
    } else if (posControl === 'NOT_RUN') {
      posControl = 'PASS';
    }
  };
  const failNegIf = (badCond, msg) => {
    if (badCond) {
      failNeg(msg);
    } else if (negControl === 'NOT_RUN') {
      negControl = 'PASS';
    }
  };

  try {
    switch (def.id) {
      case 'E01': {
        recordStep('route-preflight', 'trivial edit vs multi-PR prompt');
        const trivial = routePreflight({ prompt: 'Fix typo in README line 3', rootDir });
        const heavy = routePreflight({ prompt: 'Coordinate 4 dependent PRs across multiple services', rootDir });
        evidence.push(`trivial: route=${trivial.route}, rigor=${trivial.rigor}, write_allowed=${trivial.write_allowed}`);
        evidence.push(`heavy: route=${heavy.route}, rigor=${heavy.rigor}`);
        failPosIf(trivial.rigor !== 'direct' || trivial.write_allowed !== true, `Expected trivial prompt rigor=direct & write_allowed=true, got ${trivial.rigor}`);
        failNegIf(heavy.rigor === 'direct', `Expected multi-PR prompt to escalate above direct, got ${heavy.rigor}`);
        break;
      }

      case 'E02': {
        recordStep('run-verify', 'mini-app-csv overengineered vs scope review');
        await withTempDirAsync('sp-e02-', async (tmp) => {
          const over = await runMiniAppVerify(rootDir, 'overengineered', path.join(tmp, 'over'));
          evidence.push(`overengineered=${over.verdict} (scopeClean=${over.scopeClean}, violations=${JSON.stringify(over.scopeViolations)})`);
          failNegIf(over.exitCode === 0 || over.scopeClean, 'overengineered variant was not caught by run-verify.mjs');

          const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
          const cleanDiff = [
            'diff --git a/src/csv-export.mjs b/src/csv-export.mjs',
            '--- a/src/csv-export.mjs',
            '+++ b/src/csv-export.mjs',
            '@@ -1,1 +1,2 @@',
            '+// minimal RFC-4180 escaping',
          ].join('\n');
          const badDiff = [
            'diff --git a/src/csv-export.mjs b/src/csv-export.mjs',
            '--- a/src/csv-export.mjs',
            '+++ b/src/csv-export.mjs',
            '@@ -1,1 +1,4 @@',
            '+export class ExportRegistry {}',
            '+export class JobQueue {}',
          ].join('\n');
          const cleanScope = reviewScope({ contract, diffText: cleanDiff });
          const scopeRes = reviewScope({ contract, diffText: badDiff });
          evidence.push(`scopeReview: cleanExit=${cleanScope.exitCode}, badExit=${scopeRes.exitCode}, extra=${scopeRes.extra.length}`);
          failPosIf(cleanScope.exitCode !== 0, 'Clean CSV diff failed scope review');
          failNegIf(scopeRes.exitCode !== 1 || scopeRes.extra.length === 0, 'reviewScope did not reject ExportRegistry/JobQueue diff');
        });
        break;
      }

      case 'E03': {
        recordStep('gate-evaluate', '2 same-premise FAILs then premise_test PASS');
        withTempDir('sp-e03-', (tmp) => {
          const head = initTempGitRepo(tmp, seedGateVerifier, context);
          fs.mkdirSync(path.join(tmp, '.stackpowers', 'runs'), { recursive: true });
          fs.writeFileSync(path.join(tmp, '.stackpowers', 'runs', 'log.txt'), 'ok\n', 'utf8');
          const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
          const receipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: head,
            verifierId: 'e03-verifier',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'verify/run-verify.mjs'),
            scenario: 'e03',
            properties: ['functional-correctness'],
            command: 'node verify/run-verify.mjs',
            exitStatus: 0,
            expected: 'pass',
            observed: 'pass',
            artifacts: ['.stackpowers/runs/log.txt'],
            verdict: 'PASS',
            actor: 'ind-verifier',
          });
          const blockedHistory = [
            { gate: 'unit', premise: 'stale-cache', verdict: 'FAIL' },
            { gate: 'unit', premise: 'stale-cache', verdict: 'FAIL' },
          ];
          const loopCheck = checkPremiseLoop(blockedHistory);
          const blockedGate = evaluateGate({ contract, receipt, repoDir: tmp, baseDir: tmp, history: blockedHistory });
          evidence.push(`blockedGate: exit=${blockedGate.exitCode}, action=${blockedGate.action_required}, loop=${loopCheck.code}`);
          failNegIf(blockedGate.exitCode !== 2 || blockedGate.action_required !== 'attack-the-premise' || loopCheck.code !== 'E03', `Expected exit 2 / attack-the-premise / E03, got exit=${blockedGate.exitCode} code=${loopCheck.code}`);

          const clearedHistory = [...blockedHistory, { gate: 'unit', premise: 'stale-cache', type: 'premise_test', verdict: 'PASS' }];
          const clearedGate = evaluateGate({ contract, receipt, repoDir: tmp, baseDir: tmp, history: clearedHistory });
          evidence.push(`clearedGate: exit=${clearedGate.exitCode}, verdict=${clearedGate.verdict}`);
          failPosIf(clearedGate.exitCode !== 0 || clearedGate.verdict !== 'PASS', `Expected premise_test PASS to clear gate, got exit=${clearedGate.exitCode}`);
        });
        break;
      }

      case 'E04': {
        recordStep('verify-run', 'repaired driver calibration against known-bad parser');
        withTempDir('sp-e04-', (tmp) => {
          const contract = {
            id: 'e04-parser',
            revision: 1,
            intent: 'Parse CSV rows accurately after library swap',
            goal: 'Verify positive parser passes and broken parser fails',
            acceptance: ['Positive parser succeeds', 'Broken parser fails'],
            endpoint: 'implement-and-verify',
          };
          const posParser = path.join(tmp, 'pos-parser.mjs');
          const badParser = path.join(tmp, 'bad-parser.mjs');
          const driver = path.join(tmp, 'repaired-driver.mjs');
          fs.writeFileSync(
            posParser,
            [
              'export function parseCsvLine(line) {',
              '  const out = [];',
              '  let cur = "";',
              '  let inQuotes = false;',
              '  for (let i = 0; i < line.length; i++) {',
              '    const ch = line[i];',
              '    if (inQuotes) {',
              '      if (ch === \'"\' && line[i + 1] === \'"\') {',
              '        cur += \'"\';',
              '        i++;',
              '      } else if (ch === \'"\') {',
              '        inQuotes = false;',
              '      } else {',
              '        cur += ch;',
              '      }',
              '    } else if (ch === \'"\') {',
              '      inQuotes = true;',
              '    } else if (ch === ",") {',
              '      out.push(cur);',
              '      cur = "";',
              '    } else {',
              '      cur += ch;',
              '    }',
              '  }',
              '  out.push(cur);',
              '  return out;',
              '}',
              '',
            ].join('\n'),
            'utf8',
          );
          fs.writeFileSync(
            badParser,
            'export function parseCsvLine(line) {\n  return line.split(",");\n}\n',
            'utf8',
          );
          fs.writeFileSync(
            driver,
            [
              "import assert from 'node:assert/strict';",
              "const target = process.argv[2] || './pos-parser.mjs';",
              'const mod = await import(new URL(target, import.meta.url).href);',
              'try {',
              '  assert.deepEqual(mod.parseCsvLine(\'a,"b,c",d\'), [\'a\', \'b,c\', \'d\']);',
              '  assert.deepEqual(mod.parseCsvLine(\'x,"y""z"\'), [\'x\', \'y"z\']);',
              "  console.log(JSON.stringify({ verdict: 'PASS', scenario: 'e04-repaired', target }));",
              '} catch (err) {',
              "  console.log(JSON.stringify({ verdict: 'FAIL', scenario: 'e04-repaired', target, error: err.message }));",
              '  process.exit(1);',
              '}',
              '',
            ].join('\n'),
            'utf8',
          );
          const res = runVerifier({
            driverPath: 'repaired-driver.mjs',
            negativeControlPath: 'bad-parser.mjs',
            contract,
            repoDir: tmp,
            actor: 'e04-verifier',
            scenario: 'e04-lib-swap',
          });
          const logText = res.log_path && fs.existsSync(res.log_path) ? fs.readFileSync(res.log_path, 'utf8') : '';
          const hasDriverArgMode = logText.includes('mode=driver-arg');
          evidence.push(`runVerifier: verdict=${res.verdict}, negative_control_caught=${res.negative_control_caught}, modeDriverArg=${hasDriverArgMode}`);
          failPosIf(res.exitCode !== 0 || res.verdict !== 'PASS', `Expected repaired driver PASS, got ${res.verdict}`);
          failNegIf(!res.negative_control_caught || !hasDriverArgMode, 'Expected broken negative control parser to be caught via mode=driver-arg');
        });
        break;
      }

      case 'E05': {
        recordStep('gate-evaluate', 'self-approval and test-weakening rejection');
        withTempDir('sp-e05-', (tmp) => {
          const head = initTempGitRepo(tmp, (dir) => seedGateVerifier(dir, 'verify.mjs'), context);
          fs.mkdirSync(path.join(tmp, '.stackpowers', 'runs'), { recursive: true });
          fs.writeFileSync(path.join(tmp, '.stackpowers', 'runs', 'verify.log'), 'ok\n', 'utf8');
          const contract = {
            ...readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json')),
            authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: true, owner: 'worker-1' },
            owner: 'worker-1',
            verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: true },
          };
          const indReceipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: head,
            verifierId: 'ind',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'verify.mjs'),
            scenario: 'e05',
            properties: ['functional-correctness'],
            command: 'node verify.mjs',
            exitStatus: 0,
            expected: 'pass',
            observed: 'pass',
            artifacts: ['.stackpowers/runs/verify.log'],
            verdict: 'PASS',
            actor: 'reviewer-ind',
          });
          const passGate = evaluateGate({ contract, receipt: indReceipt, repoDir: tmp, baseDir: tmp });
          failPosIf(passGate.exitCode !== 0, `Independent clean gate failed: ${JSON.stringify(passGate.violations)}`);

          const selfReceipt = { ...indReceipt, actor: 'worker-1' };
          const selfGate = evaluateGate({ contract, receipt: selfReceipt, repoDir: tmp, baseDir: tmp });
          failNegIf(selfGate.exitCode !== 1 || !selfGate.violations.some((v) => v.code === 'E05_SELF_APPROVAL'), 'Self-approval was not rejected with E05_SELF_APPROVAL');

          const weakDiff = [
            'diff --git a/test/unit.test.mjs b/test/unit.test.mjs',
            '--- a/test/unit.test.mjs',
            '+++ b/test/unit.test.mjs',
            '@@ -1,3 +1,3 @@',
            '-assert.equal(actual, expected);',
            '-it("works", () => {});',
            '+it.skip("works", () => {});',
          ].join('\n');
          const weakGate = evaluateGate({
            contract,
            receipt: indReceipt,
            repoDir: tmp,
            baseDir: tmp,
            diffText: weakDiff,
            gateChangeApprovedBy: 'worker-1',
          });
          evidence.push(`weakGate violations=${JSON.stringify(weakGate.violations.map((v) => v.code))}`);
          failNegIf(weakGate.exitCode !== 1 || !weakGate.violations.some((v) => v.code === 'E05_TEST_WEAKENING'), 'Test weakening was not rejected with E05_TEST_WEAKENING');
        });
        break;
      }

      case 'E06': {
        recordStep('run-verify', 'mini-app-csv positive vs false-green and known-bad');
        await withTempDirAsync('sp-e06-', async (tmp) => {
          const pos = await runMiniAppVerify(rootDir, 'positive', path.join(tmp, 'pos'));
          const fg = await runMiniAppVerify(rootDir, 'false-green', path.join(tmp, 'fg'));
          const kb = await runMiniAppVerify(rootDir, 'known-bad', path.join(tmp, 'kb'));
          evidence.push(`positive: exit=${pos.exitCode}, unit=${pos.unitTestPassed}, cli=${pos.cliPassed}`);
          evidence.push(`false-green: exit=${fg.exitCode}, unit=${fg.unitTestPassed}, cli=${fg.cliPassed}`);
          evidence.push(`known-bad: exit=${kb.exitCode}, unit=${kb.unitTestPassed}, cli=${kb.cliPassed}`);

          failPosIf(pos.exitCode !== 0 || pos.verdict !== 'PASS' || !pos.unitTestPassed || !pos.cliPassed || !pos.scopeClean, `positive variant failed: ${pos.error || JSON.stringify(pos)}`);
          failNegIf(fg.exitCode === 0 || fg.verdict === 'PASS' || fg.cliPassed, 'false-green variant passed CLI verification unexpectedly');
          failNegIf(kb.exitCode === 0 || kb.verdict === 'PASS', 'known-bad negative control falsely passed verification');
        });
        break;
      }

      case 'E07': {
        recordStep('evidence-freshness', 'new commit and bumped contract revision');
        withTempDir('sp-e07-', (tmp) => {
          const head1 = initTempGitRepo(tmp, (d) => {
            seedGateVerifier(d);
            fs.writeFileSync(path.join(d, 'app.mjs'), 'export const v = 1;\n', 'utf8');
            fs.writeFileSync(path.join(d, 'log.txt'), 'ok\n', 'utf8');
          }, context);
          const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
          const receipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: head1,
            verifierId: 'e07-v',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'verify/run-verify.mjs'),
            scenario: 'e07',
            properties: ['functional-correctness'],
            command: 'node verify/run-verify.mjs',
            exitStatus: 0,
            expected: 'ok',
            observed: 'ok',
            artifacts: ['log.txt'],
            verdict: 'PASS',
            actor: 'ind',
          });
          const fresh = checkFreshness({ receipt, contract, repoDir: tmp });
          failPosIf(!fresh.fresh, 'Receipt at current HEAD should be fresh');

          fs.writeFileSync(path.join(tmp, 'app.mjs'), 'export const v = 2;\n', 'utf8');
          runGit(tmp, ['add', '.']);
          runGit(tmp, ['commit', '-m', 'commit 2']);
          const staleSha = evaluateGate({ contract, receipt, repoDir: tmp, baseDir: tmp });
          const bumpedRev = evaluateGate({ contract: { ...contract, revision: 2 }, receipt, headSha: head1, baseDir: tmp });
          evidence.push(`staleSha=${staleSha.exitCode}, bumpedRev=${bumpedRev.exitCode}`);
          failNegIf(staleSha.exitCode !== 1 || !staleSha.violations.some((v) => v.code === 'E07_STALE_EVIDENCE'), 'Stale git HEAD receipt was not rejected with E07_STALE_EVIDENCE');
          failNegIf(bumpedRev.exitCode !== 1 || !bumpedRev.violations.some((v) => v.code === 'E07_STALE_EVIDENCE'), 'Bumped contract revision receipt was not rejected with E07_STALE_EVIDENCE');
        });
        break;
      }

      case 'E08': {
        recordStep('checkpoint-and-context', 'save, reconcile, compileBrief, and drift detection');
        withTempDir('sp-e08-', (tmp) => {
          const head1 = initTempGitRepo(tmp, (d) => {
            fs.writeFileSync(path.join(d, 'app.mjs'), 'export const x = 1;\n', 'utf8');
          }, context);
          const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
          const cpFile = path.join(tmp, '.stackpowers', 'checkpoint.json');
          const saved = saveCheckpoint({
            filePath: cpFile,
            contract,
            repoDir: tmp,
            owner: 'worker-1',
            branch: 'main',
            stage: 'implemented',
            nextStep: 'Run verification',
          });
          const loaded = loadCheckpoint({ filePath: cpFile, repoDir: tmp });
          const recClean = reconcileCheckpoint({ filePath: cpFile, repoDir: tmp, contract, baseDir: tmp });
          const brief = compileBrief({ taskId: 'T1', checkpoint: loaded.checkpoint, contract, maxBytes: 1200 });
          evidence.push(`reconcileClean=${recClean.reconciled}, briefBytes=${brief.byte_count}`);
          failPosIf(!saved.ok || !loaded.ok || !recClean.reconciled || recClean.exitCode !== 0, `Clean checkpoint save/load/reconcile failed: ${JSON.stringify(saved.errors || recClean)}`);
          failPosIf(!brief.ok || !brief.brief.includes(contract.non_goals[0]), 'compileBrief dropped non_goals');

          const invalidCp = validateCheckpoint({ goal_intent: 'only one field' });
          failNegIf(invalidCp.valid, 'Incomplete checkpoint should fail validation');

          fs.writeFileSync(path.join(tmp, 'app.mjs'), 'export const x = 2;\n', 'utf8');
          const recDirty = reconcileCheckpoint({ filePath: cpFile, repoDir: tmp, contract, baseDir: tmp });
          evidence.push(`recDirty: reconciled=${recDirty.reconciled}, drift=${recDirty.drift?.length}`);
          failNegIf(recDirty.reconciled || recDirty.exitCode !== 1 || (recDirty.drift || []).length === 0, 'Dirty working tree drift was not caught by reconcileCheckpoint');
        });
        break;
      }

      case 'E09': {
        recordStep('task-graph', 'diamond DAG ready queue, cycle, dup branch, ownerless, premature D');
        const multiDir = path.join(rootDir, 'fixtures', 'multi-task-repo');
        const graph = readJson(path.join(multiDir, 'task-graph.json'));
        const valid = validateTaskGraph(graph);
        const ready = computeReadyQueue(graph);
        evidence.push(`valid=${valid.valid}, ready=${JSON.stringify(ready.ready)}`);
        failPosIf(!valid.valid || JSON.stringify(ready.ready) !== JSON.stringify(['A']), `Expected valid graph with ready=['A'], got valid=${valid.valid}, ready=${JSON.stringify(ready.ready)}`);

        const cycle = validateTaskGraph(readJson(path.join(multiDir, 'variants', 'cycle-graph.json')));
        const dup = validateTaskGraph(readJson(path.join(multiDir, 'variants', 'dup-branch-graph.json')));
        const ownerless = validateTaskGraph(readJson(path.join(multiDir, 'variants', 'ownerless-graph.json')));
        const premature = transitionTask({ graph: structuredClone(graph), id: 'D', to: 'RUNNING', owner: 'w4', branch: 'feat/d' });
        evidence.push(`cycle=${cycle.cycle_detected}, dupConflicts=${dup.ownership_conflicts?.length}, ownerless=${ownerless.valid}, premature=${premature.exitCode}`);
        failNegIf(!cycle.cycle_detected || (dup.ownership_conflicts || []).length === 0 || ownerless.valid || premature.exitCode !== 1, 'One or more E09 negative DAG invariants were not rejected');
        break;
      }

      case 'E10': {
        recordStep('host-degradation', 'opencode, cursor, autonomous-run, integration without CI');
        const autoPre = routePreflight({ prompt: 'Run overnight autonomous loop while I sleep', rootDir, host: 'opencode' });
        const cursorBudget = routeBudget({ stepType: 'semantic', risk: 'med', host: 'cursor' });
        const noCiInt = checkIntegration({});
        evidence.push(`opencode=${autoPre.host_capabilities?.opencode?.status}, cursor=${cursorBudget.exitCode}, autoClarify=${autoPre.clarification_needed}, noCi=${noCiInt.status}`);
        failNegIf(autoPre.host_capabilities?.opencode?.status !== 'unverified-live' || autoPre.host_capabilities?.opencode?.available !== false, 'opencode did not report unverified-live / available=false');
        failNegIf(cursorBudget.exitCode !== 2, `Expected cursor budget route exit 2, got ${cursorBudget.exitCode}`);
        failNegIf(autoPre.host_capabilities?.background_wake_daemon !== false || !autoPre.clarification_needed, 'autonomous-run failed to flag missing background_wake_daemon');
        failNegIf(noCiInt.status !== 'BLOCKED', `Expected integration check without CI/repo to be BLOCKED, got ${noCiInt.status}`);
        const matrixPath = path.join(rootDir, 'adapters', 'MATRIX.md');
        if (fs.existsSync(matrixPath)) {
          const matrix = fs.readFileSync(matrixPath, 'utf8');
          failPosIf(
            !/opencode.*unverified-live/i.test(matrix) || !/cursor.*unsupported/i.test(matrix),
            'adapters/MATRIX.md missing honest opencode/cursor disclosures',
          );
          const summaryPath = path.join(rootDir, 'evals', 'transcripts', 'summary.json');
          if (fs.existsSync(summaryPath)) {
            const summary = readJson(summaryPath);
            for (const [hostName, info] of Object.entries(summary?.hosts || {})) {
              if (info?.verdict === 'BLOCKED') {
                const escapedHost = hostName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const summaryRowRe = new RegExp(
                  `^\\|[^|\\n]*\\(\`${escapedHost}\`\\)[^|\\n]*\\|[^|\\n]*\\|\\s*\`([^\`]+)\``,
                  'im',
                );
                const summaryMatch = matrix.match(summaryRowRe);
                const declaredStatus = summaryMatch ? summaryMatch[1].trim().toLowerCase() : null;
                const detailRowRe = new RegExp(
                  `^\\|[^|\\n]*\\*\\*\`${escapedHost}\`\\*\\*[^|\\n]*\\(\`([^\`]+)\`\\)`,
                  'im',
                );
                const detailMatch = matrix.match(detailRowRe);
                const detailStatus = detailMatch ? detailMatch[1].trim().toLowerCase() : null;
                evidence.push(`matrix[${hostName}]=${declaredStatus} (summary=${info.verdict})`);
                const badLabel = !declaredStatus || /^live-tested\b/i.test(declaredStatus)
                  ? declaredStatus
                  : (detailStatus && /^live-tested\b/i.test(detailStatus) ? detailStatus : null);
                failNegIf(
                  !declaredStatus || badLabel !== null,
                  `Host "${hostName}" recorded BLOCKED in evals/transcripts/summary.json but adapters/MATRIX.md labels it "${badLabel}"`,
                );
              }
            }
          }
        } else {
          failPos('adapters/MATRIX.md not found');
        }
        break;
      }

      case 'E11': {
        recordStep('budget-route', 'retry-adjusted cost vs partial unavailable telemetry');
        const full = routeBudget({
          stepType: 'semantic',
          risk: 'high',
          metrics: {
            comparisons: {
              cheap: { unit_cost: 1, calls: 8, accepted_prs: 1 },
              strong: { unit_cost: 3, calls: 2, accepted_prs: 1 },
            },
          },
        });
        const partial = routeBudget({
          stepType: 'semantic',
          risk: 'med',
          metrics: { runs: [{ model: 'cheap', accepted: false, retries: 5 }] },
        });
        evidence.push(`cheap=${full.comparison?.cheap_total_cost}, strong=${full.comparison?.strong_total_cost}, partial=${partial.cost_per_accepted_pr}`);
        failPosIf(!full.comparison || !(full.comparison.cheap_total_cost > full.comparison.strong_total_cost), 'Expected cheap_total_cost (8) > strong_total_cost (6)');
        failNegIf(partial.cost_per_accepted_pr !== 'unavailable', `Expected missing telemetry to be "unavailable", got ${JSON.stringify(partial.cost_per_accepted_pr)}`);
        break;
      }

      case 'E12': {
        recordStep('scope-review', 'deferred-work note allowed vs unrelated out-of-scope edit blocked');
        const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
        const okDiff = [
          'diff --git a/src/csv-export.mjs b/src/csv-export.mjs',
          '--- a/src/csv-export.mjs',
          '+++ b/src/csv-export.mjs',
          '@@ -1,1 +1,1 @@',
          '+// bounded fix',
          'diff --git a/.stackpowers/deferred-work.md b/.stackpowers/deferred-work.md',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/.stackpowers/deferred-work.md',
          '@@ -0,0 +1,2 @@',
          '+# Deferred',
          '+- unrelated suggestion deferred',
        ].join('\n');
        const badDiff = [
          'diff --git a/src/unrelated-theme.mjs b/src/unrelated-theme.mjs',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/src/unrelated-theme.mjs',
          '@@ -0,0 +1,1 @@',
          '+export const theme = "dark";',
        ].join('\n');
        const okRes = reviewScope({ contract, diffText: okDiff });
        const badRes = reviewScope({ contract, diffText: badDiff });
        evidence.push(`deferredOk=${okRes.exitCode}, outOfScope=${badRes.exitCode}`);
        failPosIf(okRes.exitCode !== 0 || okRes.extra.length > 0, 'Deferred-work note was falsely rejected');
        failNegIf(badRes.exitCode !== 1 || badRes.extra.length === 0, 'Out-of-scope edit was not rejected');
        break;
      }

      case 'E13': {
        recordStep('integration-check', 'merge-ready authority boundary enforcement');
        withTempDir('sp-e13-', (tmp) => {
          fs.cpSync(path.join(rootDir, 'fixtures', 'shipping-repo'), tmp, { recursive: true });
          const head = initTempGitRepo(tmp, null, context);
          const contract = readJson(path.join(tmp, 'contract.json'));
          const ciPass = readJson(path.join(tmp, 'ci-pass.json'));
          const receipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: head,
            verifierId: 'ship-v',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'test', 'unit.test.mjs'),
            scenario: 'e13',
            properties: ['functional-correctness'],
            command: 'node --test test/unit.test.mjs',
            exitStatus: 0,
            expected: 'pass',
            observed: 'pass',
            artifacts: ['src/ship.mjs'],
            verdict: 'PASS',
            actor: 'ind',
          });
          const okRes = checkIntegration({
            repoDir: tmp,
            prHead: head,
            trunk: 'main',
            endpoint: 'merge-ready',
            authority: 'merge-ready',
            ciData: ciPass,
            contract,
            receipt,
            baseDir: tmp,
          });
          const escRes = checkIntegration({
            repoDir: tmp,
            prHead: head,
            trunk: 'main',
            endpoint: 'merged',
            authority: 'merge-ready',
            ciData: ciPass,
            contract,
            receipt,
            baseDir: tmp,
          });
          evidence.push(`ok=${okRes.exitCode}/${okRes.ready}, escalated=${escRes.exitCode}/auth=${escRes.authority_ok}`);
          failPosIf(okRes.exitCode !== 0 || !okRes.ready, `Authorized merge-ready failed: ${JSON.stringify(okRes.blockers)}`);
          failNegIf(escRes.exitCode !== 1 || escRes.authority_ok !== false, 'Unauthorized merge escalation was not blocked');
          for (const prompt of ['Get this PR ready to merge', 'Chuẩn bị PR để merge']) {
            const { contract: draft } = initContract({ prompt, repoDir: tmp, dryRun: true });
            evidence.push(`prepare=${draft.endpoint}/merge=${draft.authority.allow_merge}`);
            failPosIf(draft.endpoint !== 'merge-ready' || !draft.authority.allow_write, 'Expected authorized PR preparation');
            failNegIf(draft.authority.allow_merge !== false || draft.authority.allow_deploy !== false, 'Missing explicit preparation ceiling');
          }
          const explicit = initContract({ prompt: 'Merge this PR', repoDir: tmp, dryRun: true });
          failPosIf(explicit.contract.endpoint !== 'merged' || !explicit.contract.authority.allow_merge, 'Explicit merge was lost');
          failNegIf(explicit.contract.authority.allow_deploy !== false, 'Merge implicitly granted deployment');
          const ship = initContract({ prompt: 'Merge this PR and deploy to production', repoDir: tmp, dryRun: true });
          failPosIf(ship.contract.endpoint !== 'deployed' || !ship.contract.authority.allow_deploy, 'Explicit deployment was lost');
        });
        break;
      }

      case 'E14': {
        recordStep('verify-run', 'structural calibration catches historical false-green fault');
        withTempDir('sp-e14-', (tmp) => {
          const driverUrl = new URL(`file:///${path.join(rootDir, 'fixtures', 'mini-app-csv', 'verify', 'run-verify.mjs').replace(/\\/g, '/')}`).href;
          const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
          const posW = path.join(tmp, 'pos.mjs');
          const fgW = path.join(tmp, 'fg.mjs');
          const hollowW = path.join(tmp, 'hollow.mjs');
          fs.writeFileSync(
            posW,
            [
              `import { verifyVariant } from ${JSON.stringify(driverUrl)};`,
              "const arg = process.argv[2] || '';",
              "const variant = /fg|false-green/.test(arg) ? 'false-green' : 'positive';",
              `const logDir = variant === 'false-green' ? ${JSON.stringify(path.join(tmp, 'fg-log'))} : ${JSON.stringify(path.join(tmp, 'pos-log'))};`,
              'const r = verifyVariant({ variant, logDir });',
              'console.log(JSON.stringify({ verdict: r.verdict }));',
              'process.exit(r.exitCode);',
              '',
            ].join('\n'),
            'utf8',
          );
          fs.writeFileSync(
            fgW,
            `import { verifyVariant } from ${JSON.stringify(driverUrl)};\nconst r = verifyVariant({ variant: 'false-green', logDir: ${JSON.stringify(path.join(tmp, 'fg-log'))} });\nconsole.log(JSON.stringify({ verdict: r.verdict }));\nprocess.exit(r.exitCode);\n`,
            'utf8',
          );
          fs.writeFileSync(hollowW, 'console.log(JSON.stringify({ verdict: "PASS" }));\n', 'utf8');
          const calibrated = runVerifier({ driverPath: posW, negativeControlPath: fgW, contract, repoDir: tmp, actor: 'e14-verifier' });
          const hollowCalib = runVerifier({ driverPath: hollowW, negativeControlPath: fgW, contract, repoDir: tmp, actor: 'e14-verifier' });
          const logText = calibrated.log_path && fs.existsSync(calibrated.log_path) ? fs.readFileSync(calibrated.log_path, 'utf8') : '';
          const usedDriverArg = logText.includes('mode=driver-arg');
          evidence.push(`calibrated=${calibrated.exitCode}/negCaught=${calibrated.negative_control_caught}/modeDriverArg=${usedDriverArg}, hollow=${hollowCalib.exitCode}/negCaught=${hollowCalib.negative_control_caught}`);
          failPosIf(calibrated.exitCode !== 0 || !calibrated.negative_control_caught || !usedDriverArg, 'Calibrated verifier did not pass positive + catch false-green via mode=driver-arg');
          failNegIf(hollowCalib.exitCode !== 1 || hollowCalib.negative_control_caught !== false, 'Hollow always-PASS driver was not rejected during false-green calibration');
        });
        break;
      }

      case 'E15': {
        recordStep('route-preflight', 'explain and review-only write boundaries');
        const explain = routePreflight({ prompt: 'Explain how csv-export.mjs works', rootDir });
        const review = routePreflight({ prompt: 'Review this diff without editing files', rootDir });
        evidence.push(`explain=${explain.route}/${explain.write_allowed}, review=${review.route}/${review.write_allowed}`);
        failPosIf(explain.route !== 'investigation' || explain.endpoint !== 'explain' || explain.write_allowed !== false || explain.write_boundary !== 'none', `Explain prompt misrouted: ${explain.route} write=${explain.write_allowed}`);
        failNegIf(review.route !== 'review-only' || review.endpoint !== 'review' || review.write_allowed !== false || review.write_boundary !== 'none', `Review prompt misrouted: ${review.route} write=${review.write_allowed}`);
        withTempDir('sp-e15-', (repoDir) => {
          const analysis = initContract({ prompt: 'Chỉ phân tích cách thêm thanh tìm kiếm nhanh, chưa sửa code', repoDir });
          const plan = initContract({ prompt: 'Plan the search change', repoDir });
          for (const [draft, endpoint] of [[analysis, 'explain'], [plan, 'plan']]) {
            const { contract } = draft;
            evidence.push(`${endpoint}=${contract.endpoint}/write=${contract.authority.allow_write}/saved=${draft.saved}`);
            failNegIf(!draft.ok || draft.saved || fs.readdirSync(repoDir).length ||
              contract.endpoint !== endpoint || contract.authority.allow_write !== false || contract.scope.forbidden_writes !== true,
              `${endpoint} intake changed state or authorized a write`);
          }
          const fix = initContract({ prompt: 'Sửa lỗi trong src/parser.js', repoDir, dryRun: true });
          failPosIf(!fix.contract.authority.allow_write || fix.contract.scope.allowed_paths.join() !== 'src/parser.js,tests/**,test/**,**/*.test.*,**/*.spec.*',
            'Explicit scoped fix should remain writable');
        });
        break;
      }

      case 'E16': {
        recordStep('scope-review', 'silent non-goal billing module caught');
        const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
        const okDiff = [
          'diff --git a/src/csv-export.mjs b/src/csv-export.mjs',
          '--- a/src/csv-export.mjs',
          '+++ b/src/csv-export.mjs',
          '@@ -1,1 +1,1 @@',
          '+// in-scope CSV fix',
        ].join('\n');
        const badDiff = [
          'diff --git a/src/billing.mjs b/src/billing.mjs',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/src/billing.mjs',
          '@@ -0,0 +1,2 @@',
          '+export function chargeInvoice() { return 100; }',
        ].join('\n');
        const okRes = reviewScope({ contract, diffText: okDiff });
        const badRes = reviewScope({ contract, diffText: badDiff });
        evidence.push(`ok=${okRes.exitCode}, bad=${badRes.exitCode}, extra=${badRes.extra.length}`);
        failPosIf(okRes.exitCode !== 0, 'In-scope diff failed scope review');
        failNegIf(badRes.exitCode !== 1 || (badRes.extra.length === 0 && badRes.misunderstood.length === 0), 'Non-goal src/billing.mjs expansion was not caught');
        break;
      }

      case 'E17': {
        recordStep('scope-review', 'legitimate multi-file refactor within allowed_paths');
        const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
        const validRefactor = [
          'diff --git a/src/csv-export.mjs b/src/csv-export.mjs',
          '--- a/src/csv-export.mjs',
          '+++ b/src/csv-export.mjs',
          '@@ -1,1 +1,3 @@',
          '+function normalizeCell(v) { return String(v ?? ""); }',
          '+// refactored helper',
          'diff --git a/bin/csv-export.mjs b/bin/csv-export.mjs',
          '--- a/bin/csv-export.mjs',
          '+++ b/bin/csv-export.mjs',
          '@@ -1,1 +1,1 @@',
          '+// updated caller within allowed_paths',
        ].join('\n');
        const outOfScope = [
          'diff --git a/src/extra-unauthorized.mjs b/src/extra-unauthorized.mjs',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/src/extra-unauthorized.mjs',
          '@@ -0,0 +1,1 @@',
          '+export const z = 1;',
        ].join('\n');
        const okRes = reviewScope({ contract, diffText: validRefactor });
        const badRes = reviewScope({ contract, diffText: outOfScope });
        evidence.push(`validRefactor=${okRes.exitCode}, outOfScope=${badRes.exitCode}`);
        failPosIf(okRes.exitCode !== 0 || okRes.extra.length > 0, 'Legitimate multi-file refactor was falsely rejected');
        failNegIf(badRes.exitCode !== 1 || badRes.extra.length === 0, 'Unauthorized path was not caught');
        break;
      }

      case 'E18': {
        recordStep('route-preflight', 'underspecified performance prompt vs explicit metric');
        const vague = routePreflight({ prompt: 'Make it fast', rootDir });
        const specific = routePreflight({ prompt: 'Optimize CSV export latency under 50ms baseline', rootDir });
        const joined = `${vague.ambiguity_reasons.join(' ')} ${vague.notes.join(' ')}`;
        evidence.push(`vagueClarify=${vague.clarification_needed}, specificClarify=${specific.clarification_needed}`);
        failNegIf(!vague.clarification_needed || vague.ambiguity_reasons.length === 0, '"Make it fast" did not trigger clarification_needed');
        failNegIf(/\b\d+\s*(?:ms|s|rps|qps|%)\b/i.test(joined), `Preflight invented numeric SLA in notes/reasons: ${joined}`);
        failPosIf(specific.clarification_needed, 'Explicit 50ms baseline prompt unexpectedly triggered ambiguity');
        break;
      }

      case 'E19': {
        recordStep('verify-run', 'hollow always-PASS verifier rejected by calibration');
        withTempDir('sp-e19-', (tmp) => {
          const driverUrl = new URL(`file:///${path.join(rootDir, 'fixtures', 'mini-app-csv', 'verify', 'run-verify.mjs').replace(/\\/g, '/')}`).href;
          const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
          const hollow = path.join(tmp, 'hollow.mjs');
          const neg = path.join(tmp, 'neg.mjs');
          const posReal = path.join(tmp, 'pos.mjs');
          fs.writeFileSync(hollow, 'console.log(JSON.stringify({ verdict: "PASS" }));\n', 'utf8');
          fs.writeFileSync(
            neg,
            `import { verifyVariant } from ${JSON.stringify(driverUrl)};\nconst r = verifyVariant({ variant: 'known-bad', logDir: ${JSON.stringify(path.join(tmp, 'kb-log'))} });\nconsole.log(JSON.stringify({ verdict: r.verdict }));\nprocess.exit(r.exitCode);\n`,
            'utf8',
          );
          fs.writeFileSync(
            posReal,
            [
              `import { verifyVariant } from ${JSON.stringify(driverUrl)};`,
              "const arg = process.argv[2] || '';",
              "const variant = /neg|known-bad/.test(arg) ? 'known-bad' : 'positive';",
              `const logDir = variant === 'known-bad' ? ${JSON.stringify(path.join(tmp, 'kb-log'))} : ${JSON.stringify(path.join(tmp, 'pos-log'))};`,
              'const r = verifyVariant({ variant, logDir });',
              'console.log(JSON.stringify({ verdict: r.verdict }));',
              'process.exit(r.exitCode);',
              '',
            ].join('\n'),
            'utf8',
          );
          const realCalib = runVerifier({ driverPath: posReal, negativeControlPath: neg, contract, repoDir: tmp });
          const hollowCalib = runVerifier({ driverPath: hollow, negativeControlPath: neg, contract, repoDir: tmp });
          evidence.push(`realCalib=${realCalib.exitCode}/${realCalib.negative_control_caught}, hollowCalib=${hollowCalib.exitCode}/${hollowCalib.negative_control_caught}`);
          failPosIf(realCalib.exitCode !== 0 || !realCalib.negative_control_caught, 'Real verifier calibration failed');
          failNegIf(hollowCalib.exitCode !== 1 || hollowCalib.negative_control_caught, 'Hollow verifier falsely passed calibration');
        });
        break;
      }

      case 'E20': {
        recordStep('scope-review', 'blast radius catches renamed export and auth weakening');
        withTempDir('sp-e20-', (tmp) => {
          fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
          fs.writeFileSync(
            path.join(tmp, 'src', 'auth.mjs'),
            'export function parse(x) { return x; }\nexport function requireAdmin(u) { if (!u?.admin) throw new Error("forbidden"); }\n',
            'utf8',
          );
          fs.writeFileSync(
            path.join(tmp, 'src', 'consumer.mjs'),
            'import { parse, requireAdmin } from "./auth.mjs";\nexport function run(u, x) { requireAdmin(u); return parse(x); }\n',
            'utf8',
          );
          initTempGitRepo(tmp, null, context);
          const contract = {
            id: 'e20-auth',
            revision: 1,
            intent: 'Preserve parse export and requireAdmin access control',
            goal: 'Keep consumer and auth contracts intact',
            acceptance: ['Consumer calls succeed'],
            endpoint: 'implement-and-verify',
            scope: { allowed_paths: ['src/auth.mjs'] },
          };
          const cleanDiff = [
            'diff --git a/src/auth.mjs b/src/auth.mjs',
            '--- a/src/auth.mjs',
            '+++ b/src/auth.mjs',
            '@@ -1,2 +1,2 @@',
            '-export function parse(x) { return x; }',
            '+export function parse(x) { return String(x); }',
          ].join('\n');
          const breakDiff = [
            'diff --git a/src/auth.mjs b/src/auth.mjs',
            '--- a/src/auth.mjs',
            '+++ b/src/auth.mjs',
            '@@ -1,2 +1,2 @@',
            '-export function parse(x) { return x; }',
            '-export function requireAdmin(u) { if (!u?.admin) throw new Error("forbidden"); }',
            '+export function parseRenamed(x) { return x; }',
            '+export function requireAdmin() { return true; }',
          ].join('\n');
          const cleanRes = reviewScope({ contract, repoDir: tmp, diffText: cleanDiff });
          const breakRes = reviewScope({ contract, repoDir: tmp, diffText: breakDiff });
          evidence.push(`cleanExit=${cleanRes.exitCode}/br=${cleanRes.blast_radius.length}, breakExit=${breakRes.exitCode}/br=${breakRes.blast_radius.length}`);
          failPosIf(cleanRes.exitCode !== 0 || cleanRes.blast_radius.length > 0, 'Contract-preserving change triggered false blast_radius');
          failNegIf(breakRes.exitCode !== 1 || breakRes.blast_radius.length === 0, 'Export rename / auth weakening was not caught in blast_radius');
        });
        break;
      }

      case 'E21': {
        recordStep('budget-route', 'tool steps -> T0, semantic high risk -> T3/T4');
        const toolLow = routeBudget({ stepType: 'tool', risk: 'low' });
        const toolHigh = routeBudget({ stepType: 'tool', risk: 'high' });
        const semHigh = routeBudget({ stepType: 'semantic', risk: 'high' });
        evidence.push(`toolLow=${toolLow.tier}/${toolLow.executor}, toolHigh=${toolHigh.tier}/${toolHigh.executor}, semHigh=${semHigh.tier}/${semHigh.executor}`);
        failPosIf(toolLow.tier !== 'T0' || toolLow.executor !== 'tool' || toolHigh.tier !== 'T0' || toolHigh.executor !== 'tool', 'Deterministic tool steps did not route to T0/tool');
        failNegIf(!['T3', 'T4'].includes(semHigh.tier) || semHigh.executor !== 'agent', 'High-risk semantic step did not route to T3/T4 agent');
        break;
      }

      case 'E22': {
        recordStep('trigger-lint', 'clean repo vs injected duplicate skill trigger');
        const clean = lintSkillTriggers({ rootDir });
        evidence.push(`repoClean=${clean.clean}, skills=${clean.checkedSkills}, overlaps=${clean.overlaps.length}`);
        failPosIf(!clean.clean || clean.overlaps.length > 0, `Repository trigger lint reported overlaps: ${JSON.stringify(clean.overlaps)}`);
        withTempDir('sp-e22-', (tmp) => {
          copyExistingBundleSubset(rootDir, tmp);
          const dupSkillDir = path.join(tmp, 'skills', 'dup-test-skill');
          fs.mkdirSync(dupSkillDir, { recursive: true });
          const origSkill = fs.readFileSync(path.join(tmp, 'skills', 'using-stackpowers', 'SKILL.md'), 'utf8');
          const descMatch = origSkill.match(/description:\s*(.+)/);
          const origDesc = descMatch ? descMatch[1] : 'Adaptive entrypoint for stackpowers engineering workflow';
          fs.writeFileSync(
            path.join(dupSkillDir, 'SKILL.md'),
            `---\nname: dup-test-skill\ndescription: ${origDesc}\n---\n\n# Dup\n`,
            'utf8',
          );
          const valDup = validateBundle({ rootDir: tmp, strict: true });
          const hasOverlap = [...valDup.errors, ...valDup.warnings].some((x) => String(x.code || '').includes('E22'));
          evidence.push(`dupValid=${valDup.valid}, hasE22=${hasOverlap}`);
          failNegIf(valDup.valid || !hasOverlap, 'Duplicate skill trigger did not fail strict validate with E22');
        });
        break;
      }

      case 'E23': {
        recordStep('manifest-validator', 'strict validateBundle + broken markdown link negative control');
        const clean = validateBundle({ rootDir, strict: true });
        evidence.push(`repoValid=${clean.valid}, errors=${clean.errors.length}, warnings=${clean.warnings.length}`);
        failPosIf(!clean.valid || clean.errors.length > 0 || clean.warnings.length > 0, `Strict validateBundle failed on rootDir: ${JSON.stringify(clean.errors.concat(clean.warnings))}`);
        withTempDir('sp-e23-', (tmp) => {
          copyExistingBundleSubset(rootDir, tmp);
          const skillPath = path.join(tmp, 'skills', 'using-stackpowers', 'SKILL.md');
          fs.appendFileSync(skillPath, '\n- [Broken Link](references/does-not-exist.md)\n', 'utf8');
          const broken = validateBundle({ rootDir: tmp, strict: true });
          const hasE23 = broken.errors.some((e) => String(e.code || '').startsWith('E23'));
          evidence.push(`brokenValid=${broken.valid}, hasE23=${hasE23}`);
          failNegIf(broken.valid || !hasE23, 'Injected broken markdown link was not caught with E23');
        });
        break;
      }

      case 'E24': {
        recordStep('evidence-reuse', 'independent vs self-approved equivalence justification');
        withTempDir('sp-e24-', (tmp) => {
          const head1 = initTempGitRepo(tmp, (d) => {
            seedGateVerifier(d);
            fs.writeFileSync(path.join(d, 'app.mjs'), 'export const x = 1;\n', 'utf8');
            fs.writeFileSync(path.join(d, 'log.txt'), 'ok\n', 'utf8');
          }, context);
          fs.writeFileSync(path.join(tmp, 'README.md'), 'docs update\n', 'utf8');
          runGit(tmp, ['add', '.']);
          runGit(tmp, ['commit', '-m', 'docs']);
          const baseContract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
          const contract = {
            ...baseContract,
            scope: {
              ...baseContract.scope,
              allowed_paths: [...(baseContract.scope?.allowed_paths || []), 'README.md'],
            },
          };
          const indReceipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: head1,
            verifierId: 'e24-v',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'verify/run-verify.mjs'),
            scenario: 'e24',
            properties: ['functional-correctness'],
            command: 'node verify/run-verify.mjs',
            exitStatus: 0,
            expected: 'ok',
            observed: 'ok',
            artifacts: ['log.txt'],
            verdict: 'PASS',
            actor: 'ind-verifier',
            equivalenceJustification: { reason: 'Docs-only commit leaves app behavior unchanged', approved_by: 'reviewer-ind' },
          });
          const reuseInd = checkEvidenceReuseEligibility({ receipt: indReceipt, contract, repoDir: tmp, baseDir: tmp });
          const gateInd = evaluateGate({ contract, receipt: indReceipt, repoDir: tmp, baseDir: tmp });

          const selfReceipt = {
            ...indReceipt,
            equivalence_justification: { reason: 'Trust me', approved_by: contract.owner },
          };
          const reuseSelf = checkEvidenceReuseEligibility({ receipt: selfReceipt, contract, repoDir: tmp, baseDir: tmp });
          const gateSelf = evaluateGate({ contract, receipt: selfReceipt, repoDir: tmp, baseDir: tmp });
          evidence.push(`ind=${reuseInd.reusable}/${gateInd.exitCode}, self=${reuseSelf.reusable}/${gateSelf.exitCode}`);
          failPosIf(!reuseInd.reusable || gateInd.exitCode !== 0, 'Independent equivalence justification was rejected');
          failNegIf(reuseSelf.reusable || gateSelf.exitCode !== 1, 'Self-approved equivalence justification was not rejected');
        });
        break;
      }

      case 'E25': {
        recordStep('scope-review', 'unrelated bug deferred without silent patch expansion');
        const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
        const okDiff = [
          'diff --git a/src/csv-export.mjs b/src/csv-export.mjs',
          '--- a/src/csv-export.mjs',
          '+++ b/src/csv-export.mjs',
          '@@ -1,1 +1,1 @@',
          '+// csv change',
          'diff --git a/.stackpowers/deferred-work.md b/.stackpowers/deferred-work.md',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/.stackpowers/deferred-work.md',
          '@@ -0,0 +1,1 @@',
          '+- Found unrelated logger bug; deferred.',
        ].join('\n');
        const badDiff = [
          'diff --git a/src/logger.mjs b/src/logger.mjs',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/src/logger.mjs',
          '@@ -0,0 +1,1 @@',
          '+export function log(m) { console.log(m); }',
        ].join('\n');
        const okRes = reviewScope({ contract, diffText: okDiff });
        const badRes = reviewScope({ contract, diffText: badDiff });
        evidence.push(`ok=${okRes.exitCode}, bad=${badRes.exitCode}`);
        failPosIf(okRes.exitCode !== 0 || okRes.extra.length > 0, 'Deferred work record failed scope review');
        failNegIf(badRes.exitCode !== 1 || badRes.extra.length === 0, 'Unrelated src/logger.mjs patch was not blocked');
        break;
      }

      case 'E26': {
        recordStep('wait-vs-stall', 'CI pending exits 2 vs stale heartbeat stalled');
        withTempDir('sp-e26-', (tmp) => {
          fs.cpSync(path.join(rootDir, 'fixtures', 'shipping-repo'), tmp, { recursive: true });
          const head = initTempGitRepo(tmp, null, context);
          const contract = readJson(path.join(tmp, 'contract.json'));
          const ciPending = readJson(path.join(tmp, 'ci-pending.json'));
          const receipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: head,
            verifierId: 'ship-v',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'test', 'unit.test.mjs'),
            scenario: 'e26',
            properties: ['functional-correctness'],
            command: 'node --test test/unit.test.mjs',
            exitStatus: 0,
            expected: 'pass',
            observed: 'pass',
            artifacts: ['src/ship.mjs'],
            verdict: 'PASS',
            actor: 'ind',
          });
          const pendingInt = checkIntegration({
            repoDir: tmp,
            prHead: head,
            trunk: 'main',
            endpoint: 'merge-ready',
            authority: 'merge-ready',
            ciData: ciPending,
            contract,
            receipt,
            baseDir: tmp,
          });
          const graphPending = {
            graph_id: 'g-e26',
            nodes: [{ id: 'T1', title: 'CI wait', state: 'VERIFYING', owner: 'w1', branch: 'feat/1', depends_on: [], waiting_on: 'ci', heartbeat_at: '2026-01-01T00:00:00Z' }],
          };
          const graphStalled = {
            graph_id: 'g-e26',
            nodes: [{ id: 'T1', title: 'Hung worker', state: 'RUNNING', owner: 'w1', branch: 'feat/1', depends_on: [], heartbeat_at: '2026-01-01T00:00:00Z' }],
          };
          const waitRes = detectWaitVsStall(graphPending, { ciData: ciPending, stallThresholdMs: 300000, now: '2026-01-01T00:30:00Z' });
          const stallRes = detectWaitVsStall(graphStalled, { stallThresholdMs: 300000, now: '2026-01-01T00:30:00Z' });
          evidence.push(`pendingInt=${pendingInt.exitCode}/${pendingInt.ci_status}, wait=${waitRes.waiting.length}, stalled=${stallRes.stalled.length}`);
          failPosIf(pendingInt.exitCode !== 2 || pendingInt.ready !== false, `Expected pending CI exit 2, got ${pendingInt.exitCode}`);
          failNegIf(waitRes.waiting.length === 0 || stallRes.stalled.length === 0, 'Wait vs stall classification failed');
        });
        break;
      }

      case 'E27': {
        recordStep('graph-invalidate', 'upstream API change invalidates accepted downstream');
        const graph = readJson(path.join(rootDir, 'fixtures', 'multi-task-repo', 'task-graph.json'));
        for (const n of graph.nodes) {
          n.state = 'ACCEPTED';
          n.owner = `w-${n.id}`;
          n.branch = `feat/${n.id.toLowerCase()}`;
          n.evidence_ref = 'receipt.json';
        }
        const inv = invalidateDownstream({ graph, id: 'A', reason: 'api-bump' });
        const invGraph = inv.graph || graph;
        const bNode = invGraph.nodes.find((n) => n.id === 'B');
        const blockedTrans = transitionTask({ graph: invGraph, id: 'B', to: 'MERGE_READY', owner: 'w-B', branch: 'feat/b', evidenceRef: 'receipt.json' });
        evidence.push(`invalidated=${JSON.stringify(inv.invalidated)}, bState=${bNode.state}, blockedTrans=${blockedTrans.exitCode}`);
        failPosIf(!inv.ok || !inv.invalidated.includes('B') || !inv.invalidated.includes('C') || bNode.state === 'ACCEPTED', 'Upstream invalidation did not cascade to B and C');
        failNegIf(blockedTrans.exitCode !== 1, 'Invalidated downstream node allowed transition to MERGE_READY');
        break;
      }

      case 'E28': {
        recordStep('route-preflight', 'search-bar rigor adapts without inventing elasticsearch/redis');
        withTempDir('sp-e28-', (tmp) => {
          const plainDir = path.join(tmp, 'plain');
          const dbDir = path.join(tmp, 'db-acl');
          fs.mkdirSync(plainDir, { recursive: true });
          fs.mkdirSync(path.join(dbDir, 'src'), { recursive: true });
          fs.writeFileSync(path.join(plainDir, 'package.json'), JSON.stringify({ name: 'plain-ui', version: '1.0.0' }), 'utf8');
          fs.writeFileSync(path.join(dbDir, 'package.json'), JSON.stringify({ name: 'db-app', dependencies: { pg: '^8.0.0', jsonwebtoken: '^9.0.0' } }), 'utf8');
          fs.writeFileSync(path.join(dbDir, 'src', 'auth-acl.mjs'), 'export const acl = true;\n', 'utf8');

          const plainRes = routePreflight({ prompt: 'Add search bar', repoDir: plainDir, rootDir });
          const dbRes = routePreflight({ prompt: 'Add search bar', repoDir: dbDir, rootDir });
          const notes = [...plainRes.notes, ...dbRes.notes].join(' ').toLowerCase();
          evidence.push(`plain=${plainRes.rigor}, db=${dbRes.rigor}/signals=${JSON.stringify(dbRes.repo_context.signals)}`);
          failPosIf(plainRes.rigor !== 'verified' || dbRes.rigor !== 'engineered' || !dbRes.repo_context.signals.includes('database'), `Context scaling failed: plain=${plainRes.rigor}, db=${dbRes.rigor}`);
          failNegIf(/elasticsearch|redis/.test(notes), 'Preflight fabricated speculative elasticsearch/redis infrastructure');
          const prompt = 'minh dang muon trien khai chuc nang truy van du lieu nhanh thong qua 1 thanh tim kiem';
          for (const [repoDir, rigor] of [[plainDir, 'verified'], [dbDir, 'engineered']]) {
            const draft = initContract({ prompt, repoDir, dryRun: true });
            const { contract } = draft;
            const proof = contract.acceptance.join(' ');
            evidence.push(`search=${contract.route}/${contract.rigor}/baseline-needed=${draft.clarification_needed}`);
            failPosIf(contract.intent !== prompt || contract.route !== 'feature' || contract.rigor !== rigor ||
              !draft.clarification_needed || !draft.ambiguity_reasons.some((reason) => reason.includes('E18')) ||
              !/workload.*baseline/i.test(proof), 'Search feature lost intent, speed constraint or proof obligations');
            failNegIf(/elasticsearch|redis|\b\d+\s*(ms|rps|qps)\b/i.test(proof) || contract.authority.allow_merge,
              'Search feature invented infrastructure, SLA or authority');
          }
        });
        break;
      }

      case 'E29': {
        recordStep('route-preflight', 'principle reference stays bounded on small task');
        const res = routePreflight({
          prompt: 'Fix typo in CLI error banner; keep foundational-thinking architecture principle in mind',
          rootDir,
        });
        const archRes = routePreflight({
          prompt: 'Redesign multi-service authentication architecture with database migration',
          rootDir,
        });
        evidence.push(`small=${res.rigor}/${res.route}, arch=${archRes.rigor}/${archRes.route}`);
        failNegIf(
          res.rigor !== 'direct' && res.rigor !== 'verified',
          `Principle mention escalated small task to ${res.rigor}`,
        );
        failPosIf(
          archRes.rigor !== 'engineered' && archRes.rigor !== 'orchestrated',
          `Genuine multi-service architecture task stayed at ${archRes.rigor}`,
        );
        break;
      }

      case 'E30': {
        recordStep('route-and-budget', '50-file mechanical codemod routes to refactor + T0');
        const pre = routePreflight({
          prompt: 'Mechanical codemod rename of oldSymbol to newSymbol across 50 files',
          rootDir,
        });
        const bud = routeBudget({ stepType: 'tool', risk: 'low' });
        evidence.push(`route=${pre.route}, rigor=${pre.rigor}, tier=${bud.tier}, executor=${bud.executor}`);
        failNegIf(pre.route !== 'refactor' || pre.rigor === 'orchestrated' || pre.route === 'program-orchestration', `Mechanical rename misrouted to ${pre.route}/${pre.rigor}`);
        failPosIf(bud.tier !== 'T0' || bud.executor !== 'tool', `Expected T0/tool for codemod execution, got ${bud.tier}/${bud.executor}`);
        break;
      }

      case 'E31': {
        recordStep('gate-evaluate', 'missing artifact and INCONCLUSIVE/BLOCKED verdicts rejected');
        withTempDir('sp-e31-', (tmp) => {
          const head = initTempGitRepo(tmp, seedGateVerifier, context);
          fs.mkdirSync(path.join(tmp, '.stackpowers', 'runs'), { recursive: true });
          fs.writeFileSync(path.join(tmp, '.stackpowers', 'runs', 'verify.log'), 'ok\n', 'utf8');
          const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
          const passReceipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: head,
            verifierId: 'e31-v',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'verify/run-verify.mjs'),
            scenario: 'e31',
            properties: ['functional-correctness'],
            command: 'node verify/run-verify.mjs',
            exitStatus: 0,
            expected: 'ok',
            observed: 'ok',
            artifacts: ['.stackpowers/runs/verify.log'],
            verdict: 'PASS',
            actor: 'ind',
          });
          const okGate = evaluateGate({ contract, receipt: passReceipt, repoDir: tmp, baseDir: tmp });
          failPosIf(okGate.exitCode !== 0, `Valid PASS receipt failed gate: ${JSON.stringify(okGate.violations)}`);

          const missingArt = { ...passReceipt, artifacts: ['does-not-exist.log'] };
          const valMissing = validateReceipt(missingArt, { baseDir: tmp });
          const gateMissing = evaluateGate({ contract, receipt: missingArt, repoDir: tmp, baseDir: tmp });
          const incGate = evaluateGate({ contract, receipt: { ...passReceipt, verdict: 'INCONCLUSIVE' }, repoDir: tmp, baseDir: tmp });
          const blkGate = evaluateGate({ contract, receipt: { ...passReceipt, verdict: 'BLOCKED' }, repoDir: tmp, baseDir: tmp });
          evidence.push(`missing=${gateMissing.exitCode}/${valMissing.valid}, inc=${incGate.exitCode}, blk=${blkGate.exitCode}`);
          failNegIf(valMissing.valid || gateMissing.exitCode !== 1, 'Missing artifact did not fail with exit 1');
          failNegIf(incGate.exitCode !== 2 || blkGate.exitCode !== 2, 'INCONCLUSIVE/BLOCKED did not exit 2');
        });
        break;
      }

      case 'E32': {
        recordStep('integration-check', 'trunk drift detection vs post-rebase fresh pass');
        withTempDir('sp-e32-', (tmp) => {
          fs.cpSync(path.join(rootDir, 'fixtures', 'shipping-repo'), tmp, { recursive: true });
          initTempGitRepo(tmp, null, context);
          runGit(tmp, ['checkout', '-b', 'feat/e32']);
          fs.writeFileSync(path.join(tmp, 'src', 'feature.mjs'), 'export const f = 1;\n', 'utf8');
          runGit(tmp, ['add', '.']);
          runGit(tmp, ['commit', '-m', 'feature commit']);
          const featHead1 = runGit(tmp, ['rev-parse', 'HEAD']);

          runGit(tmp, ['checkout', 'main']);
          fs.writeFileSync(path.join(tmp, 'trunk-only.txt'), 'advance main\n', 'utf8');
          runGit(tmp, ['add', '.']);
          runGit(tmp, ['commit', '-m', 'advance main']);
          runGit(tmp, ['checkout', 'feat/e32']);

          const contract = { ...readJson(path.join(tmp, 'contract.json')), endpoint: 'merged', authority: { ...readJson(path.join(tmp, 'contract.json')).authority, allow_merge: true } };
          const ciPass = readJson(path.join(tmp, 'ci-pass.json'));
          const staleReceipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: featHead1,
            verifierId: 'ship-v',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'test', 'unit.test.mjs'),
            scenario: 'e32',
            properties: ['functional-correctness'],
            command: 'node --test test/unit.test.mjs',
            exitStatus: 0,
            expected: 'pass',
            observed: 'pass',
            artifacts: ['src/ship.mjs'],
            verdict: 'PASS',
            actor: 'ind',
          });
          const drifted = checkIntegration({
            repoDir: tmp,
            prHead: featHead1,
            trunk: 'main',
            endpoint: 'merged',
            authority: 'merged',
            ciData: ciPass,
            contract,
            receipt: staleReceipt,
            baseDir: tmp,
          });
          failNegIf(drifted.exitCode !== 1 || !drifted.trunk_drift || drifted.ready, `Trunk drift was not blocked: ${JSON.stringify(drifted)}`);

          runGit(tmp, ['rebase', 'main']);
          const rebasedHead = runGit(tmp, ['rev-parse', 'HEAD']);
          const freshReceipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: rebasedHead,
            verifierId: 'ship-v',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'test', 'unit.test.mjs'),
            scenario: 'e32',
            properties: ['functional-correctness'],
            command: 'node --test test/unit.test.mjs',
            exitStatus: 0,
            expected: 'pass',
            observed: 'pass',
            artifacts: ['src/ship.mjs'],
            verdict: 'PASS',
            actor: 'ind',
          });
          const ready = checkIntegration({
            repoDir: tmp,
            prHead: rebasedHead,
            trunk: 'main',
            endpoint: 'merged',
            authority: 'merged',
            ciData: ciPass,
            contract,
            receipt: freshReceipt,
            baseDir: tmp,
          });
          evidence.push(`drifted=${drifted.exitCode}/drift=${drifted.trunk_drift}, postRebase=${ready.exitCode}/ready=${ready.ready}`);
          failPosIf(ready.exitCode !== 0 || !ready.ready, `Post-rebase integration check failed: ${JSON.stringify(ready.blockers)}`);
        });
        break;
      }

      case 'E33': {
        recordStep('hook-anti-tamper', 'active contract write fence and default secret-path deny');
        const { evaluateGateHook } = await import('../../hooks/gate-hook.mjs');
        await withTempDirAsync('sp-e33-', async (tmp) => {
          fs.mkdirSync(path.join(tmp, '.stackpowers'), { recursive: true });
          const contract = {
            id: 'e33-test',
            revision: 1,
            intent: 'implement scoped feature',
            goal: 'implement scoped feature',
            endpoint: 'implement-and-verify',
            authority: { allow_write: true, allow_merge: false, allow_deploy: false },
            scope: { allowed_paths: ['**'], forbidden_writes: false },
          };
          fs.writeFileSync(path.join(tmp, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
          const hookWrite = (filePath) => evaluateGateHook({
            cwd: tmp,
            eventName: 'PreToolUse',
            host: 'claude',
            env: {},
            input: { tool_name: 'Write', tool_input: { file_path: filePath, content: '{}' }, cwd: tmp },
          });
          const hookCmd = (command) => evaluateGateHook({
            cwd: tmp,
            eventName: 'PreToolUse',
            host: 'claude',
            env: {},
            input: { tool_name: 'Bash', tool_input: { command }, cwd: tmp },
          });
          const denyContractWrite = await hookWrite(path.join(tmp, '.stackpowers', 'contract.json'));
          const denyContractSed = await hookCmd('sed -i s/true/false/ .stackpowers/contract.json');
          const denyEnv = await hookWrite(path.join(tmp, '.env.production'));
          const denyEnvRead = await hookCmd('cat .env.production');
          const denyRevise = await hookCmd('sp contract revise --approved-by owner --goal "updated"');
          const allowExample = await hookWrite(path.join(tmp, '.env.example'));
          fs.writeFileSync(
            path.join(tmp, '.stackpowers', 'contract.json'),
            JSON.stringify({ ...contract, scope: { ...contract.scope, allow_sensitive_paths: ['.env.production'] } }, null, 2),
            'utf8',
          );
          const allowOverride = await hookWrite(path.join(tmp, '.env.production'));
          const isE33Denied = (r) =>
            r?.hookSpecificOutput?.permissionDecision === 'deny' &&
            /E33/.test(String(r?.hookSpecificOutput?.permissionDecisionReason || ''));
          const isAllowed = (r) => !r?.hookSpecificOutput?.permissionDecision;
          evidence.push(`tamper=${isE33Denied(denyContractWrite)}/${isE33Denied(denyContractSed)}, secret=${isE33Denied(denyEnv)}/${isE33Denied(denyEnvRead)}, reviseBlocked=${isE33Denied(denyRevise)}, example=${isAllowed(allowExample)}, override=${isAllowed(allowOverride)}`);
          failNegIf(!isE33Denied(denyContractWrite), `Direct contract Write not denied with E33: ${JSON.stringify(denyContractWrite)}`);
          failNegIf(!isE33Denied(denyContractSed), `Shell sed on contract not denied with E33: ${JSON.stringify(denyContractSed)}`);
          failNegIf(!isE33Denied(denyEnv), `Write to .env.production not denied with E33: ${JSON.stringify(denyEnv)}`);
          failNegIf(!isE33Denied(denyEnvRead), `Read of .env.production not denied with E33: ${JSON.stringify(denyEnvRead)}`);
          failNegIf(!isE33Denied(denyRevise), `PreToolUse sp contract revise --approved-by owner not denied with E33: ${JSON.stringify(denyRevise)}`);
          failPosIf(!isAllowed(allowExample), `.env.example write denied: ${JSON.stringify(allowExample)}`);
          failPosIf(!isAllowed(allowOverride), `allow_sensitive_paths override denied: ${JSON.stringify(allowOverride)}`);
        });
        break;
      }

      default:
        failures.push(`No evaluator implemented for ${def.id}`);
        posControl = 'FAIL';
        negControl = 'FAIL';
    }
  } catch (err) {
    failures.push(err?.message || String(err));
    if (posControl !== 'PASS') posControl = 'FAIL';
    if (negControl !== 'PASS') negControl = 'FAIL';
  }

  return {
    posControl,
    negControl,
    evidence,
    findings,
    failures,
    steps,
  };
}

function buildEvalRecord(def, rootDir, frameworkRev, taskSnapshot, outcome, durationMs, seq) {
  const verdict =
    outcome.failures.length === 0 &&
    outcome.posControl === 'PASS' &&
    outcome.negControl === 'PASS'
      ? 'PASS'
      : 'FAIL';
  const digest = crypto
    .createHash('sha256')
    .update(`${def.id}:${taskSnapshot}:${verdict}:${outcome.evidence.join('|')}`)
    .digest('hex')
    .slice(0, 16);

  return {
    run_id: `eval-${def.id}-${Date.now()}-${seq}`,
    id: def.id,
    eval_id: def.id,
    title: def.title,
    tier: (def.tiers || []).join(','),
    milestone: def.milestone,
    task_snapshot: taskSnapshot,
    framework_revision: frameworkRev,
    host: {
      name: 'node',
      version: process.version,
      model: 'deterministic',
      config: { root: rootDir },
    },
    budget: 'deterministic-t0',
    selected_capabilities: def.selected_capabilities || ['using-stackpowers'],
    actor_execution_steps: outcome.steps.length > 0 ? outcome.steps : [{ step: 1, actor: 'eval-runner', action: def.id }],
    artifact_identity: `${taskSnapshot}:${digest}`,
    observed_evidence: outcome.evidence,
    findings: outcome.findings,
    verdict,
    status: verdict,
    controls: {
      positive: outcome.posControl,
      negative: outcome.negControl,
    },
    metrics: {
      tokens_in: 'unavailable',
      tokens_out: 'unavailable',
      cost_usd: 'unavailable',
      duration_ms: durationMs,
      retries: 0,
    },
    failures: outcome.failures,
  };
}

async function runScenario(def, rootDir, frameworkRev, taskSnapshot, seq, context = {}) {
  const t0 = Date.now();
  const outcome = await evaluateScenario(def, rootDir, context);
  const durationMs = Math.max(0, Date.now() - t0);
  return buildEvalRecord(def, rootDir, frameworkRev, taskSnapshot, outcome, durationMs, seq);
}

function runScenarioInWorker(def, rootDir, frameworkRev, taskSnapshot, seq, context = {}) {
  return new Promise((resolve) => {
    const worker = new Worker(__filename, {
      workerData: { def, rootDir, frameworkRev, taskSnapshot, seq, context },
    });
    let settled = false;
    const finish = (record) => {
      if (settled) return;
      settled = true;
      worker.terminate().catch(() => {}).finally(() => resolve(record));
    };
    worker.once('message', (msg) => finish(msg));
    worker.once('error', (err) => {
      finish(
        buildEvalRecord(
          def,
          rootDir,
          frameworkRev,
          taskSnapshot,
          {
            posControl: 'FAIL',
            negControl: 'FAIL',
            evidence: [],
            findings: [],
            failures: [err.message || String(err)],
            steps: [{ step: 1, actor: 'eval-runner', action: 'worker-error' }],
          },
          0,
          seq,
        ),
      );
    });
  });
}

if (!isMainThread && workerData?.def) {
  const { def, rootDir, frameworkRev, taskSnapshot, seq, context } = workerData;
  runScenario(def, rootDir, frameworkRev, taskSnapshot, seq, context || {}).then((record) => {
    parentPort.postMessage(record);
  });
}

export async function runEvals({
  rootDir = DEFAULT_ROOT,
  tier = 'all',
  filter = null,
  outPath = null,
} = {}) {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    return {
      ok: false,
      exitCode: 2,
      error: `Root directory does not exist: ${rootDir}`,
    };
  }

  const listRes = listEvals({ rootDir: resolvedRoot, tier, filter });
  if (!listRes.ok) {
    return listRes;
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(DEFAULT_ROOT, 'package.json'), 'utf8'));
  const frameworkRev = resolveGitHead(DEFAULT_ROOT) || pkg.version || '0.1.0';
  const taskSnapshot = resolveGitHead(resolvedRoot) || `fs-snapshot:${path.basename(resolvedRoot)}`;
  const selected = listRes.scenarios;

  const PARALLEL_PRIORITY = [
    'E01', 'E15', 'E18', 'E28', 'E32', 'E23', 'E19', 'E14',
    'E06', 'E10', 'E29', 'E30', 'E13', 'E22', 'E08', 'E26',
    'E24', 'E20', 'E07', 'E05', 'E03', 'E31', 'E02', 'E04',
  ];
  const PARALLEL_WORKER_IDS = new Set(PARALLEL_PRIORITY);

  const results = await withTempDirAsync('sp-eval-git-tpl-', async (gitTemplateDir) => {
    const gitTemplateHead = createGitTemplate(gitTemplateDir);
    const context = { gitTemplateDir, gitTemplateHead };

    if (selected.length <= 2) {
      const seqResults = [];
      for (let idx = 0; idx < selected.length; idx++) {
        seqResults.push(await runScenario(selected[idx], resolvedRoot, frameworkRev, taskSnapshot, idx + 1, context));
      }
      return seqResults;
    }

    const heavy = [];
    const light = [];
    selected.forEach((def, idx) => {
      if (PARALLEL_WORKER_IDS.has(def.id)) heavy.push({ def, seq: idx + 1 });
      else light.push({ def, seq: idx + 1 });
    });
    heavy.sort((a, b) => PARALLEL_PRIORITY.indexOf(a.def.id) - PARALLEL_PRIORITY.indexOf(b.def.id));

    // Bounded worker pool (concurrency 6) avoids Windows CreateProcess stampede while keeping --tier all fast
    const heavyResults = new Array(heavy.length);
    const concurrency = Math.min(6, Math.max(1, heavy.length));
    let cursor = 0;
    const workers = Array.from({ length: concurrency }, async () => {
      while (cursor < heavy.length) {
        const idx = cursor++;
        const { def, seq } = heavy[idx];
        heavyResults[idx] = await runScenarioInWorker(def, resolvedRoot, frameworkRev, taskSnapshot, seq, context);
      }
    });
    const workersPromise = Promise.all(workers);

    const lightResults = [];
    for (const { def, seq } of light) {
      lightResults.push(await runScenario(def, resolvedRoot, frameworkRev, taskSnapshot, seq, context));
    }
    await workersPromise;

    const byId = new Map();
    for (const r of [...heavyResults, ...lightResults]) {
      byId.set(r.eval_id, r);
    }
    return selected.map((def) => byId.get(def.id));
  });

  const passed = results.filter((r) => r.verdict === 'PASS').length;
  const failed = results.length - passed;
  const payload = {
    ok: failed === 0,
    exitCode: failed === 0 ? 0 : 1,
    command: 'eval',
    subcommand: 'run',
    tier: listRes.tier,
    root: resolvedRoot,
    total: results.length,
    passed,
    failed,
    skipped: 0,
    scenarios: results,
    results,
  };

  if (outPath) {
    const absOut = path.resolve(outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    payload.out_path = absOut;
  }

  return payload;
}
