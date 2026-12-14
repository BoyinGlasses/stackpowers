import fs from 'node:fs';
import path from 'node:path';

function hasContract(root) {
  return Boolean(fs.lstatSync(path.join(root, '.stackpowers', 'contract.json'), { throwIfNoEntry: false }));
}

// Stop at the first repository boundary. A linked worktree may inherit the
// main checkout's contract, never a contract in an unrelated parent directory.
export function findContractRepoRoot(startDir) {
  if (!startDir) return null;
  let dir = path.resolve(startDir);
  while (true) {
    if (hasContract(dir)) return dir;
    const dotGit = path.join(dir, '.git');
    const stat = fs.statSync(dotGit, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return null;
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
      const root = path.dirname(commonDir);
      return hasContract(root) ? root : null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
