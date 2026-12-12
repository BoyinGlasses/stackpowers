import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);

const READ_ONLY_ENDPOINTS = new Set(['explain', 'plan', 'review']);
const VERIFIED_ENDPOINTS = new Set(['implement-and-verify', 'accepted', 'merge-ready', 'merged', 'deployed']);
const NON_CONTINUABLE_STOP_REASONS = new Set([
  'ERROR',
  'USER_CANCELED',
  'USER_CANCELLED',
  'MAX_INVOCATIONS',
  'MAX_FORCED_INVOCATIONS',
  'MAX_TOKEN_BUDGET_EXCEEDED',
  'TERMINAL_STEP_TYPE',
  'TERMINAL_CUSTOM_HOOK',
]);

function shouldBypassStopGate(host, input) {
  if (input?.stop_hook_active === true || input?.continuationActive === true) return true;
  if (host === 'agy') {
    if (input?.fullyIdle === false) return true;
    if (typeof input?.error === 'string' && input.error.trim().length > 0) return true;
  }
  if (typeof input?.terminationReason === 'string' && input.terminationReason.trim()) {
    const normReason = input.terminationReason.trim().toUpperCase().replace(/^EXECUTOR_TERMINATION_REASON_/, '');
    if (NON_CONTINUABLE_STOP_REASONS.has(normReason)) return true;
  }
  return false;
}

function writeAndExit(payloadObj) {
  const text = `${JSON.stringify(payloadObj)}\n`;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    process.exit(0);
  };
  process.stdout.on('error', () => finish());
  const timer = setTimeout(finish, 150);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    process.stdout.write(text, () => {
      clearTimeout(timer);
      finish();
    });
  } catch {
    clearTimeout(timer);
    finish();
  }
}

export function detectHost(argv = process.argv, env = process.env) {
  if (argv.includes('--codex')) return 'codex';
  if (argv.includes('--opencode') || env.OPENCODE_PLUGIN_ROOT) {
    return 'opencode';
  }
  if (argv.includes('--agy') || env.AGY_PLUGIN_ROOT || globalThis.__STACKPOWERS_AGY_HOOK__) {
    return 'agy';
  }
  return 'claude';
}

function extractHookCwd(input, fallbackCwd) {
  for (const key of ['cwd', 'directory', 'workspacePath']) {
    const val = input?.[key];
    if (typeof val === 'string' && val.trim()) return path.resolve(val.trim());
  }
  if (Array.isArray(input?.workspacePaths) && typeof input.workspacePaths[0] === 'string' && input.workspacePaths[0].trim()) {
    return path.resolve(input.workspacePaths[0].trim());
  }
  return path.resolve(fallbackCwd || process.cwd());
}

function unwrapMcpMetaTool(toolName, rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  if (!/^(?:call_mcp_tool|mcp_call_tool)$/i.test(toolName)) {
    return { toolName, args };
  }
  const innerTool = String(args.ToolName ?? args.tool_name ?? args.toolName ?? args.name ?? '').trim();
  if (!innerTool) return { toolName, args };
  let innerArgs = args.Arguments ?? args.arguments ?? {};
  if (typeof innerArgs === 'string' && innerArgs.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(innerArgs);
      if (parsed && typeof parsed === 'object') innerArgs = parsed;
    } catch {
      innerArgs = {};
    }
  }
  const server = String(args.ServerName ?? args.server_name ?? args.serverName ?? 'mcp').trim();
  const normalized = /^mcp_/i.test(innerTool) ? innerTool : `mcp_${server}_${innerTool}`;
  return { toolName: normalized, args: innerArgs && typeof innerArgs === 'object' ? innerArgs : {} };
}

export function extractHookToolAndArgs(input) {
  if (input?.toolCall && typeof input.toolCall === 'object') {
    const tName = String(input.toolCall.name || '').trim();
    const tArgs = input.toolCall.args && typeof input.toolCall.args === 'object' ? input.toolCall.args : {};
    return unwrapMcpMetaTool(tName, tArgs);
  }
  const tName = String(input?.tool_name ?? input?.toolName ?? input?.tool ?? '').trim();
  const tArgs =
    (input?.tool_input && typeof input.tool_input === 'object' && input.tool_input) ||
    (input?.toolInput && typeof input.toolInput === 'object' && input.toolInput) ||
    (input?.args && typeof input.args === 'object' && input.args) ||
    (input?.input && typeof input.input === 'object' && input.input) ||
    (typeof input?.command === 'string' ? { command: input.command } : {});
  return unwrapMcpMetaTool(tName, tArgs);
}

// Codex reports both Bash and apply_patch as tool_input.command. Never
// interpret a patch body (e.g. a line of shell documentation) as a shell.
function nativeCodexTool(input) {
  const tool = extractHookToolAndArgs(input);
  if (tool.toolName !== 'apply_patch') return tool;
  const patch = typeof tool.args.command === 'string' ? tool.args.command : '';
  const edits = [];
  for (const line of patch.split(/\r?\n/)) {
    const header = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/.exec(line);
    if (header) edits.push({ path: header[1].trim() });
  }
  return { toolName: tool.toolName, args: { edits } };
}

function isFileWriteToolName(toolName) {
  if (!toolName) return false;
  return (
    /^(?:Edit|MultiEdit|Write|NotebookEdit|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|delete_file|remove_file|move_file|rename_file|patch|apply_patch)$/i.test(
      toolName,
    ) || /apply_edits$/i.test(toolName)
  );
}

function extractTargetWritePaths(args, baseDir) {
  const paths = [];
  for (const key of ['file_path', 'filePath', 'path', 'Path', 'TargetFile', 'target_file']) {
    if (typeof args?.[key] === 'string' && args[key].trim()) {
      paths.push(path.resolve(baseDir, args[key].trim()));
    }
  }
  if (Array.isArray(args?.edits)) {
    for (const item of args.edits) {
      if (typeof item?.path === 'string' && item.path.trim()) {
        paths.push(path.resolve(baseDir, item.path.trim()));
      }
    }
  }
  return paths;
}

function isDeferredWorkFile(absPath, repoRoot) {
  const rel = path.relative(repoRoot, absPath).replace(/\\/g, '/');
  return rel === '.stackpowers/deferred-work.md' || rel === 'deferred-work.md';
}

function resolveLinkedWorktreeMainRoot(worktreeDir) {
  try {
    const dotGit = path.join(worktreeDir, '.git');
    const st = fs.statSync(dotGit);
    if (!st.isFile()) return null;
    const raw = fs.readFileSync(dotGit, 'utf8');
    const match = raw.match(/^\s*gitdir:\s*(.+?)\s*$/im);
    if (!match) return null;
    const gitDir = path.resolve(worktreeDir, match[1].trim());
    const commonDirFile = path.join(gitDir, 'commondir');
    let commonDir = gitDir;
    if (fs.existsSync(commonDirFile)) {
      const commonRel = fs.readFileSync(commonDirFile, 'utf8').trim();
      if (commonRel) {
        commonDir = path.resolve(gitDir, commonRel);
      }
    }
    const candidateRoot = path.dirname(commonDir);
    if (candidateRoot && candidateRoot !== worktreeDir && fs.existsSync(path.join(candidateRoot, '.stackpowers', 'contract.json'))) {
      return candidateRoot;
    }
    return null;
  } catch {
    return null;
  }
}

export function findContractRepoRoot(startDir) {
  if (!startDir) return null;
  let cur = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(cur, '.stackpowers', 'contract.json'))) {
      return cur;
    }
    if (fs.existsSync(path.join(cur, '.git'))) {
      return resolveLinkedWorktreeMainRoot(cur);
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function splitShellSegments(cmdText) {
  const segments = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < cmdText.length; i++) {
    const ch = cmdText[i];
    const next = cmdText[i + 1];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote !== "'" && i + 1 < cmdText.length) {
        cur += cmdText[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < cmdText.length) {
      cur += ch + cmdText[++i];
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n' || ch === '\r') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function tokenizeShellWords(segment) {
  const words = [];
  let cur = '';
  let hasToken = false;
  let quote = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      hasToken = true;
      if (ch === '\\' && quote === '"' && i + 1 < segment.length && (segment[i + 1] === '"' || segment[i + 1] === '\\')) {
        cur += segment[++i];
        continue;
      }
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        words.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length && /[\s"'\\]/.test(segment[i + 1])) {
      cur += segment[++i];
      hasToken = true;
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) words.push(cur);
  return words;
}

const GIT_VALUE_GLOBAL_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
]);

const GIT_MERGE_VALUE_FLAGS = new Set([
  '-m',
  '--message',
  '-F',
  '--file',
  '-s',
  '--strategy',
  '-X',
  '--strategy-option',
  '--cleanup',
  '--into-name',
]);

function extractGitMergeRefs(subArgs) {
  const refs = [];
  for (let j = 0; j < subArgs.length; j++) {
    const t = subArgs[j];
    if (t === '--') {
      for (let k = j + 1; k < subArgs.length; k++) {
        if (subArgs[k]) refs.push(subArgs[k]);
      }
      break;
    }
    if (GIT_MERGE_VALUE_FLAGS.has(t)) {
      j++;
      continue;
    }
    if (/^-(?:m|F|s|X).+/.test(t) || t.startsWith('-')) {
      continue;
    }
    refs.push(t);
  }
  return refs;
}

export function analyzeShellCommands(commandEntries) {
  const actions = [];
  const candidateDirs = new Set();
  let hasShellMutation = false;

  for (const entry of commandEntries) {
    let curDir = path.resolve(entry.cwd);
    candidateDirs.add(curDir);

    for (const seg of splitShellSegments(entry.command)) {
      if (/(?:^|\s)(?:>>?|2>>?)\s*\S/.test(seg.replace(/(["'])(?:\\.|(?!\1).)*\1/g, '""'))) {
        hasShellMutation = true;
      }
      const rawTokens = tokenizeShellWords(seg);
      let idx = 0;
      while (idx < rawTokens.length) {
        const tok = rawTokens[idx];
        if (tok === '&' || tok === 'env' || tok === 'command' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
          idx++;
          continue;
        }
        break;
      }
      if (idx >= rawTokens.length) continue;

      const exe = path.basename(rawTokens[idx]).toLowerCase().replace(/\.exe$/, '');
      const rest = rawTokens.slice(idx + 1);

      if (exe === 'cd' || exe === 'chdir' || exe === 'set-location' || exe === 'push-location' || exe === 'sl') {
        let dirArg = null;
        for (let j = 0; j < rest.length; j++) {
          const t = rest[j];
          if (t === '/d' || t === '/D') continue;
          if (/^-(?:Path|LiteralPath)$/i.test(t) && rest[j + 1]) {
            dirArg = rest[++j];
            break;
          }
          if (!t.startsWith('-')) {
            dirArg = t;
            break;
          }
        }
        if (dirArg) {
          curDir = path.resolve(curDir, dirArg);
          candidateDirs.add(curDir);
        }
        continue;
      }

      if (/^(?:rm|del|erase|rmdir|mv|move|cp|copy|tee|set-content|add-content|out-file|remove-item|new-item)$/i.test(exe)) {
        hasShellMutation = true;
      }

      if (exe === 'git') {
        let gitDir = curDir;
        let sub = null;
        let subIdx = -1;
        for (let j = 0; j < rest.length; j++) {
          const t = rest[j];
          if (GIT_VALUE_GLOBAL_FLAGS.has(t)) {
            const val = rest[++j];
            if ((t === '-C' || t === '--work-tree') && val) {
              gitDir = path.resolve(gitDir, val);
              candidateDirs.add(gitDir);
            }
            continue;
          }
          if (t.startsWith('-C') && t.length > 2) {
            gitDir = path.resolve(gitDir, t.slice(2));
            candidateDirs.add(gitDir);
            continue;
          }
          if (t.startsWith('--work-tree=')) {
            gitDir = path.resolve(gitDir, t.slice('--work-tree='.length));
            candidateDirs.add(gitDir);
            continue;
          }
          if (t.startsWith('-')) continue;
          sub = t.toLowerCase();
          subIdx = j;
          break;
        }
        const subArgs = subIdx >= 0 ? rest.slice(subIdx + 1) : [];
        if (sub === 'commit' && !subArgs.includes('--dry-run')) {
          actions.push({ kind: 'commit', dir: gitDir });
          hasShellMutation = true;
        } else if (sub === 'push' && !subArgs.includes('--dry-run') && !subArgs.includes('-n')) {
          actions.push({ kind: 'push', dir: gitDir });
          hasShellMutation = true;
        } else if (
          sub === 'merge' &&
          !subArgs.includes('--abort') &&
          !subArgs.includes('--quit') &&
          !subArgs.includes('--continue')
        ) {
          actions.push({ kind: 'merge', source: 'git', dir: gitDir, refs: extractGitMergeRefs(subArgs) });
          hasShellMutation = true;
        }
        continue;
      }

      if (exe === 'gh') {
        const nonFlags = [];
        for (let j = 0; j < rest.length; j++) {
          const t = rest[j];
          if ((t === '-R' || t === '--repo' || t === '--hostname') && rest[j + 1]) {
            j++;
            continue;
          }
          if (t.startsWith('-')) continue;
          nonFlags.push(t.toLowerCase());
          if (nonFlags.length >= 2) break;
        }
        if (nonFlags[0] === 'pr' && nonFlags[1] === 'merge') {
          actions.push({ kind: 'merge', source: 'gh', dir: curDir, refs: [] });
          hasShellMutation = true;
        }
      }
    }
  }

  return { actions, candidateDirs: [...candidateDirs], hasShellMutation };
}

function parseEventFlag(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--event' && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith('--event=')) return argv[i].slice('--event='.length);
  }
  return null;
}

function readStdinJsonSync() {
  if (process.stdin.isTTY) return {};
  try {
    const chunks = [];
    const buf = Buffer.alloc(4096);
    while (true) {
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(0, buf, 0, buf.length, null);
      } catch (err) {
        if (err && (err.code === 'EAGAIN' || err.code === 'EOF')) break;
        break;
      }
      if (bytesRead <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      if (chunks.length > 64) break;
    }
    if (chunks.length === 0) return {};
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

const RECEIPT_FILE_RE = /(?:receipt|evidence).*\.json$/i;

function resolveRepoGitHead(repoDir) {
  if (!repoDir) return null;
  const absRepo = path.resolve(repoDir);
  try {
    const dotGit = path.join(absRepo, '.git');
    if (fs.existsSync(dotGit)) {
      const st = fs.statSync(dotGit);
      let gitDir = null;
      let commonDir = null;
      if (st.isDirectory()) {
        gitDir = dotGit;
        commonDir = dotGit;
      } else if (st.isFile()) {
        const raw = fs.readFileSync(dotGit, 'utf8');
        const match = raw.match(/^\s*gitdir:\s*(.+?)\s*$/im);
        if (match) {
          gitDir = path.resolve(absRepo, match[1].trim());
          commonDir = gitDir;
          const commonFile = path.join(gitDir, 'commondir');
          if (fs.existsSync(commonFile)) {
            const rel = fs.readFileSync(commonFile, 'utf8').trim();
            if (rel) commonDir = path.resolve(gitDir, rel);
          }
        }
      }
      if (gitDir) {
        const headRaw = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
        if (/^[0-9a-f]{40,64}$/i.test(headRaw)) return headRaw;
        if (headRaw.startsWith('ref:')) {
          const refRel = headRaw.slice(4).trim();
          for (const base of [gitDir, commonDir]) {
            if (!base) continue;
            const refPath = path.join(base, refRel);
            if (fs.existsSync(refPath)) {
              const sha = fs.readFileSync(refPath, 'utf8').trim();
              if (/^[0-9a-f]{40,64}$/i.test(sha)) return sha;
            }
          }
        }
      }
    }
  } catch {
    // fall through to git rev-parse
  }
  try {
    const out = execFileSync('git', ['-C', absRepo, 'rev-parse', '--verify', '--quiet', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      shell: false,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function loadTaskGraphSafe(repoDir) {
  if (!repoDir) return null;
  const graphPath = path.join(repoDir, '.stackpowers', 'task-graph.json');
  if (!fs.existsSync(graphPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function resolveReceiptBaseDir(receiptPath, fallbackRepoDir) {
  if (!receiptPath) return fallbackRepoDir;
  const norm = path.resolve(receiptPath);
  const marker = `${path.sep}.stackpowers${path.sep}`;
  const idx = norm.lastIndexOf(marker);
  if (idx > 0) {
    return norm.slice(0, idx);
  }
  return fallbackRepoDir;
}

const DAG_MERGEABLE_STATES = new Set(['ACCEPTED', 'MERGE_READY', 'MERGED']);
const DAG_REMAINING_WAVE_STATES = new Set(['PENDING', 'READY', 'RUNNING', 'BLOCKED', 'NEEDS_DECISION']);

function isCommitAncestor(repoDir, ancestorSha, descendantRef) {
  if (!repoDir || typeof ancestorSha !== 'string' || typeof descendantRef !== 'string') return false;
  const anc = ancestorSha.trim();
  const desc = descendantRef.trim();
  if (!anc || !desc || anc.startsWith('-') || desc.startsWith('-')) return false;
  try {
    execFileSync('git', ['-C', path.resolve(repoDir), 'merge-base', '--is-ancestor', `${anc}^{commit}`, `${desc}^{commit}`], {
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 3000,
      shell: false,
    });
    return true;
  } catch {
    return false;
  }
}

async function isDagWaveBoundaryStopAllowed(repoRoot, contract) {
  const graph = loadTaskGraphSafe(repoRoot);
  if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) {
    return false;
  }
  if (graph.hold?.active === true) {
    return true;
  }

  const completedNodes = [];
  const remainingNodes = [];
  for (const node of graph.nodes) {
    const st = node?.state;
    if (DAG_MERGEABLE_STATES.has(st)) {
      completedNodes.push(node);
    } else if (DAG_REMAINING_WAVE_STATES.has(st)) {
      remainingNodes.push(node);
    } else {
      return false;
    }
  }

  if (completedNodes.length === 0 || remainingNodes.length === 0) {
    return false;
  }

  const { probeRepoCleanliness, validateReceipt } = await import('../tools/lib/evidence.mjs');
  if (probeRepoCleanliness(repoRoot).dirty) {
    return false;
  }

  const trunkRef =
    typeof graph.integration_branch === 'string' && graph.integration_branch.trim()
      ? graph.integration_branch.trim()
      : 'HEAD';

  for (const node of completedNodes) {
    if (Array.isArray(node.invalidated_by) && node.invalidated_by.length > 0) {
      return false;
    }
    const ctx = resolveDagNodeContext(node, repoRoot, contract);
    if (!ctx.receipt || ctx.receipt.verdict !== 'PASS') {
      return false;
    }
    const val = validateReceipt(ctx.receipt, { baseDir: ctx.receiptBaseDir });
    if (!val.valid) {
      return false;
    }
    const receiptSha = typeof ctx.receipt?.artifact?.identity === 'string' ? ctx.receipt.artifact.identity.trim() : '';
    if (!/^[0-9a-f]{7,64}$/i.test(receiptSha)) {
      return false;
    }
    const branch = typeof node.branch === 'string' ? node.branch.trim() : '';
    const branchSha = branch ? resolveGitCommitSha(ctx.wtDir || repoRoot, `refs/heads/${branch}`) : null;
    const matchesBranch = Boolean(branchSha && receiptSha === branchSha);
    const mergedIntoTrunk =
      isCommitAncestor(repoRoot, receiptSha, trunkRef) ||
      (trunkRef !== 'HEAD' && isCommitAncestor(repoRoot, receiptSha, 'HEAD'));
    if (!matchesBranch && !mergedIntoTrunk) {
      return false;
    }
  }

  return true;
}

function resolveGitCommitSha(repoDir, refExpr) {
  if (!repoDir || typeof refExpr !== 'string') return null;
  const trimmed = refExpr.trim();
  if (!trimmed || trimmed.startsWith('-')) return null;
  try {
    const out = execFileSync('git', ['-C', path.resolve(repoDir), 'rev-parse', '--verify', '--quiet', `${trimmed}^{commit}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      shell: false,
    }).trim();
    return /^[0-9a-f]{40,64}$/i.test(out) ? out : null;
  } catch {
    return null;
  }
}

function resolveDagNodeContext(node, repoRoot, fallbackContract) {
  let wtDir = null;
  if (typeof node?.worktree === 'string' && node.worktree.trim()) {
    const candidate = path.isAbsolute(node.worktree.trim())
      ? path.resolve(node.worktree.trim())
      : path.resolve(repoRoot, node.worktree.trim());
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        wtDir = candidate;
      }
    } catch {
      wtDir = null;
    }
  }

  let receiptPath = null;
  let receipt = null;
  if (typeof node?.evidence_ref === 'string' && node.evidence_ref.trim()) {
    const evRef = node.evidence_ref.trim();
    const candidates = path.isAbsolute(evRef)
      ? [path.resolve(evRef)]
      : [path.resolve(repoRoot, evRef), ...(wtDir ? [path.resolve(wtDir, evRef)] : [])];
    for (const c of candidates) {
      try {
        if (fs.existsSync(c) && fs.statSync(c).isFile()) {
          receiptPath = c;
          receipt = JSON.parse(fs.readFileSync(c, 'utf8'));
          break;
        }
      } catch {
        receipt = null;
      }
    }
  }

  let receiptBaseDir = resolveReceiptBaseDir(receiptPath, wtDir || repoRoot);
  const firstArt = Array.isArray(receipt?.artifacts) && typeof receipt.artifacts[0] === 'string' ? receipt.artifacts[0].trim() : '';
  if (firstArt && !path.isAbsolute(firstArt)) {
    if (wtDir && !fs.existsSync(path.resolve(receiptBaseDir, firstArt)) && fs.existsSync(path.resolve(wtDir, firstArt))) {
      receiptBaseDir = wtDir;
    } else if (!fs.existsSync(path.resolve(receiptBaseDir, firstArt)) && fs.existsSync(path.resolve(repoRoot, firstArt))) {
      receiptBaseDir = repoRoot;
    }
  }

  let nodeContract = fallbackContract;
  if (typeof node?.contract_ref === 'string' && node.contract_ref.trim()) {
    const cRef = node.contract_ref.trim();
    // Always prioritize control-plane repoRoot over worker wtDir so workers cannot tamper with contract authority.
    const candidates = path.isAbsolute(cRef)
      ? [path.resolve(cRef)]
      : [path.resolve(repoRoot, cRef), ...(wtDir ? [path.resolve(wtDir, cRef)] : [])];
    for (const c of candidates) {
      try {
        if (fs.existsSync(c) && fs.statSync(c).isFile()) {
          const parsed = JSON.parse(fs.readFileSync(c, 'utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            nodeContract = parsed;
            break;
          }
        }
      } catch {
        // keep fallbackContract
      }
    }
  }

  return { wtDir, receiptPath, receipt, receiptBaseDir, nodeContract };
}

function evaluateDagWaveMerge({ act, repoRoot, contract, evaluateGate }) {
  if (act.source !== 'git' || !Array.isArray(act.refs) || act.refs.length === 0) {
    return { handled: false };
  }
  const graph = loadTaskGraphSafe(repoRoot);
  if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) {
    return { handled: false };
  }
  if (graph.hold?.active === true) {
    return {
      handled: true,
      ok: false,
      reason: `ANDON_HOLD_ACTIVE: Task graph "${graph.graph_id || 'current'}" is frozen under Andon hold ("${graph.hold.reason || 'emergency freeze'}"); release hold before merging.`,
    };
  }

  for (const ref of act.refs) {
    const targetSha = resolveGitCommitSha(repoRoot, ref);
    if (!targetSha) return { handled: false };

    const matchingNodes = [];
    for (const node of graph.nodes) {
      if (!node || typeof node !== 'object') continue;
      const ctx = resolveDagNodeContext(node, repoRoot, contract);
      const branch = typeof node.branch === 'string' ? node.branch.trim() : '';
      const branchNameMatch = branch && (branch === ref || `refs/heads/${branch}` === ref);
      const branchSha = branch ? resolveGitCommitSha(ctx.wtDir || repoRoot, `refs/heads/${branch}`) : null;
      const receiptShaMatch = Boolean(ctx.receipt?.artifact?.identity === targetSha);
      if (branchNameMatch || (branchSha && branchSha === targetSha) || receiptShaMatch) {
        matchingNodes.push({ node, ctx, branchSha });
      }
    }

    if (matchingNodes.length === 0) {
      return { handled: false };
    }

    const eligible = matchingNodes.find(({ node, ctx, branchSha }) => {
      if (!DAG_MERGEABLE_STATES.has(node.state)) return false;
      if (Array.isArray(node.invalidated_by) && node.invalidated_by.length > 0) return false;
      if (branchSha && branchSha !== targetSha) return false;
      return Boolean(ctx.receipt && ctx.receipt?.artifact?.identity === targetSha);
    });

    if (!eligible) {
      const sample = matchingNodes[0].node;
      return {
        handled: true,
        ok: false,
        reason: `DAG wave merge blocked for "${ref}" (task "${sample.id}", state=${sample.state}): requires ACCEPTED/MERGE_READY/MERGED state, no invalidations, and valid node.evidence_ref matching commit ${targetSha.slice(0, 12)}.`,
      };
    }

    const gateRes = evaluateGate({
      contract: eligible.ctx.nodeContract,
      receipt: eligible.ctx.receipt,
      repoDir: repoRoot,
      headSha: targetSha,
      diffBase: `HEAD...${targetSha}`,
      baseDir: eligible.ctx.receiptBaseDir,
    });
    if (gateRes.verdict !== 'PASS') {
      const codes = (gateRes.violations || []).map((v) => v.code).join(', ') || gateRes.verdict;
      return {
        handled: true,
        ok: false,
        reason: `Gate evaluation ${gateRes.verdict} (${codes}) on DAG task "${eligible.node.id}" (${ref} @ ${targetSha.slice(0, 12)}).`,
      };
    }
  }

  return { handled: true, ok: true };
}

export function findLatestReceiptPath(repoDir) {
  if (!repoDir) return null;
  const absRepo = path.resolve(repoDir);
  const spDir = path.join(absRepo, '.stackpowers');
  const candidateMap = new Map();

  const addCandidate = (filePath, orderHint = 0) => {
    if (!filePath || typeof filePath !== 'string') return;
    const resolved = path.resolve(filePath);
    if (candidateMap.has(resolved)) return;
    try {
      const st = fs.statSync(resolved);
      if (st.isFile()) {
        candidateMap.set(resolved, { filePath: resolved, mtimeMs: st.mtimeMs, orderHint });
      }
    } catch {
      // ignore missing or inaccessible path
    }
  };

  let seq = 0;
  if (fs.existsSync(spDir)) {
    try {
      for (const entry of fs.readdirSync(spDir, { withFileTypes: true })) {
        if (entry.isFile() && RECEIPT_FILE_RE.test(entry.name) && !/\.schema\.json$/i.test(entry.name)) {
          addCandidate(path.join(spDir, entry.name), ++seq);
        }
      }
    } catch {
      // ignore unreadable .stackpowers dir
    }
  }

  const runsDir = path.join(spDir, 'runs');
  if (fs.existsSync(runsDir)) {
    const walk = (dir, depth = 0) => {
      if (depth > 3) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile() && RECEIPT_FILE_RE.test(entry.name) && !/\.schema\.json$/i.test(entry.name)) {
          addCandidate(full, ++seq);
        }
      }
    };
    try {
      walk(runsDir);
    } catch {
      // ignore partial runs directory scan
    }
  }

  const graph = loadTaskGraphSafe(absRepo);
  if (Array.isArray(graph?.nodes)) {
    for (const node of graph.nodes) {
      if (typeof node?.evidence_ref !== 'string' || !node.evidence_ref.trim()) continue;
      const evRef = node.evidence_ref.trim();
      const primary = path.isAbsolute(evRef) ? path.resolve(evRef) : path.resolve(absRepo, evRef);
      addCandidate(primary, ++seq);
      if (!candidateMap.has(primary) && typeof node?.worktree === 'string' && node.worktree.trim()) {
        const wtDir = path.isAbsolute(node.worktree.trim())
          ? path.resolve(node.worktree.trim())
          : path.resolve(absRepo, node.worktree.trim());
        addCandidate(path.resolve(wtDir, evRef), ++seq);
      }
    }
  }

  if (candidateMap.size === 0) return null;

  const currentHead = resolveRepoGitHead(absRepo);
  const scored = [];
  for (const item of candidateMap.values()) {
    let readable = false;
    let headMatch = false;
    try {
      const parsed = JSON.parse(fs.readFileSync(item.filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        readable = true;
        const id = parsed?.artifact?.identity;
        headMatch = Boolean(
          currentHead && (id === currentHead || id === `working-tree@${currentHead}`),
        );
      }
    } catch {
      readable = false;
    }
    scored.push({ ...item, readable, headMatch });
  }

  scored.sort((a, b) => {
    if (a.readable !== b.readable) return a.readable ? -1 : 1;
    if (a.headMatch !== b.headMatch) return a.headMatch ? -1 : 1;
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.orderHint - a.orderHint;
  });

  return scored[0]?.filePath ?? null;
}

function isReadOnlyContract(contract) {
  if (READ_ONLY_ENDPOINTS.has(String(contract?.endpoint || '').trim())) return true;
  if (typeof contract?.authority === 'string' && READ_ONLY_ENDPOINTS.has(contract.authority.trim())) return true;
  if (contract?.authority?.allow_write === false) return true;
  if (contract?.scope?.forbidden_writes === true) return true;
  return false;
}

function isMergeAuthorized(contract) {
  if (typeof contract?.authority === 'object' && contract.authority !== null) {
    return contract.authority.allow_merge === true;
  }
  if (typeof contract?.authority === 'string') {
    const norm = contract.authority.trim();
    return norm === 'merged' || norm === 'deployed';
  }
  return false;
}

export function formatAllowVerdict(host, eventName) {
  if (host === 'agy' && (eventName === 'PreToolUse' || eventName === 'Stop')) {
    return { decision: 'allow' };
  }
  return {};
}

function formatHookVerdict({ host, eventName, mode, reason }) {
  if (!reason) return formatAllowVerdict(host, eventName);
  if (mode === 'warn') {
    const warnMsg = `[Stackpowers Gate Warning] ${reason}`;
    if (host === 'opencode') {
      return { allow: true, blocked: false, warning: warnMsg };
    }
    if (host === 'agy') {
      if (eventName === 'PreToolUse' || eventName === 'Stop') {
        return { decision: 'allow', reason: warnMsg };
      }
      return { decision: '', reason: warnMsg };
    }
    if (eventName === 'PreToolUse') {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          ...(host === 'codex' ? {} : { permissionDecision: 'allow' }),
          additionalContext: warnMsg,
        },
      };
    }
    return { systemMessage: warnMsg };
  }

  // Hard-block mode
  if (host === 'opencode') {
    return { allow: false, blocked: true, reason };
  }
  if (host === 'agy') {
    if (eventName === 'PreToolUse') {
      return { decision: 'deny', reason };
    }
    if (eventName === 'Stop') {
      return { decision: 'continue', reason };
    }
    return formatAllowVerdict(host, eventName);
  }
  if ((host === 'claude' || host === 'codex') && eventName === 'PreToolUse') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    };
  }
  return {
    decision: 'block',
    reason,
  };
}

function loadActiveContract(repoRoot) {
  if (!repoRoot) return null;
  const contractPath = path.join(repoRoot, '.stackpowers', 'contract.json');
  if (!fs.existsSync(contractPath)) return null;
  try {
    const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
    if (!contract || typeof contract !== 'object' || contract.active === false) return null;
    return { contract, repoRoot };
  } catch {
    return null;
  }
}

export async function evaluateGateHook({
  cwd = process.cwd(),
  eventName = 'Stop',
  input = {},
  host = 'claude',
  env = process.env,
} = {}) {
  const allowPayload = formatAllowVerdict(host, eventName);
  const effectiveCwd = extractHookCwd(input, cwd);
  const rawMode = String(env.SP_GATE_HOOK_MODE || '').trim().toLowerCase();
  if (rawMode === 'off' || rawMode === '0' || rawMode === 'disabled') {
    return allowPayload;
  }

  if (eventName === 'PreToolUse') {
    const { toolName, args } = host === 'codex' ? nativeCodexTool(input) : extractHookToolAndArgs(input);
    const commandEntries = [];
    for (const key of ['command', 'CommandLine', 'commandLine', 'cmd']) {
      if (typeof args?.[key] === 'string' && args[key].trim()) {
        const entryCwd = typeof args?.cwd === 'string' && args.cwd.trim() ? path.resolve(effectiveCwd, args.cwd.trim()) : effectiveCwd;
        commandEntries.push({ command: args[key].trim(), cwd: entryCwd });
        break;
      }
    }
    for (const verifyKey of ['verify', 'verify_cmd']) {
      if (typeof args?.[verifyKey] === 'string' && args[verifyKey].trim()) {
        const entryCwd = typeof args?.cwd === 'string' && args.cwd.trim() ? path.resolve(effectiveCwd, args.cwd.trim()) : effectiveCwd;
        commandEntries.push({ command: args[verifyKey].trim(), cwd: entryCwd });
      }
    }
    if (Array.isArray(args?.commands)) {
      const topBatchCwd = typeof args?.cwd === 'string' && args.cwd.trim() ? path.resolve(effectiveCwd, args.cwd.trim()) : effectiveCwd;
      for (const item of args.commands) {
        if (typeof item === 'string' && item.trim()) {
          commandEntries.push({ command: item.trim(), cwd: topBatchCwd });
        } else if (item && typeof item === 'object') {
          const c = item.command ?? item.cmd;
          if (typeof c === 'string' && c.trim()) {
            const icwd = typeof item.cwd === 'string' && item.cwd.trim() ? path.resolve(topBatchCwd, item.cwd.trim()) : topBatchCwd;
            commandEntries.push({ command: c.trim(), cwd: icwd });
          }
        }
      }
    }

    const isWriteTool = isFileWriteToolName(toolName);
    const baseContractHit = loadActiveContract(findContractRepoRoot(effectiveCwd));

    // Fast <5ms zero-ceremony exit when no active contract exists in cwd/ancestors and command does not hop directories
    const mayHopDirectory = commandEntries.some((e) => /\b(?:cd|chdir|set-location|push-location|sl)\b|-C\b|--work-tree/i.test(e.command));
    if (!baseContractHit && !mayHopDirectory) {
      if (!isWriteTool) return allowPayload;
      const writeTargets = extractTargetWritePaths(args, effectiveCwd);
      const targetHit = writeTargets.map((p) => loadActiveContract(findContractRepoRoot(path.dirname(p)))).find(Boolean);
      if (!targetHit) return allowPayload;
    }

    // 1. E15 Read-only contract check on direct file-mutating tools
    if (isWriteTool) {
      const writeTargets = extractTargetWritePaths(args, effectiveCwd);
      const hit =
        baseContractHit ||
        writeTargets.map((p) => loadActiveContract(findContractRepoRoot(path.dirname(p)))).find(Boolean);
      if (!hit) return allowPayload;
      const { contract, repoRoot } = hit;
      const contractMode = String(contract.gate_hook_mode || '').trim().toLowerCase();
      if (contractMode === 'off') return allowPayload;
      const mode = rawMode === 'warn' || contractMode === 'warn' ? 'warn' : 'block';

      if (isReadOnlyContract(contract)) {
        const allExemptDeferred =
          writeTargets.length > 0 && writeTargets.every((p) => isDeferredWorkFile(p, repoRoot));
        if (!allExemptDeferred) {
          return formatHookVerdict({
            host,
            eventName,
            mode,
            reason: `E15: Active contract "${contract.id || 'current'}" is read-only (endpoint=${contract.endpoint}); file modification via ${toolName || 'write tool'} is forbidden.`,
          });
        }
      }

      // E09 orchestrator-no-worker-code: block direct product edits in main repoRoot while active worker worktrees own slices
      if (writeTargets.length > 0) {
        const activeGraph = loadTaskGraphSafe(repoRoot);
        const activeWorkerNodes = Array.isArray(activeGraph?.nodes)
          ? activeGraph.nodes.filter(
              (n) =>
                n &&
                ['RUNNING', 'VERIFYING', 'NEEDS_FIX'].includes(n.state) &&
                typeof n.worktree === 'string' &&
                n.worktree.trim().length > 0,
            )
          : [];
        if (activeWorkerNodes.length > 0) {
          const normKey = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
          const repoKey = normKey(repoRoot);
          const wtKeys = activeWorkerNodes.map((n) =>
            normKey(path.isAbsolute(n.worktree.trim()) ? n.worktree.trim() : path.resolve(repoRoot, n.worktree.trim())),
          );
          const insideRoot = (targetKey, baseKey) => targetKey === baseKey || targetKey.startsWith(`${baseKey}${path.sep}`);
          const violatesOrchestratorBoundary = writeTargets.some((targetPath) => {
            const tKey = normKey(targetPath);
            if (!insideRoot(tKey, repoKey)) return false;
            if (wtKeys.some((wk) => insideRoot(tKey, wk))) return false;
            const rel = path.relative(repoRoot, targetPath).replace(/\\/g, '/');
            if (rel === '.stackpowers' || rel.startsWith('.stackpowers/')) return false;
            return true;
          });
          if (violatesOrchestratorBoundary) {
            return formatHookVerdict({
              host,
              eventName,
              mode,
              reason: `E09 (orchestrator-no-worker-code): Active swarm DAG "${activeGraph.graph_id || 'current'}" has active worker worktrees; orchestrator must not modify product files directly in main repo root.`,
            });
          }
        }
      }
      if (commandEntries.length === 0) return allowPayload;
    }

    if (commandEntries.length === 0) return allowPayload;

    const shellAnalysis = analyzeShellCommands(commandEntries);

    // Check read-only E15 shell mutations across active repo roots
    const candidateHits = new Map();
    if (baseContractHit) candidateHits.set(baseContractHit.repoRoot, baseContractHit);
    for (const dir of shellAnalysis.candidateDirs) {
      const root = findContractRepoRoot(dir);
      if (root && !candidateHits.has(root)) {
        const loaded = loadActiveContract(root);
        if (loaded) candidateHits.set(root, loaded);
      }
    }
    if (candidateHits.size === 0) return allowPayload;

    if (shellAnalysis.hasShellMutation && shellAnalysis.actions.length === 0) {
      for (const { contract } of candidateHits.values()) {
        const contractMode = String(contract.gate_hook_mode || '').trim().toLowerCase();
        if (contractMode === 'off') continue;
        const mode = rawMode === 'warn' || contractMode === 'warn' ? 'warn' : 'block';
        if (isReadOnlyContract(contract)) {
          return formatHookVerdict({
            host,
            eventName,
            mode,
            reason: `E15: Active contract "${contract.id || 'current'}" is read-only (endpoint=${contract.endpoint}); mutating shell commands are forbidden.`,
          });
        }
      }
    }

    if (shellAnalysis.actions.length === 0) return allowPayload;

    const { evaluateGate } = await import('../tools/lib/gate.mjs');

    for (const act of shellAnalysis.actions) {
      const actRoot = findContractRepoRoot(act.dir);
      const hit = (actRoot && candidateHits.get(actRoot)) || loadActiveContract(actRoot) || baseContractHit;
      if (!hit) continue;
      const { contract, repoRoot } = hit;
      const contractMode = String(contract.gate_hook_mode || '').trim().toLowerCase();
      if (contractMode === 'off') continue;
      const mode = rawMode === 'warn' || contractMode === 'warn' ? 'warn' : 'block';

      if (isReadOnlyContract(contract)) {
        return formatHookVerdict({
          host,
          eventName,
          mode,
          reason: `E15: Active contract "${contract.id || 'current'}" is read-only (endpoint=${contract.endpoint}); git commit/push/merge is forbidden.`,
        });
      }

      const isMergeCmd = act.kind === 'merge';
      const isPushCmd = act.kind === 'push';

      if (isMergeCmd && !isMergeAuthorized(contract)) {
        return formatHookVerdict({
          host,
          eventName,
          mode,
          reason: `E13: Merge command blocked — active contract "${contract.id || 'current'}" does not authorize merge (allow_merge !== true).`,
        });
      }

      const requiresGatePass = isPushCmd || isMergeCmd;
      if (!requiresGatePass) continue;

      if (isMergeCmd) {
        const dagMerge = evaluateDagWaveMerge({ act, repoRoot, contract, evaluateGate });
        if (dagMerge.handled) {
          if (dagMerge.ok) continue;
          return formatHookVerdict({
            host,
            eventName,
            mode,
            reason: dagMerge.reason,
          });
        }
      }

      const receiptPath = findLatestReceiptPath(repoRoot);
      if (!receiptPath) {
        return formatHookVerdict({
          host,
          eventName,
          mode,
          reason: `E07/E31: Missing evidence receipt for active contract "${contract.id}". Run "node bin/sp.mjs verify run --contract .stackpowers/contract.json --out .stackpowers/receipt.json --json" before ${isMergeCmd ? 'merging' : 'pushing'}.`,
        });
      }

      let receipt;
      try {
        receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      } catch {
        return formatHookVerdict({
          host,
          eventName,
          mode,
          reason: `Evidence receipt at ${receiptPath} is unreadable JSON.`,
        });
      }

      const gateRes = evaluateGate({
        contract,
        receipt,
        repoDir: repoRoot,
        baseDir: resolveReceiptBaseDir(receiptPath, repoRoot),
      });
      if (gateRes.verdict !== 'PASS') {
        const codes = (gateRes.violations || []).map((v) => v.code).join(', ') || gateRes.verdict;
        return formatHookVerdict({
          host,
          eventName,
          mode,
          reason: `Gate evaluation ${gateRes.verdict} (${codes}) on active contract "${contract.id}". Re-verify current HEAD via "node bin/sp.mjs gate evaluate --contract .stackpowers/contract.json --receipt ${path.relative(repoRoot, receiptPath).replace(/\\/g, '/')} --repo . --json".`,
        });
      }
    }
    return allowPayload;
  }

  if (eventName === 'Stop') {
    if (shouldBypassStopGate(host, input)) return allowPayload;
    const hit = loadActiveContract(findContractRepoRoot(effectiveCwd));
    if (!hit) return allowPayload;
    const { contract, repoRoot } = hit;
    const contractMode = String(contract.gate_hook_mode || '').trim().toLowerCase();
    if (contractMode === 'off') return allowPayload;
    const mode = rawMode === 'warn' || contractMode === 'warn' ? 'warn' : 'block';

    if (isReadOnlyContract(contract) || !VERIFIED_ENDPOINTS.has(contract.endpoint)) {
      return allowPayload;
    }

    // Allow transparent stop when checkpoint explicitly records BLOCKED (E10 honesty)
    const cpPath = path.join(repoRoot, '.stackpowers', 'checkpoint.json');
    if (fs.existsSync(cpPath)) {
      try {
        const cp = JSON.parse(fs.readFileSync(cpPath, 'utf8'));
        if (String(cp?.implementation_status?.stage || '').toUpperCase() === 'BLOCKED') {
          return allowPayload;
        }
      } catch {
        // ignore invalid checkpoint and check receipt
      }
    }

    if (await isDagWaveBoundaryStopAllowed(repoRoot, contract)) {
      return allowPayload;
    }

    const receiptPath = findLatestReceiptPath(repoRoot);
    if (!receiptPath) {
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `Active contract "${contract.id}" (endpoint=${contract.endpoint}) has no evidence receipt. Run "node bin/sp.mjs verify run --contract .stackpowers/contract.json --out .stackpowers/receipt.json --json" or record an honest BLOCKED receipt before stopping.`,
      });
    }

    let receipt;
    try {
      receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    } catch {
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `Evidence receipt at ${receiptPath} is unreadable JSON.`,
      });
    }

    // Honest BLOCKED receipt is allowed to stop cleanly (E10)
    if (receipt?.verdict === 'BLOCKED') {
      return allowPayload;
    }

    const { evaluateGate } = await import('../tools/lib/gate.mjs');
    const gateRes = evaluateGate({
      contract,
      receipt,
      repoDir: repoRoot,
      baseDir: resolveReceiptBaseDir(receiptPath, repoRoot),
    });
    if (gateRes.verdict !== 'PASS') {
      const codes = (gateRes.violations || []).map((v) => v.code).join(', ') || gateRes.verdict;
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `Cannot close active contract "${contract.id}" with ${gateRes.verdict} gate (${codes}). Re-run verification on fresh HEAD or emit an honest BLOCKED receipt.`,
      });
    }
    return allowPayload;
  }

  return allowPayload;
}

// The legacy synchronous reader truncates at ~256 KiB. Native patches
// can exceed that size; consume stdin through EOF before evaluating.
async function readCodexInput() {
  if (process.stdin.isTTY) return {};
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export async function main(argv = process.argv, env = process.env) {
  const host = detectHost(argv, env);
  const input = host === 'codex' ? await readCodexInput() : readStdinJsonSync();
  const eventName =
    parseEventFlag(argv) ||
    input?.hook_event_name ||
    input?.hookEventName ||
    input?.event ||
    'Stop';

  try {
    const payload = await evaluateGateHook({
      cwd: process.cwd(),
      eventName,
      input,
      host,
      env,
    });
    writeAndExit(payload);
  } catch {
    writeAndExit(formatAllowVerdict(host, eventName));
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution || globalThis.__STACKPOWERS_AGY_GATE_HOOK__) {
  main();
}
