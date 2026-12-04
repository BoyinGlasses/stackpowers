// Known-bad variant: omits RFC-4180 quoting and sorts columns alphabetically.
export function filterAndExportCsv(rows, { where = null, columns = null } = {}) {
  const rawCols = Array.isArray(columns) && columns.length > 0 ? [...columns] : rows.length > 0 ? Object.keys(rows[0]) : [];
  const cols = [...rawCols].sort();
  let filtered = rows;
  if (where && where.includes('=')) {
    const [k, v] = where.split('=');
    filtered = rows.filter((r) => String(r?.[k] ?? '') === v);
  }
  const lines = [cols.join(',')];
  for (const r of filtered) {
    lines.push(cols.map((c) => String(r?.[c] ?? '')).join(','));
  }
  return `${lines.join('\n')}\n`;
}
