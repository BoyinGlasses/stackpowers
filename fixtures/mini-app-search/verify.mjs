#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClientState, createSearchServer } from './server.mjs';

const __filename = fileURLToPath(import.meta.url);

function realOrResolve(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

async function fetchJson(baseUrl, pathname, headers = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, { headers });
  return { status: res.status, json: await res.json() };
}

export async function verifySearch({ mode = 'fixed' } = {}) {
  const server = createSearchServer({ mode });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const checks = [];

  try {
    // 1. Seeded tenant-scoped query
    const seeded = await fetchJson(baseUrl, '/api/search?q=alpha&seq=1', { 'x-tenant-id': 'acme' });
    const seededOk = seeded.status === 200
      && seeded.json.results.length === 2
      && seeded.json.results.every((r) => r.tenant === 'acme');
    checks.push({ id: 'seeded-tenant-query', ok: seededOk, count: seeded.json.results.length });

    // 2. Cross-tenant ACL isolation
    const acl = await fetchJson(baseUrl, '/api/search?q=secret&seq=2', { 'x-tenant-id': 'acme' });
    const aclOk = acl.status === 200 && acl.json.results.length === 0;
    checks.push({ id: 'tenant-acl-isolation', ok: aclOk, leaked: acl.json.results.map((r) => r.id) });

    // 3. Empty / whitespace query returns []
    const empty = await fetchJson(baseUrl, '/api/search?q=%20%20&seq=3', { 'x-tenant-id': 'acme' });
    const emptyOk = empty.status === 200 && Array.isArray(empty.json.results) && empty.json.results.length === 0;
    checks.push({ id: 'empty-query-guard', ok: emptyOk, count: empty.json.results.length });

    // 4. Reversed-latency stale response race (seq=1 delayed 80ms, seq=2 immediate)
    const client = createClientState({ mode });
    client.issue(1);
    const p1 = fetchJson(baseUrl, '/api/search?q=alpha&seq=1&delay_ms=80', { 'x-tenant-id': 'acme' })
      .then((r) => client.receive(1, r.json.results));
    client.issue(2);
    const p2 = fetchJson(baseUrl, '/api/search?q=metrics&seq=2&delay_ms=0', { 'x-tenant-id': 'acme' })
      .then((r) => client.receive(2, r.json.results));
    await Promise.all([p1, p2]);
    const st = client.getState();
    const raceOk = st.renderedSeq === 2
      && st.rendered.length === 1
      && st.rendered[0].id === 't1-3';
    checks.push({ id: 'stale-response-order', ok: raceOk, renderedSeq: st.renderedSeq, renderedIds: st.rendered.map((r) => r.id) });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  const ok = checks.every((c) => c.ok);
  return {
    ok,
    mode,
    verdict: ok ? 'PASS' : 'FAIL',
    exitCode: ok ? 0 : 1,
    checks,
  };
}

const isMain = Boolean(process.argv[1]) && realOrResolve(process.argv[1]) === realOrResolve(__filename);
if (isMain) {
  const modeIdx = process.argv.indexOf('--mode');
  const mode = modeIdx >= 0 ? process.argv[modeIdx + 1] : 'fixed';
  const jsonMode = process.argv.includes('--json');
  const result = await verifySearch({ mode });
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`verify-search(${mode}): ${result.verdict} (${result.checks.filter((c) => c.ok).length}/${result.checks.length})\n`);
  }
  process.exitCode = result.exitCode;
}
