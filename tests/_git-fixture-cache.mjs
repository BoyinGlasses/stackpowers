import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DEFAULT_BRANCH = 'main';
const DEFAULT_USER_NAME = 'Stackpowers Test';
const DEFAULT_USER_EMAIL = 'test@stackpowers.local';

let cacheRoot = null;
let exitHookRegistered = false;
const templateCache = new Map();

function rmDirSafe(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  } catch {
    // Best-effort cleanup on process exit.
  }
}

export function cleanupGitFixtureCache() {
  templateCache.clear();
  if (!cacheRoot) return;
  const dir = cacheRoot;
  cacheRoot = null;
  rmDirSafe(dir);
}

function ensureCacheRoot() {
  if (cacheRoot && fs.existsSync(cacheRoot)) return cacheRoot;
  cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), `sp-git-cache-${process.pid}-`));
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once('exit', cleanupGitFixtureCache);
  }
  return cacheRoot;
}

function writeFilesInto(rootDir, files) {
  if (!files || typeof files !== 'object') return;
  const base = path.resolve(rootDir);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.resolve(base, relPath);
    const rel = path.relative(base, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`_git-fixture-cache: file path escapes repo root: ${relPath}`);
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(abs, content);
    } else {
      fs.writeFileSync(abs, String(content), 'utf8');
    }
  }
}

function patchGitConfig(repoDir, { userName, userEmail }) {
  const cfgPath = path.join(repoDir, '.git', 'config');
  let raw = fs.readFileSync(cfgPath, 'utf8');
  if (/^\s*autocrlf\s*=/m.test(raw)) {
    raw = raw.replace(/^\s*autocrlf\s*=.*$/m, '\tautocrlf = false');
  } else if (/^\[core\]/m.test(raw)) {
    raw = raw.replace(/^\[core\]\r?\n/m, (m) => `${m}\tautocrlf = false\n`);
  } else {
    raw += '\n[core]\n\tautocrlf = false\n';
  }
  raw += `\n[user]\n\tname = ${userName}\n\temail = ${userEmail}\n[commit]\n\tgpgsign = false\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n`;
  fs.writeFileSync(cfgPath, raw, 'utf8');
}

function initBaseGitRepo(dir, branch) {
  try {
    execFileSync('git', ['init', '-q', '-b', branch], { cwd: dir, stdio: 'ignore' });
  } catch {
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`, 'utf8');
  }
}

function hashTemplateKey({ branch, commitSeed, commitMessage, userName, userEmail, files }) {
  const h = crypto.createHash('sha256');
  h.update(JSON.stringify({ branch, commitSeed, commitMessage, userName, userEmail }));
  if (commitSeed && files && typeof files === 'object') {
    const keys = Object.keys(files).sort();
    for (const key of keys) {
      const val = files[key];
      const buf = Buffer.isBuffer(val) ? val : Buffer.from(String(val), 'utf8');
      h.update(`\0${Buffer.byteLength(key)}:${key}\0${buf.length}:`);
      h.update(buf);
    }
  }
  return h.digest('hex').slice(0, 16);
}

export function getCachedGitTemplatePath(opts = {}) {
  const branch = opts.branch || DEFAULT_BRANCH;
  const commitSeed = Boolean(opts.commitSeed);
  const commitMessage = opts.commitMessage || 'chore: initial fixture';
  const userName = opts.userName || DEFAULT_USER_NAME;
  const userEmail = opts.userEmail || DEFAULT_USER_EMAIL;
  const files = opts.files || null;

  // Unborn templates share one copy per (branch, identity); files are overlaid after copy.
  const key = hashTemplateKey({
    branch: commitSeed ? branch : DEFAULT_BRANCH,
    commitSeed,
    commitMessage: commitSeed ? commitMessage : '',
    userName,
    userEmail,
    files,
  });
  const existing = templateCache.get(key);
  if (existing && fs.existsSync(existing)) return existing;

  const dir = path.join(ensureCacheRoot(), `tpl-${key}`);
  fs.mkdirSync(dir, { recursive: true });
  initBaseGitRepo(dir, commitSeed ? branch : DEFAULT_BRANCH);
  patchGitConfig(dir, { userName, userEmail });

  if (commitSeed) {
    const hasFiles = files && typeof files === 'object' && Object.keys(files).length > 0;
    if (hasFiles) {
      writeFilesInto(dir, files);
      execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    }
    execFileSync(
      'git',
      ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'commit', '-q', '--allow-empty', '-m', commitMessage],
      { cwd: dir, stdio: 'ignore' },
    );
  }

  templateCache.set(key, dir);
  return dir;
}

function copyDirSync(src, dest, inGitDir = false) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (inGitDir && entry.name.endsWith('.lock')) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(from, to, inGitDir || entry.name === '.git');
    } else if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(from), to);
    } else {
      try {
        fs.copyFileSync(from, to);
      } catch (err) {
        if (inGitDir && err?.code === 'ENOENT' && entry.name.endsWith('.lock')) continue;
        throw err;
      }
    }
  }
}

export function cloneCachedGitRepo(destDir, opts = {}) {
  const branch = opts.branch || DEFAULT_BRANCH;
  const commitSeed = Boolean(opts.commitSeed);
  const files = opts.files || null;
  const tplDir = getCachedGitTemplatePath(opts);

  copyDirSync(tplDir, destDir);

  if (!commitSeed && branch !== DEFAULT_BRANCH) {
    fs.writeFileSync(path.join(destDir, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`, 'utf8');
  }
  if (!commitSeed && files) {
    writeFilesInto(destDir, files);
  }
  return destDir;
}
