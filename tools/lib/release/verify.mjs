import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { validateBundle } from '../manifest-validator.mjs';
import { resolveDirectExecutableFromShim } from '../trigger-lint.mjs';

const REQUIRED_SOURCE_DIRS = [
  'schemas',
  'skills/using-stackpowers',
  'templates',
  'registry',
  'bin',
  'tools',
];
const REQUIRED_SOURCE_FILES = [
  'package.json',
  'skills/using-stackpowers/SKILL.md',
];

function resolveHostBinary(name) {
  const candidates = [];
  if (process.platform === 'win32') {
    const home = process.env.USERPROFILE || '';
    const localAppData = process.env.LOCALAPPDATA || '';
    if (name === 'claude' && home) {
      candidates.push(path.join(home, '.local', 'bin', 'claude.exe'));
    }
    if (name === 'agy' && localAppData) {
      candidates.push(
        path.join(localAppData, 'agy', 'bin', 'agy.exe'),
        path.join(localAppData, 'agy', 'bin', 'agy.cmd'),
      );
    }
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}

export function verifyCursorMdcFrontmatter(mdcContent) {
  const text = String(mdcContent || '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/);
  if (!match) {
    return { ok: false, error: 'stackpowers.mdc must start with a single valid YAML frontmatter block' };
  }
  const frontmatterBlock = match[1];
  const body = match[2];
  const lines = frontmatterBlock.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'));
  const fields = {};
  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) {
      return { ok: false, error: `Invalid YAML frontmatter line in stackpowers.mdc: "${line}"` };
    }
    const key = line.slice(0, colonIdx).trim();
    const val = line.slice(colonIdx + 1).trim();
    fields[key] = val;
  }
  if (fields.alwaysApply !== 'true') {
    return { ok: false, error: 'stackpowers.mdc frontmatter must set alwaysApply: true' };
  }
  if (!fields.description) {
    return { ok: false, error: 'stackpowers.mdc frontmatter must include a non-empty description' };
  }
  const trimmedBody = body.trimStart();
  if (!trimmedBody) {
    return { ok: false, error: 'stackpowers.mdc body after frontmatter must not be empty' };
  }
  if (/^---(?:\r?\n|$)/.test(trimmedBody)) {
    return { ok: false, error: 'stackpowers.mdc contains nested/duplicate YAML frontmatter immediately following the header' };
  }
  return { ok: true, fields };
}

export function runHostVerifier(host, hostDir) {
  if (host === 'claude') {
    const bin = resolveHostBinary('claude');
    const stdout = execFileSync(bin, ['plugin', 'validate', '--profile', 'directory', '--strict', '--json', hostDir], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parsed = JSON.parse(stdout);
    const errors = parsed?.manifest?.errors || [];
    const warnings = parsed?.manifest?.warnings || [];
    const findings = parsed?.directory?.findings || [];
    if (!parsed?.success || errors.length > 0 || warnings.length > 0 || findings.length > 0) {
      throw new Error(`Claude plugin validate failed: ${stdout}`);
    }
    return { ok: true, validator: 'claude', findingsCount: 0 };
  }

  if (host === 'agy') {
    const bin = resolveHostBinary('agy');
    let execBin = bin;
    let execArgs = ['plugin', 'validate', '--strict', '--json', hostDir];
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
      const direct = resolveDirectExecutableFromShim(bin);
      if (!direct) {
        throw new Error(`Refusing to invoke Antigravity Windows shim "${bin}" via cmd.exe; direct executable could not be resolved`);
      }
      execBin = direct.command;
      execArgs = [...direct.prefixArgs, ...execArgs];
    }
    const stdout = execFileSync(execBin, execArgs, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parsed = JSON.parse(stdout);
    const findings = parsed?.findings || [];
    if (findings.length > 0) {
      throw new Error(`Antigravity plugin validate reported findings: ${stdout}`);
    }
    return { ok: true, validator: 'agy', findingsCount: 0 };
  }

  if (host === 'opencode') {
    const entryUrl = pathToFileURL(path.join(hostDir, 'index.js')).href;
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'import(process.argv[1]).then((m) => { if (!m.default && !m.StackpowersPlugin) process.exit(1); });',
        entryUrl,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return { ok: true, validator: 'node-esm-import', status: 'structural-import-only' };
  }

  if (host === 'codex') {
    const pluginJsonPath = path.join(hostDir, '.codex-plugin', 'plugin.json');
    const marketJsonPath = path.join(hostDir, '.agents', 'plugins', 'marketplace.json');
    const plugin = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8'));
    JSON.parse(fs.readFileSync(marketJsonPath, 'utf8'));
    if (!plugin.skills || !fs.existsSync(path.resolve(hostDir, plugin.skills))) {
      throw new Error(`Codex skills path missing in ${hostDir}`);
    }
    return { ok: true, validator: 'codex-manifest-check' };
  }

  if (host === 'cursor') {
    const pluginJsonPath = path.join(hostDir, '.cursor-plugin', 'plugin.json');
    const mdcPath = path.join(hostDir, '.cursor', 'rules', 'stackpowers.mdc');
    const plugin = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8'));
    if (!plugin.skills || !fs.existsSync(path.resolve(hostDir, plugin.skills)) || !fs.existsSync(mdcPath)) {
      throw new Error(`Cursor manifest or stackpowers.mdc missing in ${hostDir}`);
    }
    const mdcCheck = verifyCursorMdcFrontmatter(fs.readFileSync(mdcPath, 'utf8'));
    if (!mdcCheck.ok) {
      throw new Error(`Cursor stackpowers.mdc invalid in ${hostDir}: ${mdcCheck.error}`);
    }
    return { ok: true, validator: 'cursor-static-manifest-check', status: 'static-packaged-unverified-live' };
  }

  return { ok: true };
}

export function prevalidateSource(rootDir) {
  const errors = [];

  for (const relDir of REQUIRED_SOURCE_DIRS) {
    const abs = path.join(rootDir, relDir);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      errors.push({
        code: 'MISSING_REQUIRED_DIR',
        file: relDir,
        message: `Missing required directory: ${relDir}`,
      });
    }
  }

  for (const relFile of REQUIRED_SOURCE_FILES) {
    const abs = path.join(rootDir, relFile);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      errors.push({
        code: 'MISSING_REQUIRED_FILE',
        file: relFile,
        message: `Missing required file: ${relFile}`,
      });
    }
  }

  const validation = validateBundle({ rootDir, strict: true });
  const seenKeys = new Set(errors.map((e) => `${e.code}:${e.file}`));
  for (const err of validation.errors) {
    const key = `${err.code}:${err.file}`;
    if (!seenKeys.has(key)) {
      errors.push(err);
      seenKeys.add(key);
    }
  }

  const valid = errors.length === 0 && validation.warnings.length === 0 && validation.valid === true;
  return {
    valid,
    errors,
    warnings: validation.warnings,
  };
}
