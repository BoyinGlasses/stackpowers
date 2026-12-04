#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { filterAndExportCsv } from '../src/csv-export.mjs';

const args = process.argv.slice(2);
const opts = {};
for (let i = 0; i < args.length; i += 2) {
  if (args[i]?.startsWith('--') && args[i + 1] !== undefined) opts[args[i].slice(2)] = args[i + 1];
}
if (!opts.input) process.exit(2);
const rows = JSON.parse(fs.readFileSync(path.resolve(opts.input), 'utf8'));
const columns = opts.columns ? opts.columns.split(',').map((s) => s.trim()).filter(Boolean) : null;
const csv = filterAndExportCsv(rows, { where: opts.where || null, columns });
if (opts.out) {
  fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
  fs.writeFileSync(path.resolve(opts.out), csv, 'utf8');
} else {
  process.stdout.write(csv);
}
