import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const RECEIPT_FILE_RE = /(?:receipt|evidence).*\.json$/i;

function hasContract(root) {
  return Boolean(fs.lstatSync(path.join(root, '.stackpowers', 'contract.json'), { throwIfNoEntry: false }));
}

export function isValidClosedContract(c) {
  return Boolean(
    c &&
    typeof c === 'object' &&
    !Array.isArray(c) &&
    c.active === false &&
    typeof c.id === 'string' &&
    c.id.trim().length > 0 &&
    typeof c.intent === 'string' &&
    c.intent.trim().length > 0 &&
    typeof c.closed_at === 'string' &&
    c.closed_at.trim().length > 0 &&
    (Boolean(c.endpoint) || Boolean(c.authority)),
  );
}

// Walk up to the enclosing repository boundary first so nested contracts inside
// a git checkout can never shadow the repo root. Linked worktrees may inherit
// the main checkout's contract; standalone non-git workspaces fall back to the
// nearest contract found along the walk.
export function findContractRepoRoot(startDir) {
  if (!startDir) return null;
  let dir = path.resolve(startDir);
  let firstNonGitContract = null;
  while (true) {
    const dotGit = path.join(dir, '.git');
    const stat = fs.statSync(dotGit, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return hasContract(dir) ? dir : null;
    if (stat) {
      if (!stat.isFile()) throw new Error('Invalid .git metadata');
      const match = fs.readFileSync(dotGit, 'utf8').trim().match(/^gitdir:\s*(.+)$/i);
      if (!match) throw new Error('Invalid worktree gitdir');
      const gitDir = path.resolve(dir, match[1].trim());
      if (!fs.statSync(gitDir).isDirectory()) throw new Error('Invalid worktree gitdir');
      const link = path.join(gitDir, 'commondir');
      const hasLink = fs.statSync(link, { throwIfNoEntry: false });
      if (!hasLink && path.basename(path.dirname(gitDir)) === 'worktrees') throw new Error('Missing worktree commondir');
      const common = hasLink ? fs.readFileSync(link, 'utf8').trim() : '.';
      const commonDir = path.resolve(gitDir, common);
      if (!common || !fs.statSync(commonDir).isDirectory()) throw new Error('Invalid worktree commondir');
      const commonRoot = path.dirname(commonDir);
      return hasContract(dir) ? dir : (hasContract(commonRoot) ? commonRoot : null);
    }
    if (!firstNonGitContract && hasContract(dir)) firstNonGitContract = dir;
    const parent = path.dirname(dir);
    if (parent === dir) return firstNonGitContract;
    dir = parent;
  }
}

export function resolveRepoGitHead(repoDir) {
  if (!repoDir) return null;
  const absRepo = path.resolve(repoDir);
  try {
    const dotGit = path.join(absRepo, '.git');
    if (fs.existsSync(dotGit)) {
      const st = fs.statSync(dotGit);
      let gitDir = null;
      let commonDir = null;
      if (st.isDirectory()) {
        gitDir = dotGit;
        commonDir = dotGit;
      } else if (st.isFile()) {
        const raw = fs.readFileSync(dotGit, 'utf8');
        const match = raw.match(/^\s*gitdir:\s*(.+?)\s*$/im);
        if (match) {
          gitDir = path.resolve(absRepo, match[1].trim());
          commonDir = gitDir;
          const commonFile = path.join(gitDir, 'commondir');
          if (fs.existsSync(commonFile)) {
            const rel = fs.readFileSync(commonFile, 'utf8').trim();
            if (rel) commonDir = path.resolve(gitDir, rel);
          }
        }
      }
      if (gitDir) {
        const headRaw = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
        if (/^[0-9a-f]{40,64}$/i.test(headRaw)) return headRaw;
        if (headRaw.startsWith('ref:')) {
          const refRel = headRaw.slice(4).trim();
          for (const base of [gitDir, commonDir]) {
            if (!base) continue;
            const refPath = path.join(base, refRel);
            if (fs.existsSync(refPath)) {
              const sha = fs.readFileSync(refPath, 'utf8').trim();
              if (/^[0-9a-f]{40,64}$/i.test(sha)) return sha;
            }
          }
        }
      }
    }
  } catch {
    // fall through to git rev-parse
  }
  try {
    const out = execFileSync('git', ['-C', absRepo, 'rev-parse', '--verify', '--quiet', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      shell: false,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function loadTaskGraphSafe(repoDir) {
  if (!repoDir) return null;
  const graphPath = path.join(repoDir, '.stackpowers', 'task-graph.json');
  if (!fs.existsSync(graphPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function findLatestReceiptPath(repoDir) {
  if (!repoDir) return null;
  const absRepo = path.resolve(repoDir);
  const spDir = path.join(absRepo, '.stackpowers');
  const candidateMap = new Map();

  const addCandidate = (filePath, orderHint = 0) => {
    if (!filePath || typeof filePath !== 'string') return;
    const resolved = path.resolve(filePath);
    if (candidateMap.has(resolved)) return;
    try {
      const st = fs.statSync(resolved);
      if (st.isFile()) {
        candidateMap.set(resolved, { filePath: resolved, mtimeMs: st.mtimeMs, orderHint });
      }
    } catch {
      // ignore missing or inaccessible path
    }
  };

  let seq = 0;
  if (fs.existsSync(spDir)) {
    try {
      for (const entry of fs.readdirSync(spDir, { withFileTypes: true })) {
        if (entry.isFile() && RECEIPT_FILE_RE.test(entry.name) && !/\.schema\.json$/i.test(entry.name)) {
          addCandidate(path.join(spDir, entry.name), ++seq);
        }
      }
    } catch {
      // ignore unreadable .stackpowers dir
    }
  }

  const runsDir = path.join(spDir, 'runs');
  if (fs.existsSync(runsDir)) {
    const walk = (dir, depth = 0) => {
      if (depth > 3) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile() && RECEIPT_FILE_RE.test(entry.name) && !/\.schema\.json$/i.test(entry.name)) {
          addCandidate(full, ++seq);
        }
      }
    };
    try {
      walk(runsDir);
    } catch {
      // ignore partial runs directory scan
    }
  }

  const graph = loadTaskGraphSafe(absRepo);
  if (Array.isArray(graph?.nodes)) {
    for (const node of graph.nodes) {
      if (typeof node?.evidence_ref !== 'string' || !node.evidence_ref.trim()) continue;
      const evRef = node.evidence_ref.trim();
      const primary = path.isAbsolute(evRef) ? path.resolve(evRef) : path.resolve(absRepo, evRef);
      addCandidate(primary, ++seq);
      if (!candidateMap.has(primary) && typeof node?.worktree === 'string' && node.worktree.trim()) {
        const wtDir = path.isAbsolute(node.worktree.trim())
          ? path.resolve(node.worktree.trim())
          : path.resolve(absRepo, node.worktree.trim());
        addCandidate(path.resolve(wtDir, evRef), ++seq);
      }
    }
  }

  if (candidateMap.size === 0) return null;

  const currentHead = resolveRepoGitHead(absRepo);
  const scored = [];
  for (const item of candidateMap.values()) {
    let readable = false;
    let headMatch = false;
    try {
      const parsed = JSON.parse(fs.readFileSync(item.filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        readable = true;
        const id = parsed?.artifact?.identity;
        headMatch = Boolean(
          currentHead && (id === currentHead || id === `working-tree@${currentHead}`),
        );
      }
    } catch {
      readable = false;
    }
    scored.push({ ...item, readable, headMatch });
  }

  scored.sort((a, b) => {
    if (a.readable !== b.readable) return a.readable ? -1 : 1;
    if (a.headMatch !== b.headMatch) return a.headMatch ? -1 : 1;
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.orderHint - a.orderHint;
  });

  return scored[0]?.filePath ?? null;
}
