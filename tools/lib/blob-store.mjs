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
  const abs = path.join(path.resolve(repoDir), ...blobPath.split('/'));
  let reused = false;
  try {
    reused = fs.statSync(abs).size === bytes.length;
  } catch {
    reused = false;
  }
  if (!reused) {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    // Write then rename so a crash never leaves a truncated blob under a valid address.
    const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, abs);
  }
  return {
    blob_path: blobPath,
    blob_sha256: sha,
    bytes: bytes.length,
    reused,
    excerpt: tailExcerpt(redacted, excerptBytes),
  };
}
