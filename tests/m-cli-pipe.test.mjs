import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/sp.mjs', import.meta.url));

async function readSlowly(args, expectedExit) {
  const child = spawn(process.execPath, [cli, ...args, '--json'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 20000,
  });
  let stdout = '';
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (part) => { stderr += part; });
  child.stdout.setEncoding('utf8').on('data', (part) => {
    if (!stdout) {
      // Let the pipe fill before consuming the rest of a large response.
      child.stdout.pause();
      setTimeout(() => child.stdout.resume(), 50);
    }
    stdout += part;
  });
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null);
  assert.equal(code, expectedExit, stderr);
  assert.equal(stderr, '');
  assert.ok(stdout.endsWith('\n'), `Incomplete CLI response: ${Buffer.byteLength(stdout)} bytes`);
  return JSON.parse(stdout);
}

for (const [id, code] of [['E01', 0], ['UNIMPLEMENTED', 1]]) {
  test(`eval run preserves full JSON on a slow pipe with exit ${code}`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-pipe-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'evals'));
    const title = 'ngữ cảnh '.repeat(32768);
    fs.writeFileSync(path.join(root, 'evals', 'scenarios.json'),
      JSON.stringify({ scenarios: [{ id, title, tiers: ['M1'] }] }));

    const result = await readSlowly(['eval', 'run', '--root', root, '--tier', 'M1'], code);
    assert.equal(result.exitCode, code);
    assert.equal(result.ok, code === 0);
    assert.equal(result.total, 1);
    assert.equal(result.failed, code);
    assert.equal(result.results[0].eval_id, id);
    assert.equal(result.results[0].title, title);
    assert.equal(result.results[0].verdict, code === 0 ? 'PASS' : 'FAIL');
  });
}

test('CLI help and invalid nested flags stop dispatch before a write', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-pipe-args-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const args = ['contract', 'init', '--repo', root, '--prompt', 'Fix typo in README',
    '--out', path.join(root, 'contract.json')];

  const help = await readSlowly([...args, '--help'], 0);
  assert.equal(help.command, 'contract');
  const error = await readSlowly([...args, '--owner'], 2);
  assert.equal(error.ok, false);
  assert.match(error.error, /--owner requires a non-empty value/);
  assert.deepEqual(fs.readdirSync(root), []);
});
