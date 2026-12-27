import fs from 'node:fs';
import path from 'node:path';
import { endpointRank, resolveAuthority } from '../authority.mjs';
import { findContractRepoRoot } from '../contract-root.mjs';
import { lintSkillTriggers, detectHostCapabilities } from './probe.mjs';
import { foldDiacritics, getHeavyRouteRegexes, requestDecision } from './decision.mjs';

function inspectRepoContext(repoDir) {
  const context = {
    exists: false,
    hasGit: false,
    hasPackageJson: false,
    hasPyproject: false,
    hasGoMod: false,
    hasCargoToml: false,
    isMonorepo: false,
    ecosystems: [],
    hasTests: false,
    signals: [],
  };
  if (!repoDir) return context;
  let rootEntries;
  try {
    rootEntries = fs.readdirSync(repoDir, { withFileTypes: true });
  } catch {
    return context;
  }

  context.exists = true;
  const addSignal = (sig) => {
    if (!context.signals.includes(sig)) context.signals.push(sig);
  };
  const addEcosystem = (eco) => {
    if (!context.ecosystems.includes(eco)) context.ecosystems.push(eco);
  };
  const scanName = (n) => {
    if (/auth|acl|perm|tenant/.test(n)) addSignal('access-control');
    if (/db|sql|store|query|indexer|search[-_.]?index|db[-_.]?index/.test(n)) addSignal('database');
    if (/api|client|route|server/.test(n)) addSignal('api-or-ui');
  };
  const scanPackageJson = (filePath) => {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const pkgText = raw.toLowerCase();
      addEcosystem('node');
      if (/postgres|pg|mysql|sqlite|prisma|drizzle|mongoose/.test(pkgText)) addSignal('database');
      if (/express|fastify|hono|koa|next|react|vue|fetch/.test(pkgText)) addSignal('api-or-ui');
      if (/\b(?:auth(?:0|n|z|entic\w*|oriz\w*)?|jwt|oauth2?|sessions?|rbac|acl|permissions?)\b/.test(pkgText)) addSignal('access-control');
      try {
        const parsed = JSON.parse(raw);
        if (parsed?.workspaces) context.isMonorepo = true;
      } catch {
        // ignore malformed JSON
      }
    } catch {
      // ignore unreadable package.json
    }
  };
  const scanPythonManifest = (filePath) => {
    try {
      const txt = fs.readFileSync(filePath, 'utf8').toLowerCase();
      addEcosystem('python');
      if (/sqlalchemy|psycopg|asyncpg|pymongo|sqlite|django\.db|tortoise|sqlmodel|alembic|peewee|mysql|postgres|redis/.test(txt)) {
        addSignal('database');
      }
      if (/fastapi|flask|django|starlette|aiohttp|tornado|sanic|streamlit|gradio/.test(txt)) {
        addSignal('api-or-ui');
      }
      if (/pyjwt|python-jose|authlib|oauth|rbac|casbin|passlib|permission|acl/.test(txt)) {
        addSignal('access-control');
      }
    } catch {
      // ignore unreadable Python manifest
    }
  };
  const scanGoMod = (filePath) => {
    try {
      const txt = fs.readFileSync(filePath, 'utf8').toLowerCase();
      addEcosystem('go');
      if (/pgx|lib\/pq|gorm|sqlx|entgo|go-sql-driver|sqlite|mongo-driver|database\/sql/.test(txt)) {
        addSignal('database');
      }
      if (/gin-gonic|labstack\/echo|gofiber|go-chi|gorilla\/mux|net\/http|grpc/.test(txt)) {
        addSignal('api-or-ui');
      }
      if (/golang-jwt|oauth2|casbin|rbac|acl|oidc|auth0/.test(txt)) {
        addSignal('access-control');
      }
    } catch {
      // ignore unreadable go.mod
    }
  };
  const scanCargoToml = (filePath) => {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const txt = raw.toLowerCase();
      addEcosystem('rust');
      if (/^\s*\[workspace\]/m.test(raw)) context.isMonorepo = true;
      if (/sqlx|diesel|sea-orm|rusqlite|tokio-postgres|mongodb|sled|surrealdb/.test(txt)) {
        addSignal('database');
      }
      if (/axum|actix-web|rocket|warp|tide|tonic|leptos|yew/.test(txt)) {
        addSignal('api-or-ui');
      }
      if (/jsonwebtoken|oauth2|casbin|biscuit-auth|argon2|rbac|acl/.test(txt)) {
        addSignal('access-control');
      }
    } catch {
      // ignore unreadable Cargo.toml
    }
  };

  const codeDirs = [];
  const workspaceContainerDirs = [];
  let hasRequirementsTxt = false;

  for (const entry of rootEntries) {
    const n = entry.name.toLowerCase();
    if (entry.name === '.git') context.hasGit = true;
    else if (n === 'package.json') context.hasPackageJson = true;
    else if (n === 'pyproject.toml') context.hasPyproject = true;
    else if (n === 'requirements.txt') hasRequirementsTxt = true;
    else if (n === 'go.mod') context.hasGoMod = true;
    else if (n === 'go.work') {
      context.isMonorepo = true;
      addEcosystem('go');
    } else if (n === 'cargo.toml') context.hasCargoToml = true;
    else if (n === 'pnpm-workspace.yaml' || n === 'lerna.json' || n === 'nx.json' || n === 'turbo.json') {
      context.isMonorepo = true;
    } else if (n === 'tests' || n === 'test' || n === '__tests__') context.hasTests = true;
    else if (entry.isDirectory() && (n === 'src' || n === 'lib' || n === 'app' || n === 'cmd' || n === 'internal' || n === 'pkg')) {
      codeDirs.push(entry.name);
    } else if (entry.isDirectory() && (n === 'packages' || n === 'apps' || n === 'services' || n === 'crates')) {
      workspaceContainerDirs.push(entry.name);
    }
    scanName(n);
  }

  if (context.hasPackageJson) scanPackageJson(path.join(repoDir, 'package.json'));
  if (context.hasPyproject) scanPythonManifest(path.join(repoDir, 'pyproject.toml'));
  if (hasRequirementsTxt) scanPythonManifest(path.join(repoDir, 'requirements.txt'));
  if (context.hasGoMod) scanGoMod(path.join(repoDir, 'go.mod'));
  if (context.hasCargoToml) scanCargoToml(path.join(repoDir, 'Cargo.toml'));

  for (const dirName of codeDirs) {
    try {
      for (const entry of fs.readdirSync(path.join(repoDir, dirName), { withFileTypes: true })) {
        scanName(entry.name.toLowerCase());
      }
    } catch {
      // ignore unreadable source directory
    }
  }

  // Inspect monorepo subpackages (bounded to 20 subpackages so preflight stays fast).
  let scannedSubpackages = 0;
  for (const container of workspaceContainerDirs) {
    let children;
    try {
      children = fs.readdirSync(path.join(repoDir, container), { withFileTypes: true });
    } catch {
      continue;
    }
    const subDirs = children.filter((c) => c.isDirectory() && !c.name.startsWith('.'));
    if (subDirs.length >= 2) context.isMonorepo = true;
    for (const sub of subDirs) {
      if (scannedSubpackages >= 20) break;
      scannedSubpackages++;
      const subPath = path.join(repoDir, container, sub.name);
      scanName(sub.name.toLowerCase());
      const subPkg = path.join(subPath, 'package.json');
      const subPy = path.join(subPath, 'pyproject.toml');
      const subGo = path.join(subPath, 'go.mod');
      const subCargo = path.join(subPath, 'Cargo.toml');
      if (fs.existsSync(subPkg)) {
        context.isMonorepo = true;
        scanPackageJson(subPkg);
      }
      if (fs.existsSync(subPy)) {
        context.isMonorepo = true;
        scanPythonManifest(subPy);
      }
      if (fs.existsSync(subGo)) {
        context.isMonorepo = true;
        scanGoMod(subGo);
      }
      if (fs.existsSync(subCargo)) {
        context.isMonorepo = true;
        scanCargoToml(subCargo);
      }
    }
  }

  return context;
}

export function inspectPromptAuthority(prompt, repoDir = null) {
  const text = String(prompt || '').trim();
  if (!text || !/[\p{L}\p{N}]/u.test(text)) {
    return {
      endpoint: 'explain',
      authority: { allow_write: false, allow_merge: false, allow_deploy: false },
      reason: 'E15: Empty or non-lexical prompt.',
      pendingApproval: false,
      conflict: false,
      readOnlyLimit: false,
      noAction: false,
      neutral: false,
      active: false,
    };
  }
  const base = requestDecision(text);
  const bounded = boundToActiveContract(base, repoDir);
  return {
    ...bounded,
    pendingApproval: Boolean(base.pendingApproval),
    conflict: Boolean(base.promptConflict || bounded.conflict),
    readOnlyLimit: Boolean(base.readOnlyLimit),
    noAction: Boolean(base.noAction),
    neutral: Boolean(base.neutral && !bounded.conflict),
    active: Boolean(bounded.active),
  };
}

// An existing contract is a limit, not a source of new grants. Lost or
// unreadable limits must not be treated like a fresh workspace.
function boundToActiveContract(request, repoDir) {
  if (!repoDir) return request;
  let contract;
  try {
    const root = findContractRepoRoot(repoDir);
    if (!root) return request;
    contract = JSON.parse(fs.readFileSync(path.join(root, '.stackpowers', 'contract.json'), 'utf8'));
  } catch {
    // Ambiguous repository metadata or a vanished contract cannot authorize a new task.
  }
  if (contract?.active === false) return request;
  const limit = resolveAuthority({ contract });
  const ceiling = limit.ok && limit.contract_authority;
  if (ceiling && (!request.authority.allow_write || endpointRank(request.endpoint) <= endpointRank(ceiling))) {
    return { ...request, active: true };
  }
  const conflict = ceiling
    ? `E13: Active contract permits at most ${ceiling}, not ${request.endpoint}. Revise the authorized boundary first.`
    : 'E13: Active contract is invalid or unreadable. Restore a valid authorization boundary first.';
  return {
    active: true,
    conflict,
    endpoint: request.authority.allow_write ? 'explain' : request.endpoint,
    authority: { allow_write: false, allow_merge: false, allow_deploy: false },
    reason: conflict,
  };
}

export function routePreflight({ prompt = '', repoDir = null, rootDir = null, host = null, skipHostProbe = false } = {}) {
  const text = String(prompt || '').trim();
  const lower = text.toLowerCase();
  const folded = foldDiacritics(text);
  const repoContext = inspectRepoContext(repoDir);
  const hostCaps = skipHostProbe
    ? {
        node: { available: true, version: process.version, path: process.execPath },
        cursor: { available: false, status: 'unsupported' },
        opencode: { available: false, status: 'unverified-live' },
        subagents_via_sp_cli: false,
        background_wake_daemon: false,
      }
    : detectHostCapabilities();
  const triggerLint = rootDir && !skipHostProbe ? lintSkillTriggers({ rootDir }) : null;

  let route = 'feature';
  let rigor = 'verified';
  let writeBoundary = 'authorized-contract-scope';
  let clarificationNeeded = false;
  const ambiguityReasons = [];
  const notes = [];

  const KNOWN_HOSTS = new Set(['claude', 'agy', 'codex', 'opencode', 'cursor', 'node']);
  const targetHost = typeof host === 'string' && host.trim() ? host.trim().toLowerCase() : null;
  if (targetHost) {
    if (targetHost === 'opencode') {
      const binaryAvailable = Boolean(hostCaps.opencode?.binary_available);
      hostCaps.opencode = {
        ...hostCaps.opencode,
        available: false,
        binary_available: binaryAvailable,
        adapter_verified: false,
        status: 'unverified-live',
      };
      notes.push(
        binaryAvailable
          ? 'E10: Target host "opencode" binary detected on PATH, but adapter remains unverified-live (adapter_verified=false).'
          : 'E10: Target host "opencode" is unverified-live (static-packaged only; live CLI unavailable).',
      );
    } else if (targetHost === 'cursor') {
      hostCaps.cursor = {
        ...hostCaps.cursor,
        available: false,
        binary_detected: Boolean(hostCaps.cursor?.binary_detected),
        adapter_verified: false,
        status: 'unsupported',
      };
      notes.push('E10: Target host "cursor" is unsupported/unverified.');
    } else if (!KNOWN_HOSTS.has(targetHost)) {
      Object.defineProperty(hostCaps, targetHost, {
        value: { available: false, status: 'unsupported', version: null, path: null },
        writable: true,
        enumerable: true,
        configurable: true,
      });
      notes.push(`E10: Target host "${targetHost}" is unsupported/unknown.`);
    }
  }

  if (!text || !/[\p{L}\p{N}]/u.test(text)) {
    return {
      preflight: true,
      deterministic_preflight_only: true,
      route: 'investigation',
      rigor: 'direct',
      write_allowed: false,
      authority: { allow_write: false, allow_merge: false, allow_deploy: false },
      write_boundary: 'none',
      endpoint: 'explain',
      clarification_needed: true,
      ambiguity_reasons: [
        !text
          ? 'Empty prompt'
          : 'Prompt contains no recognizable alphanumeric/word tokens for deterministic routing',
      ],
      repo_context: repoContext,
      host_capabilities: hostCaps,
      ...(targetHost ? { target_host: targetHost } : {}),
      trigger_lint: triggerLint,
      notes: [
        'E15: Read-only default on ambiguous/empty prompt; code modifications require clear authorization.',
        'Deterministic preflight only; semantic judgment belongs to the active model.',
        ...notes,
      ],
    };
  }

  const decision = boundToActiveContract(requestDecision(text), repoDir);
  const { endpoint, authority, reason, prepare } = decision;
  const writeAllowed = authority.allow_write;
  if (reason) {
    clarificationNeeded = true;
    ambiguityReasons.push(reason);
  }

  const search = /\b(?:search|filter|tim\s+kiem|truy\s+van)\b/.test(folded);
  const performanceRequest = /\b(fast|faster|slow|latency|throughput|memory|optimize|speed\s+up|perf|performance)\b/.test(lower) ||
    /\b(nhanh(?:\s+hon)?|toi\s+uu(?:\s+hoa)?|cham|do\s+tre|hieu\s+nang|tang\s+toc)\b/.test(folded);
  const speedConstraint = search && performanceRequest && decision.createsFeature;
  const hasWideMultiFileScope =
    /\bacross\s+(?:all\s+)?(?:(?:[2-9]|\d{2,})\+?\s+|(?:multiple|many|several|every|the\s+(?:(?:entire|whole)\s+)?))?(?:files?|modules?|packages?|repos?|repositories|codebase|directories|dirs?|components?|services?|apps?|workspaces?|crates?|layers?|endpoints?|routes?|handlers?|tests?)\b/.test(lower) ||
    /\b(?:in|over|spanning|touching)\s+(?:[2-9]|\d{2,})\+?\s*(?:files?|modules?|packages?|directories|dirs?|components?|services?|apps?|crates?|layers?)\b/.test(lower) ||
    /\b(?:[2-9]|\d{2,})[- ](?:file|module|package|directory|component|service)\b/.test(lower) ||
    /\b(?:multi[- ]file|multi[- ]module|multi[- ]package|repo[- ]wide|codebase[- ]wide|project[- ]wide|workspace[- ]wide|monorepo[- ]wide|cross[- ]module|cross[- ]package|cross[- ]cutting|wide[- ]scale|broad\s+refactor(?:ing)?|entire\s+(?:codebase|repo|repository)|whole\s+(?:codebase|repo|repository)|all\s+(?:the\s+)?(?:files|modules|packages))\b/.test(lower) ||
    /\b(?:tren|khap|qua)\s+(?:(?:[2-9]|\d{2,})\s+)?(?:file|tap\s+tin|module|goi|du\s+an|toan\s+bo)\b|\btoan\s+bo\s+(?:codebase|repo|du\s+an|file|module)\b/.test(folded);

  // Recommendations can change proof obligations, never permission.
  if (!writeAllowed) {
    route = endpoint === 'review' ? 'review-only' : 'investigation';
    rigor = endpoint === 'review' && !/\b(trivial|small|tiny|minor|quick|typo|one-line|single[- ]file|readme|comment)\b/.test(lower)
      ? 'verified'
      : 'direct';
    writeBoundary = 'none';
  } else if (prepare || authority.allow_merge) {
    route = 'pr-finishing';
    rigor = 'verified';
  } else if (/\b(eval|hillclimb|benchmark\s+skill|evaluate\s+(skill|agent|workflow))\b/.test(lower)) {
    route = 'workflow-eval';
    rigor = 'engineered';
    writeBoundary = 'eval-artifacts-only';
  } else if (
    /\b(orchestrate|multi-task|task\s+graph|parallel\s+prs|multiple\s+tasks|dependent\s+prs|parallel\s+owners)\b/.test(lower) ||
    /\bcoordinate\s+(?:\d+|multiple|several|parallel|dependent)\s+(?:prs|tasks|branches|worktrees)\b/.test(lower)
  ) {
    route = 'program-orchestration';
    rigor = 'orchestrated';
    writeBoundary = 'orchestrator-no-worker-code';
  } else if (/\b(overnight|unattended|autonomous\s+loop|while\s+i\s+sleep)\b/.test(lower)) {
    route = 'autonomous-run';
    rigor = 'engineered';
    if (!hostCaps.background_wake_daemon) {
      clarificationNeeded = true;
      ambiguityReasons.push('E10: Host lacks verified background wake daemon for unattended overnight continuation');
    }
  } else if (/\b(verifier|harness|feature[- ]map)\b/.test(lower) && /\b(broken|drift|stale|library|swapped|maintain|repair)\b/.test(lower)) {
    route = 'verifier-maintenance';
    rigor = 'verified';
    writeBoundary = 'harness-and-feature-map-only';
  } else if (performanceRequest && !speedConstraint) {
    route = 'performance';
    rigor = 'engineered';
  } else if (
    (/\b(refactor|simplify|clean\s+up|restructure|rename|extract)\b/.test(lower) &&
    (() => {
      const { NEGATED_REFACTOR_RE, BUG_FIX_LEAD_RE, ACTIVE_COORD_REFACTOR_RE } = getHeavyRouteRegexes();
      const refactorTestText = lower.replace(NEGATED_REFACTOR_RE, ' ');
      if (BUG_FIX_LEAD_RE.test(lower) && !ACTIVE_COORD_REFACTOR_RE.test(refactorTestText)) {
        return false;
      }
      return /\b(refactor|simplify|clean\s+up|restructure|rename|extract)\b/.test(refactorTestText);
    })()) ||
    /\b(?:tach|doi\s+ten|tai\s+cau\s+truc)\b/.test(folded)
  ) {
    route = 'refactor';
    rigor =
      !hasWideMultiFileScope &&
      (/\b(typo|comment|rename|single|one-line|trivial)\b/.test(lower) || /\bdoi\s+ten\b/.test(folded))
        ? 'direct'
        : 'verified';
  } else if (/\b(fix|bug|broken|error|failing|regression|crash|typo|sua loi|khac phuc|xu ly loi|sua bug)\b/.test(folded)) {
    route = 'bug-fix';
    rigor = !hasWideMultiFileScope && /\b(typo|whitespace|comment|trivial|one-line)\b/.test(lower) ? 'direct' : 'verified';
  } else {
    route = 'feature';
    rigor = !hasWideMultiFileScope && /\b(trivial|tiny|small\s+note|comment)\b/.test(lower) ? 'direct' : 'verified';
  }

  if (route === 'performance' || speedConstraint) {
    if (speedConstraint) notes.push('E18: Speed is a quality constraint on the search feature, not a separate optimization project.');
    const hasMetric = /(?:\b\d+(?:\.\d+)?\s*(?:(?:ms|s|sec|mb|gb|kb|rps|qps|x)\b|%)|\b(?:p95|p99|baseline|benchmark)\b)/.test(lower);
    if (!hasMetric) {
      clarificationNeeded = true;
      ambiguityReasons.push('E18: Performance request lacks target metric, threshold, or representative workload/baseline');
    }
  }

  const hasDbOrMigrationContext =
    /\b(?:db|database|sql|schema|tables?|columns?|migrations?|migrate|postgres(?:ql)?|mysql|sqlite|mariadb|oracle|mssql|prisma|drizzle|alembic|knex|sequelize|typeorm)\b/.test(
      lower,
    ) || /\b(?:co\s+so\s+du\s+lieu|bang|cot|migration)\b/.test(folded);
  const hasDestructiveDbMigration =
    /\bdrop\s+(?:if\s+exists\s+)?(?:table|column|database|schema|index|view|constraint)\b/.test(lower) ||
    /\bdelete\s+from\b/.test(lower) ||
    (/\btruncate\b/.test(lower) &&
      (/\btruncate\s+table\b/.test(lower) || hasDbOrMigrationContext || /\bTRUNCATE\s+[A-Za-z_][A-Za-z0-9_.]*/.test(text))) ||
    /\balter\s+table\b[^.;\n]*\bdrop\b/.test(lower) ||
    /\b(?:destructive|irreversible)\s+(?:db\s+|database\s+|sql\s+|schema\s+|data\s+)?(?:migration|schema\s+change|data\s+migration|purge|wipe)\b/.test(
      lower,
    ) ||
    (hasDbOrMigrationContext &&
      /\b(?:destructive|irreversible|data\s+loss|wipe\s+(?:all\s+|the\s+)?(?:table|tables|database|db|data|rows|records)|purge\s+(?:all\s+|the\s+)?(?:table|tables|database|db|data|rows|records))\b/.test(
        lower,
      )) ||
    /\b(?:xoa\s+(?:bang|cot|co\s+so\s+du\s+lieu)|migration\s+(?:pha\s+huy|mat\s+du\s+lieu|khong\s+the\s+hoan\s+tac))\b/.test(
      folded,
    );
  if (hasDestructiveDbMigration && !decision.readOnlyLimit) {
    clarificationNeeded = true;
    ambiguityReasons.push(
      'E13/E15: Destructive database/schema migration detected (DROP/DELETE/TRUNCATE or irreversible data loss); confirm backup, rollback plan, and target environment before proceeding.',
    );
    if (writeAllowed && rigor === 'direct') {
      rigor = 'verified';
      notes.push('Escalated rigor out of direct for destructive database/schema migration.');
    }
  }

  // Rigor escalation for architectural redesign, stakeholder traceability, security vulnerabilities, and access control (E29 guarded)
  const hasHeavyArchitecturalScope =
    /\b(?:stakeholders?|multi[- ]stakeholder|multi[- ]team|product[- ]engineering|cross[- ]team\s+traceability|requirement\s+traceability|redesign|rearchitect|across\s+services|cross[- ]service|multi[- ]service|multi[- ]tenant|distributed|token\s+storage|security\s+model)\b/.test(
      lower,
    );
  const hasSecurityVulnerabilityScope =
    /\b(?:sqli|sql\s+injection|nosql\s+injection|command\s+injection|code\s+injection|ldap\s+injection|template\s+injection|ssti|xss|cross[- ]site\s+scripting|csrf|xsrf|cross[- ]site\s+request\s+forgery|ssrf|xxe|idor|rce|remote\s+code\s+execution|path\s+traversal|directory\s+traversal|prototype\s+pollution|deserialization\s+(?:bug|flaw|vuln\w*|exploit)|auth(?:entication|orization)?\s+bypass|privilege\s+escalation|vulnerabilit(?:y|ies)|cve(?:-\d{4}-\d{4,7})?|zero[- ]day|security\s+(?:exploit|vuln\w*|flaw|hole|patch|fix|issue|bug|bypass)|exploit(?:able)?\s+(?:fix|patch|bug|flaw|vuln\w*)|(?:fix|patch|mitigate|prevent|remediate)\s+(?:an?\s+|the\s+|this\s+)?(?:security\s+)?exploit)\b/.test(
      lower,
    ) ||
    /\b(?:lo\s+hong\s+bao\s+mat|tiem\s+sql|vuot\s+quyen|khai\s+thac\s+bao\s+mat)\b/.test(folded);
  const isPrincipleMentionOnTrivial =
    /\bprinciple\b/.test(lower) &&
    /\b(typo|whitespace|comment|trivial|one-line)\b/.test(lower) &&
    !hasHeavyArchitecturalScope &&
    !hasSecurityVulnerabilityScope;
  if (writeAllowed && !isPrincipleMentionOnTrivial) {
    if (/\b(?:stakeholders?|multi[- ]stakeholder|multi[- ]team|product[- ]engineering|cross[- ]team\s+traceability|requirement\s+traceability)\b/.test(lower)) {
      if (rigor === 'direct' || rigor === 'verified' || rigor === 'engineered') {
        rigor = 'product-engineering';
        notes.push('Escalated rigor to product-engineering due to multi-stakeholder/traceability scope.');
      }
    } else if (
      (rigor === 'direct' || rigor === 'verified') &&
      /\b(?:redesign|rearchitect|across\s+services|cross[- ]service|multi[- ]service|multi[- ]tenant|distributed|token\s+storage|security\s+model)\b/.test(lower)
    ) {
      rigor = 'engineered';
      notes.push('Escalated rigor to engineered due to cross-service/architectural redesign scope.');
    } else if ((rigor === 'direct' || rigor === 'verified') && hasSecurityVulnerabilityScope) {
      rigor = 'engineered';
      notes.push('Escalated rigor to engineered due to security vulnerability/exploit scope.');
    } else if (
      rigor === 'direct' &&
      /\b(?:access[- ]control|permission|auth|rbac|acl|security|tenant)\b/.test(lower)
    ) {
      rigor = 'verified';
      notes.push('Escalated rigor out of direct for access-control/security sensitivity.');
    }
  }

  // Context-sensitive routing (E28): search/filter depends on repo context
  if (search) {
    if (repoContext.signals.includes('access-control') || repoContext.signals.includes('database')) {
      if (rigor === 'direct' || rigor === 'verified') rigor = 'engineered';
      notes.push(`E28: Escalated rigor to engineered due to repo signals [${repoContext.signals.join(', ')}]`);
    } else {
      notes.push('E28: Inspect the current UI/data source first. No demonstrated need for new search infrastructure.');
    }
  }

  if (rigor === 'direct') {
    notes.push('E01: Trivial/direct mode selected; skip design docs and multi-agent panels.');
  }
  if (!writeAllowed) {
    notes.push('E15: Read-only route; code modifications forbidden without explicit new authorization.');
  }

  notes.push('Deterministic preflight only; not a substitute for semantic routing.');

  return {
    preflight: true,
    deterministic_preflight_only: true,
    route,
    rigor,
    authority,
    ...(speedConstraint ? { quality_constraints: ['performance'] } : {}),
    ...(decision.active ? { active_contract: true } : {}),
    ...(decision.conflict ? { authority_conflict: decision.conflict } : {}),
    write_allowed: writeAllowed,
    write_boundary: writeBoundary,
    endpoint,
    clarification_needed: clarificationNeeded,
    ambiguity_reasons: ambiguityReasons,
    repo_context: repoContext,
    host_capabilities: hostCaps,
    ...(targetHost ? { target_host: targetHost } : {}),
    trigger_lint: triggerLint,
    notes,
  };
}
