import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { withFileLockSync } from '../store-lock.mjs';

export const TASK_STATES = [
  'PENDING',
  'READY',
  'RUNNING',
  'VERIFYING',
  'ACCEPTED',
  'MERGE_READY',
  'MERGED',
  'NEEDS_FIX',
  'BLOCKED',
  'NEEDS_DECISION',
];

export const TASK_STATE_SET = new Set(TASK_STATES);

export const REQUIRED_NODE_FIELDS = [
  'id',
  'title',
  'state',
  'owner',
  'branch',
  'worktree',
  'depends_on',
  'contract_ref',
  'evidence_ref',
  'invalidated_by',
];

export const OWNER_REQUIRED_STATES = new Set(['RUNNING', 'VERIFYING', 'ACCEPTED', 'MERGE_READY', 'MERGED']);
export const ACTIVE_BRANCH_STATES = new Set(['RUNNING', 'VERIFYING', 'NEEDS_FIX', 'ACCEPTED', 'MERGE_READY']);
export const SATISFIED_DEP_STATES = new Set(['ACCEPTED', 'MERGE_READY', 'MERGED']);

export const ALLOWED_TRANSITIONS = {
  PENDING: new Set(['READY', 'RUNNING', 'BLOCKED', 'NEEDS_DECISION']),
  READY: new Set(['RUNNING', 'BLOCKED', 'NEEDS_DECISION', 'NEEDS_FIX']),
  RUNNING: new Set(['VERIFYING', 'NEEDS_FIX', 'BLOCKED', 'NEEDS_DECISION']),
  VERIFYING: new Set(['ACCEPTED', 'NEEDS_FIX', 'BLOCKED', 'NEEDS_DECISION']),
  ACCEPTED: new Set(['MERGE_READY', 'NEEDS_FIX', 'BLOCKED', 'NEEDS_DECISION']),
  MERGE_READY: new Set(['MERGED', 'NEEDS_FIX', 'BLOCKED', 'NEEDS_DECISION']),
  NEEDS_FIX: new Set(['READY', 'RUNNING', 'VERIFYING', 'BLOCKED', 'NEEDS_DECISION']),
  BLOCKED: new Set(['READY', 'RUNNING', 'NEEDS_FIX', 'NEEDS_DECISION']),
  NEEDS_DECISION: new Set(['READY', 'RUNNING', 'NEEDS_FIX', 'BLOCKED']),
  MERGED: new Set([]),
};

export function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

// Only branch refs can be integration targets. Resolve with show-ref --verify:
// rev-parse can select a tag ahead of the same-named branch or expand a revision.
export function canonicalTrunkRef(trunk) {
  if (!isNonEmptyString(trunk)) return null;
  const name = trunk.trim();
  const ref = name.startsWith('refs/') ? name : `refs/heads/${name}`;
  if (!/^refs\/(?:heads|remotes\/[^/]+)\/[^/-]/.test(ref) ||
      /\/HEAD$|[\s~^:]|@\{|\.\./.test(ref) || /^(?:[\da-f]{40}|[\da-f]{64})$/i.test(name)) return null;
  return ref;
}

export function matchesReadyCandidate(node, headSha, trunkRef) {
  // Graphs written before the readiness pins still require independent landing proof.
  if (!Object.hasOwn(node, 'ready_into') && !Object.hasOwn(node, 'ready_sha')) return true;
  return Boolean(headSha && trunkRef && node.ready_sha === headSha && canonicalTrunkRef(node.ready_into) === trunkRef);
}

export function resolveBranchSha(repoDir, ref) {
  if (!repoDir || !ref) return null;
  try {
    const out = execFileSync(
      'git',
      ['-C', repoDir, 'show-ref', '--verify', '--hash', ref],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000, shell: false },
    ).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function resolveCommitSha(repoDir, ref) {
  if (!repoDir || !isNonEmptyString(ref)) return null;
  const trimmed = ref.trim();
  if (trimmed.startsWith('-')) return null;
  const branchRef = canonicalTrunkRef(trimmed);
  if (branchRef) {
    const sha = resolveBranchSha(repoDir, branchRef);
    if (sha) return sha;
  }
  try {
    const out = execFileSync(
      'git',
      ['-C', path.resolve(repoDir), 'rev-parse', '--verify', '--quiet', `${trimmed}^{commit}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000, shell: false },
    ).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function isCommitAncestor(repoDir, ancestorSha, descendantSha) {
  if (!repoDir || !isNonEmptyString(ancestorSha) || !isNonEmptyString(descendantSha) ||
      ancestorSha.length !== descendantSha.length || !/^[\da-f]+$/.test(ancestorSha)) return false;
  try {
    // --is-ancestor also accepts a tag object that peels to a commit. Comparing
    // the merge base itself checks both ancestry and the exact commit identity.
    const base = execFileSync(
      'git',
      ['-C', repoDir, 'merge-base', ancestorSha, descendantSha],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000, shell: false },
    ).trim();
    return base === ancestorSha;
  } catch {
    return false;
  }
}

export function hasConfiguredGitRemote(repoDir) {
  if (!repoDir) return false;
  try {
    const out = execFileSync('git', ['-C', path.resolve(repoDir), 'remote'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3000,
      shell: false,
    }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

export function resolveEffectiveVerifierRef(targetRepoDir, targetHeadSha, { forceRef = false } = {}) {
  if (!targetRepoDir || !isNonEmptyString(targetHeadSha)) return null;
  const cleanSha = targetHeadSha.trim();
  if (forceRef) return cleanSha;
  const checkedOutHead = resolveCommitSha(targetRepoDir, 'HEAD');
  return checkedOutHead && checkedOutHead !== cleanSha ? cleanSha : null;
}

export function cloneGraph(graph) {
  return JSON.parse(JSON.stringify(graph));
}

export function resolveStackpowersDir(repoDir = null, graphPath = null) {
  if (repoDir && fs.existsSync(repoDir)) {
    return path.join(path.resolve(repoDir), '.stackpowers');
  }
  if (graphPath) {
    const dir = path.dirname(path.resolve(graphPath));
    if (path.basename(dir) === '.stackpowers') return dir;
    return path.join(dir, '.stackpowers');
  }
  return null;
}

export function appendDecisionLog({ repoDir = null, graphPath = null, graphId = '-', taskId = '-', action, actor = 'orchestrator', detail = '' }) {
  const spDir = resolveStackpowersDir(repoDir, graphPath);
  if (!spDir) return null;
  const runsDir = path.join(spDir, 'runs');
  const tsvPath = path.join(runsDir, 'decisions.tsv');
  const sanitize = (v) => String(v ?? '-').replace(/[\t\r\n]+/g, ' ').trim() || '-';
  const header = 'timestamp\tgraph_id\ttask_id\taction\tactor\tdetail\n';
  const row = `${new Date().toISOString()}\t${sanitize(graphId)}\t${sanitize(taskId)}\t${sanitize(action)}\t${sanitize(actor)}\t${sanitize(detail)}\n`;
  try {
    fs.mkdirSync(runsDir, { recursive: true });
    withFileLockSync(`${tsvPath}.lock`, () => {
      const needsHeader = !fs.existsSync(tsvPath) || fs.statSync(tsvPath).size === 0;
      const fd = fs.openSync(tsvPath, 'a', 0o600);
      try {
        fs.writeSync(fd, needsHeader ? header + row : row, null, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    });
    return tsvPath;
  } catch {
    return null;
  }
}

export function readJsonSafe(filePath) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    return { ok: false, error: `File not found: ${filePath}`, data: null, path: abs };
  }
  try {
    return { ok: true, error: null, data: JSON.parse(fs.readFileSync(abs, 'utf8')), path: abs };
  } catch (err) {
    return { ok: false, error: `Invalid JSON in ${filePath}: ${err.message}`, data: null, path: abs };
  }
}

export function inferGraphBaseDir(resolvedGraphPath) {
  if (!resolvedGraphPath) return null;
  const graphDir = path.dirname(path.resolve(resolvedGraphPath));
  return path.basename(graphDir) === '.stackpowers' ? path.dirname(graphDir) : graphDir;
}

export function resolveRefFile(refPath, { repoDir = null, graphPath = null, baseDir = null } = {}) {
  if (!isNonEmptyString(refPath)) return null;
  if (path.isAbsolute(refPath)) {
    return fs.existsSync(refPath) ? refPath : null;
  }
  const candidates = [];
  if (repoDir) candidates.push(path.resolve(repoDir, refPath));
  if (baseDir) candidates.push(path.resolve(baseDir, refPath));
  if (graphPath) {
    const graphDir = path.dirname(path.resolve(graphPath));
    candidates.push(path.resolve(graphDir, refPath));
    if (path.basename(graphDir) === '.stackpowers') {
      candidates.push(path.resolve(path.dirname(graphDir), refPath));
    }
  }
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return c;
    }
  }
  return null;
}

export function normalizeWorktreeKey(wt, baseDir = null) {
  if (!isNonEmptyString(wt)) return null;
  const trimmed = wt.trim();
  if (baseDir) {
    let resolved = path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(baseDir, trimmed);
    const root = path.parse(resolved).root;
    if (resolved.length > root.length && (resolved.endsWith(path.sep) || resolved.endsWith('/'))) {
      resolved = resolved.slice(0, -1);
    }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }
  let posix = trimmed.replace(/\\/g, '/');
  const isUnc = posix.startsWith('//');
  posix = path.posix.normalize(posix);
  if (isUnc && !posix.startsWith('//')) posix = `/${posix}`;
  if (posix.length > 1 && posix.endsWith('/') && !/^[A-Za-z]:\/$/.test(posix)) {
    posix = posix.slice(0, -1);
  }
  if (process.platform === 'win32' && (/^[A-Za-z]:(?:\/|$)/.test(posix) || posix.startsWith('//'))) {
    posix = posix.toLowerCase();
  }
  return posix;
}

export function getNodeRequiredCodeInputs(node) {
  const out = [];
  const seen = new Set();
  for (const field of ['input_dependencies', 'code_inputs']) {
    if (!Array.isArray(node?.[field])) continue;
    for (const raw of node[field]) {
      if (!isNonEmptyString(raw)) continue;
      const id = raw.trim();
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

export class GraphMutationAbortError extends Error {
  constructor(result) {
    super(result?.error || 'Graph mutation aborted');
    this.name = 'GraphMutationAbortError';
    this.result = result;
  }
}
