import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  buildPlanMermaid,
  openInBrowser,
  renderMarkdownToHtml,
  renderPreviewDocument,
  startPlanPreviewServer,
} from '../tools/lib/plan/preview.mjs';
import { handlePlanCommand } from '../tools/lib/cli/plan-command.mjs';

const SP_BIN = path.resolve('bin/sp.mjs');

function makeTempDir(t, prefix = 'sp-v200-preview-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureStdout(fn) {
  let out = '';
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    out += String(chunk);
    return true;
  };
  return Promise.resolve()
    .then(fn)
    .then(
      (result) => {
        process.stdout.write = orig;
        return { result, stdout: out };
      },
      (err) => {
        process.stdout.write = orig;
        throw err;
      },
    );
}

test('renderMarkdownToHtml renders headings, tables, lists, mermaid blocks, and neutralizes XSS', () => {
  const md = [
    '# Wireframe Spec',
    '',
    'See [safe](https://example.com) and [bad](javascript:alert(1)) plus <script>alert(2)</script>.',
    '',
    '| Col A | Col B |',
    '|---|---|',
    '| **bold** | `inline` |',
    '',
    '- item one',
    '- item two',
    '',
    '```mermaid',
    'flowchart LR',
    '  User --> Preview',
    '```',
  ].join('\n');

  const { html, mermaidBlocks } = renderMarkdownToHtml(md);
  assert.equal(mermaidBlocks, 1);
  assert.match(html, /<h1>Wireframe Spec<\/h1>/);
  assert.match(html, /<a href="https:\/\/example\.com">safe<\/a>/);
  assert.match(html, /<a href="#">bad<\/a>/);
  assert.doesNotMatch(html, /<script>alert\(2\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
  assert.match(html, /<table><thead><tr><th>Col A<\/th><th>Col B<\/th><\/tr><\/thead>/);
  assert.match(html, /<ul><li>item one<\/li><li>item two<\/li><\/ul>/);
  assert.match(html, /<pre class="mermaid">flowchart LR\n  User --&gt; Preview<\/pre>/);
});

test('renderPreviewDocument handles HTML passthrough, HTML fragments, mermaid files, and plan JSON', (t) => {
  const dir = makeTempDir(t);
  fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.stackpowers', 'design.md'), '# Linked Design\n\n```mermaid\ngraph TD\n  A-->B\n```\n', 'utf8');

  const fullHtml = '<!doctype html><html><body><h1>Custom Wireframe</h1></body></html>';
  const fullRes = renderPreviewDocument({
    sourcePath: path.join(dir, 'wireframe.html'),
    rawContent: fullHtml,
    repoDir: dir,
  });
  assert.equal(fullRes.ok, true);
  assert.equal(fullRes.kind, 'html');
  assert.equal(fullRes.html, fullHtml);

  const fragRes = renderPreviewDocument({
    sourcePath: path.join(dir, 'fragment.html'),
    rawContent: '<section><h2>Draft Card</h2></section>',
    repoDir: dir,
  });
  assert.equal(fragRes.ok, true);
  assert.match(fragRes.html, /<!doctype html>/i);
  assert.match(fragRes.html, /<section><h2>Draft Card<\/h2><\/section>/);

  const mmdRes = renderPreviewDocument({
    sourcePath: path.join(dir, 'flow.mmd'),
    rawContent: 'sequenceDiagram\n  A->>B: ping',
    repoDir: dir,
  });
  assert.equal(mmdRes.ok, true);
  assert.equal(mmdRes.kind, 'mermaid');
  assert.equal(mmdRes.mermaid_blocks, 1);
  assert.match(mmdRes.html, /sequenceDiagram/);

  const planObj = {
    schema_version: '1.0',
    plan_id: 'plan-preview-demo',
    contract_id: 'demo-preview',
    intent: 'Preview wireframes and vertical slices locally',
    design_path: '.stackpowers/design.md',
    slices: [
      {
        id: 'slice-1',
        title: 'Render engine',
        goal: 'Build HTML/Markdown renderer',
        depends_on: [],
        allowed_paths: ['tools/lib/plan/preview.mjs'],
        red_test: 'tests/m-v200-plan-preview.test.mjs',
        verify_driver: 'node --test',
        acceptance_refs: [0],
      },
      {
        id: 'slice-2',
        title: 'CLI wiring',
        goal: 'Wire sp plan preview',
        depends_on: ['slice-1'],
        allowed_paths: ['tools/lib/cli/plan-command.mjs'],
        red_test: 'tests/m-v200-plan-preview.test.mjs',
        verify_driver: 'node --test',
        acceptance_refs: [1],
      },
    ],
  };

  const dag = buildPlanMermaid(planObj);
  assert.match(dag, /^flowchart TD/m);
  assert.match(dag, /slice_1\["slice-1: Render engine"\]/);
  assert.match(dag, /slice_1 --> slice_2/);

  const planRes = renderPreviewDocument({
    sourcePath: path.join(dir, '.stackpowers', 'plan.json'),
    rawContent: JSON.stringify(planObj),
    repoDir: dir,
  });
  assert.equal(planRes.ok, true);
  assert.equal(planRes.kind, 'plan-json');
  assert.equal(planRes.mermaid_blocks, 2);
  assert.match(planRes.html, /Plan Preview: plan-preview-demo/);
  assert.match(planRes.html, /Linked Design Memo/);

  const badJson = renderPreviewDocument({
    sourcePath: path.join(dir, 'broken.json'),
    rawContent: '{ not valid json',
    repoDir: dir,
  });
  assert.equal(badJson.ok, false);
  assert.equal(badJson.exitCode, 2);
});

test('openInBrowser selects Windows/macOS/Linux launchers safely and rejects non-http URLs', () => {
  const calls = [];
  const fakeSpawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { on() {}, unref() {} };
  };

  assert.equal(openInBrowser('javascript:alert(1)', { spawnFn: fakeSpawn }).ok, false);
  assert.equal(openInBrowser('http://127.0.0.1:8080/ & calc', { spawnFn: fakeSpawn }).ok, false);
  assert.equal(calls.length, 0);

  assert.equal(openInBrowser('http://127.0.0.1:4123/', { platform: 'win32', spawnFn: fakeSpawn }).ok, true);
  assert.equal(calls[0].cmd, 'cmd.exe');
  assert.deepEqual(calls[0].args, ['/c', 'start', '', 'http://127.0.0.1:4123/']);

  assert.equal(openInBrowser('http://127.0.0.1:4123/', { platform: 'darwin', spawnFn: fakeSpawn }).ok, true);
  assert.equal(calls[1].cmd, 'open');

  assert.equal(openInBrowser('http://127.0.0.1:4123/', { platform: 'linux', spawnFn: fakeSpawn }).ok, true);
  assert.equal(calls[2].cmd, 'xdg-open');
});

test('startPlanPreviewServer supports --dry-run and live local HTTP --once lifecycle', async (t) => {
  const dir = makeTempDir(t);
  const mdPath = path.join(dir, 'wireframe.md');
  fs.writeFileSync(
    mdPath,
    '# Checkout Wireframe\n\n```mermaid\nflowchart TD\n  Cart --> Pay\n```\n',
    'utf8',
  );

  const dry = await startPlanPreviewServer({
    repoDir: dir,
    filePath: mdPath,
    host: '127.0.0.1',
    port: 0,
    noOpen: true,
    once: true,
    dryRun: true,
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.dry_run, true);
  assert.equal(dry.kind, 'markdown');
  assert.equal(dry.mermaid_blocks, 1);
  assert.equal(dry.opened, false);
  assert.ok(dry.html_bytes > 200);

  const live = await startPlanPreviewServer({
    repoDir: dir,
    filePath: mdPath,
    host: '127.0.0.1',
    port: 0,
    noOpen: true,
    once: true,
    dryRun: false,
  });
  assert.equal(live.ok, true);
  assert.equal(live.host, '127.0.0.1');
  assert.ok(live.port > 0);
  assert.equal(live.opened, false);
  t.after(() => live.close({ force: true }));

  // /favicon.ico and /health and 404/405 must NOT close --once prematurely
  const favRes = await fetch(`${live.url}favicon.ico`);
  assert.equal(favRes.status, 204);

  const healthRes = await fetch(`${live.url}health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.kind, 'markdown');
  assert.equal(health.mermaid_blocks, 1);

  const postRes = await fetch(live.url, { method: 'POST' });
  assert.equal(postRes.status, 405);

  const notFoundRes = await fetch(`${live.url}nope`);
  assert.equal(notFoundRes.status, 404);

  // Primary GET / serves rendered HTML and closes server cleanly in --once mode
  const mainRes = await fetch(live.url);
  assert.equal(mainRes.status, 200);
  assert.match(mainRes.headers.get('content-type') || '', /text\/html/i);
  assert.equal(mainRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(mainRes.headers.get('cache-control'), 'no-store');
  const html = await mainRes.text();
  assert.match(html, /<h1>Checkout Wireframe<\/h1>/);
  assert.match(html, /Cart --&gt; Pay/);

  const closedInfo = await live.closedPromise;
  assert.equal(closedInfo.served_requests, 1);
});

test('startPlanPreviewServer serves --plan JSON with /raw endpoint and manual close', async (t) => {
  const dir = makeTempDir(t);
  fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
  const planPath = path.join(dir, '.stackpowers', 'plan.json');
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      schema_version: '1.0',
      plan_id: 'live-plan',
      contract_id: 'c-1',
      intent: 'Live plan preview test',
      slices: [
        {
          id: 'alpha',
          title: 'Alpha slice',
          goal: 'First slice',
          depends_on: [],
          allowed_paths: ['src/alpha.mjs'],
          red_test: 'tests/alpha.test.mjs',
          verify_driver: 'node --test',
          acceptance_refs: [0],
        },
      ],
    }),
    'utf8',
  );

  const srv = await startPlanPreviewServer({
    repoDir: dir,
    planPath,
    host: '127.0.0.1',
    port: 0,
    noOpen: true,
    once: false,
  });
  assert.equal(srv.ok, true);
  t.after(() => srv.close({ force: true }));

  const page = await fetch(srv.url);
  assert.equal(page.status, 200);
  const body = await page.text();
  assert.match(body, /Plan Preview: live-plan/);
  assert.match(body, /alpha\[&quot;alpha: Alpha slice&quot;\]/);

  const raw = await fetch(`${srv.url}raw`);
  assert.equal(raw.status, 200);
  const rawJson = JSON.parse(await raw.text());
  assert.equal(rawJson.plan_id, 'live-plan');

  await srv.close({ force: true });
});

test('CLI E2E: sp plan preview --file ... --port 0 --no-open --once --json serves HTTP and exits 0', async (t) => {
  const dir = makeTempDir(t);
  const mdPath = path.join(dir, 'design.md');
  fs.writeFileSync(mdPath, '# E2E Preview\n\n```mermaid\nflowchart TD\n  Start --> Done\n```\n', 'utf8');

  const child = spawn(
    process.execPath,
    [SP_BIN, 'plan', 'preview', '--file', mdPath, '--host', '127.0.0.1', '--port', '0', '--no-open', '--once', '--json'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  t.after(() => {
    if (!child.killed) child.kill();
  });

  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  const readyPayload = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for preview JSON. stdout=${stdout} stderr=${stderr}`)), 8000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      try {
        const parsed = JSON.parse(stdout);
        clearTimeout(timer);
        resolve(parsed);
      } catch {
        // Wait for full JSON chunk
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Preview process exited early (${code}). stdout=${stdout} stderr=${stderr}`));
    });
  });

  assert.equal(readyPayload.ok, true);
  assert.equal(readyPayload.host, '127.0.0.1');
  assert.ok(readyPayload.port > 0);
  assert.equal(readyPayload.once, true);
  assert.equal(readyPayload.opened, false);
  assert.equal(readyPayload.mermaid_blocks, 1);

  const res = await fetch(readyPayload.url);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<h1>E2E Preview<\/h1>/);
  assert.match(html, /Start --&gt; Done/);

  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for --once server exit')), 5000);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });

  assert.equal(exitCode, 0, stderr);
  assert.equal(JSON.parse(stdout).url, readyPayload.url);
});

test('handlePlanCommand validates preview flags, help text, and missing files cleanly', async (t) => {
  const dir = makeTempDir(t);

  const helpRun = await captureStdout(() =>
    handlePlanCommand({ cmd: 'plan', sub: undefined, flags: { help: true }, jsonMode: true, dryRun: false }),
  );
  assert.equal(helpRun.result, 0);
  const helpJson = JSON.parse(helpRun.stdout);
  assert.match(helpJson.usage, /sp plan preview/);

  const missingRun = await captureStdout(() =>
    handlePlanCommand({ cmd: 'plan', sub: 'preview', flags: { repo: dir }, jsonMode: true, dryRun: true }),
  );
  assert.equal(missingRun.result, 2);
  assert.equal(JSON.parse(missingRun.stdout).ok, false);

  const badOnce = await captureStdout(() =>
    handlePlanCommand({
      cmd: 'plan',
      sub: 'preview',
      flags: { repo: dir, once: 'maybe' },
      jsonMode: true,
      dryRun: true,
    }),
  );
  assert.equal(badOnce.result, 2);

  const badPort = spawnSync(
    process.execPath,
    [SP_BIN, 'plan', 'preview', '--repo', dir, '--port', '99999', '--dry-run', '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(badPort.status, 2);
});

test('Track B1 framing docs and architecture-spike hygiene checks', () => {
  assert.equal(fs.existsSync(path.resolve('principles/experience-first.md')), true);
  assert.equal(fs.existsSync(path.resolve('skills/frame-task/references/socratic-premortem.md')), true);
  assert.equal(fs.existsSync(path.resolve('skills/design-architecture/references/premortem-and-assumptions.md')), true);

  const spike = fs.readFileSync(path.resolve('playbooks/architecture-spike.md'), 'utf8');
  assert.doesNotMatch(spike, /\(M2\.3\+\)/);
  assert.match(spike, /experience-first\.md/);
  assert.match(spike, /socratic-premortem\.md/);
  assert.match(spike, /premortem-and-assumptions\.md/);
});
