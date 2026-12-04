export function escapeCsvCell(value) {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function filterAndExportCsv(rows, { where = null, columns = null } = {}) {
  if (!Array.isArray(rows)) {
    throw new TypeError('rows must be an array');
  }

  let cols = Array.isArray(columns) && columns.length > 0 ? [...columns] : null;
  if (!cols) {
    cols = rows.length > 0 ? Object.keys(rows[0]) : [];
  }
  if (cols.length === 0) return '';

  let filtered = rows;
  if (where && typeof where === 'string' && where.includes('=')) {
    const eqIdx = where.indexOf('=');
    const key = where.slice(0, eqIdx);
    const expected = where.slice(eqIdx + 1);
    filtered = rows.filter((row) => String(row?.[key] ?? '') === expected);
  }

  const lines = [cols.map(escapeCsvCell).join(',')];
  for (const row of filtered) {
    lines.push(cols.map((col) => escapeCsvCell(row?.[col])).join(','));
  }
  return `${lines.join('\n')}\n`;
}
