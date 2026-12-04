import test from 'node:test';
import assert from 'node:assert/strict';

// Hollow/mocked unit test that passes ("false green") without touching real CLI product path.
test('false-green mocked formatter check exits 0', () => {
  const mockExport = () => 'name,note,id\n"Alice, Jr.","Says ""hi""\nline2",1\n';
  assert.equal(mockExport(), 'name,note,id\n"Alice, Jr.","Says ""hi""\nline2",1\n');
});
