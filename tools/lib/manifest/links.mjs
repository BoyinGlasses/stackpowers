import fs from 'node:fs';
import path from 'node:path';
import { isPathInsideRoot, resolveInsideRoot } from './fs-helpers.mjs';

export function extractMarkdownLinks(markdown) {
  const links = [];
  const linkRe = /\[[^\]]*\]\(([^)]+)\)/g;
  let m;
  while ((m = linkRe.exec(markdown)) !== null) {
    const rawInner = m[1].trim();
    const angleMatch = rawInner.match(/^<([^>]+)>/);
    const rawTarget = angleMatch ? angleMatch[1].trim() : rawInner.split(/\s+/)[0];
    if (!rawTarget || /^(https?:|mailto:|#)/i.test(rawTarget)) continue;
    const targetWithoutAnchor = rawTarget.split('#')[0];
    if (targetWithoutAnchor) links.push(targetWithoutAnchor);
  }
  return links;
}

export function checkMarkdownLinks(
  mdFile,
  root,
  checkedPaths,
  errors,
  rootReal = fs.existsSync(root) ? fs.realpathSync.native(root) : root,
  realpathCache = null,
) {
  const mdText = fs.readFileSync(mdFile, 'utf8');
  const relSource = path.relative(root, mdFile).replace(/\\/g, '/');
  for (const target of extractMarkdownLinks(mdText)) {
    const resolvedRaw = path.resolve(path.dirname(mdFile), target);
    let decoded = target;
    try {
      decoded = decodeURIComponent(target);
    } catch {
      decoded = target;
    }
    const resolvedDecoded = path.resolve(path.dirname(mdFile), decoded);
    const resolved = fs.existsSync(resolvedDecoded) ? resolvedDecoded : resolvedRaw;
    checkedPaths.push(`${relSource} -> ${target}`);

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
