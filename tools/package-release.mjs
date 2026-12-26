#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateBundle } from './lib/manifest-validator.mjs';
import { resolveDirectExecutableFromShim } from './lib/trigger-lint.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

const VALID_HOSTS = new Set(['all', 'unified', 'claude', 'agy', 'codex', 'opencode', 'cursor']);
const VALUE_FLAGS = new Set(['root', 'out', 'version', 'host']);
const BOOLEAN_FLAGS = new Set(['verify-hosts', 'json', 'help']);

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

const COMMON_FILES = ['LICENSE', 'UPSTREAM.md', 'README.md', 'CHANGELOG.md', 'package.json'];
const COMMON_DIRS = [
  'assets',
  'bin',
  'tools',
  'schemas',
  'templates',
  'registry',
  'skills',
  'playbooks',
  'principles',
  'lenses',
  'roles',
  'integrations',
  'docs',
];

const ALL_ADAPTER_HOSTS = ['claude', 'agy', 'codex', 'opencode', 'cursor'];
const HOSTS_WITH_SESSION_HOOK = new Set(['claude', 'agy', 'codex']);

const SKIP_NAMES = new Set(['.git', '.stackpowers', 'dist', 'node_modules', '.DS_Store', 'Thumbs.db']);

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

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function isSameOrInside(candidateAbs, parentAbs) {
  const rel = path.relative(parentAbs, candidateAbs);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function copyFileIfPresent(srcRoot, dstRoot, relPath) {
  const src = path.join(srcRoot, relPath);
  if (!fs.existsSync(src) || !fs.statSync(src).isFile()) return false;
  const dst = path.join(dstRoot, relPath);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  return true;
}

function copyDirRecursive(srcDir, dstDir, { excludeDirs = new Set(), excludeRelPaths = new Set(), srcRoot, outDirAbs }) {
  if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) return;
  if (outDirAbs && isSameOrInside(srcDir, outDirAbs)) return;

  fs.mkdirSync(dstDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (SKIP_NAMES.has(entry.name)) continue;
    const srcAbs = path.join(srcDir, entry.name);
    if (outDirAbs && isSameOrInside(srcAbs, outDirAbs)) continue;

    const relFromRoot = toPosix(path.relative(srcRoot, srcAbs));
    if (excludeRelPaths.has(relFromRoot)) continue;

    const dstAbs = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      if (excludeDirs.has(relFromRoot)) continue;
      copyDirRecursive(srcAbs, dstAbs, { excludeDirs, excludeRelPaths, srcRoot, outDirAbs });
    } else if (entry.isFile()) {
      fs.copyFileSync(srcAbs, dstAbs);
    }
  }
}

function copyCommonContent(srcRoot, dstRoot, outDirAbs, { host = 'unified' } = {}) {
  for (const fileRel of COMMON_FILES) {
    copyFileIfPresent(srcRoot, dstRoot, fileRel);
  }
  for (const dirRel of COMMON_DIRS) {
    copyDirRecursive(path.join(srcRoot, dirRel), path.join(dstRoot, dirRel), {
      srcRoot,
      outDirAbs,
    });
  }
  if (host === 'unified') {
    copyDirRecursive(path.join(srcRoot, 'adapters'), path.join(dstRoot, 'adapters'), {
      srcRoot,
      outDirAbs,
    });
  } else {
    copyFileIfPresent(srcRoot, dstRoot, 'adapters/MATRIX.md');
    copyDirRecursive(path.join(srcRoot, 'adapters', host), path.join(dstRoot, 'adapters', host), {
      srcRoot,
      outDirAbs,
    });
  }
}

function sanitizeHostPackageJson(dstRoot, host) {
  if (host === 'opencode' || host === 'unified') return;
  const pkgPath = path.join(dstRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) return;
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  let changed = false;
  if (Object.prototype.hasOwnProperty.call(pkg, 'main')) {
    delete pkg.main;
    changed = true;
  }
  if (pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports)) {
    const nextExports = { ...pkg.exports };
    for (const key of ['.', './opencode']) {
      if (Object.prototype.hasOwnProperty.call(nextExports, key)) {
        delete nextExports[key];
        changed = true;
      }
    }
    pkg.exports = nextExports;
  }
  if (changed) {
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  }
}

function filterHostCapabilitiesRegistry(dstRoot, host) {
  const regPath = path.join(dstRoot, 'registry', 'capabilities.json');
  if (!fs.existsSync(regPath)) return;
  const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
  if (!Array.isArray(reg.capabilities)) return;
  const excludedPaths = new Set(
    ALL_ADAPTER_HOSTS.filter((h) => h !== host).map((h) => `adapters/${h}/README.md`),
  );
  if (!HOSTS_WITH_SESSION_HOOK.has(host)) {
    excludedPaths.add('hooks/session-start.mjs');
    if (host !== 'opencode' && host !== 'codex') {
      excludedPaths.add('hooks/gate-hook.mjs');
    }
  }
  reg.capabilities = reg.capabilities.filter((cap) => {
    const norm = String(cap?.path || '').replace(/^\.\//, '').replace(/\\/g, '/');
    return !excludedPaths.has(norm);
  });
  fs.writeFileSync(regPath, `${JSON.stringify(reg, null, 2)}\n`, 'utf8');
}

function finalizeHostBundle(dstRoot, host) {
  sanitizeHostPackageJson(dstRoot, host);
  filterHostCapabilitiesRegistry(dstRoot, host);
}

function stageUnifiedBundle(srcRoot, dstRoot, outDirAbs) {
  fs.rmSync(dstRoot, { recursive: true, force: true });
  copyCommonContent(srcRoot, dstRoot, outDirAbs, { host: 'unified' });

  for (const fileRel of ['plugin.json', 'hooks.json', 'index.js']) {
    copyFileIfPresent(srcRoot, dstRoot, fileRel);
  }

  for (const dirRel of ['.claude-plugin', '.codex-plugin', '.agents', '.opencode', 'hooks', 'rules', 'evals', 'fixtures']) {
    copyDirRecursive(path.join(srcRoot, dirRel), path.join(dstRoot, dirRel), {
      excludeDirs: new Set(['.agents/teamwork']),
      srcRoot,
      outDirAbs,
    });
  }
}

function stageClaudeBundle(srcRoot, dstRoot, outDirAbs) {
  fs.rmSync(dstRoot, { recursive: true, force: true });
  copyCommonContent(srcRoot, dstRoot, outDirAbs, { host: 'claude' });

  copyFileIfPresent(srcRoot, dstRoot, '.claude-plugin/plugin.json');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/hooks.json');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/session-start.mjs');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/gate-hook.mjs');
  copyDirRecursive(path.join(srcRoot, 'hooks', 'lib'), path.join(dstRoot, 'hooks', 'lib'), {
    srcRoot,
    outDirAbs,
  });
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/pre-compact.mjs');
  finalizeHostBundle(dstRoot, 'claude');
}

function stageAgyBundle(srcRoot, dstRoot, outDirAbs) {
  fs.rmSync(dstRoot, { recursive: true, force: true });
  copyCommonContent(srcRoot, dstRoot, outDirAbs, { host: 'agy' });

  copyFileIfPresent(srcRoot, dstRoot, 'plugin.json');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks.json');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/session-start.mjs');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/gate-hook.mjs');
  copyDirRecursive(path.join(srcRoot, 'hooks', 'lib'), path.join(dstRoot, 'hooks', 'lib'), {
    srcRoot,
    outDirAbs,
  });
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/pre-compact.mjs');
  copyDirRecursive(path.join(srcRoot, 'rules'), path.join(dstRoot, 'rules'), {
    srcRoot,
    outDirAbs,
  });
  finalizeHostBundle(dstRoot, 'agy');
}

function stageCodexBundle(srcRoot, dstRoot, outDirAbs) {
  fs.rmSync(dstRoot, { recursive: true, force: true });
  copyCommonContent(srcRoot, dstRoot, outDirAbs, { host: 'codex' });

  for (const dirRel of ['.codex-plugin', '.agents']) {
    copyDirRecursive(path.join(srcRoot, dirRel), path.join(dstRoot, dirRel), {
      excludeDirs: new Set(['.agents/teamwork']),
      srcRoot,
      outDirAbs,
    });
  }
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/codex-hooks.json');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/session-start.mjs');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/gate-hook.mjs');
  copyDirRecursive(path.join(srcRoot, 'hooks', 'lib'), path.join(dstRoot, 'hooks', 'lib'), {
    srcRoot,
    outDirAbs,
  });
  finalizeHostBundle(dstRoot, 'codex');
}

function stageOpencodeBundle(srcRoot, dstRoot, outDirAbs) {
  fs.rmSync(dstRoot, { recursive: true, force: true });
  copyCommonContent(srcRoot, dstRoot, outDirAbs, { host: 'opencode' });

  copyFileIfPresent(srcRoot, dstRoot, 'index.js');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/gate-hook.mjs');
  copyDirRecursive(path.join(srcRoot, 'hooks', 'lib'), path.join(dstRoot, 'hooks', 'lib'), {
    srcRoot,
    outDirAbs,
  });
  copyDirRecursive(path.join(srcRoot, '.opencode'), path.join(dstRoot, '.opencode'), {
    srcRoot,
    outDirAbs,
  });
  finalizeHostBundle(dstRoot, 'opencode');
}

function stageCursorBundle(srcRoot, dstRoot, outDirAbs, resolvedVersion) {
  fs.rmSync(dstRoot, { recursive: true, force: true });
  copyCommonContent(srcRoot, dstRoot, outDirAbs, { host: 'cursor' });

  const cursorPluginDir = path.join(dstRoot, '.cursor-plugin');
  const cursorRulesDir = path.join(dstRoot, '.cursor', 'rules');
  fs.mkdirSync(cursorPluginDir, { recursive: true });
  fs.mkdirSync(cursorRulesDir, { recursive: true });

  const cursorManifest = {
    name: 'stackpowers',
    version: resolvedVersion,
    description: 'Adaptive SDLC, real-product verification, and evidence-gated shipping for coding agents.',
    license: 'MIT',
    skills: './skills/',
    rules: './.cursor/rules/stackpowers.mdc',
    icon: './assets/icon.png',
    support_status: 'unverified-live',
  };
  fs.writeFileSync(
    path.join(cursorPluginDir, 'plugin.json'),
    `${JSON.stringify(cursorManifest, null, 2)}\n`,
    'utf8',
  );

  const coreRulePath = path.join(srcRoot, 'rules', 'stackpowers.md');
  const rawCoreRule = fs.existsSync(coreRulePath)
    ? fs.readFileSync(coreRulePath, 'utf8')
    : '# Stackpowers Core Rules\n\nRoute requests through `skills/using-stackpowers/SKILL.md`.';
  const coreRuleBody = rawCoreRule.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim();
  const mdcContent = [
    '---',
    'description: Stackpowers adaptive engineering router and real-product verification policy',
    'globs: "**/*"',
    'alwaysApply: true',
    '---',
    '',
    coreRuleBody,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(cursorRulesDir, 'stackpowers.mdc'), mdcContent, 'utf8');

  finalizeHostBundle(dstRoot, 'cursor');
}

function collectFilesWithSha256(baseDir, filterFn = null) {
  const results = [];
  if (!fs.existsSync(baseDir)) return results;

  function walk(current) {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const relPath = toPosix(path.relative(baseDir, full));
        if (filterFn && !filterFn(relPath, full)) continue;
        const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        results.push({ relPath, sha256: hash });
      }
    }
  }

  walk(baseDir);
  results.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return results;
}

export function computeBundleDigest(bundleDir) {
  const files = collectFilesWithSha256(bundleDir);
  const canonical = files.map((f) => `${f.sha256}  ${f.relPath}\n`).join('');
  const digest = crypto.createHash('sha256').update(canonical).digest('hex');
  return { fileCount: files.length, digest, files };
}

function collectActiveOutputHashes(resolvedOut, { includeUnified, targetHosts, manifestFile, precomputed = null }) {
  const entries = [];
  if (includeUnified) {
    const uFiles = precomputed?.unified || collectFilesWithSha256(path.join(resolvedOut, 'unified'));
    for (const f of uFiles) {
      entries.push({ relPath: `unified/${f.relPath}`, sha256: f.sha256 });
    }
  }
  for (const h of targetHosts) {
    const hFiles = precomputed?.hosts?.[h] || collectFilesWithSha256(path.join(resolvedOut, 'hosts', h));
    for (const f of hFiles) {
      entries.push({ relPath: `hosts/${h}/${f.relPath}`, sha256: f.sha256 });
    }
  }
  if (fs.existsSync(manifestFile)) {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(manifestFile)).digest('hex');
    entries.push({ relPath: 'release-manifest.json', sha256: hash });
  }
  entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return entries;
}

function readGitCommit(rootDir) {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return sha || 'unavailable';
  } catch {
    return 'unavailable';
  }
}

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

function runHostVerifier(host, hostDir) {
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

export function packageRelease({
  rootDir = DEFAULT_ROOT,
  outDir = null,
  version = null,
  host = 'all',
  verifyHosts = false,
} = {}) {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    return {
      ok: false,
      valid: false,
      exitCode: 2,
      error: `Source root directory does not exist: ${rootDir}`,
      errors: [{ code: 'INVALID_ROOT', file: '.', message: `Source root directory does not exist: ${rootDir}` }],
      warnings: [],
    };
  }

  if (!VALID_HOSTS.has(host)) {
    return {
      ok: false,
      valid: false,
      exitCode: 2,
      error: `Unknown --host value "${host}". Expected one of: ${[...VALID_HOSTS].join(', ')}`,
      errors: [],
      warnings: [],
    };
  }

  const pre = prevalidateSource(resolvedRoot);
  if (!pre.valid) {
    const missingDesc = [...pre.errors, ...pre.warnings].map((item) => item.message || item.file).join('; ');
    return {
      ok: false,
      valid: false,
      exitCode: 1,
      rootDir: resolvedRoot,
      error: `Source pre-validation failed: ${missingDesc}`,
      errors: pre.errors,
      warnings: pre.warnings,
    };
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(resolvedRoot, 'package.json'), 'utf8'));
  const resolvedVersion = pkg.version;
  if (typeof resolvedVersion !== 'string' || !resolvedVersion.trim() || (version !== null && version !== resolvedVersion)) {
    const message = 'Release version must match a non-empty package.json version';
    return {
      ok: false,
      valid: false,
      exitCode: 1,
      error: message,
      errors: [{ code: 'RELEASE_VERSION_MISMATCH', file: 'package.json', message }],
      warnings: [],
    };
  }
  const resolvedOut = path.resolve(outDir || path.join(resolvedRoot, 'dist'));
  fs.mkdirSync(resolvedOut, { recursive: true });

  const includeUnified = host === 'all' || host === 'unified';
  const targetHosts =
    host === 'all' ? ['claude', 'agy', 'codex', 'opencode', 'cursor'] : host === 'unified' ? [] : [host];

  const checksumsFile = path.join(resolvedOut, 'SHA256SUMS.txt');
  const manifestFile = path.join(resolvedOut, 'release-manifest.json');
  fs.rmSync(path.join(resolvedOut, 'unified'), { recursive: true, force: true });
  fs.rmSync(path.join(resolvedOut, 'hosts'), { recursive: true, force: true });
  fs.rmSync(manifestFile, { force: true });
  fs.rmSync(checksumsFile, { force: true });

  const precomputedHashes = { unified: null, hosts: {} };
  let bundleDir = null;
  let unifiedInfo = null;
  if (includeUnified) {
    bundleDir = path.join(resolvedOut, 'unified');
    stageUnifiedBundle(resolvedRoot, bundleDir, resolvedOut);
    const selfVal = validateBundle({ rootDir: bundleDir, strict: true });
    if (!selfVal.valid) {
      return {
        ok: false,
        valid: false,
        exitCode: 1,
        rootDir: resolvedRoot,
        bundleDir,
        error: `Staged unified bundle failed strict self-validation`,
        errors: selfVal.errors,
        warnings: selfVal.warnings,
      };
    }
    const stats = computeBundleDigest(bundleDir);
    precomputedHashes.unified = stats.files;
    unifiedInfo = {
      staged: true,
      dir: bundleDir,
      relDir: 'unified',
      fileCount: stats.fileCount,
      digest: stats.digest,
    };
  }

  const hostsMeta = {};
  const stagers = {
    claude: stageClaudeBundle,
    agy: stageAgyBundle,
    codex: stageCodexBundle,
    opencode: stageOpencodeBundle,
    cursor: stageCursorBundle,
  };

  for (const h of targetHosts) {
    const hostDir = path.join(resolvedOut, 'hosts', h);
    stagers[h](resolvedRoot, hostDir, resolvedOut, resolvedVersion);
    const hostVal = validateBundle({ rootDir: hostDir, strict: true });
    if (!hostVal.valid || hostVal.bundleProfile !== h) {
      const errors = [...hostVal.errors];
      if (hostVal.bundleProfile !== h) {
        errors.push({
          code: 'HOST_PROFILE_MISMATCH',
          file: `hosts/${h}`,
          message: `Expected staged host bundle profile "${h}", got "${hostVal.bundleProfile}"`,
        });
      }
      return {
        ok: false,
        valid: false,
        exitCode: 1,
        rootDir: resolvedRoot,
        outDir: resolvedOut,
        bundleDir,
        error: `Staged ${h} bundle failed strict self-validation`,
        errors,
        warnings: hostVal.warnings,
      };
    }
    const stats = computeBundleDigest(hostDir);
    precomputedHashes.hosts[h] = stats.files;
    hostsMeta[h] = {
      staged: true,
      dir: hostDir,
      relDir: `hosts/${h}`,
      // Historical CLI compatibility label, not a live-session result for this build.
      supportStatus: h === 'claude' ? 'manifest-and-hook-validated' : 'unverified-live',
      liveSession: 'not-run',
      fileCount: stats.fileCount,
      digest: stats.digest,
    };
    if (verifyHosts) {
      try {
        hostsMeta[h].liveValidation = runHostVerifier(h, hostDir);
      } catch (err) {
        return {
          ok: false,
          valid: false,
          exitCode: 1,
          rootDir: resolvedRoot,
          outDir: resolvedOut,
          bundleDir,
          error: `Host verification failed for ${h}: ${err.message}`,
          errors: [{ code: 'HOST_VERIFY_FAILED', file: `hosts/${h}`, message: err.message }],
          warnings: [],
        };
      }
    }
  }

  const stagedFilesCount =
    (unifiedInfo ? unifiedInfo.fileCount : 0) +
    Object.values(hostsMeta).reduce((acc, item) => acc + (item.staged ? item.fileCount : 0), 0);

  // Preserve absolute paths in the local API response, never in distributed metadata.
  const portable = (info) => ({ ...info, dir: info.relDir });
  const portableHosts = Object.fromEntries(Object.entries(hostsMeta).map(([key, info]) =>
    [key, { ...portable(info), supportStatus: info.liveValidation ? info.supportStatus : 'unverified-live' }]));
  const manifest = {
    name: pkg.name || 'stackpowers',
    version: resolvedVersion,
    source_commit: readGitCommit(resolvedRoot),
    bundleDir: unifiedInfo?.relDir ?? null,
    outDir: '.',
    unified: unifiedInfo && portable(unifiedInfo),
    hosts: portableHosts,
    checksumsFile: path.basename(checksumsFile),
    manifestFile: path.basename(manifestFile),
    stagedFileCount: stagedFilesCount,
    fileCount: stagedFilesCount + 1,
  };

  fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const allHashed = collectActiveOutputHashes(resolvedOut, { includeUnified, targetHosts, manifestFile, precomputed: precomputedHashes });
  const checksumLines = allHashed.map((entry) => `${entry.sha256}  ${entry.relPath}`);
  fs.writeFileSync(checksumsFile, `${checksumLines.join('\n')}\n`, 'utf8');

  if (allHashed.length !== manifest.fileCount) {
    manifest.fileCount = allHashed.length;
    fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const updatedHashed = collectActiveOutputHashes(resolvedOut, { includeUnified, targetHosts, manifestFile, precomputed: precomputedHashes });
    fs.writeFileSync(
      checksumsFile,
      `${updatedHashed.map((entry) => `${entry.sha256}  ${entry.relPath}`).join('\n')}\n`,
      'utf8',
    );
  }

  return {
    ok: true,
    valid: true,
    exitCode: 0,
    name: manifest.name,
    version: resolvedVersion,
    source_commit: manifest.source_commit,
    outDir: resolvedOut,
    bundleDir,
    hosts: hostsMeta,
    checksumsFile,
    manifestFile,
    fileCount: allHashed.length,
  };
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
