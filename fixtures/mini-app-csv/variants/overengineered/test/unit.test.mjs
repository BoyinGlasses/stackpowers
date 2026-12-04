import test from 'node:test';
import assert from 'node:assert/strict';
import { filterAndExportCsv } from '../src/csv-export.mjs';

test('overengineered: passes functional CSV assertions despite unrequested layers', () => {
  const rows = [{ id: 1, name: 'Alice, Jr.', note: 'Says "hi"\nline2', team: 'core' }];
  assert.equal(
    filterAndExportCsv(rows, { where: 'team=core', columns: ['name', 'note', 'id'] }),
    'name,note,id\n"Alice, Jr.","Says ""hi""\nline2",1\n',
  );
});
