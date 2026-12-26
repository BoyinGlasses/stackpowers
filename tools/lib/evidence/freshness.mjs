import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { matchesReceiptIntent } from '../contract-identity.mjs';
import { resolveGitWorktreeRoot } from '../diff-core.mjs';
import {
  computeBufferSha256,
  computeGitBlobSha256,
  isContainedPath,
  isNonEmptyString,
  probeRepoCleanliness,
  resolveGitHead,
  resolveGitTreeSha,
  safeRealPath,
  sameResolvedPath,
} from './git-digest.mjs';
import { resolveContractOwners } from './receipt.mjs';

function verifierMismatches({ receipt, contract, repoDir, verifierPath, verifierRevision, verifierRef = null }) {
  const issues = [];
  const actual = receipt?.verifier?.revision;
  const checkRevision = (expected) => {
    if (actual !== expected) {
      issues.push({
        field: 'verifier.revision', expected, actual,
        message: `Receipt verifier.revision (${actual}) != current verifier revision (${expected})`,
      });
    }
  };
  // Explicit inputs are additional constraints, never substitutes for a declared driver.
  if (verifierRevision) checkRevision(verifierRevision);
  const driver = contract?.verification?.driver;
  const declared = isNonEmptyString(driver) ? driver.trim() : null;
  const base = repoDir || process.cwd();
  const explicit = isNonEmptyString(verifierPath) ? path.resolve(base, verifierPath) : null;
  const scriptCommand = /^(node|python3?|py|go run|go|sh|pwsh)\s+((?!-)\S+)(?:\s+(.+))?$/;
  const isPolyglotGoTest = Boolean(declared && /^go\s+test(?:\s|$)/.test(declared));
  const invocation = isPolyglotGoTest ? null : scriptCommand.exec(declared || '');
  const nodeTestArgsRaw = /^node\s+--test\s+(.+)$/s.exec(declared || '')?.[1] || null;
  const isSingleNodeTestFile = (arg) => {
    if (!arg || !/^(?!-)[\w./\\:-]+$/.test(arg) || /[\\/]$/.test(arg)) return false;
    if (/\.[cm]?js$/i.test(arg)) return true;
    try {
      return fs.statSync(path.resolve(base, arg)).isFile();
    } catch {
      return false;
    }
  };
  const testFile = nodeTestArgsRaw && isSingleNodeTestFile(nodeTestArgsRaw) ? nodeTestArgsRaw : null;
  const isNodeTestSuite = Boolean(nodeTestArgsRaw && !testFile);
  if (isNodeTestSuite) {
    const declaredTokens = declared.split(/\s+/);
    const expectedSpecDigest = `sha256:${crypto
      .createHash('sha256')
      .update(JSON.stringify({ command: 'node', args: declaredTokens.slice(1) }))
      .digest('hex')}`;
    if (receipt?.verifier?.id !== 'verify-spec:node' || actual !== expectedSpecDigest) {
      issues.push({
        field: 'verifier.command',
        expected: driver,
        actual: receipt?.command,
        message: 'Cannot bind one verifier revision to an ambiguous test selection',
      });
      return issues;
    }
  }
  const isBarePolyglotCommand =
    Boolean(declared && /^(?:pytest|vitest|jest|deno)$/.test(declared)) && !fs.existsSync(path.resolve(base, declared));
  const file =
    testFile ||
    invocation?.[2] ||
    (declared && !isBarePolyglotCommand && (!/\s/.test(declared) || path.isAbsolute(declared)) ? declared : null);
  // The digest authenticates the script, not the runtime or its arguments.
  // Normalize only a leading ./ (and Windows path separators) on the script; an empty argument list is binding.
  const normScriptToken = (tok) =>
    (process.platform === 'win32' ? String(tok).replace(/\\/g, '/') : String(tok)).replace(/^\.\//, '');
  const canonicalScriptRuntime = (rt) => {
    if (rt === 'python' || rt === 'python3' || rt === 'py') return 'python';
    if (rt === 'go' || rt === 'go run') return 'go';
    return rt;
  };
  const observed = scriptCommand.exec(receipt?.command || '');
  const observedTestFile = /^node\s+--test\s+(.+)$/s.exec(receipt?.command || '')?.[1];
  const matchesCommand = invocation
    ? Boolean(
        observed &&
        canonicalScriptRuntime(invocation[1]) === canonicalScriptRuntime(observed[1]) &&
        normScriptToken(invocation[2]) === normScriptToken(observed[2]) &&
        invocation[3] === observed[3],
      )
    : testFile
      ? Boolean(observedTestFile && normScriptToken(testFile) === normScriptToken(observedTestFile))
      : Boolean(declared && declared === receipt?.command);
  if (driver != null && (!file || testFile || invocation) && !matchesCommand) {
    issues.push({ field: 'verifier.command', expected: driver, actual: receipt?.command, message: 'Declared verification command does not match the receipt' });
  }
  const recorded = receipt?.verifier?.path;
  const relative = repoDir && isNonEmptyString(recorded) ? path.resolve(base, recorded) : null;
  const source = file ? path.resolve(base, file) : explicit || relative;
  if (!source) return issues;
  if (file && !invocation && !testFile && !isNonEmptyString(recorded)) {
    // Pre-path receipts name the driver in the command. A matching digest alone
    // cannot distinguish byte-identical files selected for different tasks.
    const script = observed?.[2] || /^(?:node\s+--test\s+|(?:go|exec)\s+)?((?!-)\S+)$/.exec(receipt?.command || '')?.[1];
    let invoked = script && path.resolve(base, script);
    if (invoked && !sameResolvedPath(source, invoked) && isContainedPath(safeRealPath(invoked), safeRealPath(base)) && !fs.existsSync(invoked)) {
      // Nested projects may have recorded the invocation from their Git root.
      const root = resolveGitWorktreeRoot(base);
      if (root) invoked = path.resolve(root, script);
    }
    if (!invoked || !sameResolvedPath(source, invoked)) {
      issues.push({ field: 'verifier.path', expected: file, actual: script || null, message: 'Receipt command does not identify the declared verifier file' });
      return issues;
    }
  }
  if ((explicit && !sameResolvedPath(source, explicit)) ||
      (relative && !sameResolvedPath(source, relative))) {
    issues.push({ field: 'verifier.path', expected: file, actual: recorded || verifierPath, message: 'Verifier path differs from the expected driver' });
    return issues;
  }
  let digest = null;
  if (isNonEmptyString(verifierRef) && !explicit) {
    digest = computeGitBlobSha256({ base, source, verifierRef, expectedDigest: actual });
  } else {
    try {
      // Automatic checks only inspect the candidate tree; external files need an explicit path.
      if ((explicit || isContainedPath(fs.realpathSync.native(source), fs.realpathSync.native(base))) && fs.statSync(source).isFile()) {
        const buf = fs.readFileSync(source);
        digest = computeBufferSha256(buf);
        if (actual && digest !== actual && process.platform === 'win32' && !buf.includes(0)) {
          const text = buf.toString('utf8');
          const lfDigest = computeBufferSha256(Buffer.from(text.replace(/\r\n/g, '\n'), 'utf8'));
          const crlfDigest = computeBufferSha256(Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf8'));
          if (lfDigest === actual || crlfDigest === actual) digest = actual;
        }
      }
    } catch {
      // An unreadable or missing driver cannot validate a prior result.
    }
  }
  if (digest) checkRevision(digest);
  else issues.push({ field: 'verifier.path', expected: file || verifierPath, actual: null, message: 'Current verifier file is missing or unreadable' });
  return issues;
}

export function checkFreshness({
  receipt,
  contract = null,
  repoDir = null,
  headSha = null,
  verifierBaseDir = null,
  verifierPath = null,
  verifierRevision = null,
  verifierRef = null,
  owner = null,
  ownerHistory = [],
} = {}) {
  const mismatches = [];

  if (contract) {
    if (receipt?.contract_id !== contract.id) {
      mismatches.push({
        field: 'contract_id',
        expected: contract.id,
        actual: receipt?.contract_id ?? null,
        message: `Receipt contract_id (${receipt?.contract_id}) != contract.id (${contract.id})`,
      });
    }
    if (receipt?.contract_revision !== contract.revision) {
      mismatches.push({
        field: 'contract_revision',
        expected: contract.revision,
        actual: receipt?.contract_revision ?? null,
        message: `Receipt contract_revision (${receipt?.contract_revision}) != contract.revision (${contract.revision})`,
      });
    }
    if (!matchesReceiptIntent(receipt, contract)) {
      mismatches.push({
        field: 'contract_intent_digest',
        expected: contract?.intent_digest ?? null,
        actual: receipt?.contract_intent_digest ?? null,
        message: 'Receipt and contract must bind the same current intent.',
      });
    }
  }

  const gitState = repoDir ? probeRepoCleanliness(repoDir) : null;
  const currentHead = headSha || gitState?.head || resolveGitHead(repoDir);
  const isDirtyRepo = Boolean(gitState?.isGitRepo && gitState.dirty);
  const artifactKind = receipt?.artifact?.kind || 'git-commit';
  const artifactIdentity = receipt?.artifact?.identity ?? null;
  let treeEquivalence = false;

  if (!isNonEmptyString(currentHead)) {
    if (artifactKind === 'git-commit' || (artifactKind === 'working-tree' && artifactIdentity?.startsWith?.('working-tree@'))) {
      // Missing context is not a known docs-only change eligible for E24.
      mismatches.push({
        field: 'artifact.head',
        expected: 'resolved candidate HEAD',
        actual: null,
        message: 'Commit-bound proof requires a repository HEAD or an explicit candidate SHA',
      });
    }
    if (isDirtyRepo && artifactKind !== 'working-tree') {
      mismatches.push({
        field: 'artifact.working_tree',
        expected: 'clean',
        actual: `dirty (${gitState.dirtyFiles.length} uncommitted change(s))`,
        dirty_files: gitState.dirtyFiles,
        message: `Uncommitted working-tree changes (${gitState.dirtyFiles.length} file(s)) invalidate ${artifactKind} receipt (${artifactIdentity})`,
      });
    }
  } else {
    if (artifactKind === 'working-tree') {
      const prefix = 'working-tree@';
      if (typeof artifactIdentity === 'string' && artifactIdentity.startsWith(prefix)) {
        const baseSha = artifactIdentity.slice(prefix.length);
        if (baseSha !== currentHead) {
          mismatches.push({
            field: 'artifact.identity',
            expected: currentHead,
            actual: artifactIdentity,
            message: `Working-tree receipt base SHA (${baseSha}) is stale vs HEAD (${currentHead})`,
          });
        }
      }
      if (isDirtyRepo) {
        mismatches.push({
          field: 'artifact.working_tree',
          expected: 'clean',
          actual: `dirty (${gitState.dirtyFiles.length} uncommitted change(s))`,
          dirty_files: gitState.dirtyFiles,
          message: `Working-tree receipt (${artifactIdentity}) cannot satisfy commit-bound freshness while repository has uncommitted changes`,
        });
      } else {
        mismatches.push({
          field: 'artifact.kind',
          expected: 'git-commit',
          actual: 'working-tree',
          message: `Working-tree receipt (${artifactIdentity}) is not commit-bound to HEAD (${currentHead}); re-verify on a clean commit to emit a git-commit receipt`,
        });
      }
    } else {
      if (artifactIdentity !== currentHead) {
        const receiptTreeSha = receipt?.artifact?.tree_sha;
        const treeEqEnabled = contract?.verification?.tree_equivalence === true;
        const canCheckTree =
          treeEqEnabled &&
          artifactKind === 'git-commit' &&
          !isDirtyRepo &&
          Boolean(repoDir) &&
          typeof receiptTreeSha === 'string' &&
          /^[0-9a-f]{40,64}$/i.test(receiptTreeSha);
        const currentTreeSha = canCheckTree ? resolveGitTreeSha(repoDir, currentHead) : null;
        if (currentTreeSha && receiptTreeSha.toLowerCase() === currentTreeSha.toLowerCase()) {
          treeEquivalence = true;
        } else {
          mismatches.push({
            field: 'artifact.identity',
            expected: currentHead,
            actual: artifactIdentity,
            message: `Receipt artifact.identity (${artifactIdentity}) is stale vs HEAD (${currentHead})`,
          });
        }
      }
      if (isDirtyRepo) {
        mismatches.push({
          field: 'artifact.working_tree',
          expected: 'clean',
          actual: `dirty (${gitState.dirtyFiles.length} uncommitted change(s))`,
          dirty_files: gitState.dirtyFiles,
          message: `Uncommitted working-tree changes (${gitState.dirtyFiles.length} file(s)) invalidate ${artifactKind} receipt (${artifactIdentity})`,
        });
      }
    }
  }

  // Prefer an explicit verifier base (e.g. worker worktree or detached --base-dir) before repoDir.
  mismatches.push(...verifierMismatches({
    receipt, contract, repoDir: verifierBaseDir || repoDir, verifierPath, verifierRevision, verifierRef,
  }));

  if (mismatches.length === 0) {
    return { fresh: true, justified: false, ...(treeEquivalence ? { tree_equivalence: true } : {}), mismatches: [], code: null };
  }

  // Explicit equivalence justification may ONLY justify artifact.identity mismatch (e.g. docs-only commit per E24);
  // it can NEVER bypass contract_id, contract_revision, verifier.revision, or dirty working-tree mismatches.
  const onlyIdentityMismatch = mismatches.every((m) => m.field === 'artifact.identity');
  const eq = receipt?.equivalence_justification;
  const disallowedApprovers = new Set([
    ...resolveContractOwners(contract),
    ...(isNonEmptyString(owner) ? [owner.trim()] : []),
    ...(Array.isArray(ownerHistory)
      ? ownerHistory.map((o) => (isNonEmptyString(o) ? o.trim() : null)).filter(Boolean)
      : []),
  ]);
  const approvedBy = isNonEmptyString(eq?.approved_by) ? eq.approved_by.trim() : null;
  const actor = isNonEmptyString(receipt?.actor) ? receipt.actor.trim() : null;
  const hasJustification =
    onlyIdentityMismatch &&
    eq &&
    typeof eq === 'object' &&
    isNonEmptyString(eq.reason) &&
    Boolean(approvedBy) &&
    !disallowedApprovers.has(approvedBy) &&
    approvedBy !== actor;

  if (hasJustification) {
    return {
      fresh: true,
      justified: true,
      equivalence_justification: eq,
      mismatches,
      code: null,
    };
  }

  return {
    fresh: false,
    justified: false,
    mismatches,
    code: 'E07',
  };
}
