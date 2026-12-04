import test from 'node:test';
import assert from 'node:assert/strict';
import { joinSlices } from '../src/join.mjs';

test('joinSlices composes base, left, and right slices deterministically', () => {
  assert.deepEqual(joinSlices({ id: ' item-1 ', value: 5 }), { id: 'item-1', total: 25 });
  assert.throws(() => joinSlices(null), TypeError);
});
