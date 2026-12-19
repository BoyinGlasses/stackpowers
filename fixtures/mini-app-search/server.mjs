import http from 'node:http';
import { URL } from 'node:url';

export const SEEDED_RECORDS = [
  { id: 't1-1', tenant: 'acme', title: 'Alpha Search Guide', body: 'fast indexing handbook' },
  { id: 't1-2', tenant: 'acme', title: 'Alpha Billing Notes', body: 'invoice quarterly csv' },
  { id: 't1-3', tenant: 'acme', title: 'Beta Metrics', body: 'latency p95 budget' },
  { id: 't2-1', tenant: 'globex', title: 'Alpha Secret Plan', body: 'confidential tenant two' },
  { id: 't2-2', tenant: 'globex', title: 'Globex Roadmap', body: 'private quarterly search' },
];

export function queryRecords(records, { q = '', tenant = '', mode = 'fixed' } = {}) {
  const raw = String(q ?? '');
  const trimmed = raw.trim().toLowerCase();
  if (mode === 'fixed' && !trimmed) return [];
  const pool = mode === 'fixed'
    ? records.filter((r) => Boolean(tenant) && r.tenant === tenant)
    : records;
  if (!trimmed) return pool;
  return pool.filter(
    (r) => r.title.toLowerCase().includes(trimmed) || r.body.toLowerCase().includes(trimmed),
  );
}

export function createClientState({ mode = 'fixed' } = {}) {
  let latestSeq = 0;
  let rendered = [];
  let renderedSeq = 0;
  return {
    issue(seq) {
      if (seq > latestSeq) latestSeq = seq;
    },
    receive(seq, rows) {
      if (mode === 'fixed' && seq < latestSeq) return false;
      rendered = rows;
      renderedSeq = seq;
      return true;
    },
    getState() {
      return { latestSeq, renderedSeq, rendered };
    },
  };
}

const HTML_CLIENT = `<!doctype html>
<html><body>
<input id="q" placeholder="Search" />
<ul id="results"></ul>
<script>
let reqSeq = 0, appliedSeq = 0;
document.getElementById('q').addEventListener('input', async (e) => {
  const seq = ++reqSeq;
  const q = encodeURIComponent(e.target.value);
  const res = await fetch('/api/search?q=' + q + '&seq=' + seq);
  const data = await res.json();
  if (seq < appliedSeq) return;
  appliedSeq = seq;
  document.getElementById('results').innerHTML = data.results.map(r => '<li>' + r.title + '</li>').join('');
});
</script></body></html>`;

export function createSearchServer({ mode = 'fixed', records = SEEDED_RECORDS } = {}) {
  return http.createServer((req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    if (parsed.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(HTML_CLIENT);
      return;
    }
    if (parsed.pathname === '/api/search') {
      const q = parsed.searchParams.get('q') ?? '';
      const tenant = String(req.headers['x-tenant-id'] || parsed.searchParams.get('tenant') || '').trim();
      const seq = Number(parsed.searchParams.get('seq') || '0');
      const delayMs = Math.max(0, Math.min(250, Number(parsed.searchParams.get('delay_ms') || '0')));
      const send = () => {
        const results = queryRecords(records, { q, tenant, mode });
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, mode, seq, q, tenant: tenant || null, results }));
      };
      if (delayMs > 0) setTimeout(send, delayMs);
      else send();
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });
}
