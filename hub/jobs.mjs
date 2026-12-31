import { AsyncLocalStorage } from 'node:async_hooks';
import { ai, currentLanguage } from './ai-language.mjs';
// Commands run as jobs: a call waits briefly and, if the command is still
// running or waiting for approval, returns a job id to continue with.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { config, scope, WIN, MAC, SERVER, DEFAULT_SHELL, UserError, DATA, writeAtomic, sha } from './config.mjs';
import { resolve, resolveLocal, label } from './paths.mjs';
import { risks } from './risk.mjs';
import { appendOutput, outputView, pageOutput, splitPages, safeStart, snapshotOutput, restoreChannels } from './job-output.mjs';
import { observeJob, boundedProbe } from './descendants.mjs';

// Absolute paths: Windows would otherwise look in the current folder first.
export const SYS = WIN ? path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32') : '';
export const PS = WIN ? path.join(SYS, 'WindowsPowerShell\\v1.0\\powershell.exe') : 'pwsh';
const APPROVAL_MS = 5 * 60_000;
export const jobs = new Map(), approvals = new Map(), questions = new Map();
// Records are snapshots, never process handles. No command, cwd, input, env,
// approval, attachment or interactive transcript is serialized.
const HISTORY = path.join(DATA, 'jobs'), HISTORY_MS = 7 * 86400_000, TAIL = 128_000;
const archiveKey = (owner, who) => sha(JSON.stringify(owner ? ['grant', owner] : ['stdio', who]));
const historyName = /^([a-f0-9]{64})-(j[a-f0-9]{16})\.json$/;
const terminalStates = new Set(['done','timeout','stopped','expired','denied','interrupted']);
const descendantStates = new Set(['detected', 'suspected', 'noneObserved', 'unknown', 'notApplicable']);

function savedEvidence(value) {
  if (!value || !descendantStates.has(value.status) || typeof value.checkedAt !== 'string' ||
    !Number.isFinite(Date.parse(value.checkedAt))) return;
  return { status: value.status, checkedAt: value.checkedAt,
    ...(typeof value.managed === 'boolean' && { managed: value.managed }),
    ...(Number.isSafeInteger(value.count) && value.count >= 0 && { count: value.count }) };
}

function historyFiles(key, prune = false) {
  if (!fs.existsSync(HISTORY)) return [];
  const entries = [], cutoff = Date.now() - HISTORY_MS;
  for (const name of fs.readdirSync(HISTORY)) {
    const match = historyName.exec(name);
    if (!match || (!prune && match[1] !== key)) continue;
    const file = path.join(HISTORY, name);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st?.isFile()) continue;
    if (st.mtimeMs < cutoff) {
      if (prune) try { fs.unlinkSync(file); } catch {}
    } else if (match[1] === key && st.size <= 850000) entries.push({ file, id: match[2], time: st.mtimeMs });
  }
  entries.sort((a,b) => b.time - a.time);
  if (prune) for (const entry of entries.slice(40)) {
    if (!jobs.has(entry.id) || jobs.get(entry.id).ended) try { fs.unlinkSync(entry.file); } catch {}
  }
  return entries.slice(0, 40);
}
function snapshot(j) {
  if (!j.archive) return;
  try {
    const record = { version: 1, id: j.id, pid: process.pid, created: j.created, started: j.started,
      ended: j.ended, status: j.status, code: j.code ?? null, savedOutput: j.saveOutput, ...snapshotOutput(j),
      descendants: savedEvidence(j.descendants), outputIncomplete: j.outputIncomplete || undefined };
    writeAtomic(path.join(HISTORY, j.archive + '-' + j.id + '.json'), JSON.stringify(record));
    j.persisted = true;
    if (j.ended) historyFiles(j.archive, true);
  } catch {
    j.persisted = false;
    console.error('[toolone] 无法保存任务记录 ' + j.id);
  }
}
function ownerAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}
export function visibleJobs(who, id) {
  const owner = scope.getStore()?.grant || '', key = archiveKey(owner, who);
  const list = [...jobs.values()].filter(j => j.owner === owner && (owner || j.who === who) && (!j.plugin || j.plugin.valid()));
  if (id && list.some(j => j.id === id)) return list;
  let files;
  try { files = historyFiles(key); } catch { return list; }
  for (const entry of files) {
    if ((id && entry.id !== id) || jobs.has(entry.id)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(entry.file, 'utf8'));
      if (j.version !== 1 || j.id !== entry.id || typeof j.out !== 'string' || j.out.length > TAIL ||
          !Number.isSafeInteger(j.total) || j.total < j.out.length || !Number.isSafeInteger(j.created) ||
          !(j.code === null || Number.isInteger(j.code))) continue;
      let status = j.status;
      if (status === 'running' || status === 'waiting') {
        if (ownerAlive(j.pid)) continue; // another live ToolOne process owns this job
        status = 'interrupted';
      }
      if (!terminalStates.has(status)) continue;
      list.push({ id: j.id, status, code: j.code, created: j.created, started: j.started,
        ended: j.ended || entry.time, command: ai('历史记录', 'History'), out: j.out, seen: 0,
        dropped: j.total - j.out.length, archived: true, persisted: true, saveOutput: !!j.savedOutput,
        descendants: savedEvidence(j.descendants), outputIncomplete: j.outputIncomplete === true,
        ...restoreChannels(j) });
    } catch { /* Ignore damaged or concurrently pruned snapshots. */ }
  }
  return list;
}

const allowed = new Set();
export function resetApprovals() { allowed.clear(); }

export function which(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) for (const ext of WIN ? ['.exe', '.cmd'] : ['']) {
    const f = path.join(dir, name + ext);
    if (!path.isAbsolute(dir)) continue;
    if (!WIN) { try { fs.accessSync(f, fs.constants.X_OK); if (!fs.statSync(f).isFile()) continue; } catch { continue; } }
    if (fs.existsSync(f) && !(/\\windowsapps\\python/i.test(f) && !storePython(dir))) return f;
  }
  if (name==='tailscale' && process.platform==='linux') {
    for(const cli of ['/var/packages/Tailscale/target/bin/tailscale','/usr/local/bin/tailscale','/usr/bin/tailscale']){
      try{fs.accessSync(cli,fs.constants.X_OK);if(fs.statSync(cli).isFile())return cli}catch{}
    }
  }
  if (MAC && name === 'tailscale' && fs.existsSync('/Applications/Tailscale.app/Contents/MacOS/Tailscale')) return '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
  return '';
}
// Without a real Python, the "python" that ships with Windows only opens the Store.
const storePython = dir => { try { return fs.readdirSync(dir).some(n => n.startsWith('PythonSoftwareFoundation.')); } catch { return false; } };
export const python = () => !WIN ? which('python3') || which('python') : which('python') || which('py') || which('python3');
export const BASH = WIN ? [process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git\\bin\\bash.exe')].find(f => f && fs.existsSync(f)) : ['/bin/bash','/usr/bin/bash'].find(f=>{try{fs.accessSync(f,fs.constants.X_OK);return fs.statSync(f).isFile()}catch{return false}});

export function fixedUnixShell(shell) {
  if (WIN || (shell !== 'sh' && shell !== 'zsh')) return undefined;
  for (const dir of ['/bin', '/usr/bin']) {
    const file = path.join(dir, shell);
    try {
      if (!fs.statSync(file).isFile()) continue;
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch {}
  }
}
export const unixShells = () => ['sh', 'zsh'].filter(fixedUnixShell);
export function shellInvocation(shell, command) {
  const file = shell === 'bash' ? BASH : fixedUnixShell(shell);
  if (!file) throw new UserError(ai('[SHELL_UNAVAILABLE] 找不到所选 Shell，可用选项：', '[SHELL_UNAVAILABLE] Selected shell not found. Available: ') + ['bash', ...unixShells()].join(ai('、', ', ')) + ai('。', '.'));
  return { file, args: shell === 'zsh' ? ['-f', '-c', command] : ['-c', command] };
}
export function shellEnv(env) {
  const clean = { ...env };
  for (const key of Object.keys(clean)) if (/^(BASH_ENV|ENV|ZDOTDIR)$/i.test(key)) delete clean[key];
  return clean;
}

export function killTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return;
  if (WIN) {
    const r = spawnSync(path.join(SYS, 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 8000, stdio: 'ignore' });
    if (r.status !== 0) { child.kill(); console.error('[toolone] 无法确认已停止所有子进程。'); }
  }
  else try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
}

// Keep credentials that happen to be in this process out of AI-written commands.
export function cleanEnv(keep) {
  const env = { ...process.env };
  if (keep) for (const k of Object.keys(env)) { if (/^TOOLONE_/.test(k)) delete env[k]; }
  else for (const k of Object.keys(env)) if (/(?:api_?key|token|secret|passw(?:or)?d|credential)/i.test(k) || /^TOOLONE_/.test(k)) delete env[k];
  return { ...env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat' };
}

// Windows treats Path and PATH as the same variable.
function withEnv(base, extra = {}) {
  for (const k of Object.keys(base)) if (Object.keys(extra).some(x => x.toLowerCase() === k.toLowerCase())) delete base[k];
  return { ...base, ...extra };
}

// The browser panel handles pending approvals and questions.
let notify = () => {};
export function onAttention(handler) { notify = handler; }

function ask(job, reasons) {
  return new Promise(done => {
    const id = crypto.randomUUID();
    let timer;
    const finish = answer => {
      if (!approvals.delete(id)) return;
      clearTimeout(timer);
      done(answer);
    };
    approvals.set(id, { id, remember: !job.plugin && config().mode === 'auto', job: job.id, who: job.who, command: job.shown, shell: job.shell, cwd: job.cwd, reasons, time: Date.now(), finish });
    timer = setTimeout(() => finish('timeout'), APPROVAL_MS);
    notify();
  });
}
// A file operation does not become a background command. Never apply an
// approval after its originating request has been cancelled or timed out.
export function confirmFiles(who,summary,until,signal){
  if(SERVER&&process.argv.includes('--stdio'))throw new UserError(ai('文件操作需要审批。请使用可在面板确认的 HTTP 连接。', 'File changes require approval. Connect via HTTP for panel approval.'));
  const ms=Math.min(45000,until-Date.now()-500);
  if(ms<1||signal?.aborted||approvals.size>=40)throw new UserError(ai('当前无法等待文件审批，未操作。', 'Cannot wait for file approval right now. No action taken.'));
  return new Promise((resolve,reject)=>{
    const id=crypto.randomUUID();
    const cancel=()=>finish('cancel');
    const finish=AsyncLocalStorage.bind(answer=>{
      if(!approvals.delete(id))return;
      clearTimeout(timer);signal?.removeEventListener('abort',cancel);
      if(answer==='once'&&!signal?.aborted&&Date.now()<until)resolve();
      else reject(new UserError(ai('文件操作未获本次批准，未执行。', 'File operation was not approved. Nothing executed.')));
    });
    const timer=setTimeout(()=>finish('timeout'),ms);
    approvals.set(id,{id,remember:false,who,shell:'文件修改',cwd:'仅本次',command:summary,
      reasons:['请核对操作及路径。'+Math.ceil(ms/1000)+' 秒内未确认将取消。'],time:Date.now(),finish});
    signal?.addEventListener('abort',cancel,{once:true});
    notify();
  });
}
export function answer(id, choice) {
  const a = approvals.get(id);
  if (!a || !['once', 'always', 'no'].includes(choice)) throw new UserError('这条确认已经结束。');
  a.finish(choice);
}

function start(job) {
  if (job.launch) {
    Object.assign(job, { status: 'running', started: Date.now() });
    const timer = setTimeout(() => { job.timedOut = true; stop(job); }, job.timeout * 1000);
    timer.unref();
    job.done.then(() => clearTimeout(timer));
    return job.launch(job);
  }
  let file, args, temp;
  if (WIN && job.interactive && job.shell === 'powershell' && /^\s*node(?:\.exe)?\s+-i\s*$/i.test(job.command)) {
    // PowerShell can close a piped Node REPL's input on newer releases.
    file = process.execPath;
    args = ['-i'];
  } else if (job.exec) {
    ({ file, args } = job.exec);
    if (/\.(?:cmd|bat)$/i.test(file)) { // Only fixed options get here; free text goes through stdin.
      args = ['/d', '/s', '/c', '"' + [file, ...args].map(a => '"' + a + '"').join(' ') + '"'];
      file = path.join(SYS, 'cmd.exe');
    }
  }
  else if (job.shell === 'python' || job.shell === 'node') {
    const js = job.shell === 'node', esm = js && (job.esm ?? (/^\s*(?:import\s*[\w*{'"]|export\s|await\s)/m.test(job.command) && !/\brequire\(/.test(job.command)));
    temp = job.temp = path.join(os.tmpdir(), 'toolone-' + crypto.randomUUID() + (js ? esm ? '.mjs' : '.cjs' : '.py'));
    fs.writeFileSync(temp, job.command, { flag: 'wx', mode: 0o600 });
    // Let the script find modules that belong to the working folder.
    const add = (k, dir) => { job.env = { ...job.env, [k]: [dir, job.env?.[k] ?? process.env[k]].filter(Boolean).join(path.delimiter) }; };
    if (js) add('NODE_PATH', path.join(job.cwd, 'node_modules')); else add('PYTHONPATH', job.cwd);
    file = js ? process.execPath : python(); args = [temp,...job.args];
  }
  else if (['bash', 'sh', 'zsh'].includes(job.shell)) ({ file, args } = shellInvocation(job.shell, job.command));
  else if (job.shell === 'cmd') {
    // cmd fixes its output encoding at startup, so a second one is started after
    // switching to UTF-8. Delayed expansion passes the text on without parsing it.
    file = path.join(SYS, 'cmd.exe');
    args = ['/d', '/v:on', '/s', '/c', '"chcp 65001>nul & cmd /d /v:off /s /c "!TOOLONE_CMD!""'];
    job.env = { ...job.env, TOOLONE_CMD: job.command };
  }
  else if (job.shell === 'powershell' || job.shell === 'pwsh') {
    // A script file keeps error text readable (no CLIXML) and avoids quoting problems.
    // "program | select -First n" stops the program early, which PowerShell reports as -1.
    const early = /\|\s*select(?:-object)?\b[^|;\n]*\s-f/i.test(job.command);
    temp = job.temp = path.join(os.tmpdir(), 'toolone-' + crypto.randomUUID() + '.ps1');
    fs.writeFileSync(temp, '\ufeff[Console]::OutputEncoding=[Console]::InputEncoding=$OutputEncoding=New-Object Text.UTF8Encoding $false;' +
      "$ProgressPreference='SilentlyContinue';$global:LASTEXITCODE=0\r\n" + job.command +
      '\r\n$__ok=$?;' + (early ? 'if($LASTEXITCODE -eq -1){exit 0};' : '') + 'if($LASTEXITCODE){exit $LASTEXITCODE};if(-not $__ok){exit 1}\r\n', { flag: 'wx', mode: 0o600 });
    file = job.shell === 'pwsh' ? which('pwsh') : PS; args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', temp];
    if (WIN && job.stdin) {
      // PowerShell picks its input encoding before the script runs, so set UTF-8 first.
      args = ['/d', '/s', '/c', '"chcp 65001>nul & ' + [file, ...args].map(a => '"' + a + '"').join(' ') + '"'];
      file = path.join(SYS, 'cmd.exe');
    }
  }
  else throw new UserError(ai('[SHELL_UNSUPPORTED] 不支持所选 Shell。', '[SHELL_UNSUPPORTED] Unsupported shell.'));
  job.status = 'running';
  job.started = Date.now();
  if (job.persisted) snapshot(job);
  let env = withEnv(cleanEnv(job.exec?.keepEnv), job.env);
  if (['sh', 'zsh'].includes(job.shell)) env = shellEnv(env);
  const child = job.child = spawn(file, args, { cwd: job.cwd, env, windowsVerbatimArguments: path.basename(file) === 'cmd.exe', windowsHide: true, detached: !WIN, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});
  if (!job.interactive) child.stdin.end(job.stdin ?? '');
  const decoders = [];
  for (const [channel, stream] of [['stdout', child.stdout], ['stderr', child.stderr]]) {
    const d = new StringDecoder('utf8');
    let drained = false;
    const take = bytes => push(job, d.write(bytes), channel);
    const drain = () => { if (!drained) { drained = true; push(job, d.end(), channel); } };
    stream.on('data', take);
    stream.once('end', drain);
    decoders.push({ stream, take, drain, incomplete: () => !drained });
  }
  const observer = observeJob(child, job.started);
  const timer = setTimeout(() => { job.timedOut = true; killTree(child); }, job.timeout * 1000);
  let settling = false, pipeTimer, probe;
  const pipesOpen = () => decoders.some(d => d.incomplete());
  const end = async (code, note, incomplete = false) => {
    if (settling || job.ended || job.status !== 'running') return;
    settling = true;
    clearTimeout(timer);
    clearTimeout(pipeTimer);
    job.outputIncomplete = incomplete && pipesOpen();
    for (const { stream, take, drain } of decoders) {
      stream.off('data', take);
      drain();
      if (incomplete) stream.destroy();
    }
    if (temp) fs.rm(temp, { force: true }, () => {});
    if (note) push(job, note);
    try {
      job.descendants = probe ? await probe : { status: 'unknown', checkedAt: new Date().toISOString(), reason: 'launchFailed' };
    } finally { observer.dispose(); }
    settle(job, job.timedOut ? 'timeout' : job.stopped ? 'stopped' : 'done', code);
  };
  child.once('error', e => void end(-1, ['sh', 'zsh'].includes(job.shell) && e.code === 'ENOENT'
    ? ai('[SHELL_UNAVAILABLE] 选定的 Shell 已不可用。', '[SHELL_UNAVAILABLE] Selected shell is no longer available.') : ai('无法启动：', 'Failed to start: ') + e.message, true));
  child.once('close', code => void end(code));
  // A background grandchild can hold the pipes open after the shell exits.
  child.once('exit', code => {
    clearTimeout(timer);
    probe = boundedProbe(observer, Date.now(), pipesOpen);
    pipeTimer = setTimeout(() => void end(code, '', true), 1500);
    pipeTimer.unref();
  });
}
export function push(job, text, channel) {
  if (!text || job.ended) return;
  appendOutput(job, text, channel);
  if (job.archive && job.saveOutput && !job.snapshotTimer) {
    job.snapshotTimer = setTimeout(() => { job.snapshotTimer = null; snapshot(job); }, 1500);
    job.snapshotTimer.unref();
  }
  for (const w of job.watch) w();
}
export function settle(job, status, code) {
  if (job.ended) return;
  job.descendants ||= { status: job.launch ? 'notApplicable' : 'unknown', checkedAt: new Date().toISOString() };
  Object.assign(job, { status, code: code == null ? null : code | 0, ended: Date.now() });
  clearTimeout(job.snapshotTimer);
  snapshot(job);
  job.finish();
  for (const w of job.watch) w();
  const old = [...jobs.values()].filter(j => j.ended);
  for (const j of old.slice(0, Math.max(0, old.length - 40))) jobs.delete(j.id);
}

/**
 * `exec` starts a program directly, `launch` hands the job to other code, and
 * `free` skips approval for things that only ask the user something.
 */
export function run(who, { command, cwd = '.', cwdResolved = false, shell = DEFAULT_SHELL, timeout = 600, interactive = false, stdin, env, args=[], esm, exec, launch, free, plugin, saveOutput = false }) {
  if (!command.trim() || command.includes('\0')) throw new UserError(ai('命令为空或含有无效字符。', 'Command is empty or contains invalid characters.'));
  if (!WIN && ['powershell', 'cmd'].includes(shell)) throw new UserError(ai('请改用 bash。', 'Use bash instead.'));
  if (shell === 'bash' && !BASH) throw new UserError(WIN ? ai('没有找到 Git Bash，请改用 powershell。', 'Git Bash not found. Use powershell.'):ai('没有找到 Bash，请安装 Bash 或选择可用的 sh。', 'Bash not found. Install Bash or select an available sh.'));
  if (!exec && !launch && !['powershell', 'cmd', 'pwsh', 'bash', 'sh', 'zsh', 'python', 'node'].includes(shell))
    throw new UserError(ai('[SHELL_UNSUPPORTED] 不支持所选 Shell。', '[SHELL_UNSUPPORTED] Unsupported shell.'));
  if (shell === 'sh' || shell === 'zsh') shellInvocation(shell, '');
  if (shell === 'pwsh' && !which('pwsh')) throw new UserError(ai('没有安装 PowerShell 7。', 'PowerShell 7 is not installed.'));
  if (shell === 'cmd' && /[\r\n]/.test(command)) throw new UserError(ai('cmd 一次只能运行一行，可以用 & 连接。', 'cmd accepts one line at a time. Use & to chain commands.'));
  if (shell === 'python' && !python()) throw new UserError(ai('没有安装 Python。可以改用 shell: "node"。', 'Python is not installed. Try shell: "node".'));
  if(args.length&&!['python','node'].includes(shell)||esm!==undefined&&shell!=='node')throw new UserError(ai('args 只支持 Python 和 Node，esm 只支持 Node。', 'Only Python and Node support args. Only Node supports esm.'));
  if(args.some(v=>typeof v!=='string'||v.includes('\0'))||JSON.stringify(args).length>20000)throw new UserError(ai('脚本参数无效或过长。', 'Invalid or oversized script arguments.'));
  if (interactive && stdin !== undefined) throw new UserError(ai('interactive 和 stdin 不能同时用。', 'interactive and stdin are mutually exclusive.'));
  for (const [k, v] of Object.entries(env || {})) if (!/^[A-Za-z_][\w().-]*$/.test(k) || v.includes('\0')) throw new UserError(ai('环境变量无效：', 'Invalid environment variable: ') + k);
  const resolveCwd = () => cwdResolved ? resolveLocal(cwd) : resolve(cwd);
  const dir = resolveCwd();
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new UserError(ai('工作目录不存在：', 'Working directory does not exist: ') + label(dir));
  if ([...jobs.values()].filter(j => !j.ended).length >= 12) throw new UserError(ai('同时运行的命令太多，请先用 process 结束一些。', 'Too many running commands. End some with process first.'));
  // People approve, and the risk rules check, everything that will be used.
  const extra = (args.length?'\n\n--- 脚本参数 ---\n'+JSON.stringify(args):'')+(esm===undefined?'':'\nNode 模块模式：'+(esm?'ESM':'CommonJS'))+(env && Object.keys(env).length ? '\n\n--- 环境变量 ---\n' + Object.entries(env).map(([k, v]) => k + '=' + v).join('\n') : '') + (stdin ? '\n\n--- 输入内容 ---\n' + stdin : '');
  const owner = scope.getStore()?.grant || '';
  const job = { id: 'j' + crypto.randomBytes(8).toString('hex'), who,
    plugin, archive: free || plugin ? null : archiveKey(owner, who), saveOutput: !!(saveOutput && !interactive && !launch && !exec && stdin === undefined && !env), owner, exec, launch, command, stdin, env, args, esm, shown: command + extra, cwd: dir, shell, timeout, interactive,
    status: 'waiting', out: '', dropped: 0, seen: 0, created: Date.now(), watch: new Set(),
    ...(!launch && { tags: '', totals: { o: 0, e: 0 }, streamSeen: { o: 0, e: 0 } }) };
  job.done = new Promise(r => { job.finish = r; });
  jobs.set(job.id, job);
  const { mode } = config(), why = risks(job.shown), key = JSON.stringify([owner, shell, dir, command, env || {}, stdin ?? '',args,esm]);
  if (mode === 'readonly' && !free) { jobs.delete(job.id); throw new UserError(ai('当前是只读模式，不能运行命令。', 'Commands cannot run in read-only mode.')); }
  if (plugin?.ask) why.unshift('插件要求每次确认');
  if (!free && (plugin?.ask || mode === 'careful' || (why.length && mode !== 'full')) && (plugin || mode === 'careful' || !allowed.has(key))) {
    if (SERVER && process.argv.includes('--stdio')) {
      jobs.delete(job.id);
      throw new UserError(ai('此操作需要审批。无界面环境请连接正在运行的 ToolOne HTTP MCP 服务，在网页面板确认。', 'Approval required. On headless hosts, connect to the running ToolOne HTTP MCP service and approve in the web panel.'));
    }
    ask(job, why).then(a => {
      if (job.status !== 'waiting') return;
      // The user may have switched modes while the question was open.
      const now = config();
      const group = shell === 'git' ? 'git' : exec ? 'agents' : launch && !shell.startsWith('终端 ') ? 'plugins' : 'command';
      if ((a === 'once' || a === 'always') && !now.paused && !now.held && now.mode !== 'readonly' && now.groups[group]) try {
        if (resolveCwd() !== dir || resolveLocal(dir) !== dir) throw new UserError(ai('确认后工作目录已变化。', 'Working directory changed after confirmation.'));
        if (plugin && !plugin.valid()) { settle(job,'denied'); return; }
        if (!plugin && a === 'always' && now.mode === 'auto') allowed.add(key);
        start(job);
      }
      catch (e) { push(job, e.message); settle(job, 'done', -1); }
      else settle(job, a === 'timeout' ? 'expired' : 'denied');
    });
  } else try { start(job); } catch (e) { jobs.delete(job.id); throw e; }
  if (!job.ended) snapshot(job);
  return job;
}

/** Wait for the job to end, or for new output when `output` is set. */
export function wait(job, ms, output = false, signal) {
  if (job.ended || ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(res => {
    let quiet;
    const stop = () => { clearTimeout(t); clearTimeout(quiet); job.watch.delete(look); signal?.removeEventListener('abort', stop); res(); };
    const look = () => {
      if (job.ended) return stop();
      if (output) { clearTimeout(quiet); quiet = setTimeout(stop, 400); } // Let a burst finish.
    };
    const t = setTimeout(stop, ms);
    job.watch.add(look);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

export async function waitSet(list, { mode, ms, signal, authorized, progress }) {
  const fulfilled = () => mode === 'all' ? list.every(j => j.ended) : list.some(j => j.ended);
  if (signal?.aborted || fulfilled() || ms <= 0 || !authorized()) return { satisfied: fulfilled(), timedOut: false };
  const live = list.filter(j => !j.ended && j.watch), started = performance.now();
  let deadline, monitor, update, abort;
  try {
    return await new Promise(resolve => {
      let done = false;
      const finish = timedOut => {
        if (done) return;
        done = true;
        resolve({ satisfied: fulfilled(), timedOut: timedOut && !fulfilled() });
      };
      let last = -1;
      const tick = () => {
        if (done || signal?.aborted) return;
        const elapsed = Math.floor(performance.now() - started);
        if (elapsed > last) { last = elapsed; progress?.(elapsed); }
      };
      update = () => { if (fulfilled() || !authorized()) finish(false); };
      abort = () => finish(false);
      for (const job of live) job.watch.add(update);
      signal?.addEventListener('abort', abort, { once: true });
      deadline = setTimeout(() => finish(true), ms);
      // Permission updates don't necessarily generate job output.
      let nextProgress = 0;
      monitor = setInterval(() => {
        update();
        if (progress && performance.now() >= nextProgress) { tick(); nextProgress = performance.now() + 1000; }
      }, 100);
      if (signal?.aborted) abort();
      else { update(); tick(); nextProgress = performance.now() + 1000; }
    });
  } finally {
    clearTimeout(deadline);
    clearInterval(monitor);
    for (const job of live) job.watch.delete(update);
    signal?.removeEventListener('abort', abort);
  }
}
export function stop(job) {
  if (job.ended) return;
  if (job.status === 'waiting') {
    settle(job, 'stopped');
    for (const a of [...approvals.values()]) if (a.job === job.id) a.finish('no');
  } else {
    job.stopped = true;
    if (job.cancel) job.cancel();
    killTree(job.child);
    if (job.launch && !job.child) settle(job, job.timedOut ? 'timeout' : 'stopped');
  }
}
/** Stop everything one assistant started, for example after it was revoked. */
export function stopOwner(owner) { for (const j of jobs.values()) if (j.owner === owner) stop(j); }
export function stopAll() {
  for(const a of approvals.values())if(!a.job)a.finish('no');
  for (const j of jobs.values()) {
    const running = !j.ended;
    stop(j);
    if (!j.ended) snapshot(j);
    // The program may be about to exit, so do not leave this to the close event.
    if (running && j.temp) try { fs.rmSync(j.temp, { force: true }); } catch {}
  }
}
export function find(id) {
  const j = jobs.get(id);
  if (!j) throw new UserError(ai('没有这个任务：', 'Unknown job: ') + id + ai('。可以用 process 的 list 查看。', '. Use process with action list to view jobs.'));
  return j;
}

const STATE = { interrupted: '原服务已退出，执行结果未知，请核对后再操作', waiting: '等待用户在电脑上确认', running: '运行中', done: '已结束', denied: '用户拒绝了这条命令，没有执行', expired: '等待确认超时，没有执行', stopped: '已停止', timeout: '超时，已终止' };
const EN_STATE = { interrupted: 'Previous server exited. Outcome unknown. Verify before continuing', waiting: 'Waiting for user approval on the computer', running: 'Running', done: 'Finished', denied: 'User denied the command. Nothing executed', expired: 'Approval timed out. Nothing executed', stopped: 'Stopped', timeout: 'Timed out and terminated' };
export const state = j => ai(STATE[j.status], EN_STATE[j.status]) + (j.status === 'done' ? ai('，退出码 ', ', exit code ') + j.code : '');

// from / nextOffset count UTF-16 units in the original stream, including
// whitespace. A summary's tail is a preview, not part of its contiguous prefix.
export function page(job, from, { outputMode = 'combined', offsets, limit = 24000, advance = true, summary: allowSummary = true, message: includeMessage = true } = {}) {
  const view = outputView(job, config().mask);
  const source = view.combined.text;
  const cursor = pageOutput(view.combined, { from, seen: job.seen, limit, summary: allowSummary });
  const { output, nextOffset, summary, total, more, skipped, offset } = cursor;
  if (advance && outputMode !== 'separate') job.seen = summary ? total : nextOffset;
  const streams = outputMode === 'combined' ? undefined : splitPages(job, view, offsets, limit, advance);
  if (!includeMessage) return { cursor, streams };
  let body = output;
  if (summary) {
    const tail = safeStart(source, source.length - 16000);
    body += ai('\n… 省略 ', '\n… omitted ') + (tail - (nextOffset - job.dropped)) + ai(' 字符，继续读请传 from: ', ' characters. Continue with from: ') + nextOffset + ' …\n' + source.slice(tail);
  } else if (more) body += ai('\n… 未完，继续读请传 from: ', '\n… More available. Continue with from: ') + nextOffset;
  if (skipped) body = ai('（跳过 ', '(Skipped ') + skipped + ai(' 个位置，可用内容从 ', ' positions. Available output starts at ') + offset + ai(' 开始）\n', ')\n') + body;
  if (job.archived && !job.saveOutput) body = ai('（历史记录只保存状态，未保存输出）', '(Only status was saved in history. No output available.)');
  const secs = job.started ? ai('，', ', ') + (((job.ended || Date.now()) - job.started) / 1000).toFixed(1) + ai(' 秒', ' s') : '';
  const next = job.status === 'waiting' ? ai('\n请告诉用户去电脑上确认，然后用 process（action: "read", job: "', '\nAsk the user to approve on their computer, then wait with process (action: "read", job: "') + job.id + ai('"）等待结果。不要重复提交。', '"). Do not resubmit.')
    : job.status === 'running' ? ai('\n用 process（action: "read", job: "', '\nContinue waiting with process (action: "read", job: "') + job.id + ai('"）继续等待。', '").') : '';
  const warnings = jobWarnings(job);
  const message = '[' + job.id + '] ' + state(job) + secs + next + '\n' + (body.trimEnd() || (job.status === 'done' ? ai('（没有输出）', '(no output)') : '')) +
    warnings.map(warning => '\n⚠ ' + warning).join('');
  return { message, cursor, streams };
}

export const report = (job, from) => page(job, from).message;

export function jobWarnings(job) {
  const status = job.descendants?.status;
  const when = job.archived ? ai('（历史快照）', '(historical snapshot) ') : '';
  const notes = [];
  if (status === 'detected') notes.push(when + ai('主命令已退出，观察到关联进程仍运行。ToolOne 不再管理这些进程。', 'The main command exited. Related processes are still running outside ToolOne control.'));
  if (status === 'suspected') notes.push(when + ai('主命令退出后输出管道仍未关闭，可能有后台工作。', 'Output pipes remained open after exit. Background work may still be running.'));
  if (status === 'unknown' && job.started && job.ended) notes.push(when + ai('无法判断是否有残留进程。', 'Unable to determine whether any processes remain.'));
  if (job.outputIncomplete) notes.push(when + ai('输出未完全排尽，已保存当前可见部分。', 'Output did not drain completely. Only available output was saved.'));
  return notes;
}

/** Ask the user something. The browser shows the request until the user replies. */
export function question(who, { message, choices = [] }) {
  if (SERVER && process.argv.includes('--stdio')) throw new UserError(ai('无界面环境请连接正在运行的 ToolOne HTTP MCP 服务，在网页面板回答。', 'On headless hosts, connect to the running ToolOne HTTP MCP service and answer in the web panel.'));
  const owner = scope.getStore()?.grant || '';
  if ([...questions.values()].some(q => q.owner === owner)) throw new UserError(ai('上一个问题还没有得到回答，请先等待。', 'Wait for the previous question to be answered first.'));
  return run(who, { command: message, shell: ai('提问', 'Question'), timeout: 1800, free: true, launch: job => {
    const id = crypto.randomUUID();
    const finish = AsyncLocalStorage.bind(reply => {
      if (!questions.delete(id)) return;
      push(job, reply === null ? ai('用户选择了“不处理”。', 'The user declined to answer.') : ai('用户回答：', 'User replied: ') + reply);
      settle(job, 'done', reply === null ? 1 : 0);
    });
    job.cancel = () => { questions.delete(id); };
    if (!choices.length && currentLanguage() === 'en') choices = ['Done'];
    questions.set(id, { id, owner, who, message, choices, defaultAnswer: ai('好了', 'Done'), time: Date.now(), finish });
    notify();
  } });
}
export function reply(id, text) {
  const q = questions.get(id);
  if (!q) throw new UserError('这个问题已经结束。');
  q.finish(text === null ? null : String(text).slice(0, 4000) || q.defaultAnswer);
}
