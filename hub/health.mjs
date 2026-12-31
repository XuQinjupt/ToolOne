// Self check, usage numbers, sign-in start and keeping the computer awake.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DATA, HOME, WIN, MAC, config, UserError } from './config.mjs';
import { BASH, PS, killTree, python, which } from './jobs.mjs';
import { installed } from './agents.mjs';
import { pluginState } from './plugins.mjs';
import { disks, ps, size } from './system.mjs';
import * as net from './tunnel.mjs';

export async function doctor() {
  const c = config(), out = [], add = (name, ok, note) => out.push({ name, ok, note });
  const [major, minor] = process.versions.node.split('.').map(Number);
  add('Node.js', major > 22 || major === 22 && minor >= 12, process.version + '（要求 ≥22.12.0）');
  const t = net.tunnel;
  if (t.url) {
    // An unauthenticated request must reach us from the internet and be refused.
    const code = await fetch(t.url + '/mcp', { method: 'POST', signal: AbortSignal.timeout(10_000) }).then(r => r.status).catch(() => 0);
    add('公网地址', code === 401, code === 401 ? '外网可以访问，未登录会被拒绝' : code ? '返回 ' + code + '，不正常' : '从外网访问不到');
  } else add('公网地址', null, '没有打开，网页版助手连不进来');
  const o = await net.options();
  add('Tailscale', o.tailscale ? true : null, o.tailscaleNote);
  add('Cloudflare', o.cloudflare ? true : null, o.cloudflare ? '可用' : '没有安装 cloudflared');
  add('ngrok', o.ngrok ? true : null, o.ngrok ? '可用' : '没有安装');
  add('Git', !!which('git') || null, which('git') || '没有安装，Git 功能不可用');
  add(WIN ? 'Git Bash' : 'Bash', !!BASH || null, BASH || '没有安装，bash 命令不可用');
  add('Python', !!python() || null, python() || '没有安装，Python 脚本和终端不可用');
  for (const d of (await disks()).filter(d => d.free < 5e9)) add('磁盘 ' + d.drive, null, '只剩 ' + size(d.free));
  if (!WIN) add('平台', null, '桌面、OCR、PDF 预览和开机启动仅支持 Windows');
  else try {
    const [x] = await ps("$null=[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime];@{l=@([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages|%{$_.LanguageTag})}|ConvertTo-Json -Compress");
    add('离线识字', x.l.length ? true : null, x.l.length ? '语言：' + x.l.join('、') : '没有安装识字语言包');
  } catch { add('离线识字', null, '读取不到状态'); }
  for (const a of installed()) if (a.file || a.on) add(a.title, a.file ? a.on || null : false, a.file ? a.on ? '可以派活' : '已安装，没有打开' : '找不到程序');
  for (const p of pluginState()) add('插件 ' + p.name, p.state.startsWith('启动失败') ? false : p.on || null, p.state);
  for (const r of c.roots) if (!fs.existsSync(r)) add('共享文件夹', false, '找不到 ' + r);
  return out;
}

const LOG = path.join(DATA, 'activity.jsonl');
/** Newest first. `client` matches the id of a connection, or its name for older entries. */
export function logs({ client = '', errors = false, limit = 200 } = {}) {
  const rows = [];
  for (const f of [LOG, LOG + '.old']) {
    let lines = [];
    try { lines = fs.readFileSync(f, 'utf8').trim().split('\n').reverse(); } catch {}
    for (const l of lines) {
      if (rows.length >= limit) return rows;
      try { const r = JSON.parse(l); if ((!client || r.client === client || r.who === client) && (!errors || r.status === 'error')) rows.push(r); } catch {}
    }
  }
  return rows;
}
/** Calls, failures and response times per tool. */
export function metrics() {
  const by = new Map();
  for (const r of logs({ limit: 5000 })) {
    const m = by.get(r.tool) || { tool: r.title || r.tool, calls: 0, errors: 0, times: [] };
    m.calls++; if (r.status === 'error') m.errors++;
    m.times.push(r.ms || 0);
    by.set(r.tool, m);
  }
  return [...by.values()].map(({ times, ...m }) => { times.sort((a, b) => a - b); return { ...m, avg: Math.round(times.reduce((s, t) => s + t, 0) / times.length), p95: times[Math.min(times.length - 1, Math.floor(times.length * 0.95))], max: times.at(-1) }; }).sort((a, b) => b.calls - a.calls);
}

// ---------- start with Windows ----------
const STARTUP = process.env.TOOLONE_STARTUP || path.join(process.env.APPDATA || '', 'Microsoft/Windows/Start Menu/Programs/Startup');
const LINK = path.join(STARTUP, 'ToolOne.vbs');
export const autostart = () => WIN && fs.existsSync(LINK);
export function setAutostart(on) {
  if (!WIN) throw new UserError('开机启动仅支持 Windows。');
  if (!on) { fs.rmSync(LINK, { force: true }); return; }
  const cmd = path.join(HOME, '启动.cmd');
  if (!fs.existsSync(cmd) || !fs.existsSync(STARTUP)) throw new UserError('找不到启动文件，无法设置开机启动。');
  // UTF-16 keeps Chinese folder names intact. The 0 hides the black window.
  fs.writeFileSync(LINK, '\ufeff\' 由 ToolOne 控制面板创建，可在面板里关闭。\r\nCreateObject("WScript.Shell").Run "cmd /c """"' + cmd + '"" --quiet""", 0, False\r\n', 'utf16le');
}

// ---------- keep awake while the public address is open ----------
let awake;
export function keepAwake(on) {
  if (on === !!awake || (!WIN && !MAC)) return;
  if (!on) { killTree(awake); awake = undefined; return; }
  // It ends by itself when this process goes away, because its input closes.
  const script = "$n=Add-Type -PassThru -Namespace T -Name P -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);';[void]$n::SetThreadExecutionState([uint32]2147483649);[void][Console]::In.ReadToEnd()";
  const me = awake = MAC ? spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' }) : spawn(PS, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  me.on('error', () => {});
  me.on('close', () => { if (awake === me) awake = undefined; });
}
