import fs from 'node:fs';
import path from 'node:path';
import { isMergeAuthorized } from './authority.mjs';
import { findContractRepoRoot } from './contract-root.mjs';
import { resolveGitWorktreeRoot } from './diff-core.mjs';
import { checkFreshness, resolveGitHead, validateReceipt } from './evidence.mjs';
import { guardCliWritePath } from './verifier/out-path.mjs';

const RECEIPT_FILE_RE = /(?:receipt|evidence).*\.json$/i;

function normPathKey(p) {
  if (!p) return '';
  const resolved = path.resolve(p);
  let canon = resolved;
  try {
    canon = fs.realpathSync.native(resolved);
  } catch {
  }
  return process.platform === 'win32' ? canon.toLowerCase() : canon;
}

function resolveTargetRoot(startDir, contractRoot) {
  const wtRoot = resolveGitWorktreeRoot(startDir);
  if (!contractRoot) return wtRoot || startDir;
  if (!wtRoot || normPathKey(wtRoot) === normPathKey(contractRoot)) return contractRoot;
  let inherited = null;
  try {
    inherited = findContractRepoRoot(wtRoot);
  } catch {
  }
  return inherited && normPathKey(inherited) === normPathKey(contractRoot) ? wtRoot : contractRoot;
}

function readJsonState(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { exists: false, data: null, error: null };
  }
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { exists: true, data: null, error: 'JSON root must be an object' };
    }
    return { exists: true, data, error: null };
  } catch (err) {
    return { exists: true, data: null, error: err?.message || String(err) };
  }
}

function readJsonIfExists(filePath) {
  return readJsonState(filePath).data;
}

function discoverLatestReceipt(spDir) {
  const candidates = [];
  let seq = 0;
  const addCandidate = (filePath) => {
    try {
      const st = fs.statSync(filePath, { bigint: true });
      if (st.isFile()) {
        candidates.push({ filePath: path.resolve(filePath), mtimeNs: st.mtimeNs, seq: ++seq });
      }
    } catch {
    }
  };

  const isReceiptFile = (entry) => entry.isFile() && RECEIPT_FILE_RE.test(entry.name) && !/\.schema\.json$/i.test(entry.name);
  try {
    for (const entry of fs.readdirSync(spDir, { withFileTypes: true })) {
      if (isReceiptFile(entry)) addCandidate(path.join(spDir, entry.name));
    }
  } catch {
  }

  const runsDir = path.join(spDir, 'runs');
  if (fs.existsSync(runsDir)) {
    const walk = (dir, depth = 0) => {
      if (depth > 4) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (isReceiptFile(entry)) {
          addCandidate(full);
        }
      }
    };
    try {
      walk(runsDir);
    } catch {
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => (b.mtimeNs > a.mtimeNs ? 1 : b.mtimeNs < a.mtimeNs ? -1 : b.seq - a.seq));
  return candidates[0].filePath;
}

function countWords(text) {
  return String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function trimToMaxWords(lines, maxWords = 95) {
  const out = [];
  let used = 0;
  for (const line of lines) {
    const words = String(line || '').trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;
    if (used + words.length <= maxWords) {
      out.push(words.join(' '));
      used += words.length;
    } else {
      const remaining = Math.max(0, maxWords - used);
      if (remaining >= 3) {
        out.push(`${words.slice(0, remaining - 1).join(' ')} ...`);
        used += remaining;
      }
      break;
    }
  }
  return { text: out.join('\n'), wordCount: countWords(out.join('\n')) };
}

export function generateKetchupBrief({
  repoDir = null,
  contractPath = null,
  checkpointPath = null,
  graphPath = null,
  receiptPath = null,
  outPath = null,
  dryRun = false,
} = {}) {
  const startDir = path.resolve(repoDir || process.cwd());
  if (!fs.existsSync(startDir) || !fs.statSync(startDir).isDirectory()) {
    return {
      ok: false,
      exitCode: 2,
      error: `Repository directory does not exist: ${repoDir || startDir}`,
    };
  }
  let contractRoot = null;
  try {
    contractRoot = findContractRepoRoot(startDir);
  } catch {
  }
  const targetRoot = resolveTargetRoot(startDir, contractRoot);
  const targetSpDir = path.join(targetRoot, '.stackpowers');
  const hasSeparateContractRoot = Boolean(contractRoot && normPathKey(contractRoot) !== normPathKey(targetRoot));
  const contractSpDir = hasSeparateContractRoot ? path.join(contractRoot, '.stackpowers') : targetSpDir;

  const resolveStatePath = (explicitPath, ...relParts) => {
    if (explicitPath) {
      const fromTarget = path.resolve(targetRoot, explicitPath);
      if (fs.existsSync(fromTarget) || !hasSeparateContractRoot) return { filePath: fromTarget, root: targetRoot };
      const fromContract = path.resolve(contractRoot, explicitPath);
      return fs.existsSync(fromContract)
        ? { filePath: fromContract, root: contractRoot }
        : { filePath: fromTarget, root: targetRoot };
    }
    const fromTarget = path.join(targetSpDir, ...relParts);
    if (fs.existsSync(fromTarget) || !hasSeparateContractRoot) return { filePath: fromTarget, root: targetRoot };
    const fromContract = path.join(contractSpDir, ...relParts);
    return fs.existsSync(fromContract)
      ? { filePath: fromContract, root: contractRoot }
      : { filePath: fromTarget, root: targetRoot };
  };

  const resolvedContractPath = resolveStatePath(contractPath, 'contract.json').filePath;
  const resolvedCheckpointPath = resolveStatePath(checkpointPath, 'checkpoint.json').filePath;
  const resolvedGraphPath = resolveStatePath(graphPath, 'task-graph.json').filePath;
  const decisionsHit = resolveStatePath(null, 'runs', 'decisions.tsv');
  const decisionsTsvPath = decisionsHit.filePath;

  let resolvedReceiptPath = null;
  let receiptRoot = targetRoot;
  if (receiptPath) {
    const receiptHit = resolveStatePath(receiptPath, 'receipt.json');
    resolvedReceiptPath = receiptHit.filePath;
    receiptRoot = receiptHit.root;
  } else {
    const targetReceipt = discoverLatestReceipt(targetSpDir);
    if (targetReceipt) {
      resolvedReceiptPath = targetReceipt;
      receiptRoot = targetRoot;
    } else if (hasSeparateContractRoot) {
      const fallbackReceipt = discoverLatestReceipt(contractSpDir);
      if (fallbackReceipt) {
        resolvedReceiptPath = fallbackReceipt;
        receiptRoot = contractRoot;
      }
    }
  }

  const contractState = readJsonState(resolvedContractPath);
  const contract = contractState.data;
  const headSha = resolveGitHead(targetRoot);
  if (contractState.error) {
    const relContract = path.relative(targetRoot, resolvedContractPath).replace(/\\/g, '/');
    const diagnostic = `Corrupt or unreadable contract JSON (${relContract}): ${contractState.error}`;
    return {
      ok: false,
      exitCode: 2,
      verdict: 'INVALID',
      head_sha: headSha,
      contract_path: relContract,
      contract_error: diagnostic,
      error: diagnostic,
    };
  }
  const checkpoint = readJsonIfExists(resolvedCheckpointPath);
  const graph = readJsonIfExists(resolvedGraphPath);
  const receiptFileExists = Boolean(resolvedReceiptPath && fs.existsSync(resolvedReceiptPath));
  const receipt = receiptFileExists ? readJsonIfExists(resolvedReceiptPath) : null;

  // Validate receipt schema/artifacts and check freshness against current repo & contract (E07)
  let effectiveVerdict = 'UNVERIFIED';
  let receiptValid = null;
  let receiptFresh = null;
  const receiptIssues = [];

  if (receiptFileExists && (!receipt || typeof receipt !== 'object')) {
    effectiveVerdict = 'INVALID';
    receiptValid = false;
    receiptFresh = false;
    receiptIssues.push('Receipt file is malformed JSON');
  } else if (receipt) {
    const validation = validateReceipt(receipt, { baseDir: receiptRoot });
    const freshness = checkFreshness({
      receipt,
      contract,
      repoDir: targetRoot,
      headSha,
    });
    receiptValid = validation.valid;
    receiptFresh = freshness.fresh;
    if (!validation.valid) {
      effectiveVerdict = 'INVALID';
      for (const err of validation.errors) {
        receiptIssues.push(`${err.code}: ${err.message}`);
      }
    } else if (!freshness.fresh) {
      effectiveVerdict = 'STALE';
      for (const m of freshness.mismatches) {
        receiptIssues.push(`E07(${m.field}): ${m.message}`);
      }
    } else {
      effectiveVerdict = receipt.verdict || 'UNVERIFIED';
    }
  }

  const evidencePaths = [];
  if (receipt) {
    evidencePaths.push(path.relative(receiptRoot, resolvedReceiptPath).replace(/\\/g, '/'));
    if (Array.isArray(receipt.artifacts)) {
      for (const art of receipt.artifacts.slice(0, 3)) {
        if (typeof art === 'string' && art.trim()) evidencePaths.push(art.trim());
      }
    }
  }
  if (fs.existsSync(decisionsTsvPath)) {
    evidencePaths.push(path.relative(decisionsHit.root, decisionsTsvPath).replace(/\\/g, '/'));
  }

  const oneWayDoors = [];
  if (graph && Array.isArray(graph.nodes)) {
    if (graph.hold?.active) {
      oneWayDoors.push(`Andon HOLD active: ${graph.hold.reason || 'release required'}`);
    }
    for (const n of graph.nodes) {
      if (n?.state === 'NEEDS_DECISION') {
        oneWayDoors.push(`Task ${n.id}: ${n.waiting_reason || n.title || 'awaiting architectural decision'}`);
      } else if (n?.state === 'MERGE_READY' && !isMergeAuthorized(contract)) {
        oneWayDoors.push(`Task ${n.id}: MERGE_READY awaiting human merge approval (E13)`);
      }
    }
  }
  if (Array.isArray(checkpoint?.open_blockers?.blockers)) {
    for (const b of checkpoint.open_blockers.blockers.slice(0, 3)) {
      if (typeof b === 'string' && b.trim()) oneWayDoors.push(b.trim());
    }
  }
  if (contract && !isMergeAuthorized(contract) && effectiveVerdict === 'PASS') {
    if (!oneWayDoors.some((d) => /merge approval/i.test(d))) {
      oneWayDoors.push(`Contract ${contract.id}: verified PASS, awaiting human merge sign-off`);
    }
  }

  const goalSummary = String(contract?.goal || checkpoint?.goal_intent?.goal || checkpoint?.goal || 'No active contract').slice(0, 90);
  const headLabel = headSha ? headSha.slice(0, 8) : 'no-git';
  let statusLine = `Status: HEAD=${headLabel} verdict=${effectiveVerdict}`;
  if (graph && Array.isArray(graph.nodes)) {
    const done = graph.nodes.filter((n) => ['ACCEPTED', 'MERGE_READY', 'MERGED'].includes(n?.state)).length;
    const blocked = graph.nodes.filter((n) => ['BLOCKED', 'NEEDS_DECISION', 'NEEDS_FIX'].includes(n?.state)).length;
    statusLine += ` DAG=${done}/${graph.nodes.length}accepted(${blocked}blocked)${graph.hold?.active ? '[HELD]' : ''}`;
  }

  const rawLines = [
    `Goal: ${goalSummary}`,
    statusLine,
    `Evidence: ${evidencePaths.length > 0 ? evidencePaths.slice(0, 3).join(', ') : 'none'}`,
    `One-Way Doors: ${oneWayDoors.length > 0 ? oneWayDoors.slice(0, 2).join(' | ') : 'none pending'}`,
  ];

  const { text: brief, wordCount } = trimToMaxWords(rawLines, 95);

  let savedFile = null;
  if (outPath) {
    const absOut = path.resolve(outPath);
    if (!dryRun) {
      const outGuard = guardCliWritePath(absOut, {
        repoDir: targetRoot,
        contractPath: resolvedContractPath,
        toolName: 'sp ketchup',
      });
      if (!outGuard.ok) return outGuard;
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, `${brief}\n`, 'utf8');
      savedFile = absOut;
    }
  }

  return {
    ok: true,
    exitCode: 0,
    ...(dryRun && outPath ? { dry_run: true, would_write: path.resolve(outPath) } : {}),
    ...(savedFile ? { out_file: savedFile } : {}),
    head_sha: headSha,
    verdict: effectiveVerdict,
    receipt_path: receiptFileExists ? path.relative(receiptRoot, resolvedReceiptPath).replace(/\\/g, '/') : null,
    receipt_valid: receiptValid,
    receipt_fresh: receiptFresh,
    receipt_issues: receiptIssues,
    word_count: wordCount,
    max_words: 100,
    hold_active: Boolean(graph?.hold?.active),
    evidence_paths: evidencePaths,
    one_way_doors: oneWayDoors,
    brief,
  };
}
