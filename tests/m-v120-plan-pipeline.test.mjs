import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { initPlan, validatePlan, compilePlanToGraph } from '../tools/lib/plan/index.mjs';
import { handlePlanCommand } from '../tools/lib/cli/plan-command.mjs';
import { validateTaskGraph, computeReadyQueue } from '../tools/lib/task-graph.mjs';
import { checkStackpowersMigration } from '../tools/lib/migrate.mjs';

function makeTempRepo(t, prefix = 'sp-v120-plan-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
  return dir;
}

function makeGitRepoWithContract(t, contractOverrides = {}) {
  const repo = makeTempRepo(t);
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'pipe' });
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  const contract = {
    id: 'demo-feature',
    revision: 1,
    base_sha: baseSha,
    intent: 'Add structured slice planning and graph compilation',
    goal: 'Implement plan init, validate, and to-graph commands',
    non_goals: ['Do not add runtime dependencies'],
    invariants: ['Concurrent slices own disjoint paths'],
    acceptance: [
      'AC-1: sp plan init creates design.md and plan.json',
      'AC-2: sp plan validate detects cycles and parallel path collisions',
      'AC-3: sp plan to-graph emits a schema-valid task-graph.json',
    ],
    verification: { strategy: 'driver', driver: 'node --test tests/plan.test.mjs' },
    scope: {
      allowed_paths: ['src/', 'tests/'],
      denied_paths: ['src/secret.mjs'],
    },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    budget: { max_retries: 2 },
    ...contractOverrides,
  };
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  fs.writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');
  return { repo, contract, contractPath };
}

function captureStdout(fn) {
  let out = '';
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    out += String(chunk);
    return true;
  };
  return Promise.resolve()
    .then(fn)
    .then(
      (result) => {
        process.stdout.write = orig;
        return { result, stdout: out };
      },
      (err) => {
        process.stdout.write = orig;
        throw err;
      },
    );
}

test('initPlan binds active contract, writes design.md + plan.json, and supports dryRun', (t) => {
  const { repo, contractPath } = makeGitRepoWithContract(t);

  const dry = initPlan({ repoDir: repo, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.exitCode, 0);
  assert.equal(dry.dry_run, true);
  assert.equal(Array.isArray(dry.would_write), true);
  assert.equal(dry.would_write.length, 2);
  assert.equal(fs.existsSync(path.join(repo, '.stackpowers', 'plan.json')), false);
  assert.equal(fs.existsSync(path.join(repo, '.stackpowers', 'design.md')), false);

  const res = initPlan({ repoDir: repo });
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);
  assert.equal(fs.existsSync(res.plan_path), true);
  assert.equal(fs.existsSync(res.design_path), true);

  const designMd = fs.readFileSync(res.design_path, 'utf8');
  assert.match(designMd, /Problem Reframing & Premise Risks/);
  assert.match(designMd, /2-Shape Boundary Candidates & Deletion Test/);
  assert.match(designMd, /Selected Deep-Module Boundary & Invariants/);

  const plan = JSON.parse(fs.readFileSync(res.plan_path, 'utf8'));
  assert.equal(plan.schema_version, '1.0');
  assert.equal(plan.contract_id, 'demo-feature');
  assert.equal(plan.intent, 'Add structured slice planning and graph compilation');
  assert.equal(plan.design_path, '.stackpowers/design.md');
  assert.equal(plan.slices.length, 1);
  assert.deepEqual(plan.slices[0].acceptance_refs, [0, 1, 2]);

  const check = validatePlan({ planPath: res.plan_path, contractPath, repoDir: repo });
  assert.equal(check.ok, true, JSON.stringify(check.errors));
  assert.equal(check.valid, true);
  assert.deepEqual(check.waves, [['slice-1']]);
});

test('initPlan handles generic template without contract, missing explicit --contract, and read-only guard', (t) => {
  const emptyRepo = makeTempRepo(t, 'sp-v120-nocontract-');
  const generic = initPlan({ repoDir: emptyRepo });
  assert.equal(generic.ok, true);
  assert.equal(generic.contract_bound, false);
  assert.equal(fs.existsSync(generic.plan_path), true);

  const missingExplicit = initPlan({ repoDir: emptyRepo, contractPath: '.stackpowers/does-not-exist.json' });
  assert.equal(missingExplicit.ok, false);
  assert.equal(missingExplicit.exitCode, 2);

  const { repo: roRepo } = makeGitRepoWithContract(t, {
    endpoint: 'review',
    authority: { allow_write: false, allow_merge: false, allow_deploy: false },
  });
  const blocked = initPlan({ repoDir: roRepo });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.exitCode, 2);
  assert.equal(blocked.code, 'E15_READ_ONLY_CONTRACT');

  const { repo: writableRepo } = makeGitRepoWithContract(t);
  const overwriteContract = initPlan({
    repoDir: writableRepo,
    outPath: path.join(writableRepo, '.stackpowers', 'contract.json'),
  });
  assert.equal(overwriteContract.ok, false);
  assert.equal(overwriteContract.exitCode, 2);
  assert.equal(overwriteContract.code, 'E33_OUT_PATH_FORBIDDEN');
});

test('validatePlan accepts valid multi-wave DAG with disjoint parallel paths and shared serialized paths', (t) => {
  const { repo, contractPath } = makeGitRepoWithContract(t);
  const plan = {
    schema_version: '1.0',
    plan_id: 'demo-plan',
    contract_id: 'demo-feature',
    intent: 'Add structured slice planning and graph compilation',
    design_path: '.stackpowers/design.md',
    slices: [
      {
        id: 'slice-a',
        title: 'Build parser module',
        goal: 'Implement src/parser.mjs',
        depends_on: [],
        allowed_paths: ['src/parser/*.mjs'],
        red_test: 'tests/parser.test.mjs',
        verify_driver: 'node --test tests/parser.test.mjs',
        acceptance_refs: [0],
      },
      {
        id: 'slice-b',
        title: 'Build formatter module',
        goal: 'Implement src/formatter.ts',
        depends_on: [],
        allowed_paths: ['src/parser/*.ts', 'src/formatter/'],
        red_test: 'tests/formatter.test.mjs',
        verify_driver: 'node --test tests/formatter.test.mjs',
        acceptance_refs: [1],
      },
      {
        id: 'slice-c',
        title: 'Wire integration',
        goal: 'Integrate parser and formatter',
        depends_on: ['slice-a', 'slice-b'],
        allowed_paths: ['src/parser/index.mjs', 'tests/integration.test.mjs'],
        red_test: 'tests/integration.test.mjs',
        verify_driver: 'node --test tests/integration.test.mjs',
        acceptance_refs: [2],
      },
    ],
  };

  const res = validatePlan({ plan, contractPath, repoDir: repo });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.valid, true);
  assert.equal(res.exitCode, 0);
  assert.deepEqual(res.waves, [['slice-a', 'slice-b'], ['slice-c']]);
});

test('validatePlan flags dependency cycles, parallel path collisions, missing red_test, uncovered acceptance, and scope leaks', (t) => {
  const { repo, contractPath } = makeGitRepoWithContract(t);

  const cyclic = {
    schema_version: '1.0',
    plan_id: 'bad-cycle',
    contract_id: 'demo-feature',
    intent: 'Test cycle',
    slices: [
      {
        id: 's1',
        title: 'Slice 1',
        goal: 'One',
        depends_on: ['s2'],
        allowed_paths: ['src/a.mjs'],
        red_test: 'tests/a.test.mjs',
        verify_driver: 'node --test tests/a.test.mjs',
        acceptance_refs: [0, 1],
      },
      {
        id: 's2',
        title: 'Slice 2',
        goal: 'Two',
        depends_on: ['s1'],
        allowed_paths: ['src/b.mjs'],
        red_test: 'tests/b.test.mjs',
        verify_driver: 'node --test tests/b.test.mjs',
        acceptance_refs: [2],
      },
    ],
  };
  const cycRes = validatePlan({ plan: cyclic, contractPath, repoDir: repo });
  assert.equal(cycRes.ok, false);
  assert.equal(cycRes.exitCode, 1);
  assert.ok(cycRes.errors.some((e) => e.code === 'DEPENDENCY_CYCLE'), JSON.stringify(cycRes.errors));

  const colliding = {
    schema_version: '1.0',
    plan_id: 'bad-collide',
    contract_id: 'demo-feature',
    intent: 'Test collisions and missing fields',
    slices: [
      {
        id: 'w1',
        title: 'Worker 1',
        goal: 'Edit src tree',
        depends_on: [],
        allowed_paths: ['src/'],
        red_test: '',
        verify_driver: 'node --test tests/w1.test.mjs',
        acceptance_refs: [0],
      },
      {
        id: 'w2',
        title: 'Worker 2',
        goal: 'Edit specific file under src and outside scope',
        depends_on: [],
        allowed_paths: ['src/lib/core.mjs', 'docs/out-of-scope.md', 'src/secret.mjs'],
        red_test: 'tests/w2.test.mjs',
        verify_driver: 'TBD',
        acceptance_refs: [1],
      },
    ],
  };
  const colRes = validatePlan({ plan: colliding, contractPath, repoDir: repo });
  assert.equal(colRes.ok, false);
  assert.equal(colRes.exitCode, 1);
  const codes = new Set(colRes.errors.map((e) => e.code));
  assert.ok(codes.has('PARALLEL_PATH_COLLISION'), `Expected PARALLEL_PATH_COLLISION in ${[...codes]}`);
  assert.ok(codes.has('MISSING_RED_TEST'), `Expected MISSING_RED_TEST in ${[...codes]}`);
  assert.ok(codes.has('MISSING_VERIFY_DRIVER'), `Expected MISSING_VERIFY_DRIVER in ${[...codes]}`);
  assert.ok(codes.has('UNCOVERED_ACCEPTANCE'), `Expected UNCOVERED_ACCEPTANCE in ${[...codes]}`);
  assert.ok(codes.has('SLICE_PATH_OUTSIDE_CONTRACT_SCOPE'), `Expected SLICE_PATH_OUTSIDE_CONTRACT_SCOPE in ${[...codes]}`);
  assert.ok(codes.has('SLICE_PATH_DENIED'), `Expected SLICE_PATH_DENIED in ${[...codes]}`);
});

test('compilePlanToGraph compiles valid plan to schema-valid 10-state task-graph.json and rejects invalid plans', (t) => {
  const { repo, contractPath } = makeGitRepoWithContract(t, {
    plan_path: '.stackpowers/plan.json',
    design_path: '.stackpowers/design.md',
  });
  const planPath = path.join(repo, '.stackpowers', 'plan.json');
  fs.writeFileSync(
    planPath,
    `${JSON.stringify(
      {
        schema_version: '1.0',
        plan_id: 'compile-demo',
        contract_id: 'demo-feature',
        intent: 'Add structured slice planning and graph compilation',
        design_path: '.stackpowers/design.md',
        slices: [
          {
            id: 'slice-core',
            title: 'Core logic',
            goal: 'Build core logic',
            depends_on: [],
            allowed_paths: ['src/core/'],
            red_test: 'tests/core.test.mjs',
            verify_driver: 'node --test tests/core.test.mjs',
            acceptance_refs: [0, 1],
            owner_role: 'worker-owner',
          },
          {
            id: 'slice-cli',
            title: 'CLI wiring',
            goal: 'Wire CLI handler',
            depends_on: ['slice-core'],
            allowed_paths: ['src/cli/'],
            red_test: 'tests/cli.test.mjs',
            verify_driver: 'node --test tests/cli.test.mjs',
            acceptance_refs: [2],
          },
        ],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const compiled = compilePlanToGraph({ planPath, contractPath, repoDir: repo });
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors || compiled.error));
  assert.equal(compiled.exitCode, 0);
  assert.equal(fs.existsSync(compiled.out_path), true);

  const graph = JSON.parse(fs.readFileSync(compiled.out_path, 'utf8'));
  const gv = validateTaskGraph(graph, { repoDir: repo });
  assert.equal(gv.valid, true, JSON.stringify(gv.errors));
  assert.equal(gv.errors.length, 0);
  assert.equal(graph.nodes.length, 2);
  assert.equal(graph.nodes[0].state, 'PENDING');
  assert.equal(graph.nodes[0].red_test, 'tests/core.test.mjs');
  assert.equal(graph.nodes[0].verify_driver, 'node --test tests/core.test.mjs');
  assert.equal(graph.nodes[0].verifier_driver, 'node --test tests/core.test.mjs');

  const ready = computeReadyQueue(graph, { repoDir: repo });
  assert.deepEqual(ready.ready_ids, ['slice-core']);

  const mig = checkStackpowersMigration({ repoDir: repo });
  assert.equal(mig.ok, true, JSON.stringify(mig.issues));

  const badPlanPath = path.join(repo, '.stackpowers', 'bad-plan.json');
  fs.writeFileSync(
    badPlanPath,
    JSON.stringify({ schema_version: '1.0', plan_id: 'bad', contract_id: 'demo-feature', intent: 'x', slices: [] }),
    'utf8',
  );
  const badGraphOut = path.join(repo, '.stackpowers', 'should-not-exist.json');
  const failed = compilePlanToGraph({ planPath: badPlanPath, contractPath, outPath: badGraphOut, repoDir: repo });
  assert.equal(failed.ok, false);
  assert.equal(failed.exitCode, 1);
  assert.equal(fs.existsSync(badGraphOut), false);
});

test('handlePlanCommand supports help, init, validate, to-graph, and rejects unknown subcommands', async (t) => {
  const { repo } = makeGitRepoWithContract(t);

  const ignored = await handlePlanCommand({ cmd: 'other', sub: 'init', flags: {}, jsonMode: true, dryRun: false });
  assert.equal(ignored, undefined);

  const helpRun = await captureStdout(() =>
    handlePlanCommand({ cmd: 'plan', sub: undefined, flags: { help: true }, jsonMode: true, dryRun: false }),
  );
  assert.equal(helpRun.result, 0);
  assert.equal(JSON.parse(helpRun.stdout).command, 'plan');

  const badSub = await captureStdout(() =>
    handlePlanCommand({ cmd: 'plan', sub: 'unknown', flags: {}, jsonMode: true, dryRun: false }),
  );
  assert.equal(badSub.result, 2);

  const initRun = await captureStdout(() =>
    handlePlanCommand({ cmd: 'plan', sub: 'init', flags: { repo }, jsonMode: true, dryRun: false }),
  );
  assert.equal(initRun.result, 0, initRun.stdout);
  assert.equal(JSON.parse(initRun.stdout).ok, true);

  const valRun = await captureStdout(() =>
    handlePlanCommand({ cmd: 'plan', sub: 'validate', flags: { repo }, jsonMode: true, dryRun: false }),
  );
  assert.equal(valRun.result, 0, valRun.stdout);
  assert.equal(JSON.parse(valRun.stdout).valid, true);

  const graphRun = await captureStdout(() =>
    handlePlanCommand({ cmd: 'plan', sub: 'to-graph', flags: { repo }, jsonMode: true, dryRun: false }),
  );
  assert.equal(graphRun.result, 0, graphRun.stdout);
  const graphPayload = JSON.parse(graphRun.stdout);
  assert.equal(graphPayload.ok, true);
  assert.equal(graphPayload.graph_validation.valid, true);
});

test('validatePlan catches glob overlaps, unknown/self dependencies, missing file, and string acceptance refs', (t) => {
  const { repo, contractPath } = makeGitRepoWithContract(t);

  const missing = validatePlan({ planPath: path.join(repo, '.stackpowers', 'missing.json'), repoDir: repo });
  assert.equal(missing.ok, false);
  assert.equal(missing.exitCode, 2);

  const stringRefsPlan = {
    schema_version: '1.0',
    plan_id: 'str-refs',
    contract_id: 'demo-feature',
    intent: 'Add structured slice planning and graph compilation',
    slices: [
      {
        id: 's-1',
        title: 'First',
        goal: 'First goal',
        depends_on: [],
        allowed_paths: ['src/a/**'],
        red_test: 'tests/a.test.mjs',
        verify_driver: 'node --test tests/a.test.mjs',
        acceptance_refs: ['AC-1', 'AC-2'],
      },
      {
        id: 's-2',
        title: 'Second',
        goal: 'Second goal',
        depends_on: [],
        allowed_paths: ['src/b/**'],
        red_test: 'tests/b.test.mjs',
        verify_driver: 'node --test tests/b.test.mjs',
        acceptance_refs: ['AC-3: sp plan to-graph emits a schema-valid task-graph.json'],
      },
    ],
  };
  const okStr = validatePlan({ plan: stringRefsPlan, contractPath, repoDir: repo });
  assert.equal(okStr.ok, true, JSON.stringify(okStr.errors));
  assert.deepEqual(okStr.waves, [['s-1', 's-2']]);

  const globAndDepErr = {
    schema_version: '1.0',
    plan_id: 'glob-err',
    contract_id: 'demo-feature',
    intent: 'Test glob overlap and unknown dep',
    slices: [
      {
        id: 'g-1',
        title: 'Glob 1',
        goal: 'G1',
        depends_on: ['g-1', 'ghost'],
        allowed_paths: ['src/**'],
        red_test: 'tests/g1.test.mjs',
        verify_driver: 'node --test tests/g1.test.mjs',
        acceptance_refs: [0, 1],
      },
      {
        id: 'g-2',
        title: 'Glob 2',
        goal: 'G2',
        depends_on: [],
        allowed_paths: ['src/sub/*.mjs'],
        red_test: 'tests/g2.test.mjs',
        verify_driver: 'node --test tests/g2.test.mjs',
        acceptance_refs: [2],
      },
    ],
  };
  const bad = validatePlan({ plan: globAndDepErr, contractPath, repoDir: repo });
  assert.equal(bad.ok, false);
  const codes = new Set(bad.errors.map((e) => e.code));
  assert.ok(codes.has('SELF_DEPENDENCY'));
  assert.ok(codes.has('UNKNOWN_DEPENDENCY'));
  assert.ok(codes.has('PARALLEL_PATH_COLLISION'));

  const dryGraphOut = path.join(repo, '.stackpowers', 'dry-graph.json');
  const dryCompile = compilePlanToGraph({
    plan: stringRefsPlan,
    contractPath,
    outPath: dryGraphOut,
    repoDir: repo,
    dryRun: true,
  });
  assert.equal(dryCompile.ok, true);
  assert.equal(dryCompile.dry_run, true);
  assert.equal(dryCompile.would_write, dryGraphOut);
  assert.equal(fs.existsSync(dryGraphOut), false);
});

