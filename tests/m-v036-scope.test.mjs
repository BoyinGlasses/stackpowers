import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { normalizePosix, pathMatchesAllowed } from '../tools/lib/diff-core.mjs';
import { evaluateWorkerScopeFence, execSwarmTask, prepareSwarm } from '../tools/lib/swarm-runner.mjs';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: false }).trim();
}

function makeFixture(t, {
  contractPaths = ['src/b/**'],
  taskPaths = ['src/a/**'],
  omitTaskPaths = false,
  contractDenied = undefined,
  taskDenied = undefined,
  endpoint = 'implement-and-verify',
  allowWrite = true,
  forbiddenWrites = false,
  nodeForbiddenWrites = undefined,
  nodeReadOnly = undefined,
} = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v036-scope-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const repoDir = path.join(base, 'repo');
  fs.mkdirSync(path.join(repoDir, 'src', 'a'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'src', 'b'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.stackpowers'), { recursive: true });

  git(repoDir, 'init', '-q', '-b', 'main');
  git(repoDir, 'config', 'user.email', 'scope@local');
  git(repoDir, 'config', 'user.name', 'scope');

  fs.writeFileSync(path.join(repoDir, 'src', 'a', 'alpha.txt'), 'a0\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'b', 'beta.txt'), 'b0\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'b', 'secret.txt'), 's0\n');
  fs.writeFileSync(
    path.join(repoDir, 'verify.mjs'),
    "console.log(JSON.stringify({ verdict: 'PASS' }));\n",
  );
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-qm', 'init');

  const contract = {
    id: 'scope-036',
    revision: 1,
    intent: 'Update files within contract and task intersection',
    goal: 'Modify permitted paths only',
    non_goals: ['Unrelated directories'],
    invariants: ['Preserve outside files'],
    acceptance: ['node verify.mjs exits 0'],
    verification: { strategy: 'node', independent_required: false, require_ci: false },
    scope: {
      allowed_paths: contractPaths,
      forbidden_writes: forbiddenWrites,
      ...(contractDenied !== undefined ? { denied_paths: contractDenied } : {}),
    },
    endpoint,
    authority: { allow_write: allowWrite, allow_merge: false, owner: 'orchestrator' },
    budget: { max_retries: 1 },
  };
  const contractRef = '.stackpowers/contract.json';
  const node = {
    id: 'slice-scope',
    title: 'Scoped edit',
    state: 'READY',
    owner: null,
    branch: 'sp/slice-scope',
    worktree: null,
    depends_on: [],
    contract_ref: contractRef,
    evidence_ref: null,
    invalidated_by: [],
    ...(!omitTaskPaths && taskPaths !== undefined ? { allowed_paths: taskPaths } : {}),
    ...(taskDenied !== undefined ? { denied_paths: taskDenied } : {}),
    ...(nodeForbiddenWrites !== undefined ? { forbidden_writes: nodeForbiddenWrites } : {}),
    ...(nodeReadOnly !== undefined ? { read_only: nodeReadOnly } : {}),
    verify_spec: { command: 'node', args: ['verify.mjs'] },
  };
  const graph = {
    graph_id: 'scope-dag',
    integration_branch: 'main',
    contract_ref: contractRef,
    nodes: [node],
  };

  const graphPath = path.join(repoDir, '.stackpowers', 'task-graph.json');
  const userProfilePath = path.join(base, 'user.json');
  fs.writeFileSync(path.join(repoDir, contractRef), JSON.stringify(contract, null, 2));
  fs.writeFileSync(graphPath, JSON.stringify(graph, null, 2));
  fs.writeFileSync(
    userProfilePath,
    JSON.stringify({
      schema_version: 1,
      security_ceilings: { allowed_harnesses: ['mock'], enforce_read_only: true },
      actors: { writer: { harness: 'mock' } },
      routes: { 'worker-owner': { T2: 'writer' } },
    }),
  );

  return {
    repoDir,
    graphPath,
    options: {
      repoDir,
      graphPath,
      taskId: 'slice-scope',
      userProfilePath,
      worktreeRoot: path.join(base, 'worktrees'),
      capabilities: {},
    },
  };
}

test('M: pathMatchesAllowed normalizes traversal paths and enforces explicit denials', () => {
  assert.equal(normalizePosix('src/b/../a/alpha.txt'), 'src/a/alpha.txt');
  assert.equal(pathMatchesAllowed('src/b/../a/alpha.txt', ['src/b/**']), false);
  assert.equal(pathMatchesAllowed('../outside.txt', ['**']), false);
  assert.equal(pathMatchesAllowed('/etc/passwd', ['**']), false);
  assert.equal(pathMatchesAllowed('/../etc/passwd', ['**']), false);
  assert.equal(pathMatchesAllowed('C:\\Windows\\win.ini', ['**']), false);
  assert.equal(pathMatchesAllowed('C:', ['**']), false);
  assert.equal(pathMatchesAllowed('./src//b/beta.txt', ['src/b/**']), true);

  // Explicit denial wins over broad allow
  assert.equal(pathMatchesAllowed('src/b/secret.txt', ['src/b/**', '!src/b/secret.txt']), false);
  assert.equal(pathMatchesAllowed('src/b/beta.txt', ['src/b/**', '!src/b/secret.txt']), true);
  assert.equal(pathMatchesAllowed('src/b/secret.txt', ['src/b/**'], { deniedPatterns: ['src/b/secret.txt'] }), false);
  assert.equal(pathMatchesAllowed('src/b/beta.txt', ['!src/b/secret.txt']), false);
});

test('M: contract allows B, task allows A, worker touching A is rejected pre-dispatch and at fence', async (t) => {
  const { repoDir, options } = makeFixture(t, {
    contractPaths: ['src/b/**'],
    taskPaths: ['src/a/**'],
  });

  let dispatched = 0;
  const execRes = await execSwarmTask({
    ...options,
    mockHandler: () => {
      dispatched++;
      return { status: 'ok' };
    },
  });
  assert.equal(dispatched, 0);
  assert.equal(execRes.ok, false);
  assert.equal(execRes.status, 'BLOCKED');
  assert.equal(execRes.code, 'WORKER_SCOPE_BLOCKED');
  assert.equal(prepareSwarm(options).code, 'WORKER_SCOPE_BLOCKED');

  // Direct post-commit fence check when worker commits inside A while contract only permits B
  const baseSha = git(repoDir, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repoDir, 'src', 'a', 'alpha.txt'), 'a1\n');
  git(repoDir, 'add', 'src/a/alpha.txt');
  git(repoDir, 'commit', '-qm', 'edit A');

  const fence = evaluateWorkerScopeFence({
    repoDir,
    baseSha,
    allowedPaths: ['src/a/**'],
    contractPaths: ['src/b/**'],
  });
  assert.equal(fence.ok, false);
  assert.ok(fence.violations.some((v) => v.code === 'OUT_OF_SCOPE_EDIT' && v.path === 'src/a/alpha.txt'));
});

test('M: narrower overlapping paths reject outside-intersection edits and allow inside-intersection edits', async (t) => {
  // Case 1: contract narrower (src/b/**), task broader (src/**) -> touching src/a/alpha.txt fails
  const f1 = makeFixture(t, { contractPaths: ['src/b/**'], taskPaths: ['src/**'] });
  const bad1 = await execSwarmTask({
    ...f1.options,
    mockHandler: ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'src', 'a', 'alpha.txt'), 'a-bad\n');
      git(cwd, 'add', 'src/a/alpha.txt');
      git(cwd, 'commit', '-qm', 'touch A outside contract');
      return { status: 'ok' };
    },
  });
  assert.equal(bad1.ok, false);
  assert.equal(bad1.code, 'OUT_OF_SCOPE_EDIT');
  assert.match(bad1.error, /src\/a\/alpha\.txt/);

  // Case 2: contract broader (src/**), task narrower (src/b/**) -> touching src/a/alpha.txt fails, src/b/beta.txt passes
  const f2 = makeFixture(t, { contractPaths: ['src/**'], taskPaths: ['src/b/**'] });
  const bad2 = await execSwarmTask({
    ...f2.options,
    mockHandler: ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'src', 'a', 'alpha.txt'), 'a-bad\n');
      git(cwd, 'add', 'src/a/alpha.txt');
      git(cwd, 'commit', '-qm', 'touch A outside task');
      return { status: 'ok' };
    },
  });
  assert.equal(bad2.ok, false);
  assert.equal(bad2.code, 'OUT_OF_SCOPE_EDIT');

  const f3 = makeFixture(t, { contractPaths: ['src/b/**'], taskPaths: ['src/**'] });
  const good = await execSwarmTask({
    ...f3.options,
    mockHandler: ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'src', 'b', 'beta.txt'), 'b1\n');
      git(cwd, 'add', 'src/b/beta.txt');
      git(cwd, 'commit', '-qm', 'touch B in intersection');
      return { status: 'ok' };
    },
  });
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(good.t0_gate, 'PASS');
});

test('M: renames crossing scope boundary in either direction are rejected', async (t) => {
  // Outside -> inside rename
  const f1 = makeFixture(t, { contractPaths: ['src/b/**'], taskPaths: ['src/**'] });
  const r1 = await execSwarmTask({
    ...f1.options,
    mockHandler: ({ cwd }) => {
      git(cwd, 'mv', 'src/a/alpha.txt', 'src/b/moved-alpha.txt');
      git(cwd, 'commit', '-qm', 'rename outside into B');
      return { status: 'ok' };
    },
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'OUT_OF_SCOPE_EDIT');
  assert.match(r1.error, /src\/a\/alpha\.txt/);

  // Inside -> outside rename
  const f2 = makeFixture(t, { contractPaths: ['src/b/**'], taskPaths: ['src/**'] });
  const r2 = await execSwarmTask({
    ...f2.options,
    mockHandler: ({ cwd }) => {
      git(cwd, 'mv', 'src/b/beta.txt', 'src/a/escaped-beta.txt');
      git(cwd, 'commit', '-qm', 'rename B into outside');
      return { status: 'ok' };
    },
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'OUT_OF_SCOPE_EDIT');
  assert.match(r2.error, /src\/a\/escaped-beta\.txt/);
});

test('M: explicit read-only scope and explicit path denials always win; missing task policy inherits contract', async (t) => {
  for (const cfg of [
    { contractPaths: ['src/b/**'], taskPaths: ['src/b/**'], endpoint: 'review' },
    { contractPaths: ['src/b/**'], taskPaths: ['src/b/**'], allowWrite: false },
    { contractPaths: ['src/b/**'], taskPaths: ['src/b/**'], forbiddenWrites: true },
    { contractPaths: ['src/b/**'], taskPaths: ['src/b/**'], nodeForbiddenWrites: true },
    { contractPaths: ['src/b/**'], taskPaths: ['src/b/**'], nodeReadOnly: true },
    { contractPaths: ['src/b/**', '!src/b/secret.txt'], taskPaths: ['src/b/secret.txt'] },
    { contractPaths: ['src/b/**'], taskPaths: ['src/b/secret.txt'], contractDenied: ['src/b/secret.txt'] },
  ]) {
    const f = makeFixture(t, cfg);
    let calls = 0;
    const res = await execSwarmTask({ ...f.options, mockHandler: () => { calls++; return { status: 'ok' }; } });
    assert.equal(calls, 0, JSON.stringify(cfg));
    assert.equal(res.status, 'BLOCKED', JSON.stringify(cfg));
    assert.equal(res.code, 'WORKER_SCOPE_BLOCKED', JSON.stringify(cfg));
  }

  // Explicit denial via !pattern / denied_paths blocks editing denied file even when broad glob overlaps
  const fDenied = makeFixture(t, {
    contractPaths: ['src/b/**', '!src/b/secret.txt'],
    taskPaths: ['src/b/**'],
  });
  const deniedRes = await execSwarmTask({
    ...fDenied.options,
    mockHandler: ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'src', 'b', 'secret.txt'), 'leaked\n');
      git(cwd, 'add', 'src/b/secret.txt');
      git(cwd, 'commit', '-qm', 'touch denied file');
      return { status: 'ok' };
    },
  });
  assert.equal(deniedRes.ok, false);
  assert.equal(deniedRes.code, 'OUT_OF_SCOPE_EDIT');
  assert.match(deniedRes.error, /src\/b\/secret\.txt/);

  // Direct read-only fence enforcement
  const baseSha = git(fDenied.repoDir, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(fDenied.repoDir, 'src', 'b', 'beta.txt'), 'b-ro\n');
  git(fDenied.repoDir, 'add', 'src/b/beta.txt');
  git(fDenied.repoDir, 'commit', '-qm', 'edit under read-only');
  const roFence = evaluateWorkerScopeFence({
    repoDir: fDenied.repoDir,
    baseSha,
    allowedPaths: ['src/b/**'],
    readOnly: true,
  });
  assert.equal(roFence.ok, false);
  assert.ok(roFence.violations.some((v) => v.code === 'READ_ONLY_SCOPE_VIOLATION' && v.path === 'src/b/beta.txt'));

  // Absent narrower task policy inherits parent contract cleanly
  const fInherit = makeFixture(t, { contractPaths: ['src/b/**'], omitTaskPaths: true });
  const inherited = await execSwarmTask({
    ...fInherit.options,
    mockHandler: ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, 'src', 'b', 'beta.txt'), 'b-inherited\n');
      git(cwd, 'add', 'src/b/beta.txt');
      git(cwd, 'commit', '-qm', 'inherited scope edit');
      return { status: 'ok' };
    },
  });
  assert.equal(inherited.ok, true, JSON.stringify(inherited));
  assert.equal(inherited.t0_gate, 'PASS');
});
