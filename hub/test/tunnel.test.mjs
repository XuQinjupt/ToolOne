// Uses stand-in cloudflared / tailscale programs. Nothing is exposed to the internet.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { base, setConfig } from './setup.mjs';
const P = 28950, A = 28951, bin = path.join(base, 'bin');
let child, key, log = '';
const until = async f => { for (let i = 0; i < 80; i++) { const v = await f(); if (v) return v; await new Promise(r => setTimeout(r, 100)); } assert.fail('等待超时\n' + log); };
const api = async (name, body) => (await fetch('http://127.0.0.1:' + A + '/api/' + name, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { 'x-toolone': key } })).json();
const get = (host, p, method = 'GET') => new Promise((ok, no) => http.request({ host: '127.0.0.1', port: P, path: p, method, headers: { host, 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' } }, r => { let s = ''; r.on('data', d => s += d).on('end', () => ok({ status: r.statusCode, headers: r.headers, text: s })); }).on('error', no).end());
before(async () => {
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(base, 's.cs'), `using System;using System.IO;using System.Threading;class S{static void Main(string[] a){File.AppendAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"args.txt"),string.Join(" ",a)+"\\n");
if(a[0]=="status"){Console.Write("{\\"BackendState\\":\\"Running\\",\\"Self\\":{\\"DNSName\\":\\"pc.demo.ts.net.\\"}}");return;}
if(a[0]=="funnel"){Console.WriteLine("Funnel is not enabled. To enable, visit:\\n https://login.tailscale.com/f/funnel?node=abc");Thread.Sleep(1200);Console.WriteLine("Available on the internet:\\nhttps://pc.demo.ts.net/\\n|-- proxy http://127.0.0.1:"+a[1]);}
else if(a[0]=="http"){Console.WriteLine("t=2026 lvl=info msg=\\"started tunnel\\" obj=tunnels name=command_line addr=http://localhost:"+a[1]+" url=https://demo.ngrok-free.app");}
else if(Array.IndexOf(a,"run")>0){Thread.Sleep(500);Console.Error.WriteLine("INF Registered tunnel connection connIndex=0");}
else{Console.Error.WriteLine("INF |  https://red-blue-cat.trycloudflare.com  |");Thread.Sleep(700);Console.Error.WriteLine("INF Registered tunnel connection connIndex=0");}
Thread.Sleep(60000);}}`);
  execFileSync(path.join(process.env.SystemRoot, 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'), ['/nologo', '/out:' + path.join(bin, 'cloudflared.exe'), path.join(base, 's.cs')]);
  fs.copyFileSync(path.join(bin, 'cloudflared.exe'), path.join(bin, 'tailscale.exe')); fs.copyFileSync(path.join(bin, 'cloudflared.exe'), path.join(bin, 'ngrok.exe'));
  setConfig({ mode: 'auto', port: P, panelPort: A });
  const env = { ...process.env }; for (const k of Object.keys(env)) if (k.toLowerCase() === 'path') delete env[k];
  child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'main.mjs')], { env: { ...env, PATH: bin + ';' + process.env.PATH } });
  child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  await until(() => log.includes('已启动'));
  key = /KEY='([^']+)'/.exec(await (await fetch('http://127.0.0.1:' + A)).text())[1];
});
after(async () => { await api('tunnel', { kind: 'none' }).catch(() => {}); child.kill(); await new Promise(r => setTimeout(r, 500)); });
async function check(host) {
  const r = await get(host, '/mcp', 'POST'); assert.equal(r.status, 401); assert.ok(r.headers['www-authenticate'].includes('https://' + host + '/.well-known/oauth-protected-resource/mcp'));
  assert.equal(JSON.parse((await get(host, '/.well-known/oauth-protected-resource/mcp')).text).resource, 'https://' + host + '/mcp');
  const m = JSON.parse((await get(host, '/.well-known/oauth-authorization-server')).text); assert.equal(m.token_endpoint, 'https://' + host + '/token'); assert.equal(m.issuer, 'https://' + host + '/');
  assert.equal((await get(host, '/api/state')).status, 404);
}
test('默认不打开公网连接', async () => { const s = await api('state'); assert.equal(s.tunnel.status, 'off'); assert.equal((await get('red-blue-cat.trycloudflare.com', '/mcp', 'POST')).status, 421); });
test('Cloudflare：连好才显示地址，关闭后立即失效', async () => {
  assert.equal((await api('tunnel', { kind: 'cloudflare', auto: true })).state.tunnel.status, 'starting');
  const s = await until(async () => { const x = await api('state'); return x.tunnel.status === 'on' && x; }); assert.equal(s.tunnel.url, 'https://red-blue-cat.trycloudflare.com'); assert.equal(s.tunnel.auto, true);
  await check('red-blue-cat.trycloudflare.com');
  assert.equal((await api('tunnel', { kind: 'none' })).state.tunnel.auto, false); assert.equal((await get('red-blue-cat.trycloudflare.com', '/mcp', 'POST')).status, 421);
});
test('Tailscale：先提示开通，同意后自动显示固定地址', async () => {
  await api('tunnel', { kind: 'tailscale' });
  const a = await until(async () => { const x = await api('state'); return x.tunnel.status === 'action' && x; }); assert.match(a.tunnel.note, /login\.tailscale\.com\/f\/funnel\?node=abc/); assert.equal(a.tunnel.available.tailscale, true);
  await until(async () => (await api('state')).tunnel.status === 'on'); await check('pc.demo.ts.net'); assert.match(fs.readFileSync(path.join(bin, 'args.txt'), 'utf8'), /^funnel 28950$/m);
});
test('自己的域名只接受干净的 https 网址', async () => {
  for (const u of ['http://a.com', 'https://a.com/x', 'https://a.com:8443', 'x']) assert.ok((await api('tunnel', { kind: 'custom', customUrl: u })).error, u);
  await api('tunnel', { kind: 'custom', customUrl: 'https://tool.example.com' }); await check('tool.example.com');
});
test('ngrok 和 Cloudflare 命名隧道', async () => {
  await api('tunnel', { kind: 'ngrok', customUrl: 'https://demo.ngrok-free.app' }); await until(async () => (await api('state')).tunnel.status === 'on'); await check('demo.ngrok-free.app'); assert.match(fs.readFileSync(path.join(bin, 'args.txt'), 'utf8'), /^http 28950 --log stdout --url https:\/\/demo\.ngrok-free\.app$/m);
  for (const b of [{ customUrl: 'https://my.example.com', name: '' }, { customUrl: 'https://my.example.com', name: '--x y' }, { customUrl: '', name: 'pc' }]) assert.ok((await api('tunnel', { kind: 'named', ...b })).error);
  await api('tunnel', { kind: 'named', customUrl: 'https://my.example.com', name: 'pc' }); await until(async () => (await api('state')).tunnel.status === 'on'); await check('my.example.com'); assert.match(fs.readFileSync(path.join(bin, 'args.txt'), 'utf8'), /^tunnel --no-autoupdate --protocol http2 run --url http:\/\/127\.0\.0\.1:28950 pc$/m); assert.equal((await api('state')).tunnel.saved, 'named');
});
