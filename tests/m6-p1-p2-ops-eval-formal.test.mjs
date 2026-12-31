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
import { computeReadyQueue, detectWaitVsStall, holdGraph, transitionTask } from '../tools/lib/task-graph.mjs';
import { generateKetchupBrief } from '../tools/lib/ketchup.mjs';
import { checkStatechartPreservation } from '../tools/lib/statechart-check.mjs';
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

test('Pillar 8b: Andon sp graph hold freezes DAG to zero-writes, logs decisions.tsv, checks side-effect liveness, and generates <100-word sp ketchup', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m6-andon-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Dev User'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: tmpRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpRepo, 'index.mjs'), 'export const ok = true;\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: tmpRepo, stdio: 'ignore' });

    const spDir = path.join(tmpRepo, '.stackpowers');
    fs.mkdirSync(spDir, { recursive: true });
    const graphPath = path.join(spDir, 'task-graph.json');
    const initialGraph = {
      graph_id: 'g-andon',
      contract_ref: '.stackpowers/contract.json',
      nodes: [
        {
          id: 't1',
          title: 'Slice 1',
          state: 'READY',
          owner: null,
          branch: 'main',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: null,
          invalidated_by: [],
        },
      ],
    };
    fs.writeFileSync(graphPath, JSON.stringify(initialGraph, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(spDir, 'contract.json'),
      JSON.stringify({
        id: 'c-andon',
        revision: 1,
        intent: 'Ship multi-slice migration safely',
        goal: 'Ship multi-slice migration safely',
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

    // Pull Andon cord
    const holdRes = holdGraph({
      graphPath,
      repoDir: tmpRepo,
      reason: 'Systemic schema breakage detected',
    });
    assert.equal(holdRes.ok, true);
    assert.equal(holdRes.held, true);
    assert.deepEqual(holdRes.ready, []);

    const readyWhileHeld = computeReadyQueue(holdRes.graph, { repoDir: tmpRepo });
    assert.deepEqual(readyWhileHeld.ready, []);

    // Write transition blocked while held
    const blockedTx = transitionTask({
      graphPath,
      repoDir: tmpRepo,
      id: 't1',
      to: 'RUNNING',
      owner: 'w1',
    });
    assert.equal(blockedTx.ok, false);
    assert.equal(blockedTx.exitCode, 2);
    assert.match(blockedTx.error, /ANDON_HOLD_ACTIVE/);

    // Verify decisions.tsv recorded ANDON_HOLD
    const tsvPath = path.join(spDir, 'runs', 'decisions.tsv');
    assert.equal(fs.existsSync(tsvPath), true);
    assert.match(fs.readFileSync(tsvPath, 'utf8'), /ANDON_HOLD/);

    // sp ketchup emits <100-word brief with One-Way Doors
    const ketchup = generateKetchupBrief({ repoDir: tmpRepo });
    assert.equal(ketchup.ok, true);
    assert.ok(ketchup.word_count < 100, `Expected <100 words, got ${ketchup.word_count}`);
    assert.equal(ketchup.hold_active, true);
    assert.ok(ketchup.one_way_doors.some((d) => /Andon HOLD active/i.test(d)));

    // Release Andon cord -> ready queue restored
    const relCli = runSp(['graph', 'hold', '--graph', graphPath, '--repo', tmpRepo, '--release', '--json']);
    assert.equal(relCli.status, 0);
    const relJson = JSON.parse(relCli.stdout);
    assert.equal(relJson.held, false);
    assert.deepEqual(relJson.ready, ['t1']);

    // Side-effect liveness: stale heartbeat timestamp, but fresh git commit on branch -> classified ACTIVE
    const staleHbGraph = {
      graph_id: 'g-live',
      contract_ref: '.stackpowers/contract.json',
      nodes: [
        {
          ...initialGraph.nodes[0],
          state: 'RUNNING',
          owner: 'w1',
          last_heartbeat_at: new Date(Date.now() - 600000).toISOString(),
        },
      ],
    };
    const liveness = detectWaitVsStall(staleHbGraph, { stallThresholdMs: 300000, repoDir: tmpRepo });
    assert.equal(liveness.stalled.length, 0);
    assert.equal(liveness.active.length, 1);
    assert.equal(liveness.active[0].liveness_source, 'physical-side-effect');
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

test('Pillar 10: sp verify statechart-check returns exit 2 when Mermaid hides invariant violations, deadlocks, or Lean 4 sorry holes', () => {
  const model = {
    initial: 'Idle',
    states: [
      { id: 'Idle', label: 'Idle' },
      { id: 'Authorized', label: 'Authorized' },
      { id: 'StuckLock', label: 'Stuck Lock' },
      { id: 'DoubleSpend', label: 'Double Spend', invariant_violation: true },
      { id: 'Settled', label: 'Settled', terminal: true },
    ],
    transitions: [
      { from: 'Idle', to: 'Authorized', event: 'authenticate' },
      { from: 'Authorized', to: 'Settled', event: 'capture' },
      { from: 'Authorized', to: 'StuckLock', event: 'network_drop' },
      { from: 'Authorized', to: 'DoubleSpend', event: 'race_replay' },
    ],
  };

  // 1. Auto-compiled Mermaid preserves DEADLOCK and INVARIANT_VIOLATION (diagram fidelity = PRESERVED),
  //    while reachable invariant violation forbids PASS (soundness = UNSOUND, verdict = FAIL, exit 1)
  const compiled = checkStatechartPreservation({ model });
  assert.equal(compiled.exitCode, 1);
  assert.equal(compiled.verdict, 'FAIL');
  assert.equal(compiled.diagram_fidelity, 'PRESERVED');
  assert.equal(compiled.diagram_preserved, true);
  assert.equal(compiled.soundness_verdict, 'UNSOUND');
  assert.equal(compiled.model_sound, false);
  assert.ok(compiled.deadlocks.includes('StuckLock'));
  assert.ok(compiled.invariant_violations.includes('DoubleSpend'));
  assert.equal(compiled.runtime_replay_required, true);
  assert.ok(compiled.counterexamples.length >= 2);

  // Verify self-compiled Mermaid preserves diagram fidelity while keeping unsound model FAIL (exit 1)
  const selfChecked = checkStatechartPreservation({ model, mermaidText: compiled.mermaid });
  assert.equal(selfChecked.diagram_fidelity, 'PRESERVED');
  assert.equal(selfChecked.diagram_preserved, true);
  assert.equal(selfChecked.exitCode, 1);
  assert.equal(selfChecked.verdict, 'FAIL');

  // 2. Dishonest Mermaid diagram hiding DoubleSpend and StuckLock MUST exit 2
  const dishonestMermaid = [
    'stateDiagram-v2',
    '  [*] --> Idle',
    '  Idle --> Authorized : authenticate',
    '  Authorized --> Settled : capture',
    '  Settled --> [*]',
  ].join('\n');
  const hiddenRes = checkStatechartPreservation({ model, mermaidText: dishonestMermaid });
  assert.equal(hiddenRes.exitCode, 2);
  assert.equal(hiddenRes.verdict, 'PRESERVATION_VIOLATION');
  assert.ok(hiddenRes.violations.some((v) => v.code === 'HIDDEN_INVARIANT_VIOLATION'));
  assert.ok(hiddenRes.violations.some((v) => v.code === 'HIDDEN_DEADLOCK_STATE'));

  // 3. Lean 4 model with unproved sorry hole MUST exit 2 via CLI
  const tmpLean = path.join(os.tmpdir(), `sp-lean-sorry-${process.pid}.lean`);
  try {
    fs.writeFileSync(
      tmpLean,
      [
        'inductive EscrowState where',
        '  | Pending',
        '  | Released',
        '',
        'theorem no_double_release : True := by',
        '  sorry',
      ].join('\n'),
      'utf8',
    );
    const cliLean = runSp(['verify', 'statechart-check', '--model', tmpLean, '--json']);
    assert.equal(cliLean.status, 1);
    const leanJson = JSON.parse(cliLean.stdout);
    assert.equal(leanJson.verdict, 'FAIL');
    assert.equal(leanJson.soundness_verdict, 'UNSOUND');
    assert.ok(leanJson.proof_holes.includes('sorry'));
  } finally {
    fs.rmSync(tmpLean, { force: true });
  }

  // 4. Partial-hiding attacks: tagging 1 of 2 bad states, disguising state ID `invalid_tx` as "Safe", or hiding custom axiom behind `sorry` MUST exit 2
  const twoBadModel = {
    initial: 'Idle',
    proof_holes: ['sorry', 'axiom:forged_sig'],
    states: [
      { id: 'Idle', label: 'Idle' },
      { id: 'BadOne', label: 'Bad One', invariant_violation: true },
      { id: 'invalid_tx', label: 'Invalid Tx', invariant_violation: true },
      { id: 'Done', label: 'Done', terminal: true },
    ],
    transitions: [
      { from: 'Idle', to: 'BadOne', event: 'e1' },
      { from: 'Idle', to: 'invalid_tx', event: 'e2' },
      { from: 'Idle', to: 'Done', event: 'ok' },
    ],
  };
  const partialHideMermaid = [
    'stateDiagram-v2',
    '  [*] --> Idle',
    '  state "Bad One [INVARIANT_VIOLATION]" as BadOne',
    '  state "All Safe" as invalid_tx',
    '  Idle --> BadOne : e1',
    '  Idle --> invalid_tx : e2',
    '  Idle --> Done : ok',
    '  Done --> [*]',
    '  note right of Idle',
    '    UNPROVED_PROOF_HOLES: sorry',
    '  end note',
  ].join('\n');
  const partialRes = checkStatechartPreservation({ model: twoBadModel, mermaidText: partialHideMermaid });
  assert.equal(partialRes.exitCode, 2);
  assert.ok(partialRes.violations.some((v) => v.code === 'HIDDEN_INVARIANT_VIOLATION' && v.state === 'invalid_tx'));
  assert.ok(partialRes.violations.some((v) => v.code === 'HIDDEN_PROOF_HOLE' && v.holes.includes('axiom:forged_sig')));

  // 5. --require-replay blocks until --replay-driver replays shortest counterexample trace on real code
  const unReplayed = checkStatechartPreservation({ model, requireReplay: true });
  assert.equal(unReplayed.exitCode, 2);
  assert.ok(unReplayed.violations.some((v) => v.code === 'COUNTEREXAMPLE_REPLAY_REQUIRED'));

  const replayDriver = path.join(os.tmpdir(), `sp-replay-${process.pid}.mjs`);
  try {
    fs.writeFileSync(
      replayDriver,
      'const cx = JSON.parse(process.env.SP_COUNTEREXAMPLES_JSON || "[]"); if (cx.length < 2) process.exit(1); process.exit(0);\n',
      'utf8',
    );
    const replayed = checkStatechartPreservation({ model, replayDriverPath: replayDriver, requireReplay: true });
    assert.equal(replayed.diagram_fidelity, 'PRESERVED');
    assert.equal(replayed.runtime_replayed, true);
    assert.equal(replayed.exitCode, 1);
    assert.equal(replayed.verdict, 'FAIL');
  } finally {
    fs.rmSync(replayDriver, { force: true });
  }
});
