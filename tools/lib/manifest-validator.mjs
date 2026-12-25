import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { lintSkillTriggers, parseSkillFrontmatter } from './trigger-lint.mjs';
import { REQUIRED_RECEIPT_FIELDS, VALID_ARTIFACT_KINDS, VALID_VERDICTS } from './evidence.mjs';

export { parseSkillFrontmatter };

const COMMON_REQUIRED_FILES = [
  'LICENSE',
  'UPSTREAM.md',
  'README.md',
  'package.json',
  'skills/using-stackpowers/SKILL.md',
  'registry/capabilities.json',
];

const HOST_REQUIRED_FILES = {
  claude: ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'hooks/session-start.mjs', 'hooks/gate-hook.mjs'],
  agy: ['plugin.json', 'hooks.json', 'rules/stackpowers.md', 'hooks/session-start.mjs', 'hooks/gate-hook.mjs'],
  codex: ['.codex-plugin/plugin.json', '.agents/plugins/marketplace.json', 'hooks/codex-hooks.json', 'hooks/gate-hook.mjs'],
  opencode: ['index.js', '.opencode/plugins/stackpowers.js', 'hooks/gate-hook.mjs'],
  cursor: ['.cursor-plugin/plugin.json', '.cursor/rules/stackpowers.mdc'],
};

const HOST_PRESENCE_MARKERS = {
  claude: ['.claude-plugin/plugin.json', 'hooks/hooks.json'],
  agy: ['plugin.json', 'hooks.json', 'rules/stackpowers.md'],
  codex: ['.codex-plugin/plugin.json', '.agents/plugins/marketplace.json'],
  opencode: ['index.js', '.opencode/plugins/stackpowers.js'],
  cursor: ['.cursor-plugin/plugin.json', '.cursor/rules/stackpowers.mdc'],
};

const REQUIRED_FILES = [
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

function detectBundleProfile(root) {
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

const FORBIDDEN_ROOT_FILES = ['AGENTS.md', 'GEMINI.md', 'CLAUDE.md'];
const MARKDOWN_ROOT_FILES = ['README.md', 'CHANGELOG.md', 'UPSTREAM.md'];
const MARKDOWN_SCAN_DIRS = [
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
const VALID_KINDS = new Set([
  'meta',
  'skill',
  'playbook',
  'principle',
  'lens',
  'role',
  'reference',
  'tool',
  'hook',
  'adapter',
  'integration',
]);
const VALID_RIGORS = new Set(['direct', 'verified', 'engineered', 'orchestrated', 'product-engineering']);
const VALID_EXECUTORS = new Set(['T0', 'T1', 'T2', 'T3', 'T4', 'adaptive', 'host']);
const VALID_DECISIONS = new Set(['inherit', 'merge', 'improve', 'replace', 'exclude', 'extend']);
const UNSAFE_HOOK_RE = /\b(bash|sh|python3?|jq|bun|powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd(?:\.exe)?|wsl(?:\.exe)?)\b/i;
const VALID_CONTRACT_ENDPOINTS = new Set([
  'explain',
  'plan',
  'review',
  'implement-and-verify',
  'accepted',
  'merge-ready',
  'merged',
  'deployed',
]);
const REQUIRED_CONTRACT_FIELDS = [
  'id',
  'revision',
  'intent',
  'goal',
  'non_goals',
  'invariants',
  'acceptance',
  'verification',
  'scope',
  'endpoint',
  'authority',
  'budget',
];
const ANTIGRAVITY_RULE_MAX_BYTES = 24000;

function readPngDimensions(filePath) {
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

function readJsonSafe(filePath, errors, label) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    errors.push({ code: 'INVALID_JSON', file: label, message: `Invalid JSON in ${label}: ${err.message}` });
    return null;
  }
}

function extractMarkdownLinks(markdown) {
  const links = [];
  const linkRe = /\[[^\]]*\]\(([^)]+)\)/g;
  let m;
  while ((m = linkRe.exec(markdown)) !== null) {
    const rawInner = m[1].trim();
    const angleMatch = rawInner.match(/^<([^>]+)>/);
    const rawTarget = angleMatch ? angleMatch[1].trim() : rawInner.split(/\s+/)[0];
    if (!rawTarget || /^(https?:|mailto:|#)/i.test(rawTarget)) continue;
    const targetWithoutAnchor = rawTarget.split('#')[0];
    if (targetWithoutAnchor) links.push(targetWithoutAnchor);
  }
  return links;
}

function listFilesRecursive(dir, filterFn) {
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

function resolveInsideRoot(rootDir, relPath) {
  const cleaned = relPath.replace(/^\.\//, '');
  return path.resolve(rootDir, cleaned);
}

function isEscapingRelative(rel) {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel);
}

function realpathCached(targetAbs, cache = null) {
  if (!cache) return fs.realpathSync.native(targetAbs);
  let val = cache.get(targetAbs);
  if (val === undefined) {
    val = fs.realpathSync.native(targetAbs);
    cache.set(targetAbs, val);
  }
  return val;
}

function isPathInsideRoot(rootDir, rootReal, candidateAbs, realpathCache = null) {
  const relLex = path.relative(rootDir, candidateAbs);
  if (isEscapingRelative(relLex)) return false;
  if (!fs.existsSync(candidateAbs)) return true;
  const relReal = path.relative(rootReal, realpathCached(candidateAbs, realpathCache));
  return !isEscapingRelative(relReal);
}

function checkMarkdownLinks(mdFile, root, checkedPaths, errors, rootReal = fs.existsSync(root) ? fs.realpathSync.native(root) : root, realpathCache = null) {
  const mdText = fs.readFileSync(mdFile, 'utf8');
  const relSource = path.relative(root, mdFile).replace(/\\/g, '/');
  for (const target of extractMarkdownLinks(mdText)) {
    const resolvedRaw = path.resolve(path.dirname(mdFile), target);
    let decoded = target;
    try {
      decoded = decodeURIComponent(target);
    } catch {
      decoded = target;
    }
    const resolvedDecoded = path.resolve(path.dirname(mdFile), decoded);
    const resolved = fs.existsSync(resolvedDecoded) ? resolvedDecoded : resolvedRaw;
    checkedPaths.push(`${relSource} -> ${target}`);

    if (
      !isPathInsideRoot(root, rootReal, resolvedRaw, realpathCache) ||
      !isPathInsideRoot(root, rootReal, resolved, realpathCache)
    ) {
      errors.push({
        code: 'E23_BROKEN_MD_LINK',
        file: relSource,
        message: `Markdown reference escapes bundle root in ${relSource}: ${target}`,
      });
      continue;
    }

    if (!fs.existsSync(resolved)) {
      errors.push({
        code: 'E23_BROKEN_MD_LINK',
        file: relSource,
        message: `Broken markdown reference in ${relSource}: ${target}`,
      });
    }
  }
}

function isRemoteSourceRef(ref) {
  return /^(https?:\/\/|git@|github:|npm:)/i.test(ref);
}

function validateMarketplaceSources(market, root, rootReal, fileLabel, checkedPaths, errors) {
  if (!market || typeof market !== 'object' || !Array.isArray(market.plugins)) return;
  for (const plugin of market.plugins) {
    if (!plugin || typeof plugin !== 'object') continue;
    const src = plugin.source;
    const candidate =
      typeof src === 'string'
        ? src
        : src && typeof src === 'object'
          ? src.path ||
            (typeof src.url === 'string' && !isRemoteSourceRef(src.url) ? src.url : null)
          : null;
    if (typeof candidate === 'string' && candidate.trim() && !isRemoteSourceRef(candidate.trim())) {
      const trimmed = candidate.trim();
      checkedPaths.push(`${fileLabel}:${trimmed}`);
      const resolved = resolveInsideRoot(root, trimmed);
      if (!isPathInsideRoot(root, rootReal, resolved) || !fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        errors.push({
          code: 'E23_BROKEN_MARKETPLACE_SOURCE',
          file: fileLabel,
          message: `Marketplace plugin "${plugin.name || '?'}" local source must resolve to an existing directory: ${trimmed}`,
        });
      }
    }
  }
}

function validateHookCommands(commands, fileLabel, errors) {
  for (const cmd of commands) {
    if (typeof cmd !== 'string' || !cmd.trim()) {
      errors.push({ code: 'HOOK_EMPTY_COMMAND', file: fileLabel, message: `Empty hook command in ${fileLabel}` });
      continue;
    }
    if (UNSAFE_HOOK_RE.test(cmd)) {
      errors.push({
        code: 'HOOK_UNSAFE_SHELL',
        file: fileLabel,
        message: `Unsafe Windows shell dependency in ${fileLabel}: "${cmd}"`,
      });
    }
    if (!/\bnode\b/i.test(cmd)) {
      errors.push({
        code: 'HOOK_NOT_NODE',
        file: fileLabel,
        message: `Hook command in ${fileLabel} must invoke node directly: "${cmd}"`,
      });
    }
  }
}

// Only synchronous, plugin-root-relative gates: no Claude bootstrap or alternate command overrides.
function validateCodexHooks(root, rootReal, errors, pkgVersion) {
  const file = 'hooks/codex-hooks.json';
  for (const rel of [file, 'hooks/gate-hook.mjs']) {
    const target = path.join(root, rel);
    if (!isPathInsideRoot(root, rootReal, target) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
      errors.push({ code: 'E23_HOOK_TARGET', file: rel, message: 'Codex hook target missing or outside bundle' });
      return;
    }
  }
  const config = readJsonSafe(path.join(root, file), errors, file);
  const minVer = typeof pkgVersion === 'string' && pkgVersion.trim() ? pkgVersion.trim() : '';
  const command = `node -e "var f=require('node:fs'),p=require('node:path'),o=require('node:os'),u=require('node:url'),e=process.env,h='',hit=0,mv='${minVer}',evn=process.argv[process.argv.length-1];try{h=o.homedir()}catch(x){}function pv(v){var m=String(v).trim().replace(/^v/i,'').split('+')[0].match(/^(\\d+)\\.(\\d+)\\.(\\d+)(?:-([0-9A-Za-z.-]+))?$/);return m?[+m[1],+m[2],+m[3],m[4]?m[4].split('.'):[]]:null}function cmp(a,b){var x=pv(a),y=pv(b);if(!x||!y)return -1;for(var i=0;i<3;i++)if(x[i]!==y[i])return x[i]<y[i]?-1:1;var xp=x[3],yp=y[3];if(!xp.length&&!yp.length)return 0;if(!xp.length)return 1;if(!yp.length)return -1;for(var j=0;j<Math.max(xp.length,yp.length);j++){if(j>=xp.length)return -1;if(j>=yp.length)return 1;var xn=/^\\d+$/.test(xp[j]),yn=/^\\d+$/.test(yp[j]);if(xn&&yn){var d=+xp[j]-+yp[j];if(d)return d<0?-1:1}else if(xn!==yn)return xn?-1:1;else if(xp[j]!==yp[j])return xp[j]<yp[j]?-1:1}return 0}function ok(r){try{var j=JSON.parse(f.readFileSync(p.resolve(r,'.codex-plugin','plugin.json'),'utf8'));if(!j||j.name!=='stackpowers')return false;if(typeof j.version==='string'&&cmp(j.version,mv)<0){process.stderr.write('[stackpowers] codex hook ('+evn+'): skipping stale plugin version '+j.version+' at '+r+' (requires >='+mv+')\\n');return false}return true}catch(x){return false}}function chk(cf){if(!f.existsSync(cf))return 0;try{var c=JSON.parse(f.readFileSync(cf,'utf8'));return c&&c.active===false?-1:1}catch(x){return 1}}function act(sd){if(!sd||typeof sd!=='string')return false;var cur=p.resolve(sd);while(true){var st=chk(p.join(cur,'.stackpowers','contract.json'));if(st!==0)return st>0;var dg=p.join(cur,'.git');try{var gs=f.statSync(dg);if(gs.isDirectory())return false;if(gs.isFile()){var gm=f.readFileSync(dg,'utf8').trim().match(/^gitdir:\\s*(.+)$/i);if(!gm)return true;var gd=p.resolve(cur,gm[1].trim()),cl=p.join(gd,'commondir');if(!f.existsSync(cl)&&p.basename(p.dirname(gd))==='worktrees')return true;var cm=f.existsSync(cl)?p.resolve(gd,f.readFileSync(cl,'utf8').trim()):gd;return chk(p.join(p.dirname(cm),'.stackpowers','contract.json'))>0}}catch(x){}var par=p.dirname(cur);if(par===cur)return false;cur=par}}function fail(msg){process.stderr.write('[stackpowers] codex hook ('+evn+'): '+msg+'\\n');var ev=null;try{if(!process.stdin.isTTY){var raw=f.readFileSync(0,'utf8');if(raw&&raw.trim())ev=JSON.parse(raw)}}catch(x){}var dirs=[process.cwd()];if(ev&&typeof ev==='object'){for(var k of['cwd','directory','workspacePath'])if(typeof ev[k]==='string'&&ev[k].trim())dirs.push(ev[k].trim());if(Array.isArray(ev.workspacePaths))for(var w of ev.workspacePaths)if(typeof w==='string'&&w.trim())dirs.push(w.trim());var ta=ev.tool_input||ev.args;if(ta&&typeof ta==='object')for(var tk of['cwd','Cwd','workdir'])if(typeof ta[tk]==='string'&&ta[tk].trim())dirs.push(ta[tk].trim())}var blocked=!(evn==='Stop'&&ev&&ev.stop_hook_active===true)&&dirs.some(act);var out=blocked?(evn==='PreToolUse'?{hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'E15/E31: Stackpowers PreToolUse hook failed closed ('+msg+').'}}:{decision:'block',reason:'E15/E31: Stackpowers Stop hook failed closed ('+msg+').'}):{};process.stdout.write(JSON.stringify(out)+'\\n')}for(var d of[e.STACKPOWERS_PLUGIN_ROOT,e.PLUGIN_ROOT,e.CODEX_PLUGIN_ROOT,e.CODEX_HOME?p.join(e.CODEX_HOME,'plugins','stackpowers'):'',h?p.join(h,'.codex','plugins','stackpowers'):'']){if(d&&String(d).trim()){var r=p.resolve(String(d).trim()),s=p.resolve(r,'hooks','gate-hook.mjs');if(f.existsSync(s)&&ok(r)){hit=1;import(u.pathToFileURL(s).href).then(function(m){return m.main()}).catch(function(err){fail((err&&err.message)||String(err))});break;}}}if(hit===0)fail('STACKPOWERS_PLUGIN_ROOT/PLUGIN_ROOT unset or plugin not found')" -- --codex --event `;
  const handler = (event) => ({ type: 'command', command: command + event, timeout: 10 });
  const expected = {
    hooks: {
      PreToolUse: [{ matcher: '^(Bash|apply_patch|Read|read_file|Grep|Glob|mcp__.*)$', hooks: [handler('PreToolUse')] }],
      Stop: [{ hooks: [handler('Stop')] }],
    },
  };
  if (minVer && config?.hooks && typeof config.hooks === 'object') {
    const codexCmds = [];
    for (const group of Object.values(config.hooks)) {
      for (const item of Array.isArray(group) ? group : []) {
        for (const h of Array.isArray(item?.hooks) ? item.hooks : []) {
          if (typeof h?.command === 'string') codexCmds.push(h.command);
        }
      }
    }
    if (codexCmds.some((c) => {
      const m = c.match(/\bmv='([^']*)'/);
      return !m || m[1] !== minVer;
    })) {
      errors.push({
        code: 'RELEASE_VERSION_MISMATCH',
        file,
        message: `${file} minimum plugin version stamp must match package.json (${minVer})`,
      });
    }
  }
  if (!isDeepStrictEqual(config, expected)) {
    errors.push({ code: 'CODEX_HOOKS_INVALID', file, message: 'Expected only the native PreToolUse and Stop gates' });
  }
}

export function validateBundle({ rootDir = process.cwd(), strict = false } = {}) {
  const root = path.resolve(rootDir);
  const rootReal = fs.existsSync(root) ? fs.realpathSync.native(root) : root;
  const errors = [];
  const warnings = [];
  const checkedPaths = [];
  const checkedMdFiles = new Set();
  const realpathCache = new Map();
  const checkMdOnce = (mdFile) => {
    const key = path.resolve(mdFile);
    if (checkedMdFiles.has(key) || !fs.existsSync(key)) return;
    checkedMdFiles.add(key);
    checkMarkdownLinks(key, root, checkedPaths, errors, rootReal, realpathCache);
  };

  const bundleProfile = detectBundleProfile(root);
  const requiredFiles =
    bundleProfile === 'unified'
      ? REQUIRED_FILES
      : [...COMMON_REQUIRED_FILES, ...HOST_REQUIRED_FILES[bundleProfile]];

  for (const rel of requiredFiles) {
    const abs = path.join(root, rel);
    checkedPaths.push(rel);
    if (!fs.existsSync(abs)) {
      errors.push({ code: 'E23_MISSING_FILE', file: rel, message: `Required file missing: ${rel}` });
    }
  }

  for (const forbidden of FORBIDDEN_ROOT_FILES) {
    if (fs.existsSync(path.join(root, forbidden))) {
      errors.push({
        code: 'FORBIDDEN_ROOT_RULE_FILE',
        file: forbidden,
        message: `Root ${forbidden} is forbidden (causes Antigravity/Claude validator warnings; use rules/*.md)`,
      });
    }
  }

  const rulesDir = path.join(root, 'rules');
  if (fs.existsSync(rulesDir)) {
    for (const entry of fs.readdirSync(rulesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const abs = path.join(rulesDir, entry.name);
      const size = fs.statSync(abs).size;
      if (size > ANTIGRAVITY_RULE_MAX_BYTES) {
        errors.push({
          code: 'RULE_TOO_LARGE',
          file: `rules/${entry.name}`,
          message: `rules/${entry.name} is ${size} bytes (max ${ANTIGRAVITY_RULE_MAX_BYTES})`,
        });
      }
      checkMdOnce(abs);
    }
  }

  const readmePath = path.join(root, 'README.md');
  if (fs.existsSync(readmePath)) {
    checkMdOnce(readmePath);
    const readme = fs.readFileSync(readmePath, 'utf8');
    if (!/\/plugin install\s+stackpowers\s+--marketplace\s+[^\s]+/.test(readme)) {
      warnings.push({
        code: 'README_INSTALL_HINT',
        file: 'README.md',
        message: 'README.md should include `/plugin install stackpowers --marketplace <owner>/<repo>`',
      });
    }
  }

  const upstreamPath = path.join(root, 'UPSTREAM.md');
  if (fs.existsSync(upstreamPath)) {
    checkMdOnce(upstreamPath);
    const upstreamText = fs.readFileSync(upstreamPath, 'utf8');
    const missingProvenance = [];
    if (!/obra\/superpowers/i.test(upstreamText)) missingProvenance.push('obra/superpowers reference');
    if (!/pstack/i.test(upstreamText)) missingProvenance.push('cursor/plugins/pstack reference');
    if (!/\b[0-9a-f]{40}\b/i.test(upstreamText)) missingProvenance.push('pinned 40-char commit SHA');
    if (!/Jesse Vincent/i.test(upstreamText) || !/\bMIT\b/.test(upstreamText)) {
      missingProvenance.push('upstream MIT license notice');
    }
    if (!/\b(inherit|merge|improve|replace|exclude|extend)\b/.test(upstreamText)) {
      missingProvenance.push('capability matrix decisions');
    }
    if (/\b(?:TBD|TODO)\b/i.test(upstreamText)) {
      missingProvenance.push('unresolved TBD/TODO placeholder');
    }
    if (missingProvenance.length > 0) {
      errors.push({
        code: 'UPSTREAM_PROVENANCE_INCOMPLETE',
        file: 'UPSTREAM.md',
        message: `UPSTREAM.md provenance/matrix incomplete: missing or invalid ${missingProvenance.join(', ')}`,
      });
    }
  }

  // package.json owns the release version, including in extracted host bundles.
  const pkgPath = path.join(root, 'package.json');
  const pkg = fs.existsSync(pkgPath) ? readJsonSafe(pkgPath, errors, 'package.json') : null;
  if (typeof pkg?.version !== 'string' || !pkg.version.trim() || pkg.version !== pkg.version.trim()) {
    errors.push({ code: 'INVALID_PACKAGE_VERSION', file: 'package.json', message: 'Expected a non-empty package version' });
  }
  function checkVersion(file, version) {
    if (pkg?.version && version !== pkg.version) {
      errors.push({ code: 'RELEASE_VERSION_MISMATCH', file, message: `${file} version must match package.json (${pkg.version})` });
    }
  }

  // Validate Claude plugin & marketplace
  const claudePluginPath = path.join(root, '.claude-plugin/plugin.json');
  if (fs.existsSync(claudePluginPath)) {
    const cp = readJsonSafe(claudePluginPath, errors, '.claude-plugin/plugin.json');
    checkVersion('.claude-plugin/plugin.json', cp?.version);
    if (cp) {
      if (!cp.version) {
        warnings.push({ code: 'CLAUDE_VERSION_MISSING', file: '.claude-plugin/plugin.json', message: 'Missing version' });
      }
      if (!cp.icon) {
        errors.push({ code: 'E23_ICON_MISSING', file: '.claude-plugin/plugin.json', message: 'Missing icon field' });
      } else {
        const iconAbs = resolveInsideRoot(root, cp.icon);
        checkedPaths.push(cp.icon);
        if (!isPathInsideRoot(root, rootReal, iconAbs) || !fs.existsSync(iconAbs)) {
          errors.push({ code: 'E23_MISSING_ICON', file: cp.icon, message: `Claude icon missing: ${cp.icon}` });
        } else if (cp.icon.toLowerCase().endsWith('.png')) {
          const dims = readPngDimensions(iconAbs);
          if (!dims || dims.width !== dims.height || dims.width < 512 || dims.width > 2048 || dims.bytes >= 2 * 1024 * 1024) {
            errors.push({
              code: 'INVALID_ICON_DIMS',
              file: cp.icon,
              message: `Icon ${cp.icon} must be square 512-2048px PNG <2MB`,
            });
          }
        }
      }
    }
  }

  const claudeMarketPath = path.join(root, '.claude-plugin/marketplace.json');
  if (fs.existsSync(claudeMarketPath)) {
    const cm = readJsonSafe(claudeMarketPath, errors, '.claude-plugin/marketplace.json');
    const entries = Array.isArray(cm?.plugins) ? cm.plugins.filter((p) => p?.name === 'stackpowers') : [];
    checkVersion('.claude-plugin/marketplace.json', entries.length === 1 ? entries[0].version : undefined);
    if (cm) {
      validateMarketplaceSources(cm, root, rootReal, '.claude-plugin/marketplace.json', checkedPaths, errors);
    }
  }

  // Validate Claude hooks/hooks.json
  const claudeHooksPath = path.join(root, 'hooks/hooks.json');
  if (fs.existsSync(claudeHooksPath)) {
    const ch = readJsonSafe(claudeHooksPath, errors, 'hooks/hooks.json');
    if (ch) {
      const cmds = [];
      for (const group of Object.values(ch.hooks || {})) {
        for (const item of Array.isArray(group) ? group : []) {
          for (const h of Array.isArray(item.hooks) ? item.hooks : []) {
            if (h.command) cmds.push(h.command);
          }
        }
      }
      validateHookCommands(cmds, 'hooks/hooks.json', errors);
      if (!cmds.some((c) => c.includes('session-start.mjs'))) {
        errors.push({
          code: 'E23_HOOK_TARGET',
          file: 'hooks/hooks.json',
          message: 'hooks/hooks.json does not reference hooks/session-start.mjs',
        });
      }
    }
  }

  // Validate Antigravity plugin.json & hooks.json
  const agyPluginPath = path.join(root, 'plugin.json');
  if (fs.existsSync(agyPluginPath)) {
    const ap = readJsonSafe(agyPluginPath, errors, 'plugin.json');
    checkVersion('plugin.json', ap?.version);
    if (ap) {
      // A root OpenAI extension replaces (rather than merges with) the Codex overlay.
      const inline = ap.extensions?.['com.openai'];
      if (inline && typeof inline === 'object' && inline.hooks !== './hooks/codex-hooks.json') {
        errors.push({
          code: 'CODEX_HOOKS_OVERRIDE',
          file: 'plugin.json',
          message: 'Root OpenAI extension overrides the native Codex hook path',
        });
      }
      if (typeof ap.description !== 'string' || ap.description.length > 160) {
        errors.push({
          code: 'AGY_DESC_LENGTH',
          file: 'plugin.json',
          message: 'Antigravity plugin.json description must be <= 160 chars',
        });
      }
      const logoAbs = ap.logo ? resolveInsideRoot(root, ap.logo) : null;
      if (!logoAbs || !isPathInsideRoot(root, rootReal, logoAbs) || !fs.existsSync(logoAbs)) {
        errors.push({
          code: 'E23_AGY_LOGO',
          file: 'plugin.json',
          message: `Antigravity logo missing on disk: ${ap.logo}`,
        });
      }
    }
  }

  const agyHooksPath = path.join(root, 'hooks.json');
  if (fs.existsSync(agyHooksPath)) {
    const ah = readJsonSafe(agyHooksPath, errors, 'hooks.json');
    if (ah) {
      if (Object.prototype.hasOwnProperty.call(ah, 'hooks')) {
        errors.push({
          code: 'AGY_HOOK_TOPLEVEL',
          file: 'hooks.json',
          message: 'Antigravity root hooks.json must use a named hook group, not top-level "hooks"',
        });
      }
      const cmds = [];
      for (const group of Object.values(ah)) {
        if (!group || typeof group !== 'object') continue;
        for (const entries of Object.values(group)) {
          for (const entry of Array.isArray(entries) ? entries : []) {
            if (entry.command) cmds.push(entry.command);
            for (const nested of Array.isArray(entry.hooks) ? entry.hooks : []) {
              if (nested && nested.command) cmds.push(nested.command);
            }
          }
        }
      }
      validateHookCommands(cmds, 'hooks.json', errors);
      if (typeof pkg?.version === 'string' && pkg.version.trim()) {
        const expectedMinVer = pkg.version.trim();
        if (cmds.some((cmd) => {
          const mvMatch = typeof cmd === 'string' ? cmd.match(/\bmv='([^']*)'/) : null;
          return !mvMatch || mvMatch[1] !== expectedMinVer;
        })) {
          errors.push({
            code: 'RELEASE_VERSION_MISMATCH',
            file: 'hooks.json',
            message: `hooks.json minimum plugin version stamp must match package.json (${expectedMinVer})`,
          });
        }
      }
      for (const cmd of cmds) {
        if (/['"]\.agents['"]|(?:,|\[)\s*['"]\.['"]/.test(cmd)) {
          errors.push({
            code: 'HOOK_UNTRUSTED_CWD',
            file: 'hooks.json',
            message: 'Antigravity root hooks.json must not probe untrusted CWD or .agents paths',
          });
        }
      }
    }
  }

  // Validate Codex manifests
  const codexPluginPath = path.join(root, '.codex-plugin/plugin.json');
  if (fs.existsSync(codexPluginPath)) {
    const xp = readJsonSafe(codexPluginPath, errors, '.codex-plugin/plugin.json');
    checkVersion('.codex-plugin/plugin.json', xp?.version);
    if (xp) {
      if (xp.hooks !== './hooks/codex-hooks.json') {
        errors.push({
          code: 'CODEX_HOOKS_PATH',
          file: '.codex-plugin/plugin.json',
          message: 'Codex must explicitly load ./hooks/codex-hooks.json instead of Claude hooks',
        });
      } else {
        validateCodexHooks(root, rootReal, errors, pkg?.version);
      }
      for (const ref of [xp.skills, xp.interface?.logo, xp.interface?.composerIcon].filter(Boolean)) {
        checkedPaths.push(ref);
        const refAbs = resolveInsideRoot(root, ref);
        if (!isPathInsideRoot(root, rootReal, refAbs) || !fs.existsSync(refAbs)) {
          errors.push({
            code: 'E23_CODEX_PATH',
            file: '.codex-plugin/plugin.json',
            message: `Codex manifest path missing on disk: ${ref}`,
          });
        }
      }
    }
  }

  const codexMarketPath = path.join(root, '.agents/plugins/marketplace.json');
  if (fs.existsSync(codexMarketPath)) {
    const xm = readJsonSafe(codexMarketPath, errors, '.agents/plugins/marketplace.json');
    if (xm) {
      validateMarketplaceSources(xm, root, rootReal, '.agents/plugins/marketplace.json', checkedPaths, errors);
    }
  }

  // Validate Cursor static bundle manifests when present
  const cursorPluginPath = path.join(root, '.cursor-plugin/plugin.json');
  if (fs.existsSync(cursorPluginPath)) {
    const curp = readJsonSafe(cursorPluginPath, errors, '.cursor-plugin/plugin.json');
    checkVersion('.cursor-plugin/plugin.json', curp?.version);
    if (curp) {
      for (const ref of [curp.skills, curp.rules, curp.icon].filter(Boolean)) {
        checkedPaths.push(ref);
        const refAbs = resolveInsideRoot(root, ref);
        if (!isPathInsideRoot(root, rootReal, refAbs) || !fs.existsSync(refAbs)) {
          errors.push({
            code: 'E23_CURSOR_PATH',
            file: '.cursor-plugin/plugin.json',
            message: `Cursor manifest path missing on disk: ${ref}`,
          });
        }
      }
    }
  }
  const cursorRulePath = path.join(root, '.cursor/rules/stackpowers.mdc');
  if (fs.existsSync(cursorRulePath)) {
    const mdc = fs.readFileSync(cursorRulePath, 'utf8');
    const mdcMatch = mdc.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/);
    if (!mdcMatch || !/\balwaysApply:\s*true\b/.test(mdcMatch[1]) || /^---(?:\r?\n|$)/.test(mdcMatch[2].trimStart())) {
      errors.push({
        code: 'CURSOR_MDC_FRONTMATTER',
        file: '.cursor/rules/stackpowers.mdc',
        message: '.cursor/rules/stackpowers.mdc requires a single YAML frontmatter block with alwaysApply: true',
      });
    }
    checkMdOnce(cursorRulePath);
  }

  // Validate package.json & OpenCode main
  if (pkg) {
    if (pkg.type !== 'module') {
      errors.push({ code: 'PKG_NOT_ESM', file: 'package.json', message: 'package.json must set "type": "module"' });
    }
    if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
      errors.push({
        code: 'PKG_NONZERO_DEPS',
        file: 'package.json',
        message: 'Stackpowers M1 requires zero runtime dependencies',
      });
    }
    if (pkg.main) {
      const mainAbs = resolveInsideRoot(root, pkg.main);
      if (!isPathInsideRoot(root, rootReal, mainAbs) || !fs.existsSync(mainAbs)) {
        errors.push({ code: 'E23_PKG_MAIN', file: 'package.json', message: `package.json main missing: ${pkg.main}` });
      }
    }
    for (const binPath of Object.values(pkg.bin || {})) {
      const binAbs = resolveInsideRoot(root, binPath);
      if (!isPathInsideRoot(root, rootReal, binAbs) || !fs.existsSync(binAbs)) {
        errors.push({ code: 'E23_PKG_BIN', file: 'package.json', message: `package.json bin missing: ${binPath}` });
      }
    }
  }

  // Validate all skills/*/SKILL.md frontmatter + markdown links
  const catalogArtifactsOnDisk = [];
  const skillsDir = path.join(root, 'skills');
  let skillsCount = 0;
  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const skillRel = `skills/${entry.name}/SKILL.md`;
      const skillAbs = path.join(root, skillRel);
      if (!fs.existsSync(skillAbs)) {
        errors.push({ code: 'E23_SKILL_MD_MISSING', file: skillRel, message: `Missing ${skillRel}` });
        continue;
      }
      skillsCount++;
      catalogArtifactsOnDisk.push(skillRel);
      const md = fs.readFileSync(skillAbs, 'utf8');
      const parsed = parseSkillFrontmatter(md);
      if (!parsed.hasFrontmatter) {
        errors.push({ code: 'SKILL_NO_FRONTMATTER', file: skillRel, message: `${skillRel} missing YAML frontmatter` });
      } else {
        const extraKeys = parsed.keys.filter((k) => k !== 'name' && k !== 'description');
        if (extraKeys.length > 0) {
          errors.push({
            code: 'SKILL_FORBIDDEN_FRONTMATTER_KEYS',
            file: skillRel,
            message: `${skillRel} has unsupported frontmatter keys (${extraKeys.join(', ')}); only name and description are allowed`,
          });
        }
        if (!parsed.frontmatter.name || !parsed.frontmatter.description) {
          errors.push({
            code: 'SKILL_MISSING_REQUIRED_KEYS',
            file: skillRel,
            message: `${skillRel} frontmatter requires non-empty name and description`,
          });
        }
      }

      const skillDirAbs = path.dirname(skillAbs);
      const mdFiles = [skillAbs, ...listFilesRecursive(path.join(skillDirAbs, 'references'), (p) => p.endsWith('.md'))];
      for (const mdFile of mdFiles) {
        checkMdOnce(mdFile);
      }
    }
  }

  for (const catDir of ['playbooks', 'principles', 'lenses', 'roles']) {
    const catAbs = path.join(root, catDir);
    for (const mdFile of listFilesRecursive(catAbs, (p) => p.endsWith('.md'))) {
      checkMdOnce(mdFile);
      catalogArtifactsOnDisk.push(path.relative(root, mdFile).replace(/\\/g, '/'));
    }
  }

  // Scan all remaining markdown files across the bundle for broken relative links (E23)
  for (const relMd of MARKDOWN_ROOT_FILES) {
    checkMdOnce(path.join(root, relMd));
  }
  for (const mdDir of MARKDOWN_SCAN_DIRS) {
    const dirAbs = path.join(root, mdDir);
    for (const mdFile of listFilesRecursive(dirAbs, (p) => p.endsWith('.md'))) {
      checkMdOnce(mdFile);
    }
  }

  // Validate registry/capabilities.json against schema rules & disk existence
  const regPath = path.join(root, 'registry/capabilities.json');
  let capabilitiesCount = 0;
  const registeredPaths = new Set();
  if (fs.existsSync(regPath)) {
    const reg = readJsonSafe(regPath, errors, 'registry/capabilities.json');
    checkVersion('registry/capabilities.json', reg?.version);
    if (reg) {
      if (typeof reg.version !== 'string' || !reg.version.trim()) {
        errors.push({ code: 'REG_VERSION', file: 'registry/capabilities.json', message: 'Missing registry version' });
      }
      if (!Array.isArray(reg.capabilities) || reg.capabilities.length === 0) {
        errors.push({
          code: 'REG_EMPTY',
          file: 'registry/capabilities.json',
          message: 'registry/capabilities.json must contain non-empty capabilities array',
        });
      } else {
        const seenIds = new Set();
        let roleCount = 0;
        for (const cap of reg.capabilities) {
          capabilitiesCount++;
          const required = ['id', 'kind', 'path', 'routes', 'rigor_min', 'executor', 'upstream_source', 'upstream_decision'];
          for (const reqKey of required) {
            if (cap[reqKey] === undefined || cap[reqKey] === null || cap[reqKey] === '') {
              errors.push({
                code: 'REG_MISSING_FIELD',
                file: 'registry/capabilities.json',
                message: `Capability "${cap.id || '?'}" missing required field "${reqKey}"`,
              });
            }
          }
          if (cap.id) {
            if (!/^[a-z0-9][a-z0-9._-]*$/.test(cap.id)) {
              errors.push({ code: 'REG_BAD_ID', file: 'registry/capabilities.json', message: `Invalid capability id: ${cap.id}` });
            }
            if (seenIds.has(cap.id)) {
              errors.push({ code: 'REG_DUPLICATE_ID', file: 'registry/capabilities.json', message: `Duplicate capability id: ${cap.id}` });
            }
            seenIds.add(cap.id);
          }
          if (cap.kind && !VALID_KINDS.has(cap.kind)) {
            errors.push({ code: 'REG_BAD_KIND', file: 'registry/capabilities.json', message: `Invalid kind "${cap.kind}" on ${cap.id}` });
          }
          if (cap.kind === 'role') {
            roleCount++;
          }
          if (cap.rigor_min && !VALID_RIGORS.has(cap.rigor_min)) {
            errors.push({ code: 'REG_BAD_RIGOR', file: 'registry/capabilities.json', message: `Invalid rigor_min "${cap.rigor_min}" on ${cap.id}` });
          }
          if (
            (cap.id === 'route-review-only' || cap.id === 'route-investigation') &&
            cap.rigor_min &&
            cap.rigor_min !== 'direct'
          ) {
            errors.push({
              code: 'REG_MIN_RIGOR_VIOLATION',
              file: 'registry/capabilities.json',
              message: `Read-only route capability "${cap.id}" must keep rigor_min="direct" (got "${cap.rigor_min}")`,
            });
          }
          if (cap.executor && !VALID_EXECUTORS.has(cap.executor)) {
            errors.push({ code: 'REG_BAD_EXECUTOR', file: 'registry/capabilities.json', message: `Invalid executor "${cap.executor}" on ${cap.id}` });
          }
          if (cap.upstream_decision && !VALID_DECISIONS.has(cap.upstream_decision)) {
            errors.push({
              code: 'REG_BAD_DECISION',
              file: 'registry/capabilities.json',
              message: `Invalid upstream_decision "${cap.upstream_decision}" on ${cap.id}`,
            });
          }
          if (!Array.isArray(cap.routes) || cap.routes.length === 0) {
            errors.push({ code: 'REG_BAD_ROUTES', file: 'registry/capabilities.json', message: `routes must be non-empty array on ${cap.id}` });
          }
          if (cap.path) {
            const normPath = String(cap.path).replace(/^\.\//, '').replace(/\\/g, '/');
            registeredPaths.add(normPath);
            checkedPaths.push(cap.path);
            const capAbs = resolveInsideRoot(root, cap.path);
            if (!isPathInsideRoot(root, rootReal, capAbs) || !fs.existsSync(capAbs)) {
              errors.push({
                code: 'E23_BROKEN_CAPABILITY_PATH',
                file: 'registry/capabilities.json',
                message: `Capability "${cap.id}" path does not exist on disk: ${cap.path}`,
              });
            }
          }
        }
        if (roleCount > 7) {
          errors.push({
            code: 'REG_ROLE_COUNT_EXCEEDED',
            file: 'registry/capabilities.json',
            message: `Maximum 7 logical roles allowed (found ${roleCount} registered role capabilities)`,
          });
        }
        for (const relPath of catalogArtifactsOnDisk) {
          if (!registeredPaths.has(relPath)) {
            warnings.push({
              code: 'REG_UNREGISTERED_CAPABILITY',
              file: relPath,
              message: `Unregistered capability artifact on disk (missing from registry/capabilities.json): ${relPath}`,
            });
          }
        }
      }
    }
  }

  // Validate schemas/*.schema.json parse cleanly
  const schemasDir = path.join(root, 'schemas');
  if (fs.existsSync(schemasDir)) {
    for (const f of fs.readdirSync(schemasDir)) {
      if (f.endsWith('.json')) {
        readJsonSafe(path.join(schemasDir, f), errors, `schemas/${f}`);
      }
    }
  }

  // Validate templates/*.json parse cleanly and align with core schema fields
  const templatesDir = path.join(root, 'templates');
  if (fs.existsSync(templatesDir)) {
    for (const f of fs.readdirSync(templatesDir)) {
      if (!f.endsWith('.json')) continue;
      const rel = `templates/${f}`;
      const tpl = readJsonSafe(path.join(templatesDir, f), errors, rel);
      if (!tpl || typeof tpl !== 'object' || Array.isArray(tpl)) {
        if (tpl !== null) {
          errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} must be a JSON object` });
        }
        continue;
      }

      if (f === 'contract.json') {
        for (const reqKey of REQUIRED_CONTRACT_FIELDS) {
          if (tpl[reqKey] === undefined || tpl[reqKey] === null || tpl[reqKey] === '') {
            errors.push({
              code: 'TEMPLATE_SCHEMA_INVALID',
              file: rel,
              message: `${rel} missing required contract field "${reqKey}"`,
            });
          }
        }
        if (tpl.revision !== undefined && (!Number.isInteger(tpl.revision) || tpl.revision < 1)) {
          errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} revision must be integer >= 1` });
        }
        if (tpl.endpoint !== undefined && !VALID_CONTRACT_ENDPOINTS.has(tpl.endpoint)) {
          errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} invalid endpoint "${tpl.endpoint}"` });
        }
      } else if (f === 'evidence-receipt.json') {
        const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
        for (const reqKey of REQUIRED_RECEIPT_FIELDS) {
          if (tpl[reqKey] === undefined || tpl[reqKey] === null || tpl[reqKey] === '') {
            errors.push({
              code: 'TEMPLATE_SCHEMA_INVALID',
              file: rel,
              message: `${rel} missing required receipt field "${reqKey}"`,
            });
          }
        }
        if (tpl.contract_id !== undefined && !isNonEmptyStr(tpl.contract_id)) {
          errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} contract_id must be a non-empty string` });
        }
        if (tpl.contract_revision !== undefined && (!Number.isInteger(tpl.contract_revision) || tpl.contract_revision < 1)) {
          errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} contract_revision must be integer >= 1` });
        }
        if (tpl.artifact !== undefined) {
          if (!tpl.artifact || typeof tpl.artifact !== 'object' || Array.isArray(tpl.artifact)) {
            errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} artifact must be an object` });
          } else {
            if (!VALID_ARTIFACT_KINDS.has(tpl.artifact.kind)) {
              errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} invalid artifact.kind "${tpl.artifact.kind}"` });
            }
            if (!isNonEmptyStr(tpl.artifact.identity)) {
              errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} artifact.identity must be a non-empty string` });
            }
          }
        }
        if (tpl.verifier !== undefined) {
          if (!tpl.verifier || typeof tpl.verifier !== 'object' || Array.isArray(tpl.verifier)) {
            errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} verifier must be an object` });
          } else {
            if (!isNonEmptyStr(tpl.verifier.id)) {
              errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} verifier.id must be a non-empty string` });
            }
            if (!isNonEmptyStr(tpl.verifier.revision)) {
              errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} verifier.revision must be a non-empty string` });
            }
          }
        }
        for (const strKey of ['scenario', 'command', 'expected', 'observed', 'actor']) {
          if (tpl[strKey] !== undefined && !isNonEmptyStr(tpl[strKey])) {
            errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} ${strKey} must be a non-empty string` });
          }
        }
        if (tpl.properties !== undefined && (!Array.isArray(tpl.properties) || tpl.properties.length === 0 || tpl.properties.some((p) => !isNonEmptyStr(p)))) {
          errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} properties must be a non-empty array of non-empty strings` });
        }
        if (tpl.environment !== undefined) {
          const validEnv = isNonEmptyStr(tpl.environment) || (typeof tpl.environment === 'object' && tpl.environment !== null && !Array.isArray(tpl.environment) && Object.keys(tpl.environment).length > 0);
          if (!validEnv) {
            errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} environment must be a non-empty string or object` });
          }
        }
        if (tpl.exit_status !== undefined && !Number.isInteger(tpl.exit_status) && !isNonEmptyStr(tpl.exit_status)) {
          errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} exit_status must be an integer or non-empty string` });
        }
        if (tpl.artifacts !== undefined && (!Array.isArray(tpl.artifacts) || tpl.artifacts.some((a) => !isNonEmptyStr(a)))) {
          errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} artifacts must be an array of non-empty strings` });
        }
        if (tpl.verdict !== undefined && !VALID_VERDICTS.has(tpl.verdict)) {
          errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} invalid verdict "${tpl.verdict}"` });
        }
      } else if (f === 'feature-map.json') {
        if (!tpl.version || !tpl.project || !Array.isArray(tpl.features) || tpl.features.length === 0) {
          errors.push({
            code: 'TEMPLATE_SCHEMA_INVALID',
            file: rel,
            message: `${rel} requires version, project, and non-empty features[]`,
          });
        } else {
          for (const feat of tpl.features) {
            for (const reqKey of ['id', 'surface', 'command_or_path', 'verifier_recipe']) {
              if (!feat || typeof feat !== 'object' || !feat[reqKey]) {
                errors.push({
                  code: 'TEMPLATE_SCHEMA_INVALID',
                  file: rel,
                  message: `${rel} feature missing required field "${reqKey}"`,
                });
              }
            }
          }
        }
      }
    }
  }

  // Run trigger overlap lint
  const lint = lintSkillTriggers({ rootDir: root });
  for (const overlap of lint.overlaps) {
    warnings.push({
      code: 'E22_TRIGGER_OVERLAP',
      file: 'skills/',
      message: `High lexical trigger overlap (${overlap.jaccard.toFixed(2)}) between ${overlap.a} and ${overlap.b}: [${overlap.sharedTokens.join(', ')}]`,
    });
  }

  // Syntax check JS/MJS entrypoints
  for (const jsRel of ['bin/sp.mjs', 'hooks/session-start.mjs', 'hooks/gate-hook.mjs', 'index.js', '.opencode/plugins/stackpowers.js']) {
    const abs = path.join(root, jsRel);
    if (fs.existsSync(abs)) {
      try {
        execFileSync(process.execPath, ['--check', abs], { stdio: 'pipe' });
      } catch (err) {
        errors.push({
          code: 'SYNTAX_ERROR',
          file: jsRel,
          message: `Node syntax check failed for ${jsRel}: ${err.stderr?.toString() || err.message}`,
        });
      }
    }
  }

  const valid = errors.length === 0 && (!strict || warnings.length === 0);
  return {
    valid,
    strict,
    bundleProfile,
    root,
    errors,
    warnings,
    checkedCount: checkedPaths.length,
    skillsCount,
    capabilitiesCount,
  };
}
