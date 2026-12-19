import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EXCERPT_MAX_BYTES, storeBlob, tailExcerpt } from '../tools/lib/blob-store.mjs';
import { containsRawCredentials } from '../tools/lib/store-lock.mjs';

const GH_TOKEN = `ghp_${'A1b2C3d4'.repeat(4)}`;

function bigOutput() {
  const line = 'x'.repeat(60) + '\n';
  return `${line.repeat(2200)}token=${GH_TOKEN}\n${line.repeat(2200)}FAILED: expected 1 got 2\n`;
}

test('storeBlob keeps full redacted bytes at a content address and returns a bounded tail', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-blob-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const raw = bigOutput();
  assert.ok(Buffer.byteLength(raw) > 256 * 1024);

  const res = storeBlob(repo, raw);
  assert.match(res.blob_sha256, /^[a-f0-9]{64}$/);
  assert.equal(res.blob_path, `.stackpowers/runs/blobs/${res.blob_sha256}.log`);
  assert.equal(res.reused, false);

  const stored = fs.readFileSync(path.join(repo, res.blob_path));
  assert.equal(stored.length, res.bytes);
  assert.equal(crypto.createHash('sha256').update(stored).digest('hex'), res.blob_sha256);
  const text = stored.toString('utf8');
  assert.equal(text.includes(GH_TOKEN), false, 'secret must be scrubbed before write');
  assert.match(text, /<REDACTED_GH_TOKEN>/);
  assert.equal(text, raw.replace(GH_TOKEN, '<REDACTED_GH_TOKEN>'), 'every other byte is preserved');

  assert.ok(Buffer.byteLength(res.excerpt) <= EXCERPT_MAX_BYTES);
  assert.match(res.excerpt, /FAILED: expected 1 got 2\n$/);
});

test('storeBlob deduplicates identical output without growing the store', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-blob-dup-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const first = storeBlob(repo, bigOutput());
  const dir = path.join(repo, '.stackpowers', 'runs', 'blobs');
  const before = fs.readdirSync(dir);
  const mtime = fs.statSync(path.join(repo, first.blob_path)).mtimeMs;

  const second = storeBlob(repo, Buffer.from(bigOutput(), 'utf8'));
  assert.equal(second.reused, true);
  assert.equal(second.blob_sha256, first.blob_sha256);
  assert.deepEqual(fs.readdirSync(dir), before);
  assert.equal(fs.statSync(path.join(repo, first.blob_path)).mtimeMs, mtime);
});

test('storeBlob hashes the redacted text, so differing secrets share one blob', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-blob-sec-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const a = storeBlob(repo, `auth ${GH_TOKEN}\n`);
  const b = storeBlob(repo, `auth ghp_${'Z9y8X7w6'.repeat(4)}\n`);
  assert.equal(a.blob_sha256, b.blob_sha256);
  assert.equal(b.reused, true);
});

test('tailExcerpt never splits a multi-byte character', () => {
  const text = 'é'.repeat(5000);
  const tail = tailExcerpt(text, 4095);
  assert.ok(Buffer.byteLength(tail) <= 4095);
  assert.equal(tail.includes('\uFFFD'), false);
  assert.equal(tailExcerpt('short'), 'short');
});

test('storeBlob rejects a missing repository directory', () => {
  assert.throws(() => storeBlob('', 'x'), TypeError);
  assert.throws(() => storeBlob(null, 'x'), TypeError);
});

test('sp verify run offloads 256 KB output into a redacted deduplicated blob with bounded receipt/JSON', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-blob-e2e-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'verify'), { recursive: true });
  const contract = {
    id: 'blob-e2e',
    revision: 1,
    intent: 'verify bounded blob offloading',
    goal: 'verify bounded blob offloading',
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    scope: { allowed_paths: ['**'] },
  };
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  fs.writeFileSync(
    path.join(repo, 'verify', 'noisy.mjs'),
    `const tok = 'ghp_' + 'A1b2C3d4'.repeat(4);\nprocess.stdout.write('line-'.repeat(55000) + 'secret=' + tok + '\\nTAIL_MARKER_OK\\n');\nprocess.exitCode = 1;\n`,
    'utf8',
  );
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

  const spBin = path.resolve('bin/sp.mjs');
  const runOnce = (outName) => {
    const outPath = path.join(repo, '.stackpowers', outName);
    let rawStdout = '';
    let status = 0;
    try {
      rawStdout = execFileSync(process.execPath, [spBin, 'verify', 'run', '--repo', repo, '--contract', path.join(repo, '.stackpowers', 'contract.json'), '--driver', 'verify/noisy.mjs', '--out', outPath, '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      status = err.status ?? 1;
      rawStdout = String(err.stdout || '');
    }
    return { status, rawStdout, json: JSON.parse(rawStdout), receiptRaw: fs.readFileSync(outPath, 'utf8') };
  };

  const r1 = runOnce('r1.receipt.json');
  assert.equal(r1.status, 1);
  assert.ok(Buffer.byteLength(r1.rawStdout, 'utf8') < 8 * 1024, `CLI JSON too large: ${Buffer.byteLength(r1.rawStdout, 'utf8')}`);
  assert.ok(Buffer.byteLength(r1.receiptRaw, 'utf8') < 8 * 1024, `Receipt too large: ${Buffer.byteLength(r1.receiptRaw, 'utf8')}`);
  const receipt = JSON.parse(r1.receiptRaw);
  assert.match(receipt.blob_sha256, /^[0-9a-f]{64}$/);
  assert.equal(receipt.blob_path, `.stackpowers/runs/blobs/${receipt.blob_sha256}.log`);
  assert.match(receipt.failure_excerpt, /TAIL_MARKER_OK/);
  assert.equal(receipt.failure_excerpt.includes(GH_TOKEN), false);
  const blobContent = fs.readFileSync(path.join(repo, receipt.blob_path), 'utf8');
  assert.ok(Buffer.byteLength(blobContent, 'utf8') > 256 * 1024);
  assert.equal(blobContent.includes(GH_TOKEN), false);
  assert.match(blobContent, /<REDACTED_GH_TOKEN>/);

  const blobDir = path.join(repo, '.stackpowers', 'runs', 'blobs');
  const beforeFiles = fs.readdirSync(blobDir);
  const r2 = runOnce('r2.receipt.json');
  assert.equal(r2.json.blob_sha256, receipt.blob_sha256);
  assert.deepEqual(fs.readdirSync(blobDir), beforeFiles);
});

test('storeBlob handles 256 KB single-line dashed output in linear time and still redacts URL credentials', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-blob-redos-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const start = Date.now();
  const payload = `${'line-'.repeat(55000)} https://alice:s3cr3t@example.com/path\n`;
  const res = storeBlob(repo, payload);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 2000, `Expected linear-time redaction (<2000ms), took ${elapsed}ms`);
  const stored = fs.readFileSync(path.join(repo, res.blob_path), 'utf8');
  assert.equal(stored.includes('alice:s3cr3t'), false);
  assert.match(stored, /https:\/\/<REDACTED_USER>:<REDACTED_PASS>@example\.com\/path/);

  // containsRawCredentials must also stay linear-time on 50k chars and catch empty-user URIs.
  const credStart = Date.now();
  assert.equal(containsRawCredentials('a'.repeat(50000)), false);
  assert.ok(Date.now() - credStart < 500, 'containsRawCredentials must be linear-time');
  assert.equal(containsRawCredentials('redis://:s3cr3t@localhost:6379'), true);
  const redisRes = storeBlob(repo, 'redis://:s3cr3t@localhost:6379\n');
  assert.equal(redisRes.excerpt.includes('s3cr3t'), false);
  assert.match(redisRes.excerpt, /redis:\/\/<REDACTED_USER>:<REDACTED_PASS>@localhost:6379/);
});
