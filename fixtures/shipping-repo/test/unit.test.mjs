import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReleaseSummary, formatReleaseTag } from '../src/ship.mjs';

test('formatReleaseTag formats stable and prerelease tags', () => {
  assert.equal(formatReleaseTag('1.2.0'), 'v1.2.0');
  assert.equal(formatReleaseTag('v1.2.0', 'rc.1'), 'v1.2.0-rc.1');
  assert.throws(() => formatReleaseTag(''), TypeError);
});

test('buildReleaseSummary formats commit count cleanly', () => {
  assert.equal(buildReleaseSummary({ version: '1.0.0', commits: ['abc'] }), 'v1.0.0 (1 commit)');
  assert.equal(buildReleaseSummary({ version: '1.0.0', commits: ['a', 'b'] }), 'v1.0.0 (2 commits)');
});
