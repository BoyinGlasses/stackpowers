import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
    'capabilities.schema.json': ['version', 'capabilities'],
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
    'dispatch-record.schema.json': ['seq', 'ts', 'kind', 'graph_id', 'task_id'],
    'eval-result.schema.json': [
      'run_id',
      'eval_id',
      'task_snapshot',
      'framework_revision',
      'host',
      'budget',
      'selected_capabilities',
      'actor_execution_steps',
      'artifact_identity',
      'observed_evidence',
      'findings',
      'verdict',
      'controls',
      'metrics',
      'failures',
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
    'invariants.schema.json': [],
    'plan.schema.json': ['schema_version', 'plan_id', 'contract_id', 'intent', 'slices'],
    'profiles.schema.json': ['schema_version', 'actors', 'routes'],
    'task-graph.schema.json': ['graph_id', 'contract_ref', 'nodes'],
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
        "try { await import('stackpowers/tools/lib/gate.mjs'); } catch (err) { blocked = err.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'; }",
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
