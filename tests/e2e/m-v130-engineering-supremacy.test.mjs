import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateGateHook } from '../../hooks/gate-hook.mjs';
import { verifyExecutionWitness } from '../../tools/lib/witness.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempRepo(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`, 'utf8');
  }
}

function gitCommitAll(dir, msg) {
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', msg], { cwd: dir, stdio: 'pipe' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

function runSp(args, { cwd = REPO_ROOT, env = process.env } = {}) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000,
  });
  let json = null;
  try { json = JSON.parse(res.stdout); } catch { json = null; }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function isHookDenied(res) {
  const d = res?.hookSpecificOutput?.permissionDecision || res?.decision || '';
  return res?.exitCode === 2 || d === 'deny' || d === 'block';
}

function isHookAllowed(res) {
  return Boolean(res) && !isHookDenied(res) && (res.exitCode === undefined || res.exitCode === 0);
}

test('v1.3.0 E2E #1: statechart-check catches double-lock/stale-response race, fixed model passes, and suite-mode fault-probe proves non-false-green', (t) => {
  const repo = makeTempRepo(t, 'sp-v130-e2e-statechart-');
  const buggyModel = {
    variables: { lock: ['free', 'a', 'b'], version: [0, 1, 2] },
    actors: [
      { id: 'a', initial: 'idle', transitions: [
        { from: 'idle', to: 'checked', event: 'read_free', guard: 'lock == "free"' },
        { from: 'checked', to: 'cs', event: 'acquire', assign: { lock: 'a', version: 1 } },
        { from: 'cs', to: 'idle', event: 'release', assign: { lock: 'free' } },
      ] },
      { id: 'b', initial: 'idle', transitions: [
        { from: 'idle', to: 'checked', event: 'read_free', guard: 'lock == "free"' },
        { from: 'checked', to: 'cs', event: 'acquire', assign: { lock: 'b', version: 2 } },
        { from: 'cs', to: 'idle', event: 'release', assign: { lock: 'free' } },
      ] },
    ],
    invariants: [{ name: 'no_double_lock_or_stale_overwrite', expr: '!(a == "cs" && b == "cs")' }],
  };
  const fixedModel = {
    variables: { lock: ['free', 'a', 'b'], version: [0, 1, 2] },
    actors: [
      { id: 'a', initial: 'idle', transitions: [
        { from: 'idle', to: 'cs', event: 'cas_acquire', guard: 'lock == "free"', assign: { lock: 'a', version: 1 } },
        { from: 'cs', to: 'idle', event: 'release', guard: 'lock == "a"', assign: { lock: 'free' } },
      ] },
      { id: 'b', initial: 'idle', transitions: [
        { from: 'idle', to: 'cs', event: 'cas_acquire', guard: 'lock == "free"', assign: { lock: 'b', version: 2 } },
        { from: 'cs', to: 'idle', event: 'release', guard: 'lock == "b"', assign: { lock: 'free' } },
      ] },
    ],
    invariants: [{ name: 'no_double_lock_or_stale_overwrite', expr: '!(a == "cs" && b == "cs")' }],
  };

  writeFiles(repo, {
    'package.json': { name: 'lock-service', version: '1.0.0', type: 'module' },
    'verify/lock-buggy.model.json': buggyModel,
    'verify/lock-fixed.model.json': fixedModel,
    'src/lock-manager.mjs': [
      'export function createLockManager() {',
      '  let owner = null, latestSeq = 0, value = null;',
      '  return {',
      '    acquire(actor) { owner = actor; return true; },',
      '    applyResponse(seq, payload) { latestSeq = seq; value = payload; return true; },',
      '    state() { return { owner, latestSeq, value }; },',
      '  };',
      '}',
    ].join('\n') + '\n',
    'tests/lock-manager.test.mjs': [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { createLockManager } from "../src/lock-manager.mjs";',
      'test("rejects double-lock and stale out-of-order responses", () => {',
      '  const mgr = createLockManager();',
      '  assert.equal(mgr.acquire("worker-a"), true);',
      '  assert.equal(mgr.acquire("worker-b"), false);',
      '  assert.equal(mgr.state().owner, "worker-a");',
      '  assert.equal(mgr.applyResponse(2, "fresh"), true);',
      '  assert.equal(mgr.applyResponse(1, "stale"), false);',
      '  assert.equal(mgr.state().value, "fresh");',
      '});',
    ].join('\n') + '\n',
  });
  const baseSha = gitCommitAll(repo, 'init buggy lock manager');

  // 1. Bounded interleaving BFS catches double-lock race in buggy model
  const buggyCheck = runSp([
    'verify', 'statechart-check', '--model', path.join(repo, 'verify', 'lock-buggy.model.json'),
    '--max-states', '2000', '--bridge', 'off', '--json',
  ]);
  assert.equal(buggyCheck.status, 1, buggyCheck.stderr || buggyCheck.stdout);
  assert.equal(buggyCheck.json?.verdict, 'FAIL');
  assert.equal(buggyCheck.json?.violated_invariant, 'no_double_lock_or_stale_overwrite');
  assert.equal(buggyCheck.json?.counterexample_trace?.length, 4);

  // 2. Fixed atomic CAS model passes bounded interleaving BFS
  const fixedCheck = runSp([
    'verify', 'statechart-check', '--model', path.join(repo, 'verify', 'lock-fixed.model.json'),
    '--max-states', '2000', '--bridge', 'off', '--json',
  ]);
  assert.equal(fixedCheck.status, 0, fixedCheck.stderr || fixedCheck.stdout);
  assert.equal(fixedCheck.json?.verdict, 'PASS');

  // 3. Apply fix and prove suite-mode fault-probe (node --test) is non-false-green
  writeFiles(repo, {
    'src/lock-manager.mjs': [
      'export function createLockManager() {',
      '  let owner = null, latestSeq = 0, value = null;',
      '  return {',
      '    acquire(actor) { if (owner !== null && owner !== actor) return false; owner = actor; return true; },',
      '    applyResponse(seq, payload) { if (seq < latestSeq) return false; latestSeq = seq; value = payload; return true; },',
      '    state() { return { owner, latestSeq, value }; },',
      '  };',
      '}',
    ].join('\n') + '\n',
  });
  gitCommitAll(repo, 'fix: enforce atomic lock ownership and monotonic response seq');

  const probe = runSp([
    'verify', 'fault-probe', '--driver', 'node --test tests/', '--mode', 'base-red',
    '--base', baseSha, '--repo', repo, '--json',
  ]);
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  assert.equal(probe.json?.verdict, 'PASS');
  assert.equal(probe.json?.mode, 'base-red');
});

test('v1.3.0 E2E #2: plan init -> validate -> to-graph -> multi-surface verify run -> Stop/push gate hooks + sp ci-gate PASS', async (t) => {
  const repo = makeTempRepo(t, 'sp-v130-e2e-plan-surfaces-');
  writeFiles(repo, {
    'package.json': { name: 'multi-surface-app', version: '1.0.0', type: 'module' },
    'src/api.mjs': 'export function handleHealth() { return { ok: true, version: 1 }; }\n',
    'src/cli.mjs': 'export function formatStatus() { return "status:ok:v1"; }\n',
    'verify/api.mjs': [
      'import assert from "node:assert/strict";',
      'import { handleHealth } from "../src/api.mjs";',
      'assert.equal(handleHealth().ok, true);',
      'console.log(JSON.stringify({ verdict: "PASS", properties: ["api-health"] }));',
    ].join('\n') + '\n',
    'verify/cli.mjs': [
      'import assert from "node:assert/strict";',
      'import { formatStatus } from "../src/cli.mjs";',
      'assert.match(formatStatus(), /^status:ok:/);',
      'console.log(JSON.stringify({ verdict: "PASS", properties: ["cli-status"] }));',
    ].join('\n') + '\n',
  });
  const baseSha = gitCommitAll(repo, 'init multi-surface app');

  const initContract = runSp([
    'contract', 'init', '--prompt', 'Ship multi-surface health and status v2',
    '--route', 'feature', '--allow-paths', 'src/**,verify/**',
    '--driver', 'node verify/api.mjs', '--repo', repo, '--json',
  ]);
  assert.equal(initContract.status, 0, initContract.stderr || initContract.stdout);
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  contract.base_sha = baseSha;
  contract.verification = {
    strategy: 'surfaces',
    independent_required: false,
    surfaces: [
      { id: 'api', driver: 'node verify/api.mjs', properties: ['api-health'] },
      { id: 'cli', driver: 'node verify/cli.mjs', properties: ['cli-status'] },
    ],
  };
  fs.writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');

  // Plan pipeline: init -> validate -> to-graph -> graph validate
  assert.equal(runSp(['plan', 'init', '--repo', repo, '--json']).status, 0);
  const planPath = path.join(repo, '.stackpowers', 'plan.json');
  const planVal = runSp(['plan', 'validate', '--plan', planPath, '--contract', contractPath, '--repo', repo, '--json']);
  assert.equal(planVal.status, 0, planVal.stderr || planVal.stdout);
  assert.equal(planVal.json?.valid, true);

  const toGraph = runSp(['plan', 'to-graph', '--plan', planPath, '--contract', contractPath, '--repo', repo, '--json']);
  assert.equal(toGraph.status, 0, toGraph.stderr || toGraph.stdout);
  const graphPath = path.join(repo, '.stackpowers', 'task-graph.json');
  const graphVal = runSp(['graph', 'validate', '--graph', graphPath, '--repo', repo, '--json']);
  assert.equal(graphVal.status, 0, graphVal.stderr || graphVal.stdout);
  assert.equal(graphVal.json?.valid, true);

  // Commit in-scope edits across both surfaces; Stop & push must deny before receipts exist
  writeFiles(repo, {
    'src/api.mjs': 'export function handleHealth() { return { ok: true, version: 2 }; }\n',
    'src/cli.mjs': 'export function formatStatus() { return "status:ok:v2"; }\n',
  });
  execFileSync('git', ['add', 'src/api.mjs', 'src/cli.mjs'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'feat: bump api and cli surfaces to v2'], { cwd: repo, stdio: 'pipe' });
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  assert.ok(isHookDenied(await evaluateGateHook({ cwd: repo, eventName: 'Stop', host: 'claude', env: {} })));
  assert.ok(isHookDenied(await evaluateGateHook({
    cwd: repo, eventName: 'PreToolUse', host: 'claude',
    input: { tool_name: 'Bash', tool_input: { command: 'git push origin main' } }, env: {},
  })));

  // Multi-surface verification produces attested execution_witness receipts
  const runAll = runSp(['verify', 'run', '--contract', contractPath, '--surface', 'all', '--repo', repo, '--json']);
  assert.equal(runAll.status, 0, runAll.stderr || runAll.stdout);
  assert.equal(runAll.json?.verdict, 'PASS');

  const runsDir = path.join(repo, '.stackpowers', 'runs');
  const latestRun = fs.readdirSync(runsDir).sort().pop();
  for (const surfaceId of ['api', 'cli']) {
    const receiptPath = path.join(runsDir, latestRun, 'surfaces', `${surfaceId}.receipt.json`);
    assert.equal(fs.existsSync(receiptPath), true, `Missing surface receipt: ${receiptPath}`);
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.equal(receipt.verdict, 'PASS');
    const witnessCheck = verifyExecutionWitness(receipt);
    assert.equal(witnessCheck.present, true);
    assert.equal(witnessCheck.valid, true);
  }

  // Multi-surface Stop & git push hooks + sp ci-gate all PASS
  const stopAfter = await evaluateGateHook({ cwd: repo, eventName: 'Stop', host: 'claude', env: {} });
  assert.ok(isHookAllowed(stopAfter), `Expected Stop allow, got ${JSON.stringify(stopAfter)}`);
  const pushAfter = await evaluateGateHook({
    cwd: repo, eventName: 'PreToolUse', host: 'claude',
    input: { tool_name: 'Bash', tool_input: { command: 'git push origin main' } }, env: {},
  });
  assert.ok(isHookAllowed(pushAfter), `Expected push allow, got ${JSON.stringify(pushAfter)}`);

  const ciGate = runSp([
    'ci-gate', '--pr-head', headSha, '--contract', contractPath,
    '--receipts', path.join(repo, '.stackpowers'), '--diff-base', baseSha, '--repo', repo, '--json',
  ]);
  assert.equal(ciGate.status, 0, ciGate.stderr || ciGate.stdout);
  assert.equal(ciGate.json?.verdict, 'PASS');
});

test('v1.3.0 E2E #3: 2-candidate arena prepare -> compete -> evaluate (driver + perf-cmd + blast-radius + blind Base/Graft) -> cleanup zero stray worktrees', (t) => {
  const repo = makeTempRepo(t, 'sp-v130-e2e-arena-');
  writeFiles(repo, {
    'package.json': { name: 'arena-bakeoff', version: '1.0.0', type: 'module' },
    'src/shared.mjs': 'export function normalize(n) { return Number(n); }\n',
    'src/consumer-a.mjs': 'import { normalize } from "./shared.mjs";\nexport const a = normalize(1);\n',
    'src/consumer-b.mjs': 'import { normalize } from "./shared.mjs";\nexport const b = normalize(2);\n',
    'src/solver.mjs': 'export function cube(n) { return n; }\n',
    'verify/check.mjs': [
      'import assert from "node:assert/strict";',
      'import { cube } from "../src/solver.mjs";',
      'assert.equal(cube(3), 27); assert.equal(cube(-2), -8);',
      'console.log("ARENA_DRIVER_OK");',
    ].join('\n') + '\n',
    'verify/bench.mjs': [
      'import { cube } from "../src/solver.mjs";',
      'let acc = 0; for (let i = 1; i <= 3000; i++) acc += cube(i % 7);',
      'if (acc <= 0) process.exit(1);',
    ].join('\n') + '\n',
  });
  gitCommitAll(repo, 'init arena fixture');

  const prep = runSp(['arena', 'prepare', '--candidates', 'lean-leaf,broad-shared', '--id', 'v130-bakeoff', '--repo', repo, '--json']);
  assert.equal(prep.status, 0, prep.stderr || prep.stdout);
  const wtLean = prep.json.worktrees['lean-leaf'];
  const wtBroad = prep.json.worktrees['broad-shared'];

  writeFiles(wtLean, { 'src/solver.mjs': 'export function cube(n) { return n * n * n; }\n' });
  gitCommitAll(wtLean, 'feat: compute cube in leaf module');

  writeFiles(wtBroad, {
    'src/shared.mjs': 'export function normalize(n) { return Number(n); }\nexport function pow3(n) { return n * n * n; }\n',
    'src/solver.mjs': 'import { pow3 } from "./shared.mjs";\nexport function cube(n) { return pow3(n); }\n',
    'verify/edge.test.mjs': 'export const zeroCube = 0;\n',
  });
  gitCommitAll(wtBroad, 'feat: compute cube via shared helper + edge test');

  const evalRes = runSp([
    'arena', 'evaluate', '--arena', 'v130-bakeoff', '--driver', 'verify/check.mjs',
    '--perf-cmd', 'node verify/bench.mjs', '--trials', '2', '--repo', repo, '--json',
  ]);
  assert.equal(evalRes.status, 0, evalRes.stderr || evalRes.stdout);
  const ev = evalRes.json;
  assert.equal(ev?.ok, true);
  assert.equal(ev.blind_matrix.length, 2);
  assert.deepEqual(Object.keys(ev.reveal_map).sort(), ['Candidate 1', 'Candidate 2']);
  assert.equal(ev.base.candidate, 'lean-leaf');
  assert.equal(ev.candidates['lean-leaf'].blast_radius, 0);
  assert.equal(ev.candidates['broad-shared'].blast_radius, 2);
  assert.equal(typeof ev.candidates['lean-leaf'].perf?.median_ms, 'number');
  assert.equal(ev.candidates['lean-leaf'].perf?.trials, 2);
  assert.equal(ev.graft_deltas.length, 1);
  assert.equal(ev.graft_deltas[0].from_candidate, 'broad-shared');
  assert.ok(ev.graft_deltas[0].exclusive_files.includes('verify/edge.test.mjs'));

  const clean = runSp(['arena', 'cleanup', '--arena', 'v130-bakeoff', '--repo', repo, '--json']);
  assert.equal(clean.status, 0, clean.stderr || clean.stdout);
  assert.equal(fs.existsSync(wtLean), false);
  assert.equal(fs.existsSync(wtBroad), false);
  const worktrees = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter((l) => l.startsWith('worktree '));
  assert.equal(worktrees.length, 1, `Expected zero stray worktrees, got: ${worktrees.join(', ')}`);
});

test('v1.3.0 E2E #4: sp learn add (layer-boundary + forbidden-pattern) -> sp learn verify PASS -> violating edit caught by sp scope review', (t) => {
  const repo = makeTempRepo(t, 'sp-v130-e2e-learn-');
  writeFiles(repo, {
    'package.json': { name: 'layered-app', version: '1.0.0', type: 'module' },
    'src/ui/panel.mjs': 'export function renderPanel(label) { return `<div>${label}</div>`; }\n',
    'src/db/store.mjs': 'export function queryUsers() { return []; }\n',
  });
  const baseSha = gitCommitAll(repo, 'init layered app');

  assert.equal(runSp([
    'contract', 'init', '--prompt', 'Update UI panel rendering safely', '--route', 'feature',
    '--allow-paths', 'src/**', '--driver', 'node --test', '--repo', repo, '--json',
  ]).status, 0);
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  contract.base_sha = baseSha;
  fs.writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');

  assert.equal(runSp([
    'learn', 'add', '--kind', 'layer-boundary', '--id', 'ui-no-db',
    '--from-glob', 'src/ui/**', '--forbid-import', '../db/',
    '--message', 'UI modules must not import directly from DB layer', '--repo', repo, '--json',
  ]).status, 0);
  assert.equal(runSp([
    'learn', 'add', '--kind', 'forbidden-pattern', '--id', 'no-raw-eval',
    '--glob', 'src/**/*.mjs', '--pattern', '\\beval\\s*\\(',
    '--message', 'Forbid direct eval() calls in src',
    '--positive-sample', 'const x = eval("1+1");', '--negative-sample', 'const x = parse("1+1");',
    '--repo', repo, '--json',
  ]).status, 0);

  const inv = JSON.parse(fs.readFileSync(path.join(repo, '.stackpowers', 'invariants.json'), 'utf8'));
  assert.equal(inv.layer_boundaries.length, 1);
  assert.equal(inv.forbidden_patterns.length, 1);

  const verifyClean = runSp(['learn', 'verify', '--repo', repo, '--json']);
  assert.equal(verifyClean.status, 0, verifyClean.stderr || verifyClean.stdout);
  assert.equal(verifyClean.json?.ok, true);

  writeFiles(repo, {
    'src/ui/panel.mjs': 'import { queryUsers } from "../db/store.mjs";\nexport function renderPanel(expr) { return `${queryUsers().length}:${eval(expr)}`; }\n',
  });
  const scopeReview = runSp(['scope', 'review', '--contract', contractPath, '--repo', repo, '--json']);
  assert.equal(scopeReview.status, 1, scopeReview.stderr || scopeReview.stdout);
  assert.equal(scopeReview.json?.verdict, 'FAIL');
  const violations = scopeReview.json?.invariant_violations || [];
  assert.ok(violations.some((v) => v.code === 'INVARIANT_LAYER_BOUNDARY' && v.id === 'ui-no-db'));
  assert.ok(violations.some((v) => v.code === 'INVARIANT_FORBIDDEN_PATTERN' && v.id === 'no-raw-eval'));
});

test('v1.3.0 E2E #5: sp trace diagnose identifies E03 retry loop and E09 denial hotspot and emits recommended_levers', (t) => {
  const repo = makeTempRepo(t, 'sp-v130-e2e-trace-');
  writeFiles(repo, {
    '.stackpowers/runs/run-forensics/trace.jsonl': [
      JSON.stringify({ timestamp: '2026-12-26T15:00:01Z', event_type: 'hook_PreToolUse', decision: 'deny', reason_code: 'E09_OUT_OF_SCOPE', duration_ms: 4 }),
      JSON.stringify({ timestamp: '2026-12-26T15:00:02Z', event_type: 'hook_PreToolUse', decision: 'deny', reason_code: 'E09_OUT_OF_SCOPE', duration_ms: 5 }),
      JSON.stringify({ timestamp: '2026-12-26T15:00:03Z', event_type: 'gate_evaluate', decision: 'block', reason_code: 'E03_SAME_PREMISE_LOOP', contract_id: 'c-forensics' }),
      JSON.stringify({ timestamp: '2026-12-26T15:00:04Z', event_type: 'verify_run', decision: 'FAIL', reason_code: 'ASSERT_FAIL', duration_ms: 6100, head_sha: 'deadbeef' }),
      JSON.stringify({ timestamp: '2026-12-26T15:00:05Z', event_type: 'verify_run', decision: 'FAIL', reason_code: 'ASSERT_FAIL', duration_ms: 6400, head_sha: 'deadbeef' }),
    ].join('\n') + '\n',
    '.stackpowers/checkpoint.json': {
      rejected_hypotheses: [{ hypothesis: 'Naive regex tweak', attempt: 2, reason: 'Broke escaped delimiter twice' }],
    },
  });

  const outPath = path.join(repo, '.stackpowers', 'diagnosis.json');
  const diag = runSp(['trace', 'diagnose', '--repo', repo, '--out', outPath, '--json']);
  assert.equal(diag.status, 0, diag.stderr || diag.stdout);
  assert.equal(diag.json?.ok, true);
  assert.equal(diag.json?.summary?.status, 'attention');
  assert.ok(diag.json.hook_denial_hotspots.some((h) => h.code === 'E09' && h.count >= 2));
  assert.ok(diag.json.premise_traps.some((p) => p.code === 'E03' || p.source === 'trace'));
  assert.ok(Array.isArray(diag.json?.recommended_levers) && diag.json.recommended_levers.length >= 2);
  const leverText = diag.json.recommended_levers.map((l) => l.command).join('\n');
  assert.match(leverText, /sp learn add /);
  assert.match(leverText, /sp verify fault-probe /);
  assert.equal(fs.existsSync(outPath), true);
});
