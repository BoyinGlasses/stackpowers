import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { isPathInsideRoot, readJsonSafe, readPngDimensions, resolveInsideRoot } from './fs-helpers.mjs';
import { validateMarketplaceSources } from './links.mjs';

const UNSAFE_HOOK_RE = /\b(bash|sh|python3?|jq|bun|powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd(?:\.exe)?|wsl(?:\.exe)?)\b/i;

export function validateHookCommands(commands, fileLabel, errors) {
  for (const cmd of commands) {
    if (typeof cmd !== 'string' || !cmd.trim()) {
      errors.push({ code: 'HOOK_EMPTY_COMMAND', file: fileLabel, message: `Empty hook command in ${fileLabel}` });
      continue;
    }
    if (UNSAFE_HOOK_RE.test(cmd)) {
      errors.push({
        code: 'HOOK_UNSAFE_SHELL',
        file: fileLabel,
        message: `Unsafe Windows shell dependency in ${fileLabel}: "${cmd}"`,
      });
    }
    if (!/\bnode\b/i.test(cmd)) {
      errors.push({
        code: 'HOOK_NOT_NODE',
        file: fileLabel,
        message: `Hook command in ${fileLabel} must invoke node directly: "${cmd}"`,
      });
    }
  }
}

// Only synchronous, plugin-root-relative gates and Codex SessionStart/PreCompact hooks: no alternate command overrides.
export function validateCodexHooks(root, rootReal, errors, pkgVersion) {
  const file = 'hooks/codex-hooks.json';
  for (const rel of [file, 'hooks/session-start.mjs', 'hooks/gate-hook.mjs', 'hooks/pre-compact.mjs']) {
    const target = path.join(root, rel);
    if (!isPathInsideRoot(root, rootReal, target) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
      errors.push({ code: 'E23_HOOK_TARGET', file: rel, message: 'Codex hook target missing or outside bundle' });
      return;
    }
  }
  const config = readJsonSafe(path.join(root, file), errors, file);
  const minVer = typeof pkgVersion === 'string' && pkgVersion.trim() ? pkgVersion.trim() : '';
  const codexHelpers = `try{h=o.homedir()}catch(x){}function pv(v){var m=String(v).trim().replace(/^v/i,'').split('+')[0].match(/^(\\d+)\\.(\\d+)\\.(\\d+)(?:-([0-9A-Za-z.-]+))?$/);return m?[+m[1],+m[2],+m[3],m[4]?m[4].split('.'):[]]:null}function cmp(a,b){var x=pv(a),y=pv(b);if(!x||!y)return -1;for(var i=0;i<3;i++)if(x[i]!==y[i])return x[i]<y[i]?-1:1;var xp=x[3],yp=y[3];if(!xp.length&&!yp.length)return 0;if(!xp.length)return 1;if(!yp.length)return -1;for(var j=0;j<Math.max(xp.length,yp.length);j++){if(j>=xp.length)return -1;if(j>=yp.length)return 1;var xn=/^\\d+$/.test(xp[j]),yn=/^\\d+$/.test(yp[j]);if(xn&&yn){var d=+xp[j]-+yp[j];if(d)return d<0?-1:1}else if(xn!==yn)return xn?-1:1;else if(xp[j]!==yp[j])return xp[j]<yp[j]?-1:1}return 0}function ok(r){try{var j=JSON.parse(f.readFileSync(p.resolve(r,'.codex-plugin','plugin.json'),'utf8'));if(!j||j.name!=='stackpowers')return false;if(typeof j.version==='string'&&cmp(j.version,mv)<0){process.stderr.write('[stackpowers] codex hook ('+evn+'): skipping stale plugin version '+j.version+' at '+r+' (requires >='+mv+')\\n');return false}return true}catch(x){return false}}function cc(b){var out=[];if(!b)return out;try{for(var mk of f.readdirSync(b)){var sp=p.join(b,mk,'stackpowers');try{for(var vd of f.readdirSync(sp)){var dir=p.join(sp,vd),ver=vd;try{var mj=JSON.parse(f.readFileSync(p.join(dir,'.codex-plugin','plugin.json'),'utf8'));if(mj&&typeof mj.version==='string'&&pv(mj.version))ver=mj.version}catch(x){}out.push([dir,ver])}}catch(x){}}}catch(x){}out.sort(function(a,b){var x=pv(a[1]),y=pv(b[1]);if(x&&y)return cmp(b[1],a[1]);if(x)return -1;if(y)return 1;return b[0].localeCompare(a[0])});return out.map(function(x){return x[0]})}`;
  const codexHelpersCompact = `try{h=o.homedir()}catch(x){}function pv(v){var m=String(v).trim().replace(/^v/i,'').split('+')[0].match(/^(\\d+)\\.(\\d+)\\.(\\d+)(?:-([0-9A-Za-z.-]+))?$/);return m?[+m[1],+m[2],+m[3],m[4]?m[4].split('.'):[]]:null}function cmp(a,b){var x=pv(a),y=pv(b),i=0,j=0;if(!x||!y)return -1;for(;i<3;i++)if(x[i]!==y[i])return x[i]<y[i]?-1:1;var P=x[3],Q=y[3];if(!P.length&&!Q.length)return 0;if(!P.length)return 1;if(!Q.length)return -1;for(;j<Math.max(P.length,Q.length);j++){if(j>=P.length)return -1;if(j>=Q.length)return 1;var N=/^\\d+$/.test(P[j]),M=/^\\d+$/.test(Q[j]);if(N&&M){if(+P[j]!==+Q[j])return +P[j]<+Q[j]?-1:1}else if(N!==M)return N?-1:1;else if(P[j]!==Q[j])return P[j]<Q[j]?-1:1}return 0}function ok(r){try{var j=JSON.parse(f.readFileSync(p.resolve(r,'.codex-plugin','plugin.json'),'utf8'));if(!j||j.name!=='stackpowers')return false;if(typeof j.version==='string'&&cmp(j.version,mv)<0){process.stderr.write('[stackpowers] codex hook ('+evn+'): skipping stale plugin version '+j.version+' at '+r+' (requires >='+mv+')\\n');return false}return true}catch(x){return false}}function cc(b){var q=[];if(!b)return q;try{for(var k of f.readdirSync(b)){var s=p.join(b,k,'stackpowers');try{for(var v of f.readdirSync(s)){var d=p.join(s,v),w=v;try{var m=JSON.parse(f.readFileSync(p.join(d,'.codex-plugin','plugin.json'),'utf8'));if(m&&typeof m.version==='string'&&pv(m.version))w=m.version}catch(x){}q.push([d,w])}}catch(x){}}}catch(x){}return q.sort(function(a,b){var x=pv(a[1]),y=pv(b[1]);return x&&y?cmp(b[1],a[1]):x?-1:y?1:b[0].localeCompare(a[0])}).map(function(x){return x[0]})}`;
  const codexCandidates = `[e.STACKPOWERS_PLUGIN_ROOT,e.PLUGIN_ROOT,e.CODEX_PLUGIN_ROOT,e.CLAUDE_PLUGIN_ROOT,e.CODEX_HOME?p.join(e.CODEX_HOME,'plugins','stackpowers'):'',h?p.join(h,'.codex','plugins','stackpowers'):''].concat(cc(e.CODEX_HOME?p.join(e.CODEX_HOME,'plugins','cache'):''),cc(h?p.join(h,'.codex','plugins','cache'):''))`;
  const coreAct = `var ne={throwIfNoEntry:false},raw='',ev=null,evOk=0,hasIn=0,ar=Array.isArray,ls=f.lstatSync,ss=f.statSync,rs=p.resolve,jn=p.join,dn=p.dirname;function ns(v){return typeof v==='string'?v.trim():''}function io(v){return v&&typeof v==='object'&&!ar(v)}function rf(x){return f.readFileSync(x,'utf8')}function cf(d){return jn(d,'.stackpowers','contract.json')}function chk(x){try{if(!ls(x,ne))return 0;var c=JSON.parse(rf(x));return io(c)&&c.active===false&&ns(c.id)&&ns(c.intent)&&ns(c.closed_at)&&(c.endpoint||c.authority)?-1:1}catch(z){return 1}}function act(sd,st){if(!ns(sd))return false;var c=rs(sd),fb=0;while(true){var dg=jn(c,'.git'),hg=0;try{hg=!!ls(dg,ne)}catch(z){if(z&&z.code==='ENOTDIR'){var u0=dn(c);if(u0===c)return false;c=u0;continue}return true}if(hg){try{var g=ss(dg);if(g.isDirectory()){var r=chk(cf(c));return st?r!==0:r>0}if(!g.isFile())return true;var m=rf(dg).trim().match(/^gitdir:\\s*(.+)$/i);if(!m)return true;var gd=rs(c,m[1].trim());if(!ss(gd).isDirectory())return true;var cl=jn(gd,'commondir'),hl=ss(cl,ne);if(!hl&&p.basename(dn(gd))==='worktrees')return true;var cm=hl?rf(cl).trim():'';if(hl&&!cm)return true;var cd=hl?rs(gd,cm):gd;if(!ss(cd).isDirectory())return true;var l=chk(cf(c)),q=l!==0?l:chk(cf(dn(cd)));return st?q!==0:q>0}catch(z){return true}}if(!fb){var t=chk(cf(c));if(t!==0)fb=t}var par=dn(c);if(par===c)return st?fb!==0:fb>0;c=par}}function rd(){if(hasIn||process.stdin.isTTY)return;hasIn=1;try{raw=rf(0);if(raw.trim()){ev=JSON.parse(raw);if(io(ev))evOk=1}}catch(z){}}`;
  const scanPre = `function scan(){var cw=process.cwd(),ds=new Set([cw]),bs=cw,ec=cw,bw=0,be=0,ht=0,ho=0,hs=0,hd=0,tn='',ta=null;function td(v,bd){var t=ns(v);if(!t)return;if(/^file:\\/\\//i.test(t)){try{t=u.fileURLToPath(t)}catch(z){t=t.replace(/^file:\\/+/i,'/')}}if(h&&/^~(?:[\\\\/]|$)/.test(t))t=jn(h,t.slice(2));var ab=rs(bd||ec,t);try{if(ss(ab,ne)?.isDirectory()){ds.add(ab);return}}catch(z){}ds.add(dn(ab))}function ac(s,bd){if(!ns(s))return;hs=1;if(/\\x24[{(A-Za-z_]|\\x60|%[A-Za-z_]\\w*%|\\beval\\b/i.test(s))hd=1;var m,r1=/^(?:\\*\\*\\* (?:(?:Add|Update|Delete) File|Move to):|(\\+\\+\\+|---))\\s+([^\\t\\r\\n]+)/gm,r2=/(?:\\b(?:cd|chdir|pushd|set-location|push-location|sl)\\s+|(?:-C|--chdir|--work-tree)(?:=|\\s+))(?:\\x22([^\\x22]{1,512})\\x22|'([^']{1,512})'|([^\\s;|&><)]+))/gi,r3=/\\x22([^\\x22]{1,512})\\x22|'([^']{1,512})'/g,r4=/[^\\s\\x22';|&><)(,]+/g;while((m=r1.exec(s))){var d0=m[2].trim().replace(/^[\\x22']|[\\x22']$/g,'');if(d0&&d0!=='/dev/null'){ht=1;td(m[1]?d0.replace(/^[ab]\\//,''):d0,bd)}}while((m=r2.exec(s)))td(m[1]||m[2]||m[3],bd);while((m=r3.exec(s))){var q=m[1]||m[2];if(/[\\\\/]/.test(q))td(q,bd)}while((m=r4.exec(s))){var tk=m[0].replace(/^(?:--[\\w-]+=|-[CD])+/,'');if(/[\\\\/]|^\\.\\.?$|^~/.test(tk))td(tk,bd)}}if(io(ev)){for(var k of['cwd','directory','workspacePath']){var v=ns(ev[k]);if(v){v=rs(v);ds.add(v);if(bs===cw)bs=v}}if(ar(ev.workspacePaths)){for(var w of ev.workspacePaths){var z=ns(w);if(z)ds.add(rs(z));else bw=1}if(bs===cw&&ev.workspacePaths.length===1&&!bw)bs=rs(ev.workspacePaths[0].trim())}ec=bs;var A=ev.toolCall;tn=ns(io(A)?A.name:ev.tool_name||ev.toolName||ev.tool);ta=io(A)?A.args:ev.tool_input||ev.toolInput||ev.args||ev.input;ta=io(ta)?ta:typeof ev.command==='string'?{command:ev.command}:null;if(typeof ev.command==='string')ac(ev.command,ec);var os=[];if(ta){os.push(ta);for(var k of['cwd','Cwd','workdir']){var v=ns(ta[k]);if(v){ec=rs(bs,v);ds.add(ec)}}var ia=ta.Arguments??ta.arguments;if(ns(ia)[0]==='{'){try{ia=JSON.parse(ia)}catch(z){ia=null}}if(io(ia))os.push(ia)}for(var ob of os){for(var[pk,rv]of Object.entries(ob)){var v=ns(rv);if(!v)continue;if(/^(?:file_?path|path|target_?file)$/i.test(pk)){ho=1;ht=1;td(v,ec)}else if(/^(?:cwd|workdir|repo_?dir)$/i.test(pk))td(v,ec);else if(/(?:path|dir|directory|root|uri|source|destination|target)$/i.test(pk)){ht=1;td(v,ec)}else if(/^(?:command(?:line)?|verify(?:_cmd)?|\\x63md)$/i.test(pk))ac(v,ec)}if(ar(ob.edits))for(var ed of ob.edits){if(io(ed)&&ns(ed.path)){ht=1;td(ed.path,ec)}else be=1}if(ar(ob.files))for(var fi of ob.files){var fp=ns(typeof fi==='string'?fi:io(fi)&&(fi.path||fi.file_path||fi.filePath));if(fp){ht=1;td(fp,ec)}}if(ar(ob.paths))for(var pi of ob.paths)td(pi,ec);if(ar(ob.commands))for(var ci of ob.commands){if(typeof ci==='string')ac(ci,ec);else if(io(ci)){var ic=ns(ci.cwd||ci.workdir),ib=ic?rs(ec,ic):ec;if(ic)ds.add(ib);ac(ci.command||ci['\\x63md'],ib)}}}}return{ds:[...ds],bw:bw,be:be,ht:ht,ho:ho,hs:hs,hd:hd,tn:tn}}function fast(g){var md=ns(e.SP_GATE_HOOK_MODE).toLowerCase();if(md==='off'||md==='0'||md==='disabled')return 1;if(!evOk||g.bw||(!g.tn&&!g.hs))return 0;if(/^(?:\\x62ash|shell|power\\x73hell|run_command)$/i.test(g.tn)&&!g.hs)return 0;if(/^(?:(?:Multi)?Edit|Write|NotebookEdit|(?:edit|write(?:_to)?|delete|remove|move|rename)_file|(?:multi_)?replace_file_content|(?:apply_)?patch)$/i.test(g.tn)||/apply_edits$/i.test(g.tn)){if(!g.ht||(g.be&&(!/^MultiEdit$/i.test(g.tn)||!g.ho)))return 0}return !g.hd&&!g.ds.some(function(d){return act(d,1)})}`;
  const scanStop = `function scanS(){var ds=new Set([process.cwd()]),bw=0;if(io(ev)){for(var k of['cwd','directory','workspacePath']){var v=ns(ev[k]);if(v)ds.add(p.resolve(v))}if(ar(ev.workspacePaths))for(var w of ev.workspacePaths){var z=ns(w);if(z)ds.add(p.resolve(z));else bw=1}}return{ds:[...ds],bw:bw}}function fastS(g,ag){var md=ns(e.SP_GATE_HOOK_MODE).toLowerCase();if(md==='off'||md==='0'||md==='disabled')return 1;if(!evOk||g.bw)return 0;if(ev.stop_hook_active===true||ev.continuationActive===true)return 1;if(ag&&(ev.fullyIdle===false||ns(ev.error)))return 1;return !g.ds.some(function(d){return act(d,1)})}`;
  const preCompactWd = `var wd=process.cwd();try{if(!process.stdin.isTTY){var raw=f.readFileSync(0,'utf8');if(raw&&raw.trim()){var ev=JSON.parse(raw);if(ev&&typeof ev==='object'){for(var k of['cwd','directory','workspacePath'])if(typeof ev[k]==='string'&&ev[k].trim()){wd=ev[k].trim();break}if(wd===process.cwd()&&Array.isArray(ev.workspacePaths)&&ev.workspacePaths.length===1&&typeof ev.workspacePaths[0]==='string'&&ev.workspacePaths[0].trim())wd=ev.workspacePaths[0].trim()}}}}catch(x){}`;
  const sessionStartCommand = `node -e "var f=require('node:fs'),p=require('node:path'),o=require('node:os'),u=require('node:url'),e=process.env,h='',hit=0,mv='${minVer}',evn='SessionStart';${codexHelpers}for(var d of${codexCandidates}){if(d&&String(d).trim()){var r=p.resolve(String(d).trim()),s=p.resolve(r,'hooks','session-start.mjs');if(f.existsSync(s)&&ok(r)){hit=1;e.CODEX_PLUGIN_ROOT=r;import(u.pathToFileURL(s).href).then(function(m){return m.main()}).catch(function(err){process.stderr.write('[stackpowers] codex hook ('+evn+'): '+((err&&err.message)||String(err))+'\\n');process.stdout.write('{}\\n')});break;}}}if(hit===0){process.stderr.write('[stackpowers] codex hook ('+evn+'): STACKPOWERS_PLUGIN_ROOT/PLUGIN_ROOT unset or plugin not found\\n');process.stdout.write('{}\\n')}" -- --codex`;
  const preToolUseCommand = `node -e "var f=require('node:fs'),p=require('node:path'),o=require('node:os'),u=require('node:url'),e=process.env,h='',hit=0,mv='${minVer}',evn='PreToolUse';${codexHelpersCompact}${coreAct}${scanPre}function fail(m){process.stderr.write('[stackpowers] codex hook ('+evn+'): '+m+'\\n');rd();var g=scan(),o0=g.ds.some(function(d){return act(d,0)})?{hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'E15/E31: Stackpowers PreToolUse hook failed closed ('+m+').'}}:{};process.stdout.write(JSON.stringify(o0)+'\\n')}for(var d of${codexCandidates}){if(ns(d)){var r=p.resolve(ns(d)),s=p.resolve(r,'hooks','gate-hook.mjs');if(f.existsSync(s)&&ok(r)){hit=1;rd();if(fast(scan())){process.stdout.write('{}\\n');break}if(hasIn)globalThis.__STACKPOWERS_HOOK_STDIN__=raw;e.CODEX_PLUGIN_ROOT=r;import(u.pathToFileURL(s).href).then(function(m){return m.main()}).catch(function(err){fail((err&&err.message)||String(err))});break;}}}if(hit===0)fail('STACKPOWERS_PLUGIN_ROOT/PLUGIN_ROOT unset or plugin not found')" -- --codex --event PreToolUse`;
  const stopCommand = `node -e "var f=require('node:fs'),p=require('node:path'),o=require('node:os'),u=require('node:url'),e=process.env,h='',hit=0,mv='${minVer}',evn='Stop';${codexHelpersCompact}${coreAct}${scanStop}function fail(msg){process.stderr.write('[stackpowers] codex hook ('+evn+'): '+msg+'\\n');rd();var g=scanS();var blocked=!(ev&&ev.stop_hook_active===true)&&g.ds.some(function(d){return act(d,0)});process.stdout.write(JSON.stringify(blocked?{decision:'block',reason:'E15/E31: Stackpowers Stop hook failed closed ('+msg+').'}:{})+'\\n')}for(var d of${codexCandidates}){if(ns(d)){var r=p.resolve(ns(d)),s=p.resolve(r,'hooks','gate-hook.mjs');if(f.existsSync(s)&&ok(r)){hit=1;rd();var g=scanS();if(fastS(g,0)){process.stdout.write('{}\\n');break}if(hasIn)globalThis.__STACKPOWERS_HOOK_STDIN__=raw;e.CODEX_PLUGIN_ROOT=r;import(u.pathToFileURL(s).href).then(function(m){return m.main()}).catch(function(err){fail((err&&err.message)||String(err))});break;}}}if(hit===0)fail('STACKPOWERS_PLUGIN_ROOT/PLUGIN_ROOT unset or plugin not found')" -- --codex --event Stop`;
  const preCompactCommand = `node -e "var f=require('node:fs'),p=require('node:path'),o=require('node:os'),u=require('node:url'),e=process.env,h='',hit=0,mv='${minVer}',evn='PreCompact';${codexHelpersCompact}for(var d of${codexCandidates}){if(d&&String(d).trim()){var r=p.resolve(String(d).trim()),s=p.resolve(r,'hooks','pre-compact.mjs');if(f.existsSync(s)&&ok(r)){hit=1;e.CODEX_PLUGIN_ROOT=r;${preCompactWd}import(u.pathToFileURL(s).href).then(function(m){process.stdout.write(JSON.stringify(m.runPreCompactHook({cwd:wd,host:'codex'}))+'\\n')}).catch(function(err){process.stderr.write('[stackpowers] codex hook ('+evn+'): '+((err&&err.message)||String(err))+'\\n');process.stdout.write('{}\\n')});break;}}}if(hit===0){process.stderr.write('[stackpowers] codex hook ('+evn+'): STACKPOWERS_PLUGIN_ROOT/PLUGIN_ROOT unset or plugin not found\\n');process.stdout.write('{}\\n')}" -- --codex`;
  const expected = {
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: sessionStartCommand, timeout: 10 }] }],
      PreToolUse: [{ matcher: '^(Bash|PowerShell|Edit|MultiEdit|Write|NotebookEdit|apply_patch|Read|read_file|Grep|Glob|mcp__.*)$', hooks: [{ type: 'command', command: preToolUseCommand, timeout: 10 }] }],
      Stop: [{ hooks: [{ type: 'command', command: stopCommand, timeout: 10 }] }],
      PreCompact: [{ hooks: [{ type: 'command', command: preCompactCommand, timeout: 10 }] }],
    },
  };
  if (minVer && config?.hooks && typeof config.hooks === 'object') {
    const codexCmds = [];
    for (const group of Object.values(config.hooks)) {
      for (const item of Array.isArray(group) ? group : []) {
        for (const h of Array.isArray(item?.hooks) ? item.hooks : []) {
          if (typeof h?.command === 'string') codexCmds.push(h.command);
        }
      }
    }
    if (codexCmds.some((c) => {
      const m = c.match(/\bmv='([^']*)'/);
      return !m || m[1] !== minVer;
    })) {
      errors.push({
        code: 'RELEASE_VERSION_MISMATCH',
        file,
        message: `${file} minimum plugin version stamp must match package.json (${minVer})`,
      });
    }
  }
  if (!isDeepStrictEqual(config, expected)) {
    errors.push({ code: 'CODEX_HOOKS_INVALID', file, message: 'Expected only the native SessionStart, PreToolUse, Stop and PreCompact gates' });
  }
}

export function validateHostManifests({
  root,
  rootReal,
  pkg,
  checkVersion,
  checkMdOnce,
  checkedPaths,
  errors,
  warnings,
}) {
  // Validate Claude plugin & marketplace
  const claudePluginPath = path.join(root, '.claude-plugin/plugin.json');
  if (fs.existsSync(claudePluginPath)) {
    const cp = readJsonSafe(claudePluginPath, errors, '.claude-plugin/plugin.json');
    checkVersion('.claude-plugin/plugin.json', cp?.version);
    if (cp) {
      if (!cp.version) {
        warnings.push({ code: 'CLAUDE_VERSION_MISSING', file: '.claude-plugin/plugin.json', message: 'Missing version' });
      }
      if (!cp.icon) {
        errors.push({ code: 'E23_ICON_MISSING', file: '.claude-plugin/plugin.json', message: 'Missing icon field' });
      } else {
        const iconAbs = resolveInsideRoot(root, cp.icon);
        checkedPaths.push(cp.icon);
        if (!isPathInsideRoot(root, rootReal, iconAbs) || !fs.existsSync(iconAbs)) {
          errors.push({ code: 'E23_MISSING_ICON', file: cp.icon, message: `Claude icon missing: ${cp.icon}` });
        } else if (cp.icon.toLowerCase().endsWith('.png')) {
          const dims = readPngDimensions(iconAbs);
          if (!dims || dims.width !== dims.height || dims.width < 512 || dims.width > 2048 || dims.bytes >= 2 * 1024 * 1024) {
            errors.push({
              code: 'INVALID_ICON_DIMS',
              file: cp.icon,
              message: `Icon ${cp.icon} must be square 512-2048px PNG <2MB`,
            });
          }
        }
      }
    }
  }

  const claudeMarketPath = path.join(root, '.claude-plugin/marketplace.json');
  if (fs.existsSync(claudeMarketPath)) {
    const cm = readJsonSafe(claudeMarketPath, errors, '.claude-plugin/marketplace.json');
    const entries = Array.isArray(cm?.plugins) ? cm.plugins.filter((p) => p?.name === 'stackpowers') : [];
    checkVersion('.claude-plugin/marketplace.json', entries.length === 1 ? entries[0].version : undefined);
    if (cm) {
      validateMarketplaceSources(cm, root, rootReal, '.claude-plugin/marketplace.json', checkedPaths, errors);
    }
  }

  // Validate Claude hooks/hooks.json
  const claudeHooksPath = path.join(root, 'hooks/hooks.json');
  if (fs.existsSync(claudeHooksPath)) {
    const ch = readJsonSafe(claudeHooksPath, errors, 'hooks/hooks.json');
    if (ch) {
      const cmds = [];
      for (const group of Object.values(ch.hooks || {})) {
        for (const item of Array.isArray(group) ? group : []) {
          for (const h of Array.isArray(item.hooks) ? item.hooks : []) {
            if (h.command) cmds.push(h.command);
          }
        }
      }
      validateHookCommands(cmds, 'hooks/hooks.json', errors);
      if (!cmds.some((c) => c.includes('session-start.mjs'))) {
        errors.push({
          code: 'E23_HOOK_TARGET',
          file: 'hooks/hooks.json',
          message: 'hooks/hooks.json does not reference hooks/session-start.mjs',
        });
      }
    }
  }

  // Validate Antigravity plugin.json & hooks.json
  const agyPluginPath = path.join(root, 'plugin.json');
  if (fs.existsSync(agyPluginPath)) {
    const ap = readJsonSafe(agyPluginPath, errors, 'plugin.json');
    checkVersion('plugin.json', ap?.version);
    if (ap) {
      // A root OpenAI extension replaces (rather than merges with) the Codex overlay.
      const inline = ap.extensions?.['com.openai'];
      if (inline && typeof inline === 'object' && inline.hooks !== './hooks/codex-hooks.json') {
        errors.push({
          code: 'CODEX_HOOKS_OVERRIDE',
          file: 'plugin.json',
          message: 'Root OpenAI extension overrides the native Codex hook path',
        });
      }
      if (typeof ap.description !== 'string' || ap.description.length > 160) {
        errors.push({
          code: 'AGY_DESC_LENGTH',
          file: 'plugin.json',
          message: 'Antigravity plugin.json description must be <= 160 chars',
        });
      }
      const logoAbs = ap.logo ? resolveInsideRoot(root, ap.logo) : null;
      if (!logoAbs || !isPathInsideRoot(root, rootReal, logoAbs) || !fs.existsSync(logoAbs)) {
        errors.push({
          code: 'E23_AGY_LOGO',
          file: 'plugin.json',
          message: `Antigravity logo missing on disk: ${ap.logo}`,
        });
      }
    }
  }

  const agyHooksPath = path.join(root, 'hooks.json');
  if (fs.existsSync(agyHooksPath)) {
    const ah = readJsonSafe(agyHooksPath, errors, 'hooks.json');
    if (ah) {
      if (Object.prototype.hasOwnProperty.call(ah, 'hooks')) {
        errors.push({
          code: 'AGY_HOOK_TOPLEVEL',
          file: 'hooks.json',
          message: 'Antigravity root hooks.json must use a named hook group, not top-level "hooks"',
        });
      }
      const cmds = [];
      for (const group of Object.values(ah)) {
        if (!group || typeof group !== 'object') continue;
        for (const entries of Object.values(group)) {
          for (const entry of Array.isArray(entries) ? entries : []) {
            if (entry.command) cmds.push(entry.command);
            for (const nested of Array.isArray(entry.hooks) ? entry.hooks : []) {
              if (nested && nested.command) cmds.push(nested.command);
            }
          }
        }
      }
      validateHookCommands(cmds, 'hooks.json', errors);
      if (typeof pkg?.version === 'string' && pkg.version.trim()) {
        const expectedMinVer = pkg.version.trim();
        if (cmds.some((cmd) => {
          const mvMatch = typeof cmd === 'string' ? cmd.match(/\bmv='([^']*)'/) : null;
          return !mvMatch || mvMatch[1] !== expectedMinVer;
        })) {
          errors.push({
            code: 'RELEASE_VERSION_MISMATCH',
            file: 'hooks.json',
            message: `hooks.json minimum plugin version stamp must match package.json (${expectedMinVer})`,
          });
        }
      }
      for (const cmd of cmds) {
        if (/['"]\.agents['"]|(?:,|\[)\s*['"]\.['"]/.test(cmd)) {
          errors.push({
            code: 'HOOK_UNTRUSTED_CWD',
            file: 'hooks.json',
            message: 'Antigravity root hooks.json must not probe untrusted CWD or .agents paths',
          });
        }
      }
    }
  }

  // Validate Codex manifests
  const codexPluginPath = path.join(root, '.codex-plugin/plugin.json');
  if (fs.existsSync(codexPluginPath)) {
    const xp = readJsonSafe(codexPluginPath, errors, '.codex-plugin/plugin.json');
    checkVersion('.codex-plugin/plugin.json', xp?.version);
    if (xp) {
      if (xp.hooks !== './hooks/codex-hooks.json') {
        errors.push({
          code: 'CODEX_HOOKS_PATH',
          file: '.codex-plugin/plugin.json',
          message: 'Codex must explicitly load ./hooks/codex-hooks.json instead of Claude hooks',
        });
      } else {
        validateCodexHooks(root, rootReal, errors, pkg?.version);
      }
      for (const ref of [xp.skills, xp.interface?.logo, xp.interface?.composerIcon].filter(Boolean)) {
        checkedPaths.push(ref);
        const refAbs = resolveInsideRoot(root, ref);
        if (!isPathInsideRoot(root, rootReal, refAbs) || !fs.existsSync(refAbs)) {
          errors.push({
            code: 'E23_CODEX_PATH',
            file: '.codex-plugin/plugin.json',
            message: `Codex manifest path missing on disk: ${ref}`,
          });
        }
      }
    }
  }

  const codexMarketPath = path.join(root, '.agents/plugins/marketplace.json');
  if (fs.existsSync(codexMarketPath)) {
    const xm = readJsonSafe(codexMarketPath, errors, '.agents/plugins/marketplace.json');
    if (xm) {
      validateMarketplaceSources(xm, root, rootReal, '.agents/plugins/marketplace.json', checkedPaths, errors);
    }
  }

  // Validate Cursor static bundle manifests when present
  const cursorPluginPath = path.join(root, '.cursor-plugin/plugin.json');
  if (fs.existsSync(cursorPluginPath)) {
    const curp = readJsonSafe(cursorPluginPath, errors, '.cursor-plugin/plugin.json');
    checkVersion('.cursor-plugin/plugin.json', curp?.version);
    if (curp) {
      for (const ref of [curp.skills, curp.rules, curp.icon].filter(Boolean)) {
        checkedPaths.push(ref);
        const refAbs = resolveInsideRoot(root, ref);
        if (!isPathInsideRoot(root, rootReal, refAbs) || !fs.existsSync(refAbs)) {
          errors.push({
            code: 'E23_CURSOR_PATH',
            file: '.cursor-plugin/plugin.json',
            message: `Cursor manifest path missing on disk: ${ref}`,
          });
        }
      }
    }
  }
  const cursorRulePath = path.join(root, '.cursor/rules/stackpowers.mdc');
  if (fs.existsSync(cursorRulePath)) {
    const mdc = fs.readFileSync(cursorRulePath, 'utf8');
    const mdcMatch = mdc.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/);
    if (!mdcMatch || !/\balwaysApply:\s*true\b/.test(mdcMatch[1]) || /^---(?:\r?\n|$)/.test(mdcMatch[2].trimStart())) {
      errors.push({
        code: 'CURSOR_MDC_FRONTMATTER',
        file: '.cursor/rules/stackpowers.mdc',
        message: '.cursor/rules/stackpowers.mdc requires a single YAML frontmatter block with alwaysApply: true',
      });
    }
    checkMdOnce(cursorRulePath);
  }

  // Validate package.json & OpenCode main
  if (pkg) {
    if (pkg.type !== 'module') {
      errors.push({ code: 'PKG_NOT_ESM', file: 'package.json', message: 'package.json must set "type": "module"' });
    }
    if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
      errors.push({
        code: 'PKG_NONZERO_DEPS',
        file: 'package.json',
        message: 'Stackpowers M1 requires zero runtime dependencies',
      });
    }
    if (pkg.main) {
      const mainAbs = resolveInsideRoot(root, pkg.main);
      if (!isPathInsideRoot(root, rootReal, mainAbs) || !fs.existsSync(mainAbs)) {
        errors.push({ code: 'E23_PKG_MAIN', file: 'package.json', message: `package.json main missing: ${pkg.main}` });
      }
    }
    for (const binPath of Object.values(pkg.bin || {})) {
      const binAbs = resolveInsideRoot(root, binPath);
      if (!isPathInsideRoot(root, rootReal, binAbs) || !fs.existsSync(binAbs)) {
        errors.push({ code: 'E23_PKG_BIN', file: 'package.json', message: `package.json bin missing: ${binPath}` });
      }
    }
  }
}
