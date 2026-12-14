import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  REPO_ROOT,
  runSp,
  runCmd,
  makeTempDir,
  removeTempDir,
  makeTempGitRepo,
  seedGateVerifier,
  gitHeadSha,
  copyRepoSubset,
  readJson,
  writeJson,
  loadSchema,
  assertValidSchema,
  buildContractFixture,
} from './_helpers.mjs';

function assertSpExecuted(res, label = 'sp') {
  assert.equal(res.error, null, `${label}: spawn error: ${res.error?.message}`);
  assert.doesNotMatch(
    res.stderr,
    /ERR_MODULE_NOT_FOUND|Cannot find module|ENOENT/i,
    `${label}: bin/sp.mjs did not execute cleanly (stderr: ${res.stderr})`
  );
  assert.doesNotMatch(
    res.stderr,
    /(?:SyntaxError|ReferenceError|TypeError|RangeError):|at\s+.*:\d+:\d+/,
    `${label}: bin/sp.mjs crashed with unhandled JS runtime error (stderr: ${res.stderr})`
  );
}

function assertCapabilitiesRegistered(ids, { requireRoutes = false } = {}) {
  const capSchema = loadSchema('capabilities');
  const itemSchema = capSchema.properties.capabilities.items;
  const registry = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
  assertValidSchema(registry, capSchema, 'registry/capabilities.json');

  for (const id of ids) {
    const entry = registry.capabilities.find((c) => c.id === id);
    assert.ok(entry, `Missing capability "${id}" in registry/capabilities.json`);
    assertValidSchema(entry, itemSchema, id);
    if (requireRoutes) {
      assert.ok(Array.isArray(entry.routes) && entry.routes.length > 0, `Capability "${id}" requires non-empty routes[]`);
    }
    const targetPath = path.join(REPO_ROOT, entry.path);
    assert.equal(fs.existsSync(targetPath), true, `Capability "${id}" target path does not exist on disk: ${entry.path}`);
  }
}

describe('Tier 1 — F05: Design & Planning Capabilities', () => {
  it('T1-F05-01 validates buildContractFixture() and mini-app-csv contract.json against contract schema', () => {
    const contractSchema = loadSchema('contract');
    const fixtureContract = buildContractFixture();
    const csvContract = readJson(path.join(REPO_ROOT, 'fixtures', 'mini-app-csv', 'contract.json'));

    assertValidSchema(fixtureContract, contractSchema, 'buildContractFixture()');
    assertValidSchema(csvContract, contractSchema, 'fixtures/mini-app-csv/contract.json');

    for (const [label, doc] of [
      ['buildContractFixture()', fixtureContract],
      ['mini-app-csv/contract.json', csvContract],
    ]) {
      for (const key of contractSchema.required) {
        assert.ok(Object.prototype.hasOwnProperty.call(doc, key), `${label} missing required key "${key}"`);
      }
      assert.ok(Number.isInteger(doc.revision) && doc.revision >= 1, `${label}: revision must be >= 1`);
      assert.ok(Array.isArray(doc.acceptance) && doc.acceptance.length >= 1, `${label}: acceptance must be non-empty`);
    }
  });

  it('T1-F05-02 verifies brainstorming, architecture, prototype, and arena capabilities in registry and on disk', () => {
    assertCapabilitiesRegistered(['brainstorming', 'architecture', 'prototype', 'arena']);
  });

  it('T1-F05-03 verifies decompose, replan, traceability, and convergence capabilities with routes and disk paths', () => {
    assertCapabilitiesRegistered(['decompose', 'replan', 'traceability', 'convergence'], { requireRoutes: true });
  });

  it('T1-F05-04 verifies requirement-validation, intent-alignment, and consistency-and-drift-analysis capabilities', () => {
    assertCapabilitiesRegistered([
      'requirement-validation',
      'intent-alignment',
      'consistency-and-drift-analysis',
    ]);
  });

  it('T1-F05-05 validates templates/contract.json against schema and required keys in templates/contract.yaml', () => {
    const contractSchema = loadSchema('contract');
    const jsonTemplate = readJson(path.join(REPO_ROOT, 'templates', 'contract.json'));
    assertValidSchema(jsonTemplate, contractSchema, 'templates/contract.json');

    const yamlTemplate = fs.readFileSync(path.join(REPO_ROOT, 'templates', 'contract.yaml'), 'utf8');
    for (const key of contractSchema.required) {
      assert.match(
        yamlTemplate,
        new RegExp(`^${key}:(?:[ \\t]+\\S|[ \\t]*\\r?\\n[ \\t]+(?:-\\s+\\S|[A-Za-z0-9_.-]+:[ \\t]+\\S))`, 'm'),
        `templates/contract.yaml missing non-empty value or list item for required key "${key}:"`
      );
    }
  });
});

describe('Tier 1 — F06: Verification Capabilities', () => {
  it('T1-F06-01 creates schema-valid Evidence Receipt bound to temp repo git HEAD SHA', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS 200 OK\n', 'utf8');
      },
      { t }
    );
    const head = gitHeadSha(tmpRepo);
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');

    const res = runSp([
      'evidence',
      'create',
      '--contract-id',
      'task-f06-01',
      '--contract-revision',
      '1',
      '--verifier-id',
      'unit-and-cli',
      '--scenario',
      'happy-path-create',
      '--command',
      'node verify.mjs',
      '--exit-status',
      '0',
      '--expected',
      'exit 0 and verify.log written',
      '--observed',
      'exited 0 with verify.log on disk',
      '--artifacts',
      '.stackpowers/runs/r1/verify.log',
      '--verdict',
      'PASS',
      '--actor',
      'verifier-1',
      '--repo',
      tmpRepo,
      '--base-dir',
      tmpRepo,
      '--out',
      receiptPath,
      '--json',
    ]);
    assertSpExecuted(res, 'T1-F06-01');
    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}. stderr=${res.stderr} stdout=${res.stdout}`);
    assert.equal(res.json?.valid, true);
    assert.equal(fs.existsSync(receiptPath), true, 'Expected receipt file to be written at --out');
    assertValidSchema(res.json?.receipt, loadSchema('evidence-receipt'), 'created receipt');
    assert.equal(res.json?.receipt?.artifact?.identity, head);
  });

  it('T1-F06-02 validates a created PASS receipt as valid and pass_eligible', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
      },
      { t }
    );
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');

    const createRes = runSp([
      'evidence',
      'create',
      '--contract-id',
      'task-f06-02',
      '--verifier-id',
      'cli-verifier',
      '--scenario',
      'validate-pass-receipt',
      '--command',
      'node verify.mjs',
      '--exit-status',
      '0',
      '--expected',
      'PASS',
      '--observed',
      'PASS',
      '--artifacts',
      '.stackpowers/runs/r1/verify.log',
      '--verdict',
      'PASS',
      '--actor',
      'verifier-1',
      '--repo',
      tmpRepo,
      '--base-dir',
      tmpRepo,
      '--out',
      receiptPath,
      '--json',
    ]);
    assertSpExecuted(createRes, 'T1-F06-02 create');
    assert.equal(createRes.status, 0, `create failed: ${createRes.stdout}`);

    const valRes = runSp(['evidence', 'validate', '--receipt', receiptPath, '--base-dir', tmpRepo, '--json']);
    assertSpExecuted(valRes, 'T1-F06-02 validate');
    assert.equal(valRes.status, 0, `Expected exit 0, got ${valRes.status}. stdout=${valRes.stdout}`);
    assert.equal(valRes.json?.valid, true);
    assert.equal(valRes.json?.pass_eligible, true);
    assert.equal(valRes.json?.verdict, 'PASS');
    assert.deepEqual(valRes.json?.errors, []);
  });

  it('T1-F06-03 checks evidence freshness against contract, repo HEAD, and verifier script hash', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'fresh log\n', 'utf8');
        fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'verify', 'check.mjs'), 'console.log("ok");\n', 'utf8');
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({ id: 'task-f06-03', revision: 1,
            verification: { strategy: 'cli', driver: 'node verify/check.mjs', independent_required: true },
          })
        );
      },
      { t }
    );
    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const verifierPath = path.join(tmpRepo, 'verify', 'check.mjs');
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');

    const createRes = runSp([
      'evidence',
      'create',
      '--contract-id',
      'task-f06-03',
      '--contract-revision',
      '1',
      '--verifier-id',
      'check-script',
      '--verifier-path',
      verifierPath,
      '--scenario',
      'freshness-check',
      '--command',
      'node verify/check.mjs',
      '--exit-status',
      '0',
      '--expected',
      'ok',
      '--observed',
      'ok',
      '--artifacts',
      '.stackpowers/runs/r1/verify.log',
      '--verdict',
      'PASS',
      '--actor',
      'verifier-1',
      '--repo',
      tmpRepo,
      '--base-dir',
      tmpRepo,
      '--out',
      receiptPath,
      '--json',
    ]);
    assertSpExecuted(createRes, 'T1-F06-03 create');
    assert.equal(createRes.status, 0);

    const freshRes = runSp([
      'evidence',
      'check-freshness',
      '--receipt',
      receiptPath,
      '--contract',
      contractPath,
      '--repo',
      tmpRepo,
      '--verifier-path',
      verifierPath,
      '--json',
    ]);
    assertSpExecuted(freshRes, 'T1-F06-03 check-freshness');
    assert.equal(freshRes.status, 0, `Expected exit 0, got ${freshRes.status}. stdout=${freshRes.stdout}`);
    assert.equal(freshRes.json?.fresh, true);
    assert.deepEqual(freshRes.json?.mismatches, []);
  });

  it('T1-F06-04 executes sp verify run with passing driver and failing negative control, emitting PASS receipt', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'verify', 'good.mjs'),
          [
            "import assert from 'node:assert/strict';",
            "const target = process.argv[2];",
            'if (target) {',
            '  const mod = await import(new URL(target, import.meta.url).href);',
            '  assert.equal(mod.ok, true);',
            '}',
            'process.exit(0);',
            '',
          ].join('\n'),
          'utf8'
        );
        fs.writeFileSync(path.join(dir, 'verify', 'bad.mjs'), 'export const ok = false;\n', 'utf8');
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({ id: 'task-f06-04', revision: 1 })
        );
      },
      { t }
    );
    const outReceipt = path.join(tmpRepo, '.stackpowers', 'runs', 'v1', 'receipt.json');

    const res = runSp([
      'verify',
      'run',
      '--driver',
      path.join(tmpRepo, 'verify', 'good.mjs'),
      '--negative-control',
      path.join(tmpRepo, 'verify', 'bad.mjs'),
      '--contract',
      path.join(tmpRepo, '.stackpowers', 'contract.json'),
      '--repo',
      tmpRepo,
      '--out',
      outReceipt,
      '--json',
    ]);
    assertSpExecuted(res, 'T1-F06-04');
    assert.equal(res.status, 0, `Expected exit 0 from sp verify run, got ${res.status}. stdout=${res.stdout}`);
    assert.equal(res.json?.verdict, 'PASS');
    assert.equal(res.json?.negative_control_caught, true);
    assert.equal(fs.existsSync(outReceipt), true, 'Expected sp verify run to emit receipt at --out');
    const receipt = readJson(outReceipt);
    assertValidSchema(receipt, loadSchema('evidence-receipt'), 'T1-F06-04 emitted receipt');
    assert.equal(receipt.verdict, 'PASS', 'T1-F06-04 emitted receipt verdict must be PASS');
  });

  it('T1-F06-05 passes sp gate evaluate with independent PASS receipt matching contract and repo HEAD', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        seedGateVerifier(dir);
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({ id: 'task-f06-05', revision: 1, owner: 'worker-1' })
        );
      },
      { t }
    );
    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');

    const createRes = runSp([
      'evidence',
      'create',
      '--contract-id',
      'task-f06-05',
      '--contract-revision',
      '1',
      '--verifier-id',
      'gate-verifier',
      '--verifier-path',
      path.join(tmpRepo, 'verify/run-verify.mjs'),
      '--scenario',
      'gate-pass',
      '--command',
      'node verify/run-verify.mjs',
      '--exit-status',
      '0',
      '--expected',
      'PASS',
      '--observed',
      'PASS',
      '--artifacts',
      '.stackpowers/runs/r1/verify.log',
      '--verdict',
      'PASS',
      '--actor',
      'verifier-1',
      '--repo',
      tmpRepo,
      '--base-dir',
      tmpRepo,
      '--out',
      receiptPath,
      '--json',
    ]);
    assertSpExecuted(createRes, 'T1-F06-05 create');
    assert.equal(createRes.status, 0);

    const gateRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      tmpRepo,
      '--base-dir',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(gateRes, 'T1-F06-05 gate');
    assert.equal(gateRes.status, 0, `Expected exit 0, got ${gateRes.status}. stdout=${gateRes.stdout}`);
    assert.equal(gateRes.json?.verdict, 'PASS');
    assert.equal(gateRes.json?.exitCode, 0);
    assert.deepEqual(gateRes.json?.violations, []);
  });
});

describe('Tier 1 — F07: Implementation Capabilities', () => {
  it('T1-F07-01 verifies test-driven-development, systematic-debugging, root-cause-analysis, and refactoring in registry', () => {
    assertCapabilitiesRegistered([
      'test-driven-development',
      'systematic-debugging',
      'root-cause-analysis',
      'refactoring',
    ]);
  });

  it('T1-F07-02 verifies attack-the-premise, git-worktrees, and subagent-development in registry', () => {
    assertCapabilitiesRegistered(['attack-the-premise', 'git-worktrees', 'subagent-development']);
  });

  it('T1-F07-03 passes sp gate evaluate after 1 prior FAIL when fresh PASS receipt resolves it', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        seedGateVerifier(dir);
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS after 1 fail\n', 'utf8');
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({ id: 'task-f07-03', revision: 1 })
        );
        writeJson(path.join(dir, '.stackpowers', 'history.json'), [
          {
            verdict: 'FAIL',
            premise: 'p1',
            gate: 'default',
            timestamp: '2026-12-04T00:00:00Z',
          },
        ]);
      },
      { t }
    );
    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const historyPath = path.join(tmpRepo, '.stackpowers', 'history.json');
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');

    const createRes = runSp([
      'evidence',
      'create',
      '--contract-id',
      'task-f07-03',
      '--contract-revision',
      '1',
      '--verifier-id',
      'csv-check',
      '--verifier-path',
      path.join(tmpRepo, 'verify/run-verify.mjs'),
      '--scenario',
      'single-fail-then-pass',
      '--command',
      'node verify/run-verify.mjs',
      '--exit-status',
      '0',
      '--expected',
      'PASS',
      '--observed',
      'PASS',
      '--artifacts',
      '.stackpowers/runs/r1/verify.log',
      '--verdict',
      'PASS',
      '--actor',
      'verifier-1',
      '--repo',
      tmpRepo,
      '--base-dir',
      tmpRepo,
      '--out',
      receiptPath,
      '--json',
    ]);
    assertSpExecuted(createRes, 'T1-F07-03 create');
    assert.equal(createRes.status, 0);

    const gateRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      tmpRepo,
      '--history',
      historyPath,
      '--base-dir',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(gateRes, 'T1-F07-03 gate');
    assert.equal(gateRes.status, 0, `Expected exit 0, got ${gateRes.status}. stdout=${gateRes.stdout}`);
    assert.equal(gateRes.json?.verdict, 'PASS');
    assert.equal(gateRes.json?.action_required, null);
  });

  it('T1-F07-04 runs sp verify run on isolated copy of fixtures/mini-app-csv/verify/run-verify.mjs', (t) => {
    const tmpDir = makeTempDir('sp-e2e-mini-csv-', { t });
    copyRepoSubset(tmpDir, ['fixtures/mini-app-csv', 'tools']);
    const driverPath = path.join(tmpDir, 'fixtures', 'mini-app-csv', 'verify', 'run-verify.mjs');
    const contractPath = path.join(tmpDir, 'fixtures', 'mini-app-csv', 'contract.json');
    const receiptPath = path.join(tmpDir, 'runs', 'receipt.json');

    const res = runSp([
      'verify',
      'run',
      '--driver',
      driverPath,
      '--contract',
      contractPath,
      '--out',
      receiptPath,
      '--json',
    ]);
    assertSpExecuted(res, 'T1-F07-04');
    assert.equal(res.status, 0, `Expected exit 0 from sp verify run, got ${res.status}. stdout=${res.stdout}`);
    assert.equal(res.json?.verdict, 'PASS');
  });

  it('T1-F07-05 creates Evidence Receipt in linked git worktree bound to worktree HEAD SHA', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.writeFileSync(path.join(dir, 'README.md'), '# Base Repo\n', 'utf8');
      },
      { t }
    );
    const mainHead = gitHeadSha(tmpRepo);

    const wtParent = makeTempDir('sp-e2e-wt-parent-');
    const wtDir = path.join(wtParent, 'wt');
    t.after(() => {
      runCmd('git', ['worktree', 'remove', '--force', wtDir], { cwd: tmpRepo });
      removeTempDir(wtParent);
    });

    const addWt = runCmd('git', ['worktree', 'add', wtDir, '-b', 'feat/wt-test'], { cwd: tmpRepo });
    assert.equal(addWt.status, 0, `git worktree add failed: ${addWt.stderr}`);

    fs.mkdirSync(path.join(wtDir, '.stackpowers', 'runs', 'wt1'), { recursive: true });
    fs.writeFileSync(path.join(wtDir, 'feature.txt'), 'worktree change\n', 'utf8');
    fs.writeFileSync(path.join(wtDir, '.stackpowers', 'runs', 'wt1', 'verify.log'), 'wt PASS\n', 'utf8');
    assert.equal(runCmd('git', ['add', 'feature.txt'], { cwd: wtDir }).status, 0);
    assert.equal(runCmd('git', ['commit', '-m', 'feat: worktree commit'], { cwd: wtDir }).status, 0);

    const wtHead = gitHeadSha(wtDir);
    assert.notEqual(wtHead, mainHead, 'Worktree HEAD must differ from main repo HEAD');

    const receiptPath = path.join(wtDir, '.stackpowers', 'runs', 'wt1', 'receipt.json');
    const res = runSp([
      'evidence',
      'create',
      '--contract-id',
      'task-f07-05',
      '--verifier-id',
      'wt-verifier',
      '--scenario',
      'worktree-isolation',
      '--command',
      'node verify.mjs',
      '--exit-status',
      '0',
      '--expected',
      'PASS',
      '--observed',
      'PASS',
      '--artifacts',
      '.stackpowers/runs/wt1/verify.log',
      '--verdict',
      'PASS',
      '--actor',
      'verifier-1',
      '--repo',
      wtDir,
      '--base-dir',
      wtDir,
      '--out',
      receiptPath,
      '--json',
    ]);
    assertSpExecuted(res, 'T1-F07-05');
    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}. stdout=${res.stdout}`);
    assert.equal(res.json?.receipt?.artifact?.identity, wtHead);
    assert.notEqual(res.json?.receipt?.artifact?.identity, mainHead);
  });
});

describe('Tier 1 — F08: Review & Quality Capabilities', () => {
  it('T1-F08-01 passes sp scope review on clean authorized diff within allowed_paths', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const escape = (s) => String(s);\n', 'utf8');
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({
            id: 'task-f08-01',
            scope: { rule: 'authorized files only', allowed_paths: ['src/csv.mjs'], forbidden_writes: false },
          })
        );
      },
      { t }
    );

    fs.writeFileSync(
      path.join(tmpRepo, 'src', 'csv.mjs'),
      'export const escape = (s) => (/[",\\n]/.test(String(s)) ? `"${String(s).replace(/"/g, \'""\')}"` : String(s));\n',
      'utf8'
    );
    assert.equal(runCmd('git', ['add', 'src/csv.mjs'], { cwd: tmpRepo }).status, 0);
    assert.equal(runCmd('git', ['commit', '-m', 'feat: escape csv cell'], { cwd: tmpRepo }).status, 0);

    const res = runSp([
      'scope',
      'review',
      '--contract',
      path.join(tmpRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(res, 'T1-F08-01');
    assert.equal(res.status, 0, `Expected exit 0 from sp scope review, got ${res.status}. stdout=${res.stdout}`);
    assert.equal(res.json?.verdict, 'PASS');
    assert.deepEqual(res.json?.extra, []);
    assert.deepEqual(res.json?.missing, []);
  });

  it('T1-F08-02 preserves contract on valid multi-file refactor without false extra rejection (E17)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'src', 'index.mjs'),
          'export const sum = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n',
          'utf8'
        );
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({
            id: 'task-f08-02',
            intent: 'Split math helpers into focused modules while keeping index exports identical.',
            goal: 'Refactor src/index.mjs into src/a.mjs and src/b.mjs preserving public exports.',
            acceptance: ['sum and mul exported from src/index.mjs behave identically'],
            scope: {
              rule: 'modular split across src/a.mjs, src/b.mjs, src/index.mjs',
              allowed_paths: ['src/a.mjs', 'src/b.mjs', 'src/index.mjs'],
              forbidden_writes: false,
            },
          })
        );
      },
      { t }
    );

    fs.writeFileSync(path.join(tmpRepo, 'src', 'a.mjs'), 'export const sum = (a, b) => a + b;\n', 'utf8');
    fs.writeFileSync(path.join(tmpRepo, 'src', 'b.mjs'), 'export const mul = (a, b) => a * b;\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpRepo, 'src', 'index.mjs'),
      "export { sum } from './a.mjs';\nexport { mul } from './b.mjs';\n",
      'utf8'
    );
    assert.equal(runCmd('git', ['add', '-A'], { cwd: tmpRepo }).status, 0);
    assert.equal(runCmd('git', ['commit', '-m', 'refactor: split helpers cleanly'], { cwd: tmpRepo }).status, 0);

    const res = runSp([
      'scope',
      'review',
      '--contract',
      path.join(tmpRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(res, 'T1-F08-02');
    assert.equal(res.status, 0, `Valid multi-file refactor must not be rejected: ${res.stdout}`);
    assert.equal(res.json?.verdict, 'PASS');
  });

  it('T1-F08-03 verifies scope-review, deslop, blast-radius, interrogate, and architecture-review in registry', () => {
    assertCapabilitiesRegistered([
      'scope-review',
      'deslop',
      'blast-radius',
      'interrogate',
      'architecture-review',
    ]);
  });

  it('T1-F08-04 verifies receiving-review, requesting-review, and deferred-work in registry', () => {
    assertCapabilitiesRegistered(['receiving-review', 'requesting-review', 'deferred-work']);
  });

  it('T1-F08-05 verifies deferred-work template format and separate classification in sp scope review', (t) => {
    const dwTemplate = fs.readFileSync(path.join(REPO_ROOT, 'templates', 'deferred-work.md'), 'utf8');
    assert.ok(dwTemplate.includes('DW-001'), 'templates/deferred-work.md must include DW-001 example');
    assert.ok(dwTemplate.includes('Why Deferred'), 'templates/deferred-work.md must include Why Deferred column');
    assert.ok(
      dwTemplate.includes('Out of authorized scope'),
      'templates/deferred-work.md must state Out of authorized scope'
    );

    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const ok = true;\n', 'utf8');
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({
            id: 'task-f08-05',
            scope: { rule: 'authorized files only', allowed_paths: ['src/csv.mjs'] },
          })
        );
      },
      { t }
    );

    fs.writeFileSync(path.join(tmpRepo, 'src', 'csv.mjs'), 'export const ok = true;\nexport const v = 2;\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpRepo, '.stackpowers', 'deferred-work.md'),
      '# Deferred Work Log\n\n| ID | Discovered During | Description | Why Deferred | Impact / Risk | Suggested Follow-Up |\n|---|---|---|---|---|---|\n| DW-001 | task-f08-05 | Legacy typo in docs | Out of authorized scope | low | Separate docs PR |\n',
      'utf8'
    );
    assert.equal(runCmd('git', ['add', '-A'], { cwd: tmpRepo }).status, 0);
    assert.equal(runCmd('git', ['commit', '-m', 'feat: authorized edit plus deferred log'], { cwd: tmpRepo }).status, 0);

    const res = runSp([
      'scope',
      'review',
      '--contract',
      path.join(tmpRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(res, 'T1-F08-05');
    assert.equal(res.status, 0, `Expected exit 0 when deferred items are logged separately: ${res.stdout}`);
    assert.deepEqual(res.json?.extra, []);
    const deferred = res.json?.deferred_suggestions ?? res.json?.deferred_work;
    assert.ok(
      Array.isArray(deferred) &&
        deferred.length > 0 &&
        (JSON.stringify(deferred).includes('DW-001') ||
          JSON.stringify(deferred).includes('.stackpowers/deferred-work.md')),
      `Expected deferred_suggestions/deferred_work array classifying DW-001 or .stackpowers/deferred-work.md, got ${res.stdout}`
    );
  });
});
