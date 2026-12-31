import { ai } from './ai-language.mjs';
// Read-only facts about the computer, and outlines of source files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { UserError, sha, WIN, MAC } from './config.mjs';
import { blocked, fileMask, label, resolve, resolveLocal, roots } from './paths.mjs';
import { decode, human, SKIP } from './files.mjs';
import { PS, cleanEnv, which, python } from './jobs.mjs';

export const size = n => n < 1024 ** 3 ? human(n) : (n / 1024 ** 3).toFixed(1) + ' GB';
/** Run a small fixed PowerShell script and parse its JSON. */
export function ps(script, env = {}, timeout = 25_000) {
  const code = "$ProgressPreference='SilentlyContinue';$ErrorActionPreference='SilentlyContinue';[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false;" + script;
  return new Promise((done, fail) => execFile(PS, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64')],
    { windowsHide: true, timeout, maxBuffer: 30e6, env: { ...cleanEnv(), ...env } }, (e, out) => {
      if (e && !out) return fail(new UserError(ai('系统信息读取失败：', 'Could not read system information: ') + e.message.split('\n')[0].slice(0, 200)));
      try { const j = JSON.parse(out || '[]'); done(Array.isArray(j) ? j : [j]); } catch { fail(new UserError(ai('系统信息读取失败。', 'Could not read system information.'))); }
    }));
}
const version = (exe, args = ['--version']) => new Promise(done => {
  const cmd = /\.(?:cmd|bat)$/i.test(exe);
  execFile(cmd ? process.env.ComSpec || 'cmd.exe' : exe, cmd ? ['/d', '/s', '/c', '""' + exe + '" ' + args.join(' ') + '"'] : args, { windowsHide: true, timeout: 8000, windowsVerbatimArguments: cmd },
    (e, out, err) => done((out || err || '').toString().trim().split('\n')[0].slice(0, 80) || (e ? ai('已安装，读不到版本', 'Installed, version unavailable') : ai('已安装', 'Installed'))));
});
export async function disks() {
  const out = [];
  for (const d of process.platform === 'win32' ? [...'CDEFGHIJKLMNOPQRSTUVWXYZ'].map(d => d + ':\\') : ['/']) try {
    const s = fs.statfsSync(d), total = s.blocks * s.bsize, free = s.bavail * s.bsize;
    out.push({ drive: d, total, free });
  } catch {}
  return out;
}
const TOOLS = ['git', 'node', 'npm', 'pnpm', 'yarn', 'bun', 'deno', 'python', 'pip', 'uv', 'conda', 'java', 'mvn', 'gradle', 'go', 'cargo', 'dotnet', 'php', 'ruby', 'gcc', 'cmake', 'docker', 'kubectl', 'gh', 'ffmpeg', 'pandoc', 'rg', 'code', 'pwsh', 'claude', 'codex', 'gemini'];

export async function system({ action, path: p, paths, includeSha256, query, limit }) {
  if(paths){
    if(action!=='file_info')throw new UserError(ai('仅 file_info 支持 paths。', 'Only file_info accepts paths.'));
    const rows=[];
    let total=0;
    for(const file of paths){
      try{
        const abs=resolve(file);
        const size=includeSha256?fs.statSync(abs).size:0;
        const hash=!!includeSha256&&size<300e6&&total+size<300e6;
        if(hash)total+=size;
        rows.push(await system({action,path:file,includeSha256:hash})+(includeSha256&&!hash?ai('\n超出本次校验预算，已跳过 SHA-256。', '\nChecksum budget exceeded. SHA-256 skipped.'):''));
      }catch{rows.push(ai('第 ', 'Item ')+(rows.length+1)+ai(' 项不可读或未授权。', ' is unreadable or unauthorized.'))}
    }
    return rows.join('\n\n');
  }
  const like = s => !query || String(s).toLowerCase().includes(query.toLowerCase());
  if (!WIN && action === 'overview') return [(MAC ? 'macOS' : os.type()) + ' · ' + os.version() + ' · ' + os.arch(),
    ai('处理器：', 'CPU: ') + os.cpus()[0]?.model + ' × ' + os.cpus().length, ai('内存：共 ', 'Memory: ') + size(os.totalmem()) + ai('，可用 ', ', available ') + size(os.freemem()), ai('开机时长：', 'Uptime: ') + (os.uptime() / 3600).toFixed(1) + ai(' 小时', ' hours')].join('\n');
  if(WIN&&action==='services'){
    const rows=await ps('Get-Service | Select-Object Name,DisplayName,@{n="State";e={[string]$_.Status}} | ConvertTo-Json -Compress');
    return rows.filter(r=>like(r.Name+' '+r.DisplayName+' '+r.State)).slice(0,limit)
      .map(r=>r.Name+'  '+r.DisplayName+'  '+r.State).join('\n')||ai('没有匹配的服务。', 'No matching services.');
  }
  if (!WIN && ['processes', 'ports', 'tasks','services'].includes(action)) {
    const [exe, args] = { processes: ['ps', ['-axo', 'pid,rss,comm']],
      services:MAC?['/bin/launchctl',['list']]:['systemctl',['--no-pager','--plain','list-units','--type=service','--all']],
      ports: MAC ? ['/usr/sbin/lsof', ['-nP', '-iTCP', '-sTCP:LISTEN']] : which('ss') ? ['ss',['-lntp']] : ['netstat',['-lnt']],
      tasks: MAC ? ['/bin/launchctl', ['list']] : ['systemctl',['--no-pager','--plain','list-timers','--all']] }[action];
    const output = await new Promise((ok, fail) => execFile(exe, args, { env: cleanEnv(), timeout: 10000, maxBuffer: 8e6 }, (e, out) => e && !out ? fail(new UserError(ai('当前系统无法读取该信息。', 'This information is unavailable on the current system.'))) : ok(out)));
    const [header, ...rows] = output.trim().split('\n');
    return [header, ...rows.filter(like).slice(0, limit)].join('\n');
  }
  if (action === 'overview') {
    const [x = {}] = await ps("$o=Get-CimInstance Win32_OperatingSystem;@{os=$o.Caption;build=$o.BuildNumber;gpu=@(Get-CimInstance Win32_VideoController|% Name);model=(Get-CimInstance Win32_ComputerSystem|%{$_.Manufacturer+' '+$_.Model});battery=(Get-CimInstance Win32_Battery|% EstimatedChargeRemaining)}|ConvertTo-Json -Compress");
    return [x.os + ai('（', ' (') + x.build + ai('）', ')'), ai('电脑：', 'Computer: ') + x.model, ai('处理器：', 'CPU: ') + os.cpus()[0]?.model.trim() + ' × ' + os.cpus().length, ai('显卡：', 'GPU: ') + [].concat(x.gpu || []).join(ai('；', '; ')),
      ai('内存：共 ', 'Memory: ') + size(os.totalmem()) + ai('，可用 ', ', available ') + size(os.freemem()), ai('开机时长：', 'Uptime: ') + (os.uptime() / 3600).toFixed(1) + ai(' 小时', ' hours'), x.battery != null && ai('电量：', 'Battery: ') + x.battery + '%',
      ai('磁盘：', 'Disk: '), ...(await disks()).map(d => '  ' + d.drive + ai(' 共 ', ' total ') + size(d.total) + ai('，可用 ', ', available ') + size(d.free))].filter(Boolean).join('\n');
  }
  if (action === 'disks') return (await disks()).map(d => d.drive + ai('  共 ', '  total ') + size(d.total) + ai('，可用 ', ', available ') + size(d.free) + ai('，已用 ', ', used ') + Math.round(100 - d.free / d.total * 100) + '%').join('\n');
  if (action === 'tools') return (await Promise.all(TOOLS.map(async t => { const f = t === 'python' ? python() : which(t); return f && t + '  ' + await version(f, t === 'java' ? ['-version'] : t === 'go' || t === 'kubectl' ? ['version'] : undefined) + '  ' + f; }))).filter(Boolean).join('\n');
  if (action === 'processes') {
    const rows = (await ps("$c=@{};Get-CimInstance Win32_Process|%{$c[[int]$_.ProcessId]=$_.CommandLine};Get-Process|%{[pscustomobject]@{id=$_.Id;n=$_.ProcessName;m=$_.WorkingSet64;t=$_.MainWindowTitle;c=[math]::Round($_.CPU,1);l=$c[$_.Id]}}|ConvertTo-Json -Compress")).filter(r => like(r.n + ' ' + r.id + ' ' + r.t + ' ' + r.l));
    return ai('共 ', 'Total: ') + rows.length + ai(' 个，按内存排序：\n', ' sorted by memory usage:\n') + rows.sort((a, b) => b.m - a.m).slice(0, limit).map(r => r.id + '  ' + r.n + '  ' + human(r.m) + (r.c ? '  CPU ' + r.c + ai(' 秒', ' s') : '') + (r.t ? '  “' + r.t + '”' : '') + (query && r.l ? '\n    ' + r.l.slice(0, 300) : '')).join('\n');
  }
  if (action === 'ports') {
    const rows = (await ps("$n=@{};Get-Process|%{$n[[int]$_.Id]=$_.ProcessName};Get-NetTCPConnection -State Listen|%{[pscustomobject]@{a=$_.LocalAddress;p=$_.LocalPort;i=$_.OwningProcess;n=$n[[int]$_.OwningProcess]}}|ConvertTo-Json -Compress")).filter(r => !query || String(r.p) === query || like(r.n));
    const by = new Map();
    for (const r of rows) { const k = r.p + '/' + r.i; by.set(k, { ...r, a: [...(by.get(k)?.a ?? []), r.a] }); }
    return [...by.values()].sort((a, b) => a.p - b.p).slice(0, limit * 3).map(r => r.p + '  ' + r.n + ai('（进程 ', ' (process ') + r.i + ai('）  ', ')  ') + r.a.join(', ')).join('\n') || ai('没有符合的监听端口。', 'No matching listening ports.');
  }
  if (action === 'tasks') {
    const rows = (await ps("Get-ScheduledTask|?{$_.TaskPath -notlike '\\Microsoft\\*'}|%{[pscustomobject]@{n=$_.TaskPath+$_.TaskName;s=[string]$_.State;x=(@($_.Actions|%{$_.Execute+' '+$_.Arguments}) -join ' ; ')}}|ConvertTo-Json -Compress")).filter(r => like(r.n + r.x));
    return rows.slice(0, limit).map(r => r.n + '  ' + r.s + '  ' + (r.x || '').slice(0, 200)).join('\n') || ai('没有符合的计划任务（不含 Windows 自带的）。', 'No matching scheduled tasks (excluding Windows defaults).');
  }
  const abs = resolve(p);
  if (action === 'file_info') {
    const s = fs.statSync(abs, { throwIfNoEntry: false });
    if (!s) throw new UserError(ai('不存在：', 'Does not exist: ') + label(abs));
    const base = [label(abs), ai('大小 ', 'Size: ') + human(s.size) + ai('（', ' (') + s.size + ai(' 字节）', ' bytes)'), ai('修改于 ', 'Modified: ') + s.mtime.toLocaleString(ai('zh-CN', 'en-US')), ai('创建于 ', 'Created: ') + s.birthtime.toLocaleString(ai('zh-CN', 'en-US'))];
    if (includeSha256!==false&&s.isFile() && s.size < 300e6) {
      const buf = fs.readFileSync(abs), doc = s.size < 20e6 && decode(buf);
      base.push('SHA-256 ' + sha(buf), doc ? ai('文本，编码 ', 'Text, encoding ') + doc.enc + ai('，', ', ') + doc.text.split('\n').length + ai(' 行，', ' lines, ') + (/\r\n/.test(doc.text) ? 'CRLF' : 'LF') + ai(' 换行', ' line endings') : ai('二进制', 'Binary'));
    }
    return base.join('\n');
  }
  // folder_size
  if (!fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()) throw new UserError(ai('不是文件夹：', 'Not a directory: ') + label(abs));
  const until = Date.now() + 25_000, top = [], kids = new Map();
  let files = 0, bytes = 0, partial = false;
  const stack = [[abs, '']];
  while (stack.length) {
    if (Date.now() > until) { partial = true; break; }
    const [dir, kid] = stack.pop();
    let items = [];
    try { items = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
    await Promise.all(items.map(async it => {
      const f = path.join(dir, it.name), k = kid || it.name;
      if (blocked(f)) return;
      if (it.isDirectory()) stack.push([f, k]);
      else if (it.isFile()) try {
        const n = (await fs.promises.stat(f)).size;
        files++; bytes += n;
        kids.set(k, (kids.get(k) || 0) + n);
        if (top.length < 15 || n > top.at(-1)[1]) { top.push([f, n]); top.sort((a, b) => b[1] - a[1]); top.length = Math.min(top.length, 15); }
      } catch {}
    }));
  }
  return label(abs) + ai('：', ': ') + size(bytes) + ai('，', ', ') + files + ai(' 个文件', ' files scanned') + (partial ? ai('（时间到，只统计了一部分）', ' (partial count due to timeout)') : '') + ai('\n\n占用最多的项目：\n', '\n\nLargest items:\n') + [...kids].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([n, b]) => '  ' + size(b) + '  ' + n).join('\n') +
    ai('\n\n最大的文件：\n', '\n\nLargest files:\n') + top.map(([f, n]) => '  ' + size(n) + '  ' + (blocked(f) ? ai('（受保护）', '(protected)') : path.relative(abs, f).replaceAll('\\', '/'))).join('\n');
}

// ---------- outline ----------
const WORDS = /^(?:if|for|while|switch|catch|return|else|do|try|with|function|new|throw|await|using|lock|foreach|elseif)$/;
const RULES = {
  js: [/^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|enum|namespace|type)\s+[\w$]+/, /^(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function|\([^)]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>)/, /^\s+(?:(?:static|async|get|set|public|private|protected|readonly|override)\s+)*[*#]?([\w$]+)\s*\([^;]*\)\s*(?::[^{;]+)?\{\s*$/, /^\s*(?:describe|test|it)\(\s*['"`]/],
  py: [/^\s*(?:async\s+)?(?:def|class)\s+\w+/, /^[A-Z][A-Z0-9_]+\s*=/],
  ps: [/^\s*(?:function|filter|class)\s+[\w:-]+/i], sh: [/^\s*(?:function\s+[\w-]+|[\w-]+\s*\(\)\s*\{)/],
  go: [/^(?:func|type)\s/], rs: [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|impl|mod|macro_rules!)\b/],
  rb: [/^\s*(?:def|class|module)\s/], sql: [/^\s*create\s+(?:or\s+replace\s+)?\w+/i], css: [/^\s*[.#@:\w[*][^{};]*\{/],
  html: [/<h[1-6]\b[^>]*>|<(?:section|main|header|footer|nav|form|template|script|style)\b|\bid="/i], ini: [/^\s*\[[^\]]+\]/], yml: [/^[\w"'-][^#:]*:/],
  c: [/^\s*(?:(?:public|private|protected|internal|static|final|abstract|sealed|partial|virtual|override|async|inline|extern|const|unsigned|open|data|suspend)\s+)*(?:class|struct|interface|enum|record|union|namespace|object|trait|fun|func|protocol|extension)\s+[\w:<>]+/, /^\s*(?:[\w<>[\],.*&:?~]+\s+)+[*&]?([\w:~]+)\s*\([^;]*\)\s*(?:const|override|noexcept|throws\s+[\w, .]+)?\s*\{?\s*$/]
};
const LANG = { '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.ts': 'js', '.tsx': 'js', '.jsx': 'js', '.vue': 'js', '.svelte': 'js', '.py': 'py', '.pyw': 'py', '.ps1': 'ps', '.psm1': 'ps', '.sh': 'sh', '.bash': 'sh', '.go': 'go', '.rs': 'rs', '.rb': 'rb', '.sql': 'sql', '.css': 'css', '.scss': 'css', '.less': 'css', '.html': 'html', '.htm': 'html', '.xml': 'html', '.ini': 'ini', '.toml': 'ini', '.cfg': 'ini', '.yml': 'yml', '.yaml': 'yml',
  '.java': 'c', '.cs': 'c', '.c': 'c', '.h': 'c', '.cpp': 'c', '.cc': 'c', '.hpp': 'c', '.kt': 'c', '.swift': 'c', '.php': 'c', '.scala': 'c', '.dart': 'c' };
function lines(abs) {
  const doc = fs.statSync(abs).size < 5e6 && decode(fs.readFileSync(abs));
  if (!doc) return null;
  const ext = path.extname(abs).toLowerCase(), rows = doc.text.split(/\r\n|\n|\r/), out = [];
  if (ext === '.json') {
    try {
      const j = JSON.parse(doc.text), show = v => Array.isArray(v) ? '[' + v.length + ai(' 项]', ' items]') : v && typeof v === 'object' ? '{' + Object.keys(v).slice(0, 12).map(fileMask).join(', ') + '}' : typeof v;
      return { rows: rows.length, out: Object.entries(j).slice(0, 80).map(([k, v]) => fileMask(k) + ': ' + show(v)) };
    } catch { return { rows: rows.length, out: [ai('（不是有效的 JSON）', ' (invalid JSON)')] }; }
  }
  const safeRows = fileMask(doc.text).split(/\r\n|\n|\r/);
  let fence = false;
  for (const [i, raw] of rows.entries()) {
    if (raw.length > 2000) continue;
    if (['.md', '.markdown', '.mdx'].includes(ext)) {
      if (/^\s*(?:```|~~~)/.test(raw)) fence = !fence; else if (!fence && /^#{1,6}\s/.test(raw)) out.push(i + 1 + '\t' + (safeRows[i] || ''));
      continue;
    }
    for (const re of RULES[LANG[ext]] || []) {
      const m = re.exec(raw);
      if (m && !(m[1] && WORDS.test(m[1]))) {
        out.push(i + 1 + '\t' + (safeRows[i] || '').trimEnd().slice(0, 160).replace(/[\ud800-\udbff]$/, ''));
        break;
      }
    }
  }
  return { rows: rows.length, out };
}
export function outline({ paths }) {
  const files = [];
  for (const p of paths) {
    const abs = resolve(p), s = fs.statSync(abs, { throwIfNoEntry: false });
    if (!s) throw new UserError(ai('不存在：', 'Does not exist: ') + label(abs));
    if (s.isFile()) files.push(abs);
    else { // A folder means its source files, nearest first.
      const dirs = [abs];
      for (let i = 0; i < dirs.length && i < 500 && files.length < 40; i++) {
        let items = [];
        try { items = fs.readdirSync(dirs[i], { withFileTypes: true }); } catch {}
        for (const it of items) {
          const f = path.join(dirs[i], it.name);
          if (it.isDirectory() && !SKIP.has(it.name.toLowerCase()) && !it.name.startsWith('.') && !blocked(f)) dirs.push(f);
          else if (it.isFile() && LANG[path.extname(it.name).toLowerCase()] && !blocked(f) && files.length < 40) files.push(f);
        }
      }
    }
  }
  const share = Math.max(8, Math.floor(700 / Math.max(1, files.length)));
  return files.slice(0, 40).map(f => {
    const r = lines(resolveLocal(f));
    return '=== ' + label(f) + (r ? ai('（', ' (') + r.rows + ai(' 行）\n', ' lines)\n') + (r.out.slice(0, share).join('\n') || ai('（没有识别到结构）', '(no structure detected)')) + (r.out.length > share ? ai('\n… 还有 ', '\n… remaining: ') + (r.out.length - share) + ai(' 项', ' items') : '') : ai('（二进制或过大）', ' (binary or too large)'));
  }).join('\n\n') || ai('没有可以列大纲的源代码文件。', 'No source files to outline.');
}

// ---------- project checks ----------
/** Pick quick checks for a project when the assistant does not name any. */
export function guessChecks(dir,kind='auto',platform='web-desktop') {
  const has = n => fs.existsSync(path.join(dir, n)), out = [];
  if(kind==='cocos'){
    const configs=new Map([['web-desktop','build-web-desktop.json'],['web-mobile','build-web.json'],
      ['wechatgame','build-wechatgame.json'],['bytedance-mini-game','build-bytedance.json']]);
    if(!configs.has(platform))throw new UserError(ai('不支持该 Cocos 平台。', 'Unsupported Cocos platform.'));
    const names=platform==='wechatgame'?['build-wechat.json','build-wechatgame.json']:[configs.get(platform)];
    const file=[...names.map(n=>'tools/'+n),...names].find(has);
    if(!has('assets')||!has('package.json'))throw new UserError(ai('请选择包含 assets 和 package.json 的 Cocos 项目目录。', 'Choose a Cocos project directory containing assets and package.json.'));
    if(file)resolveLocal(path.join(dir,file),{boundary:dir,noLink:true});
    const options=(file?'configPath=./'+file+';':'')+'platform='+platform;
    // Fixed platform and config names only. Creator 3.8 reports success as 36.
    return [WIN?"CocosCreator.exe --project . --build '"+options+"'; if ($LASTEXITCODE -eq 36) { exit 0 }; if ($LASTEXITCODE) { exit $LASTEXITCODE }; if ($null -eq $LASTEXITCODE) { exit 1 }"
      :"CocosCreator --project . --build '"+options+"'; rc=$?; if [ \"$rc\" -eq 36 ]; then exit 0; fi; exit \"$rc\""];
  }
  if(kind==='node_syntax'){
    // Only simple relative filenames can be interpolated into a shell command.
    return fs.readdirSync(dir,{withFileTypes:true}).filter(e=>e.isFile()&&/^[A-Za-z0-9_.-]+\.[cm]?js$/i.test(e.name)&&!blocked(path.join(dir,e.name)))
      .map(e=>e.name).sort().slice(0,6).map(n=>'node --check ./'+n);
  }
  if(kind==='tsc'||kind==='eslint'){
    const rel='node_modules/.bin/'+kind+(WIN?'.cmd':'');
    if(!has(rel))throw new UserError(ai('没有找到项目内的 ', 'Missing local dependency: ')+kind+ai('，请核对依赖。不会自动下载。', '. Check dependencies. Nothing will be downloaded automatically.'));
    return ['./'+rel+(kind==='tsc'?' --noEmit':' .')];
  }
  if (has('package.json')) {
    let scripts = {};
    try { scripts = JSON.parse(fs.readFileSync(resolveLocal(path.join(dir, 'package.json'), { boundary: dir }), 'utf8')).scripts || {}; } catch {}
    for (const n of ['typecheck', 'type-check', 'lint', 'check', 'test']) if (scripts[n] && !/no test specified/.test(scripts[n]) && out.length < 4) out.push('npm run ' + n);
    if (has('tsconfig.json') && !out.some(s => /type/.test(s)) && has('node_modules/typescript')) out.push('npx --no-install tsc --noEmit');
  }
  if (has('Cargo.toml')) out.push('cargo check');
  if (has('go.mod')) out.push('go vet ./...');
  if (fs.readdirSync(dir).some(n => /\.(?:sln|csproj)$/.test(n))) out.push('dotnet build --nologo -v q');
  if ((has('pyproject.toml') || has('requirements.txt') || has('setup.py')) && python()) out.push((WIN ? 'python' : 'python3') + ' -m compileall -q .', ...(has('tests') ? [(WIN ? 'python' : 'python3') + ' -m pytest -q'] : []));
  return out.slice(0, 6);
}
