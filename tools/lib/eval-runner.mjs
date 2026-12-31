import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { resolveGitHead } from './evidence/git-digest.mjs';
import {
  DEFAULT_ROOT, VALID_TIERS, SCENARIO_DEFS, normalizeTier, listEvals,
  withTempDirAsync, createGitTemplate,
} from './eval/helpers.mjs';
import { runScenarioGroupA } from './eval/scenarios-a.mjs';
import { runScenarioGroupB } from './eval/scenarios-b.mjs';
import { runScenarioGroupC } from './eval/scenarios-c.mjs';
import { guardCliWritePath } from './verifier/out-path.mjs';

export { VALID_TIERS, SCENARIO_DEFS, normalizeTier, listEvals };

const __filename = fileURLToPath(import.meta.url);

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
    const ctx = { evidence, findings, failures, steps, recordStep, failPos, failNeg, failPosIf, failNegIf };
    const handled =
      (await runScenarioGroupA(def, rootDir, context, ctx)) ||
      (await runScenarioGroupB(def, rootDir, context, ctx)) ||
      (await runScenarioGroupC(def, rootDir, context, ctx));
    if (!handled) {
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

  if (outPath) {
    const outGuard = guardCliWritePath(outPath, {
      repoDir: resolvedRoot,
      toolName: 'sp eval run',
    });
    if (!outGuard.ok) return outGuard;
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
