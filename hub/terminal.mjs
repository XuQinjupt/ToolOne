import { ai } from './ai-language.mjs';
// Terminals that stay open between calls, so variables and the current folder
// are kept. Each input is sent as one base64 line and answered with a marker.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { scope, MAC, UserError } from './config.mjs';
import { resolve, resolveLocal } from './paths.mjs';
import { PS, cleanEnv, killTree, push, python, run, settle, shellEnv, shellInvocation } from './jobs.mjs';

export const terminals = new Map();
const HOST = {
  powershell: ['.ps1', `\ufeff[Console]::OutputEncoding=$OutputEncoding=New-Object Text.UTF8Encoding $false
$ProgressPreference='SilentlyContinue'
while ($null -ne ($__l=[Console]::In.ReadLine())) {
  $__m,$__b=$__l.Split(' '); $global:LASTEXITCODE=0; $global:__ok=$true; $__c=0
  try { . ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($__b)) + "\`n\`$global:__ok=\`$?")) 2>&1 | Out-Default; if (-not $global:__ok) { $__c=1 } } catch { $_ | Out-Default; $__c=1 }
  if ($LASTEXITCODE) { $__c=$LASTEXITCODE }
  [Console]::Out.WriteLine(); [Console]::Out.WriteLine("$__m $__c")
}`],
  python: ['.py', `import sys,base64,ast,traceback
sys.stderr=sys.stdout
g={'__name__':'__main__'}
for line in iter(sys.stdin.readline,''):
    m,b=line.split(' ',1); c=0
    try:
        t=ast.parse(base64.b64decode(b).decode('utf-8'),'<input>'); last=None
        if t.body and isinstance(t.body[-1],ast.Expr): last=ast.Expression(t.body.pop().value)
        exec(compile(t,'<input>','exec'),g)
        if last is not None:
            r=eval(compile(last,'<input>','eval'),g)
            if r is not None: print(repr(r))
    except BaseException: traceback.print_exc(); c=1
    print('\\n'+m,c,flush=True)
`],
  node: ['.cjs', `const vm=require('vm'),util=require('util');
globalThis.require=require('module').createRequire(process.cwd()+'/x.js');
process.stderr.write=process.stdout.write.bind(process.stdout);
let q=Promise.resolve();
require('readline').createInterface({input:process.stdin}).on('line',l=>{q=q.then(async()=>{
  const [m,b]=l.split(' '),code=Buffer.from(b,'base64').toString();let c=0;
  try{let r;try{r=vm.runInThisContext(code,{filename:'input'});}catch(e){if(e instanceof SyntaxError&&/await/.test(code))r=vm.runInThisContext('(async()=>{'+code+'\\n})()',{filename:'input'});else throw e;}
    r=await r;if(r!==undefined)console.log(typeof r==='string'?r:util.inspect(r,{depth:4,maxArrayLength:200}));}
  catch(e){console.log(e&&e.stack||String(e));c=1;}
  process.stdout.write('\\n'+m+' '+c+'\\n');});});
process.on('uncaughtException',e=>console.log(e.stack));`]
};
const BASH_HOST = `while IFS=' ' read -r __m __b; do eval "$(printf %s "$__b" | /usr/bin/base64 ${MAC ? '-D' : '-d'})" </dev/null 2>&1; printf '\\n%s %s\\n' "$__m" "$?"; done`;

const POSIX_HOST = [
  "while IFS=' ' read -r __toolone_mark __toolone_base64; do",
  '  __toolone_code=$(printf %s "$__toolone_base64" | /usr/bin/base64 ' + (MAC ? '-D' : '-d') + ' && printf _) || {',
  '    printf "\\n%s 125\\n" "$__toolone_mark"; continue;',
  '  }',
  '  __toolone_code=${__toolone_code%_}',
  '  if "$@" -n -c "$__toolone_code" </dev/null 2>&1; then',
  '    eval "$__toolone_code" </dev/null 2>&1',
  '    __toolone_status=$?',
  '  else',
  '    __toolone_status=$?',
  '  fi',
  '  printf "\\n%s %s\\n" "$__toolone_mark" "$__toolone_status"',
  'done'
].join('\n');

export async function open({ shell, cwd }) {
  const dir = resolve(cwd), owner = scope.getStore()?.grant || '';
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new UserError(ai('工作目录不存在。', 'Working directory does not exist.'));
  if (terminals.size >= 8) throw new UserError(ai('打开的终端太多，请先用 close 关掉一些。', 'Too many open terminals. Use close to release some.'));
  let file, args, temp;
  if (['bash', 'sh', 'zsh'].includes(shell)) {
    ({ file, args } = shellInvocation(shell, shell === 'bash' ? BASH_HOST : POSIX_HOST));
    if (shell !== 'bash') args.push('toolone-terminal', file, ...(shell === 'zsh' ? ['-f'] : []));
  } else {
    if (!Object.hasOwn(HOST, shell)) throw new UserError(ai('[SHELL_UNSUPPORTED] 常驻终端不支持所选 Shell。', '[SHELL_UNSUPPORTED] Persistent terminals do not support this shell.'));
    file = { powershell: PS, node: process.execPath, python: python() }[shell];
    if (!file) throw new UserError(ai('没有安装 Python。', 'Python is not installed.'));
    const [ext, code] = HOST[shell];
    temp = path.join(os.tmpdir(), 'toolone-' + crypto.randomUUID() + ext);
    fs.writeFileSync(temp, code, { flag: 'wx', mode: 0o600 });
    args = shell === 'powershell' ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', temp] : [temp];
  }
  const id = 't' + crypto.randomBytes(2).toString('hex');
  const child = spawn(file, args, { cwd: dir, env: shellEnv(cleanEnv()), windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
  const t = { id, shell, cwd: dir, owner, child, temp, job: null, used: Date.now(), rest: '', idle:'', dropped:false };
  terminals.set(id, t);
  child.stdin.on('error', () => {});
  for (const s of [child.stdout, child.stderr]) {
    const d = new StringDecoder('utf8');
    s.on('data', b => take(t, d.write(b)));
    s.once('end', () => take(t, d.end()));
  }
  const end = code => {
    if (!terminals.delete(id)) return;
    if (temp) fs.rm(temp, { force: true }, () => {});
    if (t.job) { push(t.job, t.rest + ai('\n（终端已关闭）', '\n(Terminal closed)')); settle(t.job, t.job.timedOut ? 'timeout' : t.job.stopped ? 'stopped' : 'done', Number.isInteger(code) ? code : -1); }
  };
  child.once('close', end);
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.on('error', error => {
      end(-1);
      reject(new UserError(error.code === 'ENOENT' ? ai('[SHELL_UNAVAILABLE] 指定终端已不可用。', '[SHELL_UNAVAILABLE] Selected terminal is unavailable.') : ai('无法启动指定终端。', 'Failed to start the selected terminal.')));
    });
  });
  return t;
}
function bufferIdle(t,text){
  if(!text)return;
  if(t.idle.length+text.length>32000)t.dropped=true;
  t.idle=(t.idle+text).slice(-32000);
}
export function idleOutput(t){
  const out=(t.dropped?ai('（早期后台输出已截断）\n', '(Earlier background output truncated)\n'):'')+t.idle;
  t.idle='';t.dropped=false;
  return out;
}
function take(t, text) {
  if (!t.job) return bufferIdle(t,text);
  t.rest += text;
  const m = new RegExp('\\r?\\n' + t.mark + ' (-?\\d+)\\r?\\n').exec(t.rest);
  if (m) {
    const job = t.job;
    bufferIdle(t,t.rest.slice(m.index+m[0].length));
    push(job, t.rest.slice(0, m.index));
    Object.assign(t, { rest: '', job: null, used: Date.now() });
    settle(job, 'done', Number(m[1]));
  } else if (t.rest.length > 100) { // Keep enough back to recognise a split marker.
    push(t.job, t.rest.slice(0, -60));
    t.rest = t.rest.slice(-60);
  }
}
export function get(id) {
  const t = terminals.get(id), owner = scope.getStore()?.grant || '';
  if (!t || t.owner !== owner) throw new UserError(ai('没有这个终端：', 'Unknown terminal: ') + id + ai('。用 open 新开一个。', '. Use open to create one.'));
  return t;
}
export function send(who, { id, input, timeout }) {
  const t = get(id);
  if (t.job) throw new UserError(ai('上一条还没结束（任务 ', 'Previous command is still running (job ') + t.job.id + ai('），用 process 继续等或停止。停止会关闭这个终端。', '). Wait or stop with process. Stopping closes this terminal.'));
  if (resolveLocal(t.cwd) !== t.cwd) throw new UserError(ai('终端目录已变化，请重新打开。', 'Terminal directory changed. Reopen the terminal.'));
  return run(who, { command: input, shell: '终端 ' + id + ' ' + t.shell, cwd: t.cwd, cwdResolved: true, timeout, launch: job => {
    if (t.job || !terminals.has(id)) throw new UserError(ai('终端正忙或已关闭。', 'Terminal busy or closed.'));
    Object.assign(t, { job, lastJob:job.id, mark: '__T' + crypto.randomBytes(6).toString('hex') + '__', rest: '', used: Date.now() });
    job.child = t.child;
    t.child.stdin.write(t.mark + ' ' + Buffer.from(input).toString('base64') + '\n');
  } });
}
export function close(id) { killTree(get(id).child); }
export function closeAll(owner) {
  for (const t of terminals.values()) if (owner === undefined || t.owner === owner) {
    killTree(t.child);
    if (t.temp) try { fs.rmSync(t.temp, { force: true }); } catch {}
  }
}
setInterval(() => { for (const t of terminals.values()) if (!t.job && Date.now() - t.used > 2 * 3600_000) killTree(t.child); }, 60_000).unref();
