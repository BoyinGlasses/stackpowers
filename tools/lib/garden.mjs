import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { normalizePosix, parseUnifiedDiff, resolveGitWorktreeRoot } from './diff-core.mjs';
import { guardCliWritePath } from './verifier/out-path.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.stackpowers', 'coverage', 'target', '__pycache__']);
const CONTAGION_SKIP_DIRS = new Set([
  'test',
  'tests',
  '__tests__',
  'fixture',
  'fixtures',
  '__fixtures__',
  'eval',
  'evals',
  'mock',
  'mocks',
  '__mocks__',
]);
const CONTAGION_IGNORED_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__|evals?|mocks?|__mocks__)\/|(?:\.(?:test|spec)\.[^/]+)$/i;
const CODE_OR_DOC_RE = /\.(?:mjs|js|cjs|ts|tsx|jsx|py|go|rs|java|rb|sh|md|mdc)$/i;
const CODE_ONLY_RE = /\.(?:mjs|js|cjs|ts|tsx|jsx|py|go|rs|java|rb|sh)$/i;
const HASH_COMMENT_RE = /\.(?:py|rb|sh)$/i;

const COMMENT_SICKO_EXCEPTIONS = [
  /https?:\/\/\S+/, // 1. External issue/bug tracker URL
  /\b(?:RFC\s*\d+|ISO[- ]\d+|IEEE|POSIX|W3C|WHATWG|ECMA-\d+)\b/i, // 2. External spec/standard citation
  /\b(?:Windows|Win32|macOS|Darwin|Linux|Safari|Chromium|V8|kernel|driver|EPIPE|EBUSY)\b/i, // 3. OS/runtime/hardware quirk
  /\b(?:benchmark|p95|p99|alloc|hot[- ]path|O\([n1log]+\)|cache[- ]line)\b/i, // 4. Measured perf invariant
  /\b(?:Copyright|SPDX-License|MIT License|Apache-2\.0|CVE-\d{4}-\d+|SECURITY)\b/i, // 5. Legal/license/CVE notice
];

const PROSE_SLOP_PATTERNS = [
  /\bnot\s+(?:just|merely|only)\s+[^,.]{2,40},\s*but\s+(?:rather|also)?\b/i,
  /\b(?:delve\s+into|testament\s+to|tapestry\s+of|game[- ]changer|paradigm\s+shift)\b/i,
];

function isContagionIgnoredPath(relFile) {
  const norm = normalizePosix(relFile);
  return CONTAGION_IGNORED_PATH_RE.test(norm);
}

function walkRepoFiles(rootDir, curDir = rootDir, out = []) {
  if (!fs.existsSync(curDir)) return out;
  for (const entry of fs.readdirSync(curDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || CONTAGION_SKIP_DIRS.has(entry.name.toLowerCase())) continue;
    const full = path.join(curDir, entry.name);
    if (entry.isDirectory()) {
      walkRepoFiles(rootDir, full, out);
    } else if (entry.isFile() && CODE_OR_DOC_RE.test(entry.name)) {
      const rel = normalizePosix(path.relative(rootDir, full));
      if (!isContagionIgnoredPath(rel)) out.push(rel);
    }
  }
  return out;
}

function isExemptSickoComment(commentText) {
  return COMMENT_SICKO_EXCEPTIONS.some((re) => re.test(commentText));
}

function splitCodeAndComments(line, relFile) {
  const isHashLang = HASH_COMMENT_RE.test(relFile);
  const isRust = /\.rs$/i.test(relFile);
  const isGo = /\.go$/i.test(relFile);
  const isJsLike = /\.(?:mjs|js|cjs|ts|tsx|jsx)$/i.test(relFile);
  const trimmed = line.trim();

  // Leading JSDoc/block comment continuation line (`* ...`)
  if (!isHashLang && /^\*(?:\s|$|\/)/.test(trimmed)) {
    return { codeOnly: '', comments: [trimmed] };
  }

  const codeChars = [];
  const comments = [];
  let quote = null;
  let i = 0;

  const prevNonSpaceCode = () => {
    for (let j = codeChars.length - 1; j >= 0; j--) {
      if (!/\s/.test(codeChars[j])) return codeChars[j];
    }
    return '';
  };

  while (i < line.length) {
    const ch = line[i];
    const next = i + 1 < line.length ? line[i + 1] : '';

    if (quote) {
      if (ch === '\\' && !(isGo && quote === '`') && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }

    if (isHashLang && ch === '#') {
      comments.push(line.slice(i).trim());
      break;
    }

    if (!isHashLang && ch === '/' && next === '/') {
      comments.push(line.slice(i).trim());
      break;
    }

    if (!isHashLang && ch === '/' && next === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end !== -1) {
        comments.push(line.slice(i, end + 2).trim());
        i = end + 2;
      } else {
        comments.push(line.slice(i).trim());
        break;
      }
      continue;
    }

    if (ch === '"' || ch === "'" || (!isHashLang && ch === '`')) {
      if (isRust && ch === "'") {
        const charLit = line.slice(i).match(/^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/);
        if (charLit) {
          i += charLit[0].length;
          continue;
        }
        codeChars.push(ch);
        i++;
        continue;
      }
      quote = ch;
      codeChars.push(' ');
      i++;
      continue;
    }

    // Skip JS/TS regex literals so pattern detectors do not self-flag
    if (isJsLike && ch === '/') {
      const prev = prevNonSpaceCode();
      const canStartRegex =
        prev === '' ||
        '=([,:!?&|{};~+-*%^<>'.includes(prev) ||
        /\b(?:return|case|typeof|void|in|of|throw|new)\s*$/.test(codeChars.join(''));
      if (canStartRegex) {
        let closeIdx = -1;
        let cls = false;
        for (let k = i + 1; k < line.length; k++) {
          if (line[k] === '\\') {
            k++;
            continue;
          }
          if (line[k] === '[') cls = true;
          else if (line[k] === ']') cls = false;
          else if (line[k] === '/' && !cls) {
            closeIdx = k;
            break;
          }
        }
        if (closeIdx !== -1) {
          codeChars.push(' ');
          i = closeIdx + 1;
          while (i < line.length && /[a-z]/i.test(line[i])) i++;
          continue;
        }
      }
    }

    codeChars.push(ch);
    i++;
  }

  return { codeOnly: codeChars.join(''), comments };
}

function scanLinesForContagion(relFile, numberedLines) {
  if (isContagionIgnoredPath(relFile)) return [];
  const findings = [];
  const isCode = CODE_ONLY_RE.test(relFile);
  const isDoc = /\.(?:md|mdc)$/i.test(relFile);
  const isHashLang = HASH_COMMENT_RE.test(relFile);
  const isRust = /\.rs$/i.test(relFile);

  for (const { lineNo, text } of numberedLines) {
    const trimmed = text.trim();
    if (!trimmed) continue;

    if (isCode) {
      const { codeOnly, comments } = splitCodeAndComments(text, relFile);

      const hasSuppressedComment = comments.some((c) =>
        isHashLang
          ? /^#\s*(?:noqa\b|type:\s*ignore\b)/.test(c)
          : /^(?:\/\/|\/\*+|\*)\s*(?:@ts-ignore\b|@ts-nocheck\b|eslint-disable(?:-next-line|-line)?\b|nolint\b)/.test(c),
      );
      const hasRustAllowAttr = isRust && /^\s*#!?\[\s*allow\s*\(/.test(codeOnly);
      if (hasSuppressedComment || hasRustAllowAttr) {
        findings.push({
          category: 'suppressed-check',
          file: relFile,
          line: lineNo,
          snippet: trimmed.slice(0, 140),
          recommendation: 'Fix underlying type/lint violation at boundary instead of suppressing check.',
        });
      }
      if (/\bsetTimeout\s*\([^,]+,\s*0\s*\)|\bsetImmediate\s*\(/.test(codeOnly)) {
        findings.push({
          category: 'timer-hack',
          file: relFile,
          line: lineNo,
          snippet: trimmed.slice(0, 140),
          recommendation: 'Replace next-tick timer workaround with deterministic lifecycle/event ownership.',
        });
      }
      if (comments.some((c) => /(?:^|[\s*])@deprecated\b/.test(c))) {
        findings.push({
          category: 'deprecated-shim',
          file: relFile,
          line: lineNo,
          snippet: trimmed.slice(0, 140),
          recommendation: 'Migrate all callers and delete deprecated shim in one pass (migrate-and-delete).',
        });
      }
      const hasConfession = comments.some((c) =>
        /^(?:\/\/|\/\*+|\*|#)\s*.*\b(?:DO NOT REMOVE\b|(?:IMPORTANT|HACK|WORKAROUND|FIXME):)/i.test(c),
      );
      if (hasConfession) {
        findings.push({
          category: 'confession-comment',
          file: relFile,
          line: lineNo,
          snippet: trimmed.slice(0, 140),
          recommendation: 'Convert fragile prose warning into a type invariant, actionable lint rule, or regression test.',
        });
      } else if (
        comments.some(
          (c) =>
            /^(?:\/\/|#)\s+(?:This\s+(?:function|method|helper|variable|code)|Here\s+we\s+|Simply\s+|Basically\s+)/i.test(c) &&
            !isExemptSickoComment(c),
        )
      ) {
        findings.push({
          category: 'comment-sicko',
          file: relFile,
          line: lineNo,
          snippet: trimmed.slice(0, 140),
          recommendation: 'Delete self-narrating comment and clarify identifier/type names (keep only 5 external-constraint exceptions).',
        });
      }
    }

    if (isDoc) {
      for (const slopRe of PROSE_SLOP_PATTERNS) {
        if (slopRe.test(trimmed)) {
          findings.push({
            category: 'prose-slop',
            file: relFile,
            line: lineNo,
            snippet: trimmed.slice(0, 140),
            recommendation: 'Rewrite AI-sounding rhetorical filler into direct technical prose (/unslop).',
          });
          break;
        }
      }
    }
  }

  return findings;
}

function scanGitFaultClusters(gitRoot, sinceRef = null) {
  if (!gitRoot) return [];
  const cleanSince = typeof sinceRef === 'string' && sinceRef.trim() ? sinceRef.trim() : null;
  if (cleanSince && cleanSince.startsWith('-')) return [];
  const args = ['-C', gitRoot, 'log', '--name-only', '--pretty=format:COMMIT:%H:%s', '-n', '200'];
  if (cleanSince) args.push(`${cleanSince}..HEAD`, '--');
  let raw = '';
  try {
    raw = execFileSync('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 8000,
    });
  } catch {
    return [];
  }

  const hitsByFile = new Map();
  let currentIsFaultFix = false;
  let currentSubject = '';

  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('COMMIT:')) {
      const parts = line.split(':');
      currentSubject = parts.slice(2).join(':').trim();
      currentIsFaultFix = /\b(?:fix|revert|hotfix|bug|regression)\b/i.test(currentSubject);
      continue;
    }
    if (!currentIsFaultFix) continue;
    const file = normalizePosix(line.trim());
    if (!file || file.startsWith('.stackpowers/')) continue;
    const entry = hitsByFile.get(file) || { count: 0, subjects: [] };
    entry.count++;
    if (entry.subjects.length < 5) entry.subjects.push(currentSubject);
    hitsByFile.set(file, entry);
  }

  const clusters = [];
  for (const [file, info] of hitsByFile.entries()) {
    if (info.count >= 2) {
      clusters.push({
        file,
        fault_commits: info.count,
        recent_subjects: info.subjects,
        recommended_lever: /\.(?:json|schema\.json)$/i.test(file)
          ? 'schema-invariant'
          : 'actionable-lint-or-domain-type',
      });
    }
  }
  clusters.sort((a, b) => b.fault_commits - a.fault_commits || a.file.localeCompare(b.file));
  return clusters;
}

function auditRuleToEnforcer(rootDir) {
  const ruleCandidates = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];
  for (const dirRel of ['rules', '.cursor/rules']) {
    const absDir = path.join(rootDir, dirRel);
    if (fs.existsSync(absDir) && fs.statSync(absDir).isDirectory()) {
      for (const f of fs.readdirSync(absDir)) {
        if (/\.(?:md|mdc)$/i.test(f)) {
          ruleCandidates.push(normalizePosix(path.join(dirRel, f)));
        }
      }
    }
  }

  const gaps = [];
  const directiveRe = /\b(?:never\s+use|do\s+not\s+(?:use|import|call|commit)|must\s+(?:always|never)|forbid(?:den)?|strictly\s+ban)\b/i;
  const enforcerRefRe = /\b(?:eslint|lint|biome|tsconfig|schema\.json|\.test\.|sp\s+[a-z-]+|hooks?\.json|gate-hook|validate)\b/i;

  for (const rel of ruleCandidates) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (directiveRe.test(trimmed) && !enforcerRefRe.test(trimmed)) {
        gaps.push({
          file: rel,
          line: idx + 1,
          rule_excerpt: trimmed.slice(0, 160),
          recommendation: 'Encode mechanical prose directive as a 0-token actionable lint, type check, or T0 CLI gate.',
        });
      }
    });
  }
  return gaps;
}

export function runGardenAudit({
  repoDir = null,
  diffOnly = false,
  sinceRef = null,
  outPath = null,
  saveQueue = false,
  dryRun = false,
} = {}) {
  const resolvedRepo = path.resolve(repoDir || process.cwd());
  if (!fs.existsSync(resolvedRepo) || !fs.statSync(resolvedRepo).isDirectory()) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: `Repository directory does not exist: ${repoDir || resolvedRepo}`,
    };
  }

  const cleanSince = typeof sinceRef === 'string' && sinceRef.trim() ? sinceRef.trim() : null;
  if (cleanSince && cleanSince.startsWith('-')) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: `Invalid --since ref "${cleanSince}": must not start with "-"`,
    };
  }

  const gitRoot = resolveGitWorktreeRoot(resolvedRepo);
  const scanRoot = gitRoot || resolvedRepo;
  const contagionFindings = [];

  if (diffOnly && gitRoot) {
    let diffText = '';
    try {
      const args = cleanSince
        ? ['-C', gitRoot, '-c', 'core.quotePath=false', 'diff', '-U0', cleanSince, '--']
        : ['-C', gitRoot, '-c', 'core.quotePath=false', 'diff', '-U0', 'HEAD', '--'];
      diffText = execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000 });
      if (!diffText.trim() && !cleanSince) {
        diffText = execFileSync(
          'git',
          ['-C', gitRoot, '-c', 'core.quotePath=false', 'diff', '-U0', 'HEAD~1..HEAD', '--'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000 },
        );
      }
    } catch {
      diffText = '';
    }
    for (const f of parseUnifiedDiff(diffText)) {
      if (!f.file || f.status === 'deleted') continue;
      const numbered = [];
      for (const h of f.hunks || []) {
        let ln = h.newStart || 1;
        for (const nl of h.newLines || []) {
          if (nl.isAdded) numbered.push({ lineNo: ln, text: nl.text });
          ln++;
        }
      }
      contagionFindings.push(...scanLinesForContagion(f.file, numbered));
    }
  } else {
    for (const relFile of walkRepoFiles(scanRoot)) {
      const abs = path.join(scanRoot, relFile);
      let content = '';
      try {
        content = fs.readFileSync(abs, 'utf8');
      } catch {
        continue;
      }
      const numbered = content.split(/\r?\n/).map((text, idx) => ({ lineNo: idx + 1, text }));
      contagionFindings.push(...scanLinesForContagion(relFile, numbered));
    }
  }

  const byCategory = {};
  for (const item of contagionFindings) {
    byCategory[item.category] = (byCategory[item.category] || 0) + 1;
  }

  const faultClusters = scanGitFaultClusters(gitRoot, cleanSince);
  const ruleEnforcerGaps = auditRuleToEnforcer(scanRoot);

  const queueTarget = outPath
    ? path.resolve(outPath)
    : saveQueue
      ? path.join(scanRoot, '.stackpowers', 'gardening-queue.json')
      : null;

  const payload = {
    ok: true,
    verdict: 'PASS',
    exitCode: 0,
    repo: scanRoot,
    mode: diffOnly ? 'diff-only' : 'full-repo',
    summary: {
      contagion_total: contagionFindings.length,
      contagion_by_category: byCategory,
      fault_cluster_count: faultClusters.length,
      rule_enforcer_gap_count: ruleEnforcerGaps.length,
    },
    contagion_findings: contagionFindings,
    fault_clusters: faultClusters,
    rule_enforcer_gaps: ruleEnforcerGaps,
    ...(dryRun && queueTarget ? { dry_run: true, would_write: queueTarget } : {}),
    ...(!dryRun && queueTarget ? { queue_file: queueTarget } : {}),
  };

  if (queueTarget && !dryRun) {
    const outGuard = guardCliWritePath(queueTarget, {
      repoDir: scanRoot,
      toolName: 'sp garden audit',
    });
    if (!outGuard.ok) return outGuard;
    fs.mkdirSync(path.dirname(queueTarget), { recursive: true });
    fs.writeFileSync(queueTarget, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  }

  return payload;
}
