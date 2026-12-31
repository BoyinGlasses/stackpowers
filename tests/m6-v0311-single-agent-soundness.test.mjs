import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyzeShellCommands, evaluateGateHook, resolveSpCliCommand } from '../hooks/gate-hook.mjs';
import { evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { inferAllowedPaths, inspectPolyglotRepo } from '../tools/lib/contract/repo-inspect.mjs';
import { initContract } from '../tools/lib/contract/init.mjs';
import { loadContract, reviseContract } from '../tools/lib/contract/lifecycle.mjs';
import { resolveSpCliCommand as resolveContractInitCli } from '../tools/lib/contract/git-meta.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { isIgnorableUntrackedStateLine, probeRepoCleanliness } from '../tools/lib/evidence/git-digest.mjs';
import { probeGitState } from '../tools/lib/checkpoint/validate.mjs';
import {
  appendNdjsonAtomic,
  readNdjsonSafe,
  updateJsonAtomic,
  withFileLock,
  writeJsonAtomicSync,
} from '../tools/lib/store-lock.mjs';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(t, prefix = 'sp-v0311-sa-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  }).trim();
}

function makeTempGitRepo(t, setupFn, prefix = 'sp-v0311-git-') {
  const dir = makeTempDir(t, prefix);
  cloneCachedGitRepo(dir, {
    userName: 'Soundness Tester',
    userEmail: 'soundness@stackpowers.local',
    commitSeed: !setupFn,
    commitMessage: 'chore: baseline',
  });
  if (setupFn) {
    setupFn(dir);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '--allow-empty', '-m', 'chore: baseline']);
  }
  return dir;
}

function makeContract(overrides = {}) {
  return {
    id: 'v0311-soundness',
    revision: 1,
    intent: 'Enforce single-agent scope, base_sha, and hook boundaries.',
    goal: 'Implement bounded edits cleanly.',
    non_goals: ['No out-of-scope edits'],
    invariants: ['Existing assertions stay intact'],
    acceptance: ['All checks pass on fresh HEAD'],
    verification: { strategy: 'cli', driver: 'tests/app.test.mjs', independent_required: false },
    scope: {
      rule: 'authorized paths only',
      allowed_paths: ['src/**', 'tests/**'],
      forbidden_writes: false,
    },
    endpoint: 'implement-and-verify',
    authority: {
      allow_write: true,
      allow_merge: false,
      allow_deploy: false,
      allow_gate_change: false,
      owner: 'worker-1',
    },
    budget: { max_retries: 2, stop_on_blocked: true },
    ...overrides,
  };
}

function writeFreshReceipt(repoDir, contract, {
  relPath = '.stackpowers/receipt.json',
  artifactKind = 'git-commit',
  artifactIdentity = null,
  verifierPath = 'tests/app.test.mjs',
  actor = 'verifier-ind',
} = {}) {
  const logRel = '.stackpowers/runs/verify.log';
  const logAbs = path.join(repoDir, logRel);
  fs.mkdirSync(path.dirname(logAbs), { recursive: true });
  fs.writeFileSync(logAbs, 'PASS\n', 'utf8');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    contractIntentDigest: contract.intent_digest,
    artifactKind,
    artifactIdentity: artifactIdentity || git(repoDir, ['rev-parse', 'HEAD']),
    repoDir,
    verifierId: 'v-soundness',
    verifierPath: verifierPath ? path.join(repoDir, verifierPath) : null,
    scenario: 'soundness-check',
    properties: ['soundness'],
    command: verifierPath ? `node --test ${verifierPath}` : 'node --test',
    exitStatus: 0,
    expected: 'PASS',
    observed: 'PASS',
    artifacts: [logRel],
    verdict: 'PASS',
    actor,
  });
  const abs = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, JSON.stringify(receipt, null, 2), 'utf8');
  return { receipt, abs };
}

test('Item 1A: PreToolUse enforces contract.scope.allowed_paths and denied_paths with .stackpowers/ state exemptions', async (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'secret.mjs'), 'export const secret = true;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'docs', 'guide.md'), '# Guide\n', 'utf8');
  });

  const contract = makeContract({
    scope: {
      rule: 'src only except secret',
      allowed_paths: ['src/**'],
      denied_paths: ['src/secret.mjs'],
      forbidden_writes: false,
    },
  });
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');

  // Positive control: in-scope write allowed across hosts
  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'PreToolUse',
      host: 'claude',
      input: { tool_name: 'Write', tool_input: { file_path: 'src/app.mjs', content: 'ok' } },
      env: {},
    }),
    {},
  );
  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'PreToolUse',
      host: 'agy',
      input: { toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'src', 'app.mjs') } } },
      env: {},
    }),
    { decision: 'allow' },
  );

  // Positive control: agent-writable .stackpowers/ state files are exempt
  for (const stateRel of ['.stackpowers/deferred-work.md', '.stackpowers/design.md', '.stackpowers/plan.json']) {
    assert.deepEqual(
      await evaluateGateHook({
        cwd: repo,
        eventName: 'PreToolUse',
        host: 'agy',
        input: { toolCall: { name: 'write_file', args: { Path: stateRel } } },
        env: {},
      }),
      { decision: 'allow' },
      `Expected agent-writable state file ${stateRel} to be allowed`,
    );
  }

  // Negative control 1: control-plane files and executable scripts inside .stackpowers/ are fenced as STATE_TAMPER
  for (const blockedStateRel of ['.stackpowers/checkpoint.json', '.stackpowers/runs/r1/receipt.json', '.stackpowers/evil.mjs']) {
    const spBlocked = await evaluateGateHook({
      cwd: repo,
      eventName: 'PreToolUse',
      host: 'agy',
      input: { toolCall: { name: 'write_file', args: { Path: blockedStateRel } } },
      env: {},
    });
    assert.equal(spBlocked.decision, 'deny', `Expected ${blockedStateRel} to be denied`);
    assert.match(spBlocked.reason, /E33 \(STATE_TAMPER\)/);
  }

  // Negative control 2: out-of-scope file blocked in block mode across hosts
  const oosAgy = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'edit_file', args: { Path: 'docs/guide.md' } } },
    env: {},
  });
  assert.equal(oosAgy.decision, 'deny');
  assert.match(oosAgy.reason, /E09.*docs\/guide\.md.*allowed_paths/);

  const oosClaude = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'claude',
    input: { tool_name: 'Edit', tool_input: { file_path: 'docs/guide.md' } },
    env: {},
  });
  assert.equal(oosClaude.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(oosClaude.hookSpecificOutput?.permissionDecisionReason || '', /E09/);

  // Negative control 3: denied_paths overrides allowed_paths ('src/**')
  const deniedHit = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'edit_file', args: { Path: 'src/secret.mjs' } } },
    env: {},
  });
  assert.equal(deniedHit.decision, 'deny');
  assert.match(deniedHit.reason, /E09.*src\/secret\.mjs.*denied_paths/);

  // Warn mode emits warning without blocking
  const warnRes = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'edit_file', args: { Path: 'src/secret.mjs' } } },
    env: { SP_GATE_HOOK_MODE: 'warn' },
  });
  assert.equal(warnRes.decision, 'allow');
  assert.match(warnRes.reason || '', /Gate Warning.*E09.*denied_paths/);

  // Negative control 4: explicit empty allowed_paths blocks product writes
  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'contract.json'),
    JSON.stringify(makeContract({ scope: { rule: 'none', allowed_paths: [], forbidden_writes: false } }), null, 2),
    'utf8',
  );
  const emptyAllowed = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'edit_file', args: { Path: 'src/app.mjs' } } },
    env: {},
  });
  assert.equal(emptyAllowed.decision, 'deny');
  assert.match(emptyAllowed.reason, /E09.*allowed_paths/);
});

test('Item 1B: evaluateGate enforces contract.scope.allowed_paths and denied_paths on diffs and Stop/push hooks', async (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'secret.mjs'), 'export const s = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'docs', 'readme.md'), '# doc\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'tests', 'app.test.mjs'),
      "import assert from 'node:assert/strict';\nimport { v } from '../src/app.mjs';\nassert.ok(v >= 1);\n",
      'utf8',
    );
  });

  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  const contract = makeContract({
    base_sha: baseSha,
    scope: {
      rule: 'src only except secret',
      allowed_paths: ['src/**'],
      denied_paths: ['src/secret.mjs'],
      forbidden_writes: false,
    },
  });
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');

  // 1. Authorized edit passes gate
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const v = 2;\n', 'utf8');
  git(repo, ['add', 'src/app.mjs']);
  git(repo, ['commit', '-m', 'feat: update app']);
  const { receipt: okReceipt } = writeFreshReceipt(repo, contract);
  const passGate = evaluateGate({ contract, receipt: okReceipt, repoDir: repo, baseDir: repo });
  assert.equal(passGate.verdict, 'PASS', JSON.stringify(passGate));

  // 2. Out-of-scope commit fails evaluateGate AND Stop hook even with fresh receipt
  fs.writeFileSync(path.join(repo, 'docs', 'readme.md'), '# mutated out of scope\n', 'utf8');
  git(repo, ['add', 'docs/readme.md']);
  git(repo, ['commit', '-m', 'docs: out-of-scope edit']);
  const { receipt: oosReceipt } = writeFreshReceipt(repo, contract);
  const oosGate = evaluateGate({ contract, receipt: oosReceipt, repoDir: repo, baseDir: repo });
  assert.equal(oosGate.verdict, 'FAIL');
  assert.equal(oosGate.exitCode, 1);
  assert.ok(oosGate.violations.some((v) => v.code === 'E09_OUT_OF_SCOPE_PATH' && v.file === 'docs/readme.md'));

  const stopBlocked = await evaluateGateHook({ cwd: repo, eventName: 'Stop', host: 'agy', env: {} });
  assert.equal(stopBlocked.decision, 'continue');
  assert.match(stopBlocked.reason || '', /E09_OUT_OF_SCOPE_PATH/);

  // 3. denied_paths fails evaluateGate even when matching allowed_paths glob
  const deniedDiff = [
    'diff --git a/src/secret.mjs b/src/secret.mjs',
    '--- a/src/secret.mjs',
    '+++ b/src/secret.mjs',
    '@@ -1 +1 @@',
    '-export const s = 1;',
    '+export const s = 2;',
  ].join('\n');
  const deniedGate = evaluateGate({ contract, receipt: oosReceipt, repoDir: repo, baseDir: repo, diffText: deniedDiff });
  assert.equal(deniedGate.verdict, 'FAIL');
  assert.ok(deniedGate.violations.some((v) => v.code === 'E09_OUT_OF_SCOPE_PATH' && v.type === 'DENIED_PATH' && v.file === 'src/secret.mjs'));

  // 4. Exempt .stackpowers/ state diff passes, while renaming out-of-scope -> exempt fails
  const exemptDiff = [
    'diff --git a/.stackpowers/deferred-work.md b/.stackpowers/deferred-work.md',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/.stackpowers/deferred-work.md',
    '@@ -0,0 +1 @@',
    '+| DW-1 | later |',
  ].join('\n');
  assert.equal(
    evaluateGate({ contract, receipt: oosReceipt, repoDir: repo, baseDir: repo, diffText: exemptDiff }).verdict,
    'PASS',
  );

  const smuggleDiff = [
    'diff --git a/docs/readme.md b/.stackpowers/deferred-work.md',
    'similarity index 90%',
    'rename from docs/readme.md',
    'rename to .stackpowers/deferred-work.md',
  ].join('\n');
  const smuggleGate = evaluateGate({ contract, receipt: oosReceipt, repoDir: repo, baseDir: repo, diffText: smuggleDiff });
  assert.equal(smuggleGate.verdict, 'FAIL');
  assert.ok(smuggleGate.violations.some((v) => v.code === 'E09_OUT_OF_SCOPE_PATH' && v.file === 'docs/readme.md'));
});

test('Item 2: contract base_sha closes the 2-commit E05_TEST_WEAKENING bypass and preserves base_sha across load/revise', async (t) => {
  // Non-git directory records base_sha: null
  const nonGitDir = makeTempDir(t, 'sp-v0311-nongit-');
  const nonGitRes = initContract({ prompt: 'Fix parser bug', repoDir: nonGitDir, dryRun: true });
  assert.equal(nonGitRes.ok, true);
  assert.equal(nonGitRes.contract.base_sha, null);

  // Real git repo records HEAD as base_sha
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'calc.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'tests', 'calc.test.mjs'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { add } from '../src/calc.mjs';",
        "test('adds', () => {",
        '  assert.equal(add(2, 3), 5);',
        '  assert.equal(add(-1, 1), 0);',
        '});',
      ].join('\n') + '\n',
      'utf8',
    );
  });

  const sha0 = git(repo, ['rev-parse', 'HEAD']);
  const initRes = initContract({ prompt: 'Update calculator in src/calc.mjs', repoDir: repo });
  assert.equal(initRes.ok, true, initRes.error);
  assert.equal(initRes.saved, true);
  assert.equal(initRes.contract.base_sha, sha0);

  // Allow tests/** in contract scope so this test isolates E05_TEST_WEAKENING detection
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  const revised = reviseContract({
    contractPath,
    updates: {
      scope: { rule: 'src and tests', allowed_paths: ['src/**', 'tests/**'], forbidden_writes: false },
      verification: { strategy: 'cli', driver: 'tests/calc.test.mjs', independent_required: false },
      base_sha: '0000000000000000000000000000000000000000', // must NOT overwrite stored base_sha
    },
    save: true,
  });
  assert.equal(revised.revision, 2);
  assert.equal(revised.base_sha, sha0, 'reviseContract must preserve original base_sha');
  assert.equal(loadContract(contractPath).base_sha, sha0, 'loadContract must preserve original base_sha');

  // Commit 1: weaken test by skipping and dropping assertions
  fs.writeFileSync(
    path.join(repo, 'tests', 'calc.test.mjs'),
    [
      "import test from 'node:test';",
      "test.skip('adds', () => {});",
    ].join('\n') + '\n',
    'utf8',
  );
  git(repo, ['add', 'tests/calc.test.mjs']);
  git(repo, ['commit', '-m', 'test: skip calculator assertions']);

  // Commit 2: harmless follow-up commit so HEAD~1..HEAD has NO test weakening!
  fs.writeFileSync(path.join(repo, 'src', 'calc.mjs'), 'export const add = (a, b) => Number(a) + Number(b);\n', 'utf8');
  git(repo, ['add', 'src/calc.mjs']);
  git(repo, ['commit', '-m', 'chore: coerce operands']);

  const { receipt } = writeFreshReceipt(repo, revised, { verifierPath: 'tests/calc.test.mjs' });

  // evaluateGate diffs base_sha..HEAD (commit 0..2) and catches commit 1's E05_TEST_WEAKENING!
  const gateRes = evaluateGate({ contract: revised, receipt, repoDir: repo, baseDir: repo });
  assert.equal(gateRes.verdict, 'FAIL', '2-commit E05 bypass must be blocked via contract.base_sha');
  assert.ok(gateRes.violations.some((v) => v.code === 'E05_TEST_WEAKENING'));

  // gate-hook.mjs PreToolUse (git push) and Stop automatically enforce base_sha too!
  const pushBlocked = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main' } } },
    env: {},
  });
  assert.equal(pushBlocked.decision, 'deny');
  assert.match(pushBlocked.reason || '', /E05_TEST_WEAKENING/);

  const stopBlocked = await evaluateGateHook({ cwd: repo, eventName: 'Stop', host: 'agy', env: {} });
  assert.equal(stopBlocked.decision, 'continue');
  assert.match(stopBlocked.reason || '', /E05_TEST_WEAKENING/);

  // Dirty working tree: working-tree receipt fails freshness (E07), while build receipt on dirty tree still diffs base_sha -> working tree and catches E05_TEST_WEAKENING
  fs.writeFileSync(path.join(repo, 'src', 'calc.mjs'), 'export const add = (a, b) => a + b + 0;\n', 'utf8');
  const head2 = git(repo, ['rev-parse', 'HEAD']);
  const { receipt: wtReceipt } = writeFreshReceipt(repo, revised, {
    relPath: '.stackpowers/runs/wt-receipt.json',
    artifactKind: 'working-tree',
    artifactIdentity: `working-tree@${head2}`,
    verifierPath: 'tests/calc.test.mjs',
  });
  const wtDirtyGate = evaluateGate({ contract: revised, receipt: wtReceipt, repoDir: repo, baseDir: repo });
  assert.equal(wtDirtyGate.verdict, 'FAIL');
  assert.ok(wtDirtyGate.violations.some((v) => v.code === 'E07_STALE_EVIDENCE'));

  const { receipt: buildDirtyReceipt } = writeFreshReceipt(repo, revised, {
    relPath: '.stackpowers/runs/build-dirty-receipt.json',
    artifactKind: 'build',
    artifactIdentity: head2,
    verifierPath: 'tests/calc.test.mjs',
  });
  const dirtyGate = evaluateGate({ contract: revised, receipt: buildDirtyReceipt, repoDir: repo, baseDir: repo });
  assert.equal(dirtyGate.verdict, 'FAIL');
  assert.ok(dirtyGate.violations.some((v) => v.code === 'E05_TEST_WEAKENING'));
  git(repo, ['checkout', '--', 'src/calc.mjs']);

  // Contract initialized at current HEAD (base_sha === HEAD, clean tree) has empty diff since init
  const freshHeadContract = { ...revised, base_sha: head2 };
  const zeroDeltaGate = evaluateGate({ contract: freshHeadContract, receipt, repoDir: repo, baseDir: repo });
  assert.equal(zeroDeltaGate.verdict, 'PASS', 'Zero commits since base_sha must not diff pre-contract history');

  // Legacy contract without base_sha keeps HEAD~1..HEAD fallback (commit 1..2 is clean)
  const legacyContract = { ...revised };
  delete legacyContract.base_sha;
  const legacyCleanLatest = evaluateGate({ contract: legacyContract, receipt, repoDir: repo, baseDir: repo });
  assert.equal(legacyCleanLatest.verdict, 'PASS', 'Legacy contract without base_sha keeps HEAD~1..HEAD behavior');
});

test('Item 3A: gate-hook catches no-space redirects, wrapper shells, mutating commands, and glab mr merge', async (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'contract.json'),
      JSON.stringify(
        makeContract({
          endpoint: 'review',
          authority: { allow_write: false, allow_merge: false, allow_deploy: false, owner: 'rev' },
          scope: { rule: 'read-only', allowed_paths: [], forbidden_writes: true },
        }),
        null,
        2,
      ),
      'utf8',
    );
  });

  const runShell = (command) =>
    evaluateGateHook({
      cwd: repo,
      eventName: 'PreToolUse',
      host: 'agy',
      input: { toolCall: { name: 'run_command', args: { CommandLine: command } } },
      env: {},
    });

  // Negative controls: all mutating redirects, wrappers, and commands blocked with E15 under read-only contract
  const mutatingCommands = [
    'echo hi>out.txt',
    'echo hi>>out.txt',
    'echo hi 1>out.txt',
    'echo hi 2>err.txt',
    'echo hi &>all.txt',
    'echo hi &>>all.txt',
    'echo hi >|clobber.txt',
    '>created.txt',
    'sh -c "echo hi>out.txt"',
    'bash -c "touch pwned.txt"',
    'cmd /c "echo x>a.txt"',
    'pwsh -NoProfile -Command "Set-Content a.txt hi"',
    'powershell -Command "git reset --hard HEAD"',
    'powershell -EncodedCommand ZQBjAGgAbwA=',
    "sed -i 's/a/b/' src/a.js",
    'patch -p1 < fix.diff',
    'touch new.txt',
    'mkdir newdir',
    'git apply fix.patch',
    'git reset --hard HEAD',
    'git rebase main',
    'git checkout -- README.md',
    'git cherry-pick abc1234',
    'git clean -fd',
    'glab mr merge 42',
  ];
  for (const cmd of mutatingCommands) {
    const res = await runShell(cmd);
    assert.equal(res.decision, 'deny', `Expected read-only E15 block for: ${cmd}, got ${JSON.stringify(res)}`);
    assert.match(res.reason || '', /E15/, `Expected E15 reason for: ${cmd}`);
  }

  // Positive controls: genuinely read-only commands stay allowed
  const readOnlyCommands = [
    'git status 2>&1',
    'git status 2>/dev/null',
    'echo "a > b"',
    "sed -n '1,5p' src/a.js",
    'git apply --check fix.patch',
    'git clean -n',
    'git stash list',
    'bash -c "git status"',
    'cmd /c "git status"',
    'pwsh -c "git status"',
  ];
  for (const cmd of readOnlyCommands) {
    const res = await runShell(cmd);
    assert.deepEqual(res, { decision: 'allow' }, `Expected read-only allow for: ${cmd}, got ${JSON.stringify(res)}`);
  }

  // Wrapper shells & glab mr merge enforce E13 merge and push gate under writable (allow_merge=false) contract
  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'contract.json'),
    JSON.stringify(makeContract({ endpoint: 'merge-ready', authority: { allow_write: true, allow_merge: false, owner: 'w1' } }), null, 2),
    'utf8',
  );
  for (const mergeCmd of [
    'sh -c "git merge feat/x"',
    'bash -c "gh pr merge 12"',
    'cmd /c git merge feat/x',
    'pwsh -c "git merge feat/x"',
    'powershell -Command "glab mr merge 7"',
    'glab mr merge 7',
  ]) {
    const res = await runShell(mergeCmd);
    assert.equal(res.decision, 'deny', `Expected E13 merge block for: ${mergeCmd}`);
    assert.match(res.reason || '', /E13/, `Expected E13 for: ${mergeCmd}`);
  }

  for (const pushCmd of [
    'sh -c "git push origin main"',
    'bash -c "git push origin main"',
    'cmd /c "git push origin main"',
    'pwsh -NoProfile -Command "git push origin main"',
    'powershell -Command "git push origin main"',
  ]) {
    const res = await runShell(pushCmd);
    assert.equal(res.decision, 'deny', `Expected receipt/gate push block for: ${pushCmd}`);
    assert.match(res.reason || '', /E07\/E31/, `Expected missing receipt E07/E31 for: ${pushCmd}`);
  }

  // Unit check on analyzeShellCommands action extraction
  const analyzed = analyzeShellCommands([{ command: 'bash -c "glab mr merge 9 && git push origin main"', cwd: repo }]);
  assert.equal(analyzed.hasShellMutation, true);
  assert.deepEqual(
    analyzed.actions.map((a) => `${a.kind}:${a.source || ''}`),
    ['merge:glab', 'push:'],
  );
});

test('Item 3B & 3C: E09 boundary canonicalizes symlink aliases and CLI hints resolve outside stackpowers repo', async (t) => {
  const base = makeTempDir(t, 'sp-v0311-e09-');
  const repo = path.join(base, 'real-repo');
  const workerWt = path.join(base, 'worker-wt');
  const repoAlias = path.join(base, 'alias-repo');
  const wtAlias = path.join(base, 'alias-wt');

  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workerWt, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'existing.mjs'), 'export const x = 1;\n', 'utf8');
  fs.writeFileSync(path.join(workerWt, 'src', 'slice.mjs'), 'export const s = 1;\n', 'utf8');

  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'contract.json'),
    JSON.stringify(makeContract({ scope: { rule: 'all', allowed_paths: ['**'], forbidden_writes: false } }), null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'task-graph.json'),
    JSON.stringify({
      graph_id: 'alias-dag',
      nodes: [{ id: 'A', state: 'RUNNING', worktree: workerWt }],
    }),
    'utf8',
  );

  // Create directory symlink/junction aliases to repo and worker worktree
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(repo, repoAlias, linkType);
  fs.symlinkSync(workerWt, wtAlias, linkType);

  // Negative control 1: editing existing file through symlink alias to repoRoot MUST block with E09
  const existingViaAlias = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'edit_file', args: { Path: path.join(repoAlias, 'src', 'existing.mjs') } } },
    env: {},
  });
  assert.equal(existingViaAlias.decision, 'deny');
  assert.match(existingViaAlias.reason || '', /E09/);

  // Negative control 2: creating a NEW non-existent file through symlink alias MUST also block with E09
  const newViaAlias = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'write_file', args: { Path: path.join(repoAlias, 'src', 'brand-new.mjs') } } },
    env: {},
  });
  assert.equal(newViaAlias.decision, 'deny');
  assert.match(newViaAlias.reason || '', /E09/);

  // Positive control: writing inside active worker worktree (even via symlink alias) is allowed
  const wtViaAlias = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'edit_file', args: { Path: path.join(wtAlias, 'src', 'slice.mjs') } } },
    env: {},
  });
  assert.deepEqual(wtViaAlias, { decision: 'allow' });

  // Item 3C: External-repo CLI hints resolve to plugin root or STACKPOWERS_CLI (and stay node bin/sp.mjs inside stackpowers repo)
  assert.equal(resolveSpCliCommand(REPO_ROOT, {}), 'node bin/sp.mjs');
  assert.equal(resolveContractInitCli(REPO_ROOT, {}), 'node bin/sp.mjs');

  const extPluginCmd = resolveSpCliCommand(repo, {});
  assert.notEqual(extPluginCmd, 'node bin/sp.mjs');
  assert.match(extPluginCmd, /bin\/sp\.mjs/);

  const customCliPath = path.join(base, 'custom cli', 'sp.mjs');
  assert.equal(
    resolveSpCliCommand(repo, { STACKPOWERS_CLI: customCliPath }),
    `node "${customCliPath.replace(/\\/g, '/')}"`,
  );

  // Stop & push hooks in external repo emit resolved CLI path (not broken relative node bin/sp.mjs)
  const stopHint = await evaluateGateHook({
    cwd: repo,
    eventName: 'Stop',
    host: 'agy',
    env: { STACKPOWERS_CLI: '/opt/stackpowers/bin/sp.mjs' },
  });
  assert.equal(stopHint.decision, 'continue');
  assert.match(stopHint.reason || '', /node \/opt\/stackpowers\/bin\/sp\.mjs verify run/);
  assert.doesNotMatch(stopHint.reason || '', /"node bin\/sp\.mjs /);

  const pushHint = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main' } } },
    env: {},
  });
  assert.equal(pushHint.decision, 'deny');
  assert.doesNotMatch(pushHint.reason || '', /"node bin\/sp\.mjs /);
  assert.match(pushHint.reason || '', /bin\/sp\.mjs verify run/);

  // contract-init empty prompt hint resolves CLI cleanly in external repo
  const emptyPromptExt = initContract({ prompt: '', repoDir: repo });
  assert.equal(emptyPromptExt.ok, false);
  assert.doesNotMatch(emptyPromptExt.hint, /^node bin\/sp\.mjs /);
  assert.match(emptyPromptExt.hint, /bin\/sp\.mjs contract init/);
});

test('Item 4: evidence.mjs never ignores tracked .stackpowers/ edits and checkpoint/evidence decode UTF-8 quoted paths', (t) => {
  // Unit assertions on isIgnorableUntrackedStateLine
  assert.equal(isIgnorableUntrackedStateLine('?? .stackpowers/receipt.json'), true);
  assert.equal(isIgnorableUntrackedStateLine('?? ".stackpowers/caf\\303\\251.json"'), true);
  for (const tracked of [
    ' M .stackpowers/contract.json',
    'M  .stackpowers/contract.json',
    'MM .stackpowers/contract.json',
    ' D .stackpowers/contract.json',
    'A  .stackpowers/receipt.json',
    'R  .stackpowers/a.json -> .stackpowers/b.json',
    ' M ".stackpowers/caf\\303\\251.json"',
  ]) {
    assert.equal(isIgnorableUntrackedStateLine(tracked), false, `Tracked line must not be ignored: ${tracked}`);
  }

  // Live git repo with core.quotePath=true, tracked .stackpowers/contract.json, and non-ASCII UTF-8 filename
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), '{"id":"tracked-c","revision":1}\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'café.mjs'), 'export const price = 1;\n', 'utf8');
  });
  git(repo, ['config', 'core.quotePath', 'true']);

  // Baseline clean
  assert.equal(probeRepoCleanliness(repo).dirty, false);

  // Untracked control-plane receipt stays clean
  fs.writeFileSync(path.join(repo, '.stackpowers', 'receipt.json'), '{"ok":true}\n', 'utf8');
  assert.equal(probeRepoCleanliness(repo).dirty, false);

  // Modifying TRACKED .stackpowers/contract.json MUST mark repo dirty!
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), '{"id":"tracked-c","revision":2}\n', 'utf8');
  const dirtyTrackedSp = probeRepoCleanliness(repo);
  assert.equal(dirtyTrackedSp.dirty, true, 'Modified tracked .stackpowers/contract.json must be reported dirty');
  assert.ok(dirtyTrackedSp.dirtyFiles.some((l) => l.includes('.stackpowers/contract.json')));

  // Restore tracked .stackpowers/contract.json, then edit UTF-8 src/café.mjs under core.quotePath=true
  git(repo, ['checkout', '--', '.stackpowers/contract.json']);
  fs.writeFileSync(path.join(repo, 'src', 'café.mjs'), 'export const price = 2;\n', 'utf8');
  const utf8State = probeGitState(repo);
  assert.equal(utf8State.dirty, true);
  assert.ok(
    utf8State.dirtyFiles.some((l) => l.includes('src/café.mjs') && !l.includes('\\303\\251')),
    `Expected unquoted UTF-8 path in probeGitState, got: ${JSON.stringify(utf8State.dirtyFiles)}`,
  );

  // ignoreRepoRelPaths matches decoded UTF-8 path accurately
  const ignoredUtf8 = probeGitState(repo, { ignoreRepoRelPaths: ['src/café.mjs'], ignoreCanonicalUntrackedState: true });
  assert.equal(ignoredUtf8.dirty, false, `Expected src/café.mjs to be ignored, got: ${JSON.stringify(ignoredUtf8.dirtyFiles)}`);
});

test('Item 5: contract-init infers polyglot allowed_paths and repo context for Python, Go, Rust, and monorepos without breaking E28', (t) => {
  // 1. Python repo (pyproject.toml + top-level package + tests + sqlalchemy/fastapi)
  const pyDir = makeTempDir(t, 'sp-v0311-py-');
  fs.mkdirSync(path.join(pyDir, 'billing_pkg'), { recursive: true });
  fs.mkdirSync(path.join(pyDir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(pyDir, 'billing_pkg', '__init__.py'), '', 'utf8');
  fs.writeFileSync(
    path.join(pyDir, 'pyproject.toml'),
    '[project]\nname = "billing"\ndependencies = ["fastapi>=0.110", "sqlalchemy>=2.0"]\n',
    'utf8',
  );
  const pyInit = initContract({ prompt: 'Add fast search filter for invoices', repoDir: pyDir, dryRun: true });
  assert.equal(pyInit.ok, true);
  assert.ok(pyInit.contract.scope.allowed_paths.includes('billing_pkg/**'));
  assert.ok(pyInit.contract.scope.allowed_paths.includes('tests/**'));
  assert.ok(pyInit.repo_context.ecosystems.includes('python'));
  assert.ok(pyInit.repo_context.signals.includes('database'));
  assert.ok(pyInit.repo_context.signals.includes('api-or-ui'));
  assert.equal(pyInit.rigor, 'engineered', 'Python DB search feature should escalate rigor per E28');
  assert.doesNotMatch(JSON.stringify(pyInit.contract), /elasticsearch|redis/i);

  // 2. Go repo (go.mod + cmd/ + internal/ + pkg/ + main.go)
  const goDir = makeTempDir(t, 'sp-v0311-go-');
  fs.mkdirSync(path.join(goDir, 'cmd', 'api'), { recursive: true });
  fs.mkdirSync(path.join(goDir, 'internal', 'store'), { recursive: true });
  fs.mkdirSync(path.join(goDir, 'pkg', 'csv'), { recursive: true });
  fs.writeFileSync(path.join(goDir, 'main.go'), 'package main\n', 'utf8');
  fs.writeFileSync(path.join(goDir, 'go.mod'), 'module example.com/app\nrequire github.com/jackc/pgx/v5 v5.5.0\n', 'utf8');
  const goPaths = inferAllowedPaths('Fix CSV writer', goDir);
  assert.ok(goPaths.includes('cmd/**'));
  assert.ok(goPaths.includes('internal/**'));
  assert.ok(goPaths.includes('pkg/**'));
  assert.ok(goPaths.includes('*.go'));
  const goCtx = inspectPolyglotRepo(goDir);
  assert.ok(goCtx.ecosystems.includes('go'));
  assert.ok(goCtx.signals.includes('database'));

  // 3. Rust workspace repo (Cargo.toml + crates/ + benches/ + sqlx)
  const rsDir = makeTempDir(t, 'sp-v0311-rs-');
  fs.mkdirSync(path.join(rsDir, 'crates', 'core'), { recursive: true });
  fs.mkdirSync(path.join(rsDir, 'benches'), { recursive: true });
  fs.writeFileSync(
    path.join(rsDir, 'Cargo.toml'),
    '[workspace]\nmembers = ["crates/*"]\n[workspace.dependencies]\nsqlx = "0.8"\naxum = "0.7"\n',
    'utf8',
  );
  const rsInit = initContract({ prompt: 'Fix query pagination bug', repoDir: rsDir, dryRun: true });
  assert.ok(rsInit.contract.scope.allowed_paths.includes('crates/**'));
  assert.ok(rsInit.contract.scope.allowed_paths.includes('benches/**'));
  assert.ok(rsInit.repo_context.ecosystems.includes('rust'));
  assert.ok(rsInit.repo_context.ecosystems.includes('monorepo'));
  assert.ok(rsInit.repo_context.signals.includes('database'));

  // 4. JS/TS Monorepo (package.json workspaces + packages/ + apps/)
  const monoDir = makeTempDir(t, 'sp-v0311-mono-');
  fs.mkdirSync(path.join(monoDir, 'packages', 'ui'), { recursive: true });
  fs.mkdirSync(path.join(monoDir, 'apps', 'web'), { recursive: true });
  fs.writeFileSync(
    path.join(monoDir, 'package.json'),
    JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*', 'apps/*'] }),
    'utf8',
  );
  const monoInit = initContract({ prompt: 'Fix button alignment', repoDir: monoDir, dryRun: true });
  assert.ok(monoInit.contract.scope.allowed_paths.includes('packages/**'));
  assert.ok(monoInit.contract.scope.allowed_paths.includes('apps/**'));
  assert.ok(monoInit.repo_context.ecosystems.includes('monorepo'));

  // 5. E28 plain JS repo stays verified (no false escalation) and explicit path stays exact
  const plainDir = makeTempDir(t, 'sp-v0311-plain-');
  fs.writeFileSync(path.join(plainDir, 'package.json'), JSON.stringify({ name: 'plain-ui', version: '1.0.0' }), 'utf8');
  const plainSearch = initContract({ prompt: 'Add search bar', repoDir: plainDir, dryRun: true });
  assert.equal(plainSearch.rigor, 'verified');
  assert.deepEqual(inferAllowedPaths('Fix escaping in src/csv.mjs', pyDir), ['src/csv.mjs']);
});

test('store-lock: ABA stale-lock reclaim protects live locks and serializes concurrent contenders', async (t) => {
  const dir = makeTempDir(t, 'sp-aba-lock-');
  const lockPath = path.join(dir, 'shared.lock');
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: 999999, nonce: 'dead-initial', acquired_at: Date.now() - 120_000 }),
    'utf8',
  );

  let activeHolders = 0;
  let maxOverlap = 0;
  let completed = 0;
  await Promise.all(
    Array.from({ length: 8 }, (_, idx) =>
      withFileLock(
        lockPath,
        async () => {
          activeHolders++;
          maxOverlap = Math.max(maxOverlap, activeHolders);
          await new Promise((r) => setTimeout(r, 15));
          assert.equal(fs.existsSync(lockPath), true, `lock must remain intact while holder ${idx} owns it`);
          activeHolders--;
          completed++;
        },
        { leaseMs: 1000, timeoutMs: 10_000, retryMinMs: 5, retryMaxMs: 20 },
      ),
    ),
  );
  assert.equal(completed, 8);
  assert.equal(maxOverlap, 1, 'at most one contender may hold lock at any time');
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
});

test('store-lock: async updateJsonAtomic and appendNdjsonAtomic enforce concurrency, revisions, and seq', async (t) => {
  const dir = makeTempDir(t, 'sp-async-store-');
  const jsonPath = path.join(dir, 'state.json');
  writeJsonAtomicSync(jsonPath, { graph_id: 'g1', graph_revision: 1, count: 0 });

  const updated = await updateJsonAtomic(
    jsonPath,
    async (doc) => {
      await new Promise((r) => setTimeout(r, 10));
      return { ...doc, count: doc.count + 1 };
    },
    { expectedRevision: 1 },
  );
  assert.equal(updated.graph_revision, 2);
  assert.equal(updated.count, 1);

  await assert.rejects(
    () => updateJsonAtomic(jsonPath, (doc) => doc, { expectedRevision: 1 }),
    (err) => err?.code === 'REVISION_CONFLICT' && err.expectedRevision === 1 && err.actualRevision === 2,
  );

  await Promise.all(
    Array.from({ length: 6 }, () =>
      updateJsonAtomic(jsonPath, async (doc) => {
        await new Promise((r) => setTimeout(r, 5));
        return { ...doc, count: doc.count + 1 };
      }),
    ),
  );
  const finalDoc = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.equal(finalDoc.count, 7);
  assert.equal(finalDoc.graph_revision, 8);

  const ledgerPath = path.join(dir, 'events.jsonl');
  fs.writeFileSync(ledgerPath, '{"seq":1,"ts":"2026-01-01T00:00:00Z","kind":"INIT"}\n{"seq":2,"broken', 'utf8');
  const appended = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      appendNdjsonAtomic(ledgerPath, { kind: 'EVENT', idx: i, note: `tok sk-proj-1234567890abcdef123456` }),
    ),
  );
  assert.deepEqual(
    appended.map((r) => r.seq).sort((a, b) => a - b),
    [2, 3, 4, 5, 6],
  );
  for (const rec of appended) {
    assert.match(rec.note, /<REDACTED_KEY>/);
  }
  const parsed = readNdjsonSafe(ledgerPath);
  assert.equal(parsed.corruptLines, 0);
  assert.equal(parsed.records.length, 6);
  assert.equal(parsed.lastSeq, 6);
});
