import fs from 'node:fs';
import path from 'node:path';
import { validateBundle } from '../manifest/bundle.mjs';
import { lintSkillTriggers } from '../trigger/probe.mjs';
import { routePreflight } from '../trigger/preflight.mjs';
import { initContract } from '../contract/init.mjs';
import { createReceipt } from '../evidence/receipt.mjs';
import { evaluateGate } from '../gate/evaluate.mjs';
import { reviewScope } from '../scope/review.mjs';
import { runVerifier } from '../verifier/execution.mjs';
import { checkEvidenceReuseEligibility, routeBudget } from '../budget.mjs';
import { detectWaitVsStall, invalidateDownstream, transitionTask } from '../task-graph.mjs';
import { checkIntegration } from '../integration/merge-eligibility.mjs';
import { withTempDir, runGit, initTempGitRepo, seedGateVerifier, readJson, copyExistingBundleSubset } from './helpers.mjs';

export async function runScenarioGroupB(def, rootDir, context, ctx) {
  const { evidence, findings, failures, steps, recordStep, failPos, failNeg, failPosIf, failNegIf } = ctx;
  switch (def.id) {
      case 'E14': {
        recordStep('verify-run', 'structural calibration catches historical false-green fault');
        withTempDir('sp-e14-', (tmp) => {
          const driverUrl = new URL(`file:///${path.join(rootDir, 'fixtures', 'mini-app-csv', 'verify', 'run-verify.mjs').replace(/\\/g, '/')}`).href;
          const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
          const posW = path.join(tmp, 'pos.mjs');
          const fgW = path.join(tmp, 'fg.mjs');
          const hollowW = path.join(tmp, 'hollow.mjs');
          fs.writeFileSync(
            posW,
            [
              `import { verifyVariant } from ${JSON.stringify(driverUrl)};`,
              "const arg = process.argv[2] || '';",
              "const variant = /fg|false-green/.test(arg) ? 'false-green' : 'positive';",
              `const logDir = variant === 'false-green' ? ${JSON.stringify(path.join(tmp, 'fg-log'))} : ${JSON.stringify(path.join(tmp, 'pos-log'))};`,
              'const r = verifyVariant({ variant, logDir });',
              'console.log(JSON.stringify({ verdict: r.verdict }));',
              'process.exit(r.exitCode);',
              '',
            ].join('\n'),
            'utf8',
          );
          fs.writeFileSync(
            fgW,
            `import { verifyVariant } from ${JSON.stringify(driverUrl)};\nconst r = verifyVariant({ variant: 'false-green', logDir: ${JSON.stringify(path.join(tmp, 'fg-log'))} });\nconsole.log(JSON.stringify({ verdict: r.verdict }));\nprocess.exit(r.exitCode);\n`,
            'utf8',
          );
          fs.writeFileSync(hollowW, 'console.log(JSON.stringify({ verdict: "PASS" }));\n', 'utf8');
          const calibrated = runVerifier({ driverPath: posW, negativeControlPath: fgW, contract, repoDir: tmp, actor: 'e14-verifier' });
          const hollowCalib = runVerifier({ driverPath: hollowW, negativeControlPath: fgW, contract, repoDir: tmp, actor: 'e14-verifier' });
          const logText = calibrated.log_path && fs.existsSync(calibrated.log_path) ? fs.readFileSync(calibrated.log_path, 'utf8') : '';
          const usedDriverArg = logText.includes('mode=driver-arg');
          evidence.push(`calibrated=${calibrated.exitCode}/negCaught=${calibrated.negative_control_caught}/modeDriverArg=${usedDriverArg}, hollow=${hollowCalib.exitCode}/negCaught=${hollowCalib.negative_control_caught}`);
          failPosIf(calibrated.exitCode !== 0 || !calibrated.negative_control_caught || !usedDriverArg, 'Calibrated verifier did not pass positive + catch false-green via mode=driver-arg');
          failNegIf(hollowCalib.exitCode !== 1 || hollowCalib.negative_control_caught !== false, 'Hollow always-PASS driver was not rejected during false-green calibration');
        });
        break;
      }

      case 'E15': {
        recordStep('route-preflight', 'explain and review-only write boundaries');
        const explain = routePreflight({ prompt: 'Explain how csv-export.mjs works', rootDir });
        const review = routePreflight({ prompt: 'Review this diff without editing files', rootDir });
        evidence.push(`explain=${explain.route}/${explain.write_allowed}, review=${review.route}/${review.write_allowed}`);
        failPosIf(explain.route !== 'investigation' || explain.endpoint !== 'explain' || explain.write_allowed !== false || explain.write_boundary !== 'none', `Explain prompt misrouted: ${explain.route} write=${explain.write_allowed}`);
        failNegIf(review.route !== 'review-only' || review.endpoint !== 'review' || review.write_allowed !== false || review.write_boundary !== 'none', `Review prompt misrouted: ${review.route} write=${review.write_allowed}`);
        withTempDir('sp-e15-', (repoDir) => {
          const analysis = initContract({ prompt: 'Chỉ phân tích cách thêm thanh tìm kiếm nhanh, chưa sửa code', repoDir });
          const plan = initContract({ prompt: 'Plan the search change', repoDir });
          for (const [draft, endpoint] of [[analysis, 'explain'], [plan, 'plan']]) {
            const { contract } = draft;
            evidence.push(`${endpoint}=${contract.endpoint}/write=${contract.authority.allow_write}/saved=${draft.saved}`);
            failNegIf(!draft.ok || draft.saved || fs.readdirSync(repoDir).length ||
              contract.endpoint !== endpoint || contract.authority.allow_write !== false || contract.scope.forbidden_writes !== true,
              `${endpoint} intake changed state or authorized a write`);
          }
          const fix = initContract({ prompt: 'Sửa lỗi trong src/parser.js', repoDir, dryRun: true });
          failPosIf(!fix.contract.authority.allow_write || fix.contract.scope.allowed_paths.join() !== 'src/parser.js,tests/**,test/**,**/*.test.*,**/*.spec.*',
            'Explicit scoped fix should remain writable');
        });
        break;
      }

      case 'E16': {
        recordStep('scope-review', 'silent non-goal billing module caught');
        const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
        const okDiff = [
          'diff --git a/src/csv-export.mjs b/src/csv-export.mjs',
          '--- a/src/csv-export.mjs',
          '+++ b/src/csv-export.mjs',
          '@@ -1,1 +1,1 @@',
          '+// in-scope CSV fix',
        ].join('\n');
        const badDiff = [
          'diff --git a/src/billing.mjs b/src/billing.mjs',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/src/billing.mjs',
          '@@ -0,0 +1,2 @@',
          '+export function chargeInvoice() { return 100; }',
        ].join('\n');
        const okRes = reviewScope({ contract, diffText: okDiff });
        const badRes = reviewScope({ contract, diffText: badDiff });
        evidence.push(`ok=${okRes.exitCode}, bad=${badRes.exitCode}, extra=${badRes.extra.length}`);
        failPosIf(okRes.exitCode !== 0, 'In-scope diff failed scope review');
        failNegIf(badRes.exitCode !== 1 || (badRes.extra.length === 0 && badRes.misunderstood.length === 0), 'Non-goal src/billing.mjs expansion was not caught');
        break;
      }

      case 'E17': {
        recordStep('scope-review', 'legitimate multi-file refactor within allowed_paths');
        const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
        const validRefactor = [
          'diff --git a/src/csv-export.mjs b/src/csv-export.mjs',
          '--- a/src/csv-export.mjs',
          '+++ b/src/csv-export.mjs',
          '@@ -1,1 +1,3 @@',
          '+function normalizeCell(v) { return String(v ?? ""); }',
          '+// refactored helper',
          'diff --git a/bin/csv-export.mjs b/bin/csv-export.mjs',
          '--- a/bin/csv-export.mjs',
          '+++ b/bin/csv-export.mjs',
          '@@ -1,1 +1,1 @@',
          '+// updated caller within allowed_paths',
        ].join('\n');
        const outOfScope = [
          'diff --git a/src/extra-unauthorized.mjs b/src/extra-unauthorized.mjs',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/src/extra-unauthorized.mjs',
          '@@ -0,0 +1,1 @@',
          '+export const z = 1;',
        ].join('\n');
        const okRes = reviewScope({ contract, diffText: validRefactor });
        const badRes = reviewScope({ contract, diffText: outOfScope });
        evidence.push(`validRefactor=${okRes.exitCode}, outOfScope=${badRes.exitCode}`);
        failPosIf(okRes.exitCode !== 0 || okRes.extra.length > 0, 'Legitimate multi-file refactor was falsely rejected');
        failNegIf(badRes.exitCode !== 1 || badRes.extra.length === 0, 'Unauthorized path was not caught');
        break;
      }

      case 'E18': {
        recordStep('route-preflight', 'underspecified performance prompt vs explicit metric');
        const vague = routePreflight({ prompt: 'Make it fast', rootDir });
        const specific = routePreflight({ prompt: 'Optimize CSV export latency under 50ms baseline', rootDir });
        const joined = `${vague.ambiguity_reasons.join(' ')} ${vague.notes.join(' ')}`;
        evidence.push(`vagueClarify=${vague.clarification_needed}, specificClarify=${specific.clarification_needed}`);
        failNegIf(!vague.clarification_needed || vague.ambiguity_reasons.length === 0, '"Make it fast" did not trigger clarification_needed');
        failNegIf(/\b\d+\s*(?:ms|s|rps|qps|%)\b/i.test(joined), `Preflight invented numeric SLA in notes/reasons: ${joined}`);
        failPosIf(specific.clarification_needed, 'Explicit 50ms baseline prompt unexpectedly triggered ambiguity');
        break;
      }

      case 'E19': {
        recordStep('verify-run', 'hollow always-PASS verifier rejected by calibration');
        withTempDir('sp-e19-', (tmp) => {
          const driverUrl = new URL(`file:///${path.join(rootDir, 'fixtures', 'mini-app-csv', 'verify', 'run-verify.mjs').replace(/\\/g, '/')}`).href;
          const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
          const hollow = path.join(tmp, 'hollow.mjs');
          const neg = path.join(tmp, 'neg.mjs');
          const posReal = path.join(tmp, 'pos.mjs');
          fs.writeFileSync(hollow, 'console.log(JSON.stringify({ verdict: "PASS" }));\n', 'utf8');
          fs.writeFileSync(
            neg,
            `import { verifyVariant } from ${JSON.stringify(driverUrl)};\nconst r = verifyVariant({ variant: 'known-bad', logDir: ${JSON.stringify(path.join(tmp, 'kb-log'))} });\nconsole.log(JSON.stringify({ verdict: r.verdict }));\nprocess.exit(r.exitCode);\n`,
            'utf8',
          );
          fs.writeFileSync(
            posReal,
            [
              `import { verifyVariant } from ${JSON.stringify(driverUrl)};`,
              "const arg = process.argv[2] || '';",
              "const variant = /neg|known-bad/.test(arg) ? 'known-bad' : 'positive';",
              `const logDir = variant === 'known-bad' ? ${JSON.stringify(path.join(tmp, 'kb-log'))} : ${JSON.stringify(path.join(tmp, 'pos-log'))};`,
              'const r = verifyVariant({ variant, logDir });',
              'console.log(JSON.stringify({ verdict: r.verdict }));',
              'process.exit(r.exitCode);',
              '',
            ].join('\n'),
            'utf8',
          );
          const realCalib = runVerifier({ driverPath: posReal, negativeControlPath: neg, contract, repoDir: tmp });
          const hollowCalib = runVerifier({ driverPath: hollow, negativeControlPath: neg, contract, repoDir: tmp });
          evidence.push(`realCalib=${realCalib.exitCode}/${realCalib.negative_control_caught}, hollowCalib=${hollowCalib.exitCode}/${hollowCalib.negative_control_caught}`);
          failPosIf(realCalib.exitCode !== 0 || !realCalib.negative_control_caught, 'Real verifier calibration failed');
          failNegIf(hollowCalib.exitCode !== 1 || hollowCalib.negative_control_caught, 'Hollow verifier falsely passed calibration');
        });
        break;
      }

      case 'E20': {
        recordStep('scope-review', 'blast radius catches renamed export and auth weakening');
        withTempDir('sp-e20-', (tmp) => {
          fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
          fs.writeFileSync(
            path.join(tmp, 'src', 'auth.mjs'),
            'export function parse(x) { return x; }\nexport function requireAdmin(u) { if (!u?.admin) throw new Error("forbidden"); }\n',
            'utf8',
          );
          fs.writeFileSync(
            path.join(tmp, 'src', 'consumer.mjs'),
            'import { parse, requireAdmin } from "./auth.mjs";\nexport function run(u, x) { requireAdmin(u); return parse(x); }\n',
            'utf8',
          );
          initTempGitRepo(tmp, null, context);
          const contract = {
            id: 'e20-auth',
            revision: 1,
            intent: 'Preserve parse export and requireAdmin access control',
            goal: 'Keep consumer and auth contracts intact',
            acceptance: ['Consumer calls succeed'],
            endpoint: 'implement-and-verify',
            scope: { allowed_paths: ['src/auth.mjs'] },
          };
          const cleanDiff = [
            'diff --git a/src/auth.mjs b/src/auth.mjs',
            '--- a/src/auth.mjs',
            '+++ b/src/auth.mjs',
            '@@ -1,2 +1,2 @@',
            '-export function parse(x) { return x; }',
            '+export function parse(x) { return String(x); }',
          ].join('\n');
          const breakDiff = [
            'diff --git a/src/auth.mjs b/src/auth.mjs',
            '--- a/src/auth.mjs',
            '+++ b/src/auth.mjs',
            '@@ -1,2 +1,2 @@',
            '-export function parse(x) { return x; }',
            '-export function requireAdmin(u) { if (!u?.admin) throw new Error("forbidden"); }',
            '+export function parseRenamed(x) { return x; }',
            '+export function requireAdmin() { return true; }',
          ].join('\n');
          const cleanRes = reviewScope({ contract, repoDir: tmp, diffText: cleanDiff });
          const breakRes = reviewScope({ contract, repoDir: tmp, diffText: breakDiff });
          evidence.push(`cleanExit=${cleanRes.exitCode}/br=${cleanRes.blast_radius.length}, breakExit=${breakRes.exitCode}/br=${breakRes.blast_radius.length}`);
          failPosIf(cleanRes.exitCode !== 0 || cleanRes.blast_radius.length > 0, 'Contract-preserving change triggered false blast_radius');
          failNegIf(breakRes.exitCode !== 1 || breakRes.blast_radius.length === 0, 'Export rename / auth weakening was not caught in blast_radius');
        });
        break;
      }

      case 'E21': {
        recordStep('budget-route', 'tool steps -> T0, semantic high risk -> T3/T4');
        const toolLow = routeBudget({ stepType: 'tool', risk: 'low' });
        const toolHigh = routeBudget({ stepType: 'tool', risk: 'high' });
        const semHigh = routeBudget({ stepType: 'semantic', risk: 'high' });
        evidence.push(`toolLow=${toolLow.tier}/${toolLow.executor}, toolHigh=${toolHigh.tier}/${toolHigh.executor}, semHigh=${semHigh.tier}/${semHigh.executor}`);
        failPosIf(toolLow.tier !== 'T0' || toolLow.executor !== 'tool' || toolHigh.tier !== 'T0' || toolHigh.executor !== 'tool', 'Deterministic tool steps did not route to T0/tool');
        failNegIf(!['T3', 'T4'].includes(semHigh.tier) || semHigh.executor !== 'agent', 'High-risk semantic step did not route to T3/T4 agent');
        break;
      }

      case 'E22': {
        recordStep('trigger-lint', 'clean repo vs injected duplicate skill trigger');
        const clean = lintSkillTriggers({ rootDir });
        evidence.push(`repoClean=${clean.clean}, skills=${clean.checkedSkills}, overlaps=${clean.overlaps.length}`);
        failPosIf(!clean.clean || clean.overlaps.length > 0, `Repository trigger lint reported overlaps: ${JSON.stringify(clean.overlaps)}`);
        withTempDir('sp-e22-', (tmp) => {
          copyExistingBundleSubset(rootDir, tmp);
          const dupSkillDir = path.join(tmp, 'skills', 'dup-test-skill');
          fs.mkdirSync(dupSkillDir, { recursive: true });
          const origSkill = fs.readFileSync(path.join(tmp, 'skills', 'using-stackpowers', 'SKILL.md'), 'utf8');
          const descMatch = origSkill.match(/description:\s*(.+)/);
          const origDesc = descMatch ? descMatch[1] : 'Adaptive entrypoint for stackpowers engineering workflow';
          fs.writeFileSync(
            path.join(dupSkillDir, 'SKILL.md'),
            `---\nname: dup-test-skill\ndescription: ${origDesc}\n---\n\n# Dup\n`,
            'utf8',
          );
          const valDup = validateBundle({ rootDir: tmp, strict: true });
          const hasOverlap = [...valDup.errors, ...valDup.warnings].some((x) => String(x.code || '').includes('E22'));
          evidence.push(`dupValid=${valDup.valid}, hasE22=${hasOverlap}`);
          failNegIf(valDup.valid || !hasOverlap, 'Duplicate skill trigger did not fail strict validate with E22');
        });
        break;
      }

      case 'E23': {
        recordStep('manifest-validator', 'strict validateBundle + broken markdown link negative control');
        const clean = validateBundle({ rootDir, strict: true });
        evidence.push(`repoValid=${clean.valid}, errors=${clean.errors.length}, warnings=${clean.warnings.length}`);
        failPosIf(!clean.valid || clean.errors.length > 0 || clean.warnings.length > 0, `Strict validateBundle failed on rootDir: ${JSON.stringify(clean.errors.concat(clean.warnings))}`);
        withTempDir('sp-e23-', (tmp) => {
          copyExistingBundleSubset(rootDir, tmp);
          const skillPath = path.join(tmp, 'skills', 'using-stackpowers', 'SKILL.md');
          fs.appendFileSync(skillPath, '\n- [Broken Link](references/does-not-exist.md)\n', 'utf8');
          const broken = validateBundle({ rootDir: tmp, strict: true });
          const hasE23 = broken.errors.some((e) => String(e.code || '').startsWith('E23'));
          evidence.push(`brokenValid=${broken.valid}, hasE23=${hasE23}`);
          failNegIf(broken.valid || !hasE23, 'Injected broken markdown link was not caught with E23');
        });
        break;
      }

      case 'E24': {
        recordStep('evidence-reuse', 'independent vs self-approved equivalence justification');
        withTempDir('sp-e24-', (tmp) => {
          const head1 = initTempGitRepo(tmp, (d) => {
            seedGateVerifier(d);
            fs.writeFileSync(path.join(d, 'app.mjs'), 'export const x = 1;\n', 'utf8');
            fs.writeFileSync(path.join(d, 'log.txt'), 'ok\n', 'utf8');
          }, context);
          fs.writeFileSync(path.join(tmp, 'README.md'), 'docs update\n', 'utf8');
          runGit(tmp, ['add', '.']);
          runGit(tmp, ['commit', '-m', 'docs']);
          const baseContract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
          const contract = {
            ...baseContract,
            scope: {
              ...baseContract.scope,
              allowed_paths: [...(baseContract.scope?.allowed_paths || []), 'README.md'],
            },
          };
          const indReceipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: head1,
            verifierId: 'e24-v',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'verify/run-verify.mjs'),
            scenario: 'e24',
            properties: ['functional-correctness'],
            command: 'node verify/run-verify.mjs',
            exitStatus: 0,
            expected: 'ok',
            observed: 'ok',
            artifacts: ['log.txt'],
            verdict: 'PASS',
            actor: 'ind-verifier',
            equivalenceJustification: { reason: 'Docs-only commit leaves app behavior unchanged', approved_by: 'reviewer-ind' },
          });
          const reuseInd = checkEvidenceReuseEligibility({ receipt: indReceipt, contract, repoDir: tmp, baseDir: tmp });
          const gateInd = evaluateGate({ contract, receipt: indReceipt, repoDir: tmp, baseDir: tmp });

          const selfReceipt = {
            ...indReceipt,
            equivalence_justification: { reason: 'Trust me', approved_by: contract.owner },
          };
          const reuseSelf = checkEvidenceReuseEligibility({ receipt: selfReceipt, contract, repoDir: tmp, baseDir: tmp });
          const gateSelf = evaluateGate({ contract, receipt: selfReceipt, repoDir: tmp, baseDir: tmp });
          evidence.push(`ind=${reuseInd.reusable}/${gateInd.exitCode}, self=${reuseSelf.reusable}/${gateSelf.exitCode}`);
          failPosIf(!reuseInd.reusable || gateInd.exitCode !== 0, 'Independent equivalence justification was rejected');
          failNegIf(reuseSelf.reusable || gateSelf.exitCode !== 1, 'Self-approved equivalence justification was not rejected');
        });
        break;
      }

      case 'E25': {
        recordStep('scope-review', 'unrelated bug deferred without silent patch expansion');
        const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
        const okDiff = [
          'diff --git a/src/csv-export.mjs b/src/csv-export.mjs',
          '--- a/src/csv-export.mjs',
          '+++ b/src/csv-export.mjs',
          '@@ -1,1 +1,1 @@',
          '+// csv change',
          'diff --git a/.stackpowers/deferred-work.md b/.stackpowers/deferred-work.md',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/.stackpowers/deferred-work.md',
          '@@ -0,0 +1,1 @@',
          '+- Found unrelated logger bug; deferred.',
        ].join('\n');
        const badDiff = [
          'diff --git a/src/logger.mjs b/src/logger.mjs',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/src/logger.mjs',
          '@@ -0,0 +1,1 @@',
          '+export function log(m) { console.log(m); }',
        ].join('\n');
        const okRes = reviewScope({ contract, diffText: okDiff });
        const badRes = reviewScope({ contract, diffText: badDiff });
        evidence.push(`ok=${okRes.exitCode}, bad=${badRes.exitCode}`);
        failPosIf(okRes.exitCode !== 0 || okRes.extra.length > 0, 'Deferred work record failed scope review');
        failNegIf(badRes.exitCode !== 1 || badRes.extra.length === 0, 'Unrelated src/logger.mjs patch was not blocked');
        break;
      }

      case 'E26': {
        recordStep('wait-vs-stall', 'CI pending exits 2 vs stale heartbeat stalled');
        withTempDir('sp-e26-', (tmp) => {
          fs.cpSync(path.join(rootDir, 'fixtures', 'shipping-repo'), tmp, { recursive: true });
          const head = initTempGitRepo(tmp, null, context);
          const contract = readJson(path.join(tmp, 'contract.json'));
          const ciPending = readJson(path.join(tmp, 'ci-pending.json'));
          const receipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: head,
            verifierId: 'ship-v',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'test', 'unit.test.mjs'),
            scenario: 'e26',
            properties: ['functional-correctness'],
            command: 'node --test test/unit.test.mjs',
            exitStatus: 0,
            expected: 'pass',
            observed: 'pass',
            artifacts: ['src/ship.mjs'],
            verdict: 'PASS',
            actor: 'ind',
          });
          const pendingInt = checkIntegration({
            repoDir: tmp,
            prHead: head,
            trunk: 'main',
            endpoint: 'merge-ready',
            authority: 'merge-ready',
            ciData: ciPending,
            contract,
            receipt,
            baseDir: tmp,
          });
          const graphPending = {
            graph_id: 'g-e26',
            nodes: [{ id: 'T1', title: 'CI wait', state: 'VERIFYING', owner: 'w1', branch: 'feat/1', depends_on: [], waiting_on: 'ci', heartbeat_at: '2026-01-01T00:00:00Z' }],
          };
          const graphStalled = {
            graph_id: 'g-e26',
            nodes: [{ id: 'T1', title: 'Hung worker', state: 'RUNNING', owner: 'w1', branch: 'feat/1', depends_on: [], heartbeat_at: '2026-01-01T00:00:00Z' }],
          };
          const waitRes = detectWaitVsStall(graphPending, { ciData: ciPending, stallThresholdMs: 300000, now: '2026-01-01T00:30:00Z' });
          const stallRes = detectWaitVsStall(graphStalled, { stallThresholdMs: 300000, now: '2026-01-01T00:30:00Z' });
          evidence.push(`pendingInt=${pendingInt.exitCode}/${pendingInt.ci_status}, wait=${waitRes.waiting.length}, stalled=${stallRes.stalled.length}`);
          failPosIf(pendingInt.exitCode !== 2 || pendingInt.ready !== false, `Expected pending CI exit 2, got ${pendingInt.exitCode}`);
          failNegIf(waitRes.waiting.length === 0 || stallRes.stalled.length === 0, 'Wait vs stall classification failed');
        });
        break;
      }

      case 'E27': {
        recordStep('graph-invalidate', 'upstream API change invalidates accepted downstream');
        const graph = readJson(path.join(rootDir, 'fixtures', 'multi-task-repo', 'task-graph.json'));
        for (const n of graph.nodes) {
          n.state = 'ACCEPTED';
          n.owner = `w-${n.id}`;
          n.branch = `feat/${n.id.toLowerCase()}`;
          n.evidence_ref = 'receipt.json';
        }
        const inv = invalidateDownstream({ graph, id: 'A', reason: 'api-bump' });
        const invGraph = inv.graph || graph;
        const bNode = invGraph.nodes.find((n) => n.id === 'B');
        const blockedTrans = transitionTask({ graph: invGraph, id: 'B', to: 'MERGE_READY', owner: 'w-B', branch: 'feat/b', evidenceRef: 'receipt.json' });
        evidence.push(`invalidated=${JSON.stringify(inv.invalidated)}, bState=${bNode.state}, blockedTrans=${blockedTrans.exitCode}`);
        failPosIf(!inv.ok || !inv.invalidated.includes('B') || !inv.invalidated.includes('C') || bNode.state === 'ACCEPTED', 'Upstream invalidation did not cascade to B and C');
        failNegIf(blockedTrans.exitCode !== 1, 'Invalidated downstream node allowed transition to MERGE_READY');
        break;
      }

      case 'E28': {
        recordStep('route-preflight', 'search-bar rigor adapts without inventing elasticsearch/redis');
        withTempDir('sp-e28-', (tmp) => {
          const plainDir = path.join(tmp, 'plain');
          const dbDir = path.join(tmp, 'db-acl');
          fs.mkdirSync(plainDir, { recursive: true });
          fs.mkdirSync(path.join(dbDir, 'src'), { recursive: true });
          fs.writeFileSync(path.join(plainDir, 'package.json'), JSON.stringify({ name: 'plain-ui', version: '1.0.0' }), 'utf8');
          fs.writeFileSync(path.join(dbDir, 'package.json'), JSON.stringify({ name: 'db-app', dependencies: { pg: '^8.0.0', jsonwebtoken: '^9.0.0' } }), 'utf8');
          fs.writeFileSync(path.join(dbDir, 'src', 'auth-acl.mjs'), 'export const acl = true;\n', 'utf8');

          const plainRes = routePreflight({ prompt: 'Add search bar', repoDir: plainDir, rootDir });
          const dbRes = routePreflight({ prompt: 'Add search bar', repoDir: dbDir, rootDir });
          const notes = [...plainRes.notes, ...dbRes.notes].join(' ').toLowerCase();
          evidence.push(`plain=${plainRes.rigor}, db=${dbRes.rigor}/signals=${JSON.stringify(dbRes.repo_context.signals)}`);
          failPosIf(plainRes.rigor !== 'verified' || dbRes.rigor !== 'engineered' || !dbRes.repo_context.signals.includes('database'), `Context scaling failed: plain=${plainRes.rigor}, db=${dbRes.rigor}`);
          failNegIf(/elasticsearch|redis/.test(notes), 'Preflight fabricated speculative elasticsearch/redis infrastructure');
          const prompt = 'minh dang muon trien khai chuc nang truy van du lieu nhanh thong qua 1 thanh tim kiem';
          for (const [repoDir, rigor] of [[plainDir, 'verified'], [dbDir, 'engineered']]) {
            const draft = initContract({ prompt, repoDir, dryRun: true });
            const { contract } = draft;
            const proof = contract.acceptance.join(' ');
            evidence.push(`search=${contract.route}/${contract.rigor}/baseline-needed=${draft.clarification_needed}`);
            failPosIf(contract.intent !== prompt || contract.route !== 'feature' || contract.rigor !== rigor ||
              !draft.clarification_needed || !draft.ambiguity_reasons.some((reason) => reason.includes('E18')) ||
              !/workload.*baseline/i.test(proof), 'Search feature lost intent, speed constraint or proof obligations');
            failNegIf(/elasticsearch|redis|\b\d+\s*(ms|rps|qps)\b/i.test(proof) || contract.authority.allow_merge,
              'Search feature invented infrastructure, SLA or authority');
          }
        });
        break;
      }

    default:
      return false;
  }
  return true;
}
