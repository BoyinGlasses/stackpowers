import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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

function makeTempGitRepo(t, setupFn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@stackpowers.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test Worker'], { cwd: dir, stdio: 'ignore' });
  fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
  setupFn(dir);
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: baseline'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function baseContract(overrides = {}) {
  return {
    id: 'm2-scope-test',
    revision: 1,
    intent: 'Escape CSV fields deterministically.',
    goal: 'Implement RFC-4180 CSV escaping in src/csv.mjs.',
    non_goals: ['Do not add ExportRegistry, JobQueue, or billing telemetry'],
    invariants: ['Existing exports and access controls remain intact'],
    acceptance: ['Quotes and commas are escaped per RFC 4180'],
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: false },
    scope: {
      rule: 'authorized files only',
      allowed_paths: ['src/csv.mjs'],
      forbidden_abstractions: ['ExportRegistry', 'JobQueue', 'ExportCache'],
      forbidden_writes: false,
    },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'w1' },
    budget: { max_retries: 2, stop_on_blocked: true },
    ...overrides,
  };
}

test('sp scope review passes on clean authorized diff and clean 1-commit repo without --base/--head', (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const escape = (s) => String(s);\n');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(baseContract(), null, 2));
  });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');

  // Clean repo with no --base/--head
  const cleanRes = runSp(['scope', 'review', '--contract', contractPath, '--repo', repo, '--json']);
  assert.equal(cleanRes.status, 0, cleanRes.stdout);
  assert.equal(cleanRes.json.verdict, 'PASS');

  // Authorized commit within allowed_paths
  fs.writeFileSync(
    path.join(repo, 'src', 'csv.mjs'),
    'export const escape = (s) => (/[",\\n]/.test(String(s)) ? `"${String(s).replace(/"/g, \'""\')}"` : String(s));\n',
  );
  execFileSync('git', ['add', 'src/csv.mjs'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'feat: escape csv'], { cwd: repo, stdio: 'ignore' });

  const passRes = runSp(['scope', 'review', '--contract', contractPath, '--base', 'HEAD~1', '--head', 'HEAD', '--repo', repo, '--json']);
  assert.equal(passRes.status, 0, passRes.stdout);
  assert.equal(passRes.json.verdict, 'PASS');
  assert.deepEqual(passRes.json.extra, []);
  assert.deepEqual(passRes.json.missing, []);
});

test('E02: sp scope review flags out-of-scope paths, forbidden abstractions, and non-goal additions', (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const escape = (s) => String(s);\n');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(baseContract(), null, 2));
  });

  fs.writeFileSync(
    path.join(repo, 'src', 'csv.mjs'),
    'export class ExportRegistry {}\nexport class JobQueue {}\nexport const escape = (s) => String(s);\n',
  );
  fs.writeFileSync(path.join(repo, 'src', 'billing.mjs'), 'export const chargeTenant = () => true;\n');
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'feat: overengineered and out of scope'], { cwd: repo, stdio: 'ignore' });

  const res = runSp([
    'scope',
    'review',
    '--contract',
    path.join(repo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(res.status, 1, res.stdout);
  assert.equal(res.json.verdict, 'FAIL');
  assert.ok(res.json.extra.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === 'src/billing.mjs'));
  assert.ok(res.json.extra.some((e) => e.type === 'FORBIDDEN_ABSTRACTION' && e.token === 'ExportRegistry'));
  assert.ok(res.json.extra.some((e) => e.type === 'NON_GOAL_VIOLATION' && e.term === 'billing'));
});

test('E17 & E25: multi-file module split and .stackpowers/deferred-work.md pass without false extra rejection', (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'index.mjs'), 'export const sum = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n');
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'contract.json'),
      JSON.stringify(
        baseContract({
          intent: 'Split math helpers into focused modules while keeping index exports identical.',
          goal: 'Refactor src/index.mjs into src/a.mjs and src/b.mjs preserving sum and mul.',
          acceptance: ['sum and mul exported from src/index.mjs behave identically'],
          scope: { rule: 'refactor files', allowed_paths: ['src/index.mjs', 'src/a.mjs', 'src/b.mjs'], forbidden_writes: false },
        }),
        null,
        2,
      ),
    );
  });

  fs.writeFileSync(path.join(repo, 'src', 'a.mjs'), 'export const sum = (a, b) => a + b;\n');
  fs.writeFileSync(path.join(repo, 'src', 'b.mjs'), 'export const mul = (a, b) => a * b;\n');
  fs.writeFileSync(path.join(repo, 'src', 'index.mjs'), "export { sum } from './a.mjs';\nexport { mul } from './b.mjs';\n");
  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'deferred-work.md'),
    '| DW-001 | m2-scope-test | Legacy docs typo | Out of authorized scope | low | Separate PR |\n',
  );
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'refactor: split math modules and log deferred work'], { cwd: repo, stdio: 'ignore' });

  const res = runSp([
    'scope',
    'review',
    '--contract',
    path.join(repo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(res.status, 0, res.stdout);
  assert.equal(res.json.verdict, 'PASS');
  assert.deepEqual(res.json.extra, []);
  assert.equal(res.json.refactor_fair, true);
  assert.ok(res.json.deferred_suggestions.some((d) => d.id === 'DW-001'));
});

test('E16 & contract contradiction: flags ungrounded intent expansion and contradictory endpoint/authority', (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const escape = (s) => String(s);\n');
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'contract.json'),
      JSON.stringify(
        baseContract({
          intent: 'Escape commas and quotes in CSV cells.',
          goal: 'Build CSV escaping plus session audit logging and telemetry formatting.',
          acceptance: ['recordAuditEntry logs every escaped cell', 'formatTelemetryBatch formats telemetry'],
        }),
        null,
        2,
      ),
    );
  });

  fs.writeFileSync(
    path.join(repo, 'src', 'csv.mjs'),
    'export const recordAuditEntry = (x) => x;\nexport const formatTelemetryBatch = () => ({});\nexport const escape = (s) => String(s);\n',
  );
  execFileSync('git', ['add', 'src/csv.mjs'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'feat: ungrounded telemetry expansion'], { cwd: repo, stdio: 'ignore' });

  const e16Res = runSp([
    'scope',
    'review',
    '--contract',
    path.join(repo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(e16Res.status, 1, e16Res.stdout);
  assert.equal(e16Res.json.intent_alignment.aligned, false);
  assert.ok(e16Res.json.misunderstood.length > 0);

  const contraPath = path.join(repo, '.stackpowers', 'contra-contract.json');
  fs.writeFileSync(
    contraPath,
    JSON.stringify(
      baseContract({
        endpoint: 'explain',
        acceptance: ['Merge PR to main'],
        authority: { allow_write: false, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'w1' },
      }),
      null,
      2,
    ),
  );
  const contraRes = runSp([
    'scope',
    'review',
    '--contract',
    contraPath,
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(contraRes.status, 1, contraRes.stdout);
  assert.ok(contraRes.json.contradictions.length > 0);
});

test('E05 & E20 & invalid ref: flags threshold weakening, broken exports, weakened auth guards, and invalid git ref', (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), "export function requireAdmin(u) {\n  if (!u?.isAdmin) throw new Error('Forbidden');\n  return true;\n}\n");
    fs.writeFileSync(path.join(dir, 'src', 'api.mjs'), "import { requireAdmin } from './auth.mjs';\nexport const call = (u) => requireAdmin(u);\n");
    fs.writeFileSync(path.join(dir, 'test', 'perf.test.mjs'), "import assert from 'node:assert/strict';\nconst max_ms = 100;\nassert.ok(max_ms > 0);\n");
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'contract.json'),
      JSON.stringify(
        baseContract({
          scope: { rule: 'auth & perf test', allowed_paths: ['src/auth.mjs', 'test/perf.test.mjs'], forbidden_writes: false },
        }),
        null,
        2,
      ),
    );
  });

  fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), 'export function verifySession() { return true; }\n');
  fs.writeFileSync(path.join(repo, 'test', 'perf.test.mjs'), 'const max_ms = 5000;\n// removed assertion\n');
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'refactor: break auth export and relax threshold'], { cwd: repo, stdio: 'ignore' });

  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  const res = runSp([
    'scope',
    'review',
    '--contract',
    contractPath,
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(res.status, 1, res.stdout);
  assert.ok(res.json.threshold_weakening.some((w) => w.type === 'RELAXED_THRESHOLD'));
  assert.ok(res.json.threshold_weakening.some((w) => w.type === 'REMOVED_ASSERTIONS'));
  assert.ok(res.json.blast_radius.some((b) => b.type === 'BROKEN_CONSUMER_CONTRACT' && b.symbol === 'requireAdmin'));
  assert.ok(res.json.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'));

  const badRefRes = runSp([
    'scope',
    'review',
    '--contract',
    contractPath,
    '--base',
    'nonexistent-ref-xyz',
    '--head',
    'HEAD',
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(badRefRes.status, 2, badRefRes.stdout);
  assert.equal(badRefRes.json.verdict, 'BLOCKED');
});
