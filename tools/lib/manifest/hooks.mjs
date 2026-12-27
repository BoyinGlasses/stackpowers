import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isPathInsideRoot, readJsonSafe, readPngDimensions, resolveInsideRoot } from './fs-helpers.mjs';
import { validateMarketplaceSources } from './links.mjs';

const UNSAFE_HOOK_RE = /\b(bash|sh|python3?|jq|bun|powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd(?:\.exe)?|wsl(?:\.exe)?)\b/i;
const CODEX_PRETOOL_MATCHER =
  '^(Bash|PowerShell|Edit|MultiEdit|Write|NotebookEdit|apply_patch|Read|read_file|Grep|Glob|mcp__.*)$';
const CODEX_CMD_SHA256 = {
  SessionStart: 'a590892653ab52b33d1c3d8e7c58b74c7f021bcaeb84c8d0f348572d0e13810e',
  PreToolUse: '5c65794ba7dca86f54046c912b9cd3670bb07ab20fe4c361f16051ad7199fe99',
  Stop: '1c8e357b8e43bf206a4603e48436ed261ab113b950a191aae775ed7cea5d8ed5',
  PreCompact: 'd6e46c082a9221346334c9585df655987ff4b18d3aa198c32aa1681ba42c734f',
};
const sameKeys = (obj, expected) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const keys = Object.keys(obj);
  return keys.length === expected.length && expected.every((k) => Object.prototype.hasOwnProperty.call(obj, k));
};

export function validateHookCommands(commands, fileLabel, errors) {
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

// Only synchronous, plugin-root-relative gates and Codex SessionStart/PreCompact hooks: no alternate command overrides.
export function validateCodexHooks(root, rootReal, errors, pkgVersion) {
  const file = 'hooks/codex-hooks.json';
  for (const rel of [file, 'hooks/session-start.mjs', 'hooks/gate-hook.mjs', 'hooks/pre-compact.mjs']) {
    const target = path.join(root, rel);
    if (!isPathInsideRoot(root, rootReal, target) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
      errors.push({ code: 'E23_HOOK_TARGET', file: rel, message: 'Codex hook target missing or outside bundle' });
      return;
    }
  }
  const config = readJsonSafe(path.join(root, file), errors, file);
  const minVer = typeof pkgVersion === 'string' && pkgVersion.trim() ? pkgVersion.trim() : '';
  const verToken = `mv='${minVer}'`;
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
  const events = ['SessionStart', 'PreToolUse', 'Stop', 'PreCompact'];
  const matchesCanonical = (() => {
    if (!sameKeys(config, ['hooks']) || !sameKeys(config.hooks, events)) return false;
    for (const ev of events) {
      const group = config.hooks[ev];
      if (!Array.isArray(group) || group.length !== 1) return false;
      const item = group[0];
      const expectedItemKeys = ev === 'PreToolUse' ? ['matcher', 'hooks'] : ['hooks'];
      if (!sameKeys(item, expectedItemKeys)) return false;
      if (ev === 'PreToolUse' && item.matcher !== CODEX_PRETOOL_MATCHER) return false;
      if (!Array.isArray(item.hooks) || item.hooks.length !== 1) return false;
      const h = item.hooks[0];
      if (!sameKeys(h, ['type', 'command', 'timeout']) || h.type !== 'command' || h.timeout !== 10) return false;
      if (typeof h.command !== 'string' || !h.command.includes(verToken) || h.command.includes("mv='__VER__'")) {
        return false;
      }
      const norm = h.command.replace(verToken, "mv='__VER__'");
      if (crypto.createHash('sha256').update(norm).digest('hex') !== CODEX_CMD_SHA256[ev]) return false;
    }
    return true;
  })();
  if (!matchesCanonical) {
    errors.push({ code: 'CODEX_HOOKS_INVALID', file, message: 'Expected only the native SessionStart, PreToolUse, Stop and PreCompact gates' });
  }
}

export function validateHostManifests({
  root,
  rootReal,
  pkg,
  checkVersion,
  checkMdOnce,
  checkedPaths,
  errors,
  warnings,
}) {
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
}
