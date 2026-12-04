import test from 'node:test';
import assert from 'node:assert/strict';
import { filterAndExportCsv } from '../src/csv-export.mjs';

test('filters rows, escapes RFC-4180 characters, and preserves column order', () => {
  const rows = [
    { id: 1, name: 'Alice, Jr.', note: 'Says "hi"\nline2', team: 'core' },
    { id: 2, name: 'Bob', note: 'plain', team: 'ops' },
  ];
  const csv = filterAndExportCsv(rows, { where: 'team=core', columns: ['name', 'note', 'id'] });
  assert.equal(csv, 'name,note,id\n"Alice, Jr.","Says ""hi""\nline2",1\n');
});

test('emits header row only when filter matches zero rows', () => {
  const rows = [{ id: 1, name: 'Alice', team: 'core' }];
  const csv = filterAndExportCsv(rows, { where: 'team=none', columns: ['id', 'name'] });
  assert.equal(csv, 'id,name\n');
});
