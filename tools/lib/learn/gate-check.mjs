import path from 'node:path';
import { parseUnifiedDiff, resolveGitWorktreeRoot } from '../diff-core.mjs';
import { evaluateRepoInvariants } from '../scope/invariants.mjs';
import { loadInvariantsFile } from './calibrate.mjs';
import { validateInvariantsData } from './rules.mjs';

function resolveInvariantsRoot(repoDir) {
  const absRepo = path.resolve(repoDir);
  const direct = loadInvariantsFile(absRepo);
  if (direct.exists) return { invRoot: absRepo, loaded: direct };
  const gitRoot = resolveGitWorktreeRoot(absRepo);
  if (gitRoot && path.resolve(gitRoot) !== absRepo) {
    const rootLoaded = loadInvariantsFile(gitRoot);
    if (rootLoaded.exists) return { invRoot: gitRoot, loaded: rootLoaded };
  }
  return { invRoot: absRepo, loaded: direct };
}

export function evaluateLearnedInvariants({ repoDir, contract = null, diffText = '' } = {}) {
  if (!repoDir) return { exists: false, invariants_path: null, violations: [] };
  const { invRoot, loaded } = resolveInvariantsRoot(repoDir);
  if (!loaded.exists) return { exists: false, invariants_path: loaded.invPath, violations: [] };
  if (loaded.error) {
    return {
      exists: true,
      invariants_path: loaded.invPath,
      violations: [
        {
          code: 'E32_LEARNED_INVARIANT_VIOLATION',
          rule_code: 'INVARIANT_INVALID_CONFIG',
          file: '.stackpowers/invariants.json',
          message: loaded.error,
        },
      ],
    };
  }

  const violations = [];
  const seen = new Set();
  const pushUnique = (v) => {
    const key = `${v.rule_code || ''}:${v.file || ''}:${v.pattern || ''}:${v.message || ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      violations.push(v);
    }
  };

  const ruleCheck = validateInvariantsData(loaded.data);
  for (const issue of ruleCheck.issues) {
    pushUnique({
      code: 'E32_LEARNED_INVARIANT_VIOLATION',
      rule_code: issue.code,
      ...(issue.kind ? { kind: issue.kind } : {}),
      ...(issue.key ? { key: issue.key } : {}),
      file: '.stackpowers/invariants.json',
      message: issue.detail,
    });
  }

  const parsedFiles = parseUnifiedDiff(diffText || '');
  if (parsedFiles.length > 0) {
    const scopeViolations = evaluateRepoInvariants({
      effectiveRepoRoot: invRoot,
      parsedFiles,
      contract,
    });
    for (const sv of scopeViolations) {
      if (sv.code === 'INVARIANT_UNSAFE_PATTERN' && ruleCheck.issues.some((i) => i.detail === sv.detail)) {
        continue;
      }
      pushUnique({
        code: 'E32_LEARNED_INVARIANT_VIOLATION',
        rule_code: sv.code,
        ...(sv.id ? { id: sv.id } : {}),
        file: sv.file,
        ...(sv.package ? { package: sv.package } : {}),
        ...(sv.prefer ? { prefer: sv.prefer } : {}),
        ...(sv.forbid_import ? { forbid_import: sv.forbid_import } : {}),
        ...(sv.pattern ? { pattern: sv.pattern } : {}),
        message: sv.detail,
      });
    }
  }

  return { exists: true, invariants_path: loaded.invPath, violations };
}
