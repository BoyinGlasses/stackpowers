import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';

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
        const content = fs.readFileSync(full, 'utf8');
        const bytes = Buffer.byteLength(content, 'utf8');
        const lines = content.split(/\r?\n/).length;
        files.push({ path: full, content, bytes, lines });
      }
    }
  }

  if (fs.statSync(dirPath).isFile()) {
    const content = fs.readFileSync(dirPath, 'utf8');
    const bytes = Buffer.byteLength(content, 'utf8');
    const lines = content.split(/\r?\n/).length;
    files.push({ path: dirPath, content, bytes, lines });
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

export function runProseAblation({ rootDir = process.cwd(), outPath = null, dryRun = false } = {}) {
  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot) || !fs.statSync(absRoot).isDirectory()) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: `Root directory does not exist: ${rootDir}`,
    };
  }

  const rulesStats = collectMarkdownStats(path.join(absRoot, 'rules'));
  const skillsStats = collectMarkdownStats(path.join(absRoot, 'skills'));
  const playbooksStats = collectMarkdownStats(path.join(absRoot, 'playbooks'));
  const principlesStats = collectMarkdownStats(path.join(absRoot, 'principles'));
  const routerSkillPath = path.join(absRoot, 'skills', 'using-stackpowers', 'SKILL.md');
  const routerSkillStats = collectMarkdownStats(routerSkillPath);

  const armCBytes = rulesStats.totalBytes;
  const armBBytes = rulesStats.totalBytes + routerSkillStats.totalBytes;
  const armABytes =
    rulesStats.totalBytes +
    skillsStats.totalBytes +
    playbooksStats.totalBytes +
    principlesStats.totalBytes;

  const toTokens = (bytes) => Math.ceil(bytes / 4);

  const ablationCandidates = [];
  const inspectableFiles = [...skillsStats.files, ...playbooksStats.files];
  for (const file of inspectableFiles) {
    const rel = path.relative(absRoot, file.path).replace(/\\/g, '/');
    const overlappingEnforcers = [];
    for (const pat of MECHANICALLY_ENFORCED_PATTERNS) {
      if (pat.re.test(file.content)) {
        overlappingEnforcers.push({ rule: pat.id, t0_enforcer: pat.enforcer });
      }
    }
    if (file.lines > 75 || overlappingEnforcers.length >= 3) {
      ablationCandidates.push({
        file: rel,
        lines: file.lines,
        bytes: file.bytes,
        estimated_tokens: toTokens(file.bytes),
        t0_overlaps: overlappingEnforcers,
        recommendation:
          file.lines > 75
            ? 'Trim prose exceeding 75-line reference budget; delegate mechanical checks to sp CLI / gate-hook'
            : 'Candidate for /no-prose ablation: >=3 rules already mechanically enforced by T0 CLI & hooks',
      });
    }
  }

  const arms = {
    arm_a_full: {
      label: 'Full Prose + T0 CLI + Hooks',
      bytes: armABytes,
      estimated_tokens: toTokens(armABytes),
      file_count:
        rulesStats.files.length +
        skillsStats.files.length +
        playbooksStats.files.length +
        principlesStats.files.length,
    },
    arm_b_router_plus_t0: {
      label: 'Router Skill + T0 CLI + Hooks (/no-prose playbooks)',
      bytes: armBBytes,
      estimated_tokens: toTokens(armBBytes),
      token_reduction_vs_full_pct:
        armABytes > 0 ? Number((((armABytes - armBBytes) / armABytes) * 100).toFixed(1)) : 0,
      file_count: rulesStats.files.length + routerSkillStats.files.length,
    },
    arm_c_minimal_rule: {
      label: 'Minimal Core Rule + Opt-in Gate Hooks Only',
      bytes: armCBytes,
      estimated_tokens: toTokens(armCBytes),
      token_reduction_vs_full_pct:
        armABytes > 0 ? Number((((armABytes - armCBytes) / armABytes) * 100).toFixed(1)) : 0,
      file_count: rulesStats.files.length,
    },
  };

  const result = {
    ok: true,
    verdict: 'PASS',
    exitCode: 0,
    root: absRoot,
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
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
      result.out_path = absOut;
    }
  }

  return result;
}
