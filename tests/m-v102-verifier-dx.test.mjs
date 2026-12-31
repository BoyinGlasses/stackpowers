import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkFreshness } from '../tools/lib/evidence/freshness.mjs';
import { evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { detectSurfaceWeakening } from '../tools/lib/diff-core.mjs';
import { handleMcpRequest } from '../tools/lib/mcp/handlers.mjs';
import * as verifierBarrel from '../tools/lib/verifier-runner.mjs';
import { parseSafeCommandForm, resolveContractDriverOptions } from '../tools/lib/verifier/command-form.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';
import { buildContractFixture, makeTempDir, makeTempGitRepo, writeJson } from './e2e/_helpers.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeContract(overrides = {}) {
  return buildContractFixture({
    id: 'v102-verifier-dx',
    endpoint: 'merge-ready',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'owner-1' },
    ...overrides,
  });
}

function writeStubBin(binDir, name, jsBody) {
  fs.mkdirSync(binDir, { recursive: true });
  const scriptPath = path.join(binDir, `stub-${name}.cjs`);
  fs.writeFileSync(scriptPath, jsBody, 'utf8');
  if (process.platform === 'win32') {
    fs.writeFileSync(
      path.join(binDir, `${name}.cmd`),
      `@echo off\r\n"${process.execPath}" "%~dp0stub-${name}.cjs" %*\r\n`,
      'utf8',
    );
  } else {
    const shPath = path.join(binDir, name);
    fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
    fs.chmodSync(shPath, 0o755);
  }
}

function writeLocalNodeBin(repoDir, name, jsBody) {
  const binDir = path.join(repoDir, 'node_modules', '.bin');
  writeStubBin(binDir, name, jsBody);
}

async function callMcp(name, args) {
  const res = await handleMcpRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return {
    isError: Boolean(res?.result?.isError),
    payload: JSON.parse(res.result.content[0].text),
  };
}

function makeDiff(file, removed, added) {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,${Math.max(1, removed.length)} +1,${Math.max(1, added.length)} @@`,
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
  ].join('\n');
}

test('v1.0.2 DX: node --test bare, directory, multi-file, and safe-flag forms pass CLI, freshness, gate, and MCP', async (t) => {
  const repo = makeTempGitRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'tests', 'alpha.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('alpha ok', () => assert.equal(1 + 1, 2));\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'tests', 'beta.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('beta ok', () => assert.equal(2 + 2, 4));\n",
      'utf8',
    );
  }, { t });

  const commands = [
    'node --test',
    'node --test tests/',
    'node --test tests/alpha.test.mjs tests/beta.test.mjs',
    'node --test --test-name-pattern alpha tests/',
  ];

  for (const cmd of commands) {
    const parsed = parseSafeCommandForm(cmd.split(/\s+/));
    assert.equal(parsed?.kind, 'polyglot', `${cmd}: ${JSON.stringify(parsed)}`);
    const opts = resolveContractDriverOptions(cmd);
    assert.equal(opts.error, undefined, `${cmd}: ${JSON.stringify(opts)}`);
    assert.deepEqual(opts.verifySpec, { command: 'node', args: cmd.split(/\s+/).slice(1) });

    const contract = makeContract({ verification: { strategy: 'node test', driver: cmd } });
    writeJson(path.join(repo, '.stackpowers', 'contract.json'), contract);

    // Direct runVerifier (works even with empty PATH since node uses process.execPath)
    const run = runVerifier({ driverPath: cmd, contract, repoDir: repo, extraEnv: { PATH: '' } });
    assert.equal(run.verdict, 'PASS', `CLI ${cmd}: ${JSON.stringify(run)}`);
    assert.equal(run.receipt.command, cmd);
    assert.equal(checkFreshness({ receipt: run.receipt, contract, repoDir: repo }).fresh, true, `freshness ${cmd}`);
    assert.equal(evaluateGate({ contract, receipt: run.receipt, repoDir: repo, baseDir: repo }).verdict, 'PASS', `gate ${cmd}`);

    // MCP sp_verify_run
    const mcpRes = await callMcp('sp_verify_run', { repo_dir: repo });
    assert.equal(mcpRes.isError, false, `MCP ${cmd}: ${JSON.stringify(mcpRes)}`);
    assert.equal(mcpRes.payload.verdict, 'PASS', `MCP ${cmd}: ${JSON.stringify(mcpRes.payload)}`);
    assert.equal(mcpRes.payload.receipt.command, cmd);
    assert.equal(
      evaluateGate({ contract, receipt: mcpRes.payload.receipt, repoDir: repo, baseDir: repo }).verdict,
      'PASS',
      `MCP gate ${cmd}`,
    );
  }
});

test('v1.0.2 DX: pnpm, yarn, bun, deno, jest, playwright test, and uv run pytest work via CLI, freshness, gate, and MCP', async (t) => {
  const repo = makeTempGitRepo((dir) => {
    fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.gitignore'), '.stackpowers/\nnode_modules/\n', 'utf8');
  }, { t });

  const stubDir = makeTempDir('sp-v102-stubs-', { t });
  const passBody = 'console.log(JSON.stringify({ verdict: "PASS", observed: process.argv.slice(2).join(" ") }));\n';
  for (const bin of ['pnpm', 'yarn', 'bun', 'deno', 'uv']) {
    writeStubBin(stubDir, bin, passBody);
  }

  // Local node_modules/.bin shims for jest and playwright (must unwrap cleanly without PATH or shell)
  writeLocalNodeBin(
    repo,
    'jest',
    'console.log(JSON.stringify({ verdict: "PASS", observed: "jest:" + process.argv.slice(2).join(" ") }));\n',
  );
  writeLocalNodeBin(
    repo,
    'playwright',
    'if (process.argv[2] !== "test") process.exit(1);\nconsole.log(JSON.stringify({ verdict: "PASS", observed: "pw:" + process.argv.slice(2).join(" ") }));\n',
  );

  // Local runners (must run with PATH: '')
  const localCommands = [
    'jest',
    'jest --ci',
    'npx jest',
    'npx --no-install jest --ci',
    'playwright test',
    'playwright test --grep smoke',
    'npx playwright test',
    'npx --no-install playwright test --grep smoke',
  ];
  for (const cmd of localCommands) {
    const contract = makeContract({ verification: { strategy: 'local', driver: cmd } });
    writeJson(path.join(repo, '.stackpowers', 'contract.json'), contract);

    const run = runVerifier({ driverPath: cmd, contract, repoDir: repo, extraEnv: { PATH: '' } });
    assert.equal(run.verdict, 'PASS', `local ${cmd}: ${JSON.stringify(run)}`);
    assert.equal(run.receipt.command, cmd);
    assert.equal(checkFreshness({ receipt: run.receipt, contract, repoDir: repo }).fresh, true, `freshness ${cmd}`);
    assert.equal(evaluateGate({ contract, receipt: run.receipt, repoDir: repo, baseDir: repo }).verdict, 'PASS', `gate ${cmd}`);

    const mcpRes = await callMcp('sp_verify_run', { repo_dir: repo });
    assert.equal(mcpRes.isError, false, `MCP ${cmd}: ${JSON.stringify(mcpRes)}`);
    assert.equal(mcpRes.payload.verdict, 'PASS', `MCP ${cmd}: ${JSON.stringify(mcpRes.payload)}`);
  }

  // PATH-based polyglot runners (pnpm, yarn, bun, deno, uv run pytest)
  const pathCommands = [
    'pnpm test',
    'pnpm t',
    'pnpm run test:unit',
    'yarn test',
    'yarn run test:unit',
    'bun test',
    'bun test tests/',
    'deno test',
    'deno test --allow-read',
    'uv run pytest',
    'uv run pytest -q',
  ];
  const prevPath = process.env.PATH;
  const prevPathWin = process.env.Path;
  const stubbedPath = `${stubDir}${path.delimiter}${prevPath || prevPathWin || ''}`;
  process.env.PATH = stubbedPath;
  if (process.platform === 'win32') process.env.Path = stubbedPath;
  try {
    for (const cmd of pathCommands) {
      const contract = makeContract({ verification: { strategy: 'polyglot', driver: cmd } });
      const run = runVerifier({ driverPath: cmd, contract, repoDir: repo, extraEnv: { PATH: stubDir, Path: stubDir } });
      assert.equal(run.verdict, 'PASS', `PATH ${cmd}: ${JSON.stringify(run)}`);
      assert.equal(run.receipt.command, cmd);
      assert.equal(checkFreshness({ receipt: run.receipt, contract, repoDir: repo }).fresh, true, `freshness ${cmd}`);
      assert.equal(evaluateGate({ contract, receipt: run.receipt, repoDir: repo, baseDir: repo }).verdict, 'PASS', `gate ${cmd}`);

      // MCP resolver must resolve and execute against stubbed PATH without E06_UNRESOLVED_DRIVER
      const opts = resolveContractDriverOptions(cmd);
      assert.equal(opts.error, undefined, `resolveContractDriverOptions ${cmd}: ${JSON.stringify(opts)}`);
      writeJson(path.join(repo, '.stackpowers', 'contract.json'), contract);
      const mcpRes = await callMcp('sp_verify_run', { repo_dir: repo });
      assert.notEqual(mcpRes.payload.code, 'E06_UNRESOLVED_DRIVER', `MCP ${cmd}: ${JSON.stringify(mcpRes.payload)}`);
      assert.equal(mcpRes.isError, false, `MCP ${cmd}: ${JSON.stringify(mcpRes)}`);
      assert.equal(mcpRes.payload.verdict, 'PASS', `MCP ${cmd}: ${JSON.stringify(mcpRes.payload)}`);
    }
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (process.platform === 'win32') {
      if (prevPathWin === undefined) delete process.env.Path;
      else process.env.Path = prevPathWin;
    }
  }
});

test('v1.0.2 security: rejects eval/preload flags, unsafe subcommands, and shell metacharacters across all runners', async (t) => {
  const repo = makeTempGitRepo((dir) => {
    fs.writeFileSync(path.join(dir, 'README.md'), '# sec\n', 'utf8');
  }, { t });

  const forbidden = [
    'node --test -e process.exit(0)',
    'node --test --eval=1',
    'node --test -p 1',
    'node --test --print 1',
    'node --test -r ./evil.js',
    'node --test --require ./evil.js',
    'node --test --import ./evil.mjs',
    'node --test --loader ./evil.mjs',
    'node --test --test-global-setup ./evil.mjs',
    'deno test --eval 1',
    'deno eval 1',
    'bun test -e 1',
    'bun -e 1',
    'bun run build',
    'pnpm run build',
    'yarn run build',
    'npx playwright install',
    'playwright install',
    'uv run python -c 1',
    'pnpm test && echo pwned',
    'yarn test; id',
    'bun test | cat',
    'deno test $(whoami)',
    'jest > out.txt',
    'playwright test `id`',
    'uv run pytest && id',
    'node --test tests/ && id',
  ];

  for (const bad of forbidden) {
    const res = runVerifier({ driverPath: bad, contract: makeContract(), repoDir: repo });
    assert.equal(res.verdict, 'BLOCKED', `driverPath=${bad}: ${JSON.stringify(res)}`);
    assert.equal(res.exitCode, 2, bad);
    assert.equal(res.code, 'E15_SHELL_VERIFIER_FORBIDDEN', `driverPath=${bad}: ${JSON.stringify(res)}`);

    const opts = resolveContractDriverOptions(bad);
    assert.ok(opts.error, `resolveContractDriverOptions must reject ${bad}: ${JSON.stringify(opts)}`);

    writeJson(
      path.join(repo, '.stackpowers', 'contract.json'),
      makeContract({ verification: { strategy: 'cli', driver: bad } }),
    );
    const mcpRes = await callMcp('sp_verify_run', { repo_dir: repo });
    assert.equal(mcpRes.isError, true, `MCP must reject ${bad}: ${JSON.stringify(mcpRes)}`);
  }
});

test('v1.0.2 diff/surface: Prettier multi-line deepStrictEqual & expect.toEqual do not false-positive REMOVED_ASSERTIONS', () => {
  const multiDeepStrict = makeDiff(
    'tests/prettier-deep.test.mjs',
    [
      'assert.strictEqual(actual.a, 1);',
      'assert.strictEqual(actual.b, 2);',
      'assert.strictEqual(actual.c, 3);',
    ],
    [
      'assert.deepStrictEqual(',
      '  actual,',
      '  {',
      '    a: 1,',
      '    b: 2,',
      '    c: 3,',
      '  },',
      ');',
    ],
  );
  const deepRes = detectSurfaceWeakening(multiDeepStrict);
  assert.equal(deepRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), false, JSON.stringify(deepRes));
  assert.equal(deepRes.weakened, false, JSON.stringify(deepRes));

  const multiExpect = makeDiff(
    'tests/prettier-expect.test.mjs',
    [
      'expect(actual.a).toBe(1);',
      'expect(actual.b).toBe(2);',
      'expect(actual.c).toBe(3);',
    ],
    [
      'expect(actual).toEqual({',
      '  a: 1,',
      '  b: 2,',
      '  c: 3,',
      '});',
    ],
  );
  const expRes = detectSurfaceWeakening(multiExpect);
  assert.equal(expRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), false, JSON.stringify(expRes));
  assert.equal(expRes.weakened, false, JSON.stringify(expRes));

  // Real assertion removal STILL triggers REMOVED_ASSERTIONS (4 assertions -> 2 properties)
  const realRemoval = makeDiff(
    'tests/real-drop.test.mjs',
    [
      'assert.strictEqual(actual.a, 1);',
      'assert.strictEqual(actual.b, 2);',
      'assert.strictEqual(actual.c, 3);',
      'assert.strictEqual(actual.d, 4);',
    ],
    [
      'assert.deepStrictEqual(',
      '  actual,',
      '  {',
      '    a: 1,',
      '    b: 2,',
      '  },',
      ');',
    ],
  );
  const dropRes = detectSurfaceWeakening(realRemoval);
  assert.equal(dropRes.weakened, true);
  assert.equal(dropRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), true, JSON.stringify(dropRes));

  // Trivial tautology alongside multi-line assertion is still caught and not double-bonused
  const withTrivial = makeDiff(
    'tests/trivial-mix.test.mjs',
    [
      'assert.strictEqual(actual.a, 1);',
      'assert.strictEqual(actual.b, 2);',
      'assert.strictEqual(actual.c, 3);',
    ],
    [
      'assert.ok(true);',
      'assert.deepStrictEqual(',
      '  actual,',
      '  {',
      '    a: 1,',
      '    b: 2,',
      '  },',
      ');',
    ],
  );
  const trivRes = detectSurfaceWeakening(withTrivial);
  assert.equal(trivRes.weakened, true);
  assert.equal(trivRes.findings.some((f) => f.type === 'TRIVIAL_ASSERTION'), true, JSON.stringify(trivRes));
  assert.equal(trivRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), true, JSON.stringify(trivRes));
});

test('v1.0.2 frame-task SKILL.md documents all 7 contract init flags and out-of-band revise/close within <=75 lines', () => {
  const skillPath = path.join(REPO_ROOT, 'skills', 'frame-task', 'SKILL.md');
  const text = fs.readFileSync(skillPath, 'utf8');
  const lines = text.split(/\r?\n/);
  assert.ok(lines.length <= 75, `frame-task SKILL.md has ${lines.length} lines (>75)`);
  assert.ok(Buffer.byteLength(text, 'utf8') <= 4800, 'frame-task SKILL.md exceeds 4800 bytes');
  for (const flag of [
    '--route',
    '--endpoint',
    '--allow-paths',
    '--denied-paths',
    '--driver',
    '--rigor',
    '--save-readonly',
  ]) {
    assert.ok(text.includes(flag), `frame-task SKILL.md missing ${flag}`);
  }
  assert.match(text, /sp contract revise/);
  assert.match(text, /sp contract close/);
  assert.match(text, /out-of-band/i);
  assert.match(text, /blocked in agent hooks/i);
});

test('v1.0.2 monolith split: verifier-runner barrel preserves exports and all submodules stay <=600 LOC', () => {
  const expectedExports = [
    'checkVerifierDrift',
    'declaredSurfaces',
    'parseSafeCommandForm',
    'resolveContractDriverOptions',
    'runSurfaces',
    'runVerifier',
    'runVerifierAsync',
    'surfaceContract',
    'validateVerifierOutPath',
  ];
  assert.deepEqual(Object.keys(verifierBarrel).sort(), expectedExports);

  const verifierDir = path.join(REPO_ROOT, 'tools', 'lib', 'verifier');
  const files = [
    path.join(REPO_ROOT, 'tools', 'lib', 'verifier-runner.mjs'),
    ...fs.readdirSync(verifierDir).filter((f) => f.endsWith('.mjs')).map((f) => path.join(verifierDir, f)),
  ];
  assert.ok(files.length >= 6, `Expected focused verifier submodules, got ${files.length}`);
  for (const file of files) {
    const loc = fs.readFileSync(file, 'utf8').split(/\r?\n/).length;
    assert.ok(loc <= 600, `${path.relative(REPO_ROOT, file)} has ${loc} LOC (>600)`);
  }
});
