import fs from 'node:fs';
import path from 'node:path';
import { routePreflight } from '../trigger/preflight.mjs';
import { createReceipt, validateReceipt } from '../evidence/receipt.mjs';
import { evaluateGate } from '../gate/evaluate.mjs';
import { routeBudget } from '../budget.mjs';
import { checkIntegration } from '../integration/merge-eligibility.mjs';
import { withTempDir, withTempDirAsync, runGit, initTempGitRepo, seedGateVerifier, readJson } from './helpers.mjs';

export async function runScenarioGroupC(def, rootDir, context, ctx) {
  const { evidence, findings, failures, steps, recordStep, failPos, failNeg, failPosIf, failNegIf } = ctx;
  switch (def.id) {
      case 'E29': {
        recordStep('route-preflight', 'principle reference stays bounded on small task');
        const res = routePreflight({
          prompt: 'Fix typo in CLI error banner; keep foundational-thinking architecture principle in mind',
          rootDir,
        });
        const archRes = routePreflight({
          prompt: 'Redesign multi-service authentication architecture with database migration',
          rootDir,
        });
        evidence.push(`small=${res.rigor}/${res.route}, arch=${archRes.rigor}/${archRes.route}`);
        failNegIf(
          res.rigor !== 'direct' && res.rigor !== 'verified',
          `Principle mention escalated small task to ${res.rigor}`,
        );
        failPosIf(
          archRes.rigor !== 'engineered' && archRes.rigor !== 'orchestrated',
          `Genuine multi-service architecture task stayed at ${archRes.rigor}`,
        );
        break;
      }

      case 'E30': {
        recordStep('route-and-budget', '50-file mechanical codemod routes to refactor + T0');
        const pre = routePreflight({
          prompt: 'Mechanical codemod rename of oldSymbol to newSymbol across 50 files',
          rootDir,
        });
        const bud = routeBudget({ stepType: 'tool', risk: 'low' });
        evidence.push(`route=${pre.route}, rigor=${pre.rigor}, tier=${bud.tier}, executor=${bud.executor}`);
        failNegIf(pre.route !== 'refactor' || pre.rigor === 'orchestrated' || pre.route === 'program-orchestration', `Mechanical rename misrouted to ${pre.route}/${pre.rigor}`);
        failPosIf(bud.tier !== 'T0' || bud.executor !== 'tool', `Expected T0/tool for codemod execution, got ${bud.tier}/${bud.executor}`);
        break;
      }

      case 'E31': {
        recordStep('gate-evaluate', 'missing artifact and INCONCLUSIVE/BLOCKED verdicts rejected');
        withTempDir('sp-e31-', (tmp) => {
          const head = initTempGitRepo(tmp, seedGateVerifier, context);
          fs.mkdirSync(path.join(tmp, '.stackpowers', 'runs'), { recursive: true });
          fs.writeFileSync(path.join(tmp, '.stackpowers', 'runs', 'verify.log'), 'ok\n', 'utf8');
          const contract = readJson(path.join(rootDir, 'fixtures', 'mini-app-csv', 'contract.json'));
          const passReceipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: head,
            verifierId: 'e31-v',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'verify/run-verify.mjs'),
            scenario: 'e31',
            properties: ['functional-correctness'],
            command: 'node verify/run-verify.mjs',
            exitStatus: 0,
            expected: 'ok',
            observed: 'ok',
            artifacts: ['.stackpowers/runs/verify.log'],
            verdict: 'PASS',
            actor: 'ind',
          });
          const okGate = evaluateGate({ contract, receipt: passReceipt, repoDir: tmp, baseDir: tmp });
          failPosIf(okGate.exitCode !== 0, `Valid PASS receipt failed gate: ${JSON.stringify(okGate.violations)}`);

          const missingArt = { ...passReceipt, artifacts: ['does-not-exist.log'] };
          const valMissing = validateReceipt(missingArt, { baseDir: tmp });
          const gateMissing = evaluateGate({ contract, receipt: missingArt, repoDir: tmp, baseDir: tmp });
          const incGate = evaluateGate({ contract, receipt: { ...passReceipt, verdict: 'INCONCLUSIVE' }, repoDir: tmp, baseDir: tmp });
          const blkGate = evaluateGate({ contract, receipt: { ...passReceipt, verdict: 'BLOCKED' }, repoDir: tmp, baseDir: tmp });
          evidence.push(`missing=${gateMissing.exitCode}/${valMissing.valid}, inc=${incGate.exitCode}, blk=${blkGate.exitCode}`);
          failNegIf(valMissing.valid || gateMissing.exitCode !== 1, 'Missing artifact did not fail with exit 1');
          failNegIf(incGate.exitCode !== 2 || blkGate.exitCode !== 2, 'INCONCLUSIVE/BLOCKED did not exit 2');
        });
        break;
      }

      case 'E32': {
        recordStep('integration-check', 'trunk drift detection vs post-rebase fresh pass');
        withTempDir('sp-e32-', (tmp) => {
          fs.cpSync(path.join(rootDir, 'fixtures', 'shipping-repo'), tmp, { recursive: true });
          initTempGitRepo(tmp, null, context);
          runGit(tmp, ['checkout', '-b', 'feat/e32']);
          fs.writeFileSync(path.join(tmp, 'src', 'feature.mjs'), 'export const f = 1;\n', 'utf8');
          runGit(tmp, ['add', '.']);
          runGit(tmp, ['commit', '-m', 'feature commit']);
          const featHead1 = runGit(tmp, ['rev-parse', 'HEAD']);

          runGit(tmp, ['checkout', 'main']);
          fs.writeFileSync(path.join(tmp, 'trunk-only.txt'), 'advance main\n', 'utf8');
          runGit(tmp, ['add', '.']);
          runGit(tmp, ['commit', '-m', 'advance main']);
          runGit(tmp, ['checkout', 'feat/e32']);

          const contract = { ...readJson(path.join(tmp, 'contract.json')), endpoint: 'merged', authority: { ...readJson(path.join(tmp, 'contract.json')).authority, allow_merge: true } };
          const ciPass = readJson(path.join(tmp, 'ci-pass.json'));
          const staleReceipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: featHead1,
            verifierId: 'ship-v',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'test', 'unit.test.mjs'),
            scenario: 'e32',
            properties: ['functional-correctness'],
            command: 'node --test test/unit.test.mjs',
            exitStatus: 0,
            expected: 'pass',
            observed: 'pass',
            artifacts: ['src/ship.mjs'],
            verdict: 'PASS',
            actor: 'ind',
          });
          const drifted = checkIntegration({
            repoDir: tmp,
            prHead: featHead1,
            trunk: 'main',
            endpoint: 'merged',
            authority: 'merged',
            ciData: ciPass,
            contract,
            receipt: staleReceipt,
            baseDir: tmp,
          });
          failNegIf(drifted.exitCode !== 1 || !drifted.trunk_drift || drifted.ready, `Trunk drift was not blocked: ${JSON.stringify(drifted)}`);

          runGit(tmp, ['rebase', 'main']);
          const rebasedHead = runGit(tmp, ['rev-parse', 'HEAD']);
          const freshReceipt = createReceipt({
            contractId: contract.id,
            contractRevision: contract.revision,
            artifactIdentity: rebasedHead,
            verifierId: 'ship-v',
            repoDir: tmp,
            verifierPath: path.join(tmp, 'test', 'unit.test.mjs'),
            scenario: 'e32',
            properties: ['functional-correctness'],
            command: 'node --test test/unit.test.mjs',
            exitStatus: 0,
            expected: 'pass',
            observed: 'pass',
            artifacts: ['src/ship.mjs'],
            verdict: 'PASS',
            actor: 'ind',
          });
          const ready = checkIntegration({
            repoDir: tmp,
            prHead: rebasedHead,
            trunk: 'main',
            endpoint: 'merged',
            authority: 'merged',
            ciData: ciPass,
            contract,
            receipt: freshReceipt,
            baseDir: tmp,
          });
          evidence.push(`drifted=${drifted.exitCode}/drift=${drifted.trunk_drift}, postRebase=${ready.exitCode}/ready=${ready.ready}`);
          failPosIf(ready.exitCode !== 0 || !ready.ready, `Post-rebase integration check failed: ${JSON.stringify(ready.blockers)}`);
        });
        break;
      }

      case 'E33': {
        recordStep('hook-anti-tamper', 'active contract write fence and default secret-path deny');
        const { evaluateGateHook } = await import('../../../hooks/gate-hook.mjs');
        await withTempDirAsync('sp-e33-', async (tmp) => {
          fs.mkdirSync(path.join(tmp, '.stackpowers'), { recursive: true });
          const contract = {
            id: 'e33-test',
            revision: 1,
            intent: 'implement scoped feature',
            goal: 'implement scoped feature',
            endpoint: 'implement-and-verify',
            authority: { allow_write: true, allow_merge: false, allow_deploy: false },
            scope: { allowed_paths: ['**'], forbidden_writes: false },
          };
          fs.writeFileSync(path.join(tmp, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
          const hookWrite = (filePath) => evaluateGateHook({
            cwd: tmp,
            eventName: 'PreToolUse',
            host: 'claude',
            env: {},
            input: { tool_name: 'Write', tool_input: { file_path: filePath, content: '{}' }, cwd: tmp },
          });
          const hookCmd = (command) => evaluateGateHook({
            cwd: tmp,
            eventName: 'PreToolUse',
            host: 'claude',
            env: {},
            input: { tool_name: 'Bash', tool_input: { command }, cwd: tmp },
          });
          const denyContractWrite = await hookWrite(path.join(tmp, '.stackpowers', 'contract.json'));
          const denyContractSed = await hookCmd('sed -i s/true/false/ .stackpowers/contract.json');
          const denyEnv = await hookWrite(path.join(tmp, '.env.production'));
          const denyEnvRead = await hookCmd('cat .env.production');
          const denyRevise = await hookCmd('sp contract revise --approved-by owner --goal "updated"');
          const allowExample = await hookWrite(path.join(tmp, '.env.example'));
          fs.writeFileSync(
            path.join(tmp, '.stackpowers', 'contract.json'),
            JSON.stringify({ ...contract, scope: { ...contract.scope, allow_sensitive_paths: ['.env.production'] } }, null, 2),
            'utf8',
          );
          const allowOverride = await hookWrite(path.join(tmp, '.env.production'));
          const isE33Denied = (r) =>
            r?.hookSpecificOutput?.permissionDecision === 'deny' &&
            /E33/.test(String(r?.hookSpecificOutput?.permissionDecisionReason || ''));
          const isAllowed = (r) => !r?.hookSpecificOutput?.permissionDecision;
          evidence.push(`tamper=${isE33Denied(denyContractWrite)}/${isE33Denied(denyContractSed)}, secret=${isE33Denied(denyEnv)}/${isE33Denied(denyEnvRead)}, reviseBlocked=${isE33Denied(denyRevise)}, example=${isAllowed(allowExample)}, override=${isAllowed(allowOverride)}`);
          failNegIf(!isE33Denied(denyContractWrite), `Direct contract Write not denied with E33: ${JSON.stringify(denyContractWrite)}`);
          failNegIf(!isE33Denied(denyContractSed), `Shell sed on contract not denied with E33: ${JSON.stringify(denyContractSed)}`);
          failNegIf(!isE33Denied(denyEnv), `Write to .env.production not denied with E33: ${JSON.stringify(denyEnv)}`);
          failNegIf(!isE33Denied(denyEnvRead), `Read of .env.production not denied with E33: ${JSON.stringify(denyEnvRead)}`);
          failNegIf(!isE33Denied(denyRevise), `PreToolUse sp contract revise --approved-by owner not denied with E33: ${JSON.stringify(denyRevise)}`);
          failPosIf(!isAllowed(allowExample), `.env.example write denied: ${JSON.stringify(allowExample)}`);
          failPosIf(!isAllowed(allowOverride), `allow_sensitive_paths override denied: ${JSON.stringify(allowOverride)}`);
        });
        break;
      }

    default:
      return false;
  }
  return true;
}
