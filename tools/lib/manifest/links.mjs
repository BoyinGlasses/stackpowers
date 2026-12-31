import fs from 'node:fs';
import path from 'node:path';
import { isPathInsideRoot, resolveInsideRoot } from './fs-helpers.mjs';

export function slugifyHeading(rawHeading) {
  return String(rawHeading || '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/[ \t]/g, '-');
}

export function extractMarkdownHeadingSlugs(markdown) {
  const slugs = new Set();
  const counts = new Map();
  let fenceChar = null;
  let fenceLen = 0;

  for (const line of String(markdown || '').split(/\r?\n/)) {
    const fenceMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      const len = fenceMatch[1].length;
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = len;
        continue;
      }
      if (ch === fenceChar && len >= fenceLen && /^[ ]{0,3}(?:`{3,}|~{3,})[ \t]*$/.test(line)) {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar) continue;

    const headingMatch = line.match(/^[ ]{0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/);
    if (headingMatch) {
      const base = slugifyHeading(headingMatch[1]);
      if (base) {
        let candidate = base;
        let idx = counts.get(base) || 0;
        if (idx > 0 || slugs.has(candidate)) {
          if (idx === 0) idx = 1;
          while (slugs.has(`${base}-${idx}`)) idx += 1;
          candidate = `${base}-${idx}`;
          counts.set(base, idx + 1);
        } else {
          counts.set(base, 1);
        }
        slugs.add(candidate);
      }
    }

    for (const anchorMatch of line.matchAll(/<a\b[^>]*\b(?:id|name)=["']([^"']+)["']/gi)) {
      const id = anchorMatch[1].trim().toLowerCase();
      if (id) slugs.add(id);
    }
  }

  return slugs;
}

export function extractMarkdownLinks(markdown) {
  const links = [];
  const linkRe = /\[[^\]]*\]\(([^)]+)\)/g;
  let fenceChar = null;
  let fenceLen = 0;

  for (const line of String(markdown || '').split(/\r?\n/)) {
    const fenceMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      const len = fenceMatch[1].length;
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = len;
        continue;
      }
      if (ch === fenceChar && len >= fenceLen && /^[ ]{0,3}(?:`{3,}|~{3,})[ \t]*$/.test(line)) {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar) continue;

    const cleanLine = line.replace(/(`+)(.*?)\1/g, '');
    linkRe.lastIndex = 0;
    let m;
    while ((m = linkRe.exec(cleanLine)) !== null) {
      const rawInner = m[1].trim();
      const angleMatch = rawInner.match(/^<([^>]+)>/);
      const rawTarget = angleMatch ? angleMatch[1].trim() : rawInner.split(/\s+/)[0];
      if (!rawTarget || /^(https?:|mailto:|tel:|data:|javascript:)/i.test(rawTarget)) continue;
      const hashIdx = rawTarget.indexOf('#');
      if (hashIdx === 0) {
        const anchor = rawTarget.slice(1);
        if (anchor) links.push({ target: '', anchor });
      } else if (hashIdx > 0) {
        const target = rawTarget.slice(0, hashIdx);
        const anchor = rawTarget.slice(hashIdx + 1);
        if (target || anchor) links.push({ target, anchor });
      } else {
        links.push({ target: rawTarget, anchor: '' });
      }
    }
  }
  return links;
}

function normalizeAnchor(anchor) {
  let decoded = anchor;
  try {
    decoded = decodeURIComponent(anchor);
  } catch {
    decoded = anchor;
  }
  return decoded.trim().toLowerCase();
}

export function checkMarkdownLinks(
  mdFile,
  root,
  checkedPaths,
  errors,
  rootReal = fs.existsSync(root) ? fs.realpathSync.native(root) : root,
  realpathCache = null,
  slugCache = null,
) {
  const mdText = fs.readFileSync(mdFile, 'utf8');
  const relSource = path.relative(root, mdFile).replace(/\\/g, '/');
  const localSlugs = slugCache || new Map();
  const getSlugs = (filePath, prefetchedText = null) => {
    const key = path.resolve(filePath);
    if (localSlugs.has(key)) return localSlugs.get(key);
    const text = prefetchedText !== null ? prefetchedText : fs.readFileSync(key, 'utf8');
    const slugs = extractMarkdownHeadingSlugs(text);
    localSlugs.set(key, slugs);
    return slugs;
  };

  for (const { target, anchor } of extractMarkdownLinks(mdText)) {
    if (!target) {
      if (!anchor) continue;
      checkedPaths.push(`${relSource} -> #${anchor}`);
      if (!getSlugs(mdFile, mdText).has(normalizeAnchor(anchor))) {
        errors.push({
          code: 'E23_BROKEN_MD_ANCHOR',
          file: relSource,
          message: `Broken markdown anchor in ${relSource}: #${anchor}`,
        });
      }
      continue;
    }

    const resolvedRaw = path.resolve(path.dirname(mdFile), target);
    let decoded = target;
    try {
      decoded = decodeURIComponent(target);
    } catch {
      decoded = target;
    }
    const resolvedDecoded = path.resolve(path.dirname(mdFile), decoded);
    const resolved = fs.existsSync(resolvedDecoded) ? resolvedDecoded : resolvedRaw;
    const displayTarget = anchor ? `${target}#${anchor}` : target;
    checkedPaths.push(`${relSource} -> ${displayTarget}`);

    if (
      !isPathInsideRoot(root, rootReal, resolvedRaw, realpathCache) ||
      !isPathInsideRoot(root, rootReal, resolved, realpathCache)
    ) {
      errors.push({
        code: 'E23_BROKEN_MD_LINK',
        file: relSource,
        message: `Markdown reference escapes bundle root in ${relSource}: ${target}`,
      });
      continue;
    }

    if (!fs.existsSync(resolved)) {
      errors.push({
        code: 'E23_BROKEN_MD_LINK',
        file: relSource,
        message: `Broken markdown reference in ${relSource}: ${target}`,
      });
      continue;
    }

    if (anchor && resolved.toLowerCase().endsWith('.md') && fs.statSync(resolved).isFile()) {
      if (!getSlugs(resolved).has(normalizeAnchor(anchor))) {
        errors.push({
          code: 'E23_BROKEN_MD_ANCHOR',
          file: relSource,
          message: `Broken markdown anchor in ${relSource}: ${displayTarget}`,
        });
      }
    }
  }
}

function isRemoteSourceRef(ref) {
  return /^(https?:\/\/|git@|github:|npm:)/i.test(ref);
}

export function validateMarketplaceSources(market, root, rootReal, fileLabel, checkedPaths, errors) {
  if (!market || typeof market !== 'object' || !Array.isArray(market.plugins)) return;
  for (const plugin of market.plugins) {
    if (!plugin || typeof plugin !== 'object') continue;
    const src = plugin.source;
    const candidate =
      typeof src === 'string'
        ? src
        : src && typeof src === 'object'
          ? src.path ||
            (typeof src.url === 'string' && !isRemoteSourceRef(src.url) ? src.url : null)
          : null;
    if (typeof candidate === 'string' && candidate.trim() && !isRemoteSourceRef(candidate.trim())) {
      const trimmed = candidate.trim();
      checkedPaths.push(`${fileLabel}:${trimmed}`);
      const resolved = resolveInsideRoot(root, trimmed);
      if (!isPathInsideRoot(root, rootReal, resolved) || !fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        errors.push({
          code: 'E23_BROKEN_MARKETPLACE_SOURCE',
          file: fileLabel,
          message: `Marketplace plugin "${plugin.name || '?'}" local source must resolve to an existing directory: ${trimmed}`,
        });
      }
    }
  }
}
