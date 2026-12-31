import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { isReadOnlyContract, isMergeAuthorized } from '../tools/lib/authority.mjs';
import { resolveAuthority } from '../tools/lib/authority.mjs';
import { normalizePosix, pathMatchesAllowed } from '../tools/lib/diff-core.mjs';

test('starter contracts declare executable local authority and no remote grants', () => {
  const contract = JSON.parse(readFileSync(new URL('../templates/contract.json', import.meta.url), 'utf8'));
  const result = resolveAuthority({ contract });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.allowed_endpoint, 'accepted');
  assert.equal(isMergeAuthorized(contract), false);
  assert.deepEqual(contract.authority, {
    allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false,
  });
});

test('an explicit no-write scope wins over endpoint, flags and CLI authority', () => {
  const contract = {
    endpoint: 'deployed',
    authority: { allow_write: true, allow_merge: true, allow_deploy: true },
    scope: { forbidden_writes: true },
  };
  assert.equal(resolveAuthority({ contract, authority: 'deployed' }).allowed_endpoint, 'review');
  assert.equal(resolveAuthority({ contract: { ...contract, scope: {} } }).allowed_endpoint, 'deployed');
});

test('an endpoint alone is not a merge or deployment grant', () => {
  for (const endpoint of ['merged', 'deployed']) {
    assert.equal(resolveAuthority({ contract: { endpoint } }).allowed_endpoint, 'merge-ready');
    assert.equal(resolveAuthority({ contract: { endpoint, authority: endpoint } }).allowed_endpoint, endpoint);
  }
});

test('hook predicates enforce the same ceilings as integration, including legacy grants', () => {
  for (const [contract, readOnly, merge] of [
    [{ endpoint: 'plan', authority: 'merged' }, true, false],
    [{ endpoint: 'merge-ready', authority: { allow_merge: true } }, false, false],
    [{ endpoint: 'accepted', authority: { allow_merge: true } }, false, true],
    [{ endpoint: 'merged', authority: 'read-only' }, true, false],
    [{ endpoint: 'merged', authority: { allow_write: false, allow_merge: true } }, true, false],
    [{ endpoint: 'merged', authority: 'merged', scope: { forbidden_writes: true } }, true, false],
    [{ endpoint: 'merged', authority: { allow_write: 'no', allow_merge: true } }, true, false],
    [{ endpoint: 'implement-and-verify' }, false, false],
    [{ endpoint: 'merged' }, false, false],
    [{ endpoint: 'deployed', authority: 'deployed' }, false, true],
  ]) {
    assert.equal(isReadOnlyContract(contract), readOnly, JSON.stringify(contract));
    assert.equal(isMergeAuthorized(contract), merge, JSON.stringify(contract));
  }
});

test('pathMatchesAllowed normalizes traversal paths and enforces explicit denials', () => {
  assert.equal(normalizePosix('src/b/../a/alpha.txt'), 'src/a/alpha.txt');
  assert.equal(pathMatchesAllowed('src/b/../a/alpha.txt', ['src/b/**']), false);
  assert.equal(pathMatchesAllowed('../outside.txt', ['**']), false);
  assert.equal(pathMatchesAllowed('/etc/passwd', ['**']), false);
  assert.equal(pathMatchesAllowed('/../etc/passwd', ['**']), false);
  assert.equal(pathMatchesAllowed('C:\\Windows\\win.ini', ['**']), false);
  assert.equal(pathMatchesAllowed('C:', ['**']), false);
  assert.equal(pathMatchesAllowed('./src//b/beta.txt', ['src/b/**']), true);

  assert.equal(pathMatchesAllowed('src/b/secret.txt', ['src/b/**', '!src/b/secret.txt']), false);
  assert.equal(pathMatchesAllowed('src/b/beta.txt', ['src/b/**', '!src/b/secret.txt']), true);
  assert.equal(pathMatchesAllowed('src/b/secret.txt', ['src/b/**'], { deniedPatterns: ['src/b/secret.txt'] }), false);
  assert.equal(pathMatchesAllowed('src/b/beta.txt', ['!src/b/secret.txt']), false);
});
