// Static prose budget & T0-overlap linter (no live LLM ablation executed).
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { guardCliWritePath } from './verifier/out-path.mjs';

const KNOWLEDGE_DIRS = ['rules', 'skills', 'playbooks', 'principles', 'lenses', 'roles', 'integrations'];

const ALWAYS_LOADED_THRESHOLDS = {
  max_lines: 75,
  max_estimated_tokens: 1200,
  max_bytes: 4800,
  max_line_length: 300,
};

const ON_DEMAND_THRESHOLDS = {
  max_lines: 160,
  max_estimated_tokens: 2600,
  max_bytes: 10400,
  max_line_length: 300,
};

export const PROSE_TIER_THRESHOLDS = {
  always_loaded: ALWAYS_LOADED_THRESHOLDS,
  on_demand: ON_DEMAND_THRESHOLDS,
};

export function classifyProseTier(relPath) {
  const posix = String(relPath || '').replace(/\\/g, '/');
  if (posix.startsWith('rules/') || /^skills\/[^/]+\/SKILL\.md$/i.test(posix)) {
    return 'always_loaded';
  }
  return 'on_demand';
}

function measureMarkdownFile(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const bytes = Buffer.byteLength(content, 'utf8');
  const lineArr = content.split(/\r?\n/);
  const lines = lineArr.length;
  let maxLineLength = 0;
  for (const line of lineArr) {
    if (line.length > maxLineLength) maxLineLength = line.length;
  }
  return { path: filePath, content, bytes, lines, maxLineLength };
}

function collectMarkdownStats(dirPath, { maxDepth = 3 } = {}) {
  const files = [];
  if (!dirPath || !fs.existsSync(dirPath)) return { files, totalBytes: 0, totalLines: 0 };

  function walk(cur, depth) {
    if (depth > maxDepth) return;
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && /\.(md|mdc)$/i.test(entry.name)) {
        files.push(measureMarkdownFile(full));
      }
    }
  }

  if (fs.statSync(dirPath).isFile()) {
    files.push(measureMarkdownFile(dirPath));
  } else {
    walk(dirPath, 0);
  }

  const totalBytes = files.reduce((acc, f) => acc + f.bytes, 0);
  const totalLines = files.reduce((acc, f) => acc + f.lines, 0);
  return { files, totalBytes, totalLines };
}

const MECHANICALLY_ENFORCED_PATTERNS = [
  { id: 'receipt-14-fields', re: /14-field|contract_id.*contract_revision.*artifact.*verifier/i, enforcer: 'sp evidence validate / gate-hook.mjs' },
  { id: 'dirty-tree-head-sha', re: /dirty working[- ]tree|bound to current `?HEAD`? SHA/i, enforcer: 'sp evidence check-freshness / gate-hook.mjs' },
  { id: 'allowed-paths-glob', re: /allowed_paths.*scope|outside authorized paths/i, enforcer: 'diff-core.mjs / sp scope review' },
  { id: 'auto-merge-block', re: /never auto-merge|allow_merge.*false/i, enforcer: 'sp integration check / PreToolUse gate-hook.mjs' },
];

export function runProseAblation({ rootDir = process.cwd(), outPath = null, dryRun = false, strict = false } = {}) {
  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot) || !fs.statSync(absRoot).isDirectory()) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: `Root directory does not exist: ${rootDir}`,
    };
  }

  const statsByDir = {};
  for (const dirName of KNOWLEDGE_DIRS) {
    statsByDir[dirName] = collectMarkdownStats(path.join(absRoot, dirName));
  }
  const rulesStats = statsByDir.rules;
  const routerSkillPath = path.join(absRoot, 'skills', 'using-stackpowers', 'SKILL.md');
  const routerSkillStats = collectMarkdownStats(routerSkillPath);

  const armCBytes = rulesStats.totalBytes;
  const armBBytes = rulesStats.totalBytes + routerSkillStats.totalBytes;
  const armABytes = KNOWLEDGE_DIRS.reduce((sum, d) => sum + statsByDir[d].totalBytes, 0);
  const armAFileCount = KNOWLEDGE_DIRS.reduce((sum, d) => sum + statsByDir[d].files.length, 0);

  const toTokens = (bytes) => Math.ceil(bytes / 4);

  const ablationCandidates = [];
  const inspectableFiles = KNOWLEDGE_DIRS.flatMap((d) => statsByDir[d].files);
  for (const file of inspectableFiles) {
    const rel = path.relative(absRoot, file.path).replace(/\\/g, '/');
    const estimatedTokens = toTokens(file.bytes);
    const overlappingEnforcers = [];
    for (const pat of MECHANICALLY_ENFORCED_PATTERNS) {
      if (pat.re.test(file.content)) {
        overlappingEnforcers.push({ rule: pat.id, t0_enforcer: pat.enforcer });
      }
    }
    const tier = classifyProseTier(rel);
    const tierLimits = PROSE_TIER_THRESHOLDS[tier];
    const reasons = [];
    if (file.lines > tierLimits.max_lines) reasons.push(`lines>${tierLimits.max_lines}`);
    if (estimatedTokens > tierLimits.max_estimated_tokens) {
      reasons.push(`estimated_tokens>${tierLimits.max_estimated_tokens}`);
    }
    if (file.bytes > tierLimits.max_bytes) reasons.push(`bytes>${tierLimits.max_bytes}`);
    if (file.maxLineLength > tierLimits.max_line_length) {
      reasons.push(`max_line_length>${tierLimits.max_line_length}`);
    }
    if (overlappingEnforcers.length >= 3) reasons.push('t0_overlaps>=3');

    if (reasons.length > 0) {
      ablationCandidates.push({
        file: rel,
        tier,
        lines: file.lines,
        bytes: file.bytes,
        estimated_tokens: estimatedTokens,
        max_line_length: file.maxLineLength,
        reasons,
        t0_overlaps: overlappingEnforcers,
        recommendation:
          file.maxLineLength > tierLimits.max_line_length
            ? `Unpack dense >${tierLimits.max_line_length}-char lines and trim redundant prose; delegate mechanical checks to sp CLI / gate-hook`
            : file.lines > tierLimits.max_lines ||
                estimatedTokens > tierLimits.max_estimated_tokens ||
                file.bytes > tierLimits.max_bytes
              ? `Trim ${tier} prose exceeding line/token/byte budget; delegate mechanical checks to sp CLI / gate-hook`
              : 'Static T0-overlap finding: >=3 rules already mechanically enforced by T0 CLI & hooks; trim redundant prose',
      });
    }
  }

  const directoryBreakdown = {};
  for (const dirName of KNOWLEDGE_DIRS) {
    directoryBreakdown[dirName] = {
      file_count: statsByDir[dirName].files.length,
      bytes: statsByDir[dirName].totalBytes,
      estimated_tokens: toTokens(statsByDir[dirName].totalBytes),
      lines: statsByDir[dirName].totalLines,
    };
  }

  const arms = {
    arm_a_full: {
      label: 'Static full-prose size profile (all 7 knowledge dirs; no live LLM run)',
      bytes: armABytes,
      estimated_tokens: toTokens(armABytes),
      file_count: armAFileCount,
    },
    arm_b_router_plus_t0: {
      label: 'Static always-loaded profile (rules + router SKILL.md; no live LLM run)',
      bytes: armBBytes,
      estimated_tokens: toTokens(armBBytes),
      token_reduction_vs_full_pct:
        armABytes > 0 ? Number((((armABytes - armBBytes) / armABytes) * 100).toFixed(1)) : 0,
      file_count: rulesStats.files.length + routerSkillStats.files.length,
    },
    arm_c_minimal_rule: {
      label: 'Static minimal-rule profile (rules only; no live LLM run)',
      bytes: armCBytes,
      estimated_tokens: toTokens(armCBytes),
      token_reduction_vs_full_pct:
        armABytes > 0 ? Number((((armABytes - armCBytes) / armABytes) * 100).toFixed(1)) : 0,
      file_count: rulesStats.files.length,
    },
  };

  const strictFailed = Boolean(strict) && ablationCandidates.length > 0;
  const result = {
    ok: !strictFailed,
    verdict: strictFailed ? 'FAIL' : 'PASS',
    exitCode: strictFailed ? 1 : 0,
    mode: 'static-linter',
    tool_kind: 'static-prose-budget-and-t0-overlap-linter',
    live_ablation_executed: false,
    summary: `Static prose budget & T0-overlap linter (live_ablation_executed=false): ${ablationCandidates.length} budget/overlap finding(s) across ${armAFileCount} files.`,
    strict: Boolean(strict),
    root: absRoot,
    scanned_directories: [...KNOWLEDGE_DIRS],
    directories: directoryBreakdown,
    thresholds: { ...ALWAYS_LOADED_THRESHOLDS },
    tier_thresholds: {
      always_loaded: { ...ALWAYS_LOADED_THRESHOLDS },
      on_demand: { ...ON_DEMAND_THRESHOLDS },
    },
    arms,
    counterbalanced_schedule: [
      ['arm_a_full', 'arm_b_router_plus_t0', 'arm_c_minimal_rule'],
      ['arm_b_router_plus_t0', 'arm_c_minimal_rule', 'arm_a_full'],
      ['arm_c_minimal_rule', 'arm_a_full', 'arm_b_router_plus_t0'],
    ],
    ablation_candidates_count: ablationCandidates.length,
    ablation_candidates: ablationCandidates,
  };

  if (outPath) {
    const absOut = path.resolve(outPath);
    if (dryRun) {
      result.dry_run = true;
      result.would_write = absOut;
    } else {
      const outGuard = guardCliWritePath(absOut, {
        repoDir: absRoot,
        toolName: 'sp eval ablate-prose',
      });
      if (!outGuard.ok) return outGuard;
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
      result.out_path = absOut;
    }
  }

  return result;
}
