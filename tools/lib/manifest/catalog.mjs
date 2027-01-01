import fs from 'node:fs';
import path from 'node:path';
import { parseSkillFrontmatter } from '../trigger/probe.mjs';
import { REQUIRED_RECEIPT_FIELDS, VALID_ARTIFACT_KINDS, VALID_VERDICTS } from '../evidence/receipt.mjs';
import {
  MARKDOWN_ROOT_FILES,
  MARKDOWN_SCAN_DIRS,
  isPathInsideRoot,
  listFilesRecursive,
  readJsonSafe,
  resolveInsideRoot,
} from './fs-helpers.mjs';

const VALID_KINDS = new Set([
  'meta',
  'skill',
  'playbook',
  'principle',
  'lens',
  'role',
  'reference',
  'tool',
  'hook',
  'adapter',
  'integration',
]);
const VALID_RIGORS = new Set(['direct', 'verified', 'engineered', 'orchestrated', 'product-engineering']);
const VALID_EXECUTORS = new Set(['T0', 'T1', 'T2', 'T3', 'T4', 'adaptive', 'host']);
const VALID_DECISIONS = new Set(['inherit', 'merge', 'improve', 'replace', 'exclude', 'extend']);
const VALID_CONTRACT_ENDPOINTS = new Set([
  'explain',
  'plan',
  'review',
  'implement-and-verify',
  'accepted',
  'merge-ready',
  'merged',
  'deployed',
]);
const REQUIRED_CONTRACT_FIELDS = [
  'id',
  'revision',
  'intent',
  'goal',
  'non_goals',
  'invariants',
  'acceptance',
  'verification',
  'scope',
  'endpoint',
  'authority',
  'budget',
];

export function validateSkillsAndCatalog({ root, checkMdOnce, errors }) {
  const catalogArtifactsOnDisk = [];
  const skillsDir = path.join(root, 'skills');
  let skillsCount = 0;
  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const skillRel = `skills/${entry.name}/SKILL.md`;
      const skillAbs = path.join(root, skillRel);
      if (!fs.existsSync(skillAbs)) {
        errors.push({ code: 'E23_SKILL_MD_MISSING', file: skillRel, message: `Missing ${skillRel}` });
        continue;
      }
      skillsCount++;
      catalogArtifactsOnDisk.push(skillRel);
      const md = fs.readFileSync(skillAbs, 'utf8');
      const parsed = parseSkillFrontmatter(md);
      if (!parsed.hasFrontmatter) {
        errors.push({ code: 'SKILL_NO_FRONTMATTER', file: skillRel, message: `${skillRel} missing YAML frontmatter` });
      } else {
        const extraKeys = parsed.keys.filter((k) => k !== 'name' && k !== 'description');
        if (extraKeys.length > 0) {
          errors.push({
            code: 'SKILL_FORBIDDEN_FRONTMATTER_KEYS',
            file: skillRel,
            message: `${skillRel} has unsupported frontmatter keys (${extraKeys.join(', ')}); only name and description are allowed`,
          });
        }
        if (!parsed.frontmatter.name || !parsed.frontmatter.description) {
          errors.push({
            code: 'SKILL_MISSING_REQUIRED_KEYS',
            file: skillRel,
            message: `${skillRel} frontmatter requires non-empty name and description`,
          });
        }
      }

      const skillDirAbs = path.dirname(skillAbs);
      const mdFiles = [skillAbs, ...listFilesRecursive(path.join(skillDirAbs, 'references'), (p) => p.endsWith('.md'))];
      for (const mdFile of mdFiles) {
        checkMdOnce(mdFile);
      }
    }
  }

  for (const catDir of ['playbooks', 'principles', 'lenses', 'roles']) {
    const catAbs = path.join(root, catDir);
    for (const mdFile of listFilesRecursive(catAbs, (p) => p.endsWith('.md'))) {
      checkMdOnce(mdFile);
      catalogArtifactsOnDisk.push(path.relative(root, mdFile).replace(/\\/g, '/'));
    }
  }

  // Scan all remaining markdown files across the bundle for broken relative links (E23)
  for (const relMd of MARKDOWN_ROOT_FILES) {
    checkMdOnce(path.join(root, relMd));
  }
  for (const mdDir of MARKDOWN_SCAN_DIRS) {
    const dirAbs = path.join(root, mdDir);
    for (const mdFile of listFilesRecursive(dirAbs, (p) => p.endsWith('.md'))) {
      checkMdOnce(mdFile);
    }
  }

  return { catalogArtifactsOnDisk, skillsCount };
}

export function validateRegistry({
  root,
  rootReal,
  checkVersion,
  catalogArtifactsOnDisk,
  checkedPaths,
  errors,
  warnings,
}) {
  const regPath = path.join(root, 'registry/capabilities.json');
  let capabilitiesCount = 0;
  const registeredPaths = new Set();
  if (!fs.existsSync(regPath)) return { capabilitiesCount };

  const reg = readJsonSafe(regPath, errors, 'registry/capabilities.json');
  checkVersion('registry/capabilities.json', reg?.version);
  if (!reg) return { capabilitiesCount };

  if (typeof reg.version !== 'string' || !reg.version.trim()) {
    errors.push({ code: 'REG_VERSION', file: 'registry/capabilities.json', message: 'Missing registry version' });
  }
  if (!Array.isArray(reg.capabilities) || reg.capabilities.length === 0) {
    errors.push({
      code: 'REG_EMPTY',
      file: 'registry/capabilities.json',
      message: 'registry/capabilities.json must contain non-empty capabilities array',
    });
    return { capabilitiesCount };
  }

  const seenIds = new Set();
  let roleCount = 0;
  for (const cap of reg.capabilities) {
    capabilitiesCount++;
    const required = ['id', 'kind', 'path', 'routes', 'rigor_min', 'executor', 'upstream_source', 'upstream_decision'];
    for (const reqKey of required) {
      if (cap[reqKey] === undefined || cap[reqKey] === null || cap[reqKey] === '') {
        errors.push({
          code: 'REG_MISSING_FIELD',
          file: 'registry/capabilities.json',
          message: `Capability "${cap.id || '?'}" missing required field "${reqKey}"`,
        });
      }
    }
    if (cap.id) {
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(cap.id)) {
        errors.push({ code: 'REG_BAD_ID', file: 'registry/capabilities.json', message: `Invalid capability id: ${cap.id}` });
      }
      if (seenIds.has(cap.id)) {
        errors.push({ code: 'REG_DUPLICATE_ID', file: 'registry/capabilities.json', message: `Duplicate capability id: ${cap.id}` });
      }
      seenIds.add(cap.id);
    }
    if (cap.kind && !VALID_KINDS.has(cap.kind)) {
      errors.push({ code: 'REG_BAD_KIND', file: 'registry/capabilities.json', message: `Invalid kind "${cap.kind}" on ${cap.id}` });
    }
    if (cap.kind === 'role') {
      roleCount++;
    }
    if (cap.rigor_min && !VALID_RIGORS.has(cap.rigor_min)) {
      errors.push({ code: 'REG_BAD_RIGOR', file: 'registry/capabilities.json', message: `Invalid rigor_min "${cap.rigor_min}" on ${cap.id}` });
    }
    if (
      (cap.id === 'route-review-only' || cap.id === 'route-investigation') &&
      cap.rigor_min &&
      cap.rigor_min !== 'direct'
    ) {
      errors.push({
        code: 'REG_MIN_RIGOR_VIOLATION',
        file: 'registry/capabilities.json',
        message: `Read-only route capability "${cap.id}" must keep rigor_min="direct" (got "${cap.rigor_min}")`,
      });
    }
    if (cap.executor && !VALID_EXECUTORS.has(cap.executor)) {
      errors.push({ code: 'REG_BAD_EXECUTOR', file: 'registry/capabilities.json', message: `Invalid executor "${cap.executor}" on ${cap.id}` });
    }
    if (cap.upstream_decision && !VALID_DECISIONS.has(cap.upstream_decision)) {
      errors.push({
        code: 'REG_BAD_DECISION',
        file: 'registry/capabilities.json',
        message: `Invalid upstream_decision "${cap.upstream_decision}" on ${cap.id}`,
      });
    }
    if (!Array.isArray(cap.routes) || cap.routes.length === 0) {
      errors.push({ code: 'REG_BAD_ROUTES', file: 'registry/capabilities.json', message: `routes must be non-empty array on ${cap.id}` });
    }
    if (cap.path) {
      const normPath = String(cap.path).replace(/^\.\//, '').replace(/\\/g, '/');
      registeredPaths.add(normPath);
      checkedPaths.push(cap.path);
      const capAbs = resolveInsideRoot(root, cap.path);
      if (!isPathInsideRoot(root, rootReal, capAbs) || !fs.existsSync(capAbs)) {
        errors.push({
          code: 'E23_BROKEN_CAPABILITY_PATH',
          file: 'registry/capabilities.json',
          message: `Capability "${cap.id}" path does not exist on disk: ${cap.path}`,
        });
      }
    }
  }
  if (roleCount > 7) {
    errors.push({
      code: 'REG_ROLE_COUNT_EXCEEDED',
      file: 'registry/capabilities.json',
      message: `Maximum 7 logical roles allowed (found ${roleCount} registered role capabilities)`,
    });
  }
  for (const relPath of catalogArtifactsOnDisk) {
    if (!registeredPaths.has(relPath)) {
      warnings.push({
        code: 'REG_UNREGISTERED_CAPABILITY',
        file: relPath,
        message: `Unregistered capability artifact on disk (missing from registry/capabilities.json): ${relPath}`,
      });
    }
  }

  return { capabilitiesCount };
}

export function validateSchemasAndTemplates({ root, errors }) {
  const schemasDir = path.join(root, 'schemas');
  if (fs.existsSync(schemasDir)) {
    for (const f of fs.readdirSync(schemasDir)) {
      if (f.endsWith('.json')) {
        readJsonSafe(path.join(schemasDir, f), errors, `schemas/${f}`);
      }
    }
  }

  const templatesDir = path.join(root, 'templates');
  if (!fs.existsSync(templatesDir)) return;

  for (const f of fs.readdirSync(templatesDir)) {
    if (!f.endsWith('.json')) continue;
    const rel = `templates/${f}`;
    const tpl = readJsonSafe(path.join(templatesDir, f), errors, rel);
    if (!tpl || typeof tpl !== 'object' || Array.isArray(tpl)) {
      if (tpl !== null) {
        errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} must be a JSON object` });
      }
      continue;
    }

    if (f === 'contract.json') {
      for (const reqKey of REQUIRED_CONTRACT_FIELDS) {
        if (tpl[reqKey] === undefined || tpl[reqKey] === null || tpl[reqKey] === '') {
          errors.push({
            code: 'TEMPLATE_SCHEMA_INVALID',
            file: rel,
            message: `${rel} missing required contract field "${reqKey}"`,
          });
        }
      }
      if (tpl.revision !== undefined && (!Number.isInteger(tpl.revision) || tpl.revision < 1)) {
        errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} revision must be integer >= 1` });
      }
      if (tpl.endpoint !== undefined && !VALID_CONTRACT_ENDPOINTS.has(tpl.endpoint)) {
        errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} invalid endpoint "${tpl.endpoint}"` });
      }
    } else if (f === 'evidence-receipt.json') {
      const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
      for (const reqKey of REQUIRED_RECEIPT_FIELDS) {
        if (tpl[reqKey] === undefined || tpl[reqKey] === null || tpl[reqKey] === '') {
          errors.push({
            code: 'TEMPLATE_SCHEMA_INVALID',
            file: rel,
            message: `${rel} missing required receipt field "${reqKey}"`,
          });
        }
      }
      if (tpl.contract_id !== undefined && !isNonEmptyStr(tpl.contract_id)) {
        errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} contract_id must be a non-empty string` });
      }
      if (tpl.contract_revision !== undefined && (!Number.isInteger(tpl.contract_revision) || tpl.contract_revision < 1)) {
        errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} contract_revision must be integer >= 1` });
      }
      if (tpl.artifact !== undefined) {
        if (!tpl.artifact || typeof tpl.artifact !== 'object' || Array.isArray(tpl.artifact)) {
          errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} artifact must be an object` });
        } else {
          if (!VALID_ARTIFACT_KINDS.has(tpl.artifact.kind)) {
            errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} invalid artifact.kind "${tpl.artifact.kind}"` });
          }
          if (!isNonEmptyStr(tpl.artifact.identity)) {
            errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} artifact.identity must be a non-empty string` });
          }
        }
      }
      if (tpl.verifier !== undefined) {
        if (!tpl.verifier || typeof tpl.verifier !== 'object' || Array.isArray(tpl.verifier)) {
          errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} verifier must be an object` });
        } else {
          if (!isNonEmptyStr(tpl.verifier.id)) {
            errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} verifier.id must be a non-empty string` });
          }
          if (!isNonEmptyStr(tpl.verifier.revision)) {
            errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} verifier.revision must be a non-empty string` });
          }
        }
      }
      for (const strKey of ['scenario', 'command', 'expected', 'observed', 'actor']) {
        if (tpl[strKey] !== undefined && !isNonEmptyStr(tpl[strKey])) {
          errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} ${strKey} must be a non-empty string` });
        }
      }
      if (tpl.properties !== undefined && (!Array.isArray(tpl.properties) || tpl.properties.length === 0 || tpl.properties.some((p) => !isNonEmptyStr(p)))) {
        errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} properties must be a non-empty array of non-empty strings` });
      }
      if (tpl.environment !== undefined) {
        const validEnv = isNonEmptyStr(tpl.environment) || (typeof tpl.environment === 'object' && tpl.environment !== null && !Array.isArray(tpl.environment) && Object.keys(tpl.environment).length > 0);
        if (!validEnv) {
          errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} environment must be a non-empty string or object` });
        }
      }
      if (tpl.exit_status !== undefined && !Number.isInteger(tpl.exit_status) && !isNonEmptyStr(tpl.exit_status)) {
        errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} exit_status must be an integer or non-empty string` });
      }
      if (tpl.artifacts !== undefined && (!Array.isArray(tpl.artifacts) || tpl.artifacts.some((a) => !isNonEmptyStr(a)))) {
        errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} artifacts must be an array of non-empty strings` });
      }
      if (tpl.verdict !== undefined && !VALID_VERDICTS.has(tpl.verdict)) {
        errors.push({ code: 'TEMPLATE_SCHEMA_INVALID', file: rel, message: `${rel} invalid verdict "${tpl.verdict}"` });
      }
    } else if (f === 'feature-map.json') {
      if (!tpl.version || !tpl.project || !Array.isArray(tpl.features) || tpl.features.length === 0) {
        errors.push({
          code: 'TEMPLATE_SCHEMA_INVALID',
          file: rel,
          message: `${rel} requires version, project, and non-empty features[]`,
        });
      } else {
        for (const feat of tpl.features) {
          for (const reqKey of ['id', 'surface', 'command_or_path', 'verifier_recipe']) {
            if (!feat || typeof feat !== 'object' || !feat[reqKey]) {
              errors.push({
                code: 'TEMPLATE_SCHEMA_INVALID',
                file: rel,
                message: `${rel} feature missing required field "${reqKey}"`,
              });
            }
          }
        }
      }
    }
  }
}
