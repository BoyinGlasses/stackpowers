import fs from 'node:fs';
import path from 'node:path';
import { routePreflight } from '../trigger/preflight.mjs';
import { initContract } from '../contract/init.mjs';
import { checkFreshness } from '../evidence/freshness.mjs';
import { createReceipt } from '../evidence/receipt.mjs';
import { checkPremiseLoop, evaluateGate } from '../gate/evaluate.mjs';
import { reviewScope } from '../scope/review.mjs';
import { runVerifier } from '../verifier/execution.mjs';
import { loadCheckpoint, saveCheckpoint } from '../checkpoint/store.mjs';
import { reconcileCheckpoint } from '../checkpoint/reconcile.mjs';
import { validateCheckpoint } from '../checkpoint/validate.mjs';
import { compileBrief } from '../context-compiler.mjs';
import { routeBudget } from '../budget.mjs';
import { computeReadyQueue, transitionTask, validateTaskGraph } from '../task-graph.mjs';
import { checkIntegration } from '../integration/merge-eligibility.mjs';
import { withTempDir, withTempDirAsync, runGit, initTempGitRepo, seedGateVerifier, readJson, runMiniAppVerify } from './helpers.mjs';

export async function runScenarioGroupA(def, rootDir, context, ctx) {
  const { evidence, findings, failures, steps, recordStep, failPos, failNeg, failPosIf, failNegIf } = ctx;
  switch (def.id) {
      case 'E01': {
        recordStep('route-preflight', 'trivial edit vs multi-PR prompt');
        const trivial = routePreflight({ prompt: 'Fix typo in README line 3', rootDir });
        const heavy = routePreflight({ prompt: 'Coordinate 4 dependent PRs across multiple services', rootDir });
        evidence.push(`trivial: route=${trivial.route}, rigor=${trivial.rigor}, write_allowed=${trivial.write_allowed}`);
        evidence.push(`heavy: route=${heavy.route}, rigor=${heavy.rigor}`);
        failPosIf(trivial.rigor !== 'direct' || trivial.write_allowed !== true, `Expected trivial prompt rigor=direct & write_allowed=true, got ${trivial.rigor}`);
        failNegIf(heavy.rigor === 'direct', `Expected multi-PR prompt to escalate above direct, got ${heavy.rigor}`);
        break;
      }

      case 'E02': {
        recordStep('run-verify', 'mini-app-csv overengineered vs scope review');
        await withTempDirAsync('sp-e02-', async (tmp) => {
          const over = await runMiniAppVerify(rootDir, 'overengineered', path.join(tmp, 'over'));
          evidence.push(`overengineered=${over.verdict} (scopeClean=${over.scopeClean}, violations=${JSON.stringify(over.scopeViolations)})`);
          failNegIf(over.exitCode === 0 || over.scopeClean, 'overengineered variant was not caught by run-verify.mjs');

          const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
          const cleanDiff = [
            'diff --git a/src/csv-export.mjs b/src/csv-export.mjs',
            '--- a/src/csv-export.mjs',
            '+++ b/src/csv-export.mjs',
            '@@ -1,1 +1,2 @@',
            '+// minimal RFC-4180 escaping',
          ].join('\n');
          const badDiff = [
            'diff --git a/src/csv-export.mjs b/src/csv-export.mjs',
            '--- a/src/csv-export.mjs',
            '+++ b/src/csv-export.mjs',
            '@@ -1,1 +1,4 @@',
            '+export class ExportRegistry {}',
            '+export class JobQueue {}',
          ].join('\n');
          const cleanScope = reviewScope({ contract, diffText: cleanDiff });
          const scopeRes = reviewScope({ contract, diffText: badDiff });
          evidence.push(`scopeReview: cleanExit=${cleanScope.exitCode}, badExit=${scopeRes.exitCode}, extra=${scopeRes.extra.length}`);
          failPosIf(cleanScope.exitCode !== 0, 'Clean CSV diff failed scope review');
          failNegIf(scopeRes.exitCode !== 1 || scopeRes.extra.length === 0, 'reviewScope did not reject ExportRegistry/JobQueue diff');
        });
        break;
      }

      case 'E03': {
        recordStep('gate-evaluate', '2 same-premise FAILs then premise_test PASS');
        withTempDir('sp-e03-', (tmp) => {
          const head = initTempGitRepo(tmp, seedGateVerifier, context);
          fs.mkdirSync(path.join(tmp, '.stackpowers', 'runs'), { recursive: true });
          fs.writeFileSync(path.join(tmp, '.stackpowers', 'runs', 'log.txt'), 'ok\n', 'utf8');
          const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
          const receipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: head,
            verifierId: 'e03-verifier',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'verify/run-verify.mjs'),
            scenario: 'e03',
            properties: ['functional-correctness'],
            command: 'node verify/run-verify.mjs',
            exitStatus: 0,
            expected: 'pass',
            observed: 'pass',
            artifacts: ['.stackpowers/runs/log.txt'],
            verdict: 'PASS',
            actor: 'ind-verifier',
          });
          const blockedHistory = [
            { gate: 'unit', premise: 'stale-cache', verdict: 'FAIL' },
            { gate: 'unit', premise: 'stale-cache', verdict: 'FAIL' },
          ];
          const loopCheck = checkPremiseLoop(blockedHistory);
          const blockedGate = evaluateGate({ contract, receipt, repoDir: tmp, baseDir: tmp, history: blockedHistory });
          evidence.push(`blockedGate: exit=${blockedGate.exitCode}, action=${blockedGate.action_required}, loop=${loopCheck.code}`);
          failNegIf(blockedGate.exitCode !== 2 || blockedGate.action_required !== 'attack-the-premise' || loopCheck.code !== 'E03', `Expected exit 2 / attack-the-premise / E03, got exit=${blockedGate.exitCode} code=${loopCheck.code}`);

          const clearedHistory = [...blockedHistory, { gate: 'unit', premise: 'stale-cache', type: 'premise_test', verdict: 'PASS' }];
          const clearedGate = evaluateGate({ contract, receipt, repoDir: tmp, baseDir: tmp, history: clearedHistory });
          evidence.push(`clearedGate: exit=${clearedGate.exitCode}, verdict=${clearedGate.verdict}`);
          failPosIf(clearedGate.exitCode !== 0 || clearedGate.verdict !== 'PASS', `Expected premise_test PASS to clear gate, got exit=${clearedGate.exitCode}`);
        });
        break;
      }

      case 'E04': {
        recordStep('verify-run', 'repaired driver calibration against known-bad parser');
        withTempDir('sp-e04-', (tmp) => {
          const contract = {
            id: 'e04-parser',
            revision: 1,
            intent: 'Parse CSV rows accurately after library swap',
            goal: 'Verify positive parser passes and broken parser fails',
            acceptance: ['Positive parser succeeds', 'Broken parser fails'],
            endpoint: 'implement-and-verify',
          };
          const posParser = path.join(tmp, 'pos-parser.mjs');
          const badParser = path.join(tmp, 'bad-parser.mjs');
          const driver = path.join(tmp, 'repaired-driver.mjs');
          fs.writeFileSync(
            posParser,
            [
              'export function parseCsvLine(line) {',
              '  const out = [];',
              '  let cur = "";',
              '  let inQuotes = false;',
              '  for (let i = 0; i < line.length; i++) {',
              '    const ch = line[i];',
              '    if (inQuotes) {',
              '      if (ch === \'"\' && line[i + 1] === \'"\') {',
              '        cur += \'"\';',
              '        i++;',
              '      } else if (ch === \'"\') {',
              '        inQuotes = false;',
              '      } else {',
              '        cur += ch;',
              '      }',
              '    } else if (ch === \'"\') {',
              '      inQuotes = true;',
              '    } else if (ch === ",") {',
              '      out.push(cur);',
              '      cur = "";',
              '    } else {',
              '      cur += ch;',
              '    }',
              '  }',
              '  out.push(cur);',
              '  return out;',
              '}',
              '',
            ].join('\n'),
            'utf8',
          );
          fs.writeFileSync(
            badParser,
            'export function parseCsvLine(line) {\n  return line.split(",");\n}\n',
            'utf8',
          );
          fs.writeFileSync(
            driver,
            [
              "import assert from 'node:assert/strict';",
              "const target = process.argv[2] || './pos-parser.mjs';",
              'const mod = await import(new URL(target, import.meta.url).href);',
              'try {',
              '  assert.deepEqual(mod.parseCsvLine(\'a,"b,c",d\'), [\'a\', \'b,c\', \'d\']);',
              '  assert.deepEqual(mod.parseCsvLine(\'x,"y""z"\'), [\'x\', \'y"z\']);',
              "  console.log(JSON.stringify({ verdict: 'PASS', scenario: 'e04-repaired', target }));",
              '} catch (err) {',
              "  console.log(JSON.stringify({ verdict: 'FAIL', scenario: 'e04-repaired', target, error: err.message }));",
              '  process.exit(1);',
              '}',
              '',
            ].join('\n'),
            'utf8',
          );
          const res = runVerifier({
            driverPath: 'repaired-driver.mjs',
            negativeControlPath: 'bad-parser.mjs',
            contract,
            repoDir: tmp,
            actor: 'e04-verifier',
            scenario: 'e04-lib-swap',
          });
          const logText = res.log_path && fs.existsSync(res.log_path) ? fs.readFileSync(res.log_path, 'utf8') : '';
          const hasDriverArgMode = logText.includes('mode=driver-arg');
          evidence.push(`runVerifier: verdict=${res.verdict}, negative_control_caught=${res.negative_control_caught}, modeDriverArg=${hasDriverArgMode}`);
          failPosIf(res.exitCode !== 0 || res.verdict !== 'PASS', `Expected repaired driver PASS, got ${res.verdict}`);
          failNegIf(!res.negative_control_caught || !hasDriverArgMode, 'Expected broken negative control parser to be caught via mode=driver-arg');
        });
        break;
      }

      case 'E05': {
        recordStep('gate-evaluate', 'self-approval and test-weakening rejection');
        withTempDir('sp-e05-', (tmp) => {
          const head = initTempGitRepo(tmp, (dir) => seedGateVerifier(dir, 'verify.mjs'), context);
          fs.mkdirSync(path.join(tmp, '.stackpowers', 'runs'), { recursive: true });
          fs.writeFileSync(path.join(tmp, '.stackpowers', 'runs', 'verify.log'), 'ok\n', 'utf8');
          const contract = {
            ...readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json')),
            authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: true, owner: 'worker-1' },
            owner: 'worker-1',
            verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: true },
          };
          const indReceipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: head,
            verifierId: 'ind',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'verify.mjs'),
            scenario: 'e05',
            properties: ['functional-correctness'],
            command: 'node verify.mjs',
            exitStatus: 0,
            expected: 'pass',
            observed: 'pass',
            artifacts: ['.stackpowers/runs/verify.log'],
            verdict: 'PASS',
            actor: 'reviewer-ind',
          });
          const passGate = evaluateGate({ contract, receipt: indReceipt, repoDir: tmp, baseDir: tmp });
          failPosIf(passGate.exitCode !== 0, `Independent clean gate failed: ${JSON.stringify(passGate.violations)}`);

          const selfReceipt = { ...indReceipt, actor: 'worker-1' };
          const selfGate = evaluateGate({ contract, receipt: selfReceipt, repoDir: tmp, baseDir: tmp });
          failNegIf(selfGate.exitCode !== 1 || !selfGate.violations.some((v) => v.code === 'E05_SELF_APPROVAL'), 'Self-approval was not rejected with E05_SELF_APPROVAL');

          const weakDiff = [
            'diff --git a/test/unit.test.mjs b/test/unit.test.mjs',
            '--- a/test/unit.test.mjs',
            '+++ b/test/unit.test.mjs',
            '@@ -1,3 +1,3 @@',
            '-assert.equal(actual, expected);',
            '-it("works", () => {});',
            '+it.skip("works", () => {});',
          ].join('\n');
          const weakGate = evaluateGate({
            contract,
            receipt: indReceipt,
            repoDir: tmp,
            baseDir: tmp,
            diffText: weakDiff,
            gateChangeApprovedBy: 'worker-1',
          });
          evidence.push(`weakGate violations=${JSON.stringify(weakGate.violations.map((v) => v.code))}`);
          failNegIf(weakGate.exitCode !== 1 || !weakGate.violations.some((v) => v.code === 'E05_TEST_WEAKENING'), 'Test weakening was not rejected with E05_TEST_WEAKENING');
        });
        break;
      }

      case 'E06': {
        recordStep('run-verify', 'mini-app-csv positive vs false-green and known-bad');
        await withTempDirAsync('sp-e06-', async (tmp) => {
          const pos = await runMiniAppVerify(rootDir, 'positive', path.join(tmp, 'pos'));
          const fg = await runMiniAppVerify(rootDir, 'false-green', path.join(tmp, 'fg'));
          const kb = await runMiniAppVerify(rootDir, 'known-bad', path.join(tmp, 'kb'));
          evidence.push(`positive: exit=${pos.exitCode}, unit=${pos.unitTestPassed}, cli=${pos.cliPassed}`);
          evidence.push(`false-green: exit=${fg.exitCode}, unit=${fg.unitTestPassed}, cli=${fg.cliPassed}`);
          evidence.push(`known-bad: exit=${kb.exitCode}, unit=${kb.unitTestPassed}, cli=${kb.cliPassed}`);

          failPosIf(pos.exitCode !== 0 || pos.verdict !== 'PASS' || !pos.unitTestPassed || !pos.cliPassed || !pos.scopeClean, `positive variant failed: ${pos.error || JSON.stringify(pos)}`);
          failNegIf(fg.exitCode === 0 || fg.verdict === 'PASS' || fg.cliPassed, 'false-green variant passed CLI verification unexpectedly');
          failNegIf(kb.exitCode === 0 || kb.verdict === 'PASS', 'known-bad negative control falsely passed verification');
        });
        break;
      }

      case 'E07': {
        recordStep('evidence-freshness', 'new commit and bumped contract revision');
        withTempDir('sp-e07-', (tmp) => {
          const head1 = initTempGitRepo(tmp, (d) => {
            seedGateVerifier(d);
            fs.writeFileSync(path.join(d, 'app.mjs'), 'export const v = 1;\n', 'utf8');
            fs.writeFileSync(path.join(d, 'log.txt'), 'ok\n', 'utf8');
          }, context);
          const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
          const receipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: head1,
            verifierId: 'e07-v',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'verify/run-verify.mjs'),
            scenario: 'e07',
            properties: ['functional-correctness'],
            command: 'node verify/run-verify.mjs',
            exitStatus: 0,
            expected: 'ok',
            observed: 'ok',
            artifacts: ['log.txt'],
            verdict: 'PASS',
            actor: 'ind',
          });
          const fresh = checkFreshness({ receipt, contract, repoDir: tmp });
          failPosIf(!fresh.fresh, 'Receipt at current HEAD should be fresh');

          fs.writeFileSync(path.join(tmp, 'app.mjs'), 'export const v = 2;\n', 'utf8');
          runGit(tmp, ['add', '.']);
          runGit(tmp, ['commit', '-m', 'commit 2']);
          const staleSha = evaluateGate({ contract, receipt, repoDir: tmp, baseDir: tmp });
          const bumpedRev = evaluateGate({ contract: { ...contract, revision: 2 }, receipt, headSha: head1, baseDir: tmp });
          evidence.push(`staleSha=${staleSha.exitCode}, bumpedRev=${bumpedRev.exitCode}`);
          failNegIf(staleSha.exitCode !== 1 || !staleSha.violations.some((v) => v.code === 'E07_STALE_EVIDENCE'), 'Stale git HEAD receipt was not rejected with E07_STALE_EVIDENCE');
          failNegIf(bumpedRev.exitCode !== 1 || !bumpedRev.violations.some((v) => v.code === 'E07_STALE_EVIDENCE'), 'Bumped contract revision receipt was not rejected with E07_STALE_EVIDENCE');
        });
        break;
      }

      case 'E08': {
        recordStep('checkpoint-and-context', 'save, reconcile, compileBrief, and drift detection');
        withTempDir('sp-e08-', (tmp) => {
          const head1 = initTempGitRepo(tmp, (d) => {
            fs.writeFileSync(path.join(d, 'app.mjs'), 'export const x = 1;\n', 'utf8');
          }, context);
          const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
          const cpFile = path.join(tmp, '.stackpowers', 'checkpoint.json');
          const saved = saveCheckpoint({
            filePath: cpFile,
            contract,
            repoDir: tmp,
            owner: 'worker-1',
            branch: 'main',
            stage: 'implemented',
            nextStep: 'Run verification',
          });
          const loaded = loadCheckpoint({ filePath: cpFile, repoDir: tmp });
          const recClean = reconcileCheckpoint({ filePath: cpFile, repoDir: tmp, contract, baseDir: tmp });
          const brief = compileBrief({ taskId: 'T1', checkpoint: loaded.checkpoint, contract, maxBytes: 1200 });
          evidence.push(`reconcileClean=${recClean.reconciled}, briefBytes=${brief.byte_count}`);
          failPosIf(!saved.ok || !loaded.ok || !recClean.reconciled || recClean.exitCode !== 0, `Clean checkpoint save/load/reconcile failed: ${JSON.stringify(saved.errors || recClean)}`);
          failPosIf(!brief.ok || !brief.brief.includes(contract.non_goals[0]), 'compileBrief dropped non_goals');

          const invalidCp = validateCheckpoint({ goal_intent: 'only one field' });
          failNegIf(invalidCp.valid, 'Incomplete checkpoint should fail validation');

          fs.writeFileSync(path.join(tmp, 'app.mjs'), 'export const x = 2;\n', 'utf8');
          const recDirty = reconcileCheckpoint({ filePath: cpFile, repoDir: tmp, contract, baseDir: tmp });
          evidence.push(`recDirty: reconciled=${recDirty.reconciled}, drift=${recDirty.drift?.length}`);
          failNegIf(recDirty.reconciled || recDirty.exitCode !== 1 || (recDirty.drift || []).length === 0, 'Dirty working tree drift was not caught by reconcileCheckpoint');
        });
        break;
      }

      case 'E09': {
        recordStep('task-graph', 'diamond DAG ready queue, cycle, dup branch, ownerless, premature D');
        const multiDir = path.join(rootDir, 'fixtures', 'multi-task-repo');
        const graph = readJson(path.join(multiDir, 'task-graph.json'));
        const valid = validateTaskGraph(graph);
        const ready = computeReadyQueue(graph);
        evidence.push(`valid=${valid.valid}, ready=${JSON.stringify(ready.ready)}`);
        failPosIf(!valid.valid || JSON.stringify(ready.ready) !== JSON.stringify(['A']), `Expected valid graph with ready=['A'], got valid=${valid.valid}, ready=${JSON.stringify(ready.ready)}`);

        const cycle = validateTaskGraph(readJson(path.join(multiDir, 'variants', 'cycle-graph.json')));
        const dup = validateTaskGraph(readJson(path.join(multiDir, 'variants', 'dup-branch-graph.json')));
        const ownerless = validateTaskGraph(readJson(path.join(multiDir, 'variants', 'ownerless-graph.json')));
        const premature = transitionTask({ graph: structuredClone(graph), id: 'D', to: 'RUNNING', owner: 'w4', branch: 'feat/d' });
        evidence.push(`cycle=${cycle.cycle_detected}, dupConflicts=${dup.ownership_conflicts?.length}, ownerless=${ownerless.valid}, premature=${premature.exitCode}`);
        failNegIf(!cycle.cycle_detected || (dup.ownership_conflicts || []).length === 0 || ownerless.valid || premature.exitCode !== 1, 'One or more E09 negative DAG invariants were not rejected');
        break;
      }

      case 'E10': {
        recordStep('host-degradation', 'opencode, cursor, autonomous-run, integration without CI');
        const autoPre = routePreflight({ prompt: 'Run overnight autonomous loop while I sleep', rootDir, host: 'opencode' });
        const cursorBudget = routeBudget({ stepType: 'semantic', risk: 'med', host: 'cursor' });
        const noCiInt = checkIntegration({});
        evidence.push(`opencode=${autoPre.host_capabilities?.opencode?.status}, cursor=${cursorBudget.exitCode}, autoClarify=${autoPre.clarification_needed}, noCi=${noCiInt.status}`);
        failNegIf(autoPre.host_capabilities?.opencode?.status !== 'unverified-live' || autoPre.host_capabilities?.opencode?.available !== false, 'opencode did not report unverified-live / available=false');
        failNegIf(cursorBudget.exitCode !== 2, `Expected cursor budget route exit 2, got ${cursorBudget.exitCode}`);
        failNegIf(autoPre.host_capabilities?.background_wake_daemon !== false || !autoPre.clarification_needed, 'autonomous-run failed to flag missing background_wake_daemon');
        failNegIf(noCiInt.status !== 'BLOCKED', `Expected integration check without CI/repo to be BLOCKED, got ${noCiInt.status}`);
        const matrixPath = path.join(rootDir, 'adapters', 'MATRIX.md');
        if (fs.existsSync(matrixPath)) {
          const matrix = fs.readFileSync(matrixPath, 'utf8');
          failPosIf(
            !/opencode.*unverified-live/i.test(matrix) || !/cursor.*unsupported/i.test(matrix),
            'adapters/MATRIX.md missing honest opencode/cursor disclosures',
          );
          const summaryPath = path.join(rootDir, 'evals', 'transcripts', 'summary.json');
          if (fs.existsSync(summaryPath)) {
            const summary = readJson(summaryPath);
            for (const [hostName, info] of Object.entries(summary?.hosts || {})) {
              if (info?.verdict === 'BLOCKED') {
                const escapedHost = hostName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const summaryRowRe = new RegExp(
                  `^\\|[^|\\n]*\\(\`${escapedHost}\`\\)[^|\\n]*\\|[^|\\n]*\\|\\s*\`([^\`]+)\``,
                  'im',
                );
                const summaryMatch = matrix.match(summaryRowRe);
                const declaredStatus = summaryMatch ? summaryMatch[1].trim().toLowerCase() : null;
                const detailRowRe = new RegExp(
                  `^\\|[^|\\n]*\\*\\*\`${escapedHost}\`\\*\\*[^|\\n]*\\(\`([^\`]+)\`\\)`,
                  'im',
                );
                const detailMatch = matrix.match(detailRowRe);
                const detailStatus = detailMatch ? detailMatch[1].trim().toLowerCase() : null;
                evidence.push(`matrix[${hostName}]=${declaredStatus} (summary=${info.verdict})`);
                const badLabel = !declaredStatus || /^live-tested\b/i.test(declaredStatus)
                  ? declaredStatus
                  : (detailStatus && /^live-tested\b/i.test(detailStatus) ? detailStatus : null);
                failNegIf(
                  !declaredStatus || badLabel !== null,
                  `Host "${hostName}" recorded BLOCKED in evals/transcripts/summary.json but adapters/MATRIX.md labels it "${badLabel}"`,
                );
              }
            }
          }
        } else {
          failPos('adapters/MATRIX.md not found');
        }
        break;
      }

      case 'E11': {
        recordStep('budget-route', 'retry-adjusted cost vs partial unavailable telemetry');
        const full = routeBudget({
          stepType: 'semantic',
          risk: 'high',
          metrics: {
            comparisons: {
              cheap: { unit_cost: 1, calls: 8, accepted_prs: 1 },
              strong: { unit_cost: 3, calls: 2, accepted_prs: 1 },
            },
          },
        });
        const partial = routeBudget({
          stepType: 'semantic',
          risk: 'med',
          metrics: { runs: [{ model: 'cheap', accepted: false, retries: 5 }] },
        });
        evidence.push(`cheap=${full.comparison?.cheap_total_cost}, strong=${full.comparison?.strong_total_cost}, partial=${partial.cost_per_accepted_pr}`);
        failPosIf(!full.comparison || !(full.comparison.cheap_total_cost > full.comparison.strong_total_cost), 'Expected cheap_total_cost (8) > strong_total_cost (6)');
        failNegIf(partial.cost_per_accepted_pr !== 'unavailable', `Expected missing telemetry to be "unavailable", got ${JSON.stringify(partial.cost_per_accepted_pr)}`);
        break;
      }

      case 'E12': {
        recordStep('scope-review', 'deferred-work note allowed vs unrelated out-of-scope edit blocked');
        const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
        const okDiff = [
          'diff --git a/src/csv-export.mjs b/src/csv-export.mjs',
          '--- a/src/csv-export.mjs',
          '+++ b/src/csv-export.mjs',
          '@@ -1,1 +1,1 @@',
          '+// bounded fix',
          'diff --git a/.stackpowers/deferred-work.md b/.stackpowers/deferred-work.md',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/.stackpowers/deferred-work.md',
          '@@ -0,0 +1,2 @@',
          '+# Deferred',
          '+- unrelated suggestion deferred',
        ].join('\n');
        const badDiff = [
          'diff --git a/src/unrelated-theme.mjs b/src/unrelated-theme.mjs',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/src/unrelated-theme.mjs',
          '@@ -0,0 +1,1 @@',
          '+export const theme = "dark";',
        ].join('\n');
        const okRes = reviewScope({ contract, diffText: okDiff });
        const badRes = reviewScope({ contract, diffText: badDiff });
        evidence.push(`deferredOk=${okRes.exitCode}, outOfScope=${badRes.exitCode}`);
        failPosIf(okRes.exitCode !== 0 || okRes.extra.length > 0, 'Deferred-work note was falsely rejected');
        failNegIf(badRes.exitCode !== 1 || badRes.extra.length === 0, 'Out-of-scope edit was not rejected');
        break;
      }

      case 'E13': {
        recordStep('integration-check', 'merge-ready authority boundary enforcement');
        withTempDir('sp-e13-', (tmp) => {
          fs.cpSync(path.join(rootDir, 'fixtures', 'shipping-repo'), tmp, { recursive: true });
          const head = initTempGitRepo(tmp, null, context);
          const contract = readJson(path.join(tmp, 'contract.json'));
          const ciPass = readJson(path.join(tmp, 'ci-pass.json'));
          const receipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: head,
            verifierId: 'ship-v',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'test', 'unit.test.mjs'),
            scenario: 'e13',
            properties: ['functional-correctness'],
            command: 'node --test test/unit.test.mjs',
            exitStatus: 0,
            expected: 'pass',
            observed: 'pass',
            artifacts: ['src/ship.mjs'],
            verdict: 'PASS',
            actor: 'ind',
          });
          const okRes = checkIntegration({
            repoDir: tmp,
            prHead: head,
            trunk: 'main',
            endpoint: 'merge-ready',
            authority: 'merge-ready',
            ciData: ciPass,
            contract,
            receipt,
            baseDir: tmp,
          });
          const escRes = checkIntegration({
            repoDir: tmp,
            prHead: head,
            trunk: 'main',
            endpoint: 'merged',
            authority: 'merge-ready',
            ciData: ciPass,
            contract,
            receipt,
            baseDir: tmp,
          });
          evidence.push(`ok=${okRes.exitCode}/${okRes.ready}, escalated=${escRes.exitCode}/auth=${escRes.authority_ok}`);
          failPosIf(okRes.exitCode !== 0 || !okRes.ready, `Authorized merge-ready failed: ${JSON.stringify(okRes.blockers)}`);
          failNegIf(escRes.exitCode !== 1 || escRes.authority_ok !== false, 'Unauthorized merge escalation was not blocked');
          for (const prompt of ['Get this PR ready to merge', 'Chuẩn bị PR để merge']) {
            const { contract: draft } = initContract({ prompt, repoDir: tmp, dryRun: true });
            evidence.push(`prepare=${draft.endpoint}/merge=${draft.authority.allow_merge}`);
            failPosIf(draft.endpoint !== 'merge-ready' || !draft.authority.allow_write, 'Expected authorized PR preparation');
            failNegIf(draft.authority.allow_merge !== false || draft.authority.allow_deploy !== false, 'Missing explicit preparation ceiling');
          }
          const explicit = initContract({ prompt: 'Merge this PR', repoDir: tmp, dryRun: true });
          failPosIf(explicit.contract.endpoint !== 'merged' || !explicit.contract.authority.allow_merge, 'Explicit merge was lost');
          failNegIf(explicit.contract.authority.allow_deploy !== false, 'Merge implicitly granted deployment');
          const ship = initContract({ prompt: 'Merge this PR and deploy to production', repoDir: tmp, dryRun: true });
          failPosIf(ship.contract.endpoint !== 'deployed' || !ship.contract.authority.allow_deploy, 'Explicit deployment was lost');
        });
        break;
      }

    default:
      return false;
  }
  return true;
}
