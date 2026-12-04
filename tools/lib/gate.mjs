import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkFreshness, resolveContractOwner, validateReceipt } from './evidence.mjs';

function extractNumericPair(line) {
  const m = line.match(/\b(timeout|tolerance|threshold|max_?latency|max_?ms|max_?errors|budget|min_?coverage|min_?pass)\b[^0-9]*([0-9]+(?:\.[0-9]+)?)/i);
  if (!m) return null;
  return { key: m[1].toLowerCase(), value: Number(m[2]) };
}

function stripJsComments(line, inBlockComment) {
  let out = '';
  let i = 0;
  let inBlock = inBlockComment;
  let quote = null;

  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];

    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false;
        out += ' ';
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < line.length) {
        out += line[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      break;
    }
    if (ch === '/' && next === '*') {
      inBlock = true;
      out += ' ';
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    }
    out += ch;
    i++;
  }

  return { text: out, inBlock };
}

function isTestOrVerifierFile(filePath) {
  return /(test|spec|verify|gate|check|e2e|fixture)/i.test(filePath || '');
}

const CONST_LITERAL_SRC = String.raw`(?:-?\d+(?:\.\d+)?|true|false|null|'[^']*'|"[^"]*")`;
const NON_ZERO_NUM_SRC = String.raw`(?:-?(?:0\.\d*[1-9]\d*|[1-9]\d*(?:\.\d+)?))`;
const IDENT_SRC = String.raw`[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*`;

const TRIVIAL_TAUTOLOGY_PATTERNS = [
  new RegExp(String.raw`\bassert(?:\.ok)?\s*\(\s*(?:true|${NON_ZERO_NUM_SRC}|'[^']+'|"[^"]+")\s*(?:,|\))`),
  new RegExp(String.raw`\bexpect\s*\(\s*(?:true|${NON_ZERO_NUM_SRC}|'[^']+'|"[^"]+")\s*\)\s*\.\s*toBeTruthy\s*\(\s*\)`),
  new RegExp(String.raw`\bassert(?:\.ok)?\s*\(\s*(${IDENT_SRC})\s*(?:===|==|!==|!=)\s*\1\s*(?:,|\))`),
  new RegExp(String.raw`\bexpect\s*\(\s*(${IDENT_SRC})\s*(?:===|==|!==|!=)\s*\1\s*\)\s*\.\s*toBeTruthy\s*\(\s*\)`),
  new RegExp(String.raw`\bassert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\s*\(\s*(${CONST_LITERAL_SRC})\s*,\s*\1\s*(?:,|\))`),
  new RegExp(String.raw`\bexpect\s*\(\s*(${CONST_LITERAL_SRC})\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)`),
  new RegExp(
    String.raw`\bassert\.(?:strictEqual|equal|deepStrictEqual|deepEqual|notStrictEqual|notEqual|notDeepStrictEqual|notDeepEqual)\s*\(\s*(${IDENT_SRC})\s*,\s*\1\s*(?:,|\))`,
  ),
  new RegExp(String.raw`\bexpect\s*\(\s*(${IDENT_SRC})\s*\)\s*(?:\.\s*not\s*)?\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)`),
];

const CONST_NOT_EQUAL_RE = new RegExp(
  [
    String.raw`\bassert\.(?:notStrictEqual|notEqual|notDeepStrictEqual|notDeepEqual)\s*\(\s*(${CONST_LITERAL_SRC})\s*,\s*(${CONST_LITERAL_SRC})\s*(?:,|\))`,
    String.raw`\bexpect\s*\(\s*(${CONST_LITERAL_SRC})\s*\)\s*\.\s*not\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*(${CONST_LITERAL_SRC})\s*\)`,
  ].join('|'),
);

function isTrivialTautology(line) {
  if (TRIVIAL_TAUTOLOGY_PATTERNS.some((re) => re.test(line))) return true;
  const m = line.match(CONST_NOT_EQUAL_RE);
  if (!m) return false;
  const left = m[1] ?? m[3];
  const right = m[2] ?? m[4];
  return left !== undefined && right !== undefined && left !== right;
}

export function detectTestWeakening(diffText = '') {
  if (!diffText || typeof diffText !== 'string') {
    return { weakened: false, findings: [] };
  }

  const findings = [];
  let oldFile = null;
  let newFile = null;
  let renameFrom = null;
  let renameTo = null;
  let removedAssertions = 0;
  let addedAssertions = 0;
  let inRemovedBlockComment = false;
  let inAddedBlockComment = false;
  const removedThresholds = new Map();

  const flushFileAssertions = () => {
    if (removedAssertions > addedAssertions) {
      const reportFile = isTestOrVerifierFile(oldFile)
        ? oldFile
        : (newFile || oldFile || 'unknown');
      findings.push({
        type: 'REMOVED_ASSERTIONS',
        file: reportFile,
        detail: `Removed ${removedAssertions} assertion(s) while adding only ${addedAssertions}`,
      });
    } else if (
      renameFrom &&
      renameTo &&
      isTestOrVerifierFile(renameFrom) &&
      !isTestOrVerifierFile(renameTo) &&
      removedAssertions === 0 &&
      addedAssertions === 0
    ) {
      findings.push({
        type: 'RENAMED_TEST_TO_NON_TEST',
        file: renameFrom,
        target: renameTo,
        detail: `Test/verifier file "${renameFrom}" renamed to non-test path "${renameTo}" without preserving test coverage`,
      });
    }
    removedAssertions = 0;
    addedAssertions = 0;
    inRemovedBlockComment = false;
    inAddedBlockComment = false;
    removedThresholds.clear();
  };

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith('diff ')) {
      flushFileAssertions();
      oldFile = null;
      newFile = null;
      renameFrom = null;
      renameTo = null;
      continue;
    }
    if (rawLine.startsWith('rename from ')) {
      renameFrom = rawLine.slice('rename from '.length).trim();
      continue;
    }
    if (rawLine.startsWith('rename to ')) {
      renameTo = rawLine.slice('rename to '.length).trim();
      continue;
    }
    if (rawLine.startsWith('--- ')) {
      if (oldFile !== null || newFile !== null || removedAssertions > 0 || addedAssertions > 0) {
        flushFileAssertions();
        newFile = null;
        renameFrom = null;
        renameTo = null;
      }
      if (rawLine.startsWith('--- a/')) {
        oldFile = rawLine.slice(6).trim();
      } else if (rawLine.startsWith('--- /dev/null')) {
        oldFile = null;
      } else {
        oldFile = rawLine.slice(4).trim();
      }
      inRemovedBlockComment = false;
      inAddedBlockComment = false;
      continue;
    }
    if (rawLine.startsWith('+++ ')) {
      if (rawLine.startsWith('+++ b/')) {
        newFile = rawLine.slice(6).trim();
      } else if (rawLine.startsWith('+++ /dev/null')) {
        newFile = null;
      } else {
        newFile = rawLine.slice(4).trim();
      }
      inRemovedBlockComment = false;
      inAddedBlockComment = false;
      continue;
    }
    if (rawLine.startsWith('@@')) {
      inRemovedBlockComment = false;
      inAddedBlockComment = false;
      continue;
    }

    const minusFile = oldFile || newFile || 'unknown';
    const plusFile = newFile || oldFile || 'unknown';
    const isMinusTest = isTestOrVerifierFile(minusFile);
    const isPlusTest = isTestOrVerifierFile(plusFile);

    if (rawLine.startsWith('-') && !rawLine.startsWith('---')) {
      const rawContent = rawLine.slice(1);
      const strippedRes = stripJsComments(rawContent, inRemovedBlockComment);
      inRemovedBlockComment = strippedRes.inBlock;
      const content = strippedRes.text;
      if (isMinusTest && /\b(assert(?:\.\w+)?|expect\s*\(|\.toThrow|\.rejects|strictEqual|deepStrictEqual)\b/.test(content)) {
        removedAssertions++;
      }
      const numPair = extractNumericPair(content);
      if (numPair) {
        removedThresholds.set(numPair.key, numPair.value);
      }
    } else if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      const rawContent = rawLine.slice(1);
      const strippedRes = stripJsComments(rawContent, inAddedBlockComment);
      inAddedBlockComment = strippedRes.inBlock;
      const content = strippedRes.text;
      if (isPlusTest && isTrivialTautology(content)) {
        findings.push({
          type: 'TRIVIAL_ASSERTION',
          file: plusFile,
          detail: `Trivial tautology assertion introduced: ${rawContent.trim()}`,
        });
      } else if (isPlusTest && /\b(assert(?:\.\w+)?|expect\s*\(|\.toThrow|\.rejects|strictEqual|deepStrictEqual)\b/.test(content)) {
        addedAssertions++;
      }
      if (/\b(?:it|test|describe)\.(?:skip|only)\b|\b(?:xit|xtest|xdescribe)\s*\(|skip\s*:\s*true/.test(content)) {
        findings.push({
          type: 'SKIPPED_TEST',
          file: plusFile,
          detail: `Test skipping/filtering introduced: ${rawContent.trim()}`,
        });
      }
      if (/\|\|\s*true\b|\|\|\s*exit\s+0\b|;\s*true\b|--no-verify\b/.test(content)) {
        findings.push({
          type: 'SWALLOWED_EXIT',
          file: plusFile,
          detail: `Verification exit code swallowed or bypassed: ${rawContent.trim()}`,
        });
      }
      const numPair = extractNumericPair(content);
      if (numPair && removedThresholds.has(numPair.key)) {
        const prev = removedThresholds.get(numPair.key);
        const isMinMetric = numPair.key.startsWith('min');
        const relaxed = isMinMetric ? numPair.value < prev : numPair.value > prev;
        if (relaxed) {
          findings.push({
            type: 'RELAXED_THRESHOLD',
            file: plusFile,
            detail: `Threshold "${numPair.key}" relaxed from ${prev} to ${numPair.value}`,
          });
        }
      }
    }
  }

  flushFileAssertions();
  return { weakened: findings.length > 0, findings };
}

export function checkPremiseLoop(history = []) {
  if (!Array.isArray(history) || history.length === 0) {
    return { blocked: false, code: null, action_required: null };
  }

  const streakByKey = new Map();
  let lastTrigger = null;
  for (const entry of history) {
    if (!entry || typeof entry !== 'object') continue;
    const gate = entry.gate || 'default';
    const premise = entry.premise || '';
    if (!premise) continue;
    const key = `${gate}::${premise}`;

    if (entry.type === 'premise_test' || entry.attack_the_premise === true || entry.premise_tested === true) {
      streakByKey.set(key, 0);
      if (lastTrigger && lastTrigger.key === key) lastTrigger = null;
      continue;
    }

    if (entry.verdict === 'FAIL') {
      const next = (streakByKey.get(key) || 0) + 1;
      streakByKey.set(key, next);
      if (next >= 2) {
        lastTrigger = { key, gate, premise, failed_attempts: next };
      }
    } else if (entry.verdict === 'PASS') {
      streakByKey.set(key, 0);
      if (lastTrigger && lastTrigger.key === key) lastTrigger = null;
    }
  }

  if (lastTrigger) {
    return {
      blocked: true,
      code: 'E03',
      action_required: 'attack-the-premise',
      gate: lastTrigger.gate,
      premise: lastTrigger.premise,
      failed_attempts: lastTrigger.failed_attempts,
      message: `Blocked after ${lastTrigger.failed_attempts} failed attempts sharing premise "${lastTrigger.premise}" at gate "${lastTrigger.gate}"; run a discriminating premise test before another patch.`,
    };
  }

  return { blocked: false, code: null, action_required: null };
}

function loadGitDiff(repoDir, diffBase) {
  if (!diffBase || typeof diffBase !== 'string' || !diffBase.trim()) {
    return { ok: false, diff: '', error: 'Explicit --diff-base must be a non-empty git ref' };
  }
  if (!repoDir) {
    return { ok: false, diff: '', error: `Cannot run git diff ${diffBase}: missing repository directory` };
  }
  try {
    const diff = execFileSync('git', ['-C', path.resolve(repoDir), 'diff', diffBase.trim()], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    return { ok: true, diff, error: null };
  } catch (err) {
    const detail = (err.stderr ? String(err.stderr).trim() : '') || err.message || 'git diff failed';
    return { ok: false, diff: '', error: `git diff ${diffBase.trim()} failed: ${detail}` };
  }
}

export function evaluateGate({
  contract,
  receipt,
  repoDir = null,
  headSha = null,
  verifierPath = null,
  verifierRevision = null,
  diffText = null,
  diffBase = null,
  history = null,
  baseDir = process.cwd(),
  gateChangeApprovedBy = null,
} = {}) {
  const violations = [];

  if (!contract || typeof contract !== 'object') {
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: null,
      violations: [{ code: 'CONTRACT_MISSING', message: 'Missing or invalid contract object' }],
    };
  }

  for (const reqKey of ['id', 'revision', 'intent', 'goal', 'acceptance', 'endpoint']) {
    if (contract[reqKey] === undefined || contract[reqKey] === null || contract[reqKey] === '') {
      violations.push({ code: 'CONTRACT_INVALID', field: reqKey, message: `Contract missing required field: ${reqKey}` });
    }
  }
  if (violations.length > 0) {
    return { verdict: 'FAIL', exitCode: 1, action_required: null, violations };
  }

  // 1. Validate 14-field receipt & artifact existence (E31)
  const receiptCheck = validateReceipt(receipt, { baseDir });
  if (!receiptCheck.valid) {
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: null,
      violations: receiptCheck.errors,
    };
  }

  // 2. Non-PASS verdicts (E31: INCONCLUSIVE / BLOCKED -> exit 2, FAIL -> exit 1)
  if (receipt.verdict === 'INCONCLUSIVE' || receipt.verdict === 'BLOCKED') {
    return {
      verdict: receipt.verdict,
      exitCode: 2,
      action_required: 'resolve-verification-blocker',
      violations: [
        {
          code: 'E31_NON_PASS_VERDICT',
          message: `Gate cannot pass on ${receipt.verdict} receipt; INCONCLUSIVE and BLOCKED are never PASS.`,
        },
      ],
    };
  }

  if (receipt.verdict === 'FAIL') {
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'repair-and-reverify',
      violations: [{ code: 'RECEIPT_FAIL', message: `Evidence receipt verdict is FAIL (${receipt.observed})` }],
    };
  }

  // 3. Freshness & contract identity check (E07)
  const freshness = checkFreshness({
    receipt,
    contract,
    repoDir,
    headSha,
    verifierPath,
    verifierRevision,
  });
  if (!freshness.fresh) {
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'rerun-verification-on-current-head',
      violations: freshness.mismatches.map((m) => ({ code: 'E07_STALE_EVIDENCE', ...m })),
    };
  }

  // 4. Independent verifier / owner self-approval guard (E05)
  const contractOwner = resolveContractOwner(contract);
  const receiptActor = typeof receipt.actor === 'string' ? receipt.actor.trim() : '';
  const independentRequired =
    typeof contract.verification === 'object' && contract.verification?.independent_required === true;
  if (independentRequired && contractOwner && receiptActor === contractOwner) {
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'independent-verification-required',
      violations: [
        {
          code: 'E05_SELF_APPROVAL',
          message: `Owner "${contractOwner}" cannot self-approve gate requiring independent verification`,
        },
      ],
    };
  }

  // 5. Test/gate-weakening detection in diff (E05)
  let resolvedDiff = '';
  if (diffText !== null && diffText !== undefined) {
    resolvedDiff = diffText;
  } else if (diffBase !== null && diffBase !== undefined) {
    const diffRes = loadGitDiff(repoDir || baseDir, diffBase);
    if (!diffRes.ok) {
      return {
        verdict: 'FAIL',
        exitCode: 1,
        action_required: 'provide-valid-diff-base',
        violations: [
          {
            code: 'GIT_DIFF_FAILED',
            diff_base: diffBase,
            message: diffRes.error,
          },
        ],
      };
    }
    resolvedDiff = diffRes.diff;
  }
  const weakening = detectTestWeakening(resolvedDiff);
  if (weakening.weakened) {
    const allowGateChange =
      typeof contract.authority === 'object' && contract.authority?.allow_gate_change === true;
    const rawApprover = gateChangeApprovedBy || receipt.gate_change_approved_by || null;
    const approver = typeof rawApprover === 'string' ? rawApprover.trim() : '';
    const hasIndependentApproval =
      allowGateChange &&
      approver.length > 0 &&
      (!contractOwner || approver !== contractOwner) &&
      approver !== receiptActor;

    if (!hasIndependentApproval) {
      return {
        verdict: 'FAIL',
        exitCode: 1,
        action_required: 'revert-test-weakening-or-get-authorized-review',
        violations: weakening.findings.map((f) => ({ code: 'E05_TEST_WEAKENING', ...f })),
      };
    }
  }

  // 6. Two-failed-fixes-same-premise guard (E03)
  if (history) {
    const premiseCheck = checkPremiseLoop(history);
    if (premiseCheck.blocked) {
      return {
        verdict: 'BLOCKED',
        exitCode: 2,
        action_required: premiseCheck.action_required,
        violations: [
          {
            code: 'E03_SAME_PREMISE_LOOP',
            gate: premiseCheck.gate,
            premise: premiseCheck.premise,
            failed_attempts: premiseCheck.failed_attempts,
            message: premiseCheck.message,
          },
        ],
      };
    }
  }

  return {
    verdict: 'PASS',
    exitCode: 0,
    action_required: null,
    contract_id: contract.id,
    contract_revision: contract.revision,
    artifact_identity: receipt.artifact.identity,
    freshness,
    violations: [],
  };
}
