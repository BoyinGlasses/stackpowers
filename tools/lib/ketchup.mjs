import fs from 'node:fs';
import path from 'node:path';
import { isMergeAuthorized } from './authority.mjs';
import { resolveGitHead } from './evidence.mjs';

function readJsonIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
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
  const absRepo = path.resolve(repoDir || process.cwd());
  if (!fs.existsSync(absRepo) || !fs.statSync(absRepo).isDirectory()) {
    return {
      ok: false,
      exitCode: 2,
      error: `Repository directory does not exist: ${repoDir || absRepo}`,
    };
  }

  const spDir = path.join(absRepo, '.stackpowers');
  const resolvedContractPath = contractPath ? path.resolve(absRepo, contractPath) : path.join(spDir, 'contract.json');
  const resolvedCheckpointPath = checkpointPath ? path.resolve(absRepo, checkpointPath) : path.join(spDir, 'checkpoint.json');
  const resolvedGraphPath = graphPath ? path.resolve(absRepo, graphPath) : path.join(spDir, 'task-graph.json');
  const resolvedReceiptPath = receiptPath ? path.resolve(absRepo, receiptPath) : path.join(spDir, 'receipt.json');
  const decisionsTsvPath = path.join(spDir, 'runs', 'decisions.tsv');

  const contract = readJsonIfExists(resolvedContractPath);
  const checkpoint = readJsonIfExists(resolvedCheckpointPath);
  const graph = readJsonIfExists(resolvedGraphPath);
  const receipt = readJsonIfExists(resolvedReceiptPath);
  const headSha = resolveGitHead(absRepo);

  const evidencePaths = [];
  if (receipt) {
    evidencePaths.push(path.relative(absRepo, resolvedReceiptPath).replace(/\\/g, '/'));
    if (Array.isArray(receipt.artifacts)) {
      for (const art of receipt.artifacts.slice(0, 3)) {
        if (typeof art === 'string' && art.trim()) evidencePaths.push(art.trim());
      }
    }
  }
  if (fs.existsSync(decisionsTsvPath)) {
    evidencePaths.push(path.relative(absRepo, decisionsTsvPath).replace(/\\/g, '/'));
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
  if (contract && !isMergeAuthorized(contract) && receipt?.verdict === 'PASS') {
    if (!oneWayDoors.some((d) => /merge approval/i.test(d))) {
      oneWayDoors.push(`Contract ${contract.id}: verified PASS, awaiting human merge sign-off`);
    }
  }

  const goalSummary = String(contract?.goal || checkpoint?.goal_intent?.goal || checkpoint?.goal || 'No active contract').slice(0, 90);
  const headLabel = headSha ? headSha.slice(0, 8) : 'no-git';
  let statusLine = `Status: HEAD=${headLabel} verdict=${receipt?.verdict || 'UNVERIFIED'}`;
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
    word_count: wordCount,
    max_words: 100,
    hold_active: Boolean(graph?.hold?.active),
    evidence_paths: evidencePaths,
    one_way_doors: oneWayDoors,
    brief,
  };
}
