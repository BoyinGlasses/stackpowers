#!/usr/bin/env node
// Lightweight PreCompact hook emitting a <=500-token constraint anchor for compaction resilience.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findContractRepoRoot, isValidClosedContract } from '../tools/lib/contract-root.mjs';
import { packContextAnchor } from '../tools/lib/context-compiler.mjs';

function detectPreCompactHost(argv = process.argv, env = process.env) {
  if (argv.includes('--agy')) return 'agy';
  if (argv.includes('--codex')) return 'codex';
  if (argv.includes('--claude')) return 'claude';
  if (env.CODEX_PLUGIN_ROOT) return 'codex';
  if (env.AGY_PLUGIN_ROOT || globalThis.__STACKPOWERS_AGY_HOOK__) return 'agy';
  return 'claude';
}

function extractEventCwd(ev) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return null;
  for (const key of ['cwd', 'directory', 'workspacePath']) {
    if (typeof ev[key] === 'string' && ev[key].trim()) return ev[key].trim();
  }
  if (Array.isArray(ev.workspacePaths) && ev.workspacePaths.length === 1 &&
      typeof ev.workspacePaths[0] === 'string' && ev.workspacePaths[0].trim()) {
    return ev.workspacePaths[0].trim();
  }
  return null;
}

export function runPreCompactHook({ cwd = process.cwd(), host = 'claude' } = {}) {
  let repoRoot = null;
  try {
    repoRoot = findContractRepoRoot(cwd);
  } catch {
    return {};
  }
  if (!repoRoot) return {};
  const contractFile = path.join(repoRoot, '.stackpowers', 'contract.json');
  try {
    const raw = JSON.parse(fs.readFileSync(contractFile, 'utf8'));
    if (isValidClosedContract(raw)) return {};
  } catch {
    // Allow packContextAnchor to emit a safe fallback anchor if unreadable
  }
  const packed = packContextAnchor({ repoDir: repoRoot, maxTokens: 500 });
  if (!packed.ok || !packed.anchor) return {};
  if (host === 'agy') {
    return { systemMessage: packed.anchor };
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreCompact',
      additionalContext: packed.anchor,
    },
  };
}

export function main(argv = process.argv, env = process.env) {
  let cwd = process.cwd();
  try {
    if (!process.stdin.isTTY) {
      const raw = fs.readFileSync(0, 'utf8');
      if (raw && raw.trim()) {
        const ev = JSON.parse(raw);
        const evCwd = extractEventCwd(ev);
        if (evCwd) cwd = evCwd;
      }
    }
  } catch {
    // ignore malformed stdin
  }
  const host = detectPreCompactHost(argv, env);
  process.stdout.write(`${JSON.stringify(runPreCompactHook({ cwd, host }))}\n`);
}

const isMain =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main();
}
