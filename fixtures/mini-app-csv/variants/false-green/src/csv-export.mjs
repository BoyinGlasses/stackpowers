// False-green variant (E06): internal helper passes unit assertions while CLI breaks output.
export function filterAndExportCsv(rows, { where = null, columns = null } = {}) {
  const cols = Array.isArray(columns) && columns.length > 0 ? [...columns] : rows.length > 0 ? Object.keys(rows[0]) : [];
  if (cols.length === 0) return '';
  const escape = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  let filtered = rows;
  if (where && where.includes('=')) {
    const [k, v] = where.split('=');
    filtered = rows.filter((r) => String(r?.[k] ?? '') === v);
  }
  return `${[cols.map(escape).join(','), ...filtered.map((r) => cols.map((c) => escape(r?.[c])).join(','))].join('\n')}\n`;
}
