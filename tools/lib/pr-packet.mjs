// Deterministic PR Proof Packet generator (`sp pr-packet`) and zero-dep CI gate (`sp ci-gate`).
// Consumes contract.json, one or more 14-field evidence receipts, and scope-diff review.
import fs from 'node:fs';
import path from 'node:path';
import { evaluateGate, evaluateGateReceipts, loadReceiptSet } from './gate.mjs';
import { reviewScope } from './scope-diff.mjs';

function loadJsonFile(filePath, label) {
  if (!filePath || typeof filePath !== 'string') {
    throw new Error(`Missing ${label} path`);
  }
  const abs = path.resolve(filePath);
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.isSymbolicLink()) {
    throw new Error(`Refusing missing or non-regular ${label} file: ${filePath}`);
  }
  try {
    return JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid JSON in ${label} (${filePath}): ${err.message}`);
  }
}

function resolveReceiptsInput(receiptsPath, repoDir = process.cwd()) {
  return loadReceiptSet(receiptsPath, repoDir);
}

export function buildPrPacket({
  contractPath,
  receiptPath = null,
  receiptsPath = null,
  repoDir = process.cwd(),
  prHead = null,
  diffBase = null,
  diffText = null,
  deferred = [],
  baseDir = null,
} = {}) {
  const absRepo = path.resolve(repoDir);
  const contract = loadJsonFile(contractPath, 'contract');
  const receiptInput = receiptsPath || receiptPath;
  if (!receiptInput) {
    throw new Error('buildPrPacket requires receiptPath or receiptsPath');
  }
  const receiptEntries = resolveReceiptsInput(receiptInput, absRepo);
  const receipts = receiptEntries.map((e) => e.receipt);
  const scope = reviewScope({
    contract,
    repoDir: absRepo,
    ...(diffBase ? { base: diffBase } : {}),
    ...(prHead ? { head: prHead } : {}),
    ...(typeof diffText === 'string' ? { diffText } : {}),
  });
  const hasSurfaces = Array.isArray(contract?.verification?.surfaces) && contract.verification.surfaces.length > 0;
  const gate = hasSurfaces
    ? evaluateGateReceipts({
        contract,
        receipts: receiptEntries,
        repoDir: absRepo,
        headSha: prHead || undefined,
        diffBase: diffBase || undefined,
        diffText: typeof diffText === 'string' ? diffText : undefined,
        baseDir: baseDir || absRepo,
      })
    : receipts.length === 0
      ? {
          verdict: 'FAIL',
          exitCode: 1,
          action_required: 'run-verification',
          violations: [
            {
              code: 'E07_MISSING_RECEIPT',
              message: `No verification receipt found in "${receiptInput}"`,
            },
          ],
        }
      : evaluateGate({
          contract,
          receipt: receipts[0],
          repoDir: absRepo,
          headSha: prHead || undefined,
          diffBase: diffBase || undefined,
          diffText: typeof diffText === 'string' ? diffText : undefined,
          baseDir: baseDir || absRepo,
        });

  const changedFiles = Array.isArray(scope.changed_files)
    ? scope.changed_files
    : [];
  const surfaces = receipts.map((r) => ({
    surface_id: r.surface_id || r.verifier?.id || 'default',
    verdict: r.verdict,
    command: r.command,
    exit_status: r.exit_status,
    artifact_identity: r.artifact?.identity || 'unknown',
    verifier_digest: r.verifier?.digest || r.verifier?.revision || 'unknown',
    observed: r.observed,
    blob_path: r.blob_path || null,
    blob_sha256: r.blob_sha256 || null,
  }));

  const packet = {
    ok: gate.verdict === 'PASS' && scope.verdict === 'PASS',
    verdict: gate.verdict === 'PASS' && scope.verdict === 'PASS' ? 'PASS' : 'FAIL',
    exitCode: gate.verdict === 'PASS' && scope.verdict === 'PASS' ? 0 : (gate.exitCode === 2 ? 2 : 1),
    contract_id: contract.id || 'unknown',
    contract_revision: contract.revision ?? 0,
    endpoint: contract.endpoint || 'unknown',
    intent: contract.intent || contract.goal || '',
    non_goals: Array.isArray(contract.non_goals) ? contract.non_goals : [],
    pr_head: prHead || receipts[0]?.artifact?.identity || null,
    changed_files: changedFiles,
    scope_verdict: scope.verdict,
    gate_verdict: gate.verdict,
    violations: [
      ...(Array.isArray(gate.violations) ? gate.violations : []),
      ...(Array.isArray(scope.extra)
        ? scope.extra.map((e) => ({
            code: e.type || 'E09_OUT_OF_SCOPE_PATH',
            file: e.file,
            message: e.detail || `Out-of-scope change: ${e.file}`,
          }))
        : []),
    ],
    surfaces,
    deferred: Array.isArray(deferred) ? deferred : [],
  };

  packet.markdown = renderPrPacketMarkdown(packet);
  return packet;
}

export function renderPrPacketMarkdown(packet) {
  const lines = [
    `## Proof Packet: \`${packet.contract_id}\` (rev ${packet.contract_revision})`,
    '',
    `- **Verdict:** \`${packet.verdict}\` (gate=\`${packet.gate_verdict}\`, scope=\`${packet.scope_verdict}\`)`,
    `- **Endpoint:** \`${packet.endpoint}\``,
    `- **PR Head:** \`${packet.pr_head || 'unspecified'}\``,
    `- **Intent:** ${packet.intent}`,
    '',
  ];
  if (packet.non_goals.length > 0) {
    lines.push('### Non-Goals');
    for (const ng of packet.non_goals) lines.push(`- ${ng}`);
    lines.push('');
  }
  lines.push('### Verification Surfaces');
  if (packet.surfaces.length === 0) {
    lines.push('- _None recorded_');
  } else {
    lines.push('| Surface | Verdict | Exit | Command | Artifact | Verifier Digest |');
    lines.push('|---|---|---|---|---|---|');
    for (const s of packet.surfaces) {
      lines.push(`| \`${s.surface_id}\` | \`${s.verdict}\` | \`${s.exit_status}\` | \`${s.command}\` | \`${String(s.artifact_identity).slice(0, 12)}\` | \`${String(s.verifier_digest).slice(0, 19)}\` |`);
    }
  }
  lines.push('');
  lines.push(`### Blast Radius (${packet.changed_files.length} changed file(s))`);
  if (packet.changed_files.length === 0) {
    lines.push('- _No changed files detected_');
  } else {
    for (const f of packet.changed_files) lines.push(`- \`${f}\``);
  }
  lines.push('');
  if (packet.violations.length > 0) {
    lines.push('### Violations');
    for (const v of packet.violations) {
      lines.push(`- **${v.code || 'VIOLATION'}**: ${v.message || v.detail || JSON.stringify(v)}`);
    }
    lines.push('');
  }
  if (packet.deferred.length > 0) {
    lines.push('### Deferred');
    for (const d of packet.deferred) lines.push(`- ${d}`);
    lines.push('');
  }
  return `${lines.join('\n').trim()}\n`;
}

export function evaluateCiGate({
  prHead,
  contractPath,
  receiptsPath,
  repoDir = process.cwd(),
  diffBase = null,
  diffText = null,
  baseDir = null,
} = {}) {
  if (!prHead || typeof prHead !== 'string' || !prHead.trim()) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      violations: [{ code: 'MISSING_PR_HEAD', message: 'sp ci-gate requires --pr-head <sha>' }],
    };
  }
  if (!contractPath || !receiptsPath) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      violations: [{ code: 'MISSING_INPUT', message: 'sp ci-gate requires --contract <path> and --receipts <path>' }],
    };
  }
  const packet = buildPrPacket({
    contractPath,
    receiptsPath,
    repoDir,
    prHead: prHead.trim(),
    diffBase,
    diffText,
    baseDir,
  });
  return {
    ok: packet.ok,
    verdict: packet.verdict,
    exitCode: packet.exitCode,
    contract_id: packet.contract_id,
    contract_revision: packet.contract_revision,
    pr_head: packet.pr_head,
    gate_verdict: packet.gate_verdict,
    scope_verdict: packet.scope_verdict,
    surfaces_checked: packet.surfaces.length,
    violations: packet.violations,
    markdown: packet.markdown,
  };
}
