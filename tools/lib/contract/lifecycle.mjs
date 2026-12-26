import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { matchesReceiptIntent } from '../contract-identity.mjs';
import { isReadOnlyContract } from '../authority.mjs';
import { RECEIPT_FILE_RE } from '../contract-root.mjs';
import { checkFreshness, validateReceipt } from '../evidence.mjs';
import { matchesDeclaredBlockedDriver } from '../witness.mjs';

export function loadContract(contractPath) {
  const absPath = path.resolve(contractPath);
  const parsed = JSON.parse(fs.readFileSync(absPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid contract JSON at ${absPath}`);
  }
  return parsed;
}

export function reviseContract({
  contract = null,
  contractPath = null,
  updates = {},
  save = false,
} = {}) {
  const existing = contract || (contractPath ? loadContract(contractPath) : null);
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
    throw new Error('reviseContract requires an existing contract object or contractPath');
  }
  const patch = updates && typeof updates === 'object' && !Array.isArray(updates) ? updates : {};
  const nextRevision =
    Number.isInteger(patch.revision) && patch.revision >= (existing.revision || 1)
      ? patch.revision
      : (Number.isInteger(existing.revision) ? existing.revision : 1) + 1;

  const revised = {
    ...existing,
    ...patch,
    id: existing.id,
    revision: nextRevision,
  };
  // Bind the new audit entry to the exact bytes it replaces (E33).
  const history = Array.isArray(patch.revision_history) ? patch.revision_history : null;
  const last = history?.[history.length - 1];
  if (last && typeof last === 'object' && last.revision === nextRevision && !last.prior_hash &&
      contractPath && fs.existsSync(contractPath)) {
    const digest = createHash('sha256').update(fs.readFileSync(path.resolve(contractPath))).digest('hex');
    revised.revision_history = [...history.slice(0, -1), { ...last, prior_hash: `sha256:${digest}` }];
  }
  // Never advance or drop an already-recorded base_sha during contract revision.
  if (Object.hasOwn(existing, 'base_sha')) {
    revised.base_sha = existing.base_sha;
  }

  if (save && contractPath) {
    const absPath = path.resolve(contractPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, `${JSON.stringify(revised, null, 2)}\n`, 'utf8');
  }
  return revised;
}

function collectCandidateReceiptPaths(contractPath, repoDir, receiptPath = null) {
  if (receiptPath) {
    const abs = path.isAbsolute(receiptPath)
      ? path.resolve(receiptPath)
      : path.resolve(repoDir || process.cwd(), receiptPath);
    return [abs];
  }
  const seen = new Set();
  const candidates = [];
  const pushFile = (fp) => {
    const norm = path.resolve(fp);
    if (seen.has(norm)) return;
    const st = fs.statSync(norm, { throwIfNoEntry: false });
    if (st?.isFile()) {
      seen.add(norm);
      candidates.push({ path: norm, mtimeMs: st.mtimeMs });
    }
  };
  const roots = [path.dirname(path.resolve(contractPath))];
  if (repoDir) {
    const spDir = path.join(path.resolve(repoDir), '.stackpowers');
    if (!roots.includes(spDir)) roots.push(spDir);
  }
  for (const dir of roots) {
    pushFile(path.join(dir, 'receipt.json'));
    const runsDir = path.join(dir, 'runs');
    let entries = [];
    try {
      entries = fs.readdirSync(runsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(runsDir, entry.name);
      if (entry.isFile() && RECEIPT_FILE_RE.test(entry.name)) {
        pushFile(full);
      } else if (entry.isDirectory()) {
        let subEntries = [];
        try {
          subEntries = fs.readdirSync(full, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const sub of subEntries) {
          if (sub.isFile() && RECEIPT_FILE_RE.test(sub.name)) {
            pushFile(path.join(full, sub.name));
          }
        }
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.map((c) => c.path);
}

function findQualifyingCloseReceipt(contract, contractPath, repoDir, receiptPath = null) {
  const candidates = collectCandidateReceiptPaths(contractPath, repoDir, receiptPath);
  if (receiptPath && !fs.existsSync(candidates[0])) {
    return { ok: false, reason: `Receipt file not found: ${receiptPath}` };
  }
  const contractDir = path.dirname(path.resolve(contractPath));
  const baseDir = repoDir ? path.resolve(repoDir) : contractDir;
  const driverBaseDir = repoDir
    ? path.resolve(repoDir)
    : (path.basename(contractDir) === '.stackpowers' ? path.dirname(contractDir) : contractDir);
  let lastReason = 'No valid receipt bound to this contract was found.';
  for (const candidatePath of candidates) {
    let receipt;
    try {
      receipt = JSON.parse(fs.readFileSync(candidatePath, 'utf8'));
    } catch (err) {
      lastReason = `Unreadable receipt ${candidatePath}: ${err.message}`;
      continue;
    }
    const validation = validateReceipt(receipt, { baseDir });
    if (!validation.valid) {
      lastReason = `Invalid receipt ${path.basename(candidatePath)}: ${validation.errors.map((e) => e.message).join('; ')}`;
      continue;
    }
    if (
      receipt.contract_id !== contract.id ||
      receipt.contract_revision !== contract.revision ||
      !matchesReceiptIntent(receipt, contract)
    ) {
      lastReason = `Receipt ${path.basename(candidatePath)} is not bound to ${contract.id}@rev${contract.revision}.`;
      continue;
    }
    if (receipt.verdict === 'BLOCKED') {
      if (!matchesDeclaredBlockedDriver(receipt, contract, driverBaseDir)) {
        lastReason = `BLOCKED receipt ${path.basename(candidatePath)} does not match declared verification driver for ${contract.id}.`;
        continue;
      }
      return {
        ok: true,
        evidence: {
          path: candidatePath,
          verdict: 'BLOCKED',
          artifact_identity: receipt.artifact?.identity ?? null,
        },
      };
    }
    if (receipt.verdict === 'PASS') {
      const freshness = checkFreshness({
        receipt,
        contract,
        repoDir: repoDir ? path.resolve(repoDir) : null,
        verifierBaseDir: baseDir,
      });
      if (freshness.fresh) {
        return {
          ok: true,
          evidence: {
            path: candidatePath,
            verdict: 'PASS',
            artifact_identity: receipt.artifact?.identity ?? null,
          },
        };
      }
      lastReason = `PASS receipt ${path.basename(candidatePath)} is stale: ${freshness.mismatches.map((m) => m.message).join('; ')}`;
      continue;
    }
    lastReason = `Receipt ${path.basename(candidatePath)} has verdict ${receipt.verdict}; expected fresh PASS or valid BLOCKED.`;
  }
  return { ok: false, reason: lastReason };
}

export function closeContract({
  repoDir = null,
  contractPath = null,
  receiptPath = null,
  reason = null,
  archive = false,
  force = false,
  dryRun = false,
} = {}) {
  const fail = (error, extra = {}) => ({ ok: false, exitCode: 2, saved: false, error, ...extra });
  const resolvedRepo = repoDir ? path.resolve(repoDir) : null;
  if (resolvedRepo && !fs.statSync(resolvedRepo, { throwIfNoEntry: false })?.isDirectory()) {
    return fail(`Repository directory does not exist: ${repoDir}`);
  }
  const baseRepo = resolvedRepo || process.cwd();
  let targetContract = contractPath
    ? (path.isAbsolute(contractPath) ? path.resolve(contractPath) : path.resolve(baseRepo, contractPath))
    : path.join(baseRepo, '.stackpowers', 'contract.json');
  if (contractPath && !path.isAbsolute(contractPath) && !fs.existsSync(targetContract)) {
    const fromCwd = path.resolve(contractPath);
    if (fs.existsSync(fromCwd)) targetContract = fromCwd;
  }
  if (!fs.existsSync(targetContract)) {
    return fail(`Contract not found: ${targetContract}`);
  }
  let existing;
  try {
    existing = loadContract(targetContract);
  } catch (err) {
    return fail(`Unreadable contract: ${err.message}`);
  }
  if (existing.active === false) {
    return fail(`Contract ${existing.id} is already closed.`, { already_closed: true, contract_file: targetContract });
  }

  const cleanReason = reason == null ? null : String(reason).trim();
  if (cleanReason !== null && !cleanReason) {
    return fail('contract close --reason requires a non-empty value');
  }

  const readOnly = isReadOnlyContract(existing);
  let receiptEvidence = null;
  if (!readOnly && !force) {
    const check = findQualifyingCloseReceipt(existing, targetContract, resolvedRepo, receiptPath);
    if (!check.ok) {
      return fail(
        `Cannot close active writable contract ${existing.id}: ${check.reason} Supply a fresh PASS or valid BLOCKED receipt.`,
      );
    }
    receiptEvidence = check.evidence;
  }

  const closedAt = new Date().toISOString();
  const safeTs = closedAt.replace(/[:.]/g, '-');
  const rev = Number.isInteger(existing.revision) ? existing.revision : 1;
  const archivePath = archive
    ? path.join(path.dirname(targetContract), 'contracts', `${existing.id}-rev${rev}-${safeTs}.json`)
    : null;

  const closed = {
    ...existing,
    active: false,
    closed_at: closedAt,
    ...(cleanReason ? { close_reason: cleanReason } : {}),
    ...(force && !readOnly ? { forced_close: true } : {}),
    ...(receiptEvidence ? { close_receipt: receiptEvidence } : {}),
  };

  if (!dryRun) {
    const serialized = `${JSON.stringify(closed, null, 2)}\n`;
    if (archivePath) {
      fs.mkdirSync(path.dirname(archivePath), { recursive: true });
      fs.writeFileSync(archivePath, `${JSON.stringify(existing, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    }
    const tmpPath = path.join(path.dirname(targetContract), `.contract.close.${process.pid}.${Date.now()}.tmp`);
    try {
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      fs.renameSync(tmpPath, targetContract);
    } finally {
      if (fs.existsSync(tmpPath)) {
        try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup error */ }
      }
    }
  }

  return {
    ok: true,
    exitCode: 0,
    saved: !dryRun,
    ...(dryRun ? { dry_run: true, would_write: targetContract } : { contract_file: targetContract }),
    ...(archivePath ? (dryRun ? { would_archive: archivePath } : { archive_file: archivePath }) : {}),
    closed_at: closedAt,
    ...(cleanReason ? { close_reason: cleanReason } : {}),
    ...(force && !readOnly ? { forced_close: true } : {}),
    ...(receiptEvidence ? { close_receipt: receiptEvidence } : {}),
    contract: closed,
  };
}
