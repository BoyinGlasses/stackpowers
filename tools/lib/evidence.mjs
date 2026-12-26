import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { probeGitState } from './checkpoint.mjs';
import { matchesReceiptIntent } from './contract-identity.mjs';
import { resolveGitWorktreeRoot, unquoteGitPath } from './diff-core.mjs';
import { verifyExecutionWitness } from './witness.mjs';

export const REQUIRED_RECEIPT_FIELDS = [
  'contract_id',
  'contract_revision',
  'artifact',
  'verifier',
  'scenario',
  'properties',
  'environment',
  'command',
  'exit_status',
  'expected',
  'observed',
  'artifacts',
  'verdict',
  'actor',
];

export const VALID_VERDICTS = new Set(['PASS', 'FAIL', 'INCONCLUSIVE', 'BLOCKED']);
export const VALID_ARTIFACT_KINDS = new Set(['git-commit', 'working-tree', 'build', 'pr', 'fixture']);
export const AUTO_LINKED_DEP_DIRS = new Set(['node_modules', '.venv', 'venv']);

export function resolveGitHead(repoDir) {
  if (!repoDir) return null;
  const absRepo = path.resolve(repoDir);
  try {
    const dotGit = path.join(absRepo, '.git');
    if (fs.existsSync(dotGit) && fs.statSync(dotGit).isDirectory()) {
      const headRaw = fs.readFileSync(path.join(dotGit, 'HEAD'), 'utf8').trim();
      if (/^[0-9a-f]{40,64}$/i.test(headRaw)) return headRaw;
      if (headRaw.startsWith('ref:')) {
        const refRel = headRaw.slice(4).trim();
        const refPath = path.join(dotGit, refRel);
        if (fs.existsSync(refPath)) {
          const refSha = fs.readFileSync(refPath, 'utf8').trim();
          if (/^[0-9a-f]{40,64}$/i.test(refSha)) return refSha;
        }
      }
    }
  } catch {
    // fall back to git rev-parse
  }
  try {
    const out = execFileSync('git', ['-C', absRepo, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15000,
    });
    const sha = out.trim();
    return sha || null;
  } catch {
    return null;
  }
}

function parsePorcelainStatusPath(line) {
  const raw = String(line || '');
  let p = raw.slice(3).trim();
  if (!raw.startsWith('?? ')) {
    let inQuote = false;
    for (let i = 0; i < p.length; i++) {
      const ch = p[i];
      if (inQuote) {
        if (ch === '\\') {
          i++;
          continue;
        }
        if (ch === '"') inQuote = false;
        continue;
      }
      if (ch === '"') {
        inQuote = true;
        continue;
      }
      if (p.startsWith(' -> ', i)) {
        p = p.slice(i + 4).trim();
        break;
      }
    }
  }
  return unquoteGitPath(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

function resolveCommonRepoRoot(worktreeDir) {
  if (!worktreeDir) return null;
  try {
    const commonDir = execFileSync(
      'git',
      ['-C', path.resolve(worktreeDir), 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000, shell: false },
    ).trim();
    if (commonDir && path.basename(commonDir).toLowerCase() === '.git') {
      return path.dirname(commonDir);
    }
  } catch {
    // ignore non-git worktree
  }
  return null;
}

export function isAutoLinkedWorktreeDep(worktreeDir, porcelainLine) {
  if (!worktreeDir) return false;
  const raw = String(porcelainLine || '');
  if (!raw.startsWith('?? ')) return false;
  const rel = parsePorcelainStatusPath(raw).replace(/\/+$/, '');
  const topDir = rel.split('/')[0];
  if (!AUTO_LINKED_DEP_DIRS.has(topDir)) return false;

  const absWorktree = path.resolve(worktreeDir);
  const mainRoot = resolveCommonRepoRoot(absWorktree);
  if (!mainRoot) return false;
  try {
    const realWtRoot = fs.realpathSync.native(absWorktree);
    const realMainRoot = fs.realpathSync.native(mainRoot);
    const sameRoot =
      process.platform === 'win32'
        ? realWtRoot.toLowerCase() === realMainRoot.toLowerCase()
        : realWtRoot === realMainRoot;
    if (sameRoot) return false;

    const wtTarget = path.join(absWorktree, topDir);
    const mainTarget = path.join(mainRoot, topDir);
    if (!fs.lstatSync(wtTarget).isSymbolicLink()) return false;
    if (fs.lstatSync(mainTarget).isSymbolicLink()) return false;
    const realWt = fs.realpathSync.native(wtTarget);
    const realMain = fs.realpathSync.native(mainTarget);
    return process.platform === 'win32'
      ? realWt.toLowerCase() === realMain.toLowerCase()
      : realWt === realMain;
  } catch {
    return false;
  }
}

const repoPrefixCache = new Map();

// Porcelain paths are relative to the Git top level; a contract project may live in a subdirectory.
function resolveRepoPrefix(repoDir) {
  if (!repoDir) return '';
  const key = path.resolve(repoDir);
  if (repoPrefixCache.has(key)) return repoPrefixCache.get(key);
  let prefix = '';
  try {
    prefix = execFileSync('git', ['-C', key, 'rev-parse', '--show-prefix'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      shell: false,
    }).trim().replace(/\\/g, '/');
  } catch {
    prefix = '';
  }
  if (repoPrefixCache.size > 256) repoPrefixCache.clear();
  repoPrefixCache.set(key, prefix);
  return prefix;
}

export function isIgnorableUntrackedStateLine(porcelainLine, repoDir = null) {
  const raw = String(porcelainLine || '');
  // Tracked modifications are ALWAYS dirty (including inside .stackpowers/); only untracked state artifacts are ignored.
  if (!raw.startsWith('?? ')) return false;
  if (repoDir && isAutoLinkedWorktreeDep(repoDir, raw)) {
    return true;
  }
  const fullRel = parsePorcelainStatusPath(raw);
  if (fullRel.split('/').includes('..')) return false;
  const prefix = resolveRepoPrefix(repoDir);
  if (prefix) {
    const matchesPrefix =
      process.platform === 'win32'
        ? fullRel.toLowerCase().startsWith(prefix.toLowerCase())
        : fullRel.startsWith(prefix);
    if (!matchesPrefix) return false;
  }
  const rel = prefix ? fullRel.slice(prefix.length) : fullRel;
  const lower = rel.toLowerCase();
  // Stackpowers untracked control-plane data/log files under the project's .stackpowers/ (never executable scripts)
  if (lower.startsWith('.stackpowers/') && /\.(?:json|diff|patch|log|txt|md|ya?ml|tsv)$/.test(lower)) {
    return true;
  }
  // swarm-runner writes this one ledger in the integration repo, not the worker.
  if (rel === '.stackpowers/runs/dispatch-ledger.jsonl') return true;
  // trace-ledger appends to per-run trace.jsonl under .stackpowers/runs/<run>/.
  if (/^\.stackpowers\/runs\/[A-Za-z0-9._-]+\/trace\.jsonl$/.test(rel)) return true;
  return false;
}

export function probeRepoCleanliness(repoDir) {
  const git = probeGitState(repoDir);
  if (!git.isGitRepo) {
    return { ...git, dirty: false, dirtyFiles: [] };
  }
  const dirtyFiles = git.dirtyFiles.filter((line) => !isIgnorableUntrackedStateLine(line, repoDir));
  return {
    ...git,
    dirty: dirtyFiles.length > 0,
    dirtyFiles,
  };
}

export function computeBufferSha256(buf) {
  if (!buf) return null;
  return `sha256:${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16)}`;
}

export function computeFileSha256(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const buf = fs.readFileSync(filePath);
  return computeBufferSha256(buf);
}

function safeRealPath(p) {
  if (!p || typeof p !== 'string') return null;
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function sameResolvedPath(a, b) {
  if (!a || !b) return false;
  const ra = safeRealPath(a);
  const rb = safeRealPath(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function computeGitBlobSha256({ base, source, verifierRef, expectedDigest = null }) {
  if (!isNonEmptyString(verifierRef) || !isContainedPath(source, base)) return null;
  const cleanRef = verifierRef.trim();
  if (cleanRef.startsWith('-')) return null;
  const gitRoot = resolveGitWorktreeRoot(base);
  if (!gitRoot) return null;
  const realGitRoot = safeRealPath(gitRoot);
  const realBase = safeRealPath(base);
  const relBaseFromGit = path.relative(realGitRoot, realBase);
  if (relBaseFromGit.startsWith('..') || path.isAbsolute(relBaseFromGit)) return null;
  const relSourceFromBase = path.relative(path.resolve(base), path.resolve(source));
  if (!relSourceFromBase || relSourceFromBase.startsWith('..') || path.isAbsolute(relSourceFromBase)) return null;
  const relFromGit = relBaseFromGit
    ? path.posix.join(relBaseFromGit.replace(/\\/g, '/'), relSourceFromBase.replace(/\\/g, '/'))
    : relSourceFromBase.replace(/\\/g, '/');
  if (!relFromGit || relFromGit.startsWith('..') || relFromGit.startsWith('/')) return null;
  try {
    const lsOut = execFileSync('git', ['-C', gitRoot, 'ls-tree', cleanRef, '--', relFromGit], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      shell: false,
    }).trim();
    if (!/^100(?:644|755) blob [0-9a-f]{40,64}\t/.test(lsOut)) return null;
    const buf = execFileSync('git', ['-C', gitRoot, 'show', `${cleanRef}:${relFromGit}`], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      shell: false,
    });
    const rawDigest = computeBufferSha256(buf);
    if (expectedDigest && rawDigest !== expectedDigest && process.platform === 'win32' && !buf.includes(0)) {
      const crlfBuf = Buffer.from(buf.toString('utf8').replace(/\r?\n/g, '\r\n'), 'utf8');
      if (computeBufferSha256(crlfBuf) === expectedDigest) return expectedDigest;
    }
    return rawDigest;
  } catch {
    return null;
  }
}

export function resolveGitTreeSha(repoDir, ref = 'HEAD') {
  if (!repoDir || typeof ref !== 'string') return null;
  const cleanRef = ref.trim();
  if (!cleanRef || cleanRef.startsWith('-')) return null;
  try {
    const out = execFileSync('git', ['-C', path.resolve(repoDir), 'rev-parse', '--verify', '--quiet', `${cleanRef}^{tree}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15000,
      shell: false,
    });
    const sha = out.trim();
    return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

export function createReceipt({
  contractId,
  contractRevision = 1,
  contractIntentDigest,
  artifactKind = 'git-commit',
  artifactIdentity = null,
  artifactTreeSha = null,
  repoDir = null,
  verifierId,
  verifierRevision = null,
  verifierPath = null,
  scenario,
  properties = [],
  environment = `${process.platform} node ${process.version}`,
  command,
  exitStatus,
  expected,
  observed,
  artifacts = [],
  verdict,
  actor,
  equivalenceJustification = null,
} = {}) {
  const resolvedIdentity = artifactIdentity || resolveGitHead(repoDir) || 'unknown';
  const resolvedTreeSha =
    artifactKind === 'git-commit'
      ? (artifactTreeSha || (repoDir && /^[0-9a-f]{40,64}$/i.test(resolvedIdentity) ? resolveGitTreeSha(repoDir, resolvedIdentity) : null))
      : null;
  const verifierFile = verifierPath ? path.resolve(repoDir || process.cwd(), verifierPath) : null;
  const resolvedVerifierRev =
    verifierRevision || (verifierFile ? computeFileSha256(verifierFile) : null) || '1';

  const realRepo = repoDir ? safeRealPath(repoDir) : null;
  const realVerifier = verifierFile ? safeRealPath(verifierFile) : null;
  const receipt = {
    contract_id: contractId,
    contract_revision: Number(contractRevision),
    ...(contractIntentDigest !== undefined ? { contract_intent_digest: contractIntentDigest } : {}),
    artifact: {
      kind: artifactKind,
      identity: resolvedIdentity,
      ...(resolvedTreeSha ? { tree_sha: resolvedTreeSha } : {}),
    },
    verifier: {
      id: verifierId,
      revision: resolvedVerifierRev,
      ...(realRepo && realVerifier && isContainedPath(realVerifier, realRepo)
        ? { path: path.relative(realRepo, realVerifier).replace(/\\/g, '/') }
        : {}),
    },
    scenario,
    properties: Array.isArray(properties) ? properties : [properties].filter(Boolean),
    environment,
    command,
    exit_status: exitStatus,
    expected,
    observed,
    artifacts: Array.isArray(artifacts) ? artifacts : [artifacts].filter(Boolean),
    verdict,
    actor,
    timestamp: new Date().toISOString(),
  };

  if (equivalenceJustification) {
    receipt.equivalence_justification = equivalenceJustification;
  }

  return receipt;
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function isContainedPath(candidatePath, baseDirPath) {
  const normBase = path.resolve(baseDirPath);
  const normTarget = path.resolve(candidatePath);
  const rel =
    process.platform === 'win32'
      ? path.relative(normBase.toLowerCase(), normTarget.toLowerCase())
      : path.relative(normBase, normTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function resolveContractOwners(contract) {
  if (!contract || typeof contract !== 'object') return [];
  const owners = [];
  if (isNonEmptyString(contract.owner)) {
    owners.push(contract.owner.trim());
  }
  if (contract.authority && typeof contract.authority === 'object' && isNonEmptyString(contract.authority.owner)) {
    const authOwner = contract.authority.owner.trim();
    if (!owners.includes(authOwner)) {
      owners.push(authOwner);
    }
  }
  return owners;
}

export function resolveContractOwner(contract) {
  return resolveContractOwners(contract)[0] ?? null;
}

export function validateReceipt(receipt, { baseDir = process.cwd() } = {}) {
  const errors = [];
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return {
      valid: false,
      pass_eligible: false,
      verdict: null,
      errors: [{ code: 'E31_INVALID_OBJECT', message: 'Receipt must be a JSON object' }],
    };
  }

  for (const field of REQUIRED_RECEIPT_FIELDS) {
    if (receipt[field] === undefined || receipt[field] === null) {
      errors.push({ code: 'E31_MISSING_FIELD', field, message: `Missing required receipt field: ${field}` });
    }
  }

  if (receipt.contract_id !== undefined && !isNonEmptyString(receipt.contract_id)) {
    errors.push({ code: 'E31_BAD_FIELD', field: 'contract_id', message: 'contract_id must be a non-empty string' });
  }
  if (
    receipt.contract_revision !== undefined &&
    (!Number.isInteger(receipt.contract_revision) || receipt.contract_revision < 1)
  ) {
    errors.push({
      code: 'E31_BAD_FIELD',
      field: 'contract_revision',
      message: 'contract_revision must be an integer >= 1',
    });
  }

  if (receipt.contract_intent_digest !== undefined &&
      (typeof receipt.contract_intent_digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(receipt.contract_intent_digest))) {
    errors.push({ code: 'E31_BAD_FIELD', field: 'contract_intent_digest', message: 'Invalid SHA-256 intent digest' });
  }

  if (receipt.artifact !== undefined) {
    if (!receipt.artifact || typeof receipt.artifact !== 'object') {
      errors.push({ code: 'E31_BAD_FIELD', field: 'artifact', message: 'artifact must be an object' });
    } else {
      if (!VALID_ARTIFACT_KINDS.has(receipt.artifact.kind)) {
        errors.push({
          code: 'E31_BAD_FIELD',
          field: 'artifact.kind',
          message: `artifact.kind must be one of ${[...VALID_ARTIFACT_KINDS].join('|')}`,
        });
      }
      if (!isNonEmptyString(receipt.artifact.identity)) {
        errors.push({
          code: 'E31_BAD_FIELD',
          field: 'artifact.identity',
          message: 'artifact.identity must be non-empty',
        });
      }
    }
  }

  if (receipt.verifier !== undefined) {
    if (!receipt.verifier || typeof receipt.verifier !== 'object') {
      errors.push({ code: 'E31_BAD_FIELD', field: 'verifier', message: 'verifier must be an object' });
    } else {
      if (!isNonEmptyString(receipt.verifier.id)) {
        errors.push({ code: 'E31_BAD_FIELD', field: 'verifier.id', message: 'verifier.id must be non-empty' });
      }
      if (!isNonEmptyString(receipt.verifier.revision)) {
        errors.push({
          code: 'E31_BAD_FIELD',
          field: 'verifier.revision',
          message: 'verifier.revision must be non-empty',
        });
      }
    }
  }

  for (const strField of ['scenario', 'command', 'expected', 'observed', 'actor']) {
    if (receipt[strField] !== undefined && !isNonEmptyString(receipt[strField])) {
      errors.push({ code: 'E31_BAD_FIELD', field: strField, message: `${strField} must be a non-empty string` });
    }
  }

  if (receipt.properties !== undefined) {
    if (!Array.isArray(receipt.properties) || receipt.properties.length === 0 || receipt.properties.some((p) => !isNonEmptyString(p))) {
      errors.push({
        code: 'E31_BAD_FIELD',
        field: 'properties',
        message: 'properties must be a non-empty array of non-empty strings',
      });
    }
  }

  if (receipt.environment !== undefined) {
    const validEnv =
      isNonEmptyString(receipt.environment) ||
      (typeof receipt.environment === 'object' &&
        !Array.isArray(receipt.environment) &&
        Object.keys(receipt.environment).length > 0);
    if (!validEnv) {
      errors.push({
        code: 'E31_BAD_FIELD',
        field: 'environment',
        message: 'environment must be a non-empty string or object',
      });
    }
  }

  if (receipt.exit_status !== undefined) {
    const validExit =
      Number.isInteger(receipt.exit_status) || isNonEmptyString(receipt.exit_status);
    if (!validExit) {
      errors.push({
        code: 'E31_BAD_FIELD',
        field: 'exit_status',
        message: 'exit_status must be an integer or non-empty string',
      });
    }
  }

  if (receipt.verdict !== undefined && !VALID_VERDICTS.has(receipt.verdict)) {
    errors.push({
      code: 'E31_BAD_VERDICT',
      field: 'verdict',
      message: `verdict must be one of PASS|FAIL|INCONCLUSIVE|BLOCKED (got "${receipt.verdict}")`,
    });
  }

  if (receipt.verdict === 'PASS' && receipt.exit_status !== undefined) {
    const isNonZeroInt = Number.isInteger(receipt.exit_status) && receipt.exit_status !== 0;
    const isNonCanonicalZeroStr =
      typeof receipt.exit_status === 'string' &&
      isNonEmptyString(receipt.exit_status) &&
      !/^0+$/.test(receipt.exit_status.trim());
    if (isNonZeroInt || isNonCanonicalZeroStr) {
      errors.push({
        code: 'E31_CONTRADICTORY_VERDICT',
        field: 'verdict',
        message: `Contradictory receipt: verdict "PASS" cannot have non-zero exit_status (${JSON.stringify(receipt.exit_status)})`,
      });
    }
  }

  if (receipt.artifacts !== undefined) {
    if (!Array.isArray(receipt.artifacts)) {
      errors.push({ code: 'E31_BAD_FIELD', field: 'artifacts', message: 'artifacts must be an array of paths' });
    } else {
      if (receipt.verdict === 'PASS' && receipt.artifacts.length === 0) {
        errors.push({
          code: 'E31_MISSING_ARTIFACTS',
          field: 'artifacts',
          message: 'PASS verdict requires at least one existing artifact path in artifacts[]',
        });
      }
      const resolvedBase = path.resolve(baseDir);
      let realBase = resolvedBase;
      try {
        if (fs.existsSync(resolvedBase)) {
          realBase = fs.realpathSync.native(resolvedBase);
        }
      } catch {
        realBase = resolvedBase;
      }
      for (const artPath of receipt.artifacts) {
        if (!isNonEmptyString(artPath)) {
          errors.push({ code: 'E31_BAD_ARTIFACT_PATH', field: 'artifacts', message: 'Empty artifact path entry' });
          continue;
        }
        const resolved = path.isAbsolute(artPath) ? path.resolve(artPath) : path.resolve(resolvedBase, artPath);
        const lexContained = isContainedPath(resolved, resolvedBase);
        const absRealContained = path.isAbsolute(artPath) && isContainedPath(safeRealPath(resolved), realBase);
        if (!lexContained && !absRealContained) {
          errors.push({
            code: 'E31_ARTIFACT_PATH_TRAVERSAL',
            field: 'artifacts',
            path: artPath,
            message: `Evidence artifact path escapes baseDir (${resolvedBase}): ${artPath}`,
          });
          continue;
        }
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
          errors.push({
            code: 'E31_ARTIFACT_NOT_FOUND',
            field: 'artifacts',
            path: artPath,
            message: `Evidence artifact path does not exist on disk: ${artPath}`,
          });
          continue;
        }
        let realTarget = resolved;
        try {
          realTarget = fs.realpathSync.native(resolved);
        } catch {
          realTarget = resolved;
        }
        if (!isContainedPath(realTarget, realBase)) {
          errors.push({
            code: 'E31_ARTIFACT_PATH_TRAVERSAL',
            field: 'artifacts',
            path: artPath,
            message: `Evidence artifact realpath escapes baseDir (${realBase}): ${artPath}`,
          });
        }
      }
    }
  }

  if (receipt.execution_witness !== undefined) {
    const witness = verifyExecutionWitness(receipt);
    if (!witness.valid) {
      errors.push({
        code: 'E31_EXECUTION_WITNESS_MISMATCH',
        field: 'execution_witness',
        message: 'Receipt execution_witness is invalid or does not match canonical receipt fields',
      });
    }
  }

  const valid = errors.length === 0;
  return {
    valid,
    pass_eligible: valid && receipt.verdict === 'PASS',
    verdict: receipt.verdict ?? null,
    errors,
  };
}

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
