import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkFreshness } from '../tools/lib/evidence/freshness.mjs';
import { computeFileSha256, resolveGitTreeSha } from '../tools/lib/evidence/git-digest.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import { buildContractFixture, gitHeadSha, makeTempDir, makeTempGitRepo, runSp, writeJson } from './e2e/_helpers.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeContract(overrides = {}) {
  return buildContractFixture({
    id: 'w2-verifier-freshness',
    endpoint: 'merge-ready',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'owner-1' },
    ...overrides,
  });
}

test('auto-infers git repo root from cwd, nested subdir, and contractPath without polluting non-git dirs', (t) => {
  const repo = makeTempGitRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'packages', 'app'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'verify.mjs'), 'console.log(JSON.stringify({ verdict: "PASS" }));\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'packages', 'app', 'verify.mjs'), 'console.log(JSON.stringify({ verdict: "PASS" }));\n', 'utf8');
    writeJson(path.join(dir, '.stackpowers', 'contract.json'), makeContract({ verification: { strategy: 'cli', driver: 'node verify.mjs' } }));
  }, { t });
  const head = gitHeadSha(repo);
  const treeSha = resolveGitTreeSha(repo, head);
  assert.match(treeSha || '', /^[0-9a-f]{40}$/);

  const prevCwd = process.cwd();
  try {
    // Case 1: cwd at git repo root, repoDir omitted
    process.chdir(repo);
    const rootOut = path.join(repo, '.stackpowers', 'r-root.json');
    const rootRun = runVerifier({
      driverPath: 'verify.mjs',
      contract: makeContract({ verification: { strategy: 'cli', driver: 'node verify.mjs' } }),
      outPath: rootOut,
    });
    assert.equal(rootRun.verdict, 'PASS', JSON.stringify(rootRun));
    assert.equal(rootRun.receipt.artifact.kind, 'git-commit');
    assert.equal(rootRun.receipt.artifact.identity, head);
    assert.equal(rootRun.receipt.artifact.tree_sha, treeSha);

    // Case 2: cwd in nested subdir inside git repo, repoDir omitted
    const nested = path.join(repo, 'packages', 'app');
    process.chdir(nested);
    const nestedRun = runVerifier({
      driverPath: 'verify.mjs',
      contract: makeContract({ verification: { strategy: 'cli', driver: 'node verify.mjs' } }),
      outPath: path.join(repo, '.stackpowers', 'r-nested.json'),
    });
    assert.equal(nestedRun.verdict, 'PASS', JSON.stringify(nestedRun));
    assert.equal(nestedRun.receipt.artifact.kind, 'git-commit');
    assert.equal(nestedRun.receipt.artifact.identity, head);
    assert.equal(nestedRun.receipt.artifact.tree_sha, treeSha);
    assert.equal(nestedRun.receipt.verifier.path, 'packages/app/verify.mjs');

    // Case 3: unrelated non-git cwd with contractPath inside git repo
    const outside = makeTempDir('sp-w2-outside-', { t });
    process.chdir(outside);
    const fromContract = runVerifier({
      driverPath: 'verify.mjs',
      contract: makeContract({ verification: { strategy: 'cli', driver: 'node verify.mjs' } }),
      contractPath: path.join(repo, '.stackpowers', 'contract.json'),
      outPath: path.join(repo, '.stackpowers', 'r-contract.json'),
    });
    assert.equal(fromContract.verdict, 'PASS', JSON.stringify(fromContract));
    assert.equal(fromContract.receipt.artifact.kind, 'git-commit');
    assert.equal(fromContract.receipt.artifact.identity, head);
    assert.equal(fromContract.receipt.artifact.tree_sha, treeSha);

    // Case 4: unrelated temp dir WITHOUT .git while cwd IS a git repo -> stays working-tree, never pollutes temp dir
    process.chdir(repo);
    const nonGitDir = makeTempDir('sp-w2-nongit-', { t });
    fs.writeFileSync(path.join(nonGitDir, 'verify.mjs'), 'console.log(JSON.stringify({ verdict: "PASS" }));\n', 'utf8');
    const nonGitOut = path.join(nonGitDir, 'out', 'receipt.json');
    const nonGitDriver = path.join(nonGitDir, 'verify.mjs');
    const nonGitContract = makeContract({ verification: { strategy: 'cli', driver: nonGitDriver } });
    const nonGitRun = runVerifier({
      driverPath: nonGitDriver,
      contract: nonGitContract,
      outPath: nonGitOut,
    });
    assert.equal(nonGitRun.verdict, 'PASS', JSON.stringify(nonGitRun));
    assert.equal(nonGitRun.receipt.artifact.kind, 'working-tree');
    assert.equal(nonGitRun.receipt.artifact.identity, 'working-tree');
    assert.equal(nonGitRun.receipt.artifact.tree_sha, undefined);
    assert.equal(fs.existsSync(path.join(nonGitDir, '.stackpowers')), false);

    // Case 5: relative driver escaping cwd's git root -> never binds cwd's git HEAD
    const relEscape = path.relative(repo, nonGitDriver);
    const relRun = runVerifier({
      driverPath: relEscape,
      contract: nonGitContract,
      outPath: path.join(nonGitDir, 'out-rel', 'receipt.json'),
    });
    assert.equal(relRun.verdict, 'PASS', JSON.stringify(relRun));
    assert.equal(relRun.receipt.artifact.kind, 'working-tree');
    assert.equal(relRun.receipt.artifact.identity, 'working-tree');
  } finally {
    process.chdir(prevCwd);
  }
});

test('supports polyglot safe command-form drivers via --driver and contract.verification.driver without shell', (t) => {
  const repo = makeTempGitRepo((dir) => {
    writeJson(path.join(dir, 'package.json'), {
      name: 'w2-polyglot-fixture',
      private: true,
      type: 'module',
      scripts: {
        test: 'node --test tests/unit.test.mjs',
        'test:unit': 'node --test tests/unit.test.mjs',
        build: 'node -e "process.exit(0)"',
      },
    });
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'tests', 'unit.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(2 + 2, 4));\n",
      'utf8',
    );
    fs.mkdirSync(path.join(dir, 'node_modules', 'vitest'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'node_modules', 'vitest', 'vitest.mjs'),
      'if (process.argv[2] !== "run") process.exit(1);\nconsole.log(JSON.stringify({ verdict: "PASS" }));\n',
      'utf8',
    );
    writeJson(path.join(dir, '.stackpowers', 'contract.json'), makeContract({
      verification: { strategy: 'npm test', driver: 'npm test' },
    }));
  }, { t });
  const head = gitHeadSha(repo);
  const npmContract = makeContract({ verification: { strategy: 'npm test', driver: 'npm test' } });

  // npm test via --driver (CLI without --repo also auto-infers git root)
  const cliOut = path.join(repo, '.stackpowers', 'npm-cli.json');
  const cliRes = runSp(['verify', 'run', '--contract', '.stackpowers/contract.json', '--driver', 'npm test', '--out', cliOut, '--json'], { cwd: repo });
  assert.equal(cliRes.status, 0, cliRes.stdout + cliRes.stderr);
  assert.equal(cliRes.json.verdict, 'PASS');
  assert.equal(cliRes.json.receipt.command, 'npm test');
  assert.equal(cliRes.json.receipt.artifact.kind, 'git-commit');
  assert.equal(cliRes.json.receipt.artifact.identity, head);
  assert.equal(evaluateGate({ contract: npmContract, receipt: cliRes.json.receipt, repoDir: repo, baseDir: repo }).verdict, 'PASS');

  // npm test from contract.verification.driver with no --driver
  const fromContract = runVerifier({ contract: npmContract, repoDir: repo });
  assert.equal(fromContract.verdict, 'PASS', JSON.stringify(fromContract));
  assert.equal(fromContract.receipt.command, 'npm test');
  assert.equal(evaluateGate({ contract: npmContract, receipt: fromContract.receipt, repoDir: repo, baseDir: repo }).verdict, 'PASS');

  // npm run test:unit
  const npmUnitContract = makeContract({ verification: { strategy: 'npm unit', driver: 'npm run test:unit' } });
  const npmUnit = runVerifier({ driverPath: 'npm run test:unit', contract: npmUnitContract, repoDir: repo });
  assert.equal(npmUnit.verdict, 'PASS', JSON.stringify(npmUnit));
  assert.equal(npmUnit.receipt.command, 'npm run test:unit');
  assert.equal(evaluateGate({ contract: npmUnitContract, receipt: npmUnit.receipt, repoDir: repo, baseDir: repo }).verdict, 'PASS');

  // npx vitest run & bare vitest run (local node_modules/vitest/vitest.mjs)
  for (const cmd of ['npx vitest run', 'vitest run']) {
    const vitestContract = makeContract({ verification: { strategy: 'vitest', driver: cmd } });
    const res = runVerifier({ driverPath: cmd, contract: vitestContract, repoDir: repo, extraEnv: { PATH: '' } });
    assert.equal(res.verdict, 'PASS', `${cmd}: ${JSON.stringify(res)}`);
    assert.equal(res.receipt.command, cmd);
    assert.equal(evaluateGate({ contract: vitestContract, receipt: res.receipt, repoDir: repo, baseDir: repo }).verdict, 'PASS');
  }

  // node --test via explicit driverPath binds file SHA-256 digest
  const nodeContract = makeContract({ verification: { strategy: 'node test', driver: 'node --test tests/unit.test.mjs' } });
  const nodeRes = runVerifier({ driverPath: 'node --test tests/unit.test.mjs', contract: nodeContract, repoDir: repo });
  assert.equal(nodeRes.verdict, 'PASS', JSON.stringify(nodeRes));
  assert.equal(nodeRes.receipt.verifier.path, 'tests/unit.test.mjs');
  assert.equal(nodeRes.receipt.verifier.revision, computeFileSha256(path.join(repo, 'tests', 'unit.test.mjs')));
  assert.equal(evaluateGate({ contract: nodeContract, receipt: nodeRes.receipt, repoDir: repo, baseDir: repo }).verdict, 'PASS');

  // node --test missing script -> BLOCKED exit 2 (not FAIL)
  const missingNode = runVerifier({ driverPath: 'node --test tests/missing.test.mjs', contract: nodeContract, repoDir: repo });
  assert.equal(missingNode.verdict, 'BLOCKED');
  assert.equal(missingNode.exitCode, 2);
});

test('bare pytest and vitest command drivers pass freshness check without requiring a local file named pytest/vitest', (t) => {
  const repo = makeTempGitRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'node_modules', 'vitest'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'vitest', 'vitest.mjs'), 'console.log(JSON.stringify({ verdict: "PASS" }));\n', 'utf8');
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(dir, 'bin', 'stub-pytest.js'), 'console.log(JSON.stringify({ verdict: "PASS" }));\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'bin', 'pytest.cmd'), '@echo off\r\n"node" "%~dp0stub-pytest.js" %*\r\n', 'utf8');
    } else {
      const pyBin = path.join(dir, 'bin', 'pytest');
      fs.writeFileSync(pyBin, `#!/bin/sh\n"${process.execPath}" -e 'console.log(JSON.stringify({ verdict: "PASS" }))'\n`, 'utf8');
      fs.chmodSync(pyBin, 0o755);
    }
  }, { t });

  const vitestContract = makeContract({ verification: { strategy: 'vitest', driver: 'vitest' } });
  const vRes = runVerifier({ contract: vitestContract, repoDir: repo, extraEnv: { PATH: '' } });
  assert.equal(vRes.verdict, 'PASS', JSON.stringify(vRes));
  assert.equal(vRes.receipt.command, 'vitest');
  assert.equal(checkFreshness({ receipt: vRes.receipt, contract: vitestContract, repoDir: repo }).fresh, true);
  assert.equal(evaluateGate({ contract: vitestContract, receipt: vRes.receipt, repoDir: repo, baseDir: repo }).verdict, 'PASS');

  const pytestContract = makeContract({ verification: { strategy: 'pytest', driver: 'pytest' } });
  const pRes = runVerifier({ contract: pytestContract, repoDir: repo, extraEnv: { PATH: path.join(repo, 'bin') } });
  assert.equal(pRes.verdict, 'PASS', JSON.stringify(pRes));
  assert.equal(pRes.receipt.command, 'pytest');
  assert.equal(checkFreshness({ receipt: pRes.receipt, contract: pytestContract, repoDir: repo }).fresh, true);
  assert.equal(evaluateGate({ contract: pytestContract, receipt: pRes.receipt, repoDir: repo, baseDir: repo }).verdict, 'PASS');
});

test('rejects shell metacharacters, shells, eval flags, and non-test npm run scripts; returns BLOCKED on missing runtime', (t) => {
  const repo = makeTempGitRepo((dir) => {
    fs.writeFileSync(path.join(dir, 'ok.mjs'), 'console.log(JSON.stringify({ verdict: "PASS" }));\n', 'utf8');
    if (process.platform === 'win32') {
      fs.mkdirSync(path.join(dir, 'badbin'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'badbin', 'pytest.cmd'), '@echo off\r\necho opaque shim %*\r\n', 'utf8');
    }
  }, { t });

  for (const bad of [
    'npm test && echo pwned',
    'pytest -q; id',
    'go test ./... | cat',
    'pytest $(whoami)',
    'node --test `echo ok.mjs`',
    'npm "test"',
    "pytest 'tests'",
    'pytest > out.txt',
    'pytest < in.txt',
    'node --test (ok.mjs)',
    'npm test\0evil',
    'sh -c "exit 0"',
    'bash -c exit',
    'cmd /c echo ok',
    'pwsh -Command 1',
    'node -e process.exit(0)',
    'python -c pass',
    'npm run build',
    'npx cowsay hi',
  ]) {
    const viaArg = runVerifier({ driverPath: bad, contract: makeContract(), repoDir: repo });
    assert.equal(viaArg.verdict, 'BLOCKED', `driverPath=${JSON.stringify(bad)}: ${JSON.stringify(viaArg)}`);
    assert.equal(viaArg.exitCode, 2, `driverPath=${JSON.stringify(bad)}`);
    assert.equal(viaArg.code, 'E15_SHELL_VERIFIER_FORBIDDEN', `driverPath=${JSON.stringify(bad)}`);

    const viaContract = runVerifier({
      contract: makeContract({ verification: { strategy: 'cli', driver: bad } }),
      repoDir: repo,
    });
    assert.equal(viaContract.verdict, 'BLOCKED', `contract.driver=${JSON.stringify(bad)}: ${JSON.stringify(viaContract)}`);
    assert.equal(viaContract.exitCode, 2, `contract.driver=${JSON.stringify(bad)}`);
    assert.equal(viaContract.code, 'E15_SHELL_VERIFIER_FORBIDDEN', `contract.driver=${JSON.stringify(bad)}`);
  }

  for (const missingCmd of [
    'npm test',
    'npx vitest run',
    'vitest run',
    'pytest -q',
    'python -m pytest',
    'python3 -m pytest',
    'cargo test',
    'go test ./...',
  ]) {
    const res = runVerifier({
      driverPath: missingCmd,
      contract: makeContract({ verification: { strategy: 'cli', driver: missingCmd } }),
      repoDir: repo,
      extraEnv: { PATH: '' },
    });
    assert.equal(res.verdict, 'BLOCKED', `${missingCmd}: ${JSON.stringify(res)}`);
    assert.equal(res.exitCode, 2, missingCmd);
    assert.equal(res.code, 'E10_RUNTIME_UNAVAILABLE', missingCmd);
  }

  if (process.platform === 'win32') {
    const opaque = runVerifier({
      driverPath: 'pytest -q',
      contract: makeContract({ verification: { strategy: 'pytest', driver: 'pytest -q' } }),
      repoDir: repo,
      extraEnv: { PATH: path.join(repo, 'badbin') },
    });
    assert.equal(opaque.verdict, 'BLOCKED');
    assert.equal(opaque.exitCode, 2);
    assert.equal(opaque.code, 'E10_RUNTIME_UNAVAILABLE');
  }
});

test('git tree-SHA equivalence requires opt-in, passes clean empty commits, and rejects dirty/changed/drifted state', (t) => {
  const repo = makeTempGitRepo((dir) => {
    fs.writeFileSync(path.join(dir, 'src.mjs'), 'export const val = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'verify.mjs'), 'import assert from "node:assert/strict"; import { val } from "./src.mjs"; assert.equal(val, 1);\n', 'utf8');
  }, { t });
  const strictContract = makeContract({ verification: { strategy: 'cli', driver: 'node verify.mjs' } });
  const contract = makeContract({ verification: { strategy: 'cli', driver: 'node verify.mjs', tree_equivalence: true } });
  const head1 = gitHeadSha(repo);
  const tree1 = resolveGitTreeSha(repo, head1);
  assert.match(tree1 || '', /^[0-9a-f]{40}$/);

  const verified = runVerifier({
    repoDir: repo,
    contract,
    driverPath: 'verify.mjs',
    outPath: path.join(repo, '.stackpowers', 'r1.json'),
  });
  assert.equal(verified.verdict, 'PASS');
  assert.equal(verified.receipt.artifact.tree_sha, tree1);

  // Empty commit preserves HEAD^{tree}
  git(repo, ['commit', '--allow-empty', '-m', 'chore: empty commit']);
  const head2 = gitHeadSha(repo);
  assert.notEqual(head2, head1);
  assert.equal(resolveGitTreeSha(repo, head2), tree1);

  // Default contract without tree_equivalence keeps strict commit-SHA check (E07)
  const strictFresh = checkFreshness({ receipt: verified.receipt, contract: strictContract, repoDir: repo });
  assert.equal(strictFresh.fresh, false);
  assert.equal(strictFresh.code, 'E07');
  assert.equal(evaluateGate({ contract: strictContract, receipt: verified.receipt, repoDir: repo, baseDir: repo }).verdict, 'FAIL');

  // Opt-in tree_equivalence: true passes clean empty commits with tree_equivalence: true
  const eqFresh = checkFreshness({ receipt: verified.receipt, contract, repoDir: repo });
  assert.equal(eqFresh.fresh, true, JSON.stringify(eqFresh));
  assert.equal(eqFresh.justified, false);
  assert.equal(eqFresh.tree_equivalence, true);
  assert.deepEqual(eqFresh.mismatches, []);
  const eqGate = evaluateGate({ contract, receipt: verified.receipt, repoDir: repo, baseDir: repo });
  assert.equal(eqGate.verdict, 'PASS', JSON.stringify(eqGate));

  // Receipt missing tree_sha cannot match empty commit
  const withoutTree = { ...verified.receipt, artifact: { kind: 'git-commit', identity: head1 } };
  assert.equal(checkFreshness({ receipt: withoutTree, contract, repoDir: repo }).fresh, false);

  // Non-git-commit artifact kind cannot use tree_sha equivalence
  const nonCommit = { ...verified.receipt, artifact: { kind: 'build', identity: head1, tree_sha: tree1 } };
  assert.equal(checkFreshness({ receipt: nonCommit, contract, repoDir: repo }).fresh, false);

  // Contract revision bump on same tree_sha MUST still fail E07
  const revBump = checkFreshness({ receipt: verified.receipt, contract: { ...contract, revision: 2 }, repoDir: repo });
  assert.equal(revBump.fresh, false);
  assert.equal(revBump.code, 'E07');

  // Dirty working tree on same tree_sha MUST still fail E07
  fs.writeFileSync(path.join(repo, 'src.mjs'), 'export const val = 999;\n', 'utf8');
  const dirtyFresh = checkFreshness({ receipt: verified.receipt, contract, repoDir: repo });
  assert.equal(dirtyFresh.fresh, false);
  assert.equal(dirtyFresh.code, 'E07');
  assert.ok(dirtyFresh.mismatches.some((m) => m.field === 'artifact.working_tree'));

  // Verifier digest drift on same tree_sha (via dirty edit reverted, then different verifierRevision)
  git(repo, ['checkout', '--', 'src.mjs']);
  const driftVerifier = checkFreshness({
    receipt: verified.receipt,
    contract,
    repoDir: repo,
    verifierRevision: 'sha256:0000000000000000',
  });
  assert.equal(driftVerifier.fresh, false);
  assert.equal(driftVerifier.code, 'E07');

  // Changed tree commit MUST fail E07
  fs.writeFileSync(path.join(repo, 'src.mjs'), 'export const val = 2;\n', 'utf8');
  git(repo, ['add', 'src.mjs']);
  git(repo, ['commit', '-m', 'feat: change val']);
  const changedTree = checkFreshness({ receipt: verified.receipt, contract, repoDir: repo });
  assert.equal(changedTree.fresh, false);
  assert.equal(changedTree.code, 'E07');
  assert.equal(evaluateGate({ contract, receipt: verified.receipt, repoDir: repo, baseDir: repo }).verdict, 'FAIL');
});

test('PreToolUse and Stop hook missing/stale messages include --repo . and quoted --driver when set', async (t) => {
  const repo = makeTempGitRepo((dir) => {
    fs.writeFileSync(path.join(dir, 'src.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'verify.mjs'), 'console.log(JSON.stringify({ verdict: "PASS" }));\n', 'utf8');
    fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
  }, { t });
  const driver = 'node --test tests/unit.test.mjs';
  const contractWithDriver = makeContract({
    endpoint: 'merged',
    verification: { strategy: 'node test', driver },
  });
  writeJson(path.join(repo, '.stackpowers', 'contract.json'), contractWithDriver);

  const pushInput = { toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main' } } };
  const mergeInput = { toolCall: { name: 'run_command', args: { CommandLine: 'git merge feat/x' } } };

  const preMissPush = await evaluateGateHook({ cwd: repo, eventName: 'PreToolUse', input: pushInput, host: 'agy', env: {} });
  assert.equal(preMissPush.decision, 'deny');
  assert.match(preMissPush.reason, /--driver "node --test tests\/unit\.test\.mjs" --repo \./);

  const preMissMerge = await evaluateGateHook({ cwd: repo, eventName: 'PreToolUse', input: mergeInput, host: 'agy', env: {} });
  assert.equal(preMissMerge.decision, 'deny');
  assert.match(preMissMerge.reason, /--driver "node --test tests\/unit\.test\.mjs" --repo \./);

  const stopMiss = await evaluateGateHook({ cwd: repo, eventName: 'Stop', input: {}, host: 'agy', env: {} });
  assert.equal(stopMiss.decision, 'continue');
  assert.match(stopMiss.reason, /--driver "node --test tests\/unit\.test\.mjs" --repo \./);

  // Write a stale receipt -> both PreToolUse and Stop include --driver and --repo .
  const logRel = '.stackpowers/verify.log';
  fs.writeFileSync(path.join(repo, logRel), 'PASS\n', 'utf8');
  const staleReceipt = createReceipt({
    contractId: contractWithDriver.id,
    contractRevision: contractWithDriver.revision,
    contractIntentDigest: contractWithDriver.intent_digest,
    artifactKind: 'git-commit',
    artifactIdentity: '0'.repeat(40),
    verifierId: 'unit.test.mjs',
    verifierRevision: 'sha256:stale',
    scenario: 'stale',
    properties: ['p1'],
    command: driver,
    exitStatus: 0,
    expected: 'PASS',
    observed: 'PASS',
    artifacts: [logRel],
    verdict: 'PASS',
    actor: 'verifier-runner',
  });
  writeJson(path.join(repo, '.stackpowers', 'receipt.json'), staleReceipt);

  const preStale = await evaluateGateHook({ cwd: repo, eventName: 'PreToolUse', input: pushInput, host: 'agy', env: {} });
  assert.equal(preStale.decision, 'deny');
  assert.match(preStale.reason, /--driver "node --test tests\/unit\.test\.mjs" --repo \./);

  const stopStale = await evaluateGateHook({ cwd: repo, eventName: 'Stop', input: {}, host: 'agy', env: {} });
  assert.equal(stopStale.decision, 'continue');
  assert.match(stopStale.reason, /--driver "node --test tests\/unit\.test\.mjs" --repo \./);

  // Without contract.verification.driver -> includes --repo ., omits --driver
  fs.unlinkSync(path.join(repo, '.stackpowers', 'receipt.json'));
  writeJson(path.join(repo, '.stackpowers', 'contract.json'), makeContract({
    endpoint: 'merged',
    verification: { strategy: 'manual' },
  }));
  const stopNoDriver = await evaluateGateHook({ cwd: repo, eventName: 'Stop', input: {}, host: 'agy', env: {} });
  assert.equal(stopNoDriver.decision, 'continue');
  assert.match(stopNoDriver.reason, /--contract \.stackpowers\/contract\.json --repo \. --out/);
  assert.doesNotMatch(stopNoDriver.reason, /--driver/);
});
