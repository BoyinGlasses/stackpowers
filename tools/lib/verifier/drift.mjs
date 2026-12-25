import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isIgnorableUntrackedStateLine } from '../evidence.mjs';
import { normalizePosix, pathMatchesAllowed, resolveGitWorktreeRoot, verifyGitRef } from '../diff-core.mjs';

export function checkVerifierDrift({
  featureMap,
  receipt = null,
  sinceSha = null,
  repoDir = null,
} = {}) {
  if (!featureMap || typeof featureMap !== 'object' || !Array.isArray(featureMap.features)) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: 'Valid --feature-map with features[] is required',
    };
  }

  const resolvedRepo = path.resolve(repoDir || process.cwd());
  const gitRoot = resolveGitWorktreeRoot(resolvedRepo);
  if (!gitRoot) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: `Not a git repository: ${resolvedRepo}`,
    };
  }

  const baseSha =
    (typeof sinceSha === 'string' && sinceSha.trim()) ||
    (receipt?.artifact?.kind === 'git-commit' ? receipt.artifact.identity : null) ||
    'HEAD~1';

  const refCheck = verifyGitRef(gitRoot, baseSha);
  if (!refCheck.ok) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: refCheck.error,
    };
  }

  let changedFiles = [];
  try {
    const diffOut = execFileSync('git', ['-C', gitRoot, '-c', 'core.quotePath=false', 'diff', '--name-only', baseSha, 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    const wtOut = execFileSync('git', ['-C', gitRoot, '-c', 'core.quotePath=false', 'diff', '--name-only', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    // New source files are product changes too; git diff never lists them.
    const untrackedOut = execFileSync('git', ['-C', gitRoot, '-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    const untrackedFiles = untrackedOut
      .split(/\r?\n/)
      .map((s) => normalizePosix(s.trim()))
      .filter((rel) => rel && !isIgnorableUntrackedStateLine(`?? ${rel}`, gitRoot));
    changedFiles = [
      ...new Set([
        ...diffOut.split(/\r?\n/).map((s) => normalizePosix(s.trim())).filter(Boolean),
        ...wtOut.split(/\r?\n/).map((s) => normalizePosix(s.trim())).filter(Boolean),
        ...untrackedFiles,
      ]),
    ];
  } catch (err) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: `git diff failed: ${err.message}`,
    };
  }

  const impactedFeatures = [];
  const driftedHarnesses = [];

  for (const feat of featureMap.features) {
    if (!feat || typeof feat !== 'object') continue;
    const watched = Array.isArray(feat.watched_paths) && feat.watched_paths.length > 0
      ? feat.watched_paths
      : feat.command_or_path
        ? [String(feat.command_or_path).split(/\s+/)[0]]
        : [];
    const recipe = typeof feat.verifier_recipe === 'string' ? feat.verifier_recipe : '';
    const harnessMatch = recipe.match(/([^\s"'`]+\.(?:mjs|js|cjs|py|go|sh|ps1))\b/);
    const harnessPath = feat.driver?.command || (harnessMatch ? harnessMatch[1] : null);

    const matchedWatched = watched.length > 0 ? changedFiles.filter((cf) => pathMatchesAllowed(cf, watched)) : [];
    const harnessChanged = harnessPath ? changedFiles.includes(normalizePosix(harnessPath)) : false;

    if (harnessChanged) {
      driftedHarnesses.push({
        feature_id: feat.id,
        harness: normalizePosix(harnessPath),
        product_also_changed: matchedWatched.length > 0,
      });
    }
    if (matchedWatched.length > 0 || harnessChanged) {
      impactedFeatures.push({
        feature_id: feat.id,
        surface: feat.surface,
        matched_paths: matchedWatched,
        harness_changed: harnessChanged,
        classification:
          harnessChanged && matchedWatched.length > 0
            ? 'verifier_and_product_drift'
            : harnessChanged
              ? 'verifier_drift'
              : 'product_surface_changed',
      });
    }
  }

  const hasVerifierDrift = driftedHarnesses.length > 0;
  const needsReverify = impactedFeatures.length > 0;
  const status = hasVerifierDrift
    ? 'verifier_drift'
    : needsReverify
      ? 'reverify_required'
      : 'clean_reusable';

  return {
    ok: !needsReverify,
    verdict: needsReverify ? 'FAIL' : 'PASS',
    exitCode: needsReverify ? 1 : 0,
    status,
    since_sha: baseSha,
    changed_files: changedFiles,
    impacted_features: impactedFeatures,
    drifted_harnesses: driftedHarnesses,
    receipt_reusable: !needsReverify,
  };
}
