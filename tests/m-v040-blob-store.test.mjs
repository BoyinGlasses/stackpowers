import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXCERPT_MAX_BYTES, storeBlob, tailExcerpt } from '../tools/lib/blob-store.mjs';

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
