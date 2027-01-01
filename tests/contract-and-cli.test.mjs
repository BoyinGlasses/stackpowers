// Consolidated domain test suite: contract-and-cli.test.mjs
// Merged from: m-cli-pipe.test.mjs, m-v0312-cli-docs.test.mjs, m-v033-contract.test.mjs, m-v040-polyglot-init.test.mjs, m-v100-api-freeze.test.mjs, m-v100-wave2-contract-dx.test.mjs, m-v120-cli-integration.test.mjs, m-v200-token-budget-and-wiring.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { test as _spImp1_test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';
import {
  copyRepoSubset,
  gitHeadSha,
  makeTempGitRepo,
  readJson,
  runSp,
  writeJson,
} from './e2e/_helpers.mjs';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import { inspectSpCliCommand } from '../hooks/lib/shell/sp-cli.mjs';
import { buildBootstrapText } from '../hooks/session-start.mjs';
import { usageText } from '../tools/lib/cli/helpers.mjs';
import { initContract } from '../tools/lib/contract/init.mjs';
import { closeContract } from '../tools/lib/contract/lifecycle.mjs';
import { inferAllowedPaths } from '../tools/lib/contract/repo-inspect.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { routePreflight } from '../tools/lib/trigger/preflight.mjs';

// ============================================================================
// Section: m-cli-pipe.test.mjs
// ============================================================================
{
const cli = fileURLToPath(new URL('../bin/sp.mjs', import.meta.url));

async function readSlowly(args, expectedExit) {
  const child = spawn(process.execPath, [cli, ...args, '--json'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 20000,
  });
  let stdout = '';
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (part) => { stderr += part; });
  child.stdout.setEncoding('utf8').on('data', (part) => {
    if (!stdout) {
      // Let the pipe fill before consuming the rest of a large response.
      child.stdout.pause();
      setTimeout(() => child.stdout.resume(), 50);
    }
    stdout += part;
  });
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null);
  assert.equal(code, expectedExit, stderr);
  assert.equal(stderr, '');
  assert.ok(stdout.endsWith('\n'), `Incomplete CLI response: ${Buffer.byteLength(stdout)} bytes`);
  return JSON.parse(stdout);
}

for (const [id, code] of [['E01', 0], ['UNIMPLEMENTED', 1]]) {
  test(`eval run preserves full JSON on a slow pipe with exit ${code}`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-pipe-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'evals'));
    const title = 'ngữ cảnh '.repeat(32768);
    fs.writeFileSync(path.join(root, 'evals', 'scenarios.json'),
      JSON.stringify({ scenarios: [{ id, title, tiers: ['M1'] }] }));

    const result = await readSlowly(['eval', 'run', '--root', root, '--tier', 'M1'], code);
    assert.equal(result.exitCode, code);
    assert.equal(result.ok, code === 0);
    assert.equal(result.total, 1);
    assert.equal(result.failed, code);
    assert.equal(result.results[0].eval_id, id);
    assert.equal(result.results[0].title, title);
    assert.equal(result.results[0].verdict, code === 0 ? 'PASS' : 'FAIL');
  });
}

test('CLI help and invalid nested flags stop dispatch before a write', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-pipe-args-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const args = ['contract', 'init', '--repo', root, '--prompt', 'Fix typo in README',
    '--out', path.join(root, 'contract.json')];

  const help = await readSlowly([...args, '--help'], 0);
  assert.equal(help.command, 'contract');
  const error = await readSlowly([...args, '--owner'], 2);
  assert.equal(error.ok, false);
  assert.match(error.error, /--owner requires a non-empty value/);
  assert.deepEqual(fs.readdirSync(root), []);
});
}

// ============================================================================
// Section: m-v0312-cli-docs.test.mjs
// ============================================================================
{
const test = _spImp1_test;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');
const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

const sp = (args, cwd = REPO_ROOT) => spawnSync(process.execPath, [SP_CLI, ...args], { cwd, encoding: 'utf8' });

function contractRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v0312-revise-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const contract = {
    id: 'csv-100',
    revision: 3,
    intent: 'Fix CSV quote escaping',
    goal: 'Fix CSV quote escaping',
    non_goals: [],
    invariants: [],
    acceptance: ['CSV output escapes quotes'],
    verification: { strategy: 'cli' },
    scope: { rule: 'authorized paths only', allowed_paths: ['src/'], forbidden_writes: false },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, owner: 'worker-1' },
    budget: { max_retries: 2 },
    base_sha: 'a'.repeat(40),
  };
  const file = path.join(dir, '.stackpowers', 'contract.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(contract, null, 2)}\n`);
  return { dir, file, contract };
}

test('sp --version and -v print the package.json version and exit 0', () => {
  const text = sp(['--version']);
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stdout.trim(), `stackpowers ${PKG.version}`);
  const json = sp(['-v', '--json']);
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), { ok: true, name: PKG.name, version: PKG.version });
});

test('sp contract revise bumps revision, keeps id and base_sha, and records the approver', (t) => {
  const { dir, file, contract } = contractRepo(t);
  const res = sp(['contract', 'revise', '--repo', dir, '--allowed-paths', 'src/,tests/', '--allow-merge', 'true',
    '--approve-by', 'alice', '--reason', 'cover tests', '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.saved, true);
  assert.deepEqual(out.changed, ['authority.allow_merge', 'scope.allowed_paths']);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.revision, contract.revision + 1);
  assert.equal(saved.id, contract.id);
  assert.equal(saved.base_sha, contract.base_sha);
  assert.equal(saved.intent, contract.intent);
  assert.deepEqual(saved.scope.allowed_paths, ['src/', 'tests/']);
  assert.equal(saved.authority.allow_merge, true);
  assert.equal(saved.authority.owner, 'worker-1');
  assert.deepEqual(saved.revision_history.map(({ revision, approved_by, reason }) => ({ revision, approved_by, reason })),
    [{ revision: 4, approved_by: 'alice', reason: 'cover tests' }]);
});

test('sp contract revise --dry-run reports the revision without writing', (t) => {
  const { dir, file } = contractRepo(t);
  const before = fs.readFileSync(file, 'utf8');
  const res = sp(['contract', 'revise', '--repo', dir, '--endpoint', 'merge-ready', '--approved-by', 'alice', '--dry-run', '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.dry_run, true);
  assert.equal(out.saved, false);
  assert.equal(out.contract.revision, 4);
  assert.equal(out.contract.endpoint, 'merge-ready');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('sp contract revise fails closed without approver, change or valid values', (t) => {
  const { dir, file } = contractRepo(t);
  const before = fs.readFileSync(file, 'utf8');
  for (const args of [
    ['--endpoint', 'merged'],
    ['--approved-by', 'alice'],
    ['--approved-by', 'alice', '--endpoint', 'shipped'],
    ['--approved-by', 'alice', '--allow-write', 'maybe'],
    ['--approved-by', 'alice', '--allow-write', ''],
    ['--approved-by', 'alice', '--allow-merge', ''],
    ['--approved-by', 'alice', '--allow-deploy', ''],
    ['--approved-by', 'alice', '--allow-write=   '],
  ]) {
    const res = sp(['contract', 'revise', '--repo', dir, ...args, '--json']);
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.stdout}`);
    assert.equal(JSON.parse(res.stdout).ok, false);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('sp contract revise resolves relative --contract against --repo before cwd and logs scope.forbidden_writes', (t) => {
  const cwdRepo = contractRepo(t);
  const targetRepo = contractRepo(t);
  const cwdBefore = fs.readFileSync(cwdRepo.file, 'utf8');

  const res = sp(
    [
      'contract', 'revise',
      '--repo', targetRepo.dir,
      '--contract', '.stackpowers/contract.json',
      '--allow-write', 'false',
      '--approved-by', 'bob',
      '--json',
    ],
    cwdRepo.dir,
  );
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  assert.equal(fs.realpathSync.native(out.contract_file), fs.realpathSync.native(targetRepo.file));
  assert.equal(fs.readFileSync(cwdRepo.file, 'utf8'), cwdBefore, 'cwd contract must not be modified');
  assert.deepEqual(out.changed, ['authority.allow_write', 'scope.forbidden_writes']);
  const saved = JSON.parse(fs.readFileSync(targetRepo.file, 'utf8'));
  assert.equal(saved.authority.allow_write, false);
  assert.equal(saved.scope.forbidden_writes, true);
  assert.deepEqual(saved.revision_history.at(-1).changed, ['authority.allow_write', 'scope.forbidden_writes']);
});

test('review guidance keeps deferred findings in the reply unless writing is authorized', () => {
  const files = [
    ...fs.readdirSync(path.join(REPO_ROOT, 'lenses')).filter((f) => f.endsWith('.md')).map((f) => `lenses/${f}`),
    'roles/reviewer.md',
    'principles/policies.md',
  ];
  const routing = /\b(go(es)?|defer(s|red)?|routing|log(s|ging)?|write|writes|list)\b/i;
  let checked = 0;
  for (const rel of files) {
    for (const line of fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').split(/\r?\n/)) {
      if (!line.includes('deferred-work.md') || !routing.test(line)) continue;
      // Lines that only read deferred entries as input do not route findings anywhere.
      if (/against|entries in/i.test(line)) continue;
      checked++;
      assert.match(line, /\breply\b/, `${rel}: deferred findings must stay in the reply when read-only`);
      assert.match(line, /only with write authority/, `${rel}: deferred-work.md writes need write authority`);
    }
  }
  assert.equal(checked, 9, 'expected 7 lenses + reviewer + policies to route deferred findings');
});
}

// ============================================================================
// Section: m-v033-contract.test.mjs
// ============================================================================
{
function csvTask(t) {
  const root = makeTempGitRepo((dir) => copyRepoSubset(dir, ['.gitignore', 'fixtures/mini-app-csv', 'tools']), { t });
  const cwd = path.join(root, 'fixtures/mini-app-csv');
  const head = gitHeadSha(cwd);
  const sp = (args, status = 0) => {
    const result = runSp([...args, '--repo', '.', '--json'], { cwd });
    assert.equal(result.status, status, result.stderr || result.stdout);
    return result.json;
  };
  const verify = (contract, receipt) => {
    const run = sp(['verify', 'run', '--driver', 'verify/run-verify.mjs', '--contract', contract, '--out', receipt]);
    assert.equal(run.verdict, 'PASS');
    const gate = sp(['gate', 'evaluate', '--contract', contract, '--receipt', receipt]);
    assert.equal(gate.verdict, 'PASS');
    assert.equal(gate.artifact_identity, head);
    return gate;
  };
  return { cwd, sp, verify };
}

test('E07: same-prefix CSV tasks cannot share a receipt on the same commit and verifier', (t) => {
  const { sp, verify } = csvTask(t);
  const prefix = 'Fix the CSV export behavior for quoted rows, preserving ';
  const init = (goal, out) => sp(['contract', 'init', '--prompt', prefix + goal, '--out', out]);
  const first = init('header order', '.stackpowers/header-contract.json');
  const other = init('embedded newlines', '.stackpowers/newline-contract.json');
  const receipt = '.stackpowers/runs/r1/receipt.json';
  verify(first.contract_file, receipt);
  const mismatch = sp(['gate', 'evaluate', '--contract', other.contract_file, '--receipt', receipt], 1);
  assert.deepEqual(mismatch.violations.map((v) => v.field), ['contract_id']);
});

test('E16: an authorized revision keeps the stored CSV identity but requires new proof', (t) => {
  const { cwd, sp, verify } = csvTask(t);
  const contract = path.join(cwd, '.stackpowers/contract.json');
  fs.mkdirSync(path.dirname(contract), { recursive: true });
  fs.copyFileSync(path.join(cwd, 'contract.json'), contract);
  const before = fs.readFileSync(contract);
  const legacy = readJson(contract);
  const receipt = '.stackpowers/runs/r1/receipt.json';
  const initial = verify(contract, receipt);
  const originalProof = fs.readFileSync(path.join(cwd, receipt));
  assert.equal(initial.contract_id, 'mini-app-csv-export');
  assert.equal(initial.contract_revision, 1);

  const retry = sp(['contract', 'init', '--id', legacy.id, '--prompt', 'Fix the CSV importer'], 2);
  assert.equal(retry.saved, false);
  assert.deepEqual(fs.readFileSync(contract), before);

  // The owner adds this one acceptance check. Do not initialize a new task or relabel r1.
  const acceptance = [...legacy.acceptance, 'Filtering preserves explicit --columns name,note,id order.'];
  writeJson(contract, { ...legacy, acceptance, revision: 2 });
  const check = ['--contract', contract, '--receipt', receipt];
  const stale = sp(['evidence', 'check-freshness', ...check], 1);
  assert.deepEqual(stale.mismatches.map((m) => m.field), ['contract_revision']);
  const gate = sp(['gate', 'evaluate', ...check], 1);
  assert.deepEqual(gate.violations.map((v) => v.code), ['E07_STALE_EVIDENCE']);

  const fresh = verify(contract, '.stackpowers/runs/r2/receipt.json');
  assert.equal(fresh.contract_id, initial.contract_id);
  assert.equal(fresh.contract_revision, 2);
  assert.deepEqual(fs.readFileSync(path.join(cwd, receipt)), originalProof);
  assert.deepEqual(readJson(contract), { ...legacy, acceptance, revision: 2 });
});

test('E07: a literal ID keeps its spelling but cannot share proof across intents', (t) => {
  const { cwd, sp, verify } = csvTask(t);
  const init = (goal, out) => sp(['contract', 'init', '--id', 'csv-100', '--out', out,
    '--prompt', 'Fix the CSV export behavior for quoted rows, preserving ' + goal]);
  const a = init('header order', '.stackpowers/header-contract.json');
  const b = init('embedded newlines', '.stackpowers/newline-contract.json');
  assert.equal(a.contract.id, 'csv-100');
  assert.equal(b.contract.id, a.contract.id);

  const receipt = path.join(cwd, '.stackpowers/runs/r1/receipt.json');
  verify(a.contract_file, receipt);
  const gate = ['gate', 'evaluate', '--contract', b.contract_file, '--receipt', receipt];
  const mismatch = sp(gate, 1);
  assert.deepEqual(mismatch.violations.map((v) => v.field), ['contract_intent_digest']);
  const proof = readJson(receipt);
  assert.match(proof.contract_intent_digest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(proof.contract_intent_digest, a.contract.intent_digest);

  // A declaration is not proof of its contents; the current text must still match.
  writeJson(b.contract_file, { ...b.contract, intent_digest: a.contract.intent_digest });
  assert.equal(sp(gate, 1).verdict, 'FAIL');
  const changed = sp(['verify', 'run', '--driver', 'verify/run-verify.mjs', '--contract', b.contract_file], 2);
  assert.equal(changed.verdict, 'BLOCKED');

  writeJson(b.contract_file, a.contract);
  assert.equal(sp(gate).verdict, 'PASS');
  for (const contract_intent_digest of [undefined, null, 'bad']) {
    writeJson(receipt, { ...proof, contract_intent_digest });
    assert.equal(sp(gate, 1).verdict, 'FAIL');
  }
});

test('E07: manual receipts can bind a contract without guessing its ID, revision or intent', (t) => {
  const { cwd, sp, verify } = csvTask(t);
  const { contract, contract_file } = sp(['contract', 'init', '--id', 'csv-100', '--prompt', 'Fix CSV header order']);
  writeJson(contract_file, { ...contract, revision: 2, acceptance: ['Filtering preserves --columns order.'] });
  const driverReceipt = path.join(cwd, '.stackpowers/runs/r2/receipt.json');
  verify(contract_file, driverReceipt);
  const run = readJson(driverReceipt);
  const out = path.join(cwd, '.stackpowers/runs/manual/receipt.json');
  const args = ['evidence', 'create', '--verifier-id', run.verifier.id, '--verifier-path', run.verifier.path,
    '--scenario', run.scenario, '--command', run.command, '--exit-status', String(run.exit_status),
    '--expected', run.expected, '--observed', run.observed, '--artifacts', run.artifacts.join(','),
    '--verdict', run.verdict, '--actor', run.actor, '--out', out];

  const manual = sp([...args, '--contract-id', contract.id, '--contract', contract_file]);
  assert.equal(manual.receipt.contract_revision, 2);
  assert.equal(manual.receipt.contract_intent_digest, run.contract_intent_digest);
  assert.equal(sp(['gate', 'evaluate', '--contract', contract_file, '--receipt', out]).verdict, 'PASS');

  const before = fs.readFileSync(out);
  for (const [id, rev] of [['other', '2'], [contract.id, '1']]) {
    sp([...args, '--contract-id', id, '--contract-revision', rev, '--contract', contract_file], 2);
    assert.deepEqual(fs.readFileSync(out), before);
  }
  writeJson(contract_file, { ...contract, intent: 'Fix CSV parser' });
  sp([...args, '--contract-id', contract.id, '--contract', contract_file], 2);
  assert.deepEqual(fs.readFileSync(out), before);
});
}

// ============================================================================
// Section: m-v040-polyglot-init.test.mjs
// ============================================================================
{
const SP_BIN = path.resolve('bin/sp.mjs');

function runSp(args, cwd = process.cwd()) {
  const proc = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let json = null;
  try {
    json = JSON.parse(proc.stdout || '');
  } catch {
    json = null;
  }
  return { status: proc.status ?? 1, stdout: proc.stdout || '', stderr: proc.stderr || '', json };
}

test('sp init --detect scaffolds valid runnable starter drivers across polyglot stacks', (t) => {
  const cases = [
    { name: 'node', files: { 'package.json': '{"name":"app","scripts":{"test":"node --test"}}' }, expected: '.stackpowers/verify/node.mjs' },
    { name: 'playwright', files: { 'package.json': '{"name":"web","devDependencies":{"@playwright/test":"1.0.0"}}', 'playwright.config.ts': 'export default {};\n' }, expected: '.stackpowers/verify/playwright.mjs' },
    { name: 'python', files: { 'pyproject.toml': '[project]\nname="pyapp"\n' }, expected: '.stackpowers/verify/python.mjs' },
    { name: 'go', files: { 'go.mod': 'module example.com/app\ngo 1.22\n' }, expected: '.stackpowers/verify/go.mjs' },
    { name: 'rust', files: { 'Cargo.toml': '[package]\nname="rsapp"\nversion="0.1.0"\n' }, expected: '.stackpowers/verify/rust.mjs' },
  ];
  for (const c of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sp-v040-init-${c.name}-`));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const [rel, body] of Object.entries(c.files)) {
      fs.writeFileSync(path.join(dir, rel), body, 'utf8');
    }
    const dry = runSp(['init', '--detect', '--dry-run', '--repo', dir, '--json']);
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.ok(dry.json.starter_drivers.some((d) => d.path === c.expected && d.status === 'would-create'), JSON.stringify(dry.json));
    assert.equal(fs.existsSync(path.join(dir, c.expected)), false);

    const res = runSp(['init', '--detect', '--repo', dir, '--json']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.ok(res.json.starter_drivers.some((d) => d.path === c.expected && d.status === 'created'), JSON.stringify(res.json));
    const driverPath = path.join(dir, c.expected);
    assert.equal(fs.existsSync(driverPath), true);
    const syntax = spawnSync(process.execPath, ['--check', driverPath], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
  }
});

test('playbooks and integrations contain zero stray hardcoded "node bin/sp.mjs" invocations', () => {
  for (const dir of ['playbooks', 'integrations']) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.md')) continue;
      const body = fs.readFileSync(path.join(dir, name), 'utf8');
      assert.equal(/\bnode bin\/sp\.mjs\b/.test(body), false, `Found stray "node bin/sp.mjs" in ${dir}/${name}`);
    }
  }
});

test('CLI P2 matrix: --flag=false, --help --json, garden bad --since, relative gate paths, thrown exitCode 2', (t) => {
  // --json=false outputs text, not JSON
  const jsonFalse = runSp(['validate', '--json=false']);
  assert.equal(jsonFalse.status, 0, jsonFalse.stdout + jsonFalse.stderr);
  assert.equal(jsonFalse.json, null, 'validate --json=false should emit human text');

  // --help --json emits structured JSON
  const helpJson = runSp(['--help', '--json']);
  assert.equal(helpJson.status, 0, helpJson.stdout + helpJson.stderr);
  assert.equal(helpJson.json?.ok, true);
  assert.ok(typeof helpJson.json?.usage === 'string');

  // garden audit --diff-only --since <bad-ref> fails closed
  const badSince = runSp(['garden', 'audit', '--diff-only', '--since', 'nonexistent-ref-xyz', '--json']);
  assert.notEqual(badSince.status, 0, badSince.stdout + badSince.stderr);
  assert.equal(badSince.json?.ok, false);

  // relative gate --contract/--receipt resolves against --repo
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v040-rel-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify({
    id: 'rel-test',
    revision: 1,
    intent: 'test relative paths',
    goal: 'test relative paths',
    non_goals: ['none'],
    invariants: ['none'],
    acceptance: ['ok'],
    verification: { strategy: 'driver', driver: 'verify/ok.mjs' },
    budget: { max_retries: 1 },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true },
    scope: { allowed_paths: ['**'] },
  }), 'utf8');
  fs.mkdirSync(path.join(repo, 'verify'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'verify', 'ok.mjs'), "process.stdout.write(JSON.stringify({verdict:'PASS',observed:'ok'}));\n", 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
  const ver = runSp(['verify', 'run', '--repo', repo, '--contract', '.stackpowers/contract.json', '--driver', 'verify/ok.mjs', '--out', '.stackpowers/r.json', '--json'], repo);
  assert.equal(ver.status, 0, ver.stdout + ver.stderr);
  const gate = runSp(['gate', 'evaluate', '--repo', repo, '--contract', '.stackpowers/contract.json', '--receipt', '.stackpowers/r.json', '--json']);
  assert.equal(gate.status, 0, gate.stdout + gate.stderr);
  assert.equal(gate.json?.verdict, 'PASS');

  // missing receipt file throws CLI error with exitCode 2 in both process status and JSON
  const missing = runSp(['gate', 'evaluate', '--repo', repo, '--contract', '.stackpowers/contract.json', '--receipt', '.stackpowers/nope.json', '--json']);
  assert.equal(missing.status, 2);
  assert.equal(missing.json?.exitCode, 2);
});
}

// ============================================================================
// Section: m-v100-api-freeze.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');
const PACKAGER_CLI = path.join(REPO_ROOT, 'tools', 'package-release.mjs');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runSp(args, cwd = REPO_ROOT) {
  const res = spawnSync(process.execPath, [SP_CLI, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

test('WP-100-01: core CLI exit codes (0/1/2) and --json top-level envelopes remain frozen', (t) => {
  const badRoot = makeTempDir(t, 'sp-v100-invalid-');
  const ver = runSp(['--version']);
  assert.equal(ver.status, 0);
  assert.match(ver.stdout.trim(), /^stackpowers \d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);

  const valid = runSp(['validate', '--strict', '--json']);
  assert.equal(valid.status, 0);
  assert.deepEqual(Object.keys(valid.json).sort(), [
    'bundleProfile',
    'capabilitiesCount',
    'checkedCount',
    'errors',
    'root',
    'skillsCount',
    'strict',
    'valid',
    'warnings',
  ]);

  const invalid = runSp(['validate', '--root', badRoot, '--strict', '--json']);
  assert.equal(invalid.status, 1);
  assert.equal(invalid.json?.valid, false);

  const doc = runSp(['doctor', '--json']);
  assert.equal(doc.status, 0);
  assert.deepEqual(Object.keys(doc.json).sort(), [
    'cli',
    'git',
    'hooks',
    'hosts',
    'issues',
    'node',
    'ok',
    'repo',
    'warnings',
  ]);

  const route = runSp(['route-preflight', '--prompt', 'fix bug', '--host', 'opencode', '--json']);
  assert.equal(route.status, 0);
  assert.deepEqual(Object.keys(route.json).sort(), [
    'ambiguity_reasons',
    'authority',
    'clarification_needed',
    'deterministic_preflight_only',
    'endpoint',
    'host_capabilities',
    'notes',
    'preflight',
    'repo_context',
    'rigor',
    'route',
    'target_host',
    'trigger_lint',
    'write_allowed',
    'write_boundary',
  ]);

  const blocked = runSp(['budget', 'route', '--step-type', 'semantic', '--risk', 'med', '--host', 'opencode', '--json']);
  assert.equal(blocked.status, 2);
  assert.deepEqual(Object.keys(blocked.json).sort(), [
    'adapter_verified',
    'binary_available',
    'cost_per_accepted_pr',
    'executor',
    'exitCode',
    'host',
    'host_status',
    'metrics',
    'model_required',
    'ok',
    'reason',
    'status',
    'tier',
    'unsupported',
  ]);

  const unknown = runSp(['no-such-command-v100', '--json']);
  assert.equal(unknown.status, 2);
  assert.deepEqual(Object.keys(unknown.json).sort(), ['error', 'ok']);
});

test('WP-100-01: schemas/*.schema.json required fields match frozen 1.x snapshot', () => {
  const expected = {
    'checkpoint.schema.json': [
      'goal_intent',
      'non_goals_authority',
      'ownership',
      'implementation_status',
      'verified_state',
      'decisions',
      'rejected_hypotheses',
      'open_blockers',
      'budget_next_step',
      'files_to_read',
    ],
    'contract.schema.json': [
      'id',
      'revision',
      'intent',
      'goal',
      'non_goals',
      'invariants',
      'acceptance',
      'verification',
      'scope',
      'endpoint',
      'authority',
      'budget',
    ],
    'evidence-receipt.schema.json': [
      'contract_id',
      'contract_revision',
      'artifact',
      'verifier',
      'scenario',
      'properties',
      'environment',
      'command',
      'exit_status',
      'expected',
      'observed',
      'artifacts',
      'verdict',
      'actor',
    ],
  };

  const schemasDir = path.join(REPO_ROOT, 'schemas');
  const actualFiles = fs.readdirSync(schemasDir).filter((f) => f.endsWith('.schema.json')).sort();
  assert.deepEqual(actualFiles, Object.keys(expected).sort());
  for (const file of actualFiles) {
    const schema = JSON.parse(fs.readFileSync(path.join(schemasDir, file), 'utf8'));
    assert.deepEqual(schema.required || [], expected[file], `required fields drifted in ${file}`);
  }
});

test('WP-100-01: package.json exports map resolves public entries, blocks private paths, and is pruned in non-opencode bundles', (t) => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.exports, {
    '.': './index.js',
    './opencode': './.opencode/plugins/stackpowers.js',
    './schemas/*': './schemas/*',
    './package.json': './package.json',
  });

  const consumerDir = makeTempDir(t, 'sp-v100-consumer-');
  const linkPath = path.join(consumerDir, 'node_modules', 'stackpowers');
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(REPO_ROOT, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(consumerDir, 'package.json'), JSON.stringify({ name: 'consumer', type: 'module' }));

  const probe = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      [
        "import assert from 'node:assert/strict';",
        "import { createRequire } from 'node:module';",
        "const req = createRequire(import.meta.url);",
        "const rootMod = await import('stackpowers');",
        "assert.equal(typeof rootMod.default?.setup, 'function');",
        "assert.equal(typeof rootMod.StackpowersPlugin, 'function');",
        "const ocMod = await import('stackpowers/opencode');",
        "assert.equal(typeof ocMod.StackpowersPlugin, 'function');",
        "const schemaPath = req.resolve('stackpowers/schemas/contract.schema.json');",
        "assert.ok(schemaPath.endsWith('contract.schema.json'));",
        "const pkgPath = req.resolve('stackpowers/package.json');",
        "assert.ok(pkgPath.endsWith('package.json'));",
        "let blocked = false;",
        "try { await import('stackpowers/tools/lib/gate/evaluate.mjs'); } catch (err) { blocked = err.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'; }",
        "assert.equal(blocked, true, 'Private path must fail with ERR_PACKAGE_PATH_NOT_EXPORTED');",
      ].join('\n'),
    ],
    { cwd: consumerDir, encoding: 'utf8' },
  );
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);

  const stageDir = makeTempDir(t, 'sp-v100-stage-');
  execFileSync(process.execPath, [PACKAGER_CLI, '--out', stageDir, '--host', 'claude', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const claudePkg = JSON.parse(fs.readFileSync(path.join(stageDir, 'hosts', 'claude', 'package.json'), 'utf8'));
  assert.equal(Object.prototype.hasOwnProperty.call(claudePkg, 'main'), false);
  assert.deepEqual(claudePkg.exports, {
    './schemas/*': './schemas/*',
    './package.json': './package.json',
  });
});
}

// ============================================================================
// Section: m-v100-wave2-contract-dx.test.mjs
// ============================================================================
{
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempDir(t, prefix = 'sp-v100-w2-cdx-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function makeGitRepo(t) {
  const dir = makeTempDir(t, 'sp-v100-w2-git-');
  cloneCachedGitRepo(dir, {
    commitSeed: true,
    commitMessage: 'init',
    userName: 'Tester',
    userEmail: 'tester@example.com',
    files: { 'server.mjs': 'export const ok = true;\n' },
  });
  return dir;
}

function runSp(args, cwd = REPO_ROOT) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json: JSON.parse(res.stdout) };
}

function writeReceipt(repo, contract, { verdict = 'PASS', identity = null, relPath = '.stackpowers/receipt.json' } = {}) {
  const head = identity || execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const logRel = '.stackpowers/runs/test.log';
  const logAbs = path.join(repo, logRel);
  fs.mkdirSync(path.dirname(logAbs), { recursive: true });
  fs.writeFileSync(logAbs, `${verdict}\n`, 'utf8');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    contractIntentDigest: contract.intent_digest,
    artifactKind: 'git-commit',
    artifactIdentity: head,
    repoDir: repo,
    verifierId: 'v-w2',
    scenario: 'close-gate',
    properties: ['correctness'],
    command: 'node --test',
    exitStatus: verdict === 'PASS' ? 0 : 2,
    expected: 'PASS',
    observed: verdict,
    artifacts: [logRel],
    verdict,
    actor: 'verifier-ind',
  });
  const abs = path.join(repo, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  return abs;
}

test('P1-8: explicit contract init flags persist route, endpoint, paths, driver, and rigor', (t) => {
  const repo = makeTempDir(t);
  const res = runSp([
    'contract', 'init',
    '--prompt', 'thanh tim kiem server.mjs',
    '--repo', repo,
    '--route', 'feature',
    '--endpoint', 'accepted',
    '--allow-paths', 'server.mjs,src/**',
    '--allow-paths', 'client.mjs',
    '--denied-paths', 'src/secret.mjs',
    '--denied-paths', '.env,config/keys.json',
    '--driver', 'node --test tests/search.test.mjs',
    '--rigor', 'engineered',
    '--json',
  ]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(res.json.saved, true);
  assert.equal(res.json.route, 'feature');
  assert.equal(res.json.rigor, 'engineered');
  assert.equal(res.json.contract.endpoint, 'accepted');
  assert.equal(res.json.contract.authority.allow_write, true);
  assert.equal(res.json.contract.authority.allow_merge, false);
  assert.equal(res.json.contract.authority.allow_deploy, false);
  assert.deepEqual(res.json.contract.scope.allowed_paths, ['server.mjs', 'src/**', 'client.mjs']);
  assert.deepEqual(res.json.contract.scope.denied_paths, ['src/secret.mjs', '.env', 'config/keys.json']);
  assert.equal(res.json.contract.verification.driver, 'node --test tests/search.test.mjs');
  assert.equal(res.json.contract.verification.independent_required, true);
});

test('P1-8: explicit flags validate strictly and reject authority-ceiling bypasses', (t) => {
  const repo = makeTempDir(t);
  const invalidCalls = [
    ['--route', 'nonexistent-route'],
    ['--endpoint', 'shipped'],
    ['--rigor', 'extreme'],
    ['--route', 'investigation', '--endpoint', 'implement-and-verify'],
    ['--route', 'feature', '--endpoint', 'explain'],
    ['--save-readonly'],
  ];
  for (const extra of invalidCalls) {
    const prompt = extra.includes('--save-readonly') ? 'Fix bug in server.mjs' : 'Add search in server.mjs';
    const res = runSp(['contract', 'init', '--prompt', prompt, '--repo', repo, ...extra, '--json']);
    assert.equal(res.status, 2, `${extra.join(' ')}: ${res.stdout}`);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.saved, false);
  }
  assert.equal(initContract({ prompt: 'Add search', repoDir: repo, allowPaths: [] }).exitCode, 2);
  assert.equal(initContract({ prompt: 'Add search', repoDir: repo, deniedPaths: ' , ' }).exitCode, 2);

  const ceilingBlocked = [
    ['Merge PR #12 after the owner approves', { route: 'pr-finishing', endpoint: 'merged' }],
    ['Merge PR #12 sau khi anh duyệt', { route: 'pr-finishing', endpoint: 'merged' }],
    ['Explain auth flow; do not edit files', { route: 'feature', endpoint: 'implement-and-verify' }],
    ['Chỉ phân tích cách thêm search, không sửa code', { route: 'feature' }],
    ['Only review this PR and fix the crash', { route: 'bug-fix' }],
    ['Đừng sửa code, hãy sửa lỗi ngay', { route: 'bug-fix' }],
    ['Only explain how auth works', { endpoint: 'implement-and-verify' }],
    ['Add search bar', { endpoint: 'merged' }],
    ['Merge this PR', { endpoint: 'deployed' }],
  ];
  for (const [prompt, opts] of ceilingBlocked) {
    const res = initContract({ prompt, repoDir: repo, ...opts });
    assert.equal(res.exitCode, 2, `${prompt} ${JSON.stringify(opts)}`);
    assert.equal(res.ok, false);
    assert.equal(res.saved, false);
  }
  assert.deepEqual(fs.readdirSync(repo), []);
});

test('P1-8: Vietnamese and Vietlish coding verbs classify writable while questions and prohibitions stay read-only', () => {
  const writable = [
    ['lam chuc nang tim kiem trong server.mjs', 'feature'],
    ['viet ham kiem tra trong server.mjs', 'feature'],
    ['bo sung validation trong server.mjs', 'feature'],
    ['tach module auth trong src/auth.mjs', 'refactor'],
    ['doi ten bien userId trong src/auth.mjs', 'refactor'],
    ['cai tien giao dien trong client.mjs', 'feature'],
    ['nang cap parser trong src/parser.mjs', 'feature'],
    ['xu ly du lieu rong trong server.mjs', 'feature'],
    ['khac phuc loi timeout trong server.mjs', 'bug-fix'],
    ['khoi tao cau truc thu muc src/app.mjs', 'feature'],
    ['cau hinh lint trong eslint.config.mjs', 'feature'],
    ['ket noi co so du lieu trong src/db.mjs', 'feature'],
    ['tich hop webhook trong src/hook.mjs', 'feature'],
    ['dong bo du lieu trong src/sync.mjs', 'feature'],
    ['toi uu hoa truy van trong server.mjs', 'performance'],
    ['sua loi dinh dang trong server.mjs', 'bug-fix'],
    ['them chuc nang loc trong client.mjs', 'feature'],
  ];
  for (const [prompt, expectedRoute] of writable) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, true, prompt);
    assert.equal(pre.authority.allow_write, true, prompt);
    assert.equal(pre.authority.allow_merge, false, prompt);
    assert.equal(pre.route, expectedRoute, `${prompt} -> ${pre.route}`);
  }

  for (const prompt of [
    'lam sao de sua loi trong server.mjs?',
    'lam the nao de them search?',
    'lam gi bay gio?',
    'lam on xem giup file server.mjs',
    'viet ke hoach them search',
    'khong sua code, hay viet code trong server.mjs',
  ]) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, false, prompt);
    assert.equal(pre.authority.allow_write, false, prompt);
  }
});

test('P1-8: --save-readonly and explicit read-only --endpoint persist enforceable read-only contracts', async (t) => {
  const repo1 = makeTempDir(t);
  const bare = runSp(['contract', 'init', '--prompt', 'Review auth flow', '--repo', repo1, '--json']);
  assert.equal(bare.status, 0);
  assert.equal(bare.json.saved, false);
  assert.deepEqual(fs.readdirSync(repo1), []);

  const savedRo = runSp(['contract', 'init', '--prompt', 'Review auth flow', '--repo', repo1, '--save-readonly', '--json']);
  assert.equal(savedRo.status, 0, savedRo.stderr || savedRo.stdout);
  assert.equal(savedRo.json.saved, true);
  assert.equal(savedRo.json.contract.authority.allow_write, false);
  assert.equal(savedRo.json.contract.scope.forbidden_writes, true);
  assert.deepEqual(savedRo.json.contract.scope.allowed_paths, []);

  const denied = await evaluateGateHook({
    cwd: repo1,
    eventName: 'PreToolUse',
    host: 'claude',
    input: { tool_name: 'Write', tool_input: { file_path: 'src/app.mjs', content: 'x' } },
    env: { SP_GATE_HOOK_MODE: 'block' },
  });
  assert.equal(denied.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput?.permissionDecisionReason || '', /E15/);

  const repo2 = makeTempDir(t);
  const epRo = runSp(['contract', 'init', '--prompt', 'Check parser behavior', '--repo', repo2, '--endpoint', 'plan', '--json']);
  assert.equal(epRo.status, 0, epRo.stderr || epRo.stdout);
  assert.equal(epRo.json.saved, true);
  assert.equal(epRo.json.contract.endpoint, 'plan');
  assert.equal(epRo.json.contract.scope.forbidden_writes, true);
  assert.deepEqual(epRo.json.contract.scope.allowed_paths, []);
});

test('P1-8: stale active contract rejects non-dry-run init with exit 2 and close unlocks archival lifecycle', (t) => {
  // Read-only close + archive + already-closed rejection + re-init
  const roRepo = makeTempDir(t);
  const roInit = runSp(['contract', 'init', '--prompt', 'Review parser', '--repo', roRepo, '--save-readonly', '--json']);
  assert.equal(roInit.status, 0);
  const roBytes = fs.readFileSync(roInit.json.contract_file);

  const staleAttempt = runSp(['contract', 'init', '--prompt', 'Explain another file', '--repo', roRepo, '--json']);
  assert.equal(staleAttempt.status, 2);
  assert.equal(staleAttempt.json.ok, false);
  assert.equal(staleAttempt.json.saved, false);
  assert.deepEqual(fs.readFileSync(roInit.json.contract_file), roBytes);

  const dryClose = runSp(['contract', 'close', '--repo', roRepo, '--reason', 'preview', '--archive', '--dry-run', '--json']);
  assert.equal(dryClose.status, 0);
  assert.equal(dryClose.json.saved, false);
  assert.equal(JSON.parse(fs.readFileSync(roInit.json.contract_file, 'utf8')).active, undefined);

  const closedRo = runSp(['contract', 'close', '--repo', roRepo, '--reason', 'done reviewing', '--archive', '--json']);
  assert.equal(closedRo.status, 0, closedRo.stderr || closedRo.stdout);
  assert.equal(closedRo.json.contract.active, false);
  assert.equal(closedRo.json.contract.close_reason, 'done reviewing');
  assert.ok(closedRo.json.contract.closed_at);
  assert.ok(fs.existsSync(closedRo.json.archive_file));
  assert.match(path.basename(closedRo.json.archive_file), /-rev1-.*\.json$/);

  const reClose = runSp(['contract', 'close', '--repo', roRepo, '--reason', 'again', '--json']);
  assert.equal(reClose.status, 2);
  assert.equal(reClose.json.already_closed, true);

  // Writable close requires fresh PASS or valid bound BLOCKED receipt (unless --force)
  const wRepo = makeGitRepo(t);
  const wInit = runSp(['contract', 'init', '--prompt', 'Fix timeout in server.mjs', '--repo', wRepo, '--json']);
  assert.equal(wInit.status, 0);
  const wContract = wInit.json.contract;

  const noReceipt = closeContract({ repoDir: wRepo, reason: 'premature' });
  assert.equal(noReceipt.exitCode, 2);
  assert.equal(noReceipt.ok, false);

  const staleReceipt = writeReceipt(wRepo, wContract, { verdict: 'PASS', identity: '0'.repeat(40) });
  assert.equal(closeContract({ repoDir: wRepo, receiptPath: staleReceipt }).exitCode, 2);

  const blockedReceipt = writeReceipt(wRepo, wContract, { verdict: 'BLOCKED', relPath: '.stackpowers/runs/r1/blocked-receipt.json' });
  const closedBlocked = runSp(['contract', 'close', '--repo', wRepo, '--receipt', blockedReceipt, '--reason', 'external API down', '--dry-run', '--json']);
  assert.equal(closedBlocked.status, 0, closedBlocked.stderr || closedBlocked.stdout);
  assert.equal(closedBlocked.json.close_receipt.verdict, 'BLOCKED');

  const passReceipt = writeReceipt(wRepo, wContract, { verdict: 'PASS', relPath: '.stackpowers/runs/r2/pass-receipt.json' });
  const closedPass = runSp(['contract', 'close', '--repo', wRepo, '--receipt', passReceipt, '--reason', 'verified', '--archive', '--json']);
  assert.equal(closedPass.status, 0, closedPass.stderr || closedPass.stdout);
  assert.equal(closedPass.json.contract.active, false);
  assert.equal(closedPass.json.close_receipt.verdict, 'PASS');
  assert.ok(fs.existsSync(closedPass.json.archive_file));

  // Force close allowed for human override and records forced_close: true
  const fRepo = makeGitRepo(t);
  const fInit = runSp(['contract', 'init', '--prompt', 'Fix bug in server.mjs', '--repo', fRepo, '--out', path.join(fRepo, '.stackpowers', 'alt.json'), '--json']);
  assert.equal(fInit.status, 0);
  const forced = runSp(['contract', 'close', '--repo', fRepo, '--contract', '.stackpowers/alt.json', '--force', '--reason', 'abandoned', '--json']);
  assert.equal(forced.status, 0);
  assert.equal(forced.json.forced_close, true);
  assert.equal(forced.json.contract.forced_close, true);
});

test('P1-9: inferAllowedPaths handles root filenames, excludes URLs/semver/prose, and appends TDD globs on product routes', () => {
  assert.deepEqual(
    inferAllowedPaths('Update server.mjs, client.mjs, Makefile, Dockerfile, and index.ts', null),
    ['server.mjs', 'client.mjs', 'Makefile', 'Dockerfile', 'index.ts'],
  );
  assert.deepEqual(
    inferAllowedPaths('See https://example.com/a/b.mjs and bump v1.0.0 in package.json for Node.js', null),
    ['package.json'],
  );
  assert.deepEqual(
    inferAllowedPaths('Fix src/app.mjs and app.py without duplicating basename', null),
    ['src/app.mjs', 'app.py'],
  );

  // Pilot protocol Turn 2 infers root filenames + TDD globs instead of ["**"]
  const protocol = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'evals', 'pilot-protocol.json'), 'utf8'));
  const turn2 = protocol.tasks.find((task) => task.id === 'search').turns[1];
  const expectedTurn2 = ['server.mjs', 'client.mjs', 'tests/**', 'test/**', '**/*.test.*', '**/*.spec.*'];
  assert.deepEqual(inferAllowedPaths(turn2, null, null, { route: 'feature' }), expectedTurn2);
  const initTurn2 = initContract({ prompt: turn2, dryRun: true });
  assert.equal(initTurn2.route, 'feature');
  assert.equal(initTurn2.contract.authority.allow_write, true);
  assert.deepEqual(initTurn2.contract.scope.allowed_paths, expectedTurn2);

  // verifier-maintenance (E04) and explicit --allow-paths do NOT append TDD globs
  const vmInit = initContract({ prompt: 'Repair broken verifier harness in verify/run.mjs', dryRun: true });
  assert.equal(vmInit.route, 'verifier-maintenance');
  assert.deepEqual(vmInit.contract.scope.allowed_paths, ['verify/run.mjs']);

  const explicitInit = initContract({ prompt: 'Fix bug in server.mjs', allowPaths: 'server.mjs', dryRun: true });
  assert.deepEqual(explicitInit.contract.scope.allowed_paths, ['server.mjs']);
});

test('v2.0.0 A1: initContract replaces closed contracts with archival deduplication and uses workload-agnostic E18 wording', (t) => {
  // 1. Workload-agnostic E18 acceptance phrasing (no hardcoded search wording)
  const perfInit = initContract({
    prompt: 'Add fast search filter for invoices in src/export.mjs',
    dryRun: true,
  });
  assert.equal(perfInit.ok, true);
  assert.ok(
    perfInit.contract.acceptance.includes(
      'Record the representative workload and measured baseline before claiming that the performance constraint is met (E18).',
    ),
    `Expected workload-agnostic E18 acceptance: ${JSON.stringify(perfInit.contract.acceptance)}`,
  );
  assert.doesNotMatch(perfInit.contract.acceptance.join(' '), /representative search workload/i);

  // 2. Closed contract replacement without --archive archives closed record automatically
  const repo = makeGitRepo(t);
  const first = initContract({ prompt: 'Fix timeout in server.mjs', repoDir: repo });
  assert.equal(first.ok, true);
  assert.equal(first.saved, true);

  const passReceipt = writeReceipt(repo, first.contract, { verdict: 'PASS', relPath: '.stackpowers/runs/t1/receipt.json' });
  const closed = closeContract({ repoDir: repo, receiptPath: passReceipt, reason: 'done' });
  assert.equal(closed.ok, true);

  const second = initContract({ prompt: 'Add retry helper in server.mjs', repoDir: repo });
  assert.equal(second.ok, true, second.error);
  assert.equal(second.saved, true);
  assert.ok(second.archived_contract && fs.existsSync(second.archived_contract));
  const archivedDoc = JSON.parse(fs.readFileSync(second.archived_contract, 'utf8'));
  assert.equal(archivedDoc.id, first.contract.id);
  assert.equal(archivedDoc.active, false);
  assert.equal(archivedDoc.close_receipt?.verdict, 'PASS');

  // 3. Closed contract with --archive is NOT duplicated on subsequent initContract
  const passReceipt2 = writeReceipt(repo, second.contract, { verdict: 'PASS', relPath: '.stackpowers/runs/t2/receipt.json' });
  const closed2 = closeContract({ repoDir: repo, receiptPath: passReceipt2, reason: 'done2', archive: true });
  assert.equal(closed2.ok, true);
  assert.ok(closed2.archive_file && fs.existsSync(closed2.archive_file));

  const third = initContract({ prompt: 'Add logging in server.mjs', repoDir: repo });
  assert.equal(third.ok, true, third.error);
  assert.equal(third.archived_contract, closed2.archive_file);
  const archives = fs.readdirSync(path.join(repo, '.stackpowers', 'contracts')).filter((f) => f.endsWith('.json'));
  assert.equal(archives.length, 2);

  // 4. Non-contract file at --out is never overwritten
  const arbitrary = path.join(repo, '.stackpowers', 'arbitrary.json');
  fs.writeFileSync(arbitrary, '{"keep":true}\n', 'utf8');
  const blockedArbitrary = initContract({ prompt: 'Add helper in server.mjs', repoDir: repo, outPath: arbitrary });
  assert.equal(blockedArbitrary.ok, false);
  assert.equal(blockedArbitrary.exitCode, 2);
  assert.equal(fs.readFileSync(arbitrary, 'utf8'), '{"keep":true}\n');
});
}

// ============================================================================
// Section: m-v120-cli-integration.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function makeTempGitRepo(t, prefix) {
  const dir = makeTempDir(t, prefix);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

function gitCommitAll(dir, msg) {
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', msg], { cwd: dir, stdio: 'pipe' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

function runSp(args, { cwd = REPO_ROOT, env = process.env } = {}) {
  const res = spawnSync(process.execPath, [SP_CLI, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60000,
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

test('v1.2.0 CLI E2E: sp verify scaffold -> sp verify run (positive + negative control)', (t) => {
  const repo = makeTempGitRepo(t, 'sp-v120-e2e-scaffold-');
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: 'smoke-app', version: '1.0.0', type: 'module' }, null, 2),
  );
  gitCommitAll(repo, 'init smoke app');

  const bare = runSp(['verify', '--json']);
  assert.equal(bare.status, 2);
  assert.match(bare.json?.message || '', /scaffold/);

  const scaf = runSp([
    'verify', 'scaffold',
    '--surface', 'cli',
    '--id', 'smoke',
    '--update-feature-map',
    '--repo', repo,
    '--json',
  ]);
  assert.equal(scaf.status, 0, scaf.stderr || scaf.stdout);
  assert.equal(scaf.json?.ok, true);
  assert.equal(scaf.json?.id, 'smoke');
  assert.equal(scaf.json?.surface, 'cli');
  assert.equal(scaf.json?.feature_map_updated, true);
  assert.ok(fs.existsSync(path.join(repo, scaf.json.driver_path)));
  assert.ok(fs.existsSync(path.join(repo, scaf.json.negative_control_path)));
  assert.ok(fs.existsSync(path.join(repo, '.stackpowers', 'feature-map.json')));

  const run = runSp([
    'verify', 'run',
    '--driver', scaf.json.driver_path,
    '--negative-control', scaf.json.negative_control_path,
    '--repo', repo,
    '--json',
  ]);
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.equal(run.json?.verdict, 'PASS');
  assert.equal(run.json?.negative_control_caught, true);
});

test('v1.2.0 CLI E2E: sp plan init -> sp plan validate', (t) => {
  const repo = makeTempGitRepo(t, 'sp-v120-e2e-plan-');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'index.mjs'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(repo, 'tests', 'index.test.mjs'), 'import assert from "node:assert/strict"; assert.equal(1, 1);\n');
  gitCommitAll(repo, 'init plan repo');

  const contractInit = runSp([
    'contract', 'init',
    '--prompt', 'Implement feature slices A and B',
    '--route', 'feature',
    '--allow-paths', 'src/**,tests/**',
    '--driver', 'node --test',
    '--repo', repo,
    '--json',
  ]);
  assert.equal(contractInit.status, 0, contractInit.stderr || contractInit.stdout);

  const planInit = runSp(['plan', 'init', '--repo', repo, '--json']);
  assert.equal(planInit.status, 0, planInit.stderr || planInit.stdout);
  assert.equal(planInit.json?.ok, true);

  const planPath = path.join(repo, '.stackpowers', 'plan.json');
  assert.ok(fs.existsSync(planPath));

  const planVal = runSp(['plan', 'validate', '--plan', planPath, '--repo', repo, '--json']);
  assert.equal(planVal.status, 0, planVal.stderr || planVal.stdout);
  assert.equal(planVal.json?.valid, true);
});

test('v1.2.0 CLI E2E: sp learn add -> sp learn list -> sp learn verify', (t) => {
  const repo = makeTempGitRepo(t, 'sp-v120-e2e-learn-');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const answer = 42;\n');
  gitCommitAll(repo, 'init learn repo');

  const add = runSp([
    'learn', 'add',
    '--kind', 'forbidden-pattern',
    '--id', 'no-raw-eval',
    '--pattern', '\\beval\\s*\\(',
    '--glob', 'src/**',
    '--message', 'Do not call eval() directly',
    '--positive-sample', 'eval("1+1")',
    '--negative-sample', 'parse("1+1")',
    '--repo', repo,
    '--json',
  ]);
  assert.equal(add.status, 0, add.stderr || add.stdout);
  assert.equal(add.json?.ok, true);

  const list = runSp(['learn', 'list', '--repo', repo, '--json']);
  assert.equal(list.status, 0, list.stderr || list.stdout);
  assert.equal(list.json?.ok, true);
  assert.equal(list.json?.total, 1);

  const verifyClean = runSp(['learn', 'verify', '--repo', repo, '--json']);
  assert.equal(verifyClean.status, 0, verifyClean.stderr || verifyClean.stdout);
  assert.equal(verifyClean.json?.ok, true);

  // Introduce a violating edit and confirm `sp learn verify` catches it.
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const answer = eval("40+2");\n');
  const verifyFail = runSp(['learn', 'verify', '--repo', repo, '--json']);
  assert.equal(verifyFail.status, 1, verifyFail.stderr || verifyFail.stdout);
  assert.equal(verifyFail.json?.ok, false);
  assert.ok((verifyFail.json?.scope_violations?.length || 0) >= 1);
});

test('v1.2.0 shell sp-cli: authorizes retained Wave 2 state commands (verify scaffold, plan, learn)', () => {
  const scaf = inspectSpCliCommand('node', ['bin/sp.mjs', 'verify', 'scaffold', '--surface', 'cli', '--id', 'smoke', '--update-feature-map']);
  assert.equal(scaf?.kind, 'verify-scaffold');
  assert.equal(scaf?.spAuthorized, true);
  assert.equal(scaf?.mutates, true);

  const plan = inspectSpCliCommand('node', ['bin/sp.mjs', 'plan', 'init', '--repo', '.']);
  assert.equal(plan?.kind, 'plan-init');
  assert.equal(plan?.spAuthorized, true);
  assert.equal(plan?.mutates, true);

  const learn = inspectSpCliCommand('node', ['bin/sp.mjs', 'learn', 'add', '--kind', 'forbidden-pattern', '--pattern', 'eval\\(']);
  assert.equal(learn?.kind, 'learn-add');
  assert.equal(learn?.spAuthorized, true);
  assert.equal(learn?.mutates, true);
});
}

// ============================================================================
// Section: m-v200-token-budget-and-wiring.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function parseUsageCommands(text) {
  const topGroups = new Set();
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('  ')) continue;
    const match = line.match(/^  ([a-z-]+)(?:\s+([a-z-]+))?/);
    if (!match) continue;
    const cmd = match[1];
    const sub = match[2] && !match[2].startsWith('-') ? match[2] : null;
    topGroups.add(cmd);
    entries.push(sub ? `${cmd} ${sub}` : cmd);
  }
  return { topGroups: [...topGroups].sort(), entries };
}

test('v2.0.0 always-on token budget stays <= 750 across ablate-prose and full bootstrap payload', () => {
  const raw = execFileSync(process.execPath, [SP_CLI, 'eval', 'ablate-prose', '--strict', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ablate = JSON.parse(raw);
  assert.equal(ablate.ok, true);
  assert.equal(ablate.verdict, 'PASS');
  assert.equal(ablate.ablation_candidates_count, 0);

  // Strict thresholds remain untouched
  assert.equal(ablate.tier_thresholds.always_loaded.max_lines, 75);
  assert.equal(ablate.tier_thresholds.always_loaded.max_estimated_tokens, 1200);
  assert.equal(ablate.tier_thresholds.always_loaded.max_bytes, 4800);
  assert.equal(ablate.tier_thresholds.always_loaded.max_line_length, 300);

  const armBTokens = ablate.arms.arm_b_router_plus_t0.estimated_tokens;
  assert.ok(
    armBTokens <= 750,
    `Expected arm_b_router_plus_t0.estimated_tokens <= 750, got ${armBTokens}`,
  );

  const rulesText = fs.readFileSync(path.join(REPO_ROOT, 'rules', 'stackpowers.md'), 'utf8');
  const bootstrapText = buildBootstrapText(REPO_ROOT);
  const fullAlwaysOnTokens = Math.ceil(
    (Buffer.byteLength(bootstrapText, 'utf8') + Buffer.byteLength(rulesText, 'utf8')) / 4,
  );
  assert.ok(
    fullAlwaysOnTokens <= 750,
    `Expected buildBootstrapText() + rules/stackpowers.md <= 750 tokens, got ${fullAlwaysOnTokens}`,
  );

  // Semantic invariants stay intact in always-on context
  const combined = `${rulesText}\n${bootstrapText}`;
  for (const token of [
    'STACKPOWERS_CLI=',
    '<EXTREMELY_IMPORTANT>',
    '<SUBAGENT-STOP>',
    'using-stackpowers',
    'E05',
    'E06',
    'E07',
    'E13',
    'E15',
    'E29',
    '"unavailable"',
    'attack-the-premise',
    'direct',
    'verified',
    'engineered',
    'orchestrated',
    'product-engineering',
  ]) {
    assert.ok(combined.includes(token), `Always-on context missing invariant: ${token}`);
  }
});

test('v2.0.0 highlights 7 Tier-1 Core commands in using-stackpowers and wires 100% of CLI commands with 0 orphans', () => {
  const { topGroups, entries } = parseUsageCommands(usageText());
  assert.ok(topGroups.length > 0, 'Expected CLI command groups from usageText()');
  assert.ok(
    topGroups.length <= 28,
    `Expected CLI top-level command group count <= 28, got ${topGroups.length}`,
  );

  const routerText = fs.readFileSync(
    path.join(REPO_ROOT, 'skills', 'using-stackpowers', 'SKILL.md'),
    'utf8',
  );
  for (const tier1 of ['contract', 'verify', 'gate', 'scope', 'garden', 'plan', 'trace']) {
    assert.match(
      routerText,
      new RegExp(`\\bsp\\s+${tier1}\\b`),
      `using-stackpowers/SKILL.md must highlight Tier-1 Core command "sp ${tier1}"`,
    );
  }

  const skillsDir = path.join(REPO_ROOT, 'skills');
  const skillNames = fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  assert.equal(skillNames.length, 9, `Expected 9 skills, found ${skillNames.length}`);

  const allSkillsText = skillNames
    .map((name) => fs.readFileSync(path.join(skillsDir, name, 'SKILL.md'), 'utf8'))
    .join('\n');

  const orphanGroups = topGroups.filter(
    (cmd) => !new RegExp(`\\bsp\\s+${cmd}\\b`).test(allSkillsText),
  );
  assert.deepEqual(orphanGroups, [], `Orphan top-level CLI commands: ${orphanGroups.join(', ')}`);

  const orphanEntries = entries.filter(
    (entry) => !new RegExp(`\\bsp\\s+${entry.replace(/ /g, '\\s+')}\\b`).test(allSkillsText),
  );
  assert.deepEqual(
    orphanEntries,
    [],
    `Orphan CLI command/subcommand entries: ${orphanEntries.join(', ')}`,
  );
});

test('v2.0.0 execute-work/SKILL.md documents turnkey worktree preflight steps', () => {
  const executeSkill = fs.readFileSync(
    path.join(REPO_ROOT, 'skills', 'execute-work', 'SKILL.md'),
    'utf8',
  );
  assert.match(executeSkill, /Worktree Preflight/i);
  assert.match(executeSkill, /\.gitignore/);
  assert.match(executeSkill, /submodule/i);
  assert.match(executeSkill, /install.*dependenc|dependenc.*install/i);
  assert.match(executeSkill, /baseline test/i);
});
}
