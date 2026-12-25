import fs from 'node:fs';
import path from 'node:path';
import { findContractRepoRoot } from '../contract-root.mjs';
import {
  VALID_VERDICTS, isNonEmptyString, isPlainObject, matchesCheckpointTask, matchesReceiptTask,
  normalizeStageInput, parseHandoffJson, probeGitState, validateCheckpoint,
} from './validate.mjs';
import { parseCheckpointMarkdown, serializeCheckpointMarkdown } from './markdown.mjs';

const DEFAULT_SENSITIVE_EXAMPLE_RE = /^\.env\.(?:example|sample|template)$/i;
const DEFAULT_SENSITIVE_BASENAME_RE = /^(?:\.env(?:\..+)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|id_(?:rsa|ed25519|ecdsa|dsa).*|\.npmrc|\.netrc)$/i;
const DEFAULT_SENSITIVE_DIR_RE = /(?:^|\/)(?:\.ssh|\.aws)(?:\/|$)/i;

function canonicalizeTargetPath(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const suffix = [];
    let cursor = resolved;
    while (true) {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      suffix.push(path.basename(cursor));
      cursor = parent;
      try {
        return path.join(fs.realpathSync.native(cursor), ...suffix.reverse());
      } catch {
        // walk up to nearest existing ancestor
      }
    }
  }
}

function isWithinDir(targetPath, baseDir) {
  const norm = (p) => (process.platform === 'win32' ? canonicalizeTargetPath(p).toLowerCase() : canonicalizeTargetPath(p));
  const rel = path.relative(norm(baseDir), norm(targetPath));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isStrictlyInsideDir(targetPath, baseDir) {
  const norm = (p) => (process.platform === 'win32' ? canonicalizeTargetPath(p).toLowerCase() : canonicalizeTargetPath(p));
  const rel = path.relative(norm(baseDir), norm(targetPath));
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isDefaultSensitivePath(targetPath) {
  const norm = String(targetPath || '').replace(/\\/g, '/');
  if (!norm) return false;
  if (DEFAULT_SENSITIVE_DIR_RE.test(norm)) return true;
  const base = norm.split('/').pop() || '';
  if (DEFAULT_SENSITIVE_EXAMPLE_RE.test(base)) return false;
  return DEFAULT_SENSITIVE_BASENAME_RE.test(base);
}

function isProtectedContractOrStateDir(targetPath) {
  const norm = String(targetPath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (!norm) return false;
  return (
    norm === '.stackpowers' ||
    norm.endsWith('/.stackpowers') ||
    norm === '.stackpowers/contract.json' ||
    norm.endsWith('/.stackpowers/contract.json')
  );
}

function hasActiveContractAt(dir) {
  if (!dir) return false;
  const contractFile = path.join(dir, '.stackpowers', 'contract.json');
  try {
    const st = fs.lstatSync(contractFile, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return false;
    const parsed = JSON.parse(fs.readFileSync(contractFile, 'utf8'));
    return Boolean(parsed && typeof parsed === 'object' && parsed.active !== false);
  } catch {
    return fs.existsSync(contractFile);
  }
}

function checkCheckpointDestination(targetPath, repoDir) {
  if (!targetPath) return null;
  const lexicalAbs = path.resolve(targetPath);
  const canonicalAbs = canonicalizeTargetPath(lexicalAbs);
  const deny = (reason) => {
    const message = `E33_OUT_PATH_FORBIDDEN: ${reason}`;
    return {
      ok: false,
      valid: false,
      saved: false,
      exitCode: 2,
      file: targetPath,
      error: message,
      errors: [{ code: 'E33_OUT_PATH_FORBIDDEN', message }],
    };
  };

  for (const candidate of [lexicalAbs, canonicalAbs]) {
    if (isProtectedContractOrStateDir(candidate)) {
      return deny(`Refusing to overwrite protected contract or .stackpowers directory: ${targetPath}`);
    }
    if (isDefaultSensitivePath(candidate)) {
      return deny(`Refusing to write checkpoint to sensitive path: ${targetPath}`);
    }
  }

  const resolvedRepo = repoDir ? path.resolve(repoDir) : null;
  let repoContractRoot = null;
  if (resolvedRepo) {
    try {
      repoContractRoot = findContractRepoRoot(resolvedRepo);
    } catch {
      repoContractRoot = null;
    }
  }
  let targetContractRoot = null;
  try {
    targetContractRoot = findContractRepoRoot(path.dirname(canonicalAbs));
  } catch {
    targetContractRoot = null;
  }

  const repoHasActiveContract = Boolean(repoContractRoot && hasActiveContractAt(repoContractRoot));
  const targetHasActiveContract = Boolean(targetContractRoot && hasActiveContractAt(targetContractRoot));
  const insideResolvedRepo = Boolean(
    resolvedRepo && (isWithinDir(canonicalAbs, resolvedRepo) || isWithinDir(lexicalAbs, resolvedRepo)),
  );

  if (repoHasActiveContract || targetHasActiveContract || insideResolvedRepo) {
    const allowedSpDirs = [];
    if (resolvedRepo) allowedSpDirs.push(path.join(resolvedRepo, '.stackpowers'));
    if (repoContractRoot) allowedSpDirs.push(path.join(repoContractRoot, '.stackpowers'));
    if (!resolvedRepo && targetContractRoot) allowedSpDirs.push(path.join(targetContractRoot, '.stackpowers'));
    const confined = allowedSpDirs.some((spDir) => isStrictlyInsideDir(canonicalAbs, spDir));
    if (!confined) {
      const anchor = repoContractRoot || resolvedRepo || targetContractRoot;
      return deny(`Checkpoint destination must reside inside ${path.join(anchor, '.stackpowers')}: ${targetPath}`);
    }
  }

  return null;
}

function discoverReceiptsInRepo(repoDir, contract) {
  const runsDir = path.join(path.resolve(repoDir), '.stackpowers', 'runs');
  if (!fs.existsSync(runsDir) || !fs.statSync(runsDir).isDirectory()) return [];
  const items = [];
  const entries = fs.readdirSync(runsDir, { withFileTypes: true });
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const receiptPath = path.join(runsDir, ent.name, 'receipt.json');
    if (!fs.existsSync(receiptPath)) continue;
    try {
      const receipt = parseHandoffJson(fs.readFileSync(receiptPath, 'utf8'));
      if (contract && !matchesReceiptTask(receipt, contract)) continue;
      if (
        isNonEmptyString(receipt.scenario) &&
        isNonEmptyString(receipt.command) &&
        isNonEmptyString(receipt.artifact?.identity) &&
        VALID_VERDICTS.has(receipt.verdict)
      ) {
        items.push({
          what: receipt.scenario,
          how: receipt.command,
          revision: receipt.artifact.identity,
          evidence_pointer: `.stackpowers/runs/${ent.name}/receipt.json`,
          verdict: receipt.verdict,
        });
      }
    } catch {
      // ignore malformed receipt during synthesis
    }
  }
  return items;
}

export function buildCheckpointFromContext({
  contract = null,
  repoDir = null,
  existingCheckpoint = null,
  owner = null,
  branch = null,
  stage = null,
  remainingBudget = null,
  nextStep = null,
  filesToRead = null,
  receipts = null,
} = {}) {
  const git = probeGitState(repoDir);
  const existing = existingCheckpoint && validateCheckpoint(existingCheckpoint).valid &&
    (!contract || matchesCheckpointTask(existingCheckpoint.goal_intent, contract)) ? existingCheckpoint : {};

  const contractAuthority = contract
    ? typeof contract.authority === 'string'
      ? contract.authority
      : contract.endpoint || 'implement-and-verify'
    : existing.non_goals_authority?.authority || 'implement-and-verify';

  const derivedOwner =
    owner ||
    existing.ownership?.owner ||
    (isNonEmptyString(contract?.owner) ? contract.owner.trim() : null) ||
    (isNonEmptyString(contract?.authority?.owner) ? contract.authority.owner.trim() : null) ||
    'worker-1';

  const derivedBranch = branch || (git.isGitRepo ? git.branch : null) || existing.ownership?.branch || 'main';
  const derivedHead = (git.isGitRepo ? git.head : null) || existing.ownership?.artifact_identity || 'HEAD';

  const receiptItems = Array.isArray(receipts)
    ? receipts
    : existing.verified_state?.items && Array.isArray(existing.verified_state.items)
      ? existing.verified_state.items
      : repoDir
        ? discoverReceiptsInRepo(repoDir, contract)
        : [];

  const defaultFiles = [];
  if (Array.isArray(contract?.scope?.allowed_paths)) {
    for (const p of contract.scope.allowed_paths) {
      // Glob scopes such as "**" name no file a resumed worker can read.
      if (isNonEmptyString(p) && !/[*?[]/.test(p) && !defaultFiles.includes(p)) defaultFiles.push(p);
    }
  }
  if (repoDir && fs.existsSync(path.join(path.resolve(repoDir), '.stackpowers', 'contract.json'))) {
    if (!defaultFiles.includes('.stackpowers/contract.json')) defaultFiles.push('.stackpowers/contract.json');
  }
  if (defaultFiles.length === 0) defaultFiles.push('.stackpowers/contract.json');

  const resolvedFilesToRead =
    Array.isArray(filesToRead) && filesToRead.length > 0
      ? filesToRead
      : Array.isArray(existing.files_to_read) && existing.files_to_read.length > 0
        ? existing.files_to_read
        : defaultFiles;

  const pickValidBudget = (val) => {
    if (isNonEmptyString(val)) return val.trim();
    if (isPlainObject(val)) return val;
    return null;
  };
  const derivedRemainingBudget =
    pickValidBudget(remainingBudget) ??
    pickValidBudget(existing.budget_next_step?.remaining_budget) ??
    pickValidBudget(contract?.budget) ??
    'unspecified';

  const goalIntent = {
    goal: contract?.goal || existing.goal_intent?.goal || 'Execute authorized task contract',
    original_intent: contract?.intent || existing.goal_intent?.original_intent || 'Complete authorized task',
    contract_revision: contract?.revision ?? existing.goal_intent?.contract_revision ?? 1,
  };
  const taskId = contract ? contract.task_id : existing.goal_intent?.task_id;
  if (taskId !== undefined) goalIntent.task_id = taskId;
  if (contract?.id || existing.goal_intent?.contract_id) {
    goalIntent.contract_id = contract?.id || existing.goal_intent?.contract_id;
  }

  return {
    goal_intent: goalIntent,
    non_goals_authority: {
      non_goals: Array.isArray(contract?.non_goals) ? contract.non_goals : existing.non_goals_authority?.non_goals || [],
      invariants: Array.isArray(contract?.invariants) ? contract.invariants : existing.non_goals_authority?.invariants || [],
      authority: contractAuthority,
    },
    ownership: {
      owner: derivedOwner,
      branch: derivedBranch,
      worktree: existing.ownership?.worktree ?? null,
      artifact_identity: derivedHead,
    },
    implementation_status: {
      implemented: existing.implementation_status?.implemented || [],
      not_implemented: existing.implementation_status?.not_implemented || [],
      stage: normalizeStageInput(stage) || normalizeStageInput(existing.implementation_status?.stage) || 'proposed',
    },
    verified_state: {
      items: receiptItems,
    },
    decisions: Array.isArray(existing.decisions) ? existing.decisions : [],
    rejected_hypotheses: Array.isArray(existing.rejected_hypotheses) ? existing.rejected_hypotheses : [],
    open_blockers: {
      findings: existing.open_blockers?.findings || [],
      blockers: existing.open_blockers?.blockers || [],
      waiting_events: existing.open_blockers?.waiting_events || [],
    },
    budget_next_step: {
      remaining_budget: derivedRemainingBudget,
      authorized_next_step:
        nextStep || existing.budget_next_step?.authorized_next_step || 'Execute authorized contract slice',
    },
    files_to_read: resolvedFilesToRead,
  };
}

function readCheckpointRaw(resolvedPath) {
  const raw = fs.readFileSync(resolvedPath, 'utf8');
  const ext = path.extname(resolvedPath).toLowerCase();
  if (ext === '.md' || (ext !== '.json' && !raw.trim().startsWith('{'))) {
    return parseCheckpointMarkdown(raw);
  }
  return parseHandoffJson(raw);
}

export function resolveCheckpointPath(filePath, repoDir = null) {
  const base = repoDir ? path.resolve(repoDir) : process.cwd();
  if (!filePath) {
    return path.join(base, '.stackpowers', 'checkpoint.json');
  }
  if (path.isAbsolute(filePath)) return path.resolve(filePath);
  const fromCwd = path.resolve(filePath);
  if (repoDir) {
    const fromRepo = path.resolve(base, filePath);
    if (fs.existsSync(fromRepo)) return fromRepo;
    if (fs.existsSync(fromCwd)) return fromCwd;
    return fromRepo;
  }
  return fromCwd;
}

export function saveCheckpoint({
  filePath = null,
  inputCheckpoint = null,
  inputPath = null,
  contract = null,
  repoDir = null,
  mdOutPath = null,
  owner = null,
  branch = null,
  stage = null,
  nextStep = null,
  dryRun = false,
} = {}) {
  const outAbs = filePath
    ? !path.isAbsolute(filePath) && repoDir
      ? path.resolve(repoDir, filePath)
      : path.resolve(filePath)
    : path.join(repoDir ? path.resolve(repoDir) : process.cwd(), '.stackpowers', 'checkpoint.json');

  const resolvedMdOut = mdOutPath ? path.resolve(repoDir || process.cwd(), mdOutPath) : null;
  for (const destPath of [outAbs, resolvedMdOut]) {
    const blocked = checkCheckpointDestination(destPath, repoDir);
    if (blocked) return blocked;
  }
  const refuse = (file, errors = []) => {
    const error = 'Checkpoint invalid or not bound to this task. Preserve it and use a new --file after review.';
    return {
      ok: false, valid: false, saved: false, exitCode: 1, file, error,
      errors: errors.length ? errors : [{ code: 'E08_TASK_BINDING_DRIFT', message: error }],
    };
  };
  const destinations = [];
  for (const filePath of [outAbs, resolvedMdOut]) {
    if (!filePath || !fs.existsSync(filePath)) continue;
    const loaded = loadCheckpoint({ filePath });
    if (!loaded.valid) return refuse(filePath, loaded.errors);
    destinations.push(loaded);
  }

  let checkpoint = null;
  if (inputCheckpoint) {
    checkpoint = structuredClone(inputCheckpoint);
  } else if (inputPath) {
    const inAbs = resolveCheckpointPath(inputPath, repoDir);
    if (!fs.existsSync(inAbs)) {
      return {
        ok: false,
        valid: false,
        saved: false,
        exitCode: 2,
        file: outAbs,
        error: `Input checkpoint file not found: ${inputPath}`,
        errors: [{ code: 'E08_INPUT_NOT_FOUND', message: `Input checkpoint file not found: ${inputPath}` }],
      };
    }
    checkpoint = readCheckpointRaw(inAbs);
  } else if (contract || destinations.length) {
    checkpoint = buildCheckpointFromContext({
      contract,
      repoDir,
      existingCheckpoint: destinations[0]?.checkpoint,
      owner,
      branch,
      stage,
      nextStep,
    });
  } else {
    return {
      ok: false,
      valid: false,
      saved: false,
      exitCode: 2,
      file: outAbs,
      error: 'checkpoint save requires --in <path> or --contract <path>',
      errors: [{ code: 'E08_MISSING_SOURCE', message: 'checkpoint save requires --in <path> or --contract <path>' }],
    };
  }

  if (inputCheckpoint || inputPath) {
    const git = probeGitState(repoDir);
    if (isPlainObject(checkpoint.ownership)) {
      if (owner) checkpoint.ownership.owner = owner;
      if (branch) checkpoint.ownership.branch = branch;
      if (git.isGitRepo && (!checkpoint.ownership.artifact_identity || checkpoint.ownership.artifact_identity === 'HEAD')) {
        checkpoint.ownership.artifact_identity = git.head;
      }
    }
    if (stage && isPlainObject(checkpoint.implementation_status)) {
      checkpoint.implementation_status.stage = normalizeStageInput(stage);
    }
    if (nextStep && isPlainObject(checkpoint.budget_next_step)) {
      checkpoint.budget_next_step.authorized_next_step = nextStep;
    }
  }

  const validation = validateCheckpoint(checkpoint);
  if (!validation.valid) {
    return {
      ok: false,
      valid: false,
      saved: false,
      exitCode: 1,
      file: outAbs,
      checkpoint,
      errors: validation.errors,
    };
  }

  // An import must agree with both the declared contract and every destination,
  // including when --in omits --contract and is just converting file formats.
  const goal = checkpoint.goal_intent;
  const binding = contract ?? {
    id: goal.contract_id, revision: goal.contract_revision, task_id: goal.task_id, intent: goal.original_intent,
  };
  if (contract && (inputCheckpoint || inputPath || contract.intent_digest !== undefined) &&
      !matchesCheckpointTask(goal, contract)) return refuse(outAbs);
  for (const previous of destinations) {
    if (!matchesCheckpointTask(previous.checkpoint.goal_intent, binding)) return refuse(previous.file);
  }

  if (!dryRun) {
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    if (outAbs.toLowerCase().endsWith('.md')) {
      fs.writeFileSync(outAbs, serializeCheckpointMarkdown(checkpoint), 'utf8');
    } else {
      fs.writeFileSync(outAbs, `${JSON.stringify(checkpoint, null, 2)}\n`, 'utf8');
    }
    if (resolvedMdOut) {
      fs.mkdirSync(path.dirname(resolvedMdOut), { recursive: true });
      fs.writeFileSync(resolvedMdOut, serializeCheckpointMarkdown(checkpoint), 'utf8');
    }
  }

  return {
    ok: true,
    valid: true,
    saved: !dryRun,
    ...(dryRun ? { dry_run: true, would_write: [outAbs, ...(resolvedMdOut ? [resolvedMdOut] : [])] } : {}),
    exitCode: 0,
    file: outAbs,
    ...(resolvedMdOut ? { md_file: resolvedMdOut } : {}),
    checkpoint,
    errors: [],
  };
}

export function loadCheckpoint({ filePath = null, repoDir = null } = {}) {
  const resolved = resolveCheckpointPath(filePath, repoDir);
  if (!fs.existsSync(resolved)) {
    return {
      ok: false,
      valid: false,
      exitCode: 2,
      file: resolved,
      checkpoint: null,
      error: `Checkpoint file not found: ${resolved}`,
      errors: [{ code: 'E08_FILE_NOT_FOUND', message: `Checkpoint file not found: ${resolved}` }],
    };
  }

  let checkpoint;
  try {
    checkpoint = readCheckpointRaw(resolved);
  } catch (err) {
    return {
      ok: false,
      valid: false,
      exitCode: 1,
      file: resolved,
      checkpoint: null,
      error: `Malformed checkpoint file: ${err.message}`,
      errors: [{ code: 'E08_MALFORMED', message: `Malformed checkpoint file: ${err.message}` }],
    };
  }

  const validation = validateCheckpoint(checkpoint);
  return {
    ok: validation.valid,
    valid: validation.valid,
    exitCode: validation.valid ? 0 : 1,
    file: resolved,
    checkpoint,
    errors: validation.errors,
  };
}
