// Optional public HTTPS address. Nothing is exposed until the user turns it on.
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import { UserError } from './config.mjs';
import { which, killTree } from './jobs.mjs';

export const tunnel = { kind: 'none', status: 'off', url: '', note: '' };
let child, wanted, timer, delay = 2000, onChange = () => {};
export const onTunnel = f => { onChange = f; };
const set = patch => { Object.assign(tunnel, patch); onChange(tunnel); };

export function checkUrl(text) {
  let u;
  try { u = new URL(text); } catch { throw new UserError('请填写完整网址，例如 https://tool.example.com'); }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || u.search || u.hash || u.pathname !== '/') throw new UserError('需要一个以 https:// 开头、不带端口和路径的网址。');
  return u.origin;
}

export function start(kind, port, customUrl, tunnelName = '') {
  stop();
  if (kind === 'custom') { set({ kind, status: 'on', url: checkUrl(customUrl), note: '' }); return; }
  const name = { cloudflare: 'cloudflared', named: 'cloudflared', tailscale: 'tailscale', ngrok: 'ngrok' }[kind];
  if (!name) throw new UserError('未知的连接方式。');
  const exe = which(name);
  if (!exe) throw new UserError('没有找到 ' + name + '，请先安装。');
  if (kind === 'named' && !/^[\w-]{1,60}$/.test(tunnelName)) throw new UserError('请填写 Cloudflare 隧道的名字。');
  // A fixed address: required for a named tunnel, optional for ngrok.
  const fixed = kind === 'named' || kind === 'ngrok' && customUrl ? checkUrl(customUrl) : '';
  wanted = { kind, port, exe, fixed, name: tunnelName };
  delay = 2000;
  launch();
}
function launch() {
  const { kind, port, exe, fixed, name } = wanted, cf = kind === 'cloudflare' || kind === 'named', target = 'http://127.0.0.1:' + port;
  set({ kind, status: 'starting', url: '', note: '' });
  const args = { cloudflare: ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', target], named: ['tunnel', '--no-autoupdate', '--protocol', 'http2', 'run', '--url', target, name],
    ngrok: ['http', String(port), '--log', 'stdout', ...(fixed ? ['--url', fixed] : [])], tailscale: ['funnel', String(port)] }[kind];
  const me = child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '', found = '', since = 0;
  const read = b => {
    if (me !== child) return;
    log = (log + b).slice(-6000);
    const help = kind === 'tailscale' && /https:\/\/login\.tailscale\.com\/\S+/.exec(log);
    if (help && !found) set({ status: 'action', note: 'Tailscale 需要你先开通 Funnel，打开这个网址同意后会自动继续：' + help[0] });
    found ||= kind === 'named' ? fixed : ({ cloudflare: /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/i, tailscale: /https:\/\/[a-z0-9.-]+\.ts\.net/i, ngrok: /(?<=started tunnel[^\n]*url=)https:\/\/[^\s"]+/i })[kind].exec(log)?.[0] || '';
    // cloudflared prints the address before the connection is ready.
    if (found && tunnel.status !== 'on' && (!cf || /registered tunnel connection/i.test(log))) { since = Date.now(); set({ status: 'on', url: found.toLowerCase(), note: '' }); }
  };
  me.stdout.on('data', read);
  me.stderr.on('data', read);
  me.on('error', e => { log += e.message; });
  me.on('close', () => {
    if (me !== child) return;
    child = undefined;
    if (!wanted) return;
    if (since && Date.now() - since > 60_000) delay = 2000;
    set({ status: 'error', url: '', note: '连接断开，' + Math.round(delay / 1000) + ' 秒后重试。' + (log.trim().split('\n').at(-1) || '').slice(0, 300) });
    timer = setTimeout(launch, delay);
    delay = Math.min(delay * 2, 60_000);
  });
}
export function stop() {
  wanted = undefined;
  clearTimeout(timer);
  const old = child;
  child = undefined;
  killTree(old);
  set({ kind: 'none', status: 'off', url: '', note: '' });
}

// A running tailnet and permission to publish a Funnel are independent.
export function tailscaleReport(status, denied=false) {
  const online=status==='Running';
  const note=online?'Tailscale 私网已连接。'
    :status==='missing'?'未找到 Tailscale 命令，无法确认私网状态。'
    :denied?'已检测到 Tailscale，当前账号无权查询状态。'
    :status==='NeedsLogin'?'已安装 Tailscale，需登录。'
    :status==='Stopped'?'已安装 Tailscale，当前已停止。'
    :'已检测到 Tailscale，无法确认运行状态。';
  return {tailscale:online,tailscaleNote:note};
}

export async function options() {
  const ts=which('tailscale');
  let report=tailscaleReport('missing');
  if(ts) report=await new Promise(resolve=>execFile(ts,['status','--json'],
    {windowsHide:true,timeout:5000,maxBuffer:8e6},(err,out,stderr)=>{
      try { resolve(tailscaleReport(JSON.parse(out).BackendState)); }
      catch {
        resolve(tailscaleReport('unknown',err?.code==='EACCES'||/permission denied|access denied|not permitted/i.test(stderr||'')));
      }
    }));
  else if(process.platform==='linux'&&fs.existsSync('/var/packages/Tailscale'))report=tailscaleReport('unknown');
  return {cloudflare:!!which('cloudflared'),named:!!which('cloudflared'),ngrok:!!which('ngrok'),...report};
}
