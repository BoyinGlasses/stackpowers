import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const NO_ENTRY = { throwIfNoEntry: false };
const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const normStr = (v) => (typeof v === 'string' ? v.trim() : '');

export function parseSemVer(v) {
  const m = String(v || '').trim().replace(/^v/i, '').split('+')[0].match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  return m ? [+m[1], +m[2], +m[3], m[4] ? m[4].split('.') : []] : null;
}

export function compareSemVer(a, b) {
  const x = parseSemVer(a), y = parseSemVer(b);
  if (!x || !y) return -1;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  const [xp, yp] = [x[3], y[3]];
  if (!xp.length && !yp.length) return 0;
  if (!xp.length) return 1;
  if (!yp.length) return -1;
  for (let j = 0; j < Math.max(xp.length, yp.length); j++) {
    if (j >= xp.length) return -1;
    if (j >= yp.length) return 1;
    const xn = /^\d+$/.test(xp[j]), yn = /^\d+$/.test(yp[j]);
    if (xn && yn) { if (+xp[j] !== +yp[j]) return +xp[j] < +yp[j] ? -1 : 1; }
    else if (xn !== yn) return xn ? -1 : 1;
    else if (xp[j] !== yp[j]) return xp[j] < yp[j] ? -1 : 1;
  }
  return 0;
}

export function inspectContractState(contractFile) {
  try {
    if (!fs.lstatSync(contractFile, NO_ENTRY)) return 0;
    const c = JSON.parse(fs.readFileSync(contractFile, 'utf8'));
    return isObj(c) && c.active === false && normStr(c.id) && normStr(c.intent) && normStr(c.closed_at) && (c.endpoint || c.authority) ? -1 : 1;
  } catch { return 1; }
}

export function hasContractAtDir(startDir, includeClosed = false) {
  if (!normStr(startDir)) return false;
  let cur = path.resolve(startDir), fb = 0;
  while (true) {
    const dg = path.join(cur, '.git');
    let hg = false;
    try { hg = Boolean(fs.lstatSync(dg, NO_ENTRY)); }
    catch (err) {
      if (err?.code === 'ENOTDIR') { const up = path.dirname(cur); if (up === cur) return false; cur = up; continue; }
      return true;
    }
    if (hg) {
      try {
        const st = fs.statSync(dg);
        if (st.isDirectory()) { const r = inspectContractState(path.join(cur, '.stackpowers', 'contract.json')); return includeClosed ? r !== 0 : r > 0; }
        if (!st.isFile()) return true;
        const m = fs.readFileSync(dg, 'utf8').trim().match(/^gitdir:\s*(.+)$/i);
        if (!m) return true;
        const gd = path.resolve(cur, m[1].trim());
        if (!fs.statSync(gd).isDirectory()) return true;
        const cl = path.join(gd, 'commondir'), hl = fs.statSync(cl, NO_ENTRY);
        if (!hl && path.basename(path.dirname(gd)) === 'worktrees') return true;
        const cr = hl ? fs.readFileSync(cl, 'utf8').trim() : '';
        if (hl && !cr) return true;
        const cd = hl ? path.resolve(gd, cr) : gd;
        if (!fs.statSync(cd).isDirectory()) return true;
        const loc = inspectContractState(path.join(cur, '.stackpowers', 'contract.json'));
        const res = loc !== 0 ? loc : inspectContractState(path.join(path.dirname(cd), '.stackpowers', 'contract.json'));
        return includeClosed ? res !== 0 : res > 0;
      } catch { return true; }
    }
    if (!fb) { const st = inspectContractState(path.join(cur, '.stackpowers', 'contract.json')); if (st !== 0) fb = st; }
    const par = path.dirname(cur);
    if (par === cur) return includeClosed ? fb !== 0 : fb > 0;
    cur = par;
  }
}

async function readStdinOnce(preRead) {
  let hasIn = false, raw = '', ev = null, evOk = false;
  if (typeof preRead === 'string') { hasIn = true; raw = preRead; }
  else if (!process.stdin.isTTY) {
    hasIn = true;
    try {
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) raw += chunk;
    } catch { return { hasIn, raw: '', ev: null, evOk: false }; }
  }
  try { if (raw.trim()) { ev = JSON.parse(raw); if (isObj(ev)) evOk = true; } } catch {}
  return { hasIn, raw, ev, evOk };
}

export function scanPreToolUseEvent(ev, homeDir = '') {
  const cwd = process.cwd(), dirs = new Set([cwd]);
  let baseDir = cwd, entryCwd = cwd, badWorkspace = false, badEdit = false;
  let hasTarget = false, hasOuterTarget = false, hasShell = false, hasDynamicShell = false, toolName = '';

  const addDir = (val, base) => {
    let t = normStr(val);
    if (!t) return;
    if (/^file:\/\//i.test(t)) { try { t = fileURLToPath(t); } catch { t = t.replace(/^file:\/\/+/i, '/'); } }
    if (homeDir && /^~(?:[\\/]|$)/.test(t)) t = path.join(homeDir, t.slice(2));
    const abs = path.resolve(base || entryCwd, t);
    try { if (fs.statSync(abs, NO_ENTRY)?.isDirectory()) { dirs.add(abs); return; } } catch {}
    dirs.add(path.dirname(abs));
  };

  const scanCmd = (s, base) => {
    if (!normStr(s)) return;
    hasShell = true;
    if (/\x24[{(A-Za-z_]|`|%[A-Za-z_]\w*%|\beval\b/i.test(s)) hasDynamicShell = true;
    let m;
    const rPatch = /^(?:\*\*\* (?:(?:Add|Update|Delete) File|Move to):|(\+\+\+|---))\s+([^\t\r\n]+)/gm;
    const rHop = /(?:\b(?:cd|chdir|pushd|set-location|push-location|sl)\s+|(?:-C|--chdir|--work-tree)(?:=|\s+))(?:"([^"]{1,512})"|'([^']{1,512})'|([^\s;|&><)]+))/gi;
    const rQ = /"([^"]{1,512})"|'([^']{1,512})'/g, rT = /[^\s"';|&><)(,]+/g;
    while ((m = rPatch.exec(s))) {
      const p0 = m[2].trim().replace(/^["']|["']$/g, '');
      if (p0 && p0 !== '/dev/null') { hasTarget = true; addDir(m[1] ? p0.replace(/^[ab]\//, '') : p0, base); }
    }
    while ((m = rHop.exec(s))) addDir(m[1] || m[2] || m[3], base);
    while ((m = rQ.exec(s))) { const q = m[1] || m[2]; if (/[\\/]/.test(q)) addDir(q, base); }
    while ((m = rT.exec(s))) { const tk = m[0].replace(/^(?:--[\w-]+=|-[CD])+/, ''); if (/[\\/]|^\.\.?$|^~/.test(tk)) addDir(tk, base); }
  };

  if (isObj(ev)) {
    for (const k of ['cwd', 'directory', 'workspacePath']) {
      const v = normStr(ev[k]);
      if (v) { const abs = path.resolve(v); dirs.add(abs); if (baseDir === cwd) baseDir = abs; }
    }
    if (Array.isArray(ev.workspacePaths)) {
      for (const w of ev.workspacePaths) { const z = normStr(w); if (z) dirs.add(path.resolve(z)); else badWorkspace = true; }
      if (baseDir === cwd && ev.workspacePaths.length === 1 && !badWorkspace) baseDir = path.resolve(ev.workspacePaths[0].trim());
    }
    entryCwd = baseDir;
    const tc = ev.toolCall;
    toolName = normStr(isObj(tc) ? tc.name : ev.tool_name || ev.toolName || ev.tool);
    let ta = isObj(tc) ? tc.args : ev.tool_input || ev.toolInput || ev.args || ev.input;
    ta = isObj(ta) ? ta : typeof ev.command === 'string' ? { command: ev.command } : null;
    if (typeof ev.command === 'string') scanCmd(ev.command, entryCwd);
    const objs = [];
    if (ta) {
      objs.push(ta);
      for (const k of ['cwd', 'Cwd', 'workdir']) { const v = normStr(ta[k]); if (v) { entryCwd = path.resolve(baseDir, v); dirs.add(entryCwd); } }
      let ia = ta.Arguments ?? ta.arguments;
      if (normStr(ia).startsWith('{')) { try { ia = JSON.parse(ia); } catch { ia = null; } }
      if (isObj(ia)) objs.push(ia);
    }
    for (const ob of objs) {
      for (const [pk, rv] of Object.entries(ob)) {
        const v = normStr(rv);
        if (!v) continue;
        if (/^(?:file_?path|path|target_?file)$/i.test(pk)) { hasOuterTarget = true; hasTarget = true; addDir(v, entryCwd); }
        else if (/^(?:cwd|workdir|repo_?dir)$/i.test(pk)) addDir(v, entryCwd);
        else if (/(?:path|dir|directory|root|uri|source|destination|target)$/i.test(pk)) { hasTarget = true; addDir(v, entryCwd); }
        else if (/^(?:command(?:line)?|verify(?:_cmd)?|cmd|script)$/i.test(pk)) scanCmd(v, entryCwd);
      }
      if (Array.isArray(ob.edits)) for (const ed of ob.edits) { if (isObj(ed) && normStr(ed.path)) { hasTarget = true; addDir(ed.path, entryCwd); } else badEdit = true; }
      if (Array.isArray(ob.files)) for (const fi of ob.files) { const fp = normStr(typeof fi === 'string' ? fi : isObj(fi) && (fi.path || fi.file_path || fi.filePath)); if (fp) { hasTarget = true; addDir(fp, entryCwd); } }
      if (Array.isArray(ob.paths)) for (const pi of ob.paths) addDir(pi, entryCwd);
      if (Array.isArray(ob.commands)) for (const ci of ob.commands) {
        if (typeof ci === 'string') scanCmd(ci, entryCwd);
        else if (isObj(ci)) { const ic = normStr(ci.cwd || ci.workdir), ib = ic ? path.resolve(entryCwd, ic) : entryCwd; if (ic) dirs.add(ib); scanCmd(ci.command || ci.cmd, ib); }
      }
    }
  }
  return { dirs: [...dirs], badWorkspace, badEdit, hasTarget, hasOuterTarget, hasShell, hasDynamicShell, toolName };
}

export function canFastAllowPreToolUse(evOk, g, env = process.env) {
  const md = normStr(env.SP_GATE_HOOK_MODE).toLowerCase();
  if (md === 'off' || md === '0' || md === 'disabled') return true;
  if (!evOk || g.badWorkspace || (!g.toolName && !g.hasShell)) return false;
  if (/^(?:bash|shell|powershell|run_command)$/i.test(g.toolName) && !g.hasShell) return false;
  if (/^(?:(?:Multi)?Edit|Write|NotebookEdit|(?:edit|write(?:_to)?|delete|remove|move|rename)_file|(?:multi_)?replace_file_content|(?:apply_)?patch)$/i.test(g.toolName) || /apply_edits$/i.test(g.toolName)) {
    if (!g.hasTarget || (g.badEdit && (!/^MultiEdit$/i.test(g.toolName) || !g.hasOuterTarget))) return false;
  }
  return !g.hasDynamicShell && !g.dirs.some((d) => hasContractAtDir(d, true));
}

export function scanStopEvent(ev) {
  const dirs = new Set([process.cwd()]);
  let badWorkspace = false;
  if (isObj(ev)) {
    for (const k of ['cwd', 'directory', 'workspacePath']) { const v = normStr(ev[k]); if (v) dirs.add(path.resolve(v)); }
    if (Array.isArray(ev.workspacePaths)) for (const w of ev.workspacePaths) { const z = normStr(w); if (z) dirs.add(path.resolve(z)); else badWorkspace = true; }
  }
  return { dirs: [...dirs], badWorkspace };
}

export function canFastAllowStop(ev, evOk, g, host, env = process.env) {
  const md = normStr(env.SP_GATE_HOOK_MODE).toLowerCase();
  if (md === 'off' || md === '0' || md === 'disabled') return true;
  if (!evOk || g.badWorkspace) return false;
  if (ev.stop_hook_active === true || ev.continuationActive === true) return true;
  if (host === 'agy' && (ev.fullyIdle === false || Boolean(normStr(ev.error)))) return true;
  return !g.dirs.some((d) => hasContractAtDir(d, true));
}

function failClosedOutput(host, event, msg, blocked) {
  if (!blocked) return host === 'agy' && (event === 'PreToolUse' || event === 'Stop') ? { decision: 'allow' } : {};
  const reason = `E15/E31: Stackpowers ${event} hook failed closed (${msg}).`;
  if (host === 'agy') return { decision: event === 'Stop' ? 'continue' : 'deny', reason };
  if (event === 'PreToolUse') return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  return { decision: 'block', reason };
}

export async function runFastEntry({ host, event, root, stdinRaw } = {}) {
  const h = String(host || 'claude').toLowerCase(), evn = String(event || 'PreToolUse');
  const pluginRoot = path.resolve(root || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
  let homeDir = '';
  try { homeDir = os.homedir(); } catch {}
  const errPrefix = h === 'agy' ? `[stackpowers] agy ${evn} hook error: ` : `[stackpowers] ${h} hook (${evn}): `;

  if (h === 'agy') { process.env.AGY_PLUGIN_ROOT = pluginRoot; globalThis.__STACKPOWERS_AGY_HOOK__ = true; }
  else if (h === 'codex') process.env.CODEX_PLUGIN_ROOT = pluginRoot;
  else process.env.CLAUDE_PLUGIN_ROOT = pluginRoot;
  if (!process.argv.includes(`--${h}`)) process.argv.push(`--${h}`);

  if (evn === 'SessionStart') {
    try {
      const m = await import(pathToFileURL(path.resolve(pluginRoot, 'hooks', 'session-start.mjs')).href);
      if (h !== 'agy' && typeof m?.main === 'function') await m.main();
    } catch (err) {
      process.stderr.write(`${errPrefix}${(err && err.message) || String(err)}\n`);
      process.stdout.write('{}\n');
    }
    return;
  }

  const stdin = await readStdinOnce(stdinRaw);
  if (evn === 'PreCompact') {
    let cwd = process.cwd();
    if (isObj(stdin.ev)) {
      for (const k of ['cwd', 'directory', 'workspacePath']) { const v = normStr(stdin.ev[k]); if (v) { cwd = v; break; } }
      if (cwd === process.cwd() && Array.isArray(stdin.ev.workspacePaths) && stdin.ev.workspacePaths.length === 1 && normStr(stdin.ev.workspacePaths[0])) cwd = normStr(stdin.ev.workspacePaths[0]);
    }
    try {
      const m = await import(pathToFileURL(path.resolve(pluginRoot, 'hooks', 'pre-compact.mjs')).href);
      process.stdout.write(`${JSON.stringify(m.runPreCompactHook({ cwd, host: h }))}\n`);
    } catch (err) {
      process.stderr.write(`${errPrefix}${(err && err.message) || String(err)}\n`);
      process.stdout.write('{}\n');
    }
    return;
  }

  const isPre = evn === 'PreToolUse';
  const scan = isPre ? scanPreToolUseEvent(stdin.ev, homeDir) : scanStopEvent(stdin.ev);
  const fastOk = isPre ? canFastAllowPreToolUse(stdin.evOk, scan, process.env) : canFastAllowStop(stdin.ev, stdin.evOk, scan, h, process.env);
  if (fastOk) { process.stdout.write(h === 'agy' ? '{"decision":"allow"}\n' : '{}\n'); return; }

  if (stdin.hasIn) globalThis.__STACKPOWERS_HOOK_STDIN__ = stdin.raw;
  if (!process.argv.includes('--event')) process.argv.push('--event', evn);
  try {
    if (h === 'agy') globalThis.__STACKPOWERS_AGY_GATE_HOOK__ = true;
    const m = await import(pathToFileURL(path.resolve(pluginRoot, 'hooks', 'gate-hook.mjs')).href);
    if (!m || typeof m.main !== 'function') throw new Error('invalid gate-hook module');
    if (h !== 'agy') await m.main();
  } catch (err) {
    const msg = (err && err.message) || String(err);
    process.stderr.write(`${errPrefix}${msg}\n`);
    const bypass = !isPre && Boolean(stdin.ev && (stdin.ev.stop_hook_active === true || (h === 'agy' && stdin.ev.continuationActive === true)));
    const blocked = !bypass && scan.dirs.some((d) => hasContractAtDir(d, false));
    process.stdout.write(`${JSON.stringify(failClosedOutput(h, evn, msg, blocked))}\n`);
  }
}
