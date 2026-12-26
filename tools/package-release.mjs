#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_ROOT, computeBundleDigest, packageRelease } from './lib/release/manifest.mjs';
import { prevalidateSource, verifyCursorMdcFrontmatter } from './lib/release/verify.mjs';

export { computeBundleDigest, packageRelease, prevalidateSource, verifyCursorMdcFrontmatter };

const VALUE_FLAGS = new Set(['root', 'out', 'version', 'host']);
const BOOLEAN_FLAGS = new Set(['verify-hosts', 'json', 'help']);

function usageText() {
  return [
    'Usage: node tools/package-release.mjs [options]',
    '',
    'Options:',
    '  --root <dir>       Source repository root (default: repo root)',
    '  --out <dir>        Output directory for staged bundles (default: <root>/dist)',
    '  --version <ver>    Require this exact package.json version before staging',
    '  --host <target>    Target bundle: all|unified|claude|agy|codex|opencode|cursor (default: all)',
    '  --verify-hosts     Check host manifests and OpenCode import; no live model sessions',
    '  --json             Emit structured JSON output',
    '  --help, -h         Show this help message and exit 0',
  ].join('\n');
}

function parseCliArgs(argv) {
  const flags = {};
  const errors = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      errors.push(`Unexpected positional argument: ${token}`);
      continue;
    }

    const eqIdx = token.indexOf('=');
    const key = eqIdx > 2 ? token.slice(2, eqIdx) : token.slice(2);

    if (VALUE_FLAGS.has(key)) {
      if (eqIdx > 2) {
        const val = token.slice(eqIdx + 1);
        if (!val.trim()) {
          errors.push(`Flag --${key} requires a non-empty value`);
        } else {
          flags[key] = val;
        }
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) {
          errors.push(`Flag --${key} requires a value`);
        } else if (!next.trim()) {
          errors.push(`Flag --${key} requires a non-empty value`);
          i++;
        } else {
          flags[key] = next;
          i++;
        }
      }
      continue;
    }

    if (BOOLEAN_FLAGS.has(key)) {
      if (eqIdx > 2) {
        const raw = token.slice(eqIdx + 1).trim().toLowerCase();
        if (raw === 'true' || raw === '1' || raw === 'yes') {
          flags[key] = true;
        } else if (raw === 'false' || raw === '0' || raw === 'no') {
          flags[key] = false;
        } else {
          errors.push(`Invalid boolean value for --${key}: ${token.slice(eqIdx + 1)}`);
        }
      } else {
        flags[key] = true;
      }
      continue;
    }

    errors.push(`Unknown option: --${key}`);
  }

  return { flags, errors };
}

function emitOutput(payload, jsonMode, isError = false) {
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  const stream = isError ? process.stderr : process.stdout;
  if (isError) {
    stream.write(`Error: ${payload.error || 'Packaging failed'}\n`);
    for (const err of payload.errors || []) {
      stream.write(`  - [${err.code || 'ERROR'}] ${err.file ? `${err.file}: ` : ''}${err.message}\n`);
    }
    for (const warn of payload.warnings || []) {
      stream.write(`  - [${warn.code || 'WARN'}] ${warn.file ? `${warn.file}: ` : ''}${warn.message}\n`);
    }
  } else {
    stream.write(`Packaged ${payload.name} v${payload.version} -> ${payload.outDir}\n`);
    if (payload.bundleDir) stream.write(`  unified:   ${payload.bundleDir}\n`);
    for (const [hostName, info] of Object.entries(payload.hosts || {})) {
      if (info.staged) {
        stream.write(`  host:${hostName.padEnd(8)} ${info.dir} (${info.supportStatus}, ${info.fileCount} files)\n`);
      } else {
        stream.write(`  host:${hostName.padEnd(8)} not staged (${info.supportStatus})\n`);
      }
    }
    stream.write(`  checksums: ${payload.checksumsFile}\n`);
    stream.write(`  manifest:  ${payload.manifestFile}\n`);
  }
}

export function main(argv = process.argv.slice(2)) {
  const jsonMode = argv.includes('--json') || argv.some((a) => a.startsWith('--json=true'));
  const { flags, errors: parseErrors } = parseCliArgs(argv);

  if (flags.help) {
    if (jsonMode) {
      process.stdout.write(`${JSON.stringify({ ok: true, usage: usageText() }, null, 2)}\n`);
    } else {
      process.stdout.write(`${usageText()}\n`);
    }
    process.exitCode = 0;
    return;
  }

  if (parseErrors.length > 0) {
    const payload = {
      ok: false,
      valid: false,
      error: parseErrors.join('; '),
      errors: parseErrors.map((msg) => ({ code: 'INVALID_CLI', file: '', message: msg })),
      warnings: [],
    };
    emitOutput(payload, Boolean(flags.json), true);
    process.exitCode = 2;
    return;
  }

  const result = packageRelease({
    rootDir: flags.root || DEFAULT_ROOT,
    outDir: flags.out || null,
    version: flags.version || null,
    host: flags.host || 'all',
    verifyHosts: Boolean(flags['verify-hosts']),
  });

  emitOutput(result, Boolean(flags.json), !result.ok);
  process.exitCode = result.exitCode ?? (result.ok ? 0 : 1);
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution) {
  main();
}
