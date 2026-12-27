import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  DEFAULT_DESIGN_REL,
  DEFAULT_PLAN_REL,
  isNonEmptyString,
  resolveFileInput,
  toRepoRelativePosix,
} from './helpers.mjs';

export const DEFAULT_PREVIEW_HOST = '127.0.0.1';
export const DEFAULT_PREVIEW_PORT = 0;

const SAFE_URL_RE = /^https?:\/\/[^\s"'<>`]+$/i;
const STATIC_ASSET_MIME = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

function resolveSafeStaticAsset(rawUrl, assetRoot) {
  if (!assetRoot || typeof rawUrl !== 'string') return { status: 404 };
  const rawPath = rawUrl.split(/[?#]/)[0];
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return { status: 403 };
  }
  if (
    decoded.includes('\0') ||
    decoded.includes('\\') ||
    rawPath.includes('\\') ||
    /(?:^|\/)\.\.(?:\/|$)/.test(rawPath) ||
    /(?:^|\/)\.\.(?:\/|$)/.test(decoded)
  ) {
    return { status: 403 };
  }
  const rel = decoded.replace(/^\/+/, '');
  if (!rel) return { status: 404 };
  const contentType = STATIC_ASSET_MIME[path.extname(rel).toLowerCase()];
  if (!contentType) return { status: 404 };

  const candidate = path.resolve(assetRoot, rel);
  const relFromRoot = path.relative(assetRoot, candidate);
  if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    return { status: 403 };
  }
  if (!fs.existsSync(candidate)) return { status: 404 };
  let realCandidate;
  try {
    realCandidate = fs.realpathSync(candidate);
  } catch {
    return { status: 404 };
  }
  const realRel = path.relative(assetRoot, realCandidate);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
    return { status: 403 };
  }
  const st = fs.statSync(realCandidate, { throwIfNoEntry: false });
  if (!st || !st.isFile()) return { status: 404 };
  return { status: 200, filePath: realCandidate, contentType };
}

export function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHref(rawHref) {
  const href = String(rawHref || '').trim();
  if (!href) return '#';
  if (/^(https?:|mailto:|#|\/|\.\.?\/)/i.test(href)) return href;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(href)) return href;
  return '#';
}

function renderInlineMarkdown(text) {
  const codeSpans = [];
  let work = String(text ?? '').replace(/`([^`]+)`/g, (_, code) => {
    const token = `\u0000CODE${codeSpans.length}\u0000`;
    codeSpans.push(`<code>${escapeHtml(code)}</code>`);
    return token;
  });

  work = escapeHtml(work);

  work = work.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;([^&]*)&quot;)?\)/g, (_, label, href, title) => {
    const safe = escapeHtml(sanitizeHref(href.replace(/&amp;/g, '&')));
    const titleAttr = title ? ` title="${title}"` : '';
    return `<a href="${safe}"${titleAttr}>${label}</a>`;
  });
  work = work.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  work = work.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  work = work.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  work = work.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');

  return work.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeSpans[Number(idx)] || '');
}

function isTableSeparator(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((cell) => cell.trim());
}

export function renderMarkdownToHtml(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let mermaidCount = 0;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i++;
      continue;
    }

    const fenceMatch = line.match(/^\s*```([a-zA-Z0-9_-]*)\s*$/);
    if (fenceMatch) {
      const lang = (fenceMatch[1] || '').toLowerCase();
      const buf = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const codeBody = buf.join('\n');
      if (lang === 'mermaid') {
        mermaidCount++;
        out.push(
          `<div class="mermaid-card" data-mermaid-index="${mermaidCount}">` +
            `<div class="mermaid-label">Mermaid Diagram #${mermaidCount}</div>` +
            `<pre class="mermaid">${escapeHtml(codeBody)}</pre>` +
            `</div>`,
        );
      } else {
        const cls = lang ? ` class="language-${escapeHtml(lang)}"` : '';
        out.push(`<pre class="code-block"><code${cls}>${escapeHtml(codeBody)}</code></pre>`);
      }
      continue;
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      out.push(`<h${level}>${renderInlineMarkdown(headingMatch[2])}</h${level}>`);
      i++;
      continue;
    }

    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push('<hr>');
      i++;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      out.push(`<blockquote>${qLines.map((l) => renderInlineMarkdown(l)).join('<br>')}</blockquote>`);
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInlineMarkdown(h)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${rows
        .map((r) => `<tr>${headers.map((_, idx) => `<td>${renderInlineMarkdown(r[idx] || '')}</td>`).join('')}</tr>`)
        .join('')}</tbody>`;
      out.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
        i++;
      }
      out.push(`<ul>${items.map((item) => `<li>${renderInlineMarkdown(item)}</li>`).join('')}</ul>`);
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        i++;
      }
      out.push(`<ol>${items.map((item) => `<li>${renderInlineMarkdown(item)}</li>`).join('')}</ol>`);
      continue;
    }

    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i])
    ) {
      para.push(lines[i].trim());
      i++;
    }
    out.push(`<p>${renderInlineMarkdown(para.join(' '))}</p>`);
  }

  return { html: out.join('\n'), mermaidBlocks: mermaidCount };
}

function sanitizeMermaidId(raw, fallbackIdx) {
  const cleaned = String(raw || '').replace(/[^a-zA-Z0-9_]/g, '_');
  if (!cleaned || /^[0-9]/.test(cleaned)) return `s_${fallbackIdx}_${cleaned}`;
  return cleaned;
}

function escapeMermaidLabel(raw) {
  return String(raw || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, "'")
    .replace(/\r?\n/g, ' ');
}

export function buildPlanMermaid(plan) {
  const slices = Array.isArray(plan?.slices) ? plan.slices : [];
  const lines = ['flowchart TD'];
  const idMap = new Map();

  slices.forEach((slice, idx) => {
    const rawId = String(slice?.id || `slice-${idx + 1}`);
    const nodeId = sanitizeMermaidId(rawId, idx + 1);
    idMap.set(rawId, nodeId);
    const title = isNonEmptyString(slice?.title) ? slice.title.trim() : rawId;
    const label = title === rawId ? rawId : `${rawId}: ${title}`;
    lines.push(`  ${nodeId}["${escapeMermaidLabel(label)}"]`);
  });

  for (const slice of slices) {
    const toId = idMap.get(String(slice?.id || ''));
    if (!toId || !Array.isArray(slice?.depends_on)) continue;
    for (const dep of slice.depends_on) {
      const fromId = idMap.get(String(dep || '')) || sanitizeMermaidId(dep, 0);
      lines.push(`  ${fromId} --> ${toId}`);
    }
  }

  return lines.join('\n');
}

function renderPlanJsonHtml(plan, repoDir) {
  const slices = Array.isArray(plan?.slices) ? plan.slices : [];
  const mermaidSrc = buildPlanMermaid(plan);
  let mermaidBlocks = 1;

  const metaItems = [
    ['Plan ID', plan.plan_id || 'unassigned'],
    ['Contract', plan.contract_id || 'unassigned'],
    ['Schema', plan.schema_version || '1.0'],
    ['Slices', String(slices.length)],
  ]
    .map(([k, v]) => `<div class="meta-pill"><span>${escapeHtml(k)}</span><strong>${escapeHtml(v)}</strong></div>`)
    .join('');

  const sliceCards = slices
    .map((slice) => {
      const deps = Array.isArray(slice.depends_on) && slice.depends_on.length > 0 ? slice.depends_on.join(', ') : 'none';
      const paths = Array.isArray(slice.allowed_paths) ? slice.allowed_paths.join(', ') : '';
      const acRefs = Array.isArray(slice.acceptance_refs) ? slice.acceptance_refs.join(', ') : '';
      return [
        '<article class="slice-card">',
        `  <h3>${escapeHtml(slice.id || 'slice')} <small>${escapeHtml(slice.title || '')}</small></h3>`,
        slice.goal ? `  <p>${escapeHtml(slice.goal)}</p>` : '',
        '  <dl class="slice-dl">',
        `    <dt>Depends On</dt><dd>${escapeHtml(deps)}</dd>`,
        `    <dt>Allowed Paths</dt><dd><code>${escapeHtml(paths || '(none)')}</code></dd>`,
        `    <dt>Red Test</dt><dd><code>${escapeHtml(slice.red_test || '(none)')}</code></dd>`,
        `    <dt>Verify Driver</dt><dd><code>${escapeHtml(slice.verify_driver || '(none)')}</code></dd>`,
        `    <dt>Acceptance Refs</dt><dd>${escapeHtml(acRefs || '(none)')}</dd>`,
        '  </dl>',
        slice.notes ? `  <p class="slice-notes">${escapeHtml(slice.notes)}</p>` : '',
        '</article>',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');

  let designSection = '';
  if (isNonEmptyString(plan.design_path) && isNonEmptyString(repoDir)) {
    const absRepo = path.resolve(repoDir);
    const designCandidate = path.resolve(absRepo, plan.design_path);
    const relCheck = path.relative(absRepo, designCandidate);
    if (!relCheck.startsWith('..') && !path.isAbsolute(relCheck) && fs.existsSync(designCandidate) && fs.statSync(designCandidate).isFile()) {
      const designMd = fs.readFileSync(designCandidate, 'utf8');
      const renderedDesign = renderMarkdownToHtml(designMd);
      mermaidBlocks += renderedDesign.mermaidBlocks;
      designSection = `<section class="panel"><h2>Linked Design Memo (${escapeHtml(plan.design_path)})</h2>${renderedDesign.html}</section>`;
    }
  }

  const html = [
    `<section class="panel">`,
    `  <h1>Plan Preview: ${escapeHtml(plan.plan_id || 'stackpowers plan')}</h1>`,
    plan.intent ? `  <p class="intent-lead"><strong>Intent:</strong> ${escapeHtml(plan.intent)}</p>` : '',
    `  <div class="meta-grid">${metaItems}</div>`,
    `</section>`,
    `<section class="panel">`,
    `  <h2>Slice Dependency Graph</h2>`,
    `  <div class="mermaid-card" data-mermaid-index="1"><div class="mermaid-label">Mermaid DAG</div><pre class="mermaid">${escapeHtml(mermaidSrc)}</pre></div>`,
    `</section>`,
    `<section class="panel">`,
    `  <h2>Vertical Slices (${slices.length})</h2>`,
    `  <div class="slice-grid">${sliceCards}</div>`,
    `</section>`,
    designSection,
  ]
    .filter(Boolean)
    .join('\n');

  return { html, mermaidBlocks };
}

function buildHtmlShell({ title, kind, displayPath, bodyHtml, mermaidBlocks }) {
  const mermaidScript =
    mermaidBlocks > 0
      ? `<script>
(function(){
  if (window.mermaid && typeof window.mermaid.run === 'function') {
    window.mermaid.initialize({ startOnLoad: false, theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'default' });
    window.mermaid.run({ querySelector: '.mermaid' });
  }
})();
</script>`
      : '';

  return `<!doctype html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} — Stackpowers Plan Preview</title>
  <style>
    :root { --bg:#f7f8fa; --fg:#18202c; --card:#ffffff; --muted:#5a6678; --border:#dde2ea; --accent:#2563eb; --code:#eef2f7; }
    [data-theme="dark"] { --bg:#0f141c; --fg:#e6edf6; --card:#171e29; --muted:#97a5ba; --border:#2b3547; --accent:#60a5fa; --code:#1e293b; }
    * { box-sizing: border-box; }
    body { margin:0; font: 15px/1.6 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background:var(--bg); color:var(--fg); }
    header.topbar { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:12px 20px; border-bottom:1px solid var(--border); background:var(--card); position:sticky; top:0; z-index:10; }
    .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px; font-weight:600; background:var(--code); color:var(--accent); text-transform:uppercase; }
    .meta-path { color:var(--muted); font-family:ui-monospace, Consolas, monospace; font-size:13px; overflow-wrap:anywhere; }
    .actions { display:flex; gap:8px; align-items:center; }
    button, a.btn { padding:6px 12px; border-radius:6px; border:1px solid var(--border); background:var(--bg); color:var(--fg); cursor:pointer; font-size:13px; text-decoration:none; }
    main { max-width:980px; margin:24px auto; padding:0 20px 48px; }
    .panel { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:20px 24px; margin-bottom:18px; }
    h1,h2,h3 { line-height:1.25; margin-top:0; }
    code { font-family:ui-monospace, Consolas, monospace; background:var(--code); padding:1px 5px; border-radius:4px; font-size:0.9em; }
    pre.code-block, pre.mermaid { background:var(--code); padding:14px; border-radius:8px; overflow:auto; font-family:ui-monospace, Consolas, monospace; font-size:13px; }
    .mermaid-card { border:1px dashed var(--accent); border-radius:8px; padding:12px; margin:14px 0; background:var(--bg); }
    .mermaid-label { font-size:12px; font-weight:600; color:var(--accent); margin-bottom:6px; }
    .table-wrap { overflow-x:auto; margin:12px 0; }
    table { width:100%; border-collapse:collapse; font-size:14px; }
    th, td { border:1px solid var(--border); padding:8px 10px; text-align:left; vertical-align:top; }
    th { background:var(--code); }
    blockquote { border-left:3px solid var(--accent); margin:12px 0; padding:6px 14px; color:var(--muted); background:var(--bg); }
    .meta-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:10px; margin-top:12px; }
    .meta-pill { border:1px solid var(--border); border-radius:8px; padding:8px 12px; background:var(--bg); }
    .meta-pill span { display:block; font-size:11px; color:var(--muted); text-transform:uppercase; }
    .slice-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(280px, 1fr)); gap:14px; }
    .slice-card { border:1px solid var(--border); border-radius:8px; padding:14px; background:var(--bg); }
    .slice-card small { display:block; color:var(--muted); font-weight:400; font-size:13px; }
    .slice-dl { display:grid; grid-template-columns:auto 1fr; gap:4px 10px; font-size:13px; margin:10px 0 0; }
    .slice-dl dt { color:var(--muted); font-weight:600; }
    .slice-dl dd { margin:0; overflow-wrap:anywhere; }
    .slice-notes { color:var(--muted); font-size:13px; margin-top:10px; }
    .intent-lead { font-size:16px; }
  </style>
</head>
<body>
  <header class="topbar">
    <div>
      <span class="badge">${escapeHtml(kind)}</span>
      <span class="meta-path">${escapeHtml(displayPath)}</span>
    </div>
    <div class="actions">
      <a class="btn" href="/raw">Raw</a>
      <a class="btn" href="/health">JSON</a>
      <button type="button" id="theme-toggle">Toggle Theme</button>
    </div>
  </header>
  <main>
    <div class="panel">${bodyHtml}</div>
  </main>
  <script>
    (function(){
      var root = document.documentElement;
      if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) root.dataset.theme = 'dark';
      var btn = document.getElementById('theme-toggle');
      if (btn) btn.addEventListener('click', function(){ root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark'; });
    })();
  </script>
  ${mermaidScript}
</body>
</html>`;
}

export function detectPreviewKind(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  if (ext === '.mmd' || ext === '.mermaid') return 'mermaid';
  if (ext === '.json') return 'plan-json';
  return 'text';
}

export function renderPreviewDocument({ sourcePath, rawContent, kind = null, repoDir = process.cwd() }) {
  const resolvedKind = kind || detectPreviewKind(sourcePath);
  const title = path.basename(sourcePath || 'preview');
  const displayPath = repoDir ? toRepoRelativePosix(sourcePath, repoDir) : sourcePath;

  if (resolvedKind === 'html') {
    const trimmed = String(rawContent || '').trim();
    const isFullDoc = /^<!doctype\s+html/i.test(trimmed) || /<html[\s>]/i.test(trimmed);
    const mermaidBlocks = (trimmed.match(/class=["'][^"']*\bmermaid\b[^"']*["']/gi) || []).length;
    if (isFullDoc) {
      return { ok: true, kind: 'html', title, mermaid_blocks: mermaidBlocks, html: String(rawContent || '') };
    }
    return {
      ok: true,
      kind: 'html',
      title,
      mermaid_blocks: mermaidBlocks,
      html: buildHtmlShell({ title, kind: 'html', displayPath, bodyHtml: String(rawContent || ''), mermaidBlocks }),
    };
  }

  if (resolvedKind === 'markdown') {
    const rendered = renderMarkdownToHtml(rawContent);
    return {
      ok: true,
      kind: 'markdown',
      title,
      mermaid_blocks: rendered.mermaidBlocks,
      html: buildHtmlShell({
        title,
        kind: 'markdown',
        displayPath,
        bodyHtml: rendered.html,
        mermaidBlocks: rendered.mermaidBlocks,
      }),
    };
  }

  if (resolvedKind === 'mermaid') {
    const bodyHtml = `<div class="mermaid-card" data-mermaid-index="1"><div class="mermaid-label">Mermaid Diagram</div><pre class="mermaid">${escapeHtml(rawContent)}</pre></div>`;
    return {
      ok: true,
      kind: 'mermaid',
      title,
      mermaid_blocks: 1,
      html: buildHtmlShell({ title, kind: 'mermaid', displayPath, bodyHtml, mermaidBlocks: 1 }),
    };
  }

  if (resolvedKind === 'plan-json') {
    let parsed;
    try {
      parsed = JSON.parse(String(rawContent || ''));
    } catch (err) {
      return { ok: false, exitCode: 2, error: `Invalid JSON in ${sourcePath}: ${err.message}` };
    }
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.slices)) {
      const rendered = renderPlanJsonHtml(parsed, repoDir);
      return {
        ok: true,
        kind: 'plan-json',
        title: parsed.plan_id || title,
        mermaid_blocks: rendered.mermaidBlocks,
        html: buildHtmlShell({
          title: parsed.plan_id || title,
          kind: 'plan',
          displayPath,
          bodyHtml: rendered.html,
          mermaidBlocks: rendered.mermaidBlocks,
        }),
      };
    }
    const pretty = JSON.stringify(parsed, null, 2);
    return {
      ok: true,
      kind: 'json',
      title,
      mermaid_blocks: 0,
      html: buildHtmlShell({
        title,
        kind: 'json',
        displayPath,
        bodyHtml: `<pre class="code-block"><code>${escapeHtml(pretty)}</code></pre>`,
        mermaidBlocks: 0,
      }),
    };
  }

  return {
    ok: true,
    kind: 'text',
    title,
    mermaid_blocks: 0,
    html: buildHtmlShell({
      title,
      kind: 'text',
      displayPath,
      bodyHtml: `<pre class="code-block"><code>${escapeHtml(rawContent)}</code></pre>`,
      mermaidBlocks: 0,
    }),
  };
}

export function resolvePreviewSource({ repoDir = process.cwd(), filePath = null, planPath = null } = {}) {
  const absRepo = path.resolve(repoDir || process.cwd());
  if (!fs.existsSync(absRepo) || !fs.statSync(absRepo).isDirectory()) {
    return { ok: false, exitCode: 2, error: `Repository directory does not exist: ${repoDir}` };
  }

  let target = null;
  if (isNonEmptyString(filePath)) {
    target = resolveFileInput(filePath, absRepo, DEFAULT_DESIGN_REL);
  } else if (isNonEmptyString(planPath)) {
    target = resolveFileInput(planPath, absRepo, DEFAULT_PLAN_REL);
  } else {
    const defaultDesign = path.join(absRepo, DEFAULT_DESIGN_REL);
    const defaultPlan = path.join(absRepo, DEFAULT_PLAN_REL);
    if (fs.existsSync(defaultDesign)) target = defaultDesign;
    else if (fs.existsSync(defaultPlan)) target = defaultPlan;
    else {
      return {
        ok: false,
        exitCode: 2,
        error: `No preview target found (checked ${DEFAULT_DESIGN_REL} and ${DEFAULT_PLAN_REL}; pass --file or --plan)`,
      };
    }
  }

  if (!fs.existsSync(target)) {
    return { ok: false, exitCode: 2, error: `Preview file not found: ${target}` };
  }
  if (!fs.statSync(target).isFile()) {
    return { ok: false, exitCode: 2, error: `Preview path is not a file: ${target}` };
  }

  const rawContent = fs.readFileSync(target, 'utf8');
  return { ok: true, exitCode: 0, sourcePath: target, absRepo, rawContent };
}

export function openInBrowser(url, { platform = process.platform, spawnFn = spawn } = {}) {
  if (!SAFE_URL_RE.test(String(url || ''))) {
    return { ok: false, reason: 'invalid_url' };
  }
  try {
    let child;
    if (platform === 'win32') {
      child = spawnFn('cmd.exe', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } else if (platform === 'darwin') {
      child = spawnFn('open', [url], { detached: true, stdio: 'ignore' });
    } else {
      child = spawnFn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    if (child && typeof child.on === 'function') {
      child.on('error', () => {});
    }
    if (child && typeof child.unref === 'function') {
      child.unref();
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

function formatHostForUrl(host) {
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`;
  return host;
}

export async function startPlanPreviewServer({
  repoDir = process.cwd(),
  filePath = null,
  planPath = null,
  host = DEFAULT_PREVIEW_HOST,
  port = DEFAULT_PREVIEW_PORT,
  noOpen = false,
  once = false,
  dryRun = false,
  openFn = openInBrowser,
} = {}) {
  const normHost = isNonEmptyString(host) ? host.trim() : DEFAULT_PREVIEW_HOST;
  const normPort = port === undefined || port === null ? DEFAULT_PREVIEW_PORT : Number(port);
  if (!Number.isInteger(normPort) || normPort < 0 || normPort > 65535) {
    return { ok: false, exitCode: 2, error: `Invalid --port value: ${port} (expected integer 0..65535)` };
  }

  const source = resolvePreviewSource({ repoDir, filePath, planPath });
  if (!source.ok) return source;

  const rendered = renderPreviewDocument({
    sourcePath: source.sourcePath,
    rawContent: source.rawContent,
    repoDir: source.absRepo,
  });
  if (!rendered.ok) return rendered;

  const previewBytes = Buffer.byteLength(rendered.html, 'utf8');
  if (dryRun) {
    return {
      ok: true,
      exitCode: 0,
      dry_run: true,
      source_path: source.sourcePath,
      kind: rendered.kind,
      title: rendered.title,
      host: normHost,
      port: normPort,
      url: `http://${formatHostForUrl(normHost)}:${normPort}/`,
      once: Boolean(once),
      opened: false,
      mermaid_blocks: rendered.mermaid_blocks,
      html_bytes: previewBytes,
    };
  }

  let resolveClosed;
  const closedPromise = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  let servedPrimaryCount = 0;
  let closing = false;
  let server;
  const htmlAssetRoot =
    rendered.kind === 'html'
      ? fs.realpathSync(path.dirname(source.sourcePath))
      : null;

  const closeServer = ({ force = false } = {}) =>
    new Promise((resolve) => {
      if (!server || closing) {
        closedPromise.then(resolve);
        return;
      }
      closing = true;
      server.close(() => {
        resolveClosed({ served_requests: servedPrimaryCount });
        resolve({ served_requests: servedPrimaryCount });
      });
      if (force && typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      } else if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
    });

  server = http.createServer((req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, {
        'Content-Type': 'text/plain; charset=utf-8',
        Allow: 'GET, HEAD',
        'Cache-Control': 'no-store',
        ...(once ? { Connection: 'close' } : {}),
      });
      res.end('Method Not Allowed');
      return;
    }

    const reqUrl = new URL(req.url || '/', `http://${formatHostForUrl(normHost)}`);
    const pathname = reqUrl.pathname;

    if (pathname === '/favicon.ico') {
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    const commonHeaders = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(once ? { Connection: 'close' } : {}),
    };

    if (pathname === '/health' || pathname === '/api/preview') {
      const payload = JSON.stringify({
        ok: true,
        kind: rendered.kind,
        source_path: source.sourcePath,
        title: rendered.title,
        mermaid_blocks: rendered.mermaid_blocks,
        once: Boolean(once),
      });
      res.writeHead(200, { ...commonHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(method === 'HEAD' ? undefined : payload);
      return;
    }

    if (pathname === '/raw') {
      servedPrimaryCount++;
      if (once) {
        res.once('close', () => {
          closeServer();
        });
      }
      res.writeHead(200, { ...commonHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(method === 'HEAD' ? undefined : source.rawContent);
      return;
    }

    if (pathname === '/' || pathname === '/index.html') {
      servedPrimaryCount++;
      if (once) {
        res.once('close', () => {
          closeServer();
        });
      }
      res.writeHead(200, { ...commonHeaders, 'Content-Type': 'text/html; charset=utf-8' });
      res.end(method === 'HEAD' ? undefined : rendered.html);
      return;
    }

    if (htmlAssetRoot) {
      const asset = resolveSafeStaticAsset(req.url || '/', htmlAssetRoot);
      if (asset.status === 200) {
        const body = method === 'HEAD' ? undefined : fs.readFileSync(asset.filePath);
        res.writeHead(200, { ...commonHeaders, 'Content-Type': asset.contentType });
        res.end(body);
        return;
      }
      if (asset.status === 403) {
        res.writeHead(403, { ...commonHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(method === 'HEAD' ? undefined : 'Forbidden');
        return;
      }
    }

    res.writeHead(404, { ...commonHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(normPort, normHost, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  } catch (err) {
    return {
      ok: false,
      exitCode: 2,
      error: `Failed to start preview server on ${normHost}:${normPort}: ${err.message}`,
    };
  }

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : normPort;
  const actualHost = typeof addr === 'object' && addr && addr.address ? addr.address : normHost;
  const url = `http://${formatHostForUrl(actualHost)}:${actualPort}/`;

  let opened = false;
  if (!noOpen && typeof openFn === 'function') {
    const openRes = openFn(url);
    opened = Boolean(openRes && openRes.ok);
  }

  return {
    ok: true,
    exitCode: 0,
    dry_run: false,
    source_path: source.sourcePath,
    kind: rendered.kind,
    title: rendered.title,
    host: actualHost,
    port: actualPort,
    url,
    once: Boolean(once),
    opened,
    mermaid_blocks: rendered.mermaid_blocks,
    html_bytes: previewBytes,
    server,
    closedPromise,
    close: closeServer,
  };
}
