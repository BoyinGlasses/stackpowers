import fs from 'node:fs';
import path from 'node:path';
import { computeExecutionWitness, verifyExecutionWitness } from '../witness.mjs';
import {
  computeFileSha256,
  isContainedPath,
  isNonEmptyString,
  resolveGitHead,
  resolveGitTreeSha,
  safeRealPath,
} from './git-digest.mjs';

export const REQUIRED_RECEIPT_FIELDS = [
  'contract_id',
  'contract_revision',
  'artifact',
  'verifier',
  'scenario',
  'properties',
  'environment',
  'command',
  'exit_status',
  'expected',
  'observed',
  'artifacts',
  'verdict',
  'actor',
];

export const VALID_VERDICTS = new Set(['PASS', 'FAIL', 'INCONCLUSIVE', 'BLOCKED']);
export const VALID_ARTIFACT_KINDS = new Set(['git-commit', 'working-tree', 'build', 'pr', 'fixture']);

export function createReceipt({
  contractId,
  contractRevision = 1,
  contractIntentDigest,
  artifactKind = 'git-commit',
  artifactIdentity = null,
  artifactTreeSha = null,
  repoDir = null,
  verifierId,
  verifierRevision = null,
  verifierPath = null,
  scenario,
  properties = [],
  environment = `${process.platform} node ${process.version}`,
  command,
  exitStatus,
  expected,
  observed,
  artifacts = [],
  verdict,
  actor,
  equivalenceJustification = null,
} = {}) {
  const resolvedIdentity = artifactIdentity || resolveGitHead(repoDir) || 'unknown';
  const resolvedTreeSha =
    artifactKind === 'git-commit'
      ? (artifactTreeSha || (repoDir && /^[0-9a-f]{40,64}$/i.test(resolvedIdentity) ? resolveGitTreeSha(repoDir, resolvedIdentity) : null))
      : null;
  const verifierFile = verifierPath ? path.resolve(repoDir || process.cwd(), verifierPath) : null;
  const resolvedVerifierRev =
    verifierRevision || (verifierFile ? computeFileSha256(verifierFile) : null) || '1';

  const realRepo = repoDir ? safeRealPath(repoDir) : null;
  const realVerifier = verifierFile ? safeRealPath(verifierFile) : null;
  const receipt = {
    contract_id: contractId,
    contract_revision: Number(contractRevision),
    ...(contractIntentDigest !== undefined ? { contract_intent_digest: contractIntentDigest } : {}),
    artifact: {
      kind: artifactKind,
      identity: resolvedIdentity,
      ...(resolvedTreeSha ? { tree_sha: resolvedTreeSha } : {}),
    },
    verifier: {
      id: verifierId,
      revision: resolvedVerifierRev,
      ...(realRepo && realVerifier && isContainedPath(realVerifier, realRepo)
        ? { path: path.relative(realRepo, realVerifier).replace(/\\/g, '/') }
        : {}),
    },
    scenario,
    properties: Array.isArray(properties) ? properties : [properties].filter(Boolean),
    environment,
    command,
    exit_status: exitStatus,
    expected,
    observed,
    artifacts: Array.isArray(artifacts) ? artifacts : [artifacts].filter(Boolean),
    verdict,
    actor,
    timestamp: new Date().toISOString(),
  };

  if (equivalenceJustification) {
    receipt.equivalence_justification = equivalenceJustification;
  }

  receipt.execution_witness = computeExecutionWitness(receipt);

  return receipt;
}

export function resolveContractOwners(contract) {
  if (!contract || typeof contract !== 'object') return [];
  const owners = [];
  if (isNonEmptyString(contract.owner)) {
    owners.push(contract.owner.trim());
  }
  if (contract.authority && typeof contract.authority === 'object' && isNonEmptyString(contract.authority.owner)) {
    const authOwner = contract.authority.owner.trim();
    if (!owners.includes(authOwner)) {
      owners.push(authOwner);
    }
  }
  return owners;
}

export function resolveContractOwner(contract) {
  return resolveContractOwners(contract)[0] ?? null;
}

export function validateReceipt(receipt, { baseDir = process.cwd(), witnessOptions } = {}) {
  const errors = [];
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return {
      valid: false,
      pass_eligible: false,
      verdict: null,
      errors: [{ code: 'E31_INVALID_OBJECT', message: 'Receipt must be a JSON object' }],
    };
  }

  for (const field of REQUIRED_RECEIPT_FIELDS) {
    if (receipt[field] === undefined || receipt[field] === null) {
      errors.push({ code: 'E31_MISSING_FIELD', field, message: `Missing required receipt field: ${field}` });
    }
  }

  if (receipt.contract_id !== undefined && !isNonEmptyString(receipt.contract_id)) {
    errors.push({ code: 'E31_BAD_FIELD', field: 'contract_id', message: 'contract_id must be a non-empty string' });
  }
  if (
    receipt.contract_revision !== undefined &&
    (!Number.isInteger(receipt.contract_revision) || receipt.contract_revision < 1)
  ) {
    errors.push({
      code: 'E31_BAD_FIELD',
      field: 'contract_revision',
      message: 'contract_revision must be an integer >= 1',
    });
  }

  if (receipt.contract_intent_digest !== undefined &&
      (typeof receipt.contract_intent_digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(receipt.contract_intent_digest))) {
    errors.push({ code: 'E31_BAD_FIELD', field: 'contract_intent_digest', message: 'Invalid SHA-256 intent digest' });
  }

  if (receipt.artifact !== undefined) {
    if (!receipt.artifact || typeof receipt.artifact !== 'object') {
      errors.push({ code: 'E31_BAD_FIELD', field: 'artifact', message: 'artifact must be an object' });
    } else {
      if (!VALID_ARTIFACT_KINDS.has(receipt.artifact.kind)) {
        errors.push({
          code: 'E31_BAD_FIELD',
          field: 'artifact.kind',
          message: `artifact.kind must be one of ${[...VALID_ARTIFACT_KINDS].join('|')}`,
        });
      }
      if (!isNonEmptyString(receipt.artifact.identity)) {
        errors.push({
          code: 'E31_BAD_FIELD',
          field: 'artifact.identity',
          message: 'artifact.identity must be non-empty',
        });
      }
    }
  }

  if (receipt.verifier !== undefined) {
    if (!receipt.verifier || typeof receipt.verifier !== 'object') {
      errors.push({ code: 'E31_BAD_FIELD', field: 'verifier', message: 'verifier must be an object' });
    } else {
      if (!isNonEmptyString(receipt.verifier.id)) {
        errors.push({ code: 'E31_BAD_FIELD', field: 'verifier.id', message: 'verifier.id must be non-empty' });
      }
      if (!isNonEmptyString(receipt.verifier.revision)) {
        errors.push({
          code: 'E31_BAD_FIELD',
          field: 'verifier.revision',
          message: 'verifier.revision must be non-empty',
        });
      }
    }
  }

  for (const strField of ['scenario', 'command', 'expected', 'observed', 'actor']) {
    if (receipt[strField] !== undefined && !isNonEmptyString(receipt[strField])) {
      errors.push({ code: 'E31_BAD_FIELD', field: strField, message: `${strField} must be a non-empty string` });
    }
  }

  if (receipt.properties !== undefined) {
    if (!Array.isArray(receipt.properties) || receipt.properties.length === 0 || receipt.properties.some((p) => !isNonEmptyString(p))) {
      errors.push({
        code: 'E31_BAD_FIELD',
        field: 'properties',
        message: 'properties must be a non-empty array of non-empty strings',
      });
    }
  }

  if (receipt.environment !== undefined) {
    const validEnv =
      isNonEmptyString(receipt.environment) ||
      (typeof receipt.environment === 'object' &&
        !Array.isArray(receipt.environment) &&
        Object.keys(receipt.environment).length > 0);
    if (!validEnv) {
      errors.push({
        code: 'E31_BAD_FIELD',
        field: 'environment',
        message: 'environment must be a non-empty string or object',
      });
    }
  }

  if (receipt.exit_status !== undefined) {
    const validExit =
      Number.isInteger(receipt.exit_status) || isNonEmptyString(receipt.exit_status);
    if (!validExit) {
      errors.push({
        code: 'E31_BAD_FIELD',
        field: 'exit_status',
        message: 'exit_status must be an integer or non-empty string',
      });
    }
  }

  if (receipt.verdict !== undefined && !VALID_VERDICTS.has(receipt.verdict)) {
    errors.push({
      code: 'E31_BAD_VERDICT',
      field: 'verdict',
      message: `verdict must be one of PASS|FAIL|INCONCLUSIVE|BLOCKED (got "${receipt.verdict}")`,
    });
  }

  if (receipt.verdict === 'PASS' && receipt.exit_status !== undefined) {
    const isNonZeroInt = Number.isInteger(receipt.exit_status) && receipt.exit_status !== 0;
    const isNonCanonicalZeroStr =
      typeof receipt.exit_status === 'string' &&
      isNonEmptyString(receipt.exit_status) &&
      !/^0+$/.test(receipt.exit_status.trim());
    if (isNonZeroInt || isNonCanonicalZeroStr) {
      errors.push({
        code: 'E31_CONTRADICTORY_VERDICT',
        field: 'verdict',
        message: `Contradictory receipt: verdict "PASS" cannot have non-zero exit_status (${JSON.stringify(receipt.exit_status)})`,
      });
    }
  }

  if (receipt.artifacts !== undefined) {
    if (!Array.isArray(receipt.artifacts)) {
      errors.push({ code: 'E31_BAD_FIELD', field: 'artifacts', message: 'artifacts must be an array of paths' });
    } else {
      if (receipt.verdict === 'PASS' && receipt.artifacts.length === 0) {
        errors.push({
          code: 'E31_MISSING_ARTIFACTS',
          field: 'artifacts',
          message: 'PASS verdict requires at least one existing artifact path in artifacts[]',
        });
      }
      const resolvedBase = path.resolve(baseDir);
      let realBase = resolvedBase;
      try {
        if (fs.existsSync(resolvedBase)) {
          realBase = fs.realpathSync.native(resolvedBase);
        }
      } catch {
        realBase = resolvedBase;
      }
      for (const artPath of receipt.artifacts) {
        if (!isNonEmptyString(artPath)) {
          errors.push({ code: 'E31_BAD_ARTIFACT_PATH', field: 'artifacts', message: 'Empty artifact path entry' });
          continue;
        }
        const resolved = path.isAbsolute(artPath) ? path.resolve(artPath) : path.resolve(resolvedBase, artPath);
        const lexContained = isContainedPath(resolved, resolvedBase);
        const absRealContained = path.isAbsolute(artPath) && isContainedPath(safeRealPath(resolved), realBase);
        if (!lexContained && !absRealContained) {
          errors.push({
            code: 'E31_ARTIFACT_PATH_TRAVERSAL',
            field: 'artifacts',
            path: artPath,
            message: `Evidence artifact path escapes baseDir (${resolvedBase}): ${artPath}`,
          });
          continue;
        }
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
          errors.push({
            code: 'E31_ARTIFACT_NOT_FOUND',
            field: 'artifacts',
            path: artPath,
            message: `Evidence artifact path does not exist on disk: ${artPath}`,
          });
          continue;
        }
        let realTarget = resolved;
        try {
          realTarget = fs.realpathSync.native(resolved);
        } catch {
          realTarget = resolved;
        }
        if (!isContainedPath(realTarget, realBase)) {
          errors.push({
            code: 'E31_ARTIFACT_PATH_TRAVERSAL',
            field: 'artifacts',
            path: artPath,
            message: `Evidence artifact realpath escapes baseDir (${realBase}): ${artPath}`,
          });
        }
      }
    }
  }

  const isMissingWitness =
    receipt.execution_witness === undefined ||
    receipt.execution_witness === null ||
    (typeof receipt.execution_witness === 'string' && receipt.execution_witness.trim().length === 0);
  if (isMissingWitness) {
    errors.push({
      code: 'E31_MISSING_EXECUTION_WITNESS',
      field: 'execution_witness',
      message: 'Receipt is missing required execution_witness',
    });
  } else {
    const witness = verifyExecutionWitness(receipt, witnessOptions);
    if (!witness.valid) {
      errors.push({
        code: 'E31_EXECUTION_WITNESS_MISMATCH',
        field: 'execution_witness',
        message: witness.error || 'Receipt execution_witness is invalid or does not match canonical receipt fields',
      });
    }
  }

  const valid = errors.length === 0;
  return {
    valid,
    pass_eligible: valid && receipt.verdict === 'PASS',
    verdict: receipt.verdict ?? null,
    errors,
  };
}
