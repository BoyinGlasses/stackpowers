import fs from 'node:fs';
import path from 'node:path';

export const COMMON_REQUIRED_FILES = [
  'LICENSE',
  'UPSTREAM.md',
  'README.md',
  'package.json',
  'skills/using-stackpowers/SKILL.md',
  'registry/capabilities.json',
];

export const HOST_REQUIRED_FILES = {
  claude: ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'hooks/session-start.mjs', 'hooks/gate-hook.mjs'],
  agy: ['plugin.json', 'hooks.json', 'rules/stackpowers.md', 'hooks/session-start.mjs', 'hooks/gate-hook.mjs'],
  codex: ['.codex-plugin/plugin.json', '.agents/plugins/marketplace.json', 'hooks/codex-hooks.json', 'hooks/session-start.mjs', 'hooks/gate-hook.mjs'],
  opencode: ['index.js', '.opencode/plugins/stackpowers.js', 'hooks/gate-hook.mjs'],
  cursor: ['.cursor-plugin/plugin.json', '.cursor/rules/stackpowers.mdc'],
};

export const HOST_PRESENCE_MARKERS = {
  claude: ['.claude-plugin/plugin.json', 'hooks/hooks.json'],
  agy: ['plugin.json', 'hooks.json', 'rules/stackpowers.md'],
  codex: ['.codex-plugin/plugin.json', '.agents/plugins/marketplace.json'],
  opencode: ['index.js', '.opencode/plugins/stackpowers.js'],
  cursor: ['.cursor-plugin/plugin.json', '.cursor/rules/stackpowers.mdc'],
};

export const REQUIRED_FILES = [
  ...COMMON_REQUIRED_FILES,
  'plugin.json',
  'hooks.json',
  'rules/stackpowers.md',
  '.claude-plugin/plugin.json',
  '.claude-plugin/marketplace.json',
  'hooks/hooks.json',
  'hooks/codex-hooks.json',
  'hooks/session-start.mjs',
  'hooks/gate-hook.mjs',
  '.codex-plugin/plugin.json',
  '.agents/plugins/marketplace.json',
  'index.js',
  '.opencode/plugins/stackpowers.js',
];

export const FORBIDDEN_ROOT_FILES = ['AGENTS.md', 'GEMINI.md', 'CLAUDE.md'];
export const MARKDOWN_ROOT_FILES = ['README.md', 'CHANGELOG.md', 'UPSTREAM.md'];
export const MARKDOWN_SCAN_DIRS = [
  'rules',
  'docs',
  'adapters',
  'evals',
  'integrations',
  'skills',
  'playbooks',
  'principles',
  'lenses',
  'roles',
  'templates',
];
export const ANTIGRAVITY_RULE_MAX_BYTES = 24000;

export function detectBundleProfile(root) {
  if (fs.existsSync(path.join(root, '.claude-plugin/marketplace.json'))) {
    return 'unified';
  }
  const presentHosts = [];
  for (const [host, markers] of Object.entries(HOST_PRESENCE_MARKERS)) {
    if (markers.some((rel) => fs.existsSync(path.join(root, rel)))) {
      presentHosts.push(host);
    }
  }
  return presentHosts.length === 1 ? presentHosts[0] : 'unified';
}

export function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 24) return null;
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== sig[i]) return null;
  }
  const type = buf.subarray(12, 16).toString('ascii');
  if (type !== 'IHDR') return null;
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bytes: buf.length,
  };
}

export function readJsonSafe(filePath, errors, label) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    errors.push({ code: 'INVALID_JSON', file: label, message: `Invalid JSON in ${label}: ${err.message}` });
    return null;
  }
}

export function listFilesRecursive(dir, filterFn) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, filterFn));
    } else if (!filterFn || filterFn(full)) {
      out.push(full);
    }
  }
  return out;
}

export function resolveInsideRoot(rootDir, relPath) {
  const cleaned = relPath.replace(/^\.\//, '');
  return path.resolve(rootDir, cleaned);
}

export function isEscapingRelative(rel) {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel);
}

export function realpathCached(targetAbs, cache = null) {
  if (!cache) return fs.realpathSync.native(targetAbs);
  let val = cache.get(targetAbs);
  if (val === undefined) {
    val = fs.realpathSync.native(targetAbs);
    cache.set(targetAbs, val);
  }
  return val;
}

export function isPathInsideRoot(rootDir, rootReal, candidateAbs, realpathCache = null) {
  const relLex = path.relative(rootDir, candidateAbs);
  if (isEscapingRelative(relLex)) return false;
  if (!fs.existsSync(candidateAbs)) return true;
  const relReal = path.relative(rootReal, realpathCached(candidateAbs, realpathCache));
  return !isEscapingRelative(relReal);
}
