import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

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
