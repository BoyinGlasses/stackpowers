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

// Only synchronous, plugin-root-relative gates and Codex SessionStart bootstrap: no alternate command overrides.
export function validateCodexHooks(root, rootReal, errors, pkgVersion) {
  const file = 'hooks/codex-hooks.json';
  for (const rel of [file, 'hooks/session-start.mjs', 'hooks/gate-hook.mjs']) {
    const target = path.join(root, rel);
    if (!isPathInsideRoot(root, rootReal, target) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
      errors.push({ code: 'E23_HOOK_TARGET', file: rel, message: 'Codex hook target missing or outside bundle' });
      return;
    }
  }
  const config = readJsonSafe(path.join(root, file), errors, file);
  const minVer = typeof pkgVersion === 'string' && pkgVersion.trim() ? pkgVersion.trim() : '';
  const codexHelpers = `try{h=o.homedir()}catch(x){}function pv(v){var m=String(v).trim().replace(/^v/i,'').split('+')[0].match(/^(\\d+)\\.(\\d+)\\.(\\d+)(?:-([0-9A-Za-z.-]+))?$/);return m?[+m[1],+m[2],+m[3],m[4]?m[4].split('.'):[]]:null}function cmp(a,b){var x=pv(a),y=pv(b);if(!x||!y)return -1;for(var i=0;i<3;i++)if(x[i]!==y[i])return x[i]<y[i]?-1:1;var xp=x[3],yp=y[3];if(!xp.length&&!yp.length)return 0;if(!xp.length)return 1;if(!yp.length)return -1;for(var j=0;j<Math.max(xp.length,yp.length);j++){if(j>=xp.length)return -1;if(j>=yp.length)return 1;var xn=/^\\d+$/.test(xp[j]),yn=/^\\d+$/.test(yp[j]);if(xn&&yn){var d=+xp[j]-+yp[j];if(d)return d<0?-1:1}else if(xn!==yn)return xn?-1:1;else if(xp[j]!==yp[j])return xp[j]<yp[j]?-1:1}return 0}function ok(r){try{var j=JSON.parse(f.readFileSync(p.resolve(r,'.codex-plugin','plugin.json'),'utf8'));if(!j||j.name!=='stackpowers')return false;if(typeof j.version==='string'&&cmp(j.version,mv)<0){process.stderr.write('[stackpowers] codex hook ('+evn+'): skipping stale plugin version '+j.version+' at '+r+' (requires >='+mv+')\\n');return false}return true}catch(x){return false}}function cc(b){var out=[];if(!b)return out;try{for(var mk of f.readdirSync(b)){var sp=p.join(b,mk,'stackpowers');try{for(var vd of f.readdirSync(sp)){var dir=p.join(sp,vd),ver=vd;try{var mj=JSON.parse(f.readFileSync(p.join(dir,'.codex-plugin','plugin.json'),'utf8'));if(mj&&typeof mj.version==='string'&&pv(mj.version))ver=mj.version}catch(x){}out.push([dir,ver])}}catch(x){}}}catch(x){}out.sort(function(a,b){var x=pv(a[1]),y=pv(b[1]);if(x&&y)return cmp(b[1],a[1]);if(x)return -1;if(y)return 1;return b[0].localeCompare(a[0])});return out.map(function(x){return x[0]})}`;
  const codexCandidates = `[e.STACKPOWERS_PLUGIN_ROOT,e.PLUGIN_ROOT,e.CODEX_PLUGIN_ROOT,e.CLAUDE_PLUGIN_ROOT,e.CODEX_HOME?p.join(e.CODEX_HOME,'plugins','stackpowers'):'',h?p.join(h,'.codex','plugins','stackpowers'):''].concat(cc(e.CODEX_HOME?p.join(e.CODEX_HOME,'plugins','cache'):''),cc(h?p.join(h,'.codex','plugins','cache'):''))`;
  const sessionStartCommand = `node -e "var f=require('node:fs'),p=require('node:path'),o=require('node:os'),u=require('node:url'),e=process.env,h='',hit=0,mv='${minVer}',evn='SessionStart';${codexHelpers}for(var d of${codexCandidates}){if(d&&String(d).trim()){var r=p.resolve(String(d).trim()),s=p.resolve(r,'hooks','session-start.mjs');if(f.existsSync(s)&&ok(r)){hit=1;e.CODEX_PLUGIN_ROOT=r;import(u.pathToFileURL(s).href).then(function(m){return m.main()}).catch(function(err){process.stderr.write('[stackpowers] codex hook ('+evn+'): '+((err&&err.message)||String(err))+'\\n');process.stdout.write('{}\\n')});break;}}}if(hit===0){process.stderr.write('[stackpowers] codex hook ('+evn+'): STACKPOWERS_PLUGIN_ROOT/PLUGIN_ROOT unset or plugin not found\\n');process.stdout.write('{}\\n')}" -- --codex`;
  const gateCommand = `node -e "var f=require('node:fs'),p=require('node:path'),o=require('node:os'),u=require('node:url'),e=process.env,h='',hit=0,mv='${minVer}',evn=process.argv[process.argv.length-1];${codexHelpers}function chk(cf){try{if(!f.lstatSync(cf,{throwIfNoEntry:false}))return 0;var c=JSON.parse(f.readFileSync(cf,'utf8'));return c&&typeof c==='object'&&!Array.isArray(c)&&c.active===false&&typeof c.id==='string'&&c.id.trim()&&typeof c.intent==='string'&&c.intent.trim()&&typeof c.closed_at==='string'&&c.closed_at.trim()&&(c.endpoint||c.authority)?-1:1}catch(x){return 1}}function act(sd){if(!sd||typeof sd!=='string')return false;var cur=p.resolve(sd),fb=0;while(true){var dg=p.join(cur,'.git'),hg=0;try{hg=!!f.lstatSync(dg,{throwIfNoEntry:false})}catch(x){return true}if(hg){try{var gs=f.statSync(dg);if(gs.isDirectory())return chk(p.join(cur,'.stackpowers','contract.json'))>0;if(!gs.isFile())return true;var gm=f.readFileSync(dg,'utf8').trim().match(/^gitdir:\\s*(.+)$/i);if(!gm)return true;var gd=p.resolve(cur,gm[1].trim());if(!f.statSync(gd).isDirectory())return true;var cl=p.join(gd,'commondir'),hl=f.statSync(cl,{throwIfNoEntry:false});if(!hl&&p.basename(p.dirname(gd))==='worktrees')return true;var cm=hl?f.readFileSync(cl,'utf8').trim():'';if(hl&&!cm)return true;var cd=hl?p.resolve(gd,cm):gd;if(!f.statSync(cd).isDirectory())return true;var ls=chk(p.join(cur,'.stackpowers','contract.json'));return ls!==0?ls>0:chk(p.join(p.dirname(cd),'.stackpowers','contract.json'))>0}catch(x){return true}}if(!fb){var st=chk(p.join(cur,'.stackpowers','contract.json'));if(st!==0)fb=st}var par=p.dirname(cur);if(par===cur)return fb>0;cur=par}}function fail(msg){process.stderr.write('[stackpowers] codex hook ('+evn+'): '+msg+'\\n');var ev=null;try{if(!process.stdin.isTTY){var raw=f.readFileSync(0,'utf8');if(raw&&raw.trim())ev=JSON.parse(raw)}}catch(x){}var dirs=[process.cwd()];if(ev&&typeof ev==='object'){for(var k of['cwd','directory','workspacePath'])if(typeof ev[k]==='string'&&ev[k].trim())dirs.push(ev[k].trim());if(Array.isArray(ev.workspacePaths))for(var w of ev.workspacePaths)if(typeof w==='string'&&w.trim())dirs.push(w.trim());var ta=ev.tool_input||ev.args;if(ta&&typeof ta==='object')for(var tk of['cwd','Cwd','workdir'])if(typeof ta[tk]==='string'&&ta[tk].trim())dirs.push(ta[tk].trim())}var blocked=!(evn==='Stop'&&ev&&ev.stop_hook_active===true)&&dirs.some(act);var out=blocked?(evn==='PreToolUse'?{hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'E15/E31: Stackpowers PreToolUse hook failed closed ('+msg+').'}}:{decision:'block',reason:'E15/E31: Stackpowers Stop hook failed closed ('+msg+').'}):{};process.stdout.write(JSON.stringify(out)+'\\n')}for(var d of${codexCandidates}){if(d&&String(d).trim()){var r=p.resolve(String(d).trim()),s=p.resolve(r,'hooks','gate-hook.mjs');if(f.existsSync(s)&&ok(r)){hit=1;e.CODEX_PLUGIN_ROOT=r;import(u.pathToFileURL(s).href).then(function(m){return m.main()}).catch(function(err){fail((err&&err.message)||String(err))});break;}}}if(hit===0)fail('STACKPOWERS_PLUGIN_ROOT/PLUGIN_ROOT unset or plugin not found')" -- --codex --event `;
  const handler = (event) => ({ type: 'command', command: gateCommand + event, timeout: 10 });
  const expected = {
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: sessionStartCommand, timeout: 10 }] }],
      PreToolUse: [{ matcher: '^(Bash|PowerShell|Edit|MultiEdit|Write|NotebookEdit|apply_patch|Read|read_file|Grep|Glob|mcp__.*)$', hooks: [handler('PreToolUse')] }],
      Stop: [{ hooks: [handler('Stop')] }],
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
    errors.push({ code: 'CODEX_HOOKS_INVALID', file, message: 'Expected only the native SessionStart, PreToolUse and Stop gates' });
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
