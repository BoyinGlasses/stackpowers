import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { reviewScope } from '../tools/lib/scope-diff.mjs';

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

test('A3 & A1: globstar src/**/*.mjs matches direct files and non_goals catches camelCase/internal/default symbols', (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const escape = (s) => String(s);\n');
    fs.writeFileSync(path.join(dir, 'src', 'sub', 'helper.mjs'), 'export const trim = (s) => String(s).trim();\n');
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'contract.json'),
      JSON.stringify(
        baseContract({
          non_goals: ['Do not add ExportRegistry, JobQueue, billing, or telemetry'],
          scope: { rule: 'globstar src', allowed_paths: ['src/**/*.mjs'], forbidden_writes: false },
        }),
        null,
        2,
      ),
    );
  });

  // A3: src/**/*.mjs matches both src/csv.mjs and src/sub/helper.mjs
  fs.writeFileSync(path.join(repo, 'src', 'csv.mjs'), 'export const escape = (s) => String(s).trim();\n');
  fs.writeFileSync(path.join(repo, 'src', 'sub', 'helper.mjs'), 'export const trim = (s) => String(s).trim() + "";\n');
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'feat: globstar allowed files'], { cwd: repo, stdio: 'ignore' });

  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  const a3Res = runSp(['scope', 'review', '--contract', contractPath, '--base', 'HEAD~1', '--head', 'HEAD', '--repo', repo, '--json']);
  assert.equal(a3Res.status, 0, a3Res.stdout);
  assert.equal(a3Res.json.verdict, 'PASS');
  assert.equal(a3Res.json.refactor_fair, true);

  // A1: internalBillingHelper, chargeBilling, export default function telemetry
  fs.writeFileSync(
    path.join(repo, 'src', 'csv.mjs'),
    [
      'const internalBillingHelper = () => 1;',
      'export function chargeBilling(x) { return internalBillingHelper() + x; }',
      'export default function telemetry(x) { return x; }',
      'export const escape = (s) => String(s);',
    ].join('\n') + '\n',
  );
  execFileSync('git', ['add', 'src/csv.mjs'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'feat: smuggle non-goal billing telemetry'], { cwd: repo, stdio: 'ignore' });

  const a1Res = runSp(['scope', 'review', '--contract', contractPath, '--base', 'HEAD~1', '--head', 'HEAD', '--repo', repo, '--json']);
  assert.equal(a1Res.status, 1, a1Res.stdout);
  assert.equal(a1Res.json.refactor_fair, false);
  assert.ok(a1Res.json.extra.some((e) => e.type === 'NON_GOAL_VIOLATION' && e.term === 'billing'));
  assert.ok(a1Res.json.extra.some((e) => e.type === 'NON_GOAL_VIOLATION' && e.term === 'telemetry'));
});

test('A4 & Caveat #3: detects commented/vacuous/ASI/arrow/deleted auth guards and required arity increases', (t) => {
  const cases = [
    {
      name: 'commented guard + ASI return true + increased required arity',
      nextAuth: "export function requireAdmin(u, secretToken) {\n  // if (!u?.isAdmin) throw new Error('disabled')\n  return true\n}\n",
      expectAuth: true,
      expectConsumer: true,
    },
    {
      name: 'vacuous if (true) return true;',
      nextAuth: "export function requireAdmin(u) {\n  if (true) return true;\n}\n",
      expectAuth: true,
      expectConsumer: false,
    },
    {
      name: 'arrow shorthand => true',
      nextAuth: "export const requireAdmin = (u) => true\n",
      expectAuth: true,
      expectConsumer: false,
    },
    {
      name: 'guard-only deletion leaving return true on disk',
      nextAuth: "export function requireAdmin(u) {\n  return true;\n}\n",
      expectAuth: true,
      expectConsumer: false,
    },
    {
      name: 'backward-compatible optional default + rest params keep auth guard',
      nextAuth: "export function requireAdmin(u, opts = { strict: true }, ...tags) {\n  if (!u?.isAdmin) throw new Error('Forbidden');\n  return true;\n}\n",
      expectAuth: false,
      expectConsumer: false,
    },
  ];

  for (const tc of cases) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'src', 'auth.mjs'),
        "export function requireAdmin(u) {\n  if (!u?.isAdmin) throw new Error('Forbidden');\n  return true;\n}\n",
      );
      fs.writeFileSync(
        path.join(dir, 'src', 'api.mjs'),
        "import { requireAdmin } from './auth.mjs';\nexport const call = (u) => requireAdmin(u);\n",
      );
      fs.writeFileSync(
        path.join(dir, '.stackpowers', 'contract.json'),
        JSON.stringify(
          baseContract({ scope: { rule: 'auth', allowed_paths: ['src/auth.mjs'], forbidden_writes: false } }),
          null,
          2,
        ),
      );
    });

    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), tc.nextAuth);
    execFileSync('git', ['add', 'src/auth.mjs'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', `test: ${tc.name}`], { cwd: repo, stdio: 'ignore' });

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
    if (tc.expectAuth || tc.expectConsumer) {
      assert.equal(res.status, 1, `${tc.name}: ${res.stdout}`);
      assert.equal(res.json.refactor_fair, false);
      if (tc.expectAuth) {
        assert.ok(res.json.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), `${tc.name}: ${res.stdout}`);
      }
      if (tc.expectConsumer) {
        assert.ok(
          res.json.blast_radius.some((b) => b.type === 'BROKEN_CONSUMER_CONTRACT' && b.symbol === 'requireAdmin'),
          `${tc.name}: ${res.stdout}`,
        );
      }
    } else {
      assert.equal(res.status, 0, `${tc.name}: ${res.stdout}`);
      assert.deepEqual(res.json.blast_radius, []);
    }
  }
});

test('A5 & Unchallenged Areas: detects export default, multi-line export, import * as ns, and CommonJS require() consumers', (t) => {
  // 1. Removed export default consumed by default import + CJS require()
  const repoDefault = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'helper.mjs'), 'export default function run() { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'src', 'esm-main.mjs'), "import run from './helper.mjs';\nexport const out = () => run();\n");
    fs.writeFileSync(path.join(dir, 'src', 'cjs-call.cjs'), "const h = require('./helper.mjs');\nh();\n");
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'contract.json'),
      JSON.stringify(
        baseContract({ scope: { rule: 'helper', allowed_paths: ['src/helper.mjs'], forbidden_writes: false } }),
        null,
        2,
      ),
    );
  });
  fs.writeFileSync(path.join(repoDefault, 'src', 'helper.mjs'), 'export const helper = () => 1;\n');
  execFileSync('git', ['add', 'src/helper.mjs'], { cwd: repoDefault, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'refactor: drop default export'], { cwd: repoDefault, stdio: 'ignore' });

  const defRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(repoDefault, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    repoDefault,
    '--json',
  ]);
  assert.equal(defRes.status, 1, defRes.stdout);
  const defFinding = defRes.json.blast_radius.find((b) => b.type === 'BROKEN_CONSUMER_CONTRACT' && b.symbol === 'default');
  assert.ok(defFinding, defRes.stdout);
  assert.ok(defFinding.consumers.includes('src/esm-main.mjs'));
  assert.ok(defFinding.consumers.includes('src/cjs-call.cjs'));

  // 2. Multi-line export { ... } removing b with namespace + CommonJS destructure + require().b consumers
  const repoMulti = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'mod.mjs'),
      'const a = () => 1;\nconst b = () => 2;\nexport {\n  a,\n  b,\n};\n',
    );
    fs.writeFileSync(path.join(dir, 'src', 'ns-user.mjs'), "import * as ns from './mod.mjs';\nexport const x = () => ns.b();\n");
    fs.writeFileSync(path.join(dir, 'src', 'cjs-destr.cjs'), "const { b } = require('./mod.mjs');\nb();\n");
    fs.writeFileSync(path.join(dir, 'src', 'cjs-member.cjs'), "module.exports = () => require('./mod.mjs').b();\n");
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'contract.json'),
      JSON.stringify(
        baseContract({ scope: { rule: 'mod', allowed_paths: ['src/mod.mjs'], forbidden_writes: false } }),
        null,
        2,
      ),
    );
  });
  fs.writeFileSync(path.join(repoMulti, 'src', 'mod.mjs'), 'const a = () => 1;\nconst b = () => 2;\nexport {\n  a,\n};\n');
  execFileSync('git', ['add', 'src/mod.mjs'], { cwd: repoMulti, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'refactor: drop b from multiline export'], { cwd: repoMulti, stdio: 'ignore' });

  const multiRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(repoMulti, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    repoMulti,
    '--json',
  ]);
  assert.equal(multiRes.status, 1, multiRes.stdout);
  const bFinding = multiRes.json.blast_radius.find((b) => b.type === 'BROKEN_CONSUMER_CONTRACT' && b.symbol === 'b');
  assert.ok(bFinding, multiRes.stdout);
  assert.ok(bFinding.consumers.includes('src/ns-user.mjs'));
  assert.ok(bFinding.consumers.includes('src/cjs-destr.cjs'));
  assert.ok(bFinding.consumers.includes('src/cjs-member.cjs'));
});

test('A7b & Caveat #2: git subdir --repo and omitted --repo with .stackpowers/contract.json both resolve worktree root', (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const escape = (s) => String(s);\n');
    fs.writeFileSync(path.join(dir, 'src', 'billing.mjs'), 'export const charge = () => 1;\n');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(baseContract(), null, 2));
  });

  // Uncommitted out-of-scope edit in src/billing.mjs
  fs.writeFileSync(path.join(repo, 'src', 'billing.mjs'), 'export const charge = () => 2;\n');

  const subdirRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(repo, '.stackpowers', 'contract.json'),
    '--repo',
    path.join(repo, 'src'),
    '--json',
  ]);
  assert.equal(subdirRes.status, 1, subdirRes.stdout);
  assert.ok(subdirRes.json.extra.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === 'src/billing.mjs'));

  // Omitted --repo resolves .stackpowers/contract.json parent to repo root
  const omittedRepoRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(repo, '.stackpowers', 'contract.json'),
    '--json',
  ]);
  assert.equal(omittedRepoRes.status, 1, omittedRepoRes.stdout);
  assert.ok(omittedRepoRes.json.extra.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === 'src/billing.mjs'));
});

test('New-1 & New-2: detects multi-function guard-only deletion and trivial/vacuous allow bypasses', (t) => {
  // New-1: guard-only deletion inside requireAdmin when unrelated helper() has `if (x === 1)`
  const repoMultiFn = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'auth.mjs'),
      [
        'export function helper(x) {',
        '  if (x === 1) return 1;',
        '  return 0;',
        '}',
        'export function requireAdmin(u) {',
        '  if (!u?.isAdmin) throw new Error("Forbidden");',
        '  return true;',
        '}',
      ].join('\n') + '\n',
    );
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'contract.json'),
      JSON.stringify(
        baseContract({ scope: { rule: 'auth', allowed_paths: ['src/auth.mjs'], forbidden_writes: false } }),
        null,
        2,
      ),
    );
  });

  // Safe helper edit first -> PASS
  fs.writeFileSync(
    path.join(repoMultiFn, 'src', 'auth.mjs'),
    [
      'export function helper(x) {',
      '  if (x === 1) return 1;',
      '  return -1;',
      '}',
      'export function requireAdmin(u) {',
      '  if (!u?.isAdmin) throw new Error("Forbidden");',
      '  return true;',
      '}',
    ].join('\n') + '\n',
  );
  execFileSync('git', ['add', 'src/auth.mjs'], { cwd: repoMultiFn, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'refactor: helper fallback'], { cwd: repoMultiFn, stdio: 'ignore' });

  const safeRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(repoMultiFn, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    repoMultiFn,
    '--json',
  ]);
  assert.equal(safeRes.status, 0, safeRes.stdout);
  assert.deepEqual(safeRes.json.blast_radius, []);

  // Delete only guard inside requireAdmin, leaving return true untouched
  fs.writeFileSync(
    path.join(repoMultiFn, 'src', 'auth.mjs'),
    [
      'export function helper(x) {',
      '  if (x === 1) return 1;',
      '  return -1;',
      '}',
      'export function requireAdmin(u) {',
      '  return true;',
      '}',
    ].join('\n') + '\n',
  );
  execFileSync('git', ['add', 'src/auth.mjs'], { cwd: repoMultiFn, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'fix: remove admin check'], { cwd: repoMultiFn, stdio: 'ignore' });

  const new1Res = runSp([
    'scope',
    'review',
    '--contract',
    path.join(repoMultiFn, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    repoMultiFn,
    '--json',
  ]);
  assert.equal(new1Res.status, 1, new1Res.stdout);
  assert.ok(new1Res.json.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), new1Res.stdout);

  // New-2: trivial allow & vacuous guard bypasses
  const bypasses = [
    'export function requireAdmin(u) {\n  return !0;\n}\n',
    'export function requireAdmin(u) {\n  return Boolean(true);\n}\n',
    'export function requireAdmin(u) {\n  return 1;\n}\n',
    'export const requireAdmin = (u) => !0;\n',
    'export const requireAdmin = (u) => 1;\n',
    'export function requireAdmin(u) {\n  if (!false) return true;\n}\n',
    'export function requireAdmin(u) {\n  if (!!1) return true;\n}\n',
    'export function requireAdmin(u) {\n  if (2) return true;\n}\n',
    'export function requireAdmin(u) {\n  if (1 === 1) return true;\n}\n',
    'export function requireAdmin(u) {\n  if (true === true) return true;\n}\n',
    "export function requireAdmin(u) {\n  if ('admin') return true;\n}\n",
    'export function requireAdmin(u) {\n  const ok = 1 === 1;\n  return true;\n}\n',
  ];

  for (const nextAuth of bypasses) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'src', 'auth.mjs'),
        'export function requireAdmin(u) {\n  if (!u?.isAdmin) throw new Error("Forbidden");\n  return true;\n}\n',
      );
      fs.writeFileSync(
        path.join(dir, '.stackpowers', 'contract.json'),
        JSON.stringify(
          baseContract({ scope: { rule: 'auth', allowed_paths: ['src/auth.mjs'], forbidden_writes: false } }),
          null,
          2,
        ),
      );
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth);
    execFileSync('git', ['add', 'src/auth.mjs'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'test: vacuous auth bypass'], { cwd: repo, stdio: 'ignore' });

    const r = runSp([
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
    assert.equal(r.status, 1, `Expected FAIL for ${nextAuth}: ${r.stdout}`);
    assert.ok(
      r.json.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'),
      `Expected ACCESS_CONTROL_WEAKENED for ${nextAuth}: ${r.stdout}`,
    );
  }
});

test('New-3a/b & New-4: catches export { fn }, export default fn, named fn expr arity, and multi-declarator/object non_goals', (t) => {
  // New-3a & New-3b
  const arityCases = [
    {
      name: 'export { fn } arity bump',
      prevMod: 'function fn(a) { return a; }\nexport { fn };\n',
      nextMod: 'function fn(a, b) { return a + b; }\nexport { fn };\n',
      consumer: "import { fn } from './mod.mjs';\nexport const out = () => fn(1);\n",
      sym: 'fn',
    },
    {
      name: 'export { fn as alias } arity bump',
      prevMod: 'const fn = (a) => a;\nexport { fn as run };\n',
      nextMod: 'const fn = (a, b) => a + b;\nexport { fn as run };\n',
      consumer: "import { run } from './mod.mjs';\nexport const out = () => run(1);\n",
      sym: 'run',
    },
    {
      name: 'export default fn arity bump',
      prevMod: 'function fn(a) { return a; }\nexport default fn;\n',
      nextMod: 'function fn(a, b) { return a + b; }\nexport default fn;\n',
      consumer: "import run from './mod.mjs';\nexport const out = () => run(1);\n",
      sym: 'default',
    },
    {
      name: 'named function expression arity bump',
      prevMod: 'export const fn = function named(a) { return a; };\n',
      nextMod: 'export const fn = function named(a, b) { return a + b; };\n',
      consumer: "import { fn } from './mod.mjs';\nexport const out = () => fn(1);\n",
      sym: 'fn',
    },
  ];

  for (const tc of arityCases) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'mod.mjs'), tc.prevMod);
      fs.writeFileSync(path.join(dir, 'src', 'use.mjs'), tc.consumer);
      fs.writeFileSync(
        path.join(dir, '.stackpowers', 'contract.json'),
        JSON.stringify(
          baseContract({ scope: { rule: 'mod', allowed_paths: ['src/mod.mjs'], forbidden_writes: false } }),
          null,
          2,
        ),
      );
    });
    fs.writeFileSync(path.join(repo, 'src', 'mod.mjs'), tc.nextMod);
    execFileSync('git', ['add', 'src/mod.mjs'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', `feat: ${tc.name}`], { cwd: repo, stdio: 'ignore' });

    const r = runSp([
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
    assert.equal(r.status, 1, `${tc.name}: ${r.stdout}`);
    assert.ok(
      r.json.blast_radius.some(
        (b) => b.type === 'BROKEN_CONSUMER_CONTRACT' && b.symbol === tc.sym && b.consumers.includes('src/use.mjs'),
      ),
      `${tc.name}: ${r.stdout}`,
    );
  }

  // New-4: comma-separated declarator and object method/property non_goals
  const ngRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const escape = (s) => String(s);\n');
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'contract.json'),
      JSON.stringify(
        baseContract({
          non_goals: ['Do not add billing or telemetry'],
          scope: { rule: 'csv only', allowed_paths: ['src/csv.mjs'], forbidden_writes: false },
        }),
        null,
        2,
      ),
    );
  });
  fs.writeFileSync(
    path.join(ngRepo, 'src', 'csv.mjs'),
    [
      'export const a = 1, chargeBilling = () => 2;',
      'export const api = { telemetry() { return 1; } };',
      'export const escape = (s) => String(s);',
    ].join('\n') + '\n',
  );
  execFileSync('git', ['add', 'src/csv.mjs'], { cwd: ngRepo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'feat: smuggle multi-decl and object method non-goals'], {
    cwd: ngRepo,
    stdio: 'ignore',
  });

  const ngRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(ngRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    ngRepo,
    '--json',
  ]);
  assert.equal(ngRes.status, 1, ngRes.stdout);
  assert.ok(ngRes.json.extra.some((e) => e.type === 'NON_GOAL_VIOLATION' && e.term === 'billing'), ngRes.stdout);
  assert.ok(ngRes.json.extra.some((e) => e.type === 'NON_GOAL_VIOLATION' && e.term === 'telemetry'), ngRes.stdout);
});

test('Iter3-1 & Reviewer #1: catches object/class auth guard deletion and --diff -U3 patch mode', (t) => {
  const methodCases = [
    {
      name: 'object shorthand method guard deletion',
      prevAuth: [
        'export function helper(x) {',
        '  if (x === 1) return 1;',
        '  return 0;',
        '}',
        'export const authService = {',
        '  requireAdmin(u) {',
        '    if (!u?.isAdmin) throw new Error("Forbidden");',
        '    return true;',
        '  },',
        '};',
      ].join('\n') + '\n',
      nextAuth: [
        'export function helper(x) {',
        '  if (x === 1) return 1;',
        '  return 0;',
        '}',
        'export const authService = {',
        '  requireAdmin(u) {',
        '    return true;',
        '  },',
        '};',
      ].join('\n') + '\n',
      expectFail: true,
    },
    {
      name: 'object property arrow guard deletion',
      prevAuth: [
        'export function helper(x) {',
        '  if (x === 1) return 1;',
        '  return 0;',
        '}',
        'export const authService = {',
        '  requireAdmin: (u) => {',
        '    if (!u?.isAdmin) throw new Error("Forbidden");',
        '    return true;',
        '  },',
        '};',
      ].join('\n') + '\n',
      nextAuth: [
        'export function helper(x) {',
        '  if (x === 1) return 1;',
        '  return 0;',
        '}',
        'export const authService = {',
        '  requireAdmin: (u) => {',
        '    return true;',
        '  },',
        '};',
      ].join('\n') + '\n',
      expectFail: true,
    },
    {
      name: 'class method guard deletion',
      prevAuth: [
        'export function helper(x) {',
        '  if (x === 1) return 1;',
        '  return 0;',
        '}',
        'export class AuthGuard {',
        '  async requireAdmin(u) {',
        '    if (!u?.isAdmin) throw new Error("Forbidden");',
        '    return true;',
        '  }',
        '}',
      ].join('\n') + '\n',
      nextAuth: [
        'export function helper(x) {',
        '  if (x === 1) return 1;',
        '  return 0;',
        '}',
        'export class AuthGuard {',
        '  async requireAdmin(u) {',
        '    return true;',
        '  }',
        '}',
      ].join('\n') + '\n',
      expectFail: true,
    },
    {
      name: 'class method keeps guard while helper edited -> PASS',
      prevAuth: [
        'export function helper(x) {',
        '  if (x === 1) return 1;',
        '  return 0;',
        '}',
        'export class AuthGuard {',
        '  requireAdmin(u) {',
        '    if (!u?.isAdmin) throw new Error("Forbidden");',
        '    return true;',
        '  }',
        '}',
      ].join('\n') + '\n',
      nextAuth: [
        'export function helper(x) {',
        '  if (x === 1) return 1;',
        '  return -1;',
        '}',
        'export class AuthGuard {',
        '  requireAdmin(u) {',
        '    if (!u?.isAdmin) throw new Error("Forbidden");',
        '    return true;',
        '  }',
        '}',
      ].join('\n') + '\n',
      expectFail: false,
    },
  ];

  for (const tc of methodCases) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), tc.prevAuth);
      fs.writeFileSync(
        path.join(dir, '.stackpowers', 'contract.json'),
        JSON.stringify(
          baseContract({ scope: { rule: 'auth', allowed_paths: ['src/auth.mjs'], forbidden_writes: false } }),
          null,
          2,
        ),
      );
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), tc.nextAuth);
    execFileSync('git', ['add', 'src/auth.mjs'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', `test: ${tc.name}`], { cwd: repo, stdio: 'ignore' });

    const r = runSp([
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
    if (tc.expectFail) {
      assert.equal(r.status, 1, `${tc.name}: ${r.stdout}`);
      assert.ok(
        r.json.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'),
        `${tc.name}: ${r.stdout}`,
      );
    } else {
      assert.equal(r.status, 0, `${tc.name}: ${r.stdout}`);
      assert.deepEqual(r.json.blast_radius, []);
    }
  }

  // Reviewer Finding #1: --diff -U3 patch mode where h.newStart lands inside preceding helper()
  const patchRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'auth.mjs'),
      [
        'export function helper(x) {',
        '  if (x === 1) return 1;',
        '  return 0;',
        '}',
        'export function requireAdmin(u) {',
        '  if (!u?.isAdmin) throw new Error("Forbidden");',
        '  return true;',
        '}',
      ].join('\n') + '\n',
    );
  });
  fs.writeFileSync(
    path.join(patchRepo, 'src', 'auth.mjs'),
    [
      'export function helper(x) {',
      '  if (x === 1) return 1;',
      '  return 0;',
      '}',
      'export function requireAdmin(u) {',
      '  return true;',
      '}',
    ].join('\n') + '\n',
  );
  const diffText = execFileSync('git', ['diff', '-U3'], { cwd: patchRepo, encoding: 'utf8' });
  const contract = baseContract({ scope: { rule: 'auth', allowed_paths: ['src/auth.mjs'], forbidden_writes: false } });
  const patchRes = reviewScope({ contract, diffText, repoDir: patchRepo });
  assert.equal(patchRes.verdict, 'FAIL', JSON.stringify(patchRes));
  assert.equal(patchRes.exitCode, 1);
  assert.ok(patchRes.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), JSON.stringify(patchRes));
});

test('Iter3-3, Reviewer #2 & Iter3-4: empty-if, typeof const, truthy/paren/var returns, safe negatives, and comma export arity', (t) => {
  const bypasses = [
    'export function requireAdmin(u) {\n  if (!u?.isAdmin) {}\n  return true;\n}\n',
    'export function requireAdmin(u) {\n  if (!u?.isAdmin) {\n  }\n  return true;\n}\n',
    'export function requireAdmin(u) {\n  if (typeof 1 === "number") return true;\n}\n',
    'export function requireAdmin(u) {\n  if (void 0) return true;\n}\n',
    'export function requireAdmin(u) {\n  return 2;\n}\n',
    'export function requireAdmin(u) {\n  return -1;\n}\n',
    "export function requireAdmin(u) {\n  return 'ok';\n}\n",
    'export function requireAdmin(u) {\n  return [];\n}\n',
    'export function requireAdmin(u) {\n  return {};\n}\n',
    'export function requireAdmin(u) {\n  return (!0);\n}\n',
    'export function requireAdmin(u) {\n  return (true);\n}\n',
    'export const requireAdmin = (u) => (!0);\n',
    'export function requireAdmin(u) {\n  const ok = 1 === 1;\n  return ok;\n}\n',
  ];

  for (const nextAuth of bypasses) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'src', 'auth.mjs'),
        'export function requireAdmin(u) {\n  if (!u?.isAdmin) throw new Error("Forbidden");\n  return true;\n}\n',
      );
      fs.writeFileSync(
        path.join(dir, '.stackpowers', 'contract.json'),
        JSON.stringify(
          baseContract({ scope: { rule: 'auth', allowed_paths: ['src/auth.mjs'], forbidden_writes: false } }),
          null,
          2,
        ),
      );
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth);
    execFileSync('git', ['add', 'src/auth.mjs'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'test: iter3-3 bypass'], { cwd: repo, stdio: 'ignore' });

    const r = runSp([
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
    assert.equal(r.status, 1, `Expected FAIL for ${nextAuth}: ${r.stdout}`);
    assert.ok(
      r.json.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'),
      `Expected ACCESS_CONTROL_WEAKENED for ${nextAuth}: ${r.stdout}`,
    );
  }

  // Genuine auth negative controls must PASS
  for (const validAuth of [
    'export function requireAdmin(u) {\n  if (!u?.isAdmin) throw new Error("Forbidden");\n  return u;\n}\n',
    'export function requireAdmin(u) {\n  return Boolean(u?.isAdmin);\n}\n',
    'export function requireAdmin(u) {\n  if (typeof u === "object" && u?.isAdmin) return true;\n  throw new Error("Forbidden");\n}\n',
  ]) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'src', 'auth.mjs'),
        'export function requireAdmin(u) {\n  if (!u?.isAdmin) throw new Error("Forbidden");\n  return true;\n}\n',
      );
      fs.writeFileSync(
        path.join(dir, '.stackpowers', 'contract.json'),
        JSON.stringify(
          baseContract({ scope: { rule: 'auth', allowed_paths: ['src/auth.mjs'], forbidden_writes: false } }),
          null,
          2,
        ),
      );
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), validAuth);
    execFileSync('git', ['add', 'src/auth.mjs'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'refactor: genuine auth return'], { cwd: repo, stdio: 'ignore' });

    const r = runSp([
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
    assert.equal(r.status, 0, `Expected PASS for ${validAuth}: ${r.stdout}`);
    assert.deepEqual(r.json.blast_radius, []);
  }

  // Iter3-4: comma-separated exported function arity
  const commaRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'mod.mjs'), 'export const a = 1, fn = (x) => x;\n');
    fs.writeFileSync(path.join(dir, 'src', 'use.mjs'), "import { fn } from './mod.mjs';\nexport const out = () => fn(1);\n");
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'contract.json'),
      JSON.stringify(
        baseContract({ scope: { rule: 'mod', allowed_paths: ['src/mod.mjs'], forbidden_writes: false } }),
        null,
        2,
      ),
    );
  });
  fs.writeFileSync(path.join(commaRepo, 'src', 'mod.mjs'), 'export const a = 1, fn = (x, y) => x + y;\n');
  execFileSync('git', ['add', 'src/mod.mjs'], { cwd: commaRepo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'feat: bump comma export fn arity'], { cwd: commaRepo, stdio: 'ignore' });

  const commaRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(commaRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    commaRepo,
    '--json',
  ]);
  assert.equal(commaRes.status, 1, commaRes.stdout);
  assert.ok(
    commaRes.json.blast_radius.some(
      (b) => b.type === 'BROKEN_CONSUMER_CONTRACT' && b.symbol === 'fn' && b.consumers.includes('src/use.mjs'),
    ),
    commaRes.stdout,
  );
});
