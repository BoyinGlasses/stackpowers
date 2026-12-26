import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadTaskGraphSafe } from '../../tools/lib/contract-root.mjs';
import { verifyExecutionWitness } from '../../tools/lib/witness.mjs';
import { isCommitAncestor, resolveGitBlobSha, resolveGitCommitSha, resolveReceiptBaseDir } from './worktree-ctx.mjs';

export const DAG_MERGEABLE_STATES = new Set(['ACCEPTED', 'MERGE_READY', 'MERGED']);
export const DAG_REMAINING_WAVE_STATES = new Set(['PENDING', 'READY', 'RUNNING', 'BLOCKED', 'NEEDS_DECISION']);

export function extractDeclaredVerifierRelPath(nodeContract, receipt, baseDir) {
  const rawDriver = typeof nodeContract?.verification?.driver === 'string' ? nodeContract.verification.driver.trim() : '';
  let candidate = null;
  if (rawDriver) {
    const testFile = /^node\s+--test\s+((?!-)[\w./\\:-]+)$/.exec(rawDriver)?.[1];
    const invocation = /^(node|python3?|go run|sh|pwsh)\s+((?!-)\S+)(?:\s+(.+))?$/.exec(rawDriver);
    candidate = testFile || invocation?.[2] || (!/\s/.test(rawDriver) || path.isAbsolute(rawDriver) ? rawDriver : null);
  }
  if (!candidate && typeof receipt?.verifier?.path === 'string' && receipt.verifier.path.trim()) {
    candidate = receipt.verifier.path.trim();
  }
  if (!candidate) return null;
  const resolvedBase = path.resolve(baseDir);
  const resolvedSource = path.resolve(resolvedBase, candidate);
  const rel = path.relative(resolvedBase, resolvedSource);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.replace(/\\/g, '/');
}

export function resolveDagVerifierRef({ repoRoot, wtDir, baseDir, nodeContract, receipt, candidateSha, mergedIntoTrunk = false }) {
  if (wtDir || !candidateSha || typeof candidateSha !== 'string') return null;
  const cleanSha = candidateSha.trim();
  if (!/^[0-9a-f]{7,64}$/i.test(cleanSha)) return null;
  if (mergedIntoTrunk) return cleanSha;
  const effectiveBase = baseDir || repoRoot;
  const relPath = extractDeclaredVerifierRelPath(nodeContract, receipt, effectiveBase);
  if (!relPath) return null;
  let gitRoot = path.resolve(repoRoot);
  try {
    const top = execFileSync('git', ['-C', gitRoot, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      shell: false,
    }).trim();
    if (top) gitRoot = path.resolve(top);
  } catch {
    return null;
  }
  const realGitRoot = (() => {
    try { return fs.realpathSync.native(gitRoot); } catch { return gitRoot; }
  })();
  const realBase = (() => {
    try { return fs.realpathSync.native(path.resolve(effectiveBase)); } catch { return path.resolve(effectiveBase); }
  })();
  const relBase = path.relative(realGitRoot, realBase);
  if (relBase.startsWith('..') || path.isAbsolute(relBase)) return null;
  const relFromGit = relBase ? path.posix.join(relBase.replace(/\\/g, '/'), relPath) : relPath;
  let mergeBase = null;
  try {
    mergeBase = execFileSync('git', ['-C', gitRoot, 'merge-base', 'HEAD', cleanSha], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      shell: false,
    }).trim();
  } catch {
    return cleanSha;
  }
  const blobBranch = resolveGitBlobSha(gitRoot, cleanSha, relFromGit);
  const blobBase = mergeBase ? resolveGitBlobSha(gitRoot, mergeBase, relFromGit) : null;
  // If the branch added, modified, or deleted the verifier relative to merge-base, verify the branch tree directly.
  if (blobBranch !== blobBase) return cleanSha;
  return null;
}

export async function isDagWaveBoundaryStopAllowed(repoRoot, contract) {
  const graph = loadTaskGraphSafe(repoRoot);
  if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) {
    return false;
  }
  if (graph.hold?.active === true) {
    return true;
  }

  const completedNodes = [];
  const remainingNodes = [];
  for (const node of graph.nodes) {
    const st = node?.state;
    if (DAG_MERGEABLE_STATES.has(st)) {
      completedNodes.push(node);
    } else if (DAG_REMAINING_WAVE_STATES.has(st)) {
      remainingNodes.push(node);
    } else {
      return false;
    }
  }

  if (completedNodes.length === 0 || remainingNodes.length === 0) {
    return false;
  }

  const { checkFreshness, probeRepoCleanliness, resolveContractOwners, validateReceipt } = await import(
    '../../tools/lib/evidence.mjs'
  );
  if (probeRepoCleanliness(repoRoot).dirty) {
    return false;
  }

  const trunkRef =
    typeof graph.integration_branch === 'string' && graph.integration_branch.trim()
      ? graph.integration_branch.trim()
      : 'HEAD';

  for (const node of completedNodes) {
    if (Array.isArray(node.invalidated_by) && node.invalidated_by.length > 0) {
      return false;
    }
    const ctx = resolveDagNodeContext(node, repoRoot, contract);
    if (!ctx.receipt || ctx.receipt.verdict !== 'PASS') {
      return false;
    }
    const val = validateReceipt(ctx.receipt, { baseDir: ctx.receiptBaseDir });
    if (!val.valid) {
      return false;
    }
    if (!verifyExecutionWitness(ctx.receipt).valid) {
      return false;
    }
    const receiptSha = typeof ctx.receipt?.artifact?.identity === 'string' ? ctx.receipt.artifact.identity.trim() : '';
    if (!/^[0-9a-f]{7,64}$/i.test(receiptSha)) {
      return false;
    }
    const branch = typeof node.branch === 'string' ? node.branch.trim() : '';
    const branchSha = branch ? resolveGitCommitSha(ctx.wtDir || repoRoot, `refs/heads/${branch}`) : null;
    const matchesBranch = Boolean(branchSha && receiptSha === branchSha);
    const mergedIntoTrunk =
      isCommitAncestor(repoRoot, receiptSha, trunkRef) ||
      (trunkRef !== 'HEAD' && isCommitAncestor(repoRoot, receiptSha, 'HEAD'));
    if (!matchesBranch && !mergedIntoTrunk) {
      return false;
    }
    const nodeOwner = typeof node.owner === 'string' && node.owner.trim() ? node.owner.trim() : null;
    const nodeOwnerHistory = Array.isArray(node.owner_history)
      ? node.owner_history.map((o) => (typeof o === 'string' && o.trim() ? o.trim() : null)).filter(Boolean)
      : [];
    const effectiveHeadSha = matchesBranch ? branchSha : receiptSha;
    const effectiveVerifierBase = ctx.wtDir || ctx.receiptBaseDir || repoRoot;
    const verifierRef = resolveDagVerifierRef({
      repoRoot,
      wtDir: ctx.wtDir,
      baseDir: effectiveVerifierBase,
      nodeContract: ctx.nodeContract,
      receipt: ctx.receipt,
      candidateSha: effectiveHeadSha,
      mergedIntoTrunk,
    });
    const freshness = checkFreshness({
      receipt: ctx.receipt,
      contract: ctx.nodeContract,
      repoDir: ctx.wtDir || repoRoot,
      verifierBaseDir: effectiveVerifierBase,
      verifierRef,
      headSha: effectiveHeadSha,
      owner: nodeOwner,
      ownerHistory: nodeOwnerHistory,
    });
    if (!freshness.fresh) {
      return false;
    }
    const independentRequired =
      typeof ctx.nodeContract?.verification === 'object' &&
      ctx.nodeContract?.verification?.independent_required === true;
    if (independentRequired) {
      const receiptActor = typeof ctx.receipt.actor === 'string' ? ctx.receipt.actor.trim() : '';
      const disallowedOwners = new Set(
        [...resolveContractOwners(ctx.nodeContract), nodeOwner, ...nodeOwnerHistory].filter(Boolean),
      );
      if (!receiptActor || disallowedOwners.has(receiptActor)) {
        return false;
      }
    }
  }

  return true;
}

export function resolveDagNodeContext(node, repoRoot, fallbackContract) {
  let wtDir = null;
  if (typeof node?.worktree === 'string' && node.worktree.trim()) {
    const candidate = path.isAbsolute(node.worktree.trim())
      ? path.resolve(node.worktree.trim())
      : path.resolve(repoRoot, node.worktree.trim());
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        wtDir = candidate;
      }
    } catch {
      wtDir = null;
    }
  }

  let receiptPath = null;
  let receipt = null;
  if (typeof node?.evidence_ref === 'string' && node.evidence_ref.trim()) {
    const evRef = node.evidence_ref.trim();
    const candidates = path.isAbsolute(evRef)
      ? [path.resolve(evRef)]
      : [path.resolve(repoRoot, evRef), ...(wtDir ? [path.resolve(wtDir, evRef)] : [])];
    for (const c of candidates) {
      try {
        if (fs.existsSync(c) && fs.statSync(c).isFile()) {
          receiptPath = c;
          receipt = JSON.parse(fs.readFileSync(c, 'utf8'));
          break;
        }
      } catch {
        receipt = null;
      }
    }
  }

  let receiptBaseDir = resolveReceiptBaseDir(receiptPath, wtDir || repoRoot);
  const firstArt = Array.isArray(receipt?.artifacts) && typeof receipt.artifacts[0] === 'string' ? receipt.artifacts[0].trim() : '';
  if (firstArt && !path.isAbsolute(firstArt)) {
    if (wtDir && !fs.existsSync(path.resolve(receiptBaseDir, firstArt)) && fs.existsSync(path.resolve(wtDir, firstArt))) {
      receiptBaseDir = wtDir;
    } else if (!fs.existsSync(path.resolve(receiptBaseDir, firstArt)) && fs.existsSync(path.resolve(repoRoot, firstArt))) {
      receiptBaseDir = repoRoot;
    }
  }

  let nodeContract = fallbackContract;
  if (typeof node?.contract_ref === 'string' && node.contract_ref.trim()) {
    const cRef = node.contract_ref.trim();
    // Always prioritize control-plane repoRoot over worker wtDir so workers cannot tamper with contract authority.
    const candidates = path.isAbsolute(cRef)
      ? [path.resolve(cRef)]
      : [path.resolve(repoRoot, cRef), ...(wtDir ? [path.resolve(wtDir, cRef)] : [])];
    for (const c of candidates) {
      try {
        if (fs.existsSync(c) && fs.statSync(c).isFile()) {
          const parsed = JSON.parse(fs.readFileSync(c, 'utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            nodeContract = parsed;
            break;
          }
        }
      } catch {
        // keep fallbackContract
      }
    }
  }

  return { wtDir, receiptPath, receipt, receiptBaseDir, nodeContract };
}

export function evaluateDagWaveMerge({ act, repoRoot, controlRoot = repoRoot, contract, evaluateGate }) {
  if (act.source !== 'git' || !Array.isArray(act.refs) || act.refs.length === 0) {
    return { handled: false };
  }
  const localGraph = loadTaskGraphSafe(repoRoot);
  const graphRoot = localGraph ? repoRoot : controlRoot && controlRoot !== repoRoot ? controlRoot : repoRoot;
  const graph = localGraph || (graphRoot !== repoRoot ? loadTaskGraphSafe(graphRoot) : null);
  if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) {
    return { handled: false };
  }
  if (graph.hold?.active === true) {
    return {
      handled: true,
      ok: false,
      reason: `ANDON_HOLD_ACTIVE: Task graph "${graph.graph_id || 'current'}" is frozen under Andon hold ("${graph.hold.reason || 'emergency freeze'}"); release hold before merging.`,
    };
  }

  for (const ref of act.refs) {
    const targetSha = resolveGitCommitSha(repoRoot, ref);
    if (!targetSha) return { handled: false };

    const matchingNodes = [];
    for (const node of graph.nodes) {
      if (!node || typeof node !== 'object') continue;
      const ctx = resolveDagNodeContext(node, graphRoot, contract);
      const branch = typeof node.branch === 'string' ? node.branch.trim() : '';
      const branchNameMatch = branch && (branch === ref || `refs/heads/${branch}` === ref);
      const branchSha = branch ? resolveGitCommitSha(ctx.wtDir || repoRoot, `refs/heads/${branch}`) : null;
      const receiptShaMatch = Boolean(ctx.receipt?.artifact?.identity === targetSha);
      if (branchNameMatch || (branchSha && branchSha === targetSha) || receiptShaMatch) {
        matchingNodes.push({ node, ctx, branchSha });
      }
    }

    if (matchingNodes.length === 0) {
      return { handled: false };
    }

    const eligible = matchingNodes.find(({ node, ctx, branchSha }) => {
      if (!DAG_MERGEABLE_STATES.has(node.state)) return false;
      if (Array.isArray(node.invalidated_by) && node.invalidated_by.length > 0) return false;
      if (branchSha && branchSha !== targetSha) return false;
      return Boolean(ctx.receipt && ctx.receipt?.artifact?.identity === targetSha);
    });

    if (!eligible) {
      const sample = matchingNodes[0].node;
      return {
        handled: true,
        ok: false,
        reason: `DAG wave merge blocked for "${ref}" (task "${sample.id}", state=${sample.state}): requires ACCEPTED/MERGE_READY/MERGED state, no invalidations, and valid node.evidence_ref matching commit ${targetSha.slice(0, 12)}.`,
      };
    }

    const mergeVerifierBase = eligible.ctx.wtDir || eligible.ctx.receiptBaseDir;
    const mergeVerifierRef = resolveDagVerifierRef({
      repoRoot,
      wtDir: eligible.ctx.wtDir,
      baseDir: mergeVerifierBase,
      nodeContract: eligible.ctx.nodeContract,
      receipt: eligible.ctx.receipt,
      candidateSha: targetSha,
      mergedIntoTrunk: isCommitAncestor(repoRoot, targetSha, 'HEAD'),
    });
    const gateRes = evaluateGate({
      contract: eligible.ctx.nodeContract,
      receipt: eligible.ctx.receipt,
      repoDir: repoRoot,
      headSha: targetSha,
      diffBase: `HEAD...${targetSha}`,
      baseDir: eligible.ctx.receiptBaseDir,
      verifierBaseDir: mergeVerifierBase,
      verifierRef: mergeVerifierRef,
      owner: typeof eligible.node.owner === 'string' && eligible.node.owner.trim() ? eligible.node.owner.trim() : null,
      ownerHistory: Array.isArray(eligible.node.owner_history) ? eligible.node.owner_history : [],
    });
    if (gateRes.verdict !== 'PASS') {
      const codes = (gateRes.violations || []).map((v) => v.code).join(', ') || gateRes.verdict;
      return {
        handled: true,
        ok: false,
        reason: `Gate evaluation ${gateRes.verdict} (${codes}) on DAG task "${eligible.node.id}" (${ref} @ ${targetSha.slice(0, 12)}).`,
      };
    }
    const witness = verifyExecutionWitness(eligible.ctx.receipt);
    if (!witness.valid) {
      const code = witness.present ? 'E31_EXECUTION_WITNESS_MISMATCH' : 'E31_MISSING_EXECUTION_WITNESS';
      return {
        handled: true,
        ok: false,
        reason: `${code}: DAG task "${eligible.node.id}" (${ref} @ ${targetSha.slice(0, 12)}) receipt is ${witness.present ? 'tampered or invalid' : 'missing execution_witness'}. Re-run verification via "sp verify run".`,
      };
    }
  }

  return { handled: true, ok: true };
}
