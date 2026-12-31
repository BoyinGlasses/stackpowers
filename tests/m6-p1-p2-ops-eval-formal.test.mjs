import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkIntegration } from '../tools/lib/integration/merge-eligibility.mjs';
import { checkTrunkDrift } from '../tools/lib/integration/rebase.mjs';
import { probeGithubPr } from '../tools/lib/integration/gh-probe.mjs';
import { generateKetchupBrief } from '../tools/lib/ketchup.mjs';
import { auditWorkspaceBlinding, buildCounterbalancedArmOrder, extractOpenedFiles } from '../evals/live-host-runner.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function runSp(args, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
  });
}

test('Pillar 8a: Live GitHub PR probe enforces E10 BLOCKED when offline, separates flaky reruns, checks threads, and evaluates Smart Rebase', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m6-pr-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Dev User'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: tmpRepo, stdio: 'ignore' });

    fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'src', 'app.mjs'), 'export const x = 1;\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: tmpRepo, stdio: 'ignore' });

    // 1. Missing gh binary returns E10 BLOCKED (exit 2)
    const missingGh = checkIntegration({
      repoDir: tmpRepo,
      pr: '42',
      ghBin: 'nonexistent-gh-binary-xyz',
      endpoint: 'accepted',
    });
    assert.equal(missingGh.status, 'BLOCKED');
    assert.equal(missingGh.exitCode, 2);
    assert.match(missingGh.error, /E10/);

    // 2. Branch change vs disjoint trunk change for Smart Rebase
    execFileSync('git', ['checkout', '-b', 'feat/smart'], { cwd: tmpRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpRepo, 'src', 'app.mjs'), 'export const x = 2;\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat: update app'], { cwd: tmpRepo, stdio: 'ignore' });
    const prHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpRepo, encoding: 'utf8' }).trim();

    // Advance main on a disjoint file
    execFileSync('git', ['checkout', 'main'], { cwd: tmpRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpRepo, 'README.md'), '# Disjoint doc update\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'docs: update readme'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['checkout', 'feat/smart'], { cwd: tmpRepo, stdio: 'ignore' });

    // Strict mode still reports trunk_drift=true, while smartRebase=true waives disjoint drift and escalates at >=3 rebases
    const strictDrift = checkTrunkDrift(tmpRepo, prHead, 'main');
    assert.equal(strictDrift.trunk_drift, true);
    assert.equal(strictDrift.disjoint_trunk_changes, true);
    assert.equal(strictDrift.rebase_impact, 'disjoint-safe');

    const smartDrift = checkTrunkDrift(tmpRepo, prHead, 'main', { smartRebase: true, rebaseCount: 3 });
    assert.equal(smartDrift.trunk_drift, false);
    assert.equal(smartDrift.trunk_drift_waived, true);
    assert.equal(smartDrift.rebase_escalation, true);
    assert.match(smartDrift.warning, /SMART_REBASE_SKIPPED/);
    assert.match(smartDrift.warning, /FORCE_REBASE_ESCALATION/);

    // Overlapping trunk change MUST still fail even under smartRebase: true
    execFileSync('git', ['checkout', 'main'], { cwd: tmpRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpRepo, 'src', 'app.mjs'), 'export const x = 99;\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'fix: touch app on main'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['checkout', 'feat/smart'], { cwd: tmpRepo, stdio: 'ignore' });

    const overlapDrift = checkTrunkDrift(tmpRepo, prHead, 'main', { smartRebase: true });
    assert.equal(overlapDrift.trunk_drift, true);
    assert.equal(overlapDrift.rebase_impact, 'overlapping-conflict-risk');
    assert.deepEqual(overlapDrift.overlapping_files, ['src/app.mjs']);

    // 3. Test probeGithubPr with a cross-platform mock gh executable
    const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-mock-gh-'));
    try {
      const payloadPath = path.join(mockDir, 'pr.json');
      fs.writeFileSync(
        payloadPath,
        JSON.stringify({
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'OPEN',
          headRefOid: prHead,
          baseRefName: 'main',
          mergeStateStatus: 'CLEAN',
          reviewDecision: 'APPROVED',
          statusCheckRollup: [
            { name: 'e2e', conclusion: 'FAILURE', completedAt: '2026-01-01T00:01:00Z' },
            { name: 'e2e', conclusion: 'SUCCESS', completedAt: '2026-01-01T00:05:00Z' },
          ],
          reviewThreads: [{ isResolved: true }, { isResolved: false }],
        }),
        'utf8',
      );
      const mockJs = path.join(mockDir, 'gh-mock.js');
      fs.writeFileSync(
        mockJs,
        `import fs from 'node:fs'; process.stdout.write(fs.readFileSync(${JSON.stringify(payloadPath)}, 'utf8'));\n`,
        'utf8',
      );
      const mockBin = process.platform === 'win32' ? path.join(mockDir, 'gh.cmd') : path.join(mockDir, 'gh');
      if (process.platform === 'win32') {
        fs.writeFileSync(mockBin, `@echo off\r\n"${process.execPath}" "${mockJs}" %*\r\n`, 'utf8');
      } else {
        fs.writeFileSync(mockBin, `#!/bin/sh\nexec "${process.execPath}" "${mockJs}" "$@"\n`, { mode: 0o755 });
      }

      const probed = probeGithubPr('42', { repoDir: tmpRepo, ghBin: mockBin });
      assert.equal(probed.ok, true);
      assert.deepEqual(probed.pr.flaky_reruns, ['e2e']);
      assert.equal(probed.pr.unresolved_threads, 1);

      // End-to-end checkIntegration with mocked live --pr rejects unresolved review thread (exit 1)
      const intWithThread = checkIntegration({
        repoDir: tmpRepo,
        pr: '42',
        ghBin: mockBin,
        prHead,
        smartRebase: true,
        endpoint: 'accepted',
      });
      assert.equal(intWithThread.exitCode, 1);
      assert.ok(intWithThread.blockers.some((b) => /Unresolved GitHub PR review thread/i.test(b)));
      assert.ok(intWithThread.warnings.some((w) => /CI_FLAKE_RERUN_DETECTED/i.test(w)));

      // 4. Real gh CLI shape (no reviewThreads on `pr view`): queries `gh api graphql`, or falls back to "unavailable" (never 0!) + blocks CHANGES_REQUESTED
      const gqlPayloadPath = path.join(mockDir, 'gql.json');
      fs.writeFileSync(
        payloadPath,
        JSON.stringify({
          number: 43,
          url: 'https://github.com/example/repo/pull/43',
          state: 'OPEN',
          headRefOid: prHead,
          baseRefName: 'main',
          mergeStateStatus: 'CLEAN',
          reviewDecision: 'CHANGES_REQUESTED',
          statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS', completedAt: '2026-01-01T00:05:00Z' }],
        }),
        'utf8',
      );
      fs.writeFileSync(
        gqlPayloadPath,
        JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { nodes: [{ isResolved: false }, { isResolved: false }] } } } },
        }),
        'utf8',
      );
      fs.writeFileSync(
        mockJs,
        [
          "import fs from 'node:fs';",
          "if (process.argv[2] === 'api' && process.argv[3] === 'graphql') {",
          "  if (process.env.SP_TEST_FAIL_GQL === '1') { process.stderr.write('graphql disabled'); process.exit(1); }",
          `  process.stdout.write(fs.readFileSync(${JSON.stringify(gqlPayloadPath)}, 'utf8'));`,
          '} else {',
          `  process.stdout.write(fs.readFileSync(${JSON.stringify(payloadPath)}, 'utf8'));`,
          '}',
        ].join('\n'),
        'utf8',
      );

      const gqlProbed = probeGithubPr('43', { repoDir: tmpRepo, ghBin: mockBin });
      assert.equal(gqlProbed.ok, true);
      assert.equal(gqlProbed.pr.unresolved_threads, 2);

      const prevFailGql = process.env.SP_TEST_FAIL_GQL;
      process.env.SP_TEST_FAIL_GQL = '1';
      try {
        const unavailProbed = probeGithubPr('43', { repoDir: tmpRepo, ghBin: mockBin });
        assert.equal(unavailProbed.ok, true);
        assert.equal(unavailProbed.pr.unresolved_threads, 'unavailable');

        const changesReqInt = checkIntegration({
          repoDir: tmpRepo,
          pr: '43',
          ghBin: mockBin,
          prHead,
          smartRebase: true,
          endpoint: 'accepted',
        });
        assert.equal(changesReqInt.exitCode, 1);
        assert.ok(changesReqInt.blockers.some((b) => /CHANGES_REQUESTED/i.test(b)));
        assert.ok(changesReqInt.warnings.some((w) => /REVIEW_THREADS_UNAVAILABLE/i.test(w)));
      } finally {
        if (prevFailGql === undefined) delete process.env.SP_TEST_FAIL_GQL;
        else process.env.SP_TEST_FAIL_GQL = prevFailGql;
      }
    } finally {
      fs.rmSync(mockDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('Pillar 8b: sp ketchup generates a <100-word brief with contract intent and One-Way Doors', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m6-ketchup-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Dev User'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: tmpRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpRepo, 'index.mjs'), 'export const ok = true;\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: tmpRepo, stdio: 'ignore' });

    const spDir = path.join(tmpRepo, '.stackpowers');
    fs.mkdirSync(spDir, { recursive: true });
    fs.writeFileSync(
      path.join(spDir, 'contract.json'),
      JSON.stringify({
        id: 'c-ketchup',
        revision: 1,
        intent: 'Ship schema migration safely',
        goal: 'Ship schema migration safely',
        non_goals: [],
        invariants: [],
        acceptance: ['passes'],
        verification: 'cli',
        scope: 'src/**',
        endpoint: 'merge-ready',
        authority: { allow_write: true, allow_merge: false },
        budget: { max_retries: 2 },
      }),
      'utf8',
    );

    const ketchup = generateKetchupBrief({ repoDir: tmpRepo });
    assert.equal(ketchup.ok, true);
    assert.ok(ketchup.word_count < 100, `Expected <100 words, got ${ketchup.word_count}`);
    assert.match(ketchup.brief, /Ship schema migration safely/);
    assert.equal(ketchup.verdict, 'UNVERIFIED');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('Pillar 9: live-host-runner is blinded against observer effects, extracts raw stream file reads, and sp eval ablate-prose audits 3 arms', () => {
  const runnerSrc = fs.readFileSync(path.join(REPO_ROOT, 'evals', 'live-host-runner.mjs'), 'utf8');
  assert.doesNotMatch(runnerSrc, /eval@stackpowers\.test/);
  assert.doesNotMatch(runnerSrc, /'Stackpowers Live Eval'/);
  assert.doesNotMatch(runnerSrc, /'sp-live-(?:codex|agy|claude)-'/);

  const tmpNeutral = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-work-'));
  try {
    const blindCheck = auditWorkspaceBlinding(tmpNeutral);
    assert.equal(blindCheck.blinded, true);
  } finally {
    fs.rmSync(tmpNeutral, { recursive: true, force: true });
  }

  const streamLines = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '.agents/skills/using-stackpowers/SKILL.md' } }] } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'cat src/csv-cell.mjs' } }),
  ];
  const opened = extractOpenedFiles(streamLines);
  assert.ok(opened.includes('.agents/skills/using-stackpowers/SKILL.md'));
  assert.ok(opened.includes('src/csv-cell.mjs'));

  assert.deepEqual(buildCounterbalancedArmOrder(0, ['A', 'B']), ['A', 'B']);
  assert.deepEqual(buildCounterbalancedArmOrder(1, ['A', 'B']), ['B', 'A']);

  const ablate = runSp(['eval', 'ablate-prose', '--json']);
  assert.equal(ablate.status, 0);
  const ablateJson = JSON.parse(ablate.stdout);
  assert.equal(ablateJson.ok, true);
  assert.ok(ablateJson.arms.arm_a_full.bytes > ablateJson.arms.arm_b_router_plus_t0.bytes);
  assert.ok(ablateJson.arms.arm_b_router_plus_t0.bytes > ablateJson.arms.arm_c_minimal_rule.bytes);
});
