import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateReceipt } from '../tools/lib/evidence/receipt.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';
import { detectTestWeakening } from '../tools/lib/gate/diff-checks.mjs';
import { evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { routePreflight } from '../tools/lib/trigger/preflight.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function runSp(args, cwd = REPO_ROOT) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '', json: JSON.parse(stdout) };
  } catch (err) {
    const stdout = String(err.stdout || '');
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { status: err.status ?? 1, stdout, stderr: String(err.stderr || ''), json };
  }
}

function copyFullBundle(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-bundle-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const items = [
    'LICENSE',
    'UPSTREAM.md',
    'README.md',
    'CHANGELOG.md',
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
    'playbooks',
    'principles',
    'lenses',
    'roles',
    'adapters',
    'integrations',
    'docs',
    'evals',
    'registry',
    'schemas',
    'templates',
    'bin',
    'tools',
  ];
  for (const item of items) {
    const src = path.join(REPO_ROOT, item);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(tmp, item), {
        recursive: true,
        filter: (p) => !p.includes(`${path.sep}.agents${path.sep}teamwork`),
      });
    }
  }
  return tmp;
}

test('evidence.mjs rejects PASS verdict paired with non-zero numeric or string exit_status (E31)', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-ev-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const logFile = path.join(tmpDir, 'verify.log');
  fs.writeFileSync(logFile, 'exit 1\n');

  for (const badExit of [1, -1, '1', 'fail', 'error']) {
    const res = validateReceipt(
      {
        contract_id: 'c1',
        contract_revision: 1,
        artifact: { kind: 'working-tree', identity: 'wt' },
        verifier: { id: 'v1', revision: '1' },
        scenario: 's1',
        properties: ['p1'],
        environment: 'node',
        command: 'node v.mjs',
        exit_status: badExit,
        expected: 'ok',
        observed: 'fail',
        artifacts: ['verify.log'],
        verdict: 'PASS',
        actor: 'v1',
      },
      { baseDir: tmpDir },
    );
    assert.equal(res.valid, false, `Expected invalid for exit_status=${JSON.stringify(badExit)}`);
    assert.equal(res.pass_eligible, false);
    assert.ok(res.errors.some((e) => e.code === 'E31_CONTRADICTORY_VERDICT'));
  }
});

test('gate.mjs catches 100%-similarity test rename and expanded tautologies without flagging assert.ok(0)', () => {
  const rename100Diff = [
    'diff --git a/tests/old.test.mjs b/src/notes.mjs',
    'similarity index 100%',
    'rename from tests/old.test.mjs',
    'rename to src/notes.mjs',
  ].join('\n');
  const renameRes = detectTestWeakening(rename100Diff);
  assert.equal(renameRes.weakened, true);
  assert.equal(renameRes.findings[0].type, 'RENAMED_TEST_TO_NON_TEST');

  for (const taut of [
    '+assert.ok(0.5);',
    '+assert.ok(-1);',
    '+assert(a === a);',
    '+assert.ok(x !== x);',
    '+assert.strictEqual(foo.bar, foo.bar);',
    '+expect(result).toBe(result);',
    '+expect(0.5).toBeTruthy();',
  ]) {
    const diff = [
      'diff --git a/tests/unit.test.mjs b/tests/unit.test.mjs',
      '--- a/tests/unit.test.mjs',
      '+++ b/tests/unit.test.mjs',
      '@@ -1 +1 @@',
      taut,
    ].join('\n');
    const r = detectTestWeakening(diff);
    assert.equal(r.weakened, true, `Expected weakening for ${taut}`);
    assert.ok(r.findings.some((f) => f.type === 'TRIVIAL_ASSERTION'));
  }

  const zeroAssertDiff = [
    'diff --git a/tests/unit.test.mjs b/tests/unit.test.mjs',
    '--- a/tests/unit.test.mjs',
    '+++ b/tests/unit.test.mjs',
    '@@ -1 +1 @@',
    '+assert.ok(0);',
  ].join('\n');
  assert.equal(detectTestWeakening(zeroAssertDiff).weakened, false);
});

test('trigger-lint.mjs and sp route-preflight harden index.js, review cues, contradictions, rigor, and --host', (t) => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-route-'));
  t.after(() => fs.rmSync(tmpRepo, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmpRepo, 'index.js'), 'export default {};\n');

  const idxRes = routePreflight({ prompt: 'Add a search bar for items', repoDir: tmpRepo });
  assert.equal(idxRes.repo_context.signals.includes('database'), false);
  assert.equal(idxRes.rigor, 'verified');

  assert.equal(routePreflight({ prompt: 'what happens when eval runs?' }).route, 'investigation');
  for (const revPrompt of [
    'review a PR',
    'review an auth change',
    'review some changes',
    'review all files',
    'review eval results',
    'review and explain this diff',
    'audit these changes',
  ]) {
    const r = routePreflight({ prompt: revPrompt });
    assert.equal(r.route, 'review-only', `Failed for "${revPrompt}"`);
    assert.equal(r.write_allowed, false);
  }
  assert.equal(routePreflight({ prompt: 'review a trivial README typo diff' }).rigor, 'direct');

  const contra = routePreflight({ prompt: 'Explain architecture, do not edit, and merge PR now' });
  assert.equal(contra.clarification_needed, true);
  assert.equal(contra.write_allowed, false);
  assert.equal(contra.endpoint, 'explain');

  const prPrep = routePreflight({ prompt: 'Prepare PR for review, do not merge' });
  assert.equal(prPrep.route, 'pr-finishing');
  assert.equal(prPrep.endpoint, 'merge-ready');

  const coord = routePreflight({ prompt: 'Coordinate 4 dependent PRs for v2 API' });
  assert.equal(coord.route, 'program-orchestration');
  assert.equal(coord.rigor, 'orchestrated');

  assert.equal(routePreflight({ prompt: 'Redesign auth token storage across services' }).rigor, 'engineered');
  assert.equal(routePreflight({ prompt: 'Design multi-tenant billing portal with stakeholders' }).rigor, 'product-engineering');
  assert.equal(routePreflight({ prompt: 'Fix typo in error message using foundational-thinking principle' }).rigor, 'direct');

  const wsCli = runSp(['route-preflight', '--prompt', '   ', '--json']);
  assert.equal(wsCli.status, 2);
  assert.equal(wsCli.json.write_allowed, false);
  assert.equal(wsCli.json.clarification_needed, true);

  const badRepoCli = runSp(['route-preflight', '--prompt', 'add search', '--repo', path.join(tmpRepo, 'missing'), '--json']);
  assert.equal(badRepoCli.status, 2);
  assert.match(badRepoCli.json.error, /does not exist/i);

  const unknownHostCli = runSp(['route-preflight', '--prompt', 'Fix bug in parser', '--host', 'unknown-ide', '--json']);
  assert.equal(unknownHostCli.status, 0);
  assert.equal(unknownHostCli.json.host_capabilities['unknown-ide'].available, false);
  assert.equal(unknownHostCli.json.host_capabilities['unknown-ide'].status, 'unsupported');
});

test('bin/sp.mjs guards bare/empty --diff and --history in gate evaluate', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-gateflags-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const contractPath = path.join(REPO_ROOT, 'fixtures', 'mini-app-csv', 'contract.json');
  const receiptPath = path.join(tmpDir, 'r.json');
  fs.writeFileSync(receiptPath, '{}');

  for (const extraArgs of [['--diff'], ['--diff='], ['--history'], ['--history=']]) {
    const res = runSp(['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, ...extraArgs, '--json']);
    assert.equal(res.status, 2, `Expected exit 2 for ${extraArgs.join(' ')}`);
  }
});

test('manifest-validator.mjs enforces catalog links, unregistered artifacts, review-only rigor_min, role cap, and UPSTREAM provenance', (t) => {
  // 1. Live registry contains retained core entries including scope-diff and verifier-runner
  const liveReg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'registry', 'capabilities.json'), 'utf8'));
  assert.ok(liveReg.capabilities.length >= 82);
  assert.ok(liveReg.capabilities.some((c) => c.id === 'scope-diff' && c.path === 'tools/lib/scope/review.mjs'));
  assert.ok(liveReg.capabilities.some((c) => c.id === 'verifier-runner' && c.path === 'tools/lib/verifier/execution.mjs'));

  // 2. Unregistered artifacts fail --strict
  const orphanBundle = copyFullBundle(t);
  fs.writeFileSync(path.join(orphanBundle, 'playbooks', 'orphan.md'), '# Orphan\n');
  fs.writeFileSync(path.join(orphanBundle, 'lenses', 'rogue.md'), '# Rogue\n');
  fs.writeFileSync(path.join(orphanBundle, 'roles', 'extra-role.md'), '# Extra\n');
  const orphanRes = runSp(['validate', '--root', orphanBundle, '--strict', '--json']);
  assert.equal(orphanRes.status, 1);
  assert.ok(orphanRes.json.warnings.some((w) => w.code === 'REG_UNREGISTERED_CAPABILITY' && w.file === 'playbooks/orphan.md'));
  assert.ok(orphanRes.json.warnings.some((w) => w.code === 'REG_UNREGISTERED_CAPABILITY' && w.file === 'lenses/rogue.md'));
  assert.ok(orphanRes.json.warnings.some((w) => w.code === 'REG_UNREGISTERED_CAPABILITY' && w.file === 'roles/extra-role.md'));

  // 3. Broken markdown link in README.md and playbooks/, stripped UPSTREAM.md, rigor_min violation, >7 roles
  const badBundle = copyFullBundle(t);
  fs.appendFileSync(path.join(badBundle, 'README.md'), '\n[Missing](docs/missing.md)\n');
  fs.appendFileSync(path.join(badBundle, 'playbooks', 'checkpoint-resume.md'), '\n[Missing](../skills/missing/SKILL.md)\n');
  fs.writeFileSync(path.join(badBundle, 'UPSTREAM.md'), '# Upstream\nstripped\n');

  const regPath = path.join(badBundle, 'registry', 'capabilities.json');
  const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
  const revIdx = reg.capabilities.findIndex((c) => c.id === 'route-review-only');
  if (revIdx >= 0) {
    reg.capabilities[revIdx].rigor_min = 'orchestrated';
  } else {
    reg.capabilities.push({
      id: 'route-review-only',
      kind: 'playbook',
      path: 'playbooks/checkpoint-resume.md',
      routes: ['review-only'],
      rigor_min: 'orchestrated',
      executor: 'adaptive',
      upstream_source: 'stackpowers',
      upstream_decision: 'extend',
    });
  }
  reg.capabilities.push({
    id: 'extra-role-8',
    kind: 'role',
    path: 'roles/reviewer.md',
    routes: ['*'],
    rigor_min: 'direct',
    executor: 'adaptive',
    upstream_source: 'stackpowers',
    upstream_decision: 'extend',
  });
  fs.writeFileSync(regPath, JSON.stringify(reg, null, 2));

  const badRes = runSp(['validate', '--root', badBundle, '--strict', '--json']);
  assert.equal(badRes.status, 1);
  const codes = new Set(badRes.json.errors.map((e) => e.code));
  assert.ok(codes.has('E23_BROKEN_MD_LINK'));
  assert.ok(codes.has('UPSTREAM_PROVENANCE_INCOMPLETE'));
  assert.ok(codes.has('REG_MIN_RIGOR_VIOLATION'));
  assert.ok(codes.has('REG_ROLE_COUNT_EXCEEDED'));
});

test('C1: evidence.mjs rejects non-canonical string exit_status under PASS and accepts "0"', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-c1-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const logFile = path.join(tmpDir, 'verify.log');
  fs.writeFileSync(logFile, 'ok\n');

  const baseReceipt = {
    contract_id: 'c1',
    contract_revision: 1,
    artifact: { kind: 'working-tree', identity: 'wt' },
    verifier: { id: 'v1', revision: '1' },
    scenario: 's1',
    properties: ['p1'],
    environment: 'node',
    command: 'node v.mjs',
    expected: 'ok',
    observed: 'ok',
    artifacts: ['verify.log'],
    verdict: 'PASS',
    actor: 'v1',
  };

  const withWitness = (r) => ({ ...r, execution_witness: computeExecutionWitness(r) });

  for (const badExit of ['exit 1', 'failure', 'SIGTERM', '+1', '+0', '-0']) {
    const res = validateReceipt(withWitness({ ...baseReceipt, exit_status: badExit }), { baseDir: tmpDir });
    assert.equal(res.valid, false, `Expected invalid for ${JSON.stringify(badExit)}`);
    assert.equal(res.pass_eligible, false);
    assert.ok(res.errors.some((e) => e.code === 'E31_CONTRADICTORY_VERDICT'));
  }

  const okRes = validateReceipt(withWitness({ ...baseReceipt, exit_status: '0' }), { baseDir: tmpDir });
  assert.equal(okRes.valid, true, JSON.stringify(okRes.errors));
  assert.equal(okRes.pass_eligible, true);
});

test('A6 & C2 & Unchallenged Areas: gate.mjs catches numeric sep/sci thresholds, expanded tautologies, multiset keys, and --diff-base flags', (t) => {
  // 1. Numeric separators & scientific notation
  const numDiff = [
    'diff --git a/tests/perf.test.mjs b/tests/perf.test.mjs',
    '--- a/tests/perf.test.mjs',
    '+++ b/tests/perf.test.mjs',
    '@@ -1,3 +1,3 @@',
    '-const max_ms = 100;',
    '-const timeout = 200;',
    '+const max_ms = 5_000;',
    '+const timeout = 1e4;',
  ].join('\n');
  const numRes = detectTestWeakening(numDiff);
  assert.equal(numRes.weakened, true);
  assert.equal(numRes.findings.filter((f) => f.type === 'RELAXED_THRESHOLD').length, 2);

  // 2. Duplicate-key threshold multiset matching
  const dupRelaxDiff = [
    'diff --git a/tests/perf.test.mjs b/tests/perf.test.mjs',
    '--- a/tests/perf.test.mjs',
    '+++ b/tests/perf.test.mjs',
    '@@ -1,4 +1,4 @@',
    '-const timeout = 100;',
    '+const timeout = 5000;',
    '@@ -10,2 +10,2 @@',
    '-const timeout = 10000;',
    '+const timeout = 10000;',
  ].join('\n');
  const dupRelaxRes = detectTestWeakening(dupRelaxDiff);
  assert.equal(dupRelaxRes.weakened, true);
  assert.ok(dupRelaxRes.findings.some((f) => f.type === 'RELAXED_THRESHOLD' && f.detail.includes('100 to 5000')));

  const dupTightenDiff = [
    'diff --git a/tests/perf.test.mjs b/tests/perf.test.mjs',
    '--- a/tests/perf.test.mjs',
    '+++ b/tests/perf.test.mjs',
    '@@ -1,4 +1,4 @@',
    '-const timeout = 100;',
    '+const timeout = 100;',
    '@@ -10,2 +10,2 @@',
    '-const timeout = 10000;',
    '+const timeout = 5000;',
  ].join('\n');
  assert.equal(detectTestWeakening(dupTightenDiff).weakened, false);

  // 3. C2 tautologies + negative controls
  for (const taut of [
    '+assert.ok(`always truthy`);',
    '+assert.ok([]);',
    '+assert.ok({});',
    '+assert.ok(!0);',
    '+assert.ok(+1);',
    '+assert.strictEqual(a + 1, a + 1);',
    '+expect(fn()).toBe(fn());',
  ]) {
    const d = `diff --git a/tests/u.test.mjs b/tests/u.test.mjs\n--- a/tests/u.test.mjs\n+++ b/tests/u.test.mjs\n@@ -1 +1 @@\n${taut}`;
    const r = detectTestWeakening(d);
    assert.equal(r.weakened, true, `Expected tautology caught for ${taut}`);
    assert.ok(r.findings.some((f) => f.type === 'TRIVIAL_ASSERTION'));
  }

  for (const validAssert of ['+assert.ok(0);', '+assert.strictEqual(fn(1), fn(2));']) {
    const d = `diff --git a/tests/u.test.mjs b/tests/u.test.mjs\n--- a/tests/u.test.mjs\n+++ b/tests/u.test.mjs\n@@ -1 +1 @@\n${validAssert}`;
    assert.equal(detectTestWeakening(d).weakened, false, `Unexpected tautology for ${validAssert}`);
  }

  // 4. --diff-base flag injection guard
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-diffbase-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const logFile = path.join(tmpDir, 'v.log');
  fs.writeFileSync(logFile, 'ok\n');
  const contract = {
    id: 'c1',
    revision: 1,
    intent: 'i',
    goal: 'g',
    non_goals: [],
    invariants: [],
    acceptance: ['a'],
    verification: { strategy: 'cli' },
    scope: { rule: 'authorized files only' },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true },
    budget: { max_retries: 2 },
  };
  const receipt = {
    contract_id: 'c1',
    contract_revision: 1,
    artifact: { kind: 'working-tree', identity: 'wt' },
    verifier: { id: 'v1', revision: '1' },
    scenario: 's1',
    properties: ['p1'],
    environment: 'node',
    command: 'node v.mjs',
    exit_status: 0,
    expected: 'ok',
    observed: 'ok',
    artifacts: ['v.log'],
    verdict: 'PASS',
    actor: 'v1',
  };
  receipt.execution_witness = computeExecutionWitness(receipt);
  for (const badBase of ['-rf', '--output=evil.txt']) {
    const gRes = evaluateGate({ contract, receipt, repoDir: tmpDir, baseDir: tmpDir, diffBase: badBase });
    assert.equal(gRes.verdict, 'FAIL');
    assert.ok(gRes.violations.some((v) => v.code === 'GIT_DIFF_FAILED'));
  }
});

test('C3 & C3-host-proto: trigger-lint enforces E15 ceiling, pr-finishing merge, rigor scope, and __proto__ safety', () => {
  for (const contraPrompt of ['Do not edit files, just merge the PR', 'Do not edit files. Merge the PR']) {
    const r = routePreflight({ prompt: contraPrompt });
    assert.equal(r.write_allowed, false, contraPrompt);
    assert.equal(r.clarification_needed, true, contraPrompt);
  }

  const analyzeRo = routePreflight({ prompt: 'Analyze this code, do not modify anything' });
  assert.equal(analyzeRo.route, 'investigation');
  assert.equal(analyzeRo.write_allowed, false);
  assert.equal(analyzeRo.clarification_needed, false);

  const revRo = routePreflight({ prompt: 'Review this diff for regressions, do not edit code' });
  assert.equal(revRo.route, 'review-only');
  assert.equal(revRo.write_allowed, false);
  assert.equal(revRo.clarification_needed, false);

  const prPrep = routePreflight({ prompt: 'Prepare PR for review, do not merge' });
  assert.equal(prPrep.route, 'pr-finishing');
  assert.equal(prPrep.endpoint, 'merge-ready');
  assert.equal(prPrep.write_allowed, true);

  const mergePr = routePreflight({ prompt: 'Merge PR #12' });
  assert.equal(mergePr.route, 'pr-finishing');
  assert.equal(mergePr.endpoint, 'merged');

  const happened = routePreflight({ prompt: 'What happened to the build?' });
  assert.equal(happened.route, 'investigation');
  assert.equal(happened.write_allowed, false);

  const archTrivial = routePreflight({
    prompt: 'Redesign auth across services using foundational-thinking principle, trivial',
  });
  assert.equal(archTrivial.rigor, 'engineered');

  const multiTenant = routePreflight({
    prompt: 'Design multi-tenant portal with stakeholders using principle, trivial',
  });
  assert.equal(multiTenant.rigor, 'product-engineering');

  const protoHost = routePreflight({ prompt: 'Explain this repo', host: '__proto__' });
  assert.equal(Object.hasOwn(protoHost.host_capabilities, '__proto__'), true);
  assert.equal(protoHost.host_capabilities.__proto__.status, 'unsupported');
});

test('C4a/b/c: CLI rejects nonexistent --repo on gate/evidence and bare --root on validate', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-c4-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const contractPath = path.join(REPO_ROOT, 'fixtures', 'mini-app-csv', 'contract.json');
  const receiptPath = path.join(tmpDir, 'r.json');
  fs.writeFileSync(receiptPath, '{}');
  const missingRepo = path.join(tmpDir, 'nonexistent-repo');

  const gateBadRepo = runSp([
    'gate',
    'evaluate',
    '--contract',
    contractPath,
    '--receipt',
    receiptPath,
    '--repo',
    missingRepo,
    '--json',
  ]);
  assert.equal(gateBadRepo.status, 2, gateBadRepo.stdout);

  const evBadRepo = runSp(['evidence', 'check-freshness', '--receipt', receiptPath, '--repo', missingRepo, '--json']);
  assert.equal(evBadRepo.status, 2, evBadRepo.stdout);

  const bareRoot = runSp(['validate', '--root', '--strict', '--json']);
  assert.equal(bareRoot.status, 2, bareRoot.stdout);
});

test('manifest-validator.mjs supports angled/URL-encoded links and blocks root-escaping links', (t) => {
  const bundle = copyFullBundle(t);
  const refDir = path.join(bundle, 'skills', 'using-stackpowers', 'references');
  fs.mkdirSync(refDir, { recursive: true });
  fs.writeFileSync(path.join(refDir, 'my file.md'), '# My File\n');
  fs.appendFileSync(
    path.join(bundle, 'skills', 'using-stackpowers', 'SKILL.md'),
    '\n[Angle](<references/my file.md>)\n[Encoded](references/my%20file.md)\n',
  );

  const okRes = runSp(['validate', '--root', bundle, '--strict', '--json']);
  assert.equal(okRes.status, 0, okRes.stdout);

  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-outside-'));
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  const outsideFile = path.join(outsideDir, 'outside.md');
  fs.writeFileSync(outsideFile, '# Outside\n');
  const relEscape = path.relative(bundle, outsideFile).replace(/\\/g, '/');
  fs.appendFileSync(path.join(bundle, 'README.md'), `\n[Escape](${relEscape})\n`);

  const escRes = runSp(['validate', '--root', bundle, '--strict', '--json']);
  assert.equal(escRes.status, 1, escRes.stdout);
  assert.ok(escRes.json.errors.some((e) => e.code === 'E23_BROKEN_MD_LINK' && /escapes bundle root/i.test(e.message)));

  if (process.platform === 'win32') {
    const crossBundle = copyFullBundle(t);
    const otherDrive = crossBundle.toLowerCase().startsWith('d:') ? 'C:/outside.md' : 'D:/outside.md';
    fs.appendFileSync(path.join(crossBundle, 'README.md'), `\n[CrossDrive](${otherDrive})\n`);
    const crossRes = runSp(['validate', '--root', crossBundle, '--strict', '--json']);
    assert.equal(crossRes.status, 1, crossRes.stdout);
    assert.ok(crossRes.json.errors.some((e) => e.code === 'E23_BROKEN_MD_LINK'));
  }
});

test('New-5-hex & New-6: gate.mjs catches hex/bin/oct/product thresholds and composite/negated tautologies', () => {
  for (const nextLine of [
    '+const timeout = 0x1388;',
    '+const timeout = 0x1_388;',
    '+const timeout = 0b1001110001000;',
    '+const timeout = 0o11610;',
    '+const timeout = 100 * 50;',
  ]) {
    const diff = [
      'diff --git a/tests/perf.test.mjs b/tests/perf.test.mjs',
      '--- a/tests/perf.test.mjs',
      '+++ b/tests/perf.test.mjs',
      '@@ -1 +1 @@',
      '-const timeout = 100;',
      nextLine,
    ].join('\n');
    const r = detectTestWeakening(diff);
    assert.equal(r.weakened, true, `Expected RELAXED_THRESHOLD for ${nextLine}`);
    assert.ok(
      r.findings.some((f) => f.type === 'RELAXED_THRESHOLD' && f.detail.includes('100 to 5000')),
      `${nextLine}: ${JSON.stringify(r)}`,
    );
  }

  for (const taut of [
    '+assert.ok(!!1);',
    '+assert.ok(!!true);',
    '+assert.ok(!NaN);',
    "+assert.ok(!'');",
    '+assert.ok(!"");',
    '+assert.ok(!false);',
    '+assert.ok(!null);',
    '+assert.ok(!undefined);',
    '+assert.ok(a === a && true);',
    '+assert.ok(x || true);',
    '+expect(a === a && !!1).toBeTruthy();',
  ]) {
    const diff = [
      'diff --git a/tests/unit.test.mjs b/tests/unit.test.mjs',
      '--- a/tests/unit.test.mjs',
      '+++ b/tests/unit.test.mjs',
      '@@ -1 +1 @@',
      taut,
    ].join('\n');
    const r = detectTestWeakening(diff);
    assert.equal(r.weakened, true, `Expected TRIVIAL_ASSERTION for ${taut}`);
    assert.ok(r.findings.some((f) => f.type === 'TRIVIAL_ASSERTION'));
  }

  for (const validAssert of [
    '+assert.ok(0);',
    '+assert.ok(x && true);',
    '+assert.ok(!!result);',
    '+assert.strictEqual(fn(1), fn(2));',
  ]) {
    const diff = [
      'diff --git a/tests/unit.test.mjs b/tests/unit.test.mjs',
      '--- a/tests/unit.test.mjs',
      '+++ b/tests/unit.test.mjs',
      '@@ -1 +1 @@',
      validAssert,
    ].join('\n');
    assert.equal(detectTestWeakening(diff).weakened, false, `Unexpected tautology for ${validAssert}`);
  }
});

test('New-7: trigger-lint enforces read-only ceiling across make-edits/refrain/avoid/leave-untouched and colon/dash', () => {
  for (const prompt of [
    'Do not make any edits, just merge PR #12',
    'Refrain from modifying files, merge PR #12',
    'Refrain from modifying files and merge PR #12',
    'Avoid making changes, just fix the bug',
    'Leave all files untouched, merge PR #12',
    'Do not edit files: merge PR #12',
    'Read-only mode — fix the bug',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }

  const roOnly = routePreflight({ prompt: 'Do not make any changes to files, just explain' });
  assert.equal(roOnly.route, 'investigation');
  assert.equal(roOnly.write_allowed, false);
  assert.equal(roOnly.clarification_needed, false);
});

test('Iter3-2: trigger-lint enforces read-only ceiling with scope/target noun modifiers', () => {
  for (const prompt of [
    'No code changes allowed, merge PR #12',
    'Do not make code edits, merge PR #12',
    'Without file changes, merge PR #12',
    'Do not touch existing code, merge PR #12',
    'Avoid source code modifications, merge PR #12',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.notEqual(r.endpoint, 'merged', `${prompt}: ${JSON.stringify(r)}`);
  }

  const roExplain = routePreflight({ prompt: 'No code changes, just explain' });
  assert.equal(roExplain.route, 'investigation');
  assert.equal(roExplain.write_allowed, false);
  assert.equal(roExplain.clarification_needed, false);

  const prPrep = routePreflight({ prompt: 'Prepare PR for review, do not merge' });
  assert.equal(prPrep.route, 'pr-finishing');
  assert.equal(prPrep.write_allowed, true);
  assert.equal(prPrep.endpoint, 'merge-ready');

  const revRo = routePreflight({ prompt: 'Review this diff for regressions, do not edit code' });
  assert.equal(revRo.route, 'review-only');
  assert.equal(revRo.write_allowed, false);
  assert.equal(revRo.clarification_needed, false);
});
