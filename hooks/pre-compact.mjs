#!/usr/bin/env node
// Lightweight PreCompact hook emitting a <=500-token constraint anchor for compaction resilience.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { packContextAnchor } from '../tools/lib/context-compiler.mjs';

export function runPreCompactHook({ cwd = process.cwd(), host = 'claude' } = {}) {
  const contractFile = path.join(path.resolve(cwd), '.stackpowers', 'contract.json');
  if (!fs.existsSync(contractFile)) return {};
  const packed = packContextAnchor({ repoDir: cwd, maxTokens: 500 });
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

const isMain =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  let cwd = process.cwd();
  try {
    if (!process.stdin.isTTY) {
      const raw = fs.readFileSync(0, 'utf8');
      if (raw && raw.trim()) {
        const ev = JSON.parse(raw);
        if (typeof ev?.cwd === 'string' && ev.cwd.trim()) cwd = ev.cwd.trim();
      }
    }
  } catch {
    // ignore malformed stdin
  }
  const host = process.argv.includes('--agy') ? 'agy' : 'claude';
  process.stdout.write(`${JSON.stringify(runPreCompactHook({ cwd, host }))}\n`);
}
