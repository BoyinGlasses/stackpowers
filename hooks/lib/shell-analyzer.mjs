import fs from 'node:fs';
import path from 'node:path';
import {
  splitShellSegments, tokenizeShellWords, unescapePosixToken, resolveCommandName, normalizeFlagToken,
  GIT_VALUE_GLOBAL_FLAGS, extractGitMergeRefs, GIT_SUB_VALUE_FLAGS, parseGitSubArgs,
  MUTATING_SHELL_EXE_RE, GIT_MUTATING_SUBCOMMANDS, MAX_WRAPPER_DEPTH, hasOutputFileRedirect,
  hasInPlaceEditFlag, skipCommandPrefixes, extractWrappedShellCommand, extractCommandSubstitutions,
  isMutatingPackageManagerCommand,
} from './shell-tokens.mjs';
import { isDefaultSensitiveRel } from './path-policy.mjs';

// E33: file operands a segment touches, so protected paths (the active
// contract, secret files) can be fenced. Over-approximates on purpose.
export const DESTRUCTIVE_SHELL_EXE_RE = /^(?:rm|del|erase|rmdir|mv|move|remove-item|move-item|rename-item)$/i;
export const COPY_SHELL_EXE_RE = /^(?:cp|copy|copy-item|install|ln|mklink|rsync)$/i;
export const NON_PATH_ARG_EXES = new Set(['echo', 'printf', 'write-output', 'write-host', 'sp', 'git']);
export const INLINE_CODE_EXES = new Set(['node', 'nodejs', 'deno', 'bun', 'python', 'python3', 'py', 'perl', 'ruby', 'php']);
export const INLINE_CODE_VALUE_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-c', '-r', '-E']);
export const NON_PATH_INLINE_LITERALS = new Set([
  'fs', 'node:fs', 'fs/promises', 'node:fs/promises', 'path', 'node:path', 'os', 'node:os',
  'shutil', 'sys', 'io', 'utf8', 'utf-8', 'ascii', 'latin1', 'base64', 'hex',
  'w', 'a', 'x', 'r', 'wb', 'ab', 'xb', 'rb', 'r+', 'w+', 'a+', '{}', '[]',
]);
export const INLINE_WRITE_API_RE =
  /(?:write(?:alltext|allbytes|filesync|file)?|append(?:filesync|file)?|rename(?:sync)?|unlink(?:sync)?|rmdir(?:sync)?|rmSync|rmtree|mkdir(?:sync)?|makedirs|\brm\b|copy(?:filesync|file)?|cpSync|truncate|replace|move|symlink|createWriteStream|dump|reviseContract|createReceipt|closeContract|Set-Content|Out-File|fs\.promises\.(?:writeFile|appendFile|copyFile|rename|unlink|rm|mkdir))|open\s*\([^)]*['"](?:>>?|[wax])(?:b|\+|b\+|\+b)?['"]|['"][wax](?:b|\+|b\+|\+b)?['"]|['"]r\+b?['"]/i;
const NULL_SINK_RE = /^(?:-|\/dev\/null|nul|\\\\\.\\nul)$/i;

function urlBasename(rawUrl) {
  if (typeof rawUrl !== 'string' || !/^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl.trim())) return null;
  try {
    const u = new URL(rawUrl.trim());
    const base = path.posix.basename(u.pathname || '');
    return base && base !== '/' && base !== '.' && base !== '..' ? base : null;
  } catch {
    return null;
  }
}

function collectCurlFileRefs(rest, push) {
  const valueFlags = new Set(['-H', '--header', '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode',
    '-X', '--request', '-u', '--user', '-A', '--user-agent', '-e', '--referer', '-b', '--cookie',
    '-F', '--form', '--json', '-w', '--write-out', '-m', '--max-time', '--connect-timeout', '-D', '--dump-header',
    '-c', '--cookie-jar', '-T', '--upload-file']);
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
    if (tok === '--') {
      urls.push(...rest.slice(i + 1));
      break;
    }
    const norm = normalizeFlagToken(tok);
    if (norm === '-o' || norm === '--output') {
      recordOutput(rest[++i]);
      continue;
    }
    if (norm.startsWith('--output=')) {
      recordOutput(norm.slice('--output='.length));
      continue;
    }
    if (norm === '-O' || norm === '--remote-name' || norm === '--remote-name-all') {
      mutated = true;
      remoteName = true;
      continue;
    }
    if (norm.startsWith('-') && !norm.startsWith('--') && norm.length > 1) {
      const chars = norm.slice(1);
      const oIdx = chars.indexOf('o');
      if (chars.includes('O')) {
        mutated = true;
        remoteName = true;
      }
      if (oIdx >= 0) {
        const attached = chars.slice(oIdx + 1);
        recordOutput(attached || rest[++i]);
        continue;
      }
      if (/^[a-zA-Z]+$/.test(chars) && valueFlags.has(`-${chars[chars.length - 1]}`)) {
        i++;
      }
      continue;
    }
    if (norm.startsWith('-o') && norm.length > 2 && !norm.startsWith('--')) {
      recordOutput(norm.slice(2));
      continue;
    }
    if (valueFlags.has(norm)) {
      i++;
      continue;
    }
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

function collectWgetFileRefs(rest, push) {
  const valueFlags = new Set(['-a', '--append-output', '-o', '--output-file', '--header', '--method',
    '--post-data', '--post-file', '--body-data', '--body-file', '-U', '--user-agent', '-t', '--tries', '-T', '--timeout']);
  let spider = false;
  let outDoc = null;
  let dirPrefix = null;
  const urls = [];
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok === '--') {
      urls.push(...rest.slice(i + 1));
      break;
    }
    const norm = normalizeFlagToken(tok);
    if (norm === '--spider') {
      spider = true;
      continue;
    }
    if (norm === '-O' || norm === '--output-document') {
      outDoc = rest[++i] ?? '';
      continue;
    }
    if (norm.startsWith('--output-document=')) {
      outDoc = norm.slice('--output-document='.length);
      continue;
    }
    if (norm === '-P' || norm === '--directory-prefix') {
      dirPrefix = rest[++i] ?? null;
      continue;
    }
    if (norm.startsWith('--directory-prefix=')) {
      dirPrefix = norm.slice('--directory-prefix='.length);
      continue;
    }
    if (norm.startsWith('-O') && norm.length > 2 && !norm.startsWith('--')) {
      outDoc = norm.slice(2);
      continue;
    }
    if (norm.startsWith('-') && !norm.startsWith('--') && norm.length > 1) {
      const chars = norm.slice(1);
      const oIdx = chars.indexOf('O');
      if (oIdx >= 0) {
        const attached = chars.slice(oIdx + 1);
        outDoc = attached || (rest[++i] ?? '');
        continue;
      }
      if (/^[a-zA-Z]+$/.test(chars) && valueFlags.has(`-${chars[chars.length - 1]}`)) i++;
      continue;
    }
    if (valueFlags.has(norm)) {
      i++;
      continue;
    }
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

function collectTarFileRefs(rest, push) {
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
    if (norm === '-x' || norm === '--extract' || norm === '--get') {
      extract = true;
      continue;
    }
    if (norm === '-C' || norm === '--directory') {
      targetDir = rest[++i] ?? null;
      continue;
    }
    if (norm.startsWith('--directory=')) {
      targetDir = norm.slice('--directory='.length);
      continue;
    }
    if (norm === '-f' || norm === '--file') {
      archive = rest[++i] ?? null;
      continue;
    }
    if (norm.startsWith('--file=')) {
      archive = norm.slice('--file='.length);
      continue;
    }
    if (/^-[a-zA-Z]+$/.test(norm) && !norm.startsWith('--')) {
      const chars = norm.slice(1);
      if (chars.includes('x')) extract = true;
      const fIdx = chars.indexOf('f');
      if (fIdx >= 0) {
        archive = chars.slice(fIdx + 1) || (rest[++i] ?? null);
        continue;
      }
      const cIdx = chars.indexOf('C');
      if (cIdx >= 0) {
        targetDir = chars.slice(cIdx + 1) || (rest[++i] ?? null);
      }
      continue;
    }
    if (!norm.startsWith('-') && !archive) archive = rest[i];
  }
  if (archive) push(archive, false);
  if (!extract) return false;
  push(targetDir || '.', true, false, { archiveExtract: true });
  return true;
}

function collectUnzipFileRefs(rest, push) {
  let readOnly = false;
  let targetDir = null;
  const archives = [];
  for (let i = 0; i < rest.length; i++) {
    const norm = normalizeFlagToken(rest[i]);
    if (norm === '--') {
      archives.push(...rest.slice(i + 1));
      break;
    }
    if (norm === '-d') {
      targetDir = rest[++i] ?? null;
      continue;
    }
    if (/^-(?:l|t|p|Z|v)$/.test(norm)) {
      readOnly = true;
      continue;
    }
    if (norm.startsWith('-')) continue;
    archives.push(rest[i]);
  }
  if (archives[0]) push(archives[0], false);
  if (readOnly || archives.length === 0) return false;
  push(targetDir || '.', true, false, { archiveExtract: true });
  return true;
}
export const GIT_FILE_WRITE_SUBCOMMANDS = new Set(['checkout', 'restore', 'rm', 'mv', 'reset', 'clean', 'apply']);
export const SEARCH_EXES = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ack', 'ag', 'findstr', 'select-string', 'sls']);

function stripOuterQuotes(val) {
  const s = String(val || '').trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

export function unescapeRefPath(raw) {
  const s = String(raw || '');
  if (!s.includes('\\')) return s;
  // Preserve Windows drive paths and obvious subdir paths unless escaping a dotfile/contract char.
  if (/^[A-Za-z]:\\/.test(s)) return s;
  if (/\.stackpowers\\[A-Za-z0-9._-]/i.test(s)) return s;
  return s.replace(/\\([A-Za-z0-9._-])/g, '$1');
}

export function extractRedirectRefs(seg) {
  const quoted = [];
  const masked = seg.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, (m) => {
    quoted.push(m.slice(1, -1));
    return `\u0000${quoted.length - 1}\u0000`;
  });
  const re = /(?<![<>=!-])(?:[0-9]+|&)?(>>|>\||>(?!=)(?!&[0-9-])|<(?![<(]))\s*([^\s;&|<>]+)/g;
  const refs = [];
  let m;
  while ((m = re.exec(masked)) !== null) {
    const target = m[2].replace(/\u0000(\d+)\u0000/g, (_, i) => quoted[Number(i)]);
    const lower = target.toLowerCase();
    if (!target || lower === '/dev/null' || lower === 'nul' || lower === '\\\\.\\nul') continue;
    refs.push({ target, write: m[1] !== '<' });
  }
  return refs;
}

export function inlineCodeLiterals(code) {
  // Collapse adjacent quoted string literals like '.stack'+'powers' before scanning paths.
  const folded = String(code || '').replace(/(['"])((?:\\.|(?!\1)[^\\])*)\1\s*\+\s*(['"])((?:\\.|(?!\3)[^\\])*)\3/g, '$1$2$4$1');
  const out = [];
  const re = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
  let m;
  while ((m = re.exec(folded)) !== null) {
    if (m[2] && !/\s/.test(m[2])) out.push(m[2]);
  }
  return out;
}

export const SELF_APPROVER_RE = /^(?:self|agent|assistant|bot|ai|auto|llm|claude|codex|agy|gemini|model)$/i;

const NODE_RUNTIME_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '--conditions', '-C',
  '--env-file', '--env-file-if-exists', '--input-type', '--redirect-warnings', '--diagnostic-dir',
  '--cpu-prof-dir', '--heap-prof-dir', '--config', '-c', '--preload', '--inspect', '--inspect-brk',
  '--title', '--max-old-space-size', '--openssl-config', '--icu-data-dir',
  '--heapsnapshot-near-heap-limit', '--test-name-pattern', '--test-reporter',
  '--test-reporter-destination', '--test-shard',
]);
const NODE_INLINE_EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print']);
const PKG_RUNNER_VALUE_FLAGS = new Set(['-p', '--package', '-c', '--call', '--shell', '--prefix', '--cwd', '--config', '--dir', '-C', '-F', '--filter', '-w', '--workspace', '--userconfig', '--cache', '--registry']);
const SP_VALUE_FLAGS = new Set([
  '--contract', '--repo', '--out', '--file', '--md-out', '--md', '--in', '--driver',
  '--approved-by', '--goal', '--intent', '--stage', '--next-step', '--verdict', '--actor',
  '--scenario', '--expected', '--observed', '--command', '--exit-status', '--id', '--prompt',
  '--endpoint', '--rigor', '--route', '--allow-paths', '--denied-paths', '--owner',
  '--emit-mermaid', '--graph', '--report', '--model', '--mermaid', '--root', '--scope',
  '--task', '--worktree', '--worktree-root', '--profile', '--surface', '--run', '--since',
  '--base', '--head', '--diff-base', '--base-dir', '--receipt', '--receipts', '--checkpoint',
  '--ledger', '--history', '--tier', '--filter', '--worker', '--reviewer', '--explorer',
  '--paths', '--note', '--reason', '--target', '--authority', '--ci',
]);
const SEARCH_VALUE_FLAGS = new Set([
  '-e', '--regexp', '-f', '--file', '-g', '--glob', '--iglob', '-t', '--type', '-T', '--type-not',
  '-m', '--max-count', '-A', '-B', '-C', '--after-context', '--before-context', '--context',
  '--color', '--colors', '--encoding', '-E', '--engine', '-j', '--threads', '--max-depth', '-d',
  '--max-filesize', '--include', '--exclude', '--exclude-dir', '--label', '--binary-files', '-D',
  '--devices', '--directories',
]);
const SECRET_SCAN_SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.stackpowers']);

function isSpBinToken(raw) {
  const tok = unescapePosixToken(String(raw || '').trim()).toLowerCase();
  return tok === 'sp' || tok === 'stackpowers' || /^stackpowers@/.test(tok) || /(?:^|[\\/])sp\.mjs$/i.test(tok);
}

function extractSpCliArgs(exe, rest) {
  if (!Array.isArray(rest)) return null;
  if (exe === 'sp') return rest;

  if (exe === 'node' || exe === 'nodejs' || exe === 'bun' || exe === 'deno') {
    for (let i = 0; i < rest.length; i++) {
      const t = normalizeFlagToken(rest[i]);
      if (t === '--') {
        if (rest[i + 1] && /(?:^|[\\/])sp\.mjs$/i.test(unescapePosixToken(rest[i + 1]))) {
          return rest.slice(i + 2);
        }
        return null;
      }
      if (NODE_INLINE_EVAL_FLAGS.has(t) || /^--(?:eval|print)=/.test(t)) return null;
      if (t.startsWith('-')) {
        if (!t.includes('=') && NODE_RUNTIME_VALUE_FLAGS.has(t)) i++;
        continue;
      }
      const lower = unescapePosixToken(t).toLowerCase();
      if ((exe === 'deno' || exe === 'bun') && lower === 'run') continue;
      if (exe === 'deno' && lower === 'eval') return null;
      if (/(?:^|[\\/])sp\.mjs$/i.test(unescapePosixToken(rest[i]))) {
        return rest.slice(i + 1);
      }
      // Fallback: an unknown runtime value flag may have preceded sp.mjs.
      for (let j = i + 1; j < rest.length; j++) {
        const prev = normalizeFlagToken(rest[j - 1]);
        if (NODE_INLINE_EVAL_FLAGS.has(prev)) break;
        if (/(?:^|[\\/])sp\.mjs$/i.test(unescapePosixToken(rest[j]))) {
          return rest.slice(j + 1);
        }
      }
      return null;
    }
    return null;
  }

  if (exe === 'npx' || exe === 'bunx') {
    for (let i = 0; i < rest.length; i++) {
      const t = normalizeFlagToken(rest[i]);
      if (t === '--') {
        if (rest[i + 1] && isSpBinToken(rest[i + 1])) return rest.slice(i + 2);
        return null;
      }
      if (t.startsWith('-')) {
        if (!t.includes('=') && PKG_RUNNER_VALUE_FLAGS.has(t)) i++;
        continue;
      }
      return isSpBinToken(rest[i]) ? rest.slice(i + 1) : null;
    }
    return null;
  }

  if (exe === 'npm' || exe === 'pnpm' || exe === 'yarn') {
    let subIdx = -1;
    let sub = '';
    for (let i = 0; i < rest.length; i++) {
      const t = normalizeFlagToken(rest[i]);
      if (t === '--') break;
      if (t.startsWith('-')) {
        if (!t.includes('=') && PKG_RUNNER_VALUE_FLAGS.has(t)) i++;
        continue;
      }
      sub = unescapePosixToken(t).toLowerCase();
      subIdx = i;
      break;
    }
    const isExecSub =
      (exe === 'npm' && (sub === 'exec' || sub === 'x')) ||
      ((exe === 'pnpm' || exe === 'yarn') && (sub === 'dlx' || sub === 'exec'));
    if (!isExecSub || subIdx < 0) return null;
    for (let i = subIdx + 1; i < rest.length; i++) {
      const t = normalizeFlagToken(rest[i]);
      if (t === '--') {
        if (rest[i + 1] && isSpBinToken(rest[i + 1])) return rest.slice(i + 2);
        return null;
      }
      if (t.startsWith('-')) {
        if (!t.includes('=') && PKG_RUNNER_VALUE_FLAGS.has(t)) i++;
        continue;
      }
      return isSpBinToken(rest[i]) ? rest.slice(i + 1) : null;
    }
    return null;
  }

  return null;
}

// Inspect direct and wrapped `sp` CLI invocations (node/nodejs/bun/deno/npx/npm exec/pnpm dlx|exec/yarn dlx|exec/bunx).
export function inspectSpCliCommand(exe, rest) {
  const args = extractSpCliArgs(exe, rest);
  if (!args || args.length === 0) return null;
  const flagValues = (names) => {
    const out = [];
    for (let i = 0; i < args.length; i++) {
      const m = /^--([a-z-]+)(?:=(.*))?$/i.exec(normalizeFlagToken(args[i]));
      if (!m || !names.includes(m[1].toLowerCase())) continue;
      const value = m[2] !== undefined ? m[2] : args[i + 1];
      if (typeof value === 'string' && value.trim() && (m[2] !== undefined || !value.startsWith('-'))) {
        out.push(value.trim());
      }
    }
    return out;
  };
  const hasFlag = (name) => args.some((raw) => {
    const m = /^--([a-z-]+)(?:=(.*))?$/i.exec(normalizeFlagToken(raw));
    if (!m || m[1].toLowerCase() !== name) return false;
    if (m[2] !== undefined) return !/^(?:false|0|no)$/i.test(m[2].trim());
    return true;
  });
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const raw = normalizeFlagToken(args[i]);
    if (raw === '--') break;
    if (raw.startsWith('-')) {
      if (!raw.includes('=') && SP_VALUE_FLAGS.has(raw.toLowerCase())) i++;
      continue;
    }
    positionals.push(unescapePosixToken(raw).toLowerCase());
    if (positionals.length >= 2) break;
  }
  const normArgs = args.map((t) => unescapePosixToken(t).toLowerCase());
  const hasSingle = (a) => positionals[0] === a;
  const hasPair = (a, b) =>
    (positionals[0] === a && positionals[1] === b) ||
    normArgs.some((t, i) => t === a && normArgs[i + 1] === b);
  const contract = flagValues(['contract'])[0] || null;
  const repo = flagValues(['repo'])[0] || null;
  const dryRun = hasFlag('dry-run');
  const joinRepo = (p) => (repo && !path.isAbsolute(p) ? path.join(repo, p).replace(/\\/g, '/') : p);
  const joinDefault = (...parts) => path.join(repo || '.', ...parts).replace(/\\/g, '/');
  const outPaths = flagValues(['out', 'file', 'md-out', 'md', 'emit-mermaid']).map(joinRepo);

  if (hasPair('contract', 'revise')) {
    return { kind: 'contract-revise', contract, repo };
  }
  if (hasPair('contract', 'close')) {
    return { kind: 'contract-close', contract, repo };
  }
  if (hasPair('evidence', 'create')) {
    return { kind: 'evidence-create', out: flagValues(['out', 'file'])[0] || null, contract, repo };
  }
  if (hasPair('contract', 'init')) {
    const paths = !dryRun
      ? (outPaths.length > 0 ? outPaths : [joinDefault('.stackpowers', 'contract.json')])
      : outPaths;
    return { kind: 'contract-init', outPaths: paths, mutates: !dryRun || paths.length > 0, contract, repo };
  }
  if (hasSingle('init')) {
    const paths = !dryRun ? [...outPaths, joinDefault('.gitignore')] : outPaths;
    return { kind: 'init', outPaths: paths, mutates: !dryRun || paths.length > 0, contract, repo };
  }
  if (hasPair('verify', 'run')) {
    return { kind: 'verify-run', outPaths, mutates: !dryRun || outPaths.length > 0, contract, repo };
  }
  if (hasPair('checkpoint', 'save')) {
    const paths = !dryRun
      ? (outPaths.length > 0 ? outPaths : [joinDefault('.stackpowers', 'checkpoint.json')])
      : outPaths;
    return { kind: 'checkpoint-save', outPaths: paths, mutates: !dryRun || paths.length > 0, contract, repo };
  }
  if (hasPair('garden', 'audit')) {
    const paths = [...outPaths];
    if (hasFlag('save') && !dryRun) {
      paths.push(joinDefault('.stackpowers', 'gardening-queue.json'));
    }
    return { kind: 'garden-audit', outPaths: paths, mutates: paths.length > 0, contract, repo };
  }
  if (
    hasPair('eval', 'run') ||
    hasPair('eval', 'baseline') ||
    hasPair('eval', 'ablate-prose') ||
    hasSingle('pr-packet') ||
    hasPair('context', 'compile') ||
    hasSingle('ketchup') ||
    hasPair('verify', 'statechart-check') ||
    hasPair('swarm', 'explore')
  ) {
    const kind = positionals.slice(0, 2).join('-') || 'sp-out';
    return { kind, outPaths, mutates: outPaths.length > 0, contract, repo };
  }
  if (hasPair('task', 'transition') || hasPair('graph', 'hold') || hasPair('graph', 'invalidate')) {
    const graphArg = flagValues(['graph'])[0];
    const paths = [...outPaths];
    if (!dryRun) {
      paths.push(graphArg ? joinRepo(graphArg) : joinDefault('.stackpowers', 'task-graph.json'));
    }
    return {
      kind: positionals.slice(0, 2).join('-') || 'graph-mutate',
      outPaths: paths,
      mutates: !dryRun || paths.length > 0,
      contract,
      repo,
    };
  }
  const swarmMutateSub = ['configure', 'prepare', 'exec', 'run', 'cancel', 'recover', 'steer', 'merge']
    .find((s) => hasPair('swarm', s));
  if (swarmMutateSub) {
    const graphArg = flagValues(['graph'])[0];
    const paths = [...outPaths];
    if (!dryRun) {
      paths.push(graphArg ? joinRepo(graphArg) : joinDefault('.stackpowers', 'task-graph.json'));
    }
    return {
      kind: `swarm-${swarmMutateSub}`,
      outPaths: paths,
      mutates: !dryRun || paths.length > 0,
      contract,
      repo,
    };
  }
  if (outPaths.length > 0) {
    return { kind: 'sp-out', outPaths, mutates: true, contract, repo };
  }
  return null;
}

// `sp contract revise` is out-of-band only: recognize every invocation
// (direct or via runtime/package wrappers) so PreToolUse denies it.
export function parseContractRevise(exe, rest) {
  const sp = inspectSpCliCommand(exe, rest);
  if (!sp || sp.kind !== 'contract-revise') return null;
  return {
    approved: false,
    contract: sp.contract,
    repo: sp.repo,
  };
}

function isUnfilteredSecretSearch(exe, rest) {
  if (!SEARCH_EXES.has(exe) || !Array.isArray(rest)) return false;
  for (const raw of rest) {
    const t = normalizeFlagToken(raw);
    if (t === '--') break;
    if (exe === 'findstr') {
      if (/^\/[a-zA-Z]+$/.test(t) && /[sS]/.test(t.slice(1))) return true;
      if (t.startsWith('-') && !t.startsWith('--') && /^-[a-zA-Z]+$/.test(t) && /[sS]/.test(t.slice(1))) return true;
      continue;
    }
    if (!t.startsWith('-') || t === '-') continue;
    const lower = t.toLowerCase();
    if (exe === 'rg') {
      if (lower === '--hidden' || lower === '--no-ignore' || lower === '--no-ignore-vcs' || lower === '--unrestricted' || t === '-.') {
        return true;
      }
      if (!t.startsWith('--') && /^-[a-zA-Z.]+$/.test(t) && (t.includes('u') || t.includes('.'))) {
        return true;
      }
    } else if (exe === 'grep' || exe === 'egrep' || exe === 'fgrep') {
      if (lower === '--recursive' || lower === '--dereference-recursive') return true;
      if (!t.startsWith('--') && /^-[a-zA-Z]+$/.test(t) && (t.includes('r') || t.includes('R'))) {
        return true;
      }
    } else if (exe === 'ack' || exe === 'ag') {
      if (lower === '--hidden' || lower === '--unrestricted' || lower === '--all-types' || lower === '--recursive') {
        return true;
      }
      if (!t.startsWith('--') && /^-[a-zA-Z]+$/.test(t) && /[uarR]/.test(t)) {
        return true;
      }
    }
  }
  return false;
}

function collectSensitiveFilesInDir(dirAbs, push) {
  let visited = 0;
  let hits = 0;
  const MAX_ENTRIES = 400;
  const MAX_DEPTH = 3;
  const MAX_HITS = 20;
  const walk = (curDir, relPrefix, depth) => {
    if (visited >= MAX_ENTRIES || hits >= MAX_HITS || depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= MAX_ENTRIES || hits >= MAX_HITS) return;
      visited++;
      const name = entry.name;
      if (entry.isDirectory() && SECRET_SCAN_SKIP_DIRS.has(name)) continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const full = path.join(curDir, name);
      if (isDefaultSensitiveRel(rel)) {
        push(full, false, false);
        hits++;
        continue;
      }
      if (entry.isDirectory() && depth < MAX_DEPTH) {
        walk(full, rel, depth + 1);
      }
    }
  };
  walk(dirAbs, '', 0);
}

function resolveWildcardScanDir(segDir, target) {
  const cleaned = unescapeRefPath(String(target || '').trim());
  let candidate = path.resolve(segDir, cleaned);
  while (/[*?]/.test(candidate)) {
    const parent = path.dirname(candidate);
    if (parent === candidate) return segDir;
    candidate = parent;
  }
  return candidate;
}

function collectUnfilteredSearchSecretRefs(exe, rest, segDir, push) {
  const isPsSearch = exe === 'select-string' || exe === 'sls';
  const isFindstr = exe === 'findstr';
  const unfiltered = isUnfilteredSecretSearch(exe, rest);
  if (!unfiltered && !isPsSearch && !isFindstr) return;

  let hasExplicitPattern = false;
  const positionals = [];
  const explicitTargets = [];
  if (isFindstr) {
    for (let i = 0; i < rest.length; i++) {
      const t = normalizeFlagToken(rest[i]);
      if (t === '--') {
        positionals.push(...rest.slice(i + 1));
        break;
      }
      if (t.startsWith('/') || (t.startsWith('-') && t !== '-')) {
        const sw = /^[/-]([a-zA-Z]):(.+)$/.exec(t);
        if (sw) {
          const key = sw[1].toLowerCase();
          const val = stripOuterQuotes(sw[2]);
          if (key === 'c' || key === 'g') hasExplicitPattern = true;
          if (key === 'd' && val) {
            for (const d of val.split(';').map((s) => stripOuterQuotes(s)).filter(Boolean)) {
              explicitTargets.push(d);
            }
          }
        }
        continue;
      }
      positionals.push(rest[i]);
    }
  } else if (isPsSearch) {
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i];
      if (t === '--') {
        positionals.push(...rest.slice(i + 1));
        break;
      }
      const pathColon = /^-(?:path|literalpath):(.+)$/i.exec(t);
      if (pathColon) {
        const val = stripOuterQuotes(pathColon[1]);
        const items = val.includes(',') ? val.split(',').map((s) => stripOuterQuotes(s)).filter(Boolean) : [val];
        explicitTargets.push(...items);
        continue;
      }
      if (/^-(?:path|literalpath)$/i.test(t) && rest[i + 1]) {
        const val = stripOuterQuotes(rest[++i]);
        const items = val.includes(',') ? val.split(',').map((s) => stripOuterQuotes(s)).filter(Boolean) : [val];
        explicitTargets.push(...items);
        continue;
      }
      if (/^-pattern:/i.test(t)) {
        hasExplicitPattern = true;
        continue;
      }
      if (/^-pattern$/i.test(t)) {
        hasExplicitPattern = true;
        if (rest[i + 1]) i++;
        continue;
      }
      if (/^-(?:context|encoding|include|exclude)$/i.test(t)) {
        if (rest[i + 1]) i++;
        continue;
      }
      if (t.startsWith('-')) continue;
      positionals.push(t);
    }
  } else {
    for (let i = 0; i < rest.length; i++) {
      const t = normalizeFlagToken(rest[i]);
      if (t === '--') {
        positionals.push(...rest.slice(i + 1));
        break;
      }
      if (t.startsWith('-') && t !== '-') {
        const eq = t.indexOf('=');
        const flag = eq > 0 ? t.slice(0, eq) : t;
        if (flag === '-e' || flag === '--regexp' || flag === '-f' || flag === '--file') {
          hasExplicitPattern = true;
        }
        if (eq < 0 && SEARCH_VALUE_FLAGS.has(flag)) {
          i++;
        }
        continue;
      }
      positionals.push(rest[i]);
    }
  }

  const posTargets = hasExplicitPattern ? positionals : positionals.slice(1);
  const scanned = new Set();
  const scanDir = (dirAbs) => {
    if (!dirAbs || scanned.has(dirAbs)) return;
    try {
      if (fs.existsSync(dirAbs) && fs.statSync(dirAbs).isDirectory()) {
        scanned.add(dirAbs);
        collectSensitiveFilesInDir(dirAbs, push);
      }
    } catch {
      // ignore unreadable dirs
    }
  };

  if (isFindstr && explicitTargets.length > 0) {
    const hasWildcardTarget = posTargets.some((t) => typeof t === 'string' && /[*?]/.test(t));
    if (unfiltered || hasWildcardTarget) {
      for (const dir of explicitTargets) {
        if (typeof dir !== 'string' || !dir.trim() || /\s/.test(dir)) continue;
        scanDir(path.resolve(segDir, unescapeRefPath(dir.trim())));
      }
    }
    return;
  }

  const allTargets = [...explicitTargets, ...posTargets];
  const dirs = allTargets.length > 0 ? allTargets : (unfiltered ? ['.'] : []);
  for (const target of dirs) {
    if (typeof target !== 'string' || !target.trim() || /\s/.test(target)) continue;
    const trimmed = target.trim();
    const isWildcard = /[*?]/.test(trimmed);
    if (!unfiltered && !isWildcard) continue;
    if (isWildcard) {
      scanDir(resolveWildcardScanDir(segDir, trimmed));
    } else {
      scanDir(path.resolve(segDir, unescapeRefPath(trimmed)));
    }
  }
}

export function collectSegmentFileRefs({ exe, rest, segDir, segMutating, fileRefs }) {
  const push = (raw, write, destructive = false, extra = null) => {
    if (typeof raw !== 'string' || !raw.trim() || /\s/.test(raw)) return;
    const cleaned = unescapeRefPath(raw.trim());
    fileRefs.push({ path: path.resolve(segDir, cleaned), write, destructive, ...(extra || {}) });
  };
  const spCmd = inspectSpCliCommand(exe, rest);
  if (spCmd) {
    if (spCmd.kind === 'contract-revise' || spCmd.kind === 'contract-close') {
      const target = spCmd.contract
        ? (spCmd.repo && !path.isAbsolute(spCmd.contract) ? path.join(spCmd.repo, spCmd.contract) : spCmd.contract)
        : path.join(spCmd.repo || '.', '.stackpowers', 'contract.json');
      push(target, true, false, {
        ...(spCmd.kind === 'contract-revise' ? { contractRevise: true } : {}),
        spBlockedKind: spCmd.kind,
      });
      return true;
    }
    if (spCmd.kind === 'evidence-create') {
      const target = spCmd.out
        ? (spCmd.repo && !path.isAbsolute(spCmd.out) ? path.join(spCmd.repo, spCmd.out) : spCmd.out)
        : path.join(spCmd.repo || '.', '.stackpowers', 'receipt.json');
      push(target, true, false, { spBlockedKind: 'evidence-create' });
      return true;
    }
    for (const outPath of spCmd.outPaths || []) {
      push(outPath, true, false);
    }
    return Boolean(spCmd.mutates || (spCmd.outPaths && spCmd.outPaths.length > 0));
  }
  if (exe === 'curl') return collectCurlFileRefs(rest, push);
  if (exe === 'wget') return collectWgetFileRefs(rest, push);
  if (exe === 'tar') return collectTarFileRefs(rest, push);
  if (exe === 'unzip') return collectUnzipFileRefs(rest, push);
  let inlineMutated = false;
  const skipIndices = new Set();
  if (exe.includes('::') && /::(?:writealltext|writeallbytes|appendalltext|appendalllines|writealllines|delete|move|copy)$/i.test(exe)) {
    inlineMutated = true;
  }
  if (INLINE_CODE_EXES.has(exe)) {
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i];
      const norm = normalizeFlagToken(tok);
      if (INLINE_CODE_VALUE_FLAGS.has(norm) && i + 1 < rest.length) {
        skipIndices.add(i + 1);
      } else if (norm.startsWith('--eval=')) {
        skipIndices.add(i);
      }
      if (!/\s/.test(tok) && !/['"`]/.test(tok)) continue;
      const writes = INLINE_WRITE_API_RE.test(tok);
      if (writes) inlineMutated = true;
      const folded = tok.replace(/(['"])((?:\\.|(?!\1)[^\\])*)\1\s*\+\s*(['"])((?:\\.|(?!\3)[^\\])*)\3/g, '$1$2$4$1');
      for (const lit of inlineCodeLiterals(tok)) {
        if (NON_PATH_INLINE_LITERALS.has(lit.toLowerCase())) continue;
        push(lit, writes);
      }
      if (/\bcreateReceipt\b/.test(folded)) {
        push(path.join('.stackpowers', 'receipt.json'), true, false, { spBlockedKind: 'evidence-create' });
      }
      if (/\bcloseContract\b/.test(folded)) {
        push(path.join('.stackpowers', 'contract.json'), true, false, { spBlockedKind: 'contract-close' });
      }
      if (/\breviseContract\b/.test(folded)) {
        push(path.join('.stackpowers', 'contract.json'), true, false, { contractRevise: true, spBlockedKind: 'contract-revise' });
      }
      if (writes && /\.stackpowers/.test(folded) && /contract\.json/.test(folded)) {
        push(path.join('.stackpowers', 'contract.json'), true);
      }
      if (writes && /rmtree|rmdir|rmSync/i.test(folded) && /\.stackpowers/.test(folded)) {
        push('.stackpowers', true, true);
      }
    }
  }
  if (exe === 'find' && rest.some((t) => /^-(?:delete|exec|execdir)$/i.test(t))) {
    const targetDirs = rest.filter((t) => !t.startsWith('-') && t !== ';');
    for (const d of targetDirs) push(d, true, true);
    return true;
  }
  if (NON_PATH_ARG_EXES.has(exe)) return inlineMutated;
  const isSearch = SEARCH_EXES.has(exe);
  const isPsSearch = exe === 'select-string' || exe === 'sls';
  const isCopy = COPY_SHELL_EXE_RE.test(exe);
  const destructive = DESTRUCTIVE_SHELL_EXE_RE.test(exe);
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    if (skipIndices.has(i)) continue;
    const tok = rest[i];
    if (tok === '--') continue;
    if (exe === 'dd' && /^(?:if|of)=/.test(tok)) {
      push(tok.slice(3), tok.startsWith('of='));
      continue;
    }
    if (exe === 'findstr' && tok.startsWith('/')) {
      const fsw = /^\/([fg]):(.+)$/i.exec(tok);
      if (fsw) {
        push(stripOuterQuotes(fsw[2]), false, false);
      }
      continue;
    }
    if (tok.startsWith('-')) {
      const eq = tok.indexOf('=');
      const colon = tok.indexOf(':');
      const hasEq = eq > 1;
      const hasPsColon =
        !hasEq &&
        colon > 1 &&
        !(colon === 2 && /^[\\/]$/.test(tok[3] || '')) &&
        !/^-[a-zA-Z][A-Za-z]:[\\/]/.test(tok);
      const sepIdx = hasEq ? eq : hasPsColon ? colon : -1;
      if (sepIdx > 1) {
        const flagLower = tok.slice(0, sepIdx).toLowerCase();
        if (isPsSearch && /^-(?:pattern|context|encoding|include|exclude)$/.test(flagLower)) {
          continue;
        }
        if (exe === 'findstr' && /^-[cd]$/.test(flagLower)) {
          continue;
        }
        const isCopySrc = isCopy && /^-(?:path|literalpath|source)$/.test(flagLower);
        const isCopyDst = isCopy && (/^-(?:destination|target|t)$/.test(flagLower) || flagLower === '--target-directory');
        const flagWrite = isCopy
          ? (isCopySrc ? false : isCopyDst ? true : (segMutating || inlineMutated))
          : (segMutating || inlineMutated);
        const rawVal = stripOuterQuotes(tok.slice(sepIdx + 1));
        const items = rawVal.includes(',')
          ? rawVal.split(',').map((s) => stripOuterQuotes(s)).filter(Boolean)
          : [rawVal];
        for (const item of items) {
          push(item, flagWrite, destructive);
        }
      }
      continue;
    }
    positionals.push({ tok, prev: rest[i - 1] || '' });
  }
  if (isSearch) {
    collectUnfilteredSearchSecretRefs(exe, rest, segDir, push);
  }
  const hasFindstrExplicitPattern = exe === 'findstr' && rest.some((t) => /^[/-][cg]:/i.test(t));
  positionals.forEach(({ tok, prev }, idx) => {
    if (isPsSearch && /^-(?:pattern|context|encoding|include|exclude)$/i.test(prev)) return;
    const isExplicitPsPath = isPsSearch && /^-(?:path|literalpath)$/i.test(prev);
    // Skip the pattern argument for grep/rg/findstr so `grep .env README.md` does not false-positive.
    if (isSearch && !isExplicitPsPath && !hasFindstrExplicitPattern && idx === 0 && positionals.length > 1) return;
    const isDest =
      /^-(?:destination|target|t)$/i.test(prev) ||
      prev === '--target-directory' ||
      (!/^-(?:path|literalpath|source)$/i.test(prev) && idx === positionals.length - 1);
    push(tok, isCopy ? isDest : (segMutating || inlineMutated), destructive);
  });
  return inlineMutated;
}

const REMOTE_MERGE_EXES = new Set([
  'gh', 'glab', 'curl', 'wget', 'xh', 'http', 'invoke-restmethod', 'invoke-webrequest', 'irm', 'iwr',
]);
const MERGE_API_URL_RE = /(?:^|\/)(?:pulls\/\d+\/merge|merge_requests\/\d+\/merge|merges)(?:$|[/?#])/i;
const GRAPHQL_URL_RE = /\/graphql(?:$|[/?#])/i;
const GRAPHQL_MERGE_MUTATION_RE = /\b(?:mergePullRequest|enablePullRequestAutoMerge)\b/;
const WRITE_HTTP_METHOD_RE = /^(?:PUT|POST|PATCH)$/i;
const READ_HTTP_METHOD_RE = /^(?:GET|HEAD)$/i;

function isRemoteMergeApiCall(exe, rest) {
  if (!REMOTE_MERGE_EXES.has(exe)) return false;
  const joined = rest.join(' ');
  const isGh = exe === 'gh' || exe === 'glab';
  const nonFlags = [];
  if (isGh) {
    const ghValueFlags = new Set([
      '-R', '--repo', '--hostname', '-X', '--method', '-f', '-F', '--field', '--raw-field',
      '-H', '--header', '--input', '--jq', '-q', '-t', '--template', '--cache', '--preview',
    ]);
    for (let j = 0; j < rest.length; j++) {
      const t = normalizeFlagToken(rest[j]);
      if (ghValueFlags.has(t) && rest[j + 1]) {
        j++;
        continue;
      }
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
      if ((norm === '-X' || lower === '--method') && rest[i + 1]) {
        method = rest[++i];
      } else if (lower.startsWith('--method=')) {
        method = norm.slice('--method='.length);
      } else if (/^-[a-zA-Z]*X([A-Za-z]+)$/.test(norm)) {
        method = norm.replace(/^-[a-zA-Z]*X/, '');
      } else if (norm === '-f' || norm === '-F' || lower === '--field' || lower === '--raw-field' || lower === '--input' ||
                 lower.startsWith('--field=') || lower.startsWith('--raw-field=') || lower.startsWith('--input=')) {
        hasData = true;
      }
      continue;
    }
    if (exe === 'curl') {
      if ((norm === '-X' || lower === '--request') && rest[i + 1]) {
        method = rest[++i];
      } else if (lower.startsWith('--request=')) {
        method = norm.slice('--request='.length);
      } else if (/^-[a-zA-Z]*X([A-Za-z]+)$/.test(norm)) {
        method = norm.replace(/^-[a-zA-Z]*X/, '');
      } else if (/^(?:-d|--data|--data-raw|--data-binary|--data-urlencode|--json|-F|--form|-T|--upload-file)(?:=|$)/.test(norm)) {
        hasData = true;
      }
      continue;
    }
    if (exe === 'wget') {
      if (lower === '--method' && rest[i + 1]) {
        method = rest[++i];
      } else if (lower.startsWith('--method=')) {
        method = norm.slice('--method='.length);
      } else if (/^--(?:post-data|post-file|body-data|body-file)(?:=|$)/.test(lower)) {
        hasData = true;
      }
      continue;
    }
    if (exe === 'xh' || exe === 'http') {
      if (!method && /^(?:GET|HEAD|POST|PUT|PATCH|DELETE)$/i.test(norm)) {
        method = norm;
      } else if (!norm.startsWith('-') && !/^https?:\/\//i.test(norm) && /^[A-Za-z_][A-Za-z0-9_-]*:?=/.test(norm)) {
        hasData = true;
      }
      continue;
    }
    if (lower === '-method' && rest[i + 1]) {
      method = rest[++i];
    } else if (lower.startsWith('-method:')) {
      method = norm.slice('-method:'.length);
    } else if (/^-(?:body|infile)$/i.test(norm)) {
      hasData = true;
    }
  }
  if (method) return WRITE_HTTP_METHOD_RE.test(method);
  return hasData && !READ_HTTP_METHOD_RE.test(method || '');
}

export function analyzeShellCommands(commandEntries, depth = 0) {
  const actions = [];
  const candidateDirs = new Set();
  const fileRefs = [];
  let hasShellMutation = false;

  for (const entry of commandEntries) {
    let curDir = path.resolve(entry.cwd);
    candidateDirs.add(curDir);

    const substituted = extractCommandSubstitutions(entry.command);
    if (substituted.inner.length > 0) {
      if (depth >= MAX_WRAPPER_DEPTH) {
        hasShellMutation = true;
      } else {
        const nested = analyzeShellCommands(substituted.inner.map((command) => ({ command, cwd: curDir })), depth + 1);
        actions.push(...nested.actions);
        fileRefs.push(...nested.fileRefs);
        for (const d of nested.candidateDirs) candidateDirs.add(d);
        if (nested.hasShellMutation) hasShellMutation = true;
      }
    }

    for (const seg of splitShellSegments(substituted.text)) {
      if (hasOutputFileRedirect(seg)) {
        hasShellMutation = true;
      }
      const rawTokens = tokenizeShellWords(seg);
      const prefix = skipCommandPrefixes(rawTokens);
      let segDir = curDir;
      for (const hop of prefix.chdirs) {
        segDir = path.resolve(segDir, hop);
        candidateDirs.add(segDir);
      }
      for (const r of extractRedirectRefs(seg)) {
        fileRefs.push({ path: path.resolve(segDir, unescapeRefPath(r.target)), write: r.write, destructive: false });
      }
      const idx = prefix.idx;
      if (prefix.splitString === null && idx >= rawTokens.length) continue;

      const exe = prefix.splitString !== null ? 'env' : resolveCommandName(rawTokens[idx]);
      const rest = rawTokens.slice(idx + 1);

      const wrapped = prefix.splitString !== null ? { inner: prefix.splitString, opaque: false } : extractWrappedShellCommand(exe, rest);
      if (wrapped) {
        if (wrapped.opaque || depth >= MAX_WRAPPER_DEPTH) {
          hasShellMutation = true;
        } else if (wrapped.inner && wrapped.inner.trim()) {
          const nested = analyzeShellCommands([{ command: wrapped.inner, cwd: segDir }], depth + 1);
          actions.push(...nested.actions);
          fileRefs.push(...nested.fileRefs);
          for (const d of nested.candidateDirs) candidateDirs.add(d);
          if (nested.hasShellMutation) hasShellMutation = true;
        }
        continue;
      }

      if (exe === 'cd' || exe === 'chdir' || exe === 'set-location' || exe === 'push-location' || exe === 'sl') {
        let dirArg = null;
        for (let j = 0; j < rest.length; j++) {
          const t = rest[j];
          if (t === '/d' || t === '/D') continue;
          const colonM = /^-(?:Path|LiteralPath):(.+)$/i.exec(t);
          if (colonM) {
            dirArg = stripOuterQuotes(colonM[1]);
            break;
          }
          if (/^-(?:Path|LiteralPath)$/i.test(t) && rest[j + 1]) {
            dirArg = stripOuterQuotes(rest[++j]);
            break;
          }
          if (!t.startsWith('-')) {
            dirArg = t;
            break;
          }
        }
        if (dirArg) {
          curDir = path.resolve(segDir, dirArg);
          candidateDirs.add(curDir);
        }
        continue;
      }

      const segMutating =
        MUTATING_SHELL_EXE_RE.test(exe) ||
        isMutatingPackageManagerCommand(exe, rest) ||
        (exe === 'sed' && hasInPlaceEditFlag(rest, true)) ||
        (exe === 'perl' && hasInPlaceEditFlag(rest, false));
      if (segMutating) {
        hasShellMutation = true;
      }
      if (collectSegmentFileRefs({ exe, rest, segDir, segMutating, fileRefs })) {
        hasShellMutation = true;
      }

      if (exe === 'git') {
        let gitCwd = segDir;
        let gitDir = segDir;
        let sub = null;
        let subIdx = -1;
        const recordGitDir = (val) => {
          const resolved = path.resolve(gitCwd, val);
          const target = path.basename(resolved) === '.git' ? path.dirname(resolved) : resolved;
          candidateDirs.add(resolved);
          candidateDirs.add(target);
          gitDir = target;
        };
        for (let j = 0; j < rest.length; j++) {
          const t = normalizeFlagToken(rest[j]);
          if (GIT_VALUE_GLOBAL_FLAGS.has(t)) {
            const val = rest[++j];
            if (t === '-C' && val) {
              gitCwd = path.resolve(gitCwd, val);
              gitDir = gitCwd;
              candidateDirs.add(gitDir);
            } else if (t === '--work-tree' && val) {
              gitDir = path.resolve(gitCwd, val);
              candidateDirs.add(gitDir);
            } else if (t === '--git-dir' && val) {
              recordGitDir(val);
            }
            continue;
          }
          if (t.startsWith('-C') && t.length > 2) {
            gitCwd = path.resolve(gitCwd, t.slice(2));
            gitDir = gitCwd;
            candidateDirs.add(gitDir);
            continue;
          }
          if (t.startsWith('--work-tree=')) {
            gitDir = path.resolve(gitCwd, t.slice('--work-tree='.length));
            candidateDirs.add(gitDir);
            continue;
          }
          if (t.startsWith('--git-dir=')) {
            const val = t.slice('--git-dir='.length);
            if (val) recordGitDir(val);
            continue;
          }
          if (t.startsWith('-')) continue;
          sub = unescapePosixToken(t).toLowerCase();
          subIdx = j;
          break;
        }
        const subArgs = subIdx >= 0 ? rest.slice(subIdx + 1) : [];
        const ddIdx = subArgs.findIndex((t) => normalizeFlagToken(t) === '--');
        const preDash = ddIdx >= 0 ? subArgs.slice(0, ddIdx) : subArgs;
        const postDash = ddIdx >= 0 ? subArgs.slice(ddIdx + 1) : [];
        // Option values (-m "--abort", -o --dry-run) are never flags.
        const { flags, positionals: prePositionals } = parseGitSubArgs(preDash, GIT_SUB_VALUE_FLAGS[sub] || new Set());
        const positionals = [...prePositionals, ...postDash];
        const isNonMutatingGit =
          flags.has('--help') ||
          flags.has('-h') ||
          (sub === 'clean' && (flags.has('-n') || flags.has('--dry-run'))) ||
          (sub === 'apply' && flags.has('--check'));
        const isRefOrPathSub = sub === 'checkout' || sub === 'reset';
        const pushGitPositional = (p, fromDashDash) => {
          if (typeof p !== 'string' || !p.trim() || /\s/.test(p)) return;
          const rawPos = p.trim();
          const refPath = sub === 'show' && rawPos.includes(':') && !/^[A-Za-z]:[\\/]/.test(rawPos)
            ? rawPos.slice(rawPos.indexOf(':') + 1)
            : rawPos;
          if (!refPath) return;
          const resolved = path.resolve(gitCwd, unescapeRefPath(refPath));
          // Avoid treating branch/commit refs (e.g. `git checkout main`) as file writes.
          if (isRefOrPathSub && !fromDashDash && !fs.existsSync(resolved)) return;
          fileRefs.push({
            path: resolved,
            write: !isNonMutatingGit && GIT_FILE_WRITE_SUBCOMMANDS.has(sub),
            destructive: !isNonMutatingGit && (sub === 'rm' || sub === 'mv' || sub === 'clean'),
          });
        };
        for (const p of prePositionals) pushGitPositional(p, false);
        for (const p of postDash) pushGitPositional(p, true);
        if (sub === 'reset' && flags.has('--hard')) {
          fileRefs.push({
            path: path.resolve(gitCwd, '.stackpowers', 'contract.json'),
            write: true,
            destructive: true,
            synthetic: true,
          });
        }
        if (flags.has('--help') || flags.has('-h')) continue;

        const pushGitWrite = (rawPath, destructive = false, extra = null) => {
          if (typeof rawPath !== 'string') return;
          const trimmed = rawPath.trim();
          if (!trimmed || NULL_SINK_RE.test(trimmed)) return;
          const resolved = path.resolve(gitCwd, unescapeRefPath(trimmed));
          fileRefs.push({ path: resolved, write: true, destructive, ...(extra || {}) });
          hasShellMutation = true;
        };

        const subValueFlags = GIT_SUB_VALUE_FLAGS[sub] || new Set();
        let hasFormatPatchOutDir = false;
        const configFiles = [];
        for (let j = 0; j < preDash.length; j++) {
          const t = normalizeFlagToken(preDash[j]);
          if (t === '--output') {
            pushGitWrite(preDash[++j]);
            continue;
          }
          if (t.startsWith('--output=')) {
            pushGitWrite(t.slice('--output='.length));
            continue;
          }
          if (sub === 'format-patch' || sub === 'am') {
            if (t === '--output-directory') {
              hasFormatPatchOutDir = true;
              pushGitWrite(preDash[++j], false, { archiveExtract: true });
              continue;
            }
            if (t.startsWith('--output-directory=')) {
              hasFormatPatchOutDir = true;
              pushGitWrite(t.slice('--output-directory='.length), false, { archiveExtract: true });
              continue;
            }
          }
          if (sub === 'archive' || sub === 'format-patch') {
            const outExtra = sub === 'format-patch' ? { archiveExtract: true } : null;
            if (t === '-o') {
              if (sub === 'format-patch') hasFormatPatchOutDir = true;
              pushGitWrite(preDash[++j], false, outExtra);
              continue;
            }
            if (t.startsWith('-o=')) {
              if (sub === 'format-patch') hasFormatPatchOutDir = true;
              pushGitWrite(t.slice(3), false, outExtra);
              continue;
            }
            if (t.startsWith('-o') && t.length > 2 && !t.startsWith('--')) {
              if (sub === 'format-patch') hasFormatPatchOutDir = true;
              pushGitWrite(t.slice(2), false, outExtra);
              continue;
            }
            if (t.startsWith('-') && !t.startsWith('--') && t.length > 1) {
              let consumed = false;
              for (let k = 1; k < t.length; k++) {
                if (t[k] === 'o') {
                  const attached = t.slice(k + 1);
                  const val = attached ? (attached.startsWith('=') ? attached.slice(1) : attached) : preDash[++j];
                  if (sub === 'format-patch') hasFormatPatchOutDir = true;
                  pushGitWrite(val, false, outExtra);
                  consumed = true;
                  break;
                }
                if (subValueFlags.has(`-${t[k]}`)) {
                  if (k === t.length - 1) j++;
                  consumed = true;
                  break;
                }
              }
              if (consumed) continue;
            }
          }
          if (sub === 'config') {
            if (t === '--file') {
              configFiles.push(preDash[++j]);
              continue;
            }
            if (t.startsWith('--file=')) {
              configFiles.push(t.slice('--file='.length));
              continue;
            }
            if (t === '-f') {
              configFiles.push(preDash[++j]);
              continue;
            }
            if (t.startsWith('-f=')) {
              configFiles.push(t.slice(3));
              continue;
            }
            if (t.startsWith('-f') && t.length > 2 && !t.startsWith('--')) {
              configFiles.push(t.slice(2));
              continue;
            }
            if (t.startsWith('-') && !t.startsWith('--') && t.length > 1) {
              let consumed = false;
              for (let k = 1; k < t.length; k++) {
                if (t[k] === 'f') {
                  const attached = t.slice(k + 1);
                  const val = attached ? (attached.startsWith('=') ? attached.slice(1) : attached) : preDash[++j];
                  configFiles.push(val);
                  consumed = true;
                  break;
                }
                if (subValueFlags.has(`-${t[k]}`)) {
                  if (k === t.length - 1) j++;
                  consumed = true;
                  break;
                }
              }
              if (consumed) continue;
            }
          }
          if (t.startsWith('--') && !t.includes('=')) {
            if (subValueFlags.has(t) || (t.length >= 4 && [...subValueFlags].some((f) => f.startsWith('--') && f.startsWith(t)))) {
              j++;
            }
            continue;
          }
          if (t.startsWith('-') && !t.startsWith('--') && t.length > 1) {
            for (let k = 1; k < t.length; k++) {
              if (subValueFlags.has(`-${t[k]}`)) {
                if (k === t.length - 1) j++;
                break;
              }
            }
          }
        }

        if (sub === 'format-patch' && !flags.has('--stdout') && !hasFormatPatchOutDir) {
          fileRefs.push({ path: gitCwd, write: true, destructive: false, archiveExtract: true });
          hasShellMutation = true;
        } else if (sub === 'bundle') {
          if (positionals[0]?.toLowerCase() === 'create' && positionals[1]) {
            pushGitWrite(positionals[1]);
          }
        } else if (sub === 'config') {
          const firstPos = positionals[0]?.toLowerCase() || '';
          const explicitRead =
            flags.has('--get') ||
            flags.has('--get-all') ||
            flags.has('--get-regexp') ||
            flags.has('--get-urlmatch') ||
            flags.has('--list') ||
            flags.has('-l') ||
            firstPos === 'get' ||
            firstPos === 'list';
          const hasReadFlag = explicitRead || flags.has('--show-origin') || flags.has('--show-scope');
          const hasMutatingFlag =
            flags.has('--add') ||
            flags.has('--replace-all') ||
            flags.has('--unset') ||
            flags.has('--unset-all') ||
            flags.has('--remove-section') ||
            flags.has('--rename-section') ||
            firstPos === 'set' ||
            firstPos === 'unset';
          const isReadOnlyConfig = hasReadFlag && !hasMutatingFlag && (positionals.length < 2 || explicitRead);
          for (const rawCfg of configFiles) {
            if (typeof rawCfg !== 'string') continue;
            const trimmed = rawCfg.trim();
            if (!trimmed || NULL_SINK_RE.test(trimmed)) continue;
            const resolved = path.resolve(gitCwd, unescapeRefPath(trimmed));
            fileRefs.push({ path: resolved, write: !isReadOnlyConfig, destructive: false });
          }
          if (!isReadOnlyConfig) {
            hasShellMutation = true;
          }
        } else if (sub === 'worktree') {
          const subAct = positionals[0]?.toLowerCase() || '';
          if (subAct === 'add' && positionals[1]) {
            pushGitWrite(positionals[1]);
          } else if (['remove', 'move', 'prune', 'repair', 'lock', 'unlock'].includes(subAct)) {
            hasShellMutation = true;
            for (const wp of positionals.slice(1)) {
              pushGitWrite(wp, subAct === 'remove');
            }
          }
        }

        if (sub === 'commit' && !flags.has('--dry-run')) {
          actions.push({ kind: 'commit', dir: gitDir });
          hasShellMutation = true;
        } else if (sub === 'push' && !flags.has('--dry-run') && !flags.has('-n')) {
          actions.push({ kind: 'push', dir: gitDir });
          hasShellMutation = true;
        } else if (
          sub === 'merge' &&
          !flags.has('--abort') &&
          !flags.has('--quit') &&
          !flags.has('--continue')
        ) {
          actions.push({ kind: 'merge', source: 'git', dir: gitDir, refs: extractGitMergeRefs(subArgs) });
          hasShellMutation = true;
        } else if (sub === 'stash') {
          const firstNonFlag = positionals[0]?.toLowerCase() || '';
          if (firstNonFlag !== 'list' && firstNonFlag !== 'show') {
            hasShellMutation = true;
          }
        } else if (sub && GIT_MUTATING_SUBCOMMANDS.has(sub)) {
          if (sub === 'clean' && (flags.has('-n') || flags.has('--dry-run'))) {
            continue;
          }
          if (sub === 'apply' && flags.has('--check')) {
            continue;
          }
          hasShellMutation = true;
        }
        continue;
      }

      if (exe === 'gh' || exe === 'glab') {
        const nonFlags = [];
        for (let j = 0; j < rest.length; j++) {
          const t = normalizeFlagToken(rest[j]);
          if ((t === '-R' || t === '--repo' || t === '--hostname') && rest[j + 1]) {
            j++;
            continue;
          }
          if (t.startsWith('-')) continue;
          nonFlags.push(unescapePosixToken(t).toLowerCase());
          if (nonFlags.length >= 2) break;
        }
        if ((exe === 'gh' && nonFlags[0] === 'pr' && nonFlags[1] === 'merge') ||
            (exe === 'glab' && nonFlags[0] === 'mr' && nonFlags[1] === 'merge')) {
          actions.push({ kind: 'merge', source: exe, dir: segDir, refs: [] });
          hasShellMutation = true;
          continue;
        }
      }
      if (isRemoteMergeApiCall(exe, rest)) {
        actions.push({ kind: 'merge', source: exe, dir: segDir, refs: [] });
        hasShellMutation = true;
      }
    }
  }

  if (fileRefs.some((r) => r.write || r.destructive)) {
    hasShellMutation = true;
  }
  return { actions, candidateDirs: [...candidateDirs], hasShellMutation, fileRefs };
}
