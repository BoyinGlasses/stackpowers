import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
