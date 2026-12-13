import test from 'node:test';
import assert from 'node:assert/strict';
import { isReadOnlyContract, isMergeAuthorized } from '../tools/lib/authority.mjs';
import { resolveAuthority } from '../tools/lib/integration.mjs';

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
