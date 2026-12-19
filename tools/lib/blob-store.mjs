// Content-addressable store for raw verifier output (stdout, stderr, diffs).
// Secrets are redacted before hashing, so the address names only scrubbed bytes
// and identical output reuses one blob instead of growing the run directory.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeSecrets } from './store-lock.mjs';

export const EXCERPT_MAX_BYTES = 4096;
export const BLOB_DIR = '.stackpowers/runs/blobs';

// Keep the last maxBytes of UTF-8 text without splitting a multi-byte character.
export function tailExcerpt(text, maxBytes = EXCERPT_MAX_BYTES) {
  const buf = Buffer.from(String(text ?? ''), 'utf8');
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString('utf8');
}

/**
 * Store redacted content at <repoDir>/.stackpowers/runs/blobs/<sha256>.log.
 * Returns { blob_path (repo-relative, POSIX), blob_sha256 (hex), bytes, reused, excerpt }.
 */
export function storeBlob(repoDir, content, { excerptBytes = EXCERPT_MAX_BYTES } = {}) {
  if (typeof repoDir !== 'string' || !repoDir.trim()) {
    throw new TypeError('storeBlob requires a repository directory');
  }
  const text = Buffer.isBuffer(content) ? content.toString('utf8') : String(content ?? '');
  const redacted = sanitizeSecrets(text);
  const bytes = Buffer.from(redacted, 'utf8');
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  const blobPath = `${BLOB_DIR}/${sha}.log`;
  const absRepo = path.resolve(repoDir);
  const blobDir = path.join(absRepo, ...BLOB_DIR.split('/'));
  const dirStat = fs.lstatSync(blobDir, { throwIfNoEntry: false });
  if (dirStat?.isSymbolicLink()) {
    throw new Error(`Refusing symlinked blob directory: ${blobDir}`);
  }
  const abs = path.join(blobDir, `${sha}.log`);
  let reused = false;
  const existingStat = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (existingStat) {
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      throw new Error(`Refusing non-regular blob path: ${abs}`);
    }
    if (existingStat.size === bytes.length) {
      const existingSha = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      reused = existingSha === sha;
    }
  }
  if (!reused) {
    fs.mkdirSync(blobDir, { recursive: true });
    // Exclusive random temp file + rename so crashes or concurrent writers never corrupt an address.
    const tmp = `${abs}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, bytes);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(tmp, abs);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* ignore cleanup error */ }
      throw err;
    }
  }
  return {
    blob_path: blobPath,
    blob_sha256: sha,
    bytes: bytes.length,
    reused,
    excerpt: tailExcerpt(redacted, excerptBytes),
  };
}
