import path from 'node:path';
import { normalizeFlagToken, unescapePosixToken } from '../shell-tokens.mjs';

export const NULL_SINK_RE = /^(?:-|\/dev\/null|nul|\\\\\.\\nul)$/i;

const CURL_VALUE_FLAGS = new Set([
  '-H', '--header', '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode',
  '-X', '--request', '-u', '--user', '-A', '--user-agent', '-e', '--referer', '-b', '--cookie',
  '-F', '--form', '--json', '-w', '--write-out', '-m', '--max-time', '--connect-timeout',
  '-D', '--dump-header', '-c', '--cookie-jar', '-T', '--upload-file',
]);

const WGET_VALUE_FLAGS = new Set([
  '-a', '--append-output', '-o', '--output-file', '--header', '--method',
  '--post-data', '--post-file', '--body-data', '--body-file',
  '-U', '--user-agent', '-t', '--tries', '-T', '--timeout',
]);

const REMOTE_MERGE_EXES = new Set([
  'gh', 'glab', 'curl', 'wget', 'xh', 'http',
  'invoke-restmethod', 'invoke-webrequest', 'irm', 'iwr',
]);
const GH_API_VALUE_FLAGS = new Set([
  '-R', '--repo', '--hostname', '-X', '--method', '-f', '-F', '--field', '--raw-field',
  '-H', '--header', '--input', '--jq', '-q', '-t', '--template', '--cache', '--preview',
]);
const MERGE_API_URL_RE = /(?:^|\/)(?:pulls\/\d+\/merge|merge_requests\/\d+\/merge|merges)(?:$|[/?#])/i;
const GRAPHQL_URL_RE = /\/graphql(?:$|[/?#])/i;
const GRAPHQL_MERGE_MUTATION_RE = /\b(?:mergePullRequest|enablePullRequestAutoMerge)\b/;
const WRITE_HTTP_METHOD_RE = /^(?:PUT|POST|PATCH)$/i;
const READ_HTTP_METHOD_RE = /^(?:GET|HEAD)$/i;

export function urlBasename(rawUrl) {
  if (typeof rawUrl !== 'string' || !/^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl.trim())) return null;
  try {
    const u = new URL(rawUrl.trim());
    const base = path.posix.basename(u.pathname || '');
    return base && base !== '/' && base !== '.' && base !== '..' ? base : null;
  } catch {
    return null;
  }
}

export function collectCurlFileRefs(rest, push) {
  let mutated = false;
  let remoteName = false;
  const urls = [];
  const recordOutput = (val) => {
    if (typeof val !== 'string' || !val.trim() || NULL_SINK_RE.test(val.trim())) return;
    mutated = true;
    push(val.trim(), true);
  };
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok === '--') { urls.push(...rest.slice(i + 1)); break; }
    const norm = normalizeFlagToken(tok);
    if (norm === '-o' || norm === '--output') { recordOutput(rest[++i]); continue; }
    if (norm.startsWith('--output=')) { recordOutput(norm.slice('--output='.length)); continue; }
    if (norm === '-O' || norm === '--remote-name' || norm === '--remote-name-all') {
      mutated = true;
      remoteName = true;
      continue;
    }
    if (norm.startsWith('-') && !norm.startsWith('--') && norm.length > 1) {
      const chars = norm.slice(1);
      const oIdx = chars.indexOf('o');
      if (chars.includes('O')) { mutated = true; remoteName = true; }
      if (oIdx >= 0) {
        recordOutput(chars.slice(oIdx + 1) || rest[++i]);
        continue;
      }
      if (/^[a-zA-Z]+$/.test(chars) && CURL_VALUE_FLAGS.has(`-${chars[chars.length - 1]}`)) i++;
      continue;
    }
    if (CURL_VALUE_FLAGS.has(norm)) { i++; continue; }
    if (norm.startsWith('-')) continue;
    urls.push(tok);
  }
  if (remoteName) {
    for (const u of urls) {
      const base = urlBasename(u);
      if (base) push(base, true);
    }
  }
  return mutated;
}

export function collectWgetFileRefs(rest, push) {
  let spider = false;
  let outDoc = null;
  let dirPrefix = null;
  const urls = [];
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok === '--') { urls.push(...rest.slice(i + 1)); break; }
    const norm = normalizeFlagToken(tok);
    if (norm === '--spider') { spider = true; continue; }
    if (norm === '-O' || norm === '--output-document') { outDoc = rest[++i] ?? ''; continue; }
    if (norm.startsWith('--output-document=')) { outDoc = norm.slice('--output-document='.length); continue; }
    if (norm === '-P' || norm === '--directory-prefix') { dirPrefix = rest[++i] ?? null; continue; }
    if (norm.startsWith('--directory-prefix=')) { dirPrefix = norm.slice('--directory-prefix='.length); continue; }
    if (norm.startsWith('-O') && norm.length > 2 && !norm.startsWith('--')) { outDoc = norm.slice(2); continue; }
    if (norm.startsWith('-') && !norm.startsWith('--') && norm.length > 1) {
      const chars = norm.slice(1);
      const oIdx = chars.indexOf('O');
      if (oIdx >= 0) {
        outDoc = chars.slice(oIdx + 1) || (rest[++i] ?? '');
        continue;
      }
      if (/^[a-zA-Z]+$/.test(chars) && WGET_VALUE_FLAGS.has(`-${chars[chars.length - 1]}`)) i++;
      continue;
    }
    if (WGET_VALUE_FLAGS.has(norm)) { i++; continue; }
    if (norm.startsWith('-')) continue;
    urls.push(tok);
  }
  if (outDoc !== null) {
    if (!outDoc.trim() || NULL_SINK_RE.test(outDoc.trim())) return false;
    push(outDoc.trim(), true);
    return true;
  }
  if (spider || urls.length === 0) return false;
  for (const u of urls) {
    const base = urlBasename(u);
    if (base) push(dirPrefix ? path.join(dirPrefix, base) : base, true);
  }
  return true;
}

export function collectTarFileRefs(rest, push) {
  let extract = false;
  let targetDir = null;
  let archive = null;
  for (let i = 0; i < rest.length; i++) {
    const norm = normalizeFlagToken(rest[i]);
    if (norm === '--') break;
    if (i === 0 && !norm.startsWith('-') && /^[a-z]+$/i.test(norm) && norm.includes('x')) {
      extract = true;
      continue;
    }
    if (norm === '-x' || norm === '--extract' || norm === '--get') { extract = true; continue; }
    if (norm === '-C' || norm === '--directory') { targetDir = rest[++i] ?? null; continue; }
    if (norm.startsWith('--directory=')) { targetDir = norm.slice('--directory='.length); continue; }
    if (norm === '-f' || norm === '--file') { archive = rest[++i] ?? null; continue; }
    if (norm.startsWith('--file=')) { archive = norm.slice('--file='.length); continue; }
    if (/^-[a-zA-Z]+$/.test(norm) && !norm.startsWith('--')) {
      const chars = norm.slice(1);
      if (chars.includes('x')) extract = true;
      const fIdx = chars.indexOf('f');
      if (fIdx >= 0) { archive = chars.slice(fIdx + 1) || (rest[++i] ?? null); continue; }
      const cIdx = chars.indexOf('C');
      if (cIdx >= 0) targetDir = chars.slice(cIdx + 1) || (rest[++i] ?? null);
      continue;
    }
    if (!norm.startsWith('-') && !archive) archive = rest[i];
  }
  if (archive) push(archive, false);
  if (!extract) return false;
  push(targetDir || '.', true, false, { archiveExtract: true });
  return true;
}

export function collectUnzipFileRefs(rest, push) {
  let readOnly = false;
  let targetDir = null;
  const archives = [];
  for (let i = 0; i < rest.length; i++) {
    const norm = normalizeFlagToken(rest[i]);
    if (norm === '--') { archives.push(...rest.slice(i + 1)); break; }
    if (norm === '-d') { targetDir = rest[++i] ?? null; continue; }
    if (/^-(?:l|t|p|Z|v)$/.test(norm)) { readOnly = true; continue; }
    if (norm.startsWith('-')) continue;
    archives.push(rest[i]);
  }
  if (archives[0]) push(archives[0], false);
  if (readOnly || archives.length === 0) return false;
  push(targetDir || '.', true, false, { archiveExtract: true });
  return true;
}

export function isRemoteMergeApiCall(exe, rest) {
  if (!REMOTE_MERGE_EXES.has(exe)) return false;
  const joined = rest.join(' ');
  const isGh = exe === 'gh' || exe === 'glab';
  const nonFlags = [];
  if (isGh) {
    for (let j = 0; j < rest.length; j++) {
      const t = normalizeFlagToken(rest[j]);
      if (GH_API_VALUE_FLAGS.has(t) && rest[j + 1]) { j++; continue; }
      if (t.startsWith('-')) continue;
      nonFlags.push(unescapePosixToken(t).toLowerCase());
      if (nonFlags.length >= 2) break;
    }
    if ((nonFlags[0] === 'api' && nonFlags[1] === 'graphql') || rest.some((t) => GRAPHQL_URL_RE.test(t))) {
      if (GRAPHQL_MERGE_MUTATION_RE.test(joined)) return true;
    }
  } else if (rest.some((t) => GRAPHQL_URL_RE.test(t)) && GRAPHQL_MERGE_MUTATION_RE.test(joined)) {
    return true;
  }

  const hasMergeEndpoint = rest.some((t) => {
    if (isGh && nonFlags[0] === 'api') return MERGE_API_URL_RE.test(t);
    return /^https?:\/\//i.test(t) && MERGE_API_URL_RE.test(t);
  });
  if (!hasMergeEndpoint) return false;

  let method = null;
  let hasData = false;
  for (let i = 0; i < rest.length; i++) {
    const norm = normalizeFlagToken(rest[i]);
    const lower = norm.toLowerCase();
    if (isGh) {
      if ((norm === '-X' || lower === '--method') && rest[i + 1]) method = rest[++i];
      else if (lower.startsWith('--method=')) method = norm.slice('--method='.length);
      else if (/^-[a-zA-Z]*X([A-Za-z]+)$/.test(norm)) method = norm.replace(/^-[a-zA-Z]*X/, '');
      else if (norm === '-f' || norm === '-F' || /^--(?:field|raw-field|input)(?:=|$)/.test(lower)) hasData = true;
      continue;
    }
    if (exe === 'curl') {
      if ((norm === '-X' || lower === '--request') && rest[i + 1]) method = rest[++i];
      else if (lower.startsWith('--request=')) method = norm.slice('--request='.length);
      else if (/^-[a-zA-Z]*X([A-Za-z]+)$/.test(norm)) method = norm.replace(/^-[a-zA-Z]*X/, '');
      else if (/^(?:-d|--data|--data-raw|--data-binary|--data-urlencode|--json|-F|--form|-T|--upload-file)(?:=|$)/.test(norm)) hasData = true;
      continue;
    }
    if (exe === 'wget') {
      if (lower === '--method' && rest[i + 1]) method = rest[++i];
      else if (lower.startsWith('--method=')) method = norm.slice('--method='.length);
      else if (/^--(?:post-data|post-file|body-data|body-file)(?:=|$)/.test(lower)) hasData = true;
      continue;
    }
    if (exe === 'xh' || exe === 'http') {
      if (!method && /^(?:GET|HEAD|POST|PUT|PATCH|DELETE)$/i.test(norm)) method = norm;
      else if (!norm.startsWith('-') && !/^https?:\/\//i.test(norm) && /^[A-Za-z_][A-Za-z0-9_-]*:?=/.test(norm)) hasData = true;
      continue;
    }
    if (lower === '-method' && rest[i + 1]) method = rest[++i];
    else if (lower.startsWith('-method:')) method = norm.slice('-method:'.length);
    else if (/^-(?:body|infile)$/i.test(norm)) hasData = true;
  }
  if (method) return WRITE_HTTP_METHOD_RE.test(method);
  return hasData && !READ_HTTP_METHOD_RE.test(method || '');
}

function stripPsQuotes(val) {
  const s = String(val || '').trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

export function splitPsFlagToken(tok) {
  const norm = normalizeFlagToken(tok);
  if (!norm || !norm.startsWith('-') || norm.startsWith('--')) return null;
  const colon = norm.indexOf(':');
  const hasColon = colon > 1 && !(colon === 2 && /^[\\/]$/.test(norm[3] || '')) && !/^-[a-zA-Z][A-Za-z]:[\\/]/.test(norm);
  if (hasColon) {
    return { flag: norm.slice(0, colon).toLowerCase(), attached: stripPsQuotes(norm.slice(colon + 1)) };
  }
  return { flag: norm.toLowerCase(), attached: null };
}

export function matchPsParam(flag, canonical, minPrefix) {
  if (typeof flag !== 'string' || !flag.startsWith('-') || flag.startsWith('--')) return false;
  const name = flag.slice(1).toLowerCase();
  return name.length >= minPrefix.length && name.startsWith(minPrefix) && canonical.startsWith(name);
}

export const isPsPathFlag = (f) => matchPsParam(f, 'path', 'pa') || matchPsParam(f, 'literalpath', 'lit');
export const isPsDestFlag = (f) => matchPsParam(f, 'destinationpath', 'dest');
export const isPsOutFileFlag = (f) => matchPsParam(f, 'outfile', 'outf');
export const isPsFilePathFlag = (f) => matchPsParam(f, 'filepath', 'fi');

function pushPsItems(raw, write, push) {
  const cleaned = stripPsQuotes(raw);
  if (!cleaned) return;
  const items = cleaned.includes(',') ? cleaned.split(',').map((s) => stripPsQuotes(s)).filter(Boolean) : [cleaned];
  for (const item of items) push(item, write);
}

export function collectPsWebFileRefs(rest, push) {
  let mutated = false;
  for (let i = 0; i < rest.length; i++) {
    const parsed = splitPsFlagToken(rest[i]);
    if (!parsed) continue;
    const { flag, attached } = parsed;
    if (isPsOutFileFlag(flag)) {
      const val = attached !== null ? attached : stripPsQuotes(rest[++i] ?? '');
      if (val && !NULL_SINK_RE.test(val)) {
        push(val, true);
        mutated = true;
      }
      continue;
    }
    if (matchPsParam(flag, 'infile', 'inf')) {
      const val = attached !== null ? attached : stripPsQuotes(rest[++i] ?? '');
      if (val && !NULL_SINK_RE.test(val)) push(val, false);
    }
  }
  return mutated;
}

export function collectPsExpandArchiveRefs(rest, push) {
  let hasPath = false;
  let dest = null;
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--') { positionals.push(...rest.slice(i + 1)); break; }
    const parsed = splitPsFlagToken(rest[i]);
    if (parsed) {
      const { flag, attached } = parsed;
      if (isPsPathFlag(flag)) {
        hasPath = true;
        pushPsItems(attached !== null ? attached : (rest[++i] ?? ''), false, push);
      } else if (isPsDestFlag(flag)) {
        dest = attached !== null ? attached : stripPsQuotes(rest[++i] ?? '');
      }
      continue;
    }
    if (rest[i].startsWith('-')) continue;
    positionals.push(rest[i]);
  }
  let p = 0;
  if (!hasPath && positionals[p]) pushPsItems(positionals[p++], false, push);
  if (!dest && positionals[p]) dest = stripPsQuotes(positionals[p++]);
  push(dest || '.', true, false, { archiveExtract: true });
  return true;
}

export function collectPsCompressArchiveRefs(rest, push) {
  let hasPath = false;
  let dest = null;
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--') { positionals.push(...rest.slice(i + 1)); break; }
    const parsed = splitPsFlagToken(rest[i]);
    if (parsed) {
      const { flag, attached } = parsed;
      if (isPsPathFlag(flag)) {
        hasPath = true;
        pushPsItems(attached !== null ? attached : (rest[++i] ?? ''), false, push);
      } else if (isPsDestFlag(flag)) {
        dest = attached !== null ? attached : stripPsQuotes(rest[++i] ?? '');
      } else if (matchPsParam(flag, 'compressionlevel', 'comp') && attached === null) {
        i++;
      }
      continue;
    }
    if (rest[i].startsWith('-')) continue;
    positionals.push(rest[i]);
  }
  let p = 0;
  if (!hasPath && positionals[p]) pushPsItems(positionals[p++], false, push);
  if (!dest && positionals[p]) dest = stripPsQuotes(positionals[p++]);
  if (dest && !NULL_SINK_RE.test(dest)) push(dest, true);
  return true;
}

export function collectPsTeeFileRefs(rest, push) {
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--') {
      for (const tok of rest.slice(i + 1)) push(stripPsQuotes(tok), true);
      break;
    }
    const parsed = splitPsFlagToken(rest[i]);
    if (parsed) {
      const { flag, attached } = parsed;
      if (isPsFilePathFlag(flag) || isPsPathFlag(flag)) {
        const val = attached !== null ? attached : stripPsQuotes(rest[++i] ?? '');
        if (val && !NULL_SINK_RE.test(val)) push(val, true);
      } else if (
        (matchPsParam(flag, 'variable', 'var') ||
          matchPsParam(flag, 'encoding', 'enc') ||
          matchPsParam(flag, 'inputobject', 'inp')) &&
        attached === null
      ) {
        i++;
      }
      continue;
    }
    if (rest[i].startsWith('-')) continue;
    const val = stripPsQuotes(rest[i]);
    if (val && !NULL_SINK_RE.test(val)) push(val, true);
  }
  return true;
}
