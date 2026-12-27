import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bisectPolluter, computeMaxBisectRuns } from '../tools/lib/verifier/bisect-polluter.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempDir(prefix, t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runSp(args, cwd = REPO_ROOT) {
  const proc = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 60_000,
  });
  let json = null;
  try {
    json = JSON.parse(proc.stdout.trim());
  } catch {
    // non-JSON output
  }
  return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr, json };
}

function createDiskPollutionSuite(t, { count = 10, polluterIndices = [6], targetAlwaysFails = false } = {}) {
  const repo = makeTempDir('sp-bisect-disk-', t);
  const testsDir = path.join(repo, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  const polluterSet = new Set(polluterIndices);

  for (let i = 0; i < count; i++) {
    const id = String(i).padStart(2, '0');
    const isPolluter = polluterSet.has(i);
    const body = isPolluter
      ? [
          "import test from 'node:test';",
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          `test('candidate ${id} writes shared state', () => {`,
          "  const p = path.join(process.cwd(), '.shared-state.json');",
          "  const prev = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : { writers: [] };",
          `  prev.writers.push(${i});`,
          "  fs.writeFileSync(p, JSON.stringify(prev), 'utf8');",
          '});',
          '',
        ].join('\n')
      : [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          `test('candidate ${id} clean', () => { assert.equal(1 + 1, 2); });`,
          '',
        ].join('\n');
    fs.writeFileSync(path.join(testsDir, `t${id}.test.mjs`), body, 'utf8');
  }

  const requiredWriters = polluterIndices.length > 1 ? polluterIndices.length : 1;
  const targetBody = targetAlwaysFails
    ? [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('target fails alone', () => { assert.fail('broken in isolation'); });",
        '',
      ].join('\n')
    : [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "test('target expects clean shared state', () => {",
        "  const p = path.join(process.cwd(), '.shared-state.json');",
        '  let writers = [];',
        '  try {',
        '    if (fs.existsSync(p)) {',
        "      writers = JSON.parse(fs.readFileSync(p, 'utf8')).writers || [];",
        '    }',
        '  } finally {',
        '    fs.rmSync(p, { force: true });',
        '  }',
        `  assert.ok(writers.length < ${requiredWriters}, 'shared state polluted by: ' + writers.join(','));`,
        '});',
        '',
      ].join('\n');
  fs.writeFileSync(path.join(testsDir, 'target.test.mjs'), targetBody, 'utf8');
  return repo;
}

function createInProcessPollutionSuite(t, { count = 12, polluterIndex = 3 } = {}) {
  const repo = makeTempDir('sp-bisect-mem-', t);
  const testsDir = path.join(repo, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  const candidateRelPaths = [];

  for (let i = 0; i < count; i++) {
    const id = String(i).padStart(2, '0');
    const rel = `tests/c${id}.test.mjs`;
    candidateRelPaths.push(rel);
    const body =
      i === polluterIndex
        ? [
            "import test from 'node:test';",
            `test('candidate ${id} mutates global and env', () => {`,
            "  globalThis.__SP_SHARED_CACHE__ = 'corrupted';",
            "  process.env.SP_LEAKED_FLAG = '1';",
            '});',
            '',
          ].join('\n')
        : [
            "import test from 'node:test';",
            "import assert from 'node:assert/strict';",
            `test('candidate ${id} isolated', () => { assert.equal(2 * 2, 4); });`,
            '',
          ].join('\n');
    fs.writeFileSync(path.join(repo, rel), body, 'utf8');
  }

  fs.writeFileSync(
    path.join(testsDir, 'target.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('target expects clean globals and env', () => {",
      '  assert.equal(globalThis.__SP_SHARED_CACHE__, undefined);',
      '  assert.equal(process.env.SP_LEAKED_FLAG, undefined);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  return { repo, candidateRelPaths };
}

test('m-v200: sp verify bisect-polluter CLI isolates polluter #6 in 10-file suite in O(log N) runs', (t) => {
  const repo = createDiskPollutionSuite(t, { count: 10, polluterIndices: [6] });
  const res = runSp([
    'verify',
    'bisect-polluter',
    '--target',
    'tests/target.test.mjs',
    '--dir',
    'tests',
    '--repo',
    repo,
    '--json',
  ]);

  assert.equal(res.status, 0, `unexpected failure: ${res.stdout}\n${res.stderr}`);
  assert.ok(res.json, 'expected valid JSON output');
  assert.equal(res.json.ok, true);
  assert.equal(res.json.verdict, 'FOUND');
  assert.equal(res.json.polluter, 'tests/t06.test.mjs');
  assert.equal(res.json.polluter_index, 6);
  assert.equal(res.json.candidate_count, 10);
  assert.equal(res.json.complexity, 'O(log N)');

  const maxAllowed = computeMaxBisectRuns(10); // 2 + ceil(log2(10)) + 1 = 7
  assert.ok(
    res.json.runs_executed <= maxAllowed,
    `expected O(log N) <= ${maxAllowed} runs for N=10, got ${res.json.runs_executed}`,
  );
  assert.ok(res.json.runs_executed < 10, `expected fewer than linear N=10 runs, got ${res.json.runs_executed}`);
});

test('m-v200: bisect-polluter isolates in-process global/env polluter with --candidates and {files} template', (t) => {
  const { repo, candidateRelPaths } = createInProcessPollutionSuite(t, { count: 12, polluterIndex: 3 });

  const res = bisectPolluter({
    target: 'tests/target.test.mjs',
    candidates: candidateRelPaths.join(','),
    cmd: 'node --test --test-isolation=none --test-concurrency=1 {files}',
    repoDir: repo,
  });

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.verdict, 'FOUND');
  assert.equal(res.exitCode, 0);
  assert.equal(res.polluter, 'tests/c03.test.mjs');
  assert.equal(res.polluter_index, 3);
  assert.equal(res.candidate_count, 12);

  const maxAllowed = computeMaxBisectRuns(12); // 2 + 4 + 1 = 7
  assert.ok(res.runs_executed <= maxAllowed, `expected <= ${maxAllowed} runs, got ${res.runs_executed}`);
});

test('m-v200: supports --dry-run and classifies TARGET_FAILS_ALONE, NO_POLLUTION, and INCONCLUSIVE', (t) => {
  // 1. Dry run
  const cleanRepo = createDiskPollutionSuite(t, { count: 8, polluterIndices: [] });
  const dry = runSp([
    'verify',
    'bisect-polluter',
    '--target',
    'tests/target.test.mjs',
    '--dir',
    'tests',
    '--repo',
    cleanRepo,
    '--dry-run',
    '--json',
  ]);
  assert.equal(dry.status, 0);
  assert.equal(dry.json.verdict, 'DRY_RUN');
  assert.equal(dry.json.dry_run, true);
  assert.equal(dry.json.candidate_count, 8);
  assert.equal(dry.json.planned_max_runs, computeMaxBisectRuns(8));
  assert.deepEqual(dry.json.runs, []);
  assert.equal(dry.json.candidates.includes('tests/target.test.mjs'), false);

  // 2. NO_POLLUTION
  const noPoll = bisectPolluter({ target: 'tests/target.test.mjs', dir: 'tests', repoDir: cleanRepo });
  assert.equal(noPoll.ok, false);
  assert.equal(noPoll.verdict, 'NO_POLLUTION');
  assert.equal(noPoll.exitCode, 1);
  assert.equal(noPoll.runs_executed, 2);

  // 3. TARGET_FAILS_ALONE
  const brokenRepo = createDiskPollutionSuite(t, { count: 8, polluterIndices: [], targetAlwaysFails: true });
  const alone = bisectPolluter({ target: 'tests/target.test.mjs', dir: 'tests', repoDir: brokenRepo });
  assert.equal(alone.ok, false);
  assert.equal(alone.verdict, 'TARGET_FAILS_ALONE');
  assert.equal(alone.exitCode, 1);
  assert.equal(alone.runs_executed, 1);

  // 4. INCONCLUSIVE (requires BOTH #2 and #6 together; neither single file pollutes alone)
  const multiRepo = createDiskPollutionSuite(t, { count: 8, polluterIndices: [2, 6] });
  const inc = bisectPolluter({ target: 'tests/target.test.mjs', dir: 'tests', repoDir: multiRepo });
  assert.equal(inc.ok, false);
  assert.equal(inc.verdict, 'INCONCLUSIVE');
  assert.equal(inc.exitCode, 1);
  assert.equal(inc.polluter, null);
});

test('m-v200: rejects shell injection, raw shells, eval flags, and invalid CLI flag combinations', (t) => {
  const repo = createDiskPollutionSuite(t, { count: 4, polluterIndices: [1] });

  for (const badCmd of [
    'node --test; echo pwned',
    'node --test && echo pwned',
    'sh -c node',
    'cmd /c echo hi',
    'pwsh -Command echo hi',
    'node -e process.exit(0)',
    'node --import ./evil.mjs --test',
  ]) {
    const res = bisectPolluter({
      target: 'tests/target.test.mjs',
      dir: 'tests',
      cmd: badCmd,
      repoDir: repo,
    });
    assert.equal(res.ok, false, `expected rejection for cmd: ${badCmd}`);
    assert.equal(res.exitCode, 2, `expected exitCode 2 for cmd: ${badCmd}`);
    assert.equal(res.code, 'E15_SHELL_VERIFIER_FORBIDDEN', `unexpected code for ${badCmd}: ${res.code}`);
  }

  // Missing --target
  const missingTarget = runSp(['verify', 'bisect-polluter', '--dir', 'tests', '--repo', repo, '--json']);
  assert.equal(missingTarget.status, 2);
  assert.equal(missingTarget.json.ok, false);

  // Neither --candidates nor --dir
  const missingPool = runSp(['verify', 'bisect-polluter', '--target', 'tests/target.test.mjs', '--repo', repo, '--json']);
  assert.equal(missingPool.status, 2);
  assert.equal(missingPool.json.ok, false);

  // Both --candidates and --dir
  const bothPool = runSp([
    'verify',
    'bisect-polluter',
    '--target',
    'tests/target.test.mjs',
    '--dir',
    'tests',
    '--candidates',
    'tests/t00.test.mjs',
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(bothPool.status, 2);
  assert.equal(bothPool.json.ok, false);

  // Unknown flag
  const unknownFlag = runSp([
    'verify',
    'bisect-polluter',
    '--target',
    'tests/target.test.mjs',
    '--dir',
    'tests',
    '--bogus',
    '1',
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(unknownFlag.status, 2);
  assert.equal(unknownFlag.json.code, 'E06_UNKNOWN_FLAG');
});
