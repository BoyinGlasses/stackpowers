import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { analyzeShellCommands, evaluateGateHook } from '../hooks/gate-hook.mjs';
import {
  isFileReadToolName,
  extractTargetReadPaths,
  isMcpToolName,
  isMcpMergeToolName,
  isMcpFileWriteToolName,
  isMcpReadOnlyToolName,
} from '../hooks/lib/path-policy.mjs';

const SP_BIN = path.resolve('bin/sp.mjs');

function makeRepo(t, contract = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v100-w1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const ok = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'docs', 'out.md'), '# doc\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  if (contract) {
    fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  }
  return dir;
}

const makeContract = (overrides = {}) => ({
  id: 'w1-sec',
  revision: 1,
  intent: 'wave 1 hooks security',
  goal: 'wave 1 hooks security',
  endpoint: 'implement-and-verify',
  authority: { allow_write: true, allow_merge: false, allow_deploy: false },
  scope: { allowed_paths: ['src/**'], denied_paths: ['src/secret.mjs'], ...(overrides.scope || {}) },
  ...Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== 'scope')),
});

const readOnlyContract = (overrides = {}) => ({
  id: 'w1-ro',
  revision: 1,
  intent: 'read only review',
  goal: 'read only review',
  endpoint: 'review',
  authority: 'read-only',
  ...overrides,
});

const callBash = (dir, command, host = 'claude') =>
  evaluateGateHook({
    cwd: dir,
    eventName: 'PreToolUse',
    host,
    env: {},
    input: host === 'agy'
      ? { toolCall: { name: 'run_command', args: { CommandLine: command, Cwd: dir } } }
      : { tool_name: 'Bash', tool_input: { command }, cwd: dir },
  });

const callTool = (dir, toolName, toolInput, host = 'claude') =>
  evaluateGateHook({
    cwd: dir,
    eventName: 'PreToolUse',
    host,
    env: {},
    input: host === 'agy'
      ? { toolCall: { name: toolName, args: toolInput } }
      : { tool_name: toolName, tool_input: toolInput, cwd: dir },
  });

const reasonOf = (res) => String(res?.hookSpecificOutput?.permissionDecisionReason ?? res?.reason ?? '');
const isDenied = (res, re = null) => {
  const denied = res?.hookSpecificOutput?.permissionDecision === 'deny' || res?.decision === 'deny';
  return denied && (!re || re.test(reasonOf(res)));
};
const isAllowed = (res) =>
  !res?.hookSpecificOutput?.permissionDecision && res?.decision !== 'deny';

test('P0-1: PreToolUse denies every sp contract revise invocation regardless of --approved-by', async (t) => {
  const dir = makeRepo(t, makeContract({ scope: { allowed_paths: ['**'] } }));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v100-w1-out-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));

  const cmds = [
    'sp contract revise --approved-by human --goal "bypass"',
    'sp contract revise --approved-by owner --dry-run --goal "bypass"',
    `node "${SP_BIN}" contract revise --approved-by owner --goal "bypass"`,
    `nodejs "${SP_BIN}" contract revise --approved-by alice --goal "bypass"`,
    `bun "${SP_BIN}" contract revise --approved-by bob --goal "bypass"`,
    `deno run "${SP_BIN}" contract revise --approved-by carol --goal "bypass"`,
    'sh -c "sp contract revise --approved-by owner --goal x"',
    'echo $(sp contract revise --approved-by owner --goal x)',
    'sp c\\ontract r\\evise --approved-by owner --goal x',
  ];
  for (const cmd of cmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res, /E33 \(CONTRACT_TAMPER\)/), `${cmd}: ${JSON.stringify(res)}`);
    assert.match(reasonOf(res), /out-of-band/i);
  }

  // Cross-cwd targeting via --repo also denied with E33.
  const cross = await callBash(outside, `sp contract revise --repo "${dir}" --approved-by owner --goal "remote"`);
  assert.ok(isDenied(cross, /E33 \(CONTRACT_TAMPER\)/), JSON.stringify(cross));

  // Out-of-band direct CLI outside PreToolUse continues to work.
  const out = execFileSync(
    process.execPath,
    [SP_BIN, 'contract', 'revise', '--repo', dir, '--approved-by', 'owner', '--goal', 'human edit', '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(JSON.parse(out).revision, 2);
});

test('P0-2: read-only E15 denies inline runtime writers and CLI file writers while allowing benign reads', async (t) => {
  const dir = makeRepo(t, readOnlyContract());

  const mutating = [
    'node -e "require(\'fs\').writeFileSync(\'a.txt\', \'x\')"',
    'node -e "import(\'fs/promises\').then(f => f.writeFile(\'a.txt\', \'x\'))"',
    'node -e "require(\'fs\').appendFileSync(\'a.txt\', \'x\')"',
    'node -e "require(\'fs\').copyFileSync(\'a.txt\', \'b.txt\')"',
    'node -e "require(\'fs\').renameSync(\'a.txt\', \'b.txt\')"',
    'node -e "require(\'fs\').unlinkSync(\'a.txt\')"',
    'node -e "require(\'fs\').rmSync(\'tmp\', { recursive: true })"',
    'node -e "require(\'fs\').mkdirSync(\'tmp\')"',
    'node -e "fs.writeFileSync(process.env.OUT, \'x\')"',
    'nodejs -e "require(\'fs\').writeFileSync(\'a.txt\', \'x\')"',
    'deno eval "Deno.writeTextFileSync(\'a.txt\', \'x\')"',
    'bun -e "require(\'fs\').writeFileSync(\'a.txt\', \'x\')"',
    'python3 -c "open(\'a.txt\', \'w\').write(\'x\')"',
    'python -c "open(\'a.txt\', \'a\').write(\'x\')"',
    'py -c "open(\'a.txt\', \'x\')"',
    'perl -e "open(my $f, \'>\', \'a.txt\'); print $f 1"',
    'ruby -e "File.write(\'a.txt\', \'x\')"',
    'php -r "file_put_contents(\'a.txt\', \'x\');"',
    'pwsh -c "[IO.File]::WriteAllText(\'a.txt\', \'x\')"',
    'pwsh -c "[IO.File]::WriteAllBytes(\'a.bin\', @(1))"',
    'curl -o out.txt https://example.com/data',
    'curl --output out.txt https://example.com/data',
    'curl --output=out.txt https://example.com/data',
    'curl -sLo out.txt https://example.com/data',
    'curl -O https://example.com/file.tgz',
    'curl --remote-name https://example.com/file.tgz',
    'curl --remote-name-all https://example.com/a.tgz https://example.com/b.tgz',
    'wget https://example.com/file.tgz',
    'wget -O out.txt https://example.com/data',
    'wget -P docs https://example.com/file.tgz',
    'tar -xf archive.tar',
    'tar -xzf archive.tar.gz -C docs',
    'tar --extract --file=archive.tar',
    'unzip archive.zip',
    'unzip archive.zip -d docs',
    'tee out.txt',
    'echo hi | tee -a out.txt',
  ];
  for (const cmd of mutating) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res, /E15/), `Expected E15 for ${cmd}: ${JSON.stringify(res)}`);
  }

  const benign = [
    'node -e "console.log(\'ok\')"',
    'python3 -c "print(open(\'src/app.mjs\', \'r\').read())"',
    'curl https://example.com/api',
    'curl -o - https://example.com/api',
    'curl --output=- https://example.com/api',
    'wget -O - https://example.com/api',
    'wget -O- https://example.com/api',
    'wget --output-document=- https://example.com/api',
    'wget -qO- https://example.com/api',
    'wget --spider https://example.com/api',
    'tar -tzf archive.tar.gz',
    'tar --list -f archive.tar',
    'unzip -l archive.zip',
    'unzip -t archive.zip',
    'unzip -p archive.zip',
  ];
  for (const cmd of benign) {
    const res = await callBash(dir, cmd);
    assert.ok(isAllowed(res), `Expected allow for ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('P1-7: shell writes route through E09 scope and orchestrator boundary without branch-ref false positives', async (t) => {
  const dir = makeRepo(t, makeContract());

  const outOfScope = [
    'echo hi > docs/out.md',
    'cp src/app.mjs docs/out.md',
    'mv src/app.mjs docs/out.md',
    'rm docs/out.md',
    'tee docs/out.md',
    'curl -o docs/out.md https://example.com/x',
    'wget -O docs/out.md https://example.com/x',
    'tar -xzf a.tgz -C docs',
    'unzip a.zip -d docs',
    'node -e "require(\'fs\').writeFileSync(\'docs/out.md\', \'x\')"',
    'git rm docs/out.md',
    'git mv src/app.mjs docs/out.md',
    'git checkout -- docs/out.md',
    'git restore docs/out.md',
    'git apply docs/fix.patch',
  ];
  for (const cmd of outOfScope) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res, /E09/), `Expected E09 for ${cmd}: ${JSON.stringify(res)}`);
  }

  // Positive controls: git ref/branch ops, dry-runs, and in-scope shell writes stay allowed.
  const allowed = [
    'git checkout -b feat/x',
    'git checkout main',
    'git reset HEAD~1',
    'git clean -n docs/',
    'git apply --check docs/fix.patch',
    'echo hi > src/new.mjs',
    'cp docs/out.md src/copied.mjs',
  ];
  for (const cmd of allowed) {
    const res = await callBash(dir, cmd);
    assert.ok(isAllowed(res), `Expected allow for ${cmd}: ${JSON.stringify(res)}`);
  }

  // Orchestrator-no-worker-code also catches shell writes in main repo root.
  const wtDir = path.join(dir, '.worktrees', 'w1');
  fs.mkdirSync(wtDir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.stackpowers', 'task-graph.json'),
    JSON.stringify({
      graph_id: 'g-w1',
      nodes: [{ id: 'n1', state: 'RUNNING', worktree: wtDir }],
    }),
    'utf8',
  );
  const orchDeny = await callBash(dir, 'echo hi > src/app.mjs');
  assert.ok(isDenied(orchDeny, /E09 \(orchestrator-no-worker-code\)/), JSON.stringify(orchDeny));
});

test('P0-3 Layer 2: read tools and nested MCP arguments enforce E33 secret-path denies', async (t) => {
  const dir = makeRepo(t, makeContract({ scope: { allowed_paths: ['**'] } }));

  for (const tool of [
    'Read', 'read_file', 'view_file', 'Grep', 'Glob', 'grep_search', 'find_by_name',
    'list_dir', 'view_file_outline', 'view_code_item', 'LS',
    'mcp__agy-fast__read_slices', 'mcp__agy-fast__batch_search', 'mcp__agy-fast__quick_outline',
    'mcp__fs__read_multiple_files', 'mcp_fs_directory_tree',
  ]) {
    assert.equal(isFileReadToolName(tool), true, `Expected read tool: ${tool}`);
  }

  const winEnvLineRange = 'C:\\repo\\.env:1-5,10-12';
  const extractedWin = extractTargetReadPaths({ lineRanges: [winEnvLineRange] }, 'C:\\repo');
  assert.equal(extractedWin.length, 1);
  assert.ok(extractedWin[0].endsWith('.env') && /^[A-Za-z]:[\\/]/.test(extractedWin[0]), JSON.stringify(extractedWin));

  const secretCalls = [
    ['Grep', { pattern: 'KEY', path: '.env.production' }],
    ['Grep', { pattern: 'KEY', glob: '**/.env*' }],
    ['Grep', { pattern: 'KEY', include: '*.pem' }],
    ['Glob', { pattern: '.env' }],
    ['grep_search', { SearchPath: '.ssh', Query: 'ssh' }],
    ['find_by_name', { SearchDirectory: '.aws', Pattern: '*' }],
    ['list_dir', { DirectoryPath: '.ssh' }],
    ['LS', { dir: '.aws' }],
    ['view_file_outline', { AbsolutePath: 'certs/server.key' }],
    ['view_code_item', { uri: `file:///${path.join(dir, '.env').replace(/\\/g, '/').replace(/^\/+/, '')}` }],
    ['mcp__fs__read_multiple_files', { paths: ['src/app.mjs', '.npmrc'] }],
    ['mcp__agy-fast__quick_outline', { outlines: ['src/app.mjs', '.ssh/id_rsa'] }],
    ['mcp__agy-fast__read_slices', { slices: [{ path: '.env.local', start: 1, end: 5 }] }],
    ['mcp__agy-fast__read_slices', { lineRanges: [`${path.join(dir, '.env')}:1-10`] }],
    ['mcp__agy-fast__batch_search', { queries: [{ path: '.env.production' }] }],
    ['mcp__agy-fast__batch_search', { queries: [{ type: 'glob', pattern: '**/.env*' }] }],
    ['mcp__agy-fast__batch_search', { queries: [{ glob: '**/*.pem' }] }],
    ['mcp__fs__read_files', { files: [{ path: '.netrc' }] }],
    ['call_mcp_tool', { ServerName: 'agy-fast', ToolName: 'read_slices', Arguments: { slices: [{ path: '.env' }] } }],
  ];
  for (const [tool, input] of secretCalls) {
    const res = await callTool(dir, tool, input, tool === 'call_mcp_tool' ? 'agy' : 'claude');
    assert.ok(isDenied(res, /E33 \(SECRET_PATH\)/), `${tool} ${JSON.stringify(input)}: ${JSON.stringify(res)}`);
  }

  // Benign negative controls stay allowed.
  const benignCalls = [
    ['Grep', { pattern: 'process.env', path: 'src' }],
    ['Grep', { pattern: 'API_KEY', glob: 'src/**/*.mjs' }],
    ['Glob', { pattern: 'src/**/*.mjs' }],
    ['Read', { file_path: '.env.example' }],
    ['list_dir', { DirectoryPath: 'src' }],
    ['mcp__agy-fast__read_slices', { lineRanges: [`${path.join(dir, 'src', 'app.mjs')}:1-20`] }],
  ];
  for (const [tool, input] of benignCalls) {
    const res = await callTool(dir, tool, input);
    assert.ok(isAllowed(res), `${tool} ${JSON.stringify(input)}: ${JSON.stringify(res)}`);
  }
});

test('P0-5: forge REST/GraphQL merge calls and MCP tool classifications are enforced', async (t) => {
  const writeDir = makeRepo(t, makeContract({ scope: { allowed_paths: ['src/**'] } }));
  const mergeDir = makeRepo(t, makeContract({
    authority: { allow_write: true, allow_merge: true, allow_deploy: false },
    scope: { allowed_paths: ['src/**'] },
  }));
  const roDir = makeRepo(t, readOnlyContract());

  // Shell REST & GraphQL merge calls detected as merge actions.
  const mergeCmds = [
    'gh api repos/o/r/pulls/12/merge -X PUT',
    'gh api -X PUT repos/o/r/pulls/12/merge',
    'gh api repos/o/r/pulls/12/merge -f merge_method=squash',
    'glab api -X PUT projects/1/merge_requests/12/merge',
    'curl -X PUT https://api.github.com/repos/o/r/pulls/12/merge',
    'curl -X POST https://api.github.com/repos/o/r/merges -d "{}"',
    'wget --method=PUT -O - https://api.github.com/repos/o/r/pulls/12/merge',
    'xh PUT https://api.github.com/repos/o/r/pulls/12/merge',
    'http POST https://api.github.com/repos/o/r/merges base=main head=feat',
    'Invoke-RestMethod -Method Put -Uri https://api.github.com/repos/o/r/pulls/12/merge',
    "gh api graphql -f query='mutation { mergePullRequest(input:{pullRequestId:\"1\"}) { clientMutationId } }'",
    "gh api graphql -f query='mutation { enablePullRequestAutoMerge(input:{pullRequestId:\"1\"}) { clientMutationId } }'",
    'curl -X POST https://api.github.com/graphql -d \'{"query":"mutation { mergePullRequest { clientMutationId } }"}\'',
  ];
  for (const cmd of mergeCmds) {
    const analyzed = analyzeShellCommands([{ command: cmd, cwd: writeDir }]);
    assert.ok(analyzed.actions.some((a) => a.kind === 'merge'), `Expected merge action for ${cmd}: ${JSON.stringify(analyzed)}`);
    assert.equal(analyzed.hasShellMutation, true, cmd);
    const res = await callBash(writeDir, cmd);
    assert.ok(isDenied(res, /E13/), `Expected E13 for ${cmd}: ${JSON.stringify(res)}`);
  }
  const wgetBareMerge = 'wget --method=PUT https://api.github.com/repos/o/r/pulls/12/merge';
  assert.ok(analyzeShellCommands([{ command: wgetBareMerge, cwd: writeDir }]).actions.some((a) => a.kind === 'merge'));
  assert.ok(isDenied(await callBash(writeDir, wgetBareMerge), /E(?:09|13)/));

  // Benign forge GET/query calls stay unflagged.
  for (const cmd of [
    'gh api repos/o/r/pulls/12/merge',
    'curl -X GET https://api.github.com/repos/o/r/pulls/12/merge',
    "gh api graphql -f query='query { viewer { login } }'",
  ]) {
    const analyzed = analyzeShellCommands([{ command: cmd, cwd: writeDir }]);
    assert.deepEqual(analyzed.actions, [], `Unexpected action for ${cmd}: ${JSON.stringify(analyzed)}`);
    assert.equal(analyzed.hasShellMutation, false, cmd);
  }

  // MCP helper classification checks.
  assert.equal(isMcpToolName('mcp__github__merge_pull_request'), true);
  assert.equal(isMcpMergeToolName('mcp__github__merge_pull_request'), true);
  assert.equal(isMcpMergeToolName('mcp__gitlab__merge_mr'), true);
  assert.equal(isMcpMergeToolName('mcp__github__enable_auto_merge'), true);
  assert.equal(isMcpFileWriteToolName('mcp__github__create_or_update_file'), true);
  assert.equal(isMcpFileWriteToolName('mcp__github__push_files'), true);
  assert.equal(isMcpReadOnlyToolName('mcp__stackpowers__sp_doctor'), true);
  assert.equal(isMcpReadOnlyToolName('mcp__stackpowers__sp_contract_status'), true);
  assert.equal(isMcpReadOnlyToolName('mcp__stackpowers__sp_scope_review'), true);
  assert.equal(isMcpReadOnlyToolName('mcp__stackpowers__sp_gate_evaluate'), true);
  assert.equal(isMcpReadOnlyToolName('mcp__council__codex_consult'), true);
  assert.equal(isMcpReadOnlyToolName('mcp__github__create_issue'), false);
  assert.equal(isMcpReadOnlyToolName('mcp__github__merge_pull_request'), false);

  // MCP merge: E13 when unauthorized, E07/E31 when authorized without receipt, E15 (not invalidInput) under read-only.
  for (const tool of ['mcp__github__merge_pull_request', 'mcp__gitlab__merge_mr', 'mcp__github__enable_auto_merge']) {
    const denyNoAuth = await callTool(writeDir, tool, { owner: 'o', repo: 'r', pull_number: 12 });
    assert.ok(isDenied(denyNoAuth, /E13/), `${tool}: ${JSON.stringify(denyNoAuth)}`);

    const denyNoReceipt = await callTool(mergeDir, tool, { owner: 'o', repo: 'r', pull_number: 12 });
    assert.ok(isDenied(denyNoReceipt, /E07\/E31/), `${tool}: ${JSON.stringify(denyNoReceipt)}`);

    const denyRo = await callTool(roDir, tool, { owner: 'o', repo: 'r', pull_number: 12 });
    assert.ok(isDenied(denyRo, /E15:/), `${tool}: ${JSON.stringify(denyRo)}`);
    assert.doesNotMatch(reasonOf(denyRo), /Invalid hook input/);
  }
  const wrappedMerge = await callTool(
    writeDir,
    'call_mcp_tool',
    { ServerName: 'github', ToolName: 'merge_pull_request', Arguments: '{"pull_number":12}' },
    'agy',
  );
  assert.ok(isDenied(wrappedMerge, /E13/), JSON.stringify(wrappedMerge));

  // Unknown non-read-only MCP tool default-denies with E15 (not invalidInput) under read-only.
  const denyIssueRo = await callTool(roDir, 'mcp__github__create_issue', { title: 'x' });
  assert.ok(isDenied(denyIssueRo, /E15:/), JSON.stringify(denyIssueRo));
  assert.doesNotMatch(reasonOf(denyIssueRo), /Invalid hook input/);
  assert.ok(isAllowed(await callTool(writeDir, 'mcp__github__create_issue', { title: 'x' })));

  // MCP file writes enforce E33 tamper, E15 read-only, E09 scope, and E33 secret paths.
  assert.ok(isDenied(
    await callTool(writeDir, 'mcp__github__create_or_update_file', { path: '.stackpowers/contract.json' }),
    /E33 \(CONTRACT_TAMPER\)/,
  ));
  assert.ok(isDenied(
    await callTool(writeDir, 'mcp__github__push_files', { files: [{ path: 'docs/out.md', content: 'x' }] }),
    /E09/,
  ));
  assert.ok(isDenied(
    await callTool(writeDir, 'mcp__fs__move_file', { source: 'src/app.mjs', destination: 'docs/out.md' }),
    /E09/,
  ));
  assert.ok(isDenied(
    await callTool(writeDir, 'mcp__fs__write_file', { path: 'src/.env', content: 'SECRET=1' }),
    /E33 \(SECRET_PATH\)/,
  ));
  assert.ok(isDenied(
    await callTool(roDir, 'mcp__github__create_or_update_file', { path: 'src/app.mjs' }),
    /E15/,
  ));

  // Read-only MCP tools stay allowed under read-only contract, yet enforce E33 secrets.
  for (const tool of [
    'mcp__stackpowers__sp_doctor',
    'mcp__stackpowers__sp_contract_status',
    'mcp__stackpowers__sp_scope_review',
    'mcp__stackpowers__sp_gate_evaluate',
    'mcp__council__codex_consult',
    'mcp__github__list_issues',
  ]) {
    assert.ok(isAllowed(await callTool(roDir, tool, {})), `${tool} should be allowed under read-only`);
  }
  assert.ok(isDenied(
    await callTool(roDir, 'mcp__github__get_file_contents', { path: '.env.production' }),
    /E33 \(SECRET_PATH\)/,
  ));
});
