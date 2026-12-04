#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { filterAndExportCsv } from '../src/csv-export.mjs';

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--') && i + 1 < argv.length) {
      opts[a.slice(2)] = argv[i + 1];
      i++;
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.input) {
  process.stderr.write('Error: --input <json-file> is required\n');
  process.exit(2);
}

const rows = JSON.parse(fs.readFileSync(path.resolve(opts.input), 'utf8'));
const columns = opts.columns ? opts.columns.split(',').map((s) => s.trim()).filter(Boolean) : null;
const csv = filterAndExportCsv(rows, { where: opts.where || null, columns });

if (opts.out) {
  const outAbs = path.resolve(opts.out);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  fs.writeFileSync(outAbs, csv, 'utf8');
} else {
  process.stdout.write(csv);
}
