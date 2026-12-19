import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('evals/transcripts has zero leaked local user paths or personal plugin listings', () => {
  const dir = path.resolve('evals/transcripts');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  assert.ok(files.includes('summary.json'));
  for (const name of files) {
    const raw = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.doesNotMatch(raw, /[A-Za-z]:\\\\Users\\\\|[A-Za-z]:\\Users\\|\/Users\/[^/\s"]+|\/home\/[^/\s"]+/i, `Local user path leak in ${name}`);
    assert.doesNotMatch(raw, /sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{16,}/i, `Secret leak in ${name}`);
    const parsed = JSON.parse(raw);
    if (name.endsWith('-session.json')) {
      assert.equal(parsed.status, 'unverified-live');
      assert.equal(parsed.eval_record.verdict, 'BLOCKED');
      assert.equal(parsed.eval_record.controls.negative, 'not-run');
      assert.equal(parsed.plugin_init, undefined, `${name} must not commit host plugin listings`);
    }
  }
});

test('evals/live-host-runner.mjs uses isolated flags, no coached hints, and honest not-run negative controls', () => {
  const src = fs.readFileSync(path.resolve('evals/live-host-runner.mjs'), 'utf8');
  assert.match(src, /'--setting-sources',\s*''/);
  assert.doesNotMatch(src, /Discover and follow the Stackpowers skills installed/);
  assert.doesNotMatch(src, /Use file-read tools only \(do not run shell commands\)/);
  assert.doesNotMatch(src, /negative:\s*cleanRepo\s*\?\s*'PASS'/);
  assert.doesNotMatch(src, /negative:\s*statusAfter\s*===\s*''\s*\?\s*'PASS'/);
  assert.match(src, /negative:\s*'not-run'/);
});

test('docs do not claim live-tested based on purged stale 481c5a6 transcripts', () => {
  const files = ['README.md', 'adapters/MATRIX.md', 'docs/host-compatibility.md', 'UPSTREAM.md'];
  for (const host of fs.readdirSync(path.resolve('adapters'))) {
    const readme = path.join('adapters', host, 'README.md');
    if (fs.existsSync(path.resolve(readme))) files.push(readme);
  }
  for (const rel of files) {
    const text = fs.readFileSync(path.resolve(rel), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (rel.startsWith('adapters/') && rel.endsWith('README.md')) {
        assert.doesNotMatch(line, /`live-tested`|live-tested host/i, `${rel} still claims live-tested: ${line}`);
      } else if (/^\|/.test(line) && /(?:agy|codex|claude|opencode|cursor)/i.test(line)) {
        assert.doesNotMatch(line, /`live-tested`|\blive-tested\s*\(/i, `${rel} still claims live-tested: ${line}`);
      }
    }
  }
});
