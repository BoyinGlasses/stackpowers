import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { lintSkillTriggers } from '../trigger-lint.mjs';
import {
  ANTIGRAVITY_RULE_MAX_BYTES,
  COMMON_REQUIRED_FILES,
  FORBIDDEN_ROOT_FILES,
  HOST_REQUIRED_FILES,
  REQUIRED_FILES,
  detectBundleProfile,
  readJsonSafe,
} from './fs-helpers.mjs';
import { checkMarkdownLinks } from './links.mjs';
import { validateHostManifests } from './hooks.mjs';
import { validateRegistry, validateSchemasAndTemplates, validateSkillsAndCatalog } from './catalog.mjs';

export function validateBundle({ rootDir = process.cwd(), strict = false } = {}) {
  const root = path.resolve(rootDir);
  const rootReal = fs.existsSync(root) ? fs.realpathSync.native(root) : root;
  const errors = [];
  const warnings = [];
  const checkedPaths = [];
  const checkedMdFiles = new Set();
  const realpathCache = new Map();
  const checkMdOnce = (mdFile) => {
    const key = path.resolve(mdFile);
    if (checkedMdFiles.has(key) || !fs.existsSync(key)) return;
    checkedMdFiles.add(key);
    checkMarkdownLinks(key, root, checkedPaths, errors, rootReal, realpathCache);
  };

  const bundleProfile = detectBundleProfile(root);
  const requiredFiles =
    bundleProfile === 'unified'
      ? REQUIRED_FILES
      : [...COMMON_REQUIRED_FILES, ...HOST_REQUIRED_FILES[bundleProfile]];

  for (const rel of requiredFiles) {
    const abs = path.join(root, rel);
    checkedPaths.push(rel);
    if (!fs.existsSync(abs)) {
      errors.push({ code: 'E23_MISSING_FILE', file: rel, message: `Required file missing: ${rel}` });
    }
  }

  for (const forbidden of FORBIDDEN_ROOT_FILES) {
    if (fs.existsSync(path.join(root, forbidden))) {
      errors.push({
        code: 'FORBIDDEN_ROOT_RULE_FILE',
        file: forbidden,
        message: `Root ${forbidden} is forbidden (causes Antigravity/Claude validator warnings; use rules/*.md)`,
      });
    }
  }

  const rulesDir = path.join(root, 'rules');
  if (fs.existsSync(rulesDir)) {
    for (const entry of fs.readdirSync(rulesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const abs = path.join(rulesDir, entry.name);
      const size = fs.statSync(abs).size;
      if (size > ANTIGRAVITY_RULE_MAX_BYTES) {
        errors.push({
          code: 'RULE_TOO_LARGE',
          file: `rules/${entry.name}`,
          message: `rules/${entry.name} is ${size} bytes (max ${ANTIGRAVITY_RULE_MAX_BYTES})`,
        });
      }
      checkMdOnce(abs);
    }
  }

  const readmePath = path.join(root, 'README.md');
  if (fs.existsSync(readmePath)) {
    checkMdOnce(readmePath);
    const readme = fs.readFileSync(readmePath, 'utf8');
    if (!/\/plugin install\s+stackpowers\s+--marketplace\s+[^\s]+/.test(readme)) {
      warnings.push({
        code: 'README_INSTALL_HINT',
        file: 'README.md',
        message: 'README.md should include `/plugin install stackpowers --marketplace <owner>/<repo>`',
      });
    }
  }

  const upstreamPath = path.join(root, 'UPSTREAM.md');
  if (fs.existsSync(upstreamPath)) {
    checkMdOnce(upstreamPath);
    const upstreamText = fs.readFileSync(upstreamPath, 'utf8');
    const missingProvenance = [];
    if (!/obra\/superpowers/i.test(upstreamText)) missingProvenance.push('obra/superpowers reference');
    if (!/pstack/i.test(upstreamText)) missingProvenance.push('cursor/plugins/pstack reference');
    if (!/\b[0-9a-f]{40}\b/i.test(upstreamText)) missingProvenance.push('pinned 40-char commit SHA');
    if (!/Jesse Vincent/i.test(upstreamText) || !/\bMIT\b/.test(upstreamText)) {
      missingProvenance.push('upstream MIT license notice');
    }
    if (!/\b(inherit|merge|improve|replace|exclude|extend)\b/.test(upstreamText)) {
      missingProvenance.push('capability matrix decisions');
    }
    if (/\b(?:TBD|TODO)\b/i.test(upstreamText)) {
      missingProvenance.push('unresolved TBD/TODO placeholder');
    }
    if (missingProvenance.length > 0) {
      errors.push({
        code: 'UPSTREAM_PROVENANCE_INCOMPLETE',
        file: 'UPSTREAM.md',
        message: `UPSTREAM.md provenance/matrix incomplete: missing or invalid ${missingProvenance.join(', ')}`,
      });
    }
  }

  // package.json owns the release version, including in extracted host bundles.
  const pkgPath = path.join(root, 'package.json');
  const pkg = fs.existsSync(pkgPath) ? readJsonSafe(pkgPath, errors, 'package.json') : null;
  if (typeof pkg?.version !== 'string' || !pkg.version.trim() || pkg.version !== pkg.version.trim()) {
    errors.push({ code: 'INVALID_PACKAGE_VERSION', file: 'package.json', message: 'Expected a non-empty package version' });
  }
  function checkVersion(file, version) {
    if (pkg?.version && version !== pkg.version) {
      errors.push({ code: 'RELEASE_VERSION_MISMATCH', file, message: `${file} version must match package.json (${pkg.version})` });
    }
  }

  validateHostManifests({ root, rootReal, pkg, checkVersion, checkMdOnce, checkedPaths, errors, warnings });

  const { catalogArtifactsOnDisk, skillsCount } = validateSkillsAndCatalog({ root, checkMdOnce, errors });

  const { capabilitiesCount } = validateRegistry({
    root,
    rootReal,
    checkVersion,
    catalogArtifactsOnDisk,
    checkedPaths,
    errors,
    warnings,
  });

  validateSchemasAndTemplates({ root, errors });

  // Run trigger overlap lint
  const lint = lintSkillTriggers({ rootDir: root });
  for (const overlap of lint.overlaps) {
    warnings.push({
      code: 'E22_TRIGGER_OVERLAP',
      file: 'skills/',
      message: `High lexical trigger overlap (${overlap.jaccard.toFixed(2)}) between ${overlap.a} and ${overlap.b}: [${overlap.sharedTokens.join(', ')}]`,
    });
  }

  // Syntax check JS/MJS entrypoints
  for (const jsRel of ['bin/sp.mjs', 'hooks/session-start.mjs', 'hooks/gate-hook.mjs', 'index.js', '.opencode/plugins/stackpowers.js']) {
    const abs = path.join(root, jsRel);
    if (fs.existsSync(abs)) {
      try {
        execFileSync(process.execPath, ['--check', abs], { stdio: 'pipe' });
      } catch (err) {
        errors.push({
          code: 'SYNTAX_ERROR',
          file: jsRel,
          message: `Node syntax check failed for ${jsRel}: ${err.stderr?.toString() || err.message}`,
        });
      }
    }
  }

  const valid = errors.length === 0 && (!strict || warnings.length === 0);
  return {
    valid,
    strict,
    bundleProfile,
    root,
    errors,
    warnings,
    checkedCount: checkedPaths.length,
    skillsCount,
    capabilitiesCount,
  };
}
