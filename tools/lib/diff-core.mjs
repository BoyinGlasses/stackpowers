import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { normalizePosix, parseUnifiedDiff } from './diff/parse.mjs';

export {
  isReadOnlyContract, resolveAuthority, escapeRegex, normalizePosix, unquoteGitPath,
  parseDiffHeaderPath, parseGitDiffHeaderPaths, parseUnifiedDiff,
  isDeferredWorkPath, isExemptStatePath, globToRegex, pathMatchesAllowed,
  resolveGitWorktreeRoot, verifyGitRef, resolveContractBaseSha, readGitFileAtRef,
} from './diff/parse.mjs';
export { stripCodeComments, isTestOrVerifierFile, detectSurfaceWeakening } from './diff/surface.mjs';
export {
  extractExportsFromLines, findConsumersOfExport, extractDeclaredIdentifiers, detectAuthGuardWeakening,
} from './diff/guards.mjs';

export function buildUntrackedDiffs(repoRoot, existingDiff = '') {
  let raw = '';
  try {
    raw = execFileSync(
      'git',
      ['-C', repoRoot, '-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard', '-z'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 },
    );
  } catch {
    return '';
  }
  const untracked = raw.split('\0').filter(Boolean);
  if (untracked.length === 0) return '';

  const existingFiles = new Set(parseUnifiedDiff(existingDiff).map((f) => normalizePosix(f.file)));
  const chunks = [];
  for (const relPath of untracked) {
    const norm = normalizePosix(relPath);
    if (!norm || existingFiles.has(norm)) continue;
    const absFile = path.join(repoRoot, norm);
    const st = fs.lstatSync(absFile, { throwIfNoEntry: false });
    if (!st || !st.isFile()) continue;
    const buf = fs.readFileSync(absFile);
    const hdr = [`diff --git a/${norm} b/${norm}`, 'new file mode 100644', '--- /dev/null', `+++ b/${norm}`];
    if (buf.includes(0)) {
      chunks.push([...hdr, `Binary files /dev/null and b/${norm} differ`, ''].join('\n'));
      continue;
    }
    const text = buf.toString('utf8');
    if (text.length === 0) {
      chunks.push([...hdr, ''].join('\n'));
      continue;
    }
    const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
    chunks.push([...hdr, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`), ''].join('\n'));
  }
  return chunks.join('');
}
