import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import {
  extractExportsFromLines,
  findConsumersOfExport,
  normalizePosix,
  readGitFileAtRef,
} from '../diff-core.mjs';
import { reviewScope } from '../scope-diff.mjs';
import { SHELL_META_RE } from '../verifier/command-form.mjs';

const RAW_SHELL_RE = /^(?:cmd|cmd\.exe|sh|bash|zsh|pwsh|pwsh\.exe|powershell|powershell\.exe)$/i;
export const TEST_OR_VERIFY_RE = /(?:^|\/)(?:tests?|__tests__|fixtures?|verify)\/|(?:\.(?:test|spec)\.[^/]+)$/i;
const JS_CODE_RE = /\.(?:mjs|js|cjs|ts|tsx|jsx)$/i;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.stackpowers', 'dist', 'coverage']);

function median(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  const val = s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
  return Number(val.toFixed(3));
}

function percentile95(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1);
  return Number(s[Math.max(0, idx)].toFixed(3));
}

export function computeWorktreeDiffStats(wtPath, baseSha) {
  let added = 0;
  let removed = 0;
  const files = new Set();

  try {
    const raw = execFileSync(
      'git',
      ['-C', wtPath, '-c', 'core.quotePath=false', 'diff', '--numstat', baseSha],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000, shell: false },
    );
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const rel = normalizePosix(parts.slice(2).join('\t'));
      if (rel.startsWith('.stackpowers/')) continue;
      files.add(rel);
      const a = Number(parts[0]);
      const r = Number(parts[1]);
      if (Number.isFinite(a)) added += a;
      if (Number.isFinite(r)) removed += r;
    }
  } catch {
    // ignore diff error
  }

  try {
    const untracked = execFileSync(
      'git',
      ['-C', wtPath, '-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, shell: false },
    );
    for (const rawRel of untracked.split(/\r?\n/)) {
      const rel = normalizePosix(rawRel.trim());
      if (!rel || rel.startsWith('.stackpowers/') || files.has(rel)) continue;
      const abs = path.join(wtPath, rel);
      const st = fs.lstatSync(abs, { throwIfNoEntry: false });
      if (!st || !st.isFile()) continue;
      files.add(rel);
      added += fs.readFileSync(abs, 'utf8').split(/\r?\n/).length;
    }
  } catch {
    // ignore untracked error
  }

  return {
    added_loc: added,
    removed_loc: removed,
    diff_loc: added + removed,
    changed_files: [...files].sort(),
  };
}

export function computeDownstreamBlastRadius(wtPath, baseSha, changedFiles, contract) {
  const changedSet = new Set(changedFiles);
  const consumers = new Set();
  for (const rel of changedFiles) {
    if (!JS_CODE_RE.test(rel) || TEST_OR_VERIFY_RE.test(rel)) continue;
    const prevText = readGitFileAtRef(wtPath, baseSha, rel);
    const abs = path.join(wtPath, rel);
    const currText = fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs, 'utf8') : null;
    const symbols = new Set();
    if (prevText) {
      for (const sym of extractExportsFromLines(prevText.split(/\r?\n/)).keys()) symbols.add(sym);
    }
    if (currText) {
      for (const sym of extractExportsFromLines(currText.split(/\r?\n/)).keys()) symbols.add(sym);
    }
    for (const sym of symbols) {
      for (const consumer of findConsumersOfExport(wtPath, rel, sym)) {
        if (!changedSet.has(consumer) && !TEST_OR_VERIFY_RE.test(consumer)) {
          consumers.add(consumer);
        }
      }
    }
  }

  let scopeBlast = [];
  if (contract && typeof contract === 'object') {
    const scopeRes = reviewScope({ contract, repoDir: wtPath, base: baseSha, head: 'HEAD' });
    if (Array.isArray(scopeRes.blast_radius)) scopeBlast = scopeRes.blast_radius;
  }

  const extraFindings = scopeBlast.filter((b) => b.type !== 'BROKEN_CONSUMER_CONTRACT').length;
  return {
    blast_radius: consumers.size + extraFindings,
    consumers: [...consumers].sort(),
    scope_blast_radius: scopeBlast,
  };
}

export function detectEsmCycles(wtPath) {
  const graph = new Map();
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.(?:mjs|js)$/i.test(entry.name)) {
        const rel = normalizePosix(path.relative(wtPath, full));
        const text = fs.readFileSync(full, 'utf8');
        const deps = [];
        for (const m of text.matchAll(/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g)) {
          deps.push(normalizePosix(path.posix.join(path.posix.dirname(rel), m[1])));
        }
        graph.set(rel, deps);
      }
    }
  };
  walk(wtPath);

  let cycles = 0;
  const state = new Map();
  const dfs = (node) => {
    state.set(node, 1);
    for (const dep of graph.get(node) || []) {
      if (!graph.has(dep)) continue;
      const st = state.get(dep) || 0;
      if (st === 1) cycles++;
      else if (st === 0) dfs(dep);
    }
    state.set(node, 2);
  };
  for (const node of graph.keys()) {
    if (!state.get(node)) dfs(node);
  }
  return cycles;
}

function parseSafePerfCommand(perfCmd) {
  if (typeof perfCmd !== 'string' || !perfCmd.trim()) {
    return { ok: false, error: 'perfCmd must be a non-empty command string' };
  }
  const tokens = perfCmd.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.some((t) => SHELL_META_RE.test(t))) {
    return { ok: false, error: 'perfCmd contains forbidden shell metacharacters' };
  }
  const base = path.basename(tokens[0]).toLowerCase();
  if (RAW_SHELL_RE.test(base)) {
    return { ok: false, error: `perfCmd forbids raw shell interpreter "${tokens[0]}"` };
  }
  const cmd = base === 'node' || base === 'node.exe' ? process.execPath : tokens[0];
  return { ok: true, command: cmd, args: tokens.slice(1) };
}

export function runInterleavedPerf({ candidates, worktrees, perfCmd, trials }) {
  const parsed = parseSafePerfCommand(perfCmd);
  if (!parsed.ok) return { ok: false, error: parsed.error };

  const samplesByCandidate = Object.fromEntries(candidates.map((c) => [c, []]));
  const errorsByCandidate = Object.fromEntries(candidates.map((c) => [c, 0]));

  for (let round = 0; round < trials; round++) {
    const order = round % 2 === 0 ? candidates : [...candidates].reverse();
    for (const name of order) {
      const wtPath = worktrees[name];
      const t0 = performance.now();
      const proc = spawnSync(parsed.command, parsed.args, {
        cwd: wtPath,
        encoding: 'utf8',
        shell: false,
        timeout: 30000,
      });
      const elapsed = Number((performance.now() - t0).toFixed(3));
      if (proc.error || proc.status !== 0) errorsByCandidate[name]++;
      else samplesByCandidate[name].push(elapsed);
    }
  }

  const byCandidate = {};
  for (const name of candidates) {
    const samples = samplesByCandidate[name];
    byCandidate[name] = {
      status: errorsByCandidate[name] === 0 && samples.length === trials ? 'measured' : 'error',
      interleaved: true,
      trials,
      samples_ms: samples,
      median_ms: samples.length > 0 ? median(samples) : 'unavailable',
      p95_ms: samples.length > 0 ? percentile95(samples) : 'unavailable',
      error_count: errorsByCandidate[name],
    };
  }
  return { ok: true, byCandidate };
}
