import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectSpCliCommand } from '../hooks/lib/shell/sp-cli.mjs';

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
