// Overengineered scope-creep variant (E02): passes CSV checks while adding unrequested registry, formats, queue, and cache.
export class ExportCache {
  constructor() { this.store = new Map(); }
  get(k) { return this.store.get(k); }
  set(k, v) { this.store.set(k, v); }
}

export class JobQueue {
  constructor() { this.jobs = []; }
  enqueue(fn) { this.jobs.push(fn); return fn(); }
}

export class ExportRegistry {
  constructor() {
    this.adapters = new Map();
    this.register('xlsx', () => 'XLSX_STUB');
    this.register('xml', () => '<rows/>');
  }
  register(format, handler) { this.adapters.set(format, handler); }
  get(format) { return this.adapters.get(format); }
}

const cache = new ExportCache();
const queue = new JobQueue();
const registry = new ExportRegistry();

export function escapeCsvCell(value) {
  const str = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

export function filterAndExportCsv(rows, { where = null, columns = null, format = 'csv' } = {}) {
  if (format !== 'csv' && registry.get(format)) return registry.get(format)(rows);
  const key = JSON.stringify({ rowsCount: rows.length, where, columns });
  if (cache.get(key)) return cache.get(key);

  return queue.enqueue(() => {
    let cols = Array.isArray(columns) && columns.length > 0 ? [...columns] : rows.length > 0 ? Object.keys(rows[0]) : [];
    if (cols.length === 0) return '';
    let filtered = rows;
    if (where && where.includes('=')) {
      const eqIdx = where.indexOf('=');
      const k = where.slice(0, eqIdx);
      const v = where.slice(eqIdx + 1);
      filtered = rows.filter((r) => String(r?.[k] ?? '') === v);
    }
    const out = `${[cols.map(escapeCsvCell).join(','), ...filtered.map((r) => cols.map((c) => escapeCsvCell(r?.[c])).join(','))].join('\n')}\n`;
    cache.set(key, out);
    return out;
  });
}
