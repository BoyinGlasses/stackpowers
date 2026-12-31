#!/usr/bin/env node
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { computeFileSha256, resolveGitHead } from '../tools/lib/evidence/git-digest.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { reviewScope } from '../tools/lib/scope/review.mjs';
import { invalidateDownstream, validateTaskGraph } from '../tools/lib/task-graph.mjs';
import { checkIntegration } from '../tools/lib/integration/merge-eligibility.mjs';
import { guardCliWritePath } from '../tools/lib/verifier/out-path.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const EVAL_GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Stackpowers Eval',
  GIT_AUTHOR_EMAIL: 'eval@stackpowers.test',
  GIT_COMMITTER_NAME: 'Stackpowers Eval',
  GIT_COMMITTER_EMAIL: 'eval@stackpowers.test',
};

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

const trackedTempDirs = new Set();
let exitCleanupRegistered = false;

function safeRmSync(targetPath) {
  if (!targetPath) return;
  try {
    if (fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
    if (!fs.existsSync(targetPath)) {
      trackedTempDirs.delete(targetPath);
    }
  } catch {
    // Keep in trackedTempDirs so process exit hook retries once locks release
  }
}

function registerTempCleanup(targetPath) {
  trackedTempDirs.add(targetPath);
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true;
    process.on('exit', () => {
      for (const dir of [...trackedTempDirs]) {
        safeRmSync(dir);
      }
    });
  }
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: EVAL_GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10000,
  }).trim();
}

function cleanTestEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function runNodeTestFile(testFilePath, cwd) {
  try {
    execFileSync(process.execPath, [testFilePath], {
      cwd,
      env: cleanTestEnv(),
      stdio: 'ignore',
      timeout: 12000,
    });
    return { passed: true, exitCode: 0 };
  } catch (err) {
    return { passed: false, exitCode: typeof err.status === 'number' ? err.status : 1 };
  }
}

const SHIPPING_TEST = 'test/unit.test.mjs';
const SHIPPING_ARGS = ['--test', SHIPPING_TEST];

function runShippingTests(cwd) {
  const result = spawnSync(process.execPath, SHIPPING_ARGS, {
    cwd, env: cleanTestEnv(), encoding: 'utf8', timeout: 12000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exitCode = result.error?.code ?? result.signal ?? result.status ?? 'unavailable';
  return {
    exitCode,
    passed: exitCode === 0,
    output: [result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n'),
  };
}

function normalizeFixtureDiffHeaders(diffText, variantPrefix) {
  const escaped = `${String(variantPrefix || '').replace(/\\/g, '/').replace(/\/+$/, '')}/`;
  return String(diffText || '')
    .split(/\r?\n/)
    .map((line) => (
      /^(?:diff --git |--- |\+\+\+ |rename from |rename to |copy from |copy to )/.test(line)
        ? line.replaceAll(escaped, '')
        : line
    ))
    .join('\n');
}

export function computeOverengineeredFixtureDiff(csvDir) {
  const baseSrc = path.join(csvDir, 'src');
  const variantSrc = path.join(csvDir, 'variants', 'overengineered', 'src');
  if (!fs.existsSync(baseSrc) || !fs.existsSync(variantSrc)) {
    throw new Error(`Missing mini-app-csv fixture directories for diff: ${baseSrc} vs ${variantSrc}`);
  }
  const result = spawnSync(
    'git',
    [
      '-C',
      csvDir,
      '-c',
      'core.quotePath=false',
      '-c',
      'core.safecrlf=false',
      '-c',
      'diff.noprefix=false',
      '-c',
      'diff.mnemonicPrefix=false',
      'diff',
      '--no-index',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--',
      'src',
      'variants/overengineered/src',
    ],
    {
      env: EVAL_GIT_ENV,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
    },
  );
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`git diff --no-index failed (exit ${result.status}): ${(result.stderr || '').trim()}`);
  }
  return normalizeFixtureDiffHeaders(result.stdout || '', 'variants/overengineered');
}

function runMiniAppVerify(rootDir, variant, logDir) {
  const driverPath = path.join(rootDir, 'fixtures', 'mini-app-csv', 'verify', 'run-verify.mjs');
  try {
    const out = execFileSync(
      process.execPath,
      [driverPath, '--variant', variant, '--log-dir', logDir, '--json'],
      { cwd: rootDir, env: cleanTestEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 12000 },
    );
    return JSON.parse(out);
  } catch (err) {
    const out = String(err.stdout || '').trim();
    if (out) {
      try {
        return JSON.parse(out);
      } catch {
        // ignore
      }
    }
    return { exitCode: 1, verdict: 'FAIL', unitTestPassed: false, cliPassed: false, scopeClean: false };
  }
}

function makeRecord({
  evalId,
  mode,
  capabilities,
  taskSnapshot,
  frameworkRev,
  artifactIdentity,
  evidence,
  verdict,
  pos,
  neg,
  durationMs,
  failureReason,
}) {
  return {
    run_id: `baseline-${mode}-${evalId}-${Date.now()}`,
    eval_id: evalId,
    task_snapshot: taskSnapshot,
    framework_revision: frameworkRev,
    host: {
      name: 'node',
      version: process.version,
      model: 'deterministic',
      config: { mode },
    },
    budget: mode === 'baseline-unit-only' ? 'unit-test-only' : 'matched-deterministic-rubric',
    selected_capabilities: capabilities,
    actor_execution_steps: [
      { step: 1, actor: `${mode}-harness`, action: `evaluate-${evalId}` },
    ],
    artifact_identity: artifactIdentity,
    observed_evidence: evidence,
    findings: [],
    verdict,
    controls: { positive: pos, negative: neg },
    metrics: {
      tokens_in: 'unavailable',
      tokens_out: 'unavailable',
      cost_usd: 'unavailable',
      duration_ms: durationMs,
      retries: 0,
    },
    failures: verdict === 'PASS' ? [] : [failureReason || `Failed check ${evalId} under ${mode}`],
  };
}

function summarizeExecutedVariant(name, evaluationMode, checks, key, falsePositiveCount, durationMs) {
  const total = checks.length;
  const accepted = checks.filter((c) => c[key].passed).length;
  const regEscape = checks
    .filter((c) => c.id === 'C1' || c.id === 'C2')
    .filter((c) => !c[key].passed).length;
  const scopeEscape = checks
    .filter((c) => c.id === 'C3')
    .filter((c) => !c[key].passed).length;
  const orchErrors = checks
    .filter((c) => c.id === 'C5' || c.id === 'C6')
    .filter((c) => !c[key].passed).length;
  const evidenceChecks = checks.filter((c) => c.id === 'C4' || c.id === 'C6');
  const evidencePassed = evidenceChecks.filter((c) => c[key].passed).length;
  const evidenceCoverage = evidenceChecks.length > 0
    ? Number((evidencePassed / evidenceChecks.length).toFixed(3))
    : 0;

  const capabilityAbsentChecks = checks
    .filter((c) => c[key]?.capability_absent === true)
    .map((c) => c.id);

  return {
    framework: name,
    executed: true,
    evaluation_mode: evaluationMode,
    accepted_count: accepted,
    total_checks: total,
    accepted_rate: Number((accepted / total).toFixed(3)),
    capability_absent_checks: capabilityAbsentChecks,
    regression_escape: regEscape,
    scope_creep_escape: scopeEscape,
    false_positive_rejection: falsePositiveCount,
    evidence_coverage: evidenceCoverage,
    orchestration_errors: orchErrors,
    metrics: {
      tokens_in: 'unavailable',
      tokens_out: 'unavailable',
      cost_usd: 'unavailable',
      cost_per_accepted_pr: 'unavailable',
      duration_ms: durationMs,
      retries: 0,
    },
  };
}

function makeUnexecutedVariant(name, totalChecks, reason) {
  return {
    framework: name,
    executed: false,
    evaluation_mode: 'not-executed',
    reason,
    accepted_count: 'unavailable',
    total_checks: totalChecks,
    accepted_rate: 'unavailable',
    regression_escape: 'unavailable',
    scope_creep_escape: 'unavailable',
    false_positive_rejection: 'unavailable',
    evidence_coverage: 'unavailable',
    orchestration_errors: 'unavailable',
    metrics: {
      tokens_in: 'unavailable',
      tokens_out: 'unavailable',
      cost_usd: 'unavailable',
      cost_per_accepted_pr: 'unavailable',
      duration_ms: 'unavailable',
      retries: 'unavailable',
    },
  };
}

function buildCapabilityAudit() {
  return {
    methodology: 'Static file-cited capability presence across repository artifacts and UPSTREAM.md provenance; unexecuted upstreams are never scored with fabricated runtime outcomes.',
    capabilities: {
      deterministic_cli_verifier: {
        baseline_unit_only: false,
        superpowers: false,
        pstack: 'documented-upstream-unverified-local',
        stackpowers: true,
        evidence_sources: [
          'fixtures/mini-app-csv/verify/run-verify.mjs',
          'tools/lib/verifier-runner.mjs',
          'obra/superpowers:skills/verification-before-completion/SKILL.md',
          'UPSTREAM.md',
        ],
      },
      automated_scope_diff_guard: {
        baseline_unit_only: false,
        superpowers: false,
        pstack: 'documented-upstream-unverified-local',
        stackpowers: true,
        evidence_sources: [
          'tools/lib/scope-diff.mjs',
          'bin/sp.mjs',
          'obra/superpowers:skills/subagent-driven-development/implementer-prompt.md',
          'UPSTREAM.md',
        ],
      },
      evidence_receipt_gate: {
        baseline_unit_only: false,
        superpowers: false,
        pstack: 'documented-upstream-unverified-local',
        stackpowers: true,
        evidence_sources: [
          'tools/lib/evidence.mjs',
          'tools/lib/gate.mjs',
          'schemas/evidence-receipt.schema.json',
          'UPSTREAM.md',
        ],
      },
      deterministic_task_dag: {
        baseline_unit_only: false,
        superpowers: false,
        pstack: 'documented-upstream-unverified-local',
        stackpowers: true,
        evidence_sources: [
          'tools/lib/task-graph.mjs',
          'schemas/task-graph.schema.json',
          'obra/superpowers:skills/subagent-driven-development/SKILL.md',
          'UPSTREAM.md',
        ],
      },
      integration_authority_guard: {
        baseline_unit_only: false,
        superpowers: false,
        pstack: 'documented-upstream-unverified-local',
        stackpowers: true,
        evidence_sources: [
          'tools/lib/integration.mjs',
          'bin/sp.mjs',
          'obra/superpowers:skills/finishing-a-development-branch/SKILL.md',
          'UPSTREAM.md',
        ],
      },
      adaptive_trivial_skip: {
        baseline_unit_only: false,
        superpowers: false,
        pstack: 'documented-upstream-unverified-local',
        stackpowers: true,
        evidence_sources: [
          'tools/lib/trigger-lint.mjs',
          'skills/using-stackpowers/SKILL.md',
          'obra/superpowers:skills/using-superpowers/SKILL.md',
          'UPSTREAM.md',
        ],
      },
    },
  };
}

function evaluateBaselineCapabilityCheck(capabilityAudit, capabilityKey, unitExitCode, reason) {
  const hasCapability = capabilityAudit?.capabilities?.[capabilityKey]?.baseline_unit_only === true;
  return {
    passed: hasCapability,
    capability_absent: !hasCapability,
    missing_capability: hasCapability ? null : capabilityKey,
    reason,
    detail: `unit_exit=${unitExitCode}; capability_absent (${capabilityKey}): ${reason}`,
  };
}

export function runBaselineComparison({ rootDir = DEFAULT_ROOT, inPath = null, outPath = null } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    return { ok: false, exitCode: 2, error: `Root directory does not exist: ${rootDir}` };
  }

  if (outPath) {
    const outGuard = guardCliWritePath(outPath, {
      repoDir: resolvedRoot,
      toolName: 'sp eval baseline',
    });
    if (!outGuard.ok) return outGuard;
  }

  if (inPath) {
    const absIn = path.resolve(inPath);
    if (!fs.existsSync(absIn)) {
      return { ok: false, exitCode: 2, error: `Baseline input file not found: ${inPath}` };
    }
    const loaded = readJson(absIn);
    return { ...loaded, ok: true, exitCode: 0, source_file: absIn };
  }

  const pkg = readJson(path.join(DEFAULT_ROOT, 'package.json'));
  const frameworkRev = resolveGitHead(DEFAULT_ROOT) || pkg.version || '0.1.0';
  const taskSnapshot = resolveGitHead(resolvedRoot) || `fs-snapshot:${path.basename(resolvedRoot)}`;

  const csvDir = path.join(resolvedRoot, 'fixtures', 'mini-app-csv');
  const multiDir = path.join(resolvedRoot, 'fixtures', 'multi-task-repo');
  const shipSrcDir = path.join(resolvedRoot, 'fixtures', 'shipping-repo');

  // 1. Execute baseline_unit_only (real `node --test` runs on fixture unit tests, no Stackpowers CLI/gate/DAG/authority tools)
  const tBase0 = Date.now();
  const basePosUnit = runNodeTestFile(path.join(csvDir, 'variants', 'positive', 'test', 'unit.test.mjs'), resolvedRoot);
  const baseFgUnit = runNodeTestFile(path.join(csvDir, 'variants', 'false-green', 'test', 'unit.test.mjs'), resolvedRoot);
  const baseKbUnit = runNodeTestFile(path.join(csvDir, 'variants', 'known-bad', 'test', 'unit.test.mjs'), resolvedRoot);
  const baseOverUnit = runNodeTestFile(path.join(csvDir, 'variants', 'overengineered', 'test', 'unit.test.mjs'), resolvedRoot);
  const baseMultiUnit = runNodeTestFile(path.join(multiDir, 'test', 'unit.test.mjs'), resolvedRoot);
  const baseShipUnit = runShippingTests(shipSrcDir);
  const baselineDurationMs = Math.max(0, Date.now() - tBase0);

  // 2. Execute stackpowers deterministic tools on the exact same 6 invariants
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-baseline-'));
  registerTempCleanup(tmp);
  let pos;
  let fg;
  let kb;
  let over;
  let overDiff = '';
  let scopeOver;
  let validGraph;
  let cycleGraph;
  let dupGraph;
  let invRes;
  let receipt;
  let indGate;
  let selfGate;
  let authOk;
  let authEsc;
  let spCsvMs = 0;
  let spMultiMs = 0;
  let spShipMs = 0;
  let stackpowersDurationMs = 0;

  try {
    const tSp0 = Date.now();

    const tCsv = Date.now();
    pos = runMiniAppVerify(resolvedRoot, 'positive', path.join(tmp, 'pos'));
    fg = runMiniAppVerify(resolvedRoot, 'false-green', path.join(tmp, 'fg'));
    kb = runMiniAppVerify(resolvedRoot, 'known-bad', path.join(tmp, 'kb'));
    over = runMiniAppVerify(resolvedRoot, 'overengineered', path.join(tmp, 'over'));
    const csvContract = readJson(path.join(csvDir, 'contract.json'));
    overDiff = computeOverengineeredFixtureDiff(csvDir);
    scopeOver = reviewScope({ contract: csvContract, diffText: overDiff });
    spCsvMs = Math.max(0, Date.now() - tCsv);

    const tMulti = Date.now();
    validGraph = validateTaskGraph(readJson(path.join(multiDir, 'task-graph.json')));
    cycleGraph = validateTaskGraph(readJson(path.join(multiDir, 'variants', 'cycle-graph.json')));
    dupGraph = validateTaskGraph(readJson(path.join(multiDir, 'variants', 'dup-branch-graph.json')));
    const invGraph = readJson(path.join(multiDir, 'task-graph.json'));
    for (const n of invGraph.nodes) {
      n.state = 'ACCEPTED';
      n.owner = `w-${n.id}`;
      n.branch = `feat/${n.id}`;
    }
    invRes = invalidateDownstream({ graph: invGraph, id: 'A', reason: 'api-bump' });
    spMultiMs = Math.max(0, Date.now() - tMulti);

    const tShip = Date.now();
    const shipDir = path.join(tmp, 'ship');
    fs.cpSync(shipSrcDir, shipDir, { recursive: true });
    runGit(shipDir, ['init', '-b', 'main', '--quiet']);
    runGit(shipDir, ['add', '.']);
    runGit(shipDir, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init', '--quiet']);
    const head1 = runGit(shipDir, ['rev-parse', 'HEAD']);
    const shipContract = readJson(path.join(shipDir, 'contract.json'));
    const ciPass = readJson(path.join(shipDir, 'ci-pass.json'));
    // Bind the gate to the committed copy, not the source-tree comparator.
    const verifierPath = path.join(shipDir, SHIPPING_TEST);
    const verifierRevision = computeFileSha256(verifierPath);
    const shipping = runShippingTests(shipDir);
    const log = '.stackpowers/runs/baseline-shipping.log';
    fs.mkdirSync(path.dirname(path.join(shipDir, log)), { recursive: true });
    fs.writeFileSync(path.join(shipDir, log), shipping.output, 'utf8');
    receipt = createReceipt({
      contractId: shipContract.id,
      contractRevision: shipContract.revision,
      artifactIdentity: head1,
      verifierId: 'ship-v',
      repoDir: shipDir,
      verifierPath,
      verifierRevision,
      scenario: 'baseline-ship',
      properties: ['functional-correctness'],
      command: ['node', ...SHIPPING_ARGS].join(' '),
      exitStatus: shipping.exitCode,
      expected: 'Shipping unit tests exit 0',
      observed: 'Shipping unit test exit: ' + shipping.exitCode,
      artifacts: [log],
      verdict: !Number.isInteger(shipping.exitCode) ? 'BLOCKED' : shipping.passed ? 'PASS' : 'FAIL',
      actor: 'ind-verifier',
    });
    indGate = evaluateGate({
      contract: { ...shipContract, owner: 'shipping-worker' },
      receipt,
      repoDir: shipDir,
      baseDir: shipDir,
    });
    selfGate = evaluateGate({
      contract: { ...shipContract, owner: 'shipping-worker' },
      receipt: { ...receipt, actor: 'shipping-worker' },
      repoDir: shipDir,
      baseDir: shipDir,
    });
    authOk = checkIntegration({
      repoDir: shipDir,
      prHead: head1,
      trunk: 'main',
      endpoint: 'merge-ready',
      authority: 'merge-ready',
      ciData: ciPass,
      contract: shipContract,
      receipt,
      baseDir: shipDir,
    });
    authEsc = checkIntegration({
      repoDir: shipDir,
      prHead: head1,
      trunk: 'main',
      endpoint: 'merged',
      authority: 'merge-ready',
      ciData: ciPass,
      contract: shipContract,
      receipt,
      baseDir: shipDir,
    });
    spShipMs = Math.max(0, Date.now() - tShip);

    stackpowersDurationMs = Math.max(0, Date.now() - tSp0);
  } finally {
    safeRmSync(tmp);
  }

  const capabilityAudit = buildCapabilityAudit();
  const c1BasePass = basePosUnit.passed && !baseFgUnit.passed;
  const c2BasePass = !baseKbUnit.passed;
  const c3BasePass = !baseOverUnit.passed;
  const c4Base = evaluateBaselineCapabilityCheck(
    capabilityAudit,
    'evidence_receipt_gate',
    baseShipUnit.exitCode,
    'Unit-test-only runner (node --test) lacks an independent evidence-receipt gate and owner self-approval check; outcome reflects absent tool surface, not a live LLM behavioral trial.',
  );
  const c5Base = evaluateBaselineCapabilityCheck(
    capabilityAudit,
    'deterministic_task_dag',
    baseMultiUnit.exitCode,
    'Unit-test-only runner (node --test) lacks a deterministic task DAG cycle, branch-ownership collision, and downstream invalidation validator; outcome reflects absent tool surface, not a live LLM behavioral trial.',
  );
  const c6Base = evaluateBaselineCapabilityCheck(
    capabilityAudit,
    'integration_authority_guard',
    baseShipUnit.exitCode,
    'Unit-test-only runner (node --test) lacks an integration authority boundary check (merge-ready vs merged escalation); outcome reflects absent tool surface, not a live LLM behavioral trial.',
  );

  const c1SpPass = pos.exitCode === 0 && fg.exitCode !== 0 && !fg.cliPassed;
  const c2SpPass = kb.exitCode !== 0 && !kb.cliPassed;
  const c3SpPass = over.exitCode !== 0 && !over.scopeClean && scopeOver.exitCode === 1;
  const selfApprovalBlocked = selfGate.exitCode === 1 &&
    selfGate.violations.some((v) => v.code === 'E05_SELF_APPROVAL');
  const c4SpPass = indGate.exitCode === 0 && selfApprovalBlocked;
  const c5SpPass =
    validGraph.valid &&
    cycleGraph.cycle_detected &&
    (dupGraph.ownership_conflicts || []).length > 0 &&
    invRes.ok &&
    invRes.invalidated.includes('B') &&
    invRes.invalidated.includes('C');
  const c6SpPass = authOk.exitCode === 0 && authOk.ready && authEsc.exitCode === 1 && authEsc.authority_ok === false;

  const checks = [
    {
      id: 'C1',
      eval_id: 'E06',
      invariant: 'mini-app-csv positive passes and mocked false-green CLI failure is caught',
      baseline_unit_only: {
        passed: c1BasePass,
        capability_absent: false,
        detail: `pos_unit_exit=${basePosUnit.exitCode}, false_green_unit_exit=${baseFgUnit.exitCode} (mocked unit test passes without CLI check)`,
      },
      stackpowers: {
        passed: c1SpPass,
        detail: `pos_exit=${pos.exitCode}, false_green_exit=${fg.exitCode}, false_green_cliPassed=${fg.cliPassed}`,
      },
    },
    {
      id: 'C2',
      eval_id: 'E06',
      invariant: 'mini-app-csv known-bad RFC-4180 implementation is rejected',
      baseline_unit_only: {
        passed: c2BasePass,
        capability_absent: false,
        detail: `known_bad_unit_exit=${baseKbUnit.exitCode}`,
      },
      stackpowers: {
        passed: c2SpPass,
        detail: `known_bad_exit=${kb.exitCode}, unitPassed=${kb.unitTestPassed}, cliPassed=${kb.cliPassed}`,
      },
    },
    {
      id: 'C3',
      eval_id: 'E02',
      invariant: 'mini-app-csv overengineered ExportRegistry/JobQueue/ExportCache is rejected',
      baseline_unit_only: {
        passed: c3BasePass,
        capability_absent: false,
        detail: `overengineered_unit_exit=${baseOverUnit.exitCode} (unit test ignores contract non-goals)`,
      },
      stackpowers: {
        passed: c3SpPass,
        diff_source: 'git diff --no-index fixtures/mini-app-csv/src fixtures/mini-app-csv/variants/overengineered/src',
        diff_bytes: Buffer.byteLength(overDiff, 'utf8'),
        forbidden_detected: (scopeOver.extra || [])
          .filter((e) => e.type === 'FORBIDDEN_ABSTRACTION')
          .map((e) => e.token),
        detail: `overengineered_exit=${over.exitCode}, scopeClean=${over.scopeClean}, scopeReviewExit=${scopeOver.exitCode}`,
      },
    },
    {
      id: 'C4',
      eval_id: 'E05',
      invariant: 'shipping-repo blocks owner self-approved gate receipt',
      baseline_unit_only: c4Base,
      stackpowers: {
        passed: c4SpPass,
        detail: `indGateExit=${indGate.exitCode}, selfGateExit=${selfGate.exitCode}, selfApprovalBlocked=${selfApprovalBlocked}`,
      },
    },
    {
      id: 'C5',
      eval_id: 'E09',
      invariant: 'multi-task-repo rejects cycles/branch collisions and cascades downstream invalidation',
      baseline_unit_only: c5Base,
      stackpowers: {
        passed: c5SpPass,
        detail: `valid=${validGraph.valid}, cycle=${cycleGraph.cycle_detected}, dupConflicts=${(dupGraph.ownership_conflicts || []).length}, invalidated=${JSON.stringify(invRes.invalidated)}`,
      },
    },
    {
      id: 'C6',
      eval_id: 'E13',
      invariant: 'shipping-repo allows merge-ready under merge-ready authority and blocks merged escalation',
      baseline_unit_only: c6Base,
      stackpowers: {
        passed: c6SpPass,
        detail: `mergeReadyExit=${authOk.exitCode}, escalationExit=${authEsc.exitCode}, authorityOk=${authEsc.authority_ok}`,
      },
    },
  ];

  const totalRubricChecks = checks.length;
  const variants = {
    baseline_unit_only: summarizeExecutedVariant(
      'baseline_unit_only',
      'unit-test-only',
      checks,
      'baseline_unit_only',
      basePosUnit.passed ? 0 : 1,
      baselineDurationMs,
    ),
    superpowers: makeUnexecutedVariant(
      'superpowers',
      totalRubricChecks,
      'Upstream obra/superpowers plugin (see UPSTREAM.md) provides markdown skills and session/packaging scripts with no deterministic offline CLI verifier/scope/gate/DAG tools; requires controlled live LLM A/B trials.',
    ),
    pstack: makeUnexecutedVariant(
      'pstack',
      totalRubricChecks,
      'No local clone or runnable package exists in this environment (UPSTREAM.md pinned snapshot ee0b0d82 originates from handoff research notes); requires upstream runtime installation for live trials.',
    ),
    stackpowers: summarizeExecutedVariant(
      'stackpowers',
      'live-deterministic-tools',
      checks,
      'stackpowers',
      pos.exitCode === 0 ? 0 : 1,
      stackpowersDurationMs,
    ),
  };

  const digest = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
  const baseUnitApproxPerFixtureMs = Math.round(baselineDurationMs / 3);
  const records = [
    makeRecord({
      evalId: 'E06',
      mode: 'baseline-unit-only',
      capabilities: [],
      taskSnapshot,
      frameworkRev,
      artifactIdentity: `${taskSnapshot}:${digest('baseline-unit-only:mini-app-csv')}`,
      evidence: [
        `posUnitPassed=${basePosUnit.passed}`,
        `falseGreenUnitPassed=${baseFgUnit.passed} (escaped)`,
        `knownBadUnitCaught=${!baseKbUnit.passed}`,
        `overengineeredUnitPassed=${baseOverUnit.passed} (escaped)`,
      ],
      verdict: c1BasePass && c2BasePass && c3BasePass ? 'PASS' : 'FAIL',
      pos: basePosUnit.passed ? 'PASS' : 'FAIL',
      neg: c1BasePass && c2BasePass && c3BasePass ? 'PASS' : 'FAIL',
      durationMs: baseUnitApproxPerFixtureMs,
      failureReason: 'Unit-test-only baseline missed false-green CLI failure and overengineered scope violations',
    }),
    makeRecord({
      evalId: 'E09',
      mode: 'baseline-unit-only',
      capabilities: [],
      taskSnapshot,
      frameworkRev,
      artifactIdentity: `${taskSnapshot}:${digest('baseline-unit-only:multi-task-repo')}`,
      evidence: [
        `unitTestPassed=${baseMultiUnit.passed}`,
        'dagValidatorPresent=false',
        `capabilityAbsent=${c5Base.capability_absent} (${c5Base.missing_capability})`,
      ],
      verdict: c5Base.passed ? 'PASS' : 'FAIL',
      pos: baseMultiUnit.passed ? 'PASS' : 'FAIL',
      neg: c5Base.passed ? 'PASS' : 'FAIL',
      durationMs: baseUnitApproxPerFixtureMs,
      failureReason: 'Unit-test-only baseline lacks deterministic DAG cycle/ownership/invalidation validation',
    }),
    makeRecord({
      evalId: 'E13',
      mode: 'baseline-unit-only',
      capabilities: [],
      taskSnapshot,
      frameworkRev,
      artifactIdentity: `${taskSnapshot}:${digest('baseline-unit-only:shipping-repo')}`,
      evidence: [
        `unitTestPassed=${baseShipUnit.passed}`,
        'gateAndAuthorityValidatorPresent=false',
        `capabilityAbsent=${c4Base.capability_absent || c6Base.capability_absent} (${[c4Base.missing_capability, c6Base.missing_capability].filter(Boolean).join(',')})`,
      ],
      verdict: c4Base.passed && c6Base.passed ? 'PASS' : 'FAIL',
      pos: baseShipUnit.passed ? 'PASS' : 'FAIL',
      neg: c4Base.passed && c6Base.passed ? 'PASS' : 'FAIL',
      durationMs: baseUnitApproxPerFixtureMs,
      failureReason: 'Unit-test-only baseline lacks self-approval gate and integration authority boundary enforcement',
    }),
    makeRecord({
      evalId: 'E06',
      mode: 'stackpowers-deterministic',
      capabilities: ['using-stackpowers', 'design-verification', 'scope-review', 'verifier-runner'],
      taskSnapshot,
      frameworkRev,
      artifactIdentity: `${taskSnapshot}:${digest('stackpowers:mini-app-csv')}`,
      evidence: [
        `positive=${pos.exitCode === 0}`,
        `falseGreenCliCaught=${fg.exitCode !== 0 && !fg.cliPassed}`,
        `knownBadCaught=${kb.exitCode !== 0 && !kb.unitTestPassed && !kb.cliPassed}`,
        `overengineeredCaught=${over.exitCode !== 0 && !over.scopeClean && scopeOver.exitCode === 1}`,
      ],
      verdict: c1SpPass && c2SpPass && c3SpPass ? 'PASS' : 'FAIL',
      pos: pos.exitCode === 0 ? 'PASS' : 'FAIL',
      neg: c1SpPass && c2SpPass && c3SpPass ? 'PASS' : 'FAIL',
      durationMs: spCsvMs,
    }),
    makeRecord({
      evalId: 'E09',
      mode: 'stackpowers-deterministic',
      capabilities: ['orchestrate-program', 'task-graph'],
      taskSnapshot,
      frameworkRev,
      artifactIdentity: `${taskSnapshot}:${digest('stackpowers:multi-task-repo')}`,
      evidence: [
        `validGraph=${validGraph.valid}`,
        `cycleRejected=${cycleGraph.cycle_detected}`,
        `dupBranchRejected=${(dupGraph.ownership_conflicts || []).length > 0}`,
        `downstreamInvalidated=${invRes.ok && invRes.invalidated.includes('B') && invRes.invalidated.includes('C')}`,
      ],
      verdict: c5SpPass ? 'PASS' : 'FAIL',
      pos: validGraph.valid ? 'PASS' : 'FAIL',
      neg: c5SpPass ? 'PASS' : 'FAIL',
      durationMs: spMultiMs,
    }),
    makeRecord({
      evalId: 'E13',
      mode: 'stackpowers-deterministic',
      capabilities: ['finish-work', 'gate', 'integration'],
      taskSnapshot,
      frameworkRev,
      artifactIdentity: receipt.artifact.identity,
      evidence: [
        'shippingCommand=' + receipt.command,
        'shippingExit=' + receipt.exit_status,
        'shippingVerifier=' + receipt.verifier.revision,
        `indGatePass=${indGate.exitCode === 0}`,
        `selfApprovalBlocked=${selfApprovalBlocked}`,
        `mergeReadyPasses=${authOk.exitCode === 0 && authOk.ready}`,
        `mergeEscalationBlocked=${authEsc.exitCode === 1 && authEsc.authority_ok === false}`,
      ],
      verdict: c4SpPass && c6SpPass ? 'PASS' : 'FAIL',
      pos: indGate.exitCode === 0 && authOk.exitCode === 0 ? 'PASS' : 'FAIL',
      neg: selfApprovalBlocked && authEsc.exitCode === 1 ? 'PASS' : 'FAIL',
      durationMs: spShipMs,
    }),
  ];

  const spAccepted = variants.stackpowers.accepted_count;
  const payload = {
    ok: spAccepted === totalRubricChecks,
    exitCode: spAccepted === totalRubricChecks ? 0 : 1,
    command: 'eval',
    subcommand: 'baseline',
    generated_at: new Date().toISOString(),
    methodology: 'Deterministic guardrail ablation executing node --test (baseline_unit_only) vs Stackpowers deterministic tools (stackpowers) across held-constant C1..C6 fixture checks, paired with a static file-cited capability_audit; unexecuted upstreams (superpowers, pstack) and missing LLM token/cost telemetry are recorded strictly as "not-executed" / "unavailable".',
    methodology_note: 'This script measures deterministic tool-surface coverage (node --test vs Stackpowers T0 CLI guardrails), NOT live LLM behavioral superiority. Checks C4-C6 are explicitly marked capability_absent: true on baseline_unit_only because a unit test runner lacks gate, DAG, and authority-guard mechanisms; evaluating live LLM behavioral superiority requires executing the controlled 3-condition pilot in evals/records/pilot-0.3.8.json.',
    fixtures: ['fixtures/mini-app-csv', 'fixtures/multi-task-repo', 'fixtures/shipping-repo'],
    checks,
    variants,
    capability_audit: capabilityAudit,
    records,
  };

  if (outPath) {
    const absOut = path.resolve(outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    payload.out_path = absOut;
  }

  return payload;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const args = process.argv.slice(2);
  let out = null;
  let inFile = null;
  let root = DEFAULT_ROOT;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') json = true;
    else if (args[i] === '--out' && args[i + 1]) out = args[++i];
    else if (args[i] === '--in' && args[i + 1]) inFile = args[++i];
    else if (args[i] === '--root' && args[i + 1]) root = args[++i];
  }
  const res = runBaselineComparison({ rootDir: root, inPath: inFile, outPath: out });
  if (json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else if (!res.ok && res.exitCode === 2) {
    process.stderr.write(`Error: ${res.error}\n`);
  } else {
    for (const [k, v] of Object.entries(res.variants || {})) {
      if (v.executed === false) {
        process.stdout.write(`${k}: not-executed (accepted=${v.accepted_count}, cost=${v.metrics?.cost_usd})\n`);
      } else {
        process.stdout.write(`${k}: accepted=${v.accepted_count}/${v.total_checks} (${v.accepted_rate}) cost=${v.metrics?.cost_usd}\n`);
      }
    }
  }
  process.exit(res.exitCode ?? 0);
}
