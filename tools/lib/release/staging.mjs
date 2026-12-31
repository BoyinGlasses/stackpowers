import fs from 'node:fs';
import path from 'node:path';

export const VALID_HOSTS = new Set(['all', 'unified', 'claude', 'agy', 'codex', 'opencode', 'cursor']);
export const ALL_ADAPTER_HOSTS = ['claude', 'agy', 'codex', 'opencode', 'cursor'];
const HOSTS_WITH_SESSION_HOOK = new Set(['claude', 'agy', 'codex']);

const COMMON_FILES = ['LICENSE', 'UPSTREAM.md', 'README.md', 'CHANGELOG.md', 'package.json'];
const COMMON_DIRS = [
  'assets',
  'bin',
  'tools',
  'schemas',
  'templates',
  'skills',
  'playbooks',
  'principles',
  'lenses',
  'roles',
  'integrations',
  'docs',
];
const DEV_TOOL_EXCLUDED_DIRS = new Set(['tools/lib/eval', 'tools/lib/release']);
const DEV_TOOL_EXCLUDED_FILES = new Set([
  'tools/run-ci-tests.mjs',
  'tools/archive-release.mjs',
  'tools/package-release.mjs',
  'tools/lib/eval-runner.mjs',
  'tools/lib/pilot-harness.mjs',
  'tools/lib/prose-ablation.mjs',
]);
const SKIP_NAMES = new Set(['.git', '.stackpowers', 'dist', 'node_modules', '.DS_Store', 'Thumbs.db']);

export function toPosix(relPath) {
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
    const excludeDirs = dirRel === 'tools' ? DEV_TOOL_EXCLUDED_DIRS : new Set();
    const excludeRelPaths =
      dirRel === 'assets'
        ? new Set(['assets/banner.png'])
        : dirRel === 'tools'
          ? DEV_TOOL_EXCLUDED_FILES
          : new Set();
    copyDirRecursive(path.join(srcRoot, dirRel), path.join(dstRoot, dirRel), {
      excludeDirs,
      excludeRelPaths,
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

export function stageUnifiedBundle(srcRoot, dstRoot, outDirAbs) {
  fs.rmSync(dstRoot, { recursive: true, force: true });
  copyCommonContent(srcRoot, dstRoot, outDirAbs, { host: 'unified' });

  for (const fileRel of ['plugin.json', 'hooks.json', 'mcp_config.json', 'index.js']) {
    copyFileIfPresent(srcRoot, dstRoot, fileRel);
  }

  for (const dirRel of ['.claude-plugin', '.codex-plugin', '.agents', '.opencode', 'hooks', 'rules', 'evals', 'fixtures']) {
    copyDirRecursive(path.join(srcRoot, dirRel), path.join(dstRoot, dirRel), {
      excludeDirs: new Set(['.agents/teamwork']),
      srcRoot,
      outDirAbs,
    });
  }
  copyFileIfPresent(srcRoot, dstRoot, 'tools/lib/eval-runner.mjs');
  copyFileIfPresent(srcRoot, dstRoot, 'tools/lib/prose-ablation.mjs');
  copyDirRecursive(path.join(srcRoot, 'tools', 'lib', 'eval'), path.join(dstRoot, 'tools', 'lib', 'eval'), {
    srcRoot,
    outDirAbs,
  });
}

export function stageClaudeBundle(srcRoot, dstRoot, outDirAbs) {
  fs.rmSync(dstRoot, { recursive: true, force: true });
  copyCommonContent(srcRoot, dstRoot, outDirAbs, { host: 'claude' });

  copyFileIfPresent(srcRoot, dstRoot, '.claude-plugin/plugin.json');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/hooks.json');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/session-start.mjs');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/gate-hook.mjs');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/fast-entry.mjs');
  copyDirRecursive(path.join(srcRoot, 'hooks', 'lib'), path.join(dstRoot, 'hooks', 'lib'), {
    srcRoot,
    outDirAbs,
  });
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/pre-compact.mjs');
  finalizeHostBundle(dstRoot, 'claude');
}

export function stageAgyBundle(srcRoot, dstRoot, outDirAbs) {
  fs.rmSync(dstRoot, { recursive: true, force: true });
  copyCommonContent(srcRoot, dstRoot, outDirAbs, { host: 'agy' });

  copyFileIfPresent(srcRoot, dstRoot, 'plugin.json');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks.json');
  copyFileIfPresent(srcRoot, dstRoot, 'mcp_config.json');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/session-start.mjs');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/gate-hook.mjs');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/fast-entry.mjs');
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

export function stageCodexBundle(srcRoot, dstRoot, outDirAbs) {
  fs.rmSync(dstRoot, { recursive: true, force: true });
  copyCommonContent(srcRoot, dstRoot, outDirAbs, { host: 'codex' });

  for (const dirRel of ['.codex-plugin', '.agents']) {
    copyDirRecursive(path.join(srcRoot, dirRel), path.join(dstRoot, dirRel), {
      excludeDirs: new Set(['.agents/teamwork']),
      srcRoot,
      outDirAbs,
    });
  }
  copyFileIfPresent(srcRoot, dstRoot, 'mcp_config.json');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/codex-hooks.json');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/session-start.mjs');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/gate-hook.mjs');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/fast-entry.mjs');
  copyDirRecursive(path.join(srcRoot, 'hooks', 'lib'), path.join(dstRoot, 'hooks', 'lib'), {
    srcRoot,
    outDirAbs,
  });
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/pre-compact.mjs');
  finalizeHostBundle(dstRoot, 'codex');
}

export function stageOpencodeBundle(srcRoot, dstRoot, outDirAbs) {
  fs.rmSync(dstRoot, { recursive: true, force: true });
  copyCommonContent(srcRoot, dstRoot, outDirAbs, { host: 'opencode' });

  copyFileIfPresent(srcRoot, dstRoot, 'index.js');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/gate-hook.mjs');
  copyFileIfPresent(srcRoot, dstRoot, 'hooks/fast-entry.mjs');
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

export function stageCursorBundle(srcRoot, dstRoot, outDirAbs, resolvedVersion) {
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

export const HOST_STAGERS = {
  claude: stageClaudeBundle,
  agy: stageAgyBundle,
  codex: stageCodexBundle,
  opencode: stageOpencodeBundle,
  cursor: stageCursorBundle,
};
