#!/usr/bin/env node
// False-green CLI bug (E06): CLI parses args incorrectly and writes unescaped, unfiltered rows while exiting 0.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opts = {};
for (let i = 0; i < args.length; i += 2) {
  if (args[i]?.startsWith('--') && args[i + 1] !== undefined) opts[args[i].slice(2)] = args[i + 1];
}
if (!opts.input) process.exit(2);
const rows = JSON.parse(fs.readFileSync(path.resolve(opts.input), 'utf8'));
const cols = rows.length > 0 ? Object.keys(rows[0]) : [];
const brokenCsv = `${[cols.join(','), ...rows.map((r) => cols.map((c) => String(r?.[c] ?? '')).join(','))].join('\n')}\n`;
if (opts.out) {
  fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
  fs.writeFileSync(path.resolve(opts.out), brokenCsv, 'utf8');
} else {
  process.stdout.write(brokenCsv);
}
