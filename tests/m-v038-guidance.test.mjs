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
const GATE_HOOK = path.join(REPO_ROOT, 'hooks', 'gate-hook.mjs');

const TEST_GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Stackpowers Test',
  GIT_AUTHOR_EMAIL: 'test@stackpowers.local',
  GIT_COMMITTER_NAME: 'Stackpowers Test',
  GIT_COMMITTER_EMAIL: 'test@stackpowers.local',
};

function makeTempDir(t, prefix = 'sp-v038-guidance-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runSp(args, cwd = REPO_ROOT) {
  const proc = spawnSync(process.execPath, [SP_CLI, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout = String(proc.stdout || '');
  const stderr = String(proc.stderr || '');
  let json = null;
  try {
    json = JSON.parse(stdout);
  } catch {
    json = null;
  }
  return { status: proc.status ?? 1, stdout, stderr, json };
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: TEST_GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initTempGitRepo(dir, files = { 'src/app.mjs': 'export const ok = true;\n' }) {
  fs.mkdirSync(dir, { recursive: true });
  runGit(dir, ['init', '-b', 'main']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-m', 'chore: initial commit']);
  return runGit(dir, ['rev-parse', 'HEAD']);
}

test('S (E23): all 11 route links in routes.md resolve to existing playbooks', () => {
  const routesPath = path.join(REPO_ROOT, 'skills', 'using-stackpowers', 'references', 'routes.md');
  const text = fs.readFileSync(routesPath, 'utf8');
  const links = [...text.matchAll(/\| \[`([^`]+)`\]\(([^)]+)\) \|/g)];

  assert.equal(links.length, 11, `Expected 11 route matrix links, found ${links.length}`);
  const expectedRoutes = [
    'investigation',
    'bug-fix',
    'feature',
    'refactor',
    'performance',
    'verifier-maintenance',
    'review-only',
    'pr-finishing',
    'autonomous-run',
    'program-orchestration',
    'workflow-eval',
  ];
  assert.deepEqual(
    links.map((m) => m[1]),
    expectedRoutes,
  );

  for (const [, routeId, relTarget] of links) {
    const absTarget = path.resolve(path.dirname(routesPath), relTarget);
    assert.ok(absTarget.startsWith(REPO_ROOT), `Route ${routeId} link escapes repo root: ${relTarget}`);
    assert.equal(fs.existsSync(absTarget), true, `Missing route playbook for ${routeId}: ${relTarget}`);
    assert.equal(path.basename(absTarget), `route-${routeId}.md`);
  }
});

test('S (E12/E15): review without an active contract stays read-only without creating state', (t) => {
  const repoDir = makeTempDir(t, 'sp-v038-review-nocontract-');
  initTempGitRepo(repoDir);

  const preflight = runSp(
    ['route-preflight', '--prompt', 'Review this diff read-only for bugs', '--repo', repoDir, '--json'],
    repoDir,
  );
  assert.equal(preflight.status, 0, preflight.stdout + preflight.stderr);
  assert.equal(preflight.json?.route, 'review-only');
  assert.equal(preflight.json?.endpoint, 'review');
  assert.equal(preflight.json?.write_allowed, false);

  // Even without --dry-run, read-only review must never initialize .stackpowers/
  const initRes = runSp(
    ['contract', 'init', '--prompt', 'Review this diff read-only for bugs', '--repo', repoDir, '--json'],
    repoDir,
  );
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);
  assert.equal(initRes.json?.saved, false);
  assert.equal(initRes.json?.contract?.endpoint, 'review');
  assert.equal(initRes.json?.contract?.authority?.allow_write, false);
  assert.equal(fs.existsSync(path.join(repoDir, '.stackpowers')), false);

  // Gate hook with no active contract leaves host policy in control and writes nothing
  const hookProc = spawnSync(process.execPath, [GATE_HOOK, '--event', 'PreToolUse'], {
    cwd: repoDir,
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      cwd: repoDir,
      tool_input: { file_path: path.join(repoDir, 'src', 'app.mjs'), content: 'export const ok = false;\n' },
    }),
    encoding: 'utf8',
  });
  assert.equal(hookProc.status, 0, hookProc.stdout + hookProc.stderr);
  assert.deepEqual(JSON.parse(hookProc.stdout.trim()), {});
  assert.equal(fs.existsSync(path.join(repoDir, '.stackpowers')), false);

  // Invoking scope review / gate evaluate without a contract exits 2 and creates no files
  const scopeMissing = runSp(
    ['scope', 'review', '--contract', '.stackpowers/contract.json', '--repo', repoDir, '--json'],
    repoDir,
  );
  assert.equal(scopeMissing.status, 2);
  assert.match(scopeMissing.json?.error || '', /File not found/i);

  const gateMissing = runSp(
    [
      'gate',
      'evaluate',
      '--contract',
      '.stackpowers/contract.json',
      '--receipt',
      '.stackpowers/receipt.json',
      '--repo',
      repoDir,
      '--json',
    ],
    repoDir,
  );
  assert.equal(gateMissing.status, 2);
  assert.match(gateMissing.json?.error || '', /File not found/i);
  assert.equal(fs.existsSync(path.join(repoDir, '.stackpowers')), false);

  // Guidance gates both commands on contract/receipt existence
  const reviewPlaybook = fs.readFileSync(path.join(REPO_ROOT, 'playbooks', 'route-review-only.md'), 'utf8');
  const reviewSkill = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'review-work', 'SKILL.md'), 'utf8');
  assert.match(reviewPlaybook, /no active contract exists, skip `sp scope review` and `sp gate evaluate`/i);
  assert.match(reviewSkill, /no contract exists, skip both without creating `\.stackpowers\/contract\.json`/i);
});

test('S (E06/E31): formal statechart-check replay requires --require-replay and a valid --replay-driver', (t) => {
  const tmpDir = makeTempDir(t, 'sp-v038-formal-replay-');
  const modelPath = path.join(tmpDir, 'model.json');
  fs.writeFileSync(
    modelPath,
    JSON.stringify(
      {
        initial: 'INIT',
        states: [
          { id: 'INIT', label: 'Init' },
          { id: 'LOCKED', label: 'Locked', terminal: false },
          { id: 'UNSAFE', label: 'Unsafe', invariant_violation: true },
          { id: 'DONE', label: 'Done', terminal: true },
        ],
        transitions: [
          { from: 'INIT', to: 'LOCKED', event: 'acquire' },
          { from: 'INIT', to: 'UNSAFE', event: 'bypass' },
          { from: 'INIT', to: 'DONE', event: 'finish' },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  // Without --require-replay or --replay-driver, diagram fidelity passes but reachable UNSAFE fails soundness (exit 1)
  const unguarded = runSp(['verify', 'statechart-check', '--model', modelPath, '--json'], tmpDir);
  assert.equal(unguarded.status, 1);
  assert.equal(unguarded.json?.verdict, 'FAIL');
  assert.equal(unguarded.json?.diagram_fidelity, 'PRESERVED');
  assert.equal(unguarded.json?.soundness_verdict, 'UNSOUND');
  assert.equal(unguarded.json?.runtime_replay_required, true);
  assert.equal(unguarded.json?.runtime_replayed, false);

  // With --require-replay and missing --replay-driver: fails closed with exit 2
  const reqNoDriver = runSp(
    ['verify', 'statechart-check', '--model', modelPath, '--require-replay', '--json'],
    tmpDir,
  );
  assert.equal(reqNoDriver.status, 2);
  assert.equal(reqNoDriver.json?.verdict, 'PRESERVATION_VIOLATION');
  assert.ok(
    (reqNoDriver.json?.violations || []).some((v) => v.code === 'COUNTEREXAMPLE_REPLAY_REQUIRED'),
    `Expected COUNTEREXAMPLE_REPLAY_REQUIRED: ${reqNoDriver.stdout}`,
  );

  // With nonexistent --replay-driver file: fails closed with exit 2 BLOCKED
  const missingDriver = runSp(
    [
      'verify',
      'statechart-check',
      '--model',
      modelPath,
      '--replay-driver',
      path.join(tmpDir, 'does-not-exist.mjs'),
      '--require-replay',
      '--json',
    ],
    tmpDir,
  );
  assert.equal(missingDriver.status, 2);
  assert.equal(missingDriver.json?.verdict, 'BLOCKED');
  assert.match(missingDriver.json?.error || '', /Replay driver file not found/i);

  // Positive control: real driver reads SP_COUNTEREXAMPLES_JSON and exits 0 -> PASS with runtime_replayed: true
  const driverPath = path.join(tmpDir, 'replay-driver.mjs');
  fs.writeFileSync(
    driverPath,
    [
      'const traces = JSON.parse(process.env.SP_COUNTEREXAMPLES_JSON || "[]");',
      'if (!Array.isArray(traces) || traces.length === 0) process.exit(1);',
      'process.stdout.write(JSON.stringify({ replayed: traces.length }));',
      '',
    ].join('\n'),
    'utf8',
  );
  const replayed = runSp(
    [
      'verify',
      'statechart-check',
      '--model',
      modelPath,
      '--replay-driver',
      driverPath,
      '--require-replay',
      '--json',
    ],
    tmpDir,
  );
  assert.equal(replayed.status, 1, replayed.stdout + replayed.stderr);
  assert.equal(replayed.json?.verdict, 'FAIL');
  assert.equal(replayed.json?.diagram_fidelity, 'PRESERVED');
  assert.equal(replayed.json?.soundness_verdict, 'UNSOUND');
  assert.equal(replayed.json?.runtime_replayed, true);

  // Playbook documents --replay-driver, --require-replay, SP_COUNTEREXAMPLES_JSON, and dry-run/omit caveat
  const formalPlaybook = fs.readFileSync(path.join(REPO_ROOT, 'playbooks', 'formal-verification.md'), 'utf8');
  assert.match(formalPlaybook, /--replay-driver <path>/);
  assert.match(formalPlaybook, /--require-replay/);
  assert.match(formalPlaybook, /SP_COUNTEREXAMPLES_JSON/);
  assert.match(formalPlaybook, /runtime_replayed: false/);
});

test('S (E22/E23): corrected CLI examples in docs/integrations/playbooks/skills/adapters pass without exit-2 usage errors', (t) => {
  const tmpDir = makeTempDir(t, 'sp-v038-cli-examples-');
  const repoDir = path.join(tmpDir, 'repo');

  // 2-commit repo for fault-probe --mode base-red, scope review, gate evaluate, integration audit
  initTempGitRepo(repoDir, {
    'src/calc.mjs': 'export function add(a, b) { return a - b; }\n',
    'verify/check.mjs': [
      "import assert from 'node:assert/strict';",
      "import { add } from '../src/calc.mjs';",
      'assert.strictEqual(add(2, 3), 5);',
      '',
    ].join('\n'),
    'verify/bad-input.json': '{"broken":true}\n',
  });
  fs.writeFileSync(path.join(repoDir, 'src', 'calc.mjs'), 'export function add(a, b) { return a + b; }\n', 'utf8');
  runGit(repoDir, ['add', 'src/calc.mjs']);
  runGit(repoDir, ['commit', '-m', 'fix: add numbers correctly']);
  const headSha = runGit(repoDir, ['rev-parse', 'HEAD']);

  // 1. integrations/{README,database,forge-github-gitlab}.md -> route-preflight with --prompt
  const rpRepo = runSp(['route-preflight', '--prompt', 'Inspect DB schema', '--repo', repoDir, '--json'], repoDir);
  assert.equal(rpRepo.status, 0, rpRepo.stdout + rpRepo.stderr);

  // 2. docs/host-compatibility.md & adapters/{MATRIX,codex/README}.md -> route-preflight with --prompt & --host
  for (const host of ['cursor', 'opencode', 'codex']) {
    const rpHost = runSp(['route-preflight', '--prompt', 'fix bug', '--host', host, '--json'], repoDir);
    assert.equal(rpHost.status, 0, `host=${host}: ${rpHost.stdout + rpHost.stderr}`);
  }

  // 3. playbooks/route-bug-fix.md -> verify fault-probe --driver <path> --mode base-red --repo <dir> --json
  const fp = runSp(
    ['verify', 'fault-probe', '--driver', 'verify/check.mjs', '--mode', 'base-red', '--repo', repoDir, '--json'],
    repoDir,
  );
  assert.equal(fp.status, 0, fp.stdout + fp.stderr);
  assert.equal(fp.json?.verdict, 'PASS');

  // 4. playbooks/route-verifier-maintenance.md -> verify run --driver <path> --negative-control <path> --repo <dir> --dry-run --json
  const vr = runSp(
    [
      'verify',
      'run',
      '--driver',
      'verify/check.mjs',
      '--negative-control',
      'verify/bad-input.json',
      '--repo',
      repoDir,
      '--dry-run',
      '--json',
    ],
    repoDir,
  );
  assert.equal(vr.status, 0, vr.stdout + vr.stderr);

  // 5. lenses/scope-integrity.md -> scope review --contract <path> --repo <dir> --json
  const contractPath = path.join(tmpDir, 'contract.json');
  fs.writeFileSync(
    contractPath,
    JSON.stringify(
      {
        id: 'calc-fix',
        revision: 1,
        intent: 'Fix add helper',
        goal: 'Return sum in src/calc.mjs',
        non_goals: ['Extra math modules'],
        invariants: ['add(2, 3) === 5'],
        acceptance: ['verify/check.mjs exits 0'],
        verification: { strategy: 'cli', driver: 'node verify/check.mjs', independent_required: false },
        scope: { allowed_paths: ['src/calc.mjs'], forbidden_abstractions: [] },
        endpoint: 'implement-and-verify',
        authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'w1' },
        budget: { max_retries: 2, stop_on_blocked: true },
        owner: 'w1',
      },
      null,
      2,
    ),
    'utf8',
  );
  const sr = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json'], repoDir);
  assert.equal(sr.status, 0, sr.stdout + sr.stderr);

  // 6. skills/execute-work/SKILL.md -> gate evaluate --contract <path> --receipt <path> --history <path>
  const logPath = path.join(tmpDir, 'verify.log');
  fs.writeFileSync(logPath, 'Assertion failed\n', 'utf8');
  const receiptPath = path.join(tmpDir, 'receipt.json');
  const receiptRes = runSp(
    [
      'evidence',
      'create',
      '--contract-id',
      'calc-fix',
      '--contract-revision',
      '1',
      '--repo',
      repoDir,
      '--verifier-id',
      'calc-check',
      '--verifier-path',
      path.join(repoDir, 'verify', 'check.mjs'),
      '--scenario',
      'add-sum',
      '--command',
      'node verify/check.mjs',
      '--exit-status',
      '1',
      '--expected',
      '5',
      '--observed',
      '-1',
      '--artifacts',
      logPath,
      '--verdict',
      'FAIL',
      '--actor',
      'verifier-1',
      '--base-dir',
      tmpDir,
      '--out',
      receiptPath,
      '--json',
    ],
    repoDir,
  );
  assert.equal(receiptRes.status, 0, receiptRes.stdout + receiptRes.stderr);

  const historyPath = path.join(tmpDir, 'history.json');
  fs.writeFileSync(
    historyPath,
    JSON.stringify([
      { gate: 'calc-check', premise: 'wrong-operator', verdict: 'FAIL', attempt: 1 },
      { gate: 'calc-check', premise: 'wrong-operator', verdict: 'FAIL', attempt: 2 },
    ]),
    'utf8',
  );
  const ge = runSp(
    [
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--history',
      historyPath,
      '--repo',
      repoDir,
      '--base-dir',
      tmpDir,
      '--json',
    ],
    repoDir,
  );
  // Must evaluate (exit 1 FAIL with E03_SAME_PREMISE_LOOP), not exit 2 missing-flag usage error
  assert.equal(ge.status, 1, ge.stdout + ge.stderr);
  assert.equal(ge.json?.action_required, 'attack-the-premise');

  // 7. skills/finish-work/SKILL.md & playbooks/route-pr-finishing.md -> integration check, babysit, and audit require --repo
  const shipContractPath = path.join(tmpDir, 'ship-contract.json');
  fs.writeFileSync(
    shipContractPath,
    JSON.stringify(
      {
        id: 'calc-ship',
        revision: 1,
        intent: 'Prepare calc fix PR for merge',
        goal: 'Verify add fix and prepare PR for merge',
        non_goals: ['Extra math modules'],
        invariants: ['add(2, 3) === 5'],
        acceptance: ['verify/check.mjs exits 0'],
        verification: { strategy: 'cli', driver: 'node verify/check.mjs', independent_required: false },
        scope: { allowed_paths: ['src/calc.mjs'], forbidden_abstractions: [] },
        endpoint: 'merge-ready',
        authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'w1' },
        budget: { max_retries: 2, stop_on_blocked: true },
        owner: 'w1',
      },
      null,
      2,
    ),
    'utf8',
  );
  const passReceiptPath = path.join(tmpDir, 'pass-receipt.json');
  const passReceiptRes = runSp(
    [
      'evidence',
      'create',
      '--contract-id',
      'calc-ship',
      '--contract-revision',
      '1',
      '--repo',
      repoDir,
      '--verifier-id',
      'calc-check',
      '--verifier-path',
      path.join(repoDir, 'verify', 'check.mjs'),
      '--scenario',
      'add-sum',
      '--command',
      'node verify/check.mjs',
      '--exit-status',
      '0',
      '--expected',
      '5',
      '--observed',
      '5',
      '--artifacts',
      logPath,
      '--verdict',
      'PASS',
      '--actor',
      'verifier-1',
      '--base-dir',
      tmpDir,
      '--out',
      passReceiptPath,
      '--json',
    ],
    repoDir,
  );
  assert.equal(passReceiptRes.status, 0, passReceiptRes.stdout + passReceiptRes.stderr);

  const ciPassPath = path.join(tmpDir, 'ci-pass.json');
  fs.writeFileSync(
    ciPassPath,
    JSON.stringify(
      {
        status: 'passing',
        head_sha: headSha,
        checks: [{ name: 'unit', status: 'pass' }],
      },
      null,
      2,
    ),
    'utf8',
  );

  for (const sub of ['check', 'babysit']) {
    const withRepo = runSp(
      [
        'integration',
        sub,
        '--repo',
        repoDir,
        '--trunk',
        'main',
        '--endpoint',
        'merge-ready',
        '--ci',
        ciPassPath,
        '--contract',
        shipContractPath,
        '--receipt',
        passReceiptPath,
        '--base-dir',
        tmpDir,
        '--json',
      ],
      repoDir,
    );
    assert.equal(withRepo.status, 0, `integration ${sub} with --repo: ${withRepo.stdout + withRepo.stderr}`);
    assert.equal(withRepo.json?.ready, true);
    assert.equal(withRepo.json?.status, 'READY');

    const withoutRepo = runSp(
      [
        'integration',
        sub,
        '--trunk',
        'main',
        '--endpoint',
        'merge-ready',
        '--ci',
        ciPassPath,
        '--contract',
        shipContractPath,
        '--receipt',
        passReceiptPath,
        '--base-dir',
        tmpDir,
        '--json',
      ],
      repoDir,
    );
    assert.notEqual(withoutRepo.status, 0, `integration ${sub} without --repo must not pass`);
    assert.equal(withoutRepo.json?.ready, false);
  }

  const audit = runSp(
    ['integration', 'audit', '--repo', repoDir, '--trunk', 'main', '--merge-sha', headSha, '--json'],
    repoDir,
  );
  assert.equal(audit.status, 0, audit.stdout + audit.stderr);
  assert.equal(audit.json?.merged_into_trunk, true);

  // 8. Guard against regressing back to broken missing-flag doc examples
  const docAssertions = [
    ['integrations/README.md', /route-preflight --prompt "<task>" --json/, /route-preflight --json/],
    ['integrations/database.md', /route-preflight --prompt "<task>" --repo <dir> --json/, /route-preflight --repo <dir> --json/],
    ['integrations/forge-github-gitlab.md', /route-preflight --prompt "<task>" --repo <dir> --json/, /route-preflight --repo <dir> --json/],
    ['playbooks/route-bug-fix.md', /verify fault-probe --driver <path> --mode base-red --repo <dir> --json/, /verify fault-probe --mode base-red`/],
    ['playbooks/route-verifier-maintenance.md', /verify run --driver <path> --negative-control <path>/, /verify run --negative-control`/],
    ['lenses/scope-integrity.md', /scope review --contract <path> --repo <dir> --json/, /scope review --json/],
    ['skills/execute-work/SKILL.md', /gate evaluate --contract <path> --receipt <path> --history <path>/, /gate evaluate --history <path>/],
    ['skills/finish-work/SKILL.md', /integration babysit --repo <dir> \[--pr <num\|url>\]/, /integration babysit \[--pr/],
    ['skills/finish-work/SKILL.md', /integration check --repo <dir> \[--pr <num\|url>\] \[--smart-rebase\]/, /integration check \[--pr/],
    ['skills/finish-work/SKILL.md', /integration audit --repo <dir> --trunk <ref> --merge-sha <sha>/, /integration audit --merge-sha <sha>/],
    ['playbooks/route-pr-finishing.md', /integration audit --repo <dir> --trunk <ref> --merge-sha <sha>/, /integration audit --merge-sha <sha>/],
    ['docs/host-compatibility.md', /route-preflight --prompt "<task>" --host cursor/, /route-preflight --host cursor/],
    ['adapters/codex/README.md', /route-preflight --prompt "<task>" --host codex/, /route-preflight --host codex/],
    ['adapters/MATRIX.md', /route-preflight --prompt "<task>" --host cursor/, /route-preflight --host (?:cursor|opencode)/],
  ];
  for (const [relPath, mustMatch, mustNotMatch] of docAssertions) {
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    assert.match(content, mustMatch, `${relPath} missing expected fixed CLI example`);
    assert.doesNotMatch(content, mustNotMatch, `${relPath} still contains broken missing-flag CLI example`);
  }
});
