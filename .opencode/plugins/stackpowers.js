/**
 * Stackpowers plugin for OpenCode (dual V1 + V2 ESM compatible).
 * Zero external runtime dependencies.
 *
 * Portions of the frontmatter extraction, bootstrap injection, and
 * child-session caching logic are adapted from obra/superpowers
 * (https://github.com/obra/superpowers), Copyright (c) 2025 Jesse Vincent,
 * licensed under the MIT License. See LICENSE (Third-Party Notices) and
 * UPSTREAM.md for full attribution and license terms.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateGateHook } from '../../hooks/gate-hook.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stackpowersPluginRoot = path.resolve(__dirname, '../..');
const stackpowersSkillsDir = path.resolve(stackpowersPluginRoot, 'skills');

export const BOOTSTRAP_MARKER = '<EXTREMELY_IMPORTANT>\nYou have Stackpowers.';

export const V1_MAPPING = `**Tool Mapping for OpenCode (V1):**
- Read files -> \`read\`
- Edit files -> \`apply_patch\`
- Run shell commands -> \`bash\`
- Search files -> \`grep\`, \`glob\`
- Invoke skills -> native \`skill\` tool (use bare skill id, e.g. \`using-stackpowers\`)`;

export const V2_MAPPING = `**Tool Mapping for OpenCode (V2):**
- Read files -> \`read\`
- Edit files -> \`patch\` (or \`write\` / \`edit\`)
- Run shell commands -> \`shell\`
- Search files -> \`grep\`, \`glob\`
- Invoke skills -> native \`skill\` tool (use bare skill id, e.g. \`using-stackpowers\`)`;

const _bootstrapCache = new Map();
const CHILD_SESSION_CACHE_MAX = 512;
const _childSessionCache = new Map();
const ACTIVE_SETUP_KEY = Symbol.for('stackpowers.opencode.setup');
const _activeSetupLocations =
  globalThis[ACTIVE_SETUP_KEY] instanceof Set
    ? globalThis[ACTIVE_SETUP_KEY]
    : (globalThis[ACTIVE_SETUP_KEY] = new Set());

function locationKey(ctx) {
  const location = ctx?.location;
  if (!location || typeof location.directory !== 'string' || !location.directory.trim()) return '';
  return `${location.directory}\0${location.workspaceID || ''}`;
}

export const extractAndStripFrontmatter = (markdown) => {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { frontmatter: {}, content: markdown };

  const frontmatterStr = match[1];
  const body = match[2];
  const frontmatter = {};
  let lastKey = null;

  for (const rawLine of frontmatterStr.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const colonIdx = line.indexOf(':');
    if (colonIdx > 0 && !/^\s/.test(line)) {
      const key = line.slice(0, colonIdx).trim();
      const value = line.slice(colonIdx + 1).trim();
      frontmatter[key] = /^(>[+-]?|\|[+-]?)$/.test(value) ? '' : value;
      lastKey = key;
    } else if (lastKey !== null && line.trim() !== '') {
      frontmatter[lastKey] = `${frontmatter[lastKey]} ${line.trim()}`.trim();
    }
  }

  for (const key of Object.keys(frontmatter)) {
    frontmatter[key] = frontmatter[key].replace(/^(["'])([\s\S]*)\1$/, '$2');
  }

  return { frontmatter, content: body };
};

export const getBootstrapContent = (toolMapping, skillsDir = stackpowersSkillsDir) => {
  const cacheKey = `${skillsDir}::${toolMapping}`;
  if (_bootstrapCache.has(cacheKey)) return _bootstrapCache.get(cacheKey);

  const skillPath = path.join(skillsDir, 'using-stackpowers', 'SKILL.md');
  if (!fs.existsSync(skillPath)) {
    _bootstrapCache.set(cacheKey, null);
    return null;
  }

  const raw = fs.readFileSync(skillPath, 'utf8');
  const { content } = extractAndStripFrontmatter(raw);
  const cliPath = path.resolve(skillsDir, '..', 'bin', 'sp.mjs');
  const rendered = `${BOOTSTRAP_MARKER}

STACKPOWERS_CLI=${cliPath}
When invoking the Stackpowers CLI from any external repository, run \`node "${cliPath}" <command> ...\` instead of relative \`node bin/sp.mjs\`.

**IMPORTANT: The \`using-stackpowers\` skill is already loaded below. Do NOT reload it.**

${content.trim()}

${toolMapping}
</EXTREMELY_IMPORTANT>`;

  _bootstrapCache.set(cacheKey, rendered);
  return rendered;
};

const cacheChildSession = (sessionID, isChild) => {
  if (_childSessionCache.size >= CHILD_SESSION_CACHE_MAX) {
    let toDrop = Math.ceil(CHILD_SESSION_CACHE_MAX / 4);
    for (const key of _childSessionCache.keys()) {
      if (toDrop-- <= 0) break;
      _childSessionCache.delete(key);
    }
  }
  _childSessionCache.set(sessionID, isChild);
};

export const isChildSession = async (fetchSession, sessionID) => {
  if (!sessionID || typeof fetchSession !== 'function') return false;
  if (_childSessionCache.has(sessionID)) return _childSessionCache.get(sessionID);

  let isChild = false;
  try {
    const result = await fetchSession(sessionID);
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new Error('Session lookup returned no usable record');
    }
    if (result.error != null || result.response?.ok === false) {
      throw new Error('Session lookup failed');
    }
    const session = 'data' in result ? result.data : result;
    if (!session || typeof session !== 'object' || Array.isArray(session) || session.id !== sessionID) {
      throw new Error('Invalid session identity');
    }
    if (session.parentID != null) {
      if (typeof session.parentID !== 'string' || session.parentID.trim().length === 0) {
        throw new Error('Invalid parentID');
      }
      isChild = true;
    } else {
      isChild = false;
    }
  } catch {
    return false;
  }

  cacheChildSession(sessionID, isChild);
  return isChild;
};

const surfaceGateWarning = async (warning, targetObj, logFn) => {
  console.warn(warning);
  if (typeof logFn === 'function') {
    try {
      await logFn(warning);
    } catch {
      // best-effort host logger
    }
  }
  if (targetObj && typeof targetObj === 'object') {
    targetObj.warning = warning;
  }
  return { warning };
};

export const StackpowersPlugin = async ({ client, directory } = {}) => {
  const effectiveDir = directory || process.cwd();
  return {
    config: async (config) => {
      if (!config || Array.isArray(config.skills)) return;
      config.skills = config.skills || {};
      config.skills.paths = config.skills.paths || [];
      if (!config.skills.paths.includes(stackpowersSkillsDir)) {
        config.skills.paths.push(stackpowersSkillsDir);
      }
    },

    'tool.execute.before': async (input, output) => {
      const toolName = typeof input?.tool === 'string'
        ? input.tool
        : (input?.tool?.name ?? input?.tool?.id ?? input?.name);
      const res = await evaluateGateHook({
        cwd: effectiveDir,
        eventName: 'PreToolUse',
        input: {
          tool: toolName,
          args: output?.args ?? input?.args ?? input,
        },
        host: 'opencode',
      });
      if (res?.blocked) {
        throw new Error(res.reason || 'Blocked by Stackpowers PreToolUse gate hook');
      }
      if (res?.warning) {
        const logFn = typeof client?.app?.log === 'function'
          ? (message) => client.app.log({ level: 'warn', message })
          : null;
        return surfaceGateWarning(res.warning, output, logFn);
      }
    },

    'experimental.chat.messages.transform': async (_input, output) => {
      const bootstrap = getBootstrapContent(V1_MAPPING);
      if (!bootstrap || !output?.messages?.length) return;
      const firstUser = output.messages.find((m) => m?.info?.role === 'user');
      if (!firstUser || !Array.isArray(firstUser.parts)) return;

      if (firstUser.parts.some((p) => p?.type === 'text' && typeof p.text === 'string' && p.text.startsWith(BOOTSTRAP_MARKER))) {
        return;
      }

      if (
        client?.session?.get &&
        (await isChildSession((id) => client.session.get({ path: { id } }), firstUser.info?.sessionID))
      ) {
        return;
      }

      firstUser.parts.unshift({ type: 'text', text: bootstrap });
    },
  };
};

async function setup(ctx) {
  if (
    !ctx ||
    !ctx.skill ||
    typeof ctx.skill.transform !== 'function' ||
    !ctx.session ||
    typeof ctx.session.hook !== 'function'
  ) {
    return;
  }

  const locKey = locationKey(ctx);
  if (locKey && _activeSetupLocations.has(locKey)) {
    return () => {};
  }
  if (locKey) _activeSetupLocations.add(locKey);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (locKey) _activeSetupLocations.delete(locKey);
  };

  try {
    const skills = [];
    if (fs.existsSync(stackpowersSkillsDir)) {
      for (const entry of fs.readdirSync(stackpowersSkillsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const skillPath = path.join(stackpowersSkillsDir, entry.name, 'SKILL.md');
        if (!fs.existsSync(skillPath)) continue;
        const { frontmatter, content } = extractAndStripFrontmatter(fs.readFileSync(skillPath, 'utf8'));
        skills.push({
          id: entry.name,
          name: frontmatter.name || entry.name,
          ...(frontmatter.description ? { description: frontmatter.description } : {}),
          path: skillPath,
          content,
        });
      }
    }

    await ctx.skill.transform((draft) => {
      for (const skill of skills) {
        try {
          if (typeof draft.get === 'function' && draft.get(skill.id)) continue;
          draft.add(skill);
        } catch (err) {
          console.error(`[stackpowers] skill "${skill.id}" rejected, skipping:`, err);
        }
      }
    });
  } catch (err) {
    console.error('[stackpowers] skill registration failed:', err);
  }

  const injectBootstrap = async (event) => {
    try {
      const bootstrap = getBootstrapContent(V2_MAPPING);
      if (!bootstrap || !event?.messages?.length) return;
      const firstUser = event.messages.find((m) => m?.role === 'user');
      if (firstUser && !Array.isArray(firstUser.content)) return;
      if (
        firstUser?.content.some(
          (p) => p?.type === 'text' && typeof p.text === 'string' && p.text.startsWith(BOOTSTRAP_MARKER),
        )
      ) {
        return;
      }

      if (
        typeof ctx.session.get === 'function' &&
        (await isChildSession((id) => ctx.session.get({ sessionID: id }), event.sessionID))
      ) {
        return;
      }

      if (firstUser) {
        firstUser.content.unshift({ type: 'text', text: bootstrap });
      } else {
        event.messages.push({ role: 'user', content: [{ type: 'text', text: bootstrap }] });
      }
    } catch (err) {
      console.error('[stackpowers] session hook failed:', err);
    }
  };

  for (const hookName of ['context', 'compaction', 'generate']) {
    try {
      await ctx.session.hook(hookName, injectBootstrap);
    } catch (err) {
      console.error(`[stackpowers] session hook registration failed (${hookName}):`, err);
    }
  }

  if (typeof ctx?.tool?.hook === 'function') {
    const effectiveDir = ctx?.location?.directory ?? ctx?.directory ?? process.cwd();
    try {
      await ctx.tool.hook('execute.before', async (event) => {
        const toolName = typeof event?.tool === 'string'
          ? event.tool
          : (event?.tool?.name ?? event?.tool?.id ?? event?.name);
        const res = await evaluateGateHook({
          cwd: effectiveDir,
          eventName: 'PreToolUse',
          input: {
            tool: toolName,
            args: event?.input ?? event?.args ?? event,
          },
          host: 'opencode',
        });
        if (res?.blocked) {
          throw new Error(res.reason || 'Blocked by Stackpowers PreToolUse gate hook');
        }
        if (res?.warning) {
          const logFn = typeof ctx?.log?.warn === 'function'
            ? (message) => ctx.log.warn(message)
            : null;
          return surfaceGateWarning(res.warning, event, logFn);
        }
      });
    } catch (err) {
      console.error('[stackpowers] tool.hook(execute.before) registration failed:', err);
    }
  }

  return release;
}

export default {
  id: 'stackpowers',
  server: StackpowersPlugin,
  setup,
};
