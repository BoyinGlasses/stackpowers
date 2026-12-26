import fs from 'node:fs';
import path from 'node:path';
import { escapeRegex, normalizePosix, pathMatchesAllowed } from '../diff-core.mjs';
import { resolvePathAgainst } from '../verifier/out-path.mjs';

export const PLAN_SCHEMA_VERSION = '1.0';
export const SLICE_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;
export const DEFAULT_PLAN_REL = '.stackpowers/plan.json';
export const DEFAULT_DESIGN_REL = '.stackpowers/design.md';
export const DEFAULT_GRAPH_REL = '.stackpowers/task-graph.json';
export const DEFAULT_CONTRACT_REL = '.stackpowers/contract.json';

const PLACEHOLDER_RE = /^(?:tbd|todo|none|n\/a|placeholder|wip|fixme|\?+)$/i;

export function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

export function isConcreteSpec(val) {
  return isNonEmptyString(val) && !PLACEHOLDER_RE.test(val.trim());
}

export function slugifyId(raw, fallback = 'plan') {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '');
  return cleaned && SLICE_ID_RE.test(cleaned) ? cleaned : fallback;
}

export function readJsonFileSafe(filePath) {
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

export function inferRepoDir(repoDir, anchorFilePath = null) {
  if (isNonEmptyString(repoDir)) return path.resolve(repoDir);
  if (isNonEmptyString(anchorFilePath)) {
    const dir = path.dirname(path.resolve(anchorFilePath));
    return path.basename(dir) === '.stackpowers' ? path.dirname(dir) : dir;
  }
  return path.resolve(process.cwd());
}

export function resolveFileInput(rawPath, repoDir, defaultRel) {
  if (!isNonEmptyString(rawPath)) {
    return path.join(path.resolve(repoDir || process.cwd()), defaultRel);
  }
  if (path.isAbsolute(rawPath)) return path.resolve(rawPath);
  const fromRepo = path.resolve(repoDir || process.cwd(), rawPath);
  const fromCwd = path.resolve(rawPath);
  return fs.existsSync(fromRepo) || !fs.existsSync(fromCwd) ? fromRepo : fromCwd;
}

export function toRepoRelativePosix(absPath, repoDir) {
  const rel = path.relative(path.resolve(repoDir), path.resolve(absPath));
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return normalizePosix(rel);
  }
  return normalizePosix(absPath);
}

export function resolveContractForPlan({ repoDir, contractPath = null } = {}) {
  const absRepo = path.resolve(repoDir || process.cwd());
  if (isNonEmptyString(contractPath)) {
    const candidate = resolveFileInput(contractPath, absRepo, DEFAULT_CONTRACT_REL);
    const loaded = readJsonFileSafe(candidate);
    if (!loaded.ok) {
      return { ok: false, exitCode: 2, error: loaded.error, contract: null, contractPath: candidate };
    }
    if (!loaded.data || typeof loaded.data !== 'object' || Array.isArray(loaded.data)) {
      return { ok: false, exitCode: 2, error: `Contract must be a JSON object: ${candidate}`, contract: null, contractPath: candidate };
    }
    return { ok: true, exitCode: 0, error: null, contract: loaded.data, contractPath: candidate };
  }

  const defaultPath = path.join(absRepo, DEFAULT_CONTRACT_REL);
  if (!fs.existsSync(defaultPath)) {
    return { ok: true, exitCode: 0, error: null, contract: null, contractPath: null };
  }
  const loaded = readJsonFileSafe(defaultPath);
  if (!loaded.ok) {
    return { ok: false, exitCode: 2, error: loaded.error, contract: null, contractPath: defaultPath };
  }
  if (!loaded.data || typeof loaded.data !== 'object' || Array.isArray(loaded.data)) {
    return { ok: false, exitCode: 2, error: `Contract must be a JSON object: ${defaultPath}`, contract: null, contractPath: defaultPath };
  }
  return { ok: true, exitCode: 0, error: null, contract: loaded.data, contractPath: defaultPath };
}

function normalizePattern(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed.startsWith('!')) return '';
  const trailingSlash = trimmed.endsWith('/') || trimmed.endsWith('\\');
  const norm = normalizePosix(trimmed);
  if (!norm) return '';
  return trailingSlash && !norm.endsWith('/') ? `${norm}/` : norm;
}

function toSegments(normPat) {
  const expanded = normPat.endsWith('/') ? `${normPat}**` : normPat;
  return expanded.split('/').filter(Boolean);
}

function segmentIntersects(a, b) {
  const aGlob = a.includes('*');
  const bGlob = b.includes('*');
  if (!aGlob && !bGlob) return a === b;
  const toRe = (s) => new RegExp(`^${s.split('*').map(escapeRegex).join('[^/]*')}$`);
  if (aGlob && !bGlob) return toRe(a).test(b);
  if (!aGlob && bGlob) return toRe(b).test(a);
  const aParts = a.split('*');
  const bParts = b.split('*');
  const preA = aParts[0];
  const preB = bParts[0];
  const sufA = aParts[aParts.length - 1];
  const sufB = bParts[bParts.length - 1];
  const preOk = preA.startsWith(preB) || preB.startsWith(preA);
  const sufOk = sufA.endsWith(sufB) || sufB.endsWith(sufA);
  return preOk && sufOk;
}

function segmentsIntersect(segsA, segsB) {
  const memo = new Map();
  function match(i, j) {
    if (i === segsA.length && j === segsB.length) return true;
    const key = `${i}:${j}`;
    if (memo.has(key)) return memo.get(key);
    let res = false;
    if (i < segsA.length && segsA[i] === '**') {
      res = match(i + 1, j) || (j < segsB.length && match(i, j + 1));
    } else if (j < segsB.length && segsB[j] === '**') {
      res = match(i, j + 1) || (i < segsA.length && match(i + 1, j));
    } else if (i < segsA.length && j < segsB.length) {
      res = segmentIntersects(segsA[i], segsB[j]) && match(i + 1, j + 1);
    }
    memo.set(key, res);
    return res;
  }
  return match(0, 0);
}

export function pathsOverlap(rawA, rawB) {
  const a = normalizePattern(rawA);
  const b = normalizePattern(rawB);
  if (!a || !b) return false;
  if (a === b) return true;
  const aNoSlash = a.replace(/\/+$/, '');
  const bNoSlash = b.replace(/\/+$/, '');
  if (!a.includes('*') && bNoSlash.startsWith(`${aNoSlash}/`)) return true;
  if (!b.includes('*') && aNoSlash.startsWith(`${bNoSlash}/`)) return true;
  return segmentsIntersect(toSegments(a), toSegments(b));
}

function samplePathForPattern(pat) {
  const norm = normalizePattern(pat);
  if (!norm) return '';
  if (norm.endsWith('/')) return `${norm}__probe__.txt`;
  return norm
    .replace(/\*\*\//g, '__dir__/')
    .replace(/\*\*/g, '__dir__/__probe__.txt')
    .replace(/\*/g, '__probe__');
}

function patternFitsAllowedEntry(childPat, parentPat) {
  const child = normalizePattern(childPat);
  const parent = normalizePattern(parentPat);
  if (!child || !parent) return false;
  if (child === parent) return true;
  if (parent === '**' || parent === '.' || parent === './') return true;

  const childNoSlash = child.replace(/\/+$/, '');
  const parentNoSlash = parent.replace(/\/+$/, '');
  if (parent.endsWith('/')) {
    return childNoSlash === parentNoSlash || childNoSlash.startsWith(`${parentNoSlash}/`);
  }
  if (parent.endsWith('/**')) {
    const base = parent.slice(0, -3);
    return childNoSlash === base || childNoSlash.startsWith(`${base}/`);
  }
  if (!parent.includes('*')) {
    if (child.endsWith('/') || child.includes('*')) {
      return childNoSlash.startsWith(`${parentNoSlash}/`);
    }
    return child === parent || child.startsWith(`${parentNoSlash}/`);
  }
  if (!child.includes('*') && !child.endsWith('/')) {
    return pathMatchesAllowed(child, [parent], { caseInsensitive: false });
  }
  const childDir = child.includes('/') ? child.slice(0, child.lastIndexOf('/')) : '';
  const parentDir = parent.includes('/') ? parent.slice(0, parent.lastIndexOf('/')) : '';
  if (parent.startsWith('**/')) {
    return pathMatchesAllowed(samplePathForPattern(child), [parent], { caseInsensitive: false });
  }
  if (childDir !== parentDir) return false;
  return pathMatchesAllowed(samplePathForPattern(child), [parent], { caseInsensitive: false });
}

export function checkSlicePathAgainstScope(slicePath, scope) {
  const norm = normalizePattern(slicePath);
  if (!norm || !scope || typeof scope !== 'object') {
    return { allowed: true, denied: false };
  }
  const allowedPatterns = Array.isArray(scope.allowed_paths) ? scope.allowed_paths.filter(isNonEmptyString) : [];
  const deniedPatterns = Array.isArray(scope.denied_paths) ? scope.denied_paths.filter(isNonEmptyString) : [];

  const cleanDenied = deniedPatterns.map((p) => p.replace(/^!/, '').trim()).filter(Boolean);
  for (const dp of cleanDenied) {
    const dNorm = normalizePattern(dp);
    if (!dNorm) continue;
    if (norm === dNorm || patternFitsAllowedEntry(norm, dNorm)) {
      return { allowed: false, denied: true, matchedDenied: dp };
    }
  }

  const positiveAllowed = allowedPatterns.filter((p) => !p.trim().startsWith('!'));
  const negativeAllowed = allowedPatterns.filter((p) => p.trim().startsWith('!')).map((p) => p.trim().slice(1));
  for (const np of negativeAllowed) {
    const nNorm = normalizePattern(np);
    if (nNorm && (norm === nNorm || patternFitsAllowedEntry(norm, nNorm))) {
      return { allowed: false, denied: true, matchedDenied: `!${np}` };
    }
  }
  if (positiveAllowed.length === 0) {
    return { allowed: true, denied: false };
  }
  const fits = positiveAllowed.some((ap) => patternFitsAllowedEntry(norm, ap));
  return { allowed: fits, denied: false };
}

export function resolveOutTarget(rawOut, repoDir, defaultRel) {
  if (isNonEmptyString(rawOut)) {
    return resolvePathAgainst(repoDir, rawOut);
  }
  return path.join(path.resolve(repoDir), defaultRel);
}
