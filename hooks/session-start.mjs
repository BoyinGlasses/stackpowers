import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, '..');

function writeAndExit(payloadText) {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    process.exit(0);
  };

  process.stdout.on('error', (err) => {
    if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) {
      finish();
    }
  });

  const timer = setTimeout(finish, 150);
  if (typeof timer.unref === 'function') timer.unref();

  try {
    process.stdout.write(payloadText, () => {
      clearTimeout(timer);
      finish();
    });
  } catch {
    clearTimeout(timer);
    finish();
  }
}

export function stripFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/);
  return match ? match[1].trim() : markdown.trim();
}

export function detectHost(argv = process.argv, env = process.env) {
  if (argv.includes('--claude')) return 'claude';
  if (argv.includes('--codex')) return 'codex';
  if (argv.includes('--agy')) return 'agy';
  if (env.AGY_PLUGIN_ROOT || globalThis.__STACKPOWERS_AGY_HOOK__) {
    return 'agy';
  }
  if (env.CODEX_PLUGIN_ROOT) {
    return 'codex';
  }
  if (env.CLAUDE_PLUGIN_ROOT) {
    return 'claude';
  }
  return 'claude';
}

function isStackpowersPluginRoot(dir, host) {
  if (typeof dir !== 'string' || !dir.trim()) return false;
  const resolved = path.resolve(dir.trim());
  const manifests = host === 'agy'
    ? [path.join(resolved, 'plugin.json')]
    : host === 'codex'
      ? [path.join(resolved, '.codex-plugin', 'plugin.json'), path.join(resolved, 'plugin.json')]
      : [path.join(resolved, '.claude-plugin', 'plugin.json'), path.join(resolved, 'plugin.json')];
  for (const manifestPath of manifests) {
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (parsed && parsed.name === 'stackpowers') return true;
    } catch {
      // ignore invalid manifest
    }
  }
  return false;
}

export function resolvePluginRoot(host, env = process.env, fallback = DEFAULT_PLUGIN_ROOT) {
  const candidates = host === 'agy'
    ? [env.STACKPOWERS_PLUGIN_ROOT, env.AGY_PLUGIN_ROOT, env.PLUGIN_ROOT]
    : host === 'codex'
      ? [env.STACKPOWERS_PLUGIN_ROOT, env.CODEX_PLUGIN_ROOT, env.PLUGIN_ROOT, env.CLAUDE_PLUGIN_ROOT]
      : [env.STACKPOWERS_PLUGIN_ROOT, env.CLAUDE_PLUGIN_ROOT];
  for (const candidate of candidates) {
    if (isStackpowersPluginRoot(candidate, host)) return path.resolve(candidate.trim());
  }
  return fallback;
}

export function buildBootstrapText(pluginRoot = DEFAULT_PLUGIN_ROOT) {
  const resolvedRoot = path.resolve(pluginRoot);
  const cliPath = path.join(resolvedRoot, 'bin', 'sp.mjs');
  const skillPath = path.join(resolvedRoot, 'skills', 'using-stackpowers', 'SKILL.md');
  let body = 'Entrypoint skill skills/using-stackpowers/SKILL.md is unavailable.';
  if (fs.existsSync(skillPath)) {
    body = stripFrontmatter(fs.readFileSync(skillPath, 'utf8'));
  }

  return [
    '<EXTREMELY_IMPORTANT>',
    'You have Stackpowers.',
    '',
    `STACKPOWERS_CLI=${cliPath}`,
    `When invoking the Stackpowers CLI from any external repository, run \`node "${cliPath}" <command> ...\` instead of relative \`node bin/sp.mjs\`.`,
    '',
    'Below is your `using-stackpowers` adaptive entrypoint. Load references and capabilities on demand for the active route and rigor mode:',
    '',
    body,
    '</EXTREMELY_IMPORTANT>',
  ].join('\n');
}

export function buildSessionStartPayload({
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  host = detectHost(),
} = {}) {
  const contextText = buildBootstrapText(pluginRoot);

  if (host === 'agy') {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: contextText,
          },
        },
      ],
    };
  }

  // Claude Code reads both top-level `additional_context` and
  // `hookSpecificOutput.additionalContext` without deduplication.
  // Emit ONLY `hookSpecificOutput` for Claude Code and Codex.
  return {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: contextText,
    },
  };
}

export function main(argv = process.argv, env = process.env) {
  const host = detectHost(argv, env);
  const pluginRoot = resolvePluginRoot(host, env, DEFAULT_PLUGIN_ROOT);

  try {
    const payload = buildSessionStartPayload({ pluginRoot, host });
    writeAndExit(`${JSON.stringify(payload)}\n`);
  } catch {
    writeAndExit(host === 'agy' ? '{}\n' : '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":""}}\n');
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution || globalThis.__STACKPOWERS_AGY_HOOK__) {
  main();
}
