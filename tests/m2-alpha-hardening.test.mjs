import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateReceipt } from '../tools/lib/evidence.mjs';
import { detectTestWeakening } from '../tools/lib/gate.mjs';
import { routePreflight } from '../tools/lib/trigger-lint.mjs';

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
    'registry',
    'schemas',
    'templates',
    'bin',
    'tools',
  ];
  for (const item of items) {
    fs.cpSync(path.join(REPO_ROOT, item), path.join(tmp, item), { recursive: true });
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
  // 1. Live registry contains 82 entries including scope-diff and verifier-runner
  const liveReg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'registry', 'capabilities.json'), 'utf8'));
  assert.equal(liveReg.capabilities.length, 82);
  assert.ok(liveReg.capabilities.some((c) => c.id === 'scope-diff' && c.path === 'tools/lib/scope-diff.mjs'));
  assert.ok(liveReg.capabilities.some((c) => c.id === 'verifier-runner' && c.path === 'tools/lib/verifier-runner.mjs'));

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
  fs.appendFileSync(path.join(badBundle, 'playbooks', 'route-feature.md'), '\n[Missing](../skills/missing/SKILL.md)\n');
  fs.writeFileSync(path.join(badBundle, 'UPSTREAM.md'), '# Upstream\nstripped\n');

  const regPath = path.join(badBundle, 'registry', 'capabilities.json');
  const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
  const revIdx = reg.capabilities.findIndex((c) => c.id === 'route-review-only');
  reg.capabilities[revIdx].rigor_min = 'orchestrated';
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
