// Uses a real browser without a window, a throwaway profile and a local test site.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { root, put } from './setup.mjs';
process.env.TOOLONE_HEADLESS = '1';
const { call } = await import('../tools.mjs');
const { saveConfig } = await import('../config.mjs');
const { checkAddress, disconnect, quitBrowser } = await import('../browser.mjs');
const run = async a => { const r = await call('browser', a, 'Claude'); return (r.isError ? '错误 ' : '') + r.content.map(c => c.text ?? '<' + c.type + ' ' + c.data.length + '>').join('\n'); };
const ref = (s, name) => Number(new RegExp('\\[(\\d+)\\] [^\\n]*' + name).exec(s)[1]);
let site, U, got = '';
before(async () => {
  saveConfig({ groups: { browser: true }, port: 28990, panelPort: 28991 });
  site = http.createServer((q, s) => {
    if (q.url === '/api') { s.setHeader('content-type', 'application/json'); return s.end('{"数据":1}'); }
    if (q.url === '/to-panel') { s.writeHead(302, { location: 'http://127.0.0.1:28991/' }); return s.end(); }
    s.setHeader('content-type', 'text/html; charset=utf-8');
    if (q.url.startsWith('/two')) return s.end('<title>第二页</title><h1>到了 ' + decodeURIComponent(q.url) + '</h1>');
    s.end(`<title>测试页</title><h1>欢迎</h1><p>一段文字</p><p style="display:none">看不见</p><label>姓名 <input id=n></label><input type=password value=secret aria-label=密码><select aria-label=城市><option>北京<option>上海</select>
      <button onclick="document.title='点了';out.textContent='你好 '+n.value+' '+document.querySelector('select').value;console.error('出错了');fetch('/api')">提交</button><button onclick="setTimeout(()=>{out.textContent=confirm('确定吗')?'同意':'取消'},50)">问我</button>
      <a href="/two?a" target=_blank>新窗口</a><input type=file onchange="out.textContent='文件 '+this.files[0].name"><p id=out></p><div style="height:3000px"></div><button>底部</button><iframe srcdoc="<button onclick=&quot;parent.out.textContent='框内'&quot;>框里的按钮</button>"></iframe>`);
  }).listen(28995, '127.0.0.1');
  U = 'http://127.0.0.1:28995/';
});
after(async () => { await quitBrowser(); disconnect(); site.closeAllConnections(); site.close(); await new Promise(r => setTimeout(r, 800)); });
test('打开、查看、填写、点击、截图、报错和请求', async () => {
  let s = await run({ action: 'open', url: U }); assert.match(s, /测试页[\s\S]*# 欢迎[\s\S]*一段文字/); assert.doesNotMatch(s, /看不见|secret/); assert.match(s, /密码 = （已填）/); assert.match(s, /选项：北京 \| 上海/);
  await run({ action: 'fill', ref: ref(s, '姓名'), text: '小明' }); s = await run({ action: 'fill', ref: ref(s, '城市'), text: '上海' }); s = await run({ action: 'click', ref: ref(s, '提交') }); assert.match(s, /你好 小明 上海/);
  assert.match(await run({ action: 'console' }), /error  出错了/); const n = await run({ action: 'network', query: '/api' }); assert.match(n, /200/); assert.match(await run({ action: 'network', id: n.split('  ')[0] }), /"数据":1/);
  assert.match(await run({ action: 'screenshot' }), /<image \d{4,}>/); assert.match(await run({ action: 'screenshot', full: true }), /<image/); assert.match(await run({ action: 'eval', code: 'const r = await fetch("/api"); return (await r.json())' }), /"数据": 1/); assert.match(await run({ action: 'eval', code: 'document.title' }), /点了/);
  s = await run({ action: 'click', ref: ref(s, '框里的按钮') }); assert.match(s, /框内/); assert.match(await run({ action: 'click', ref: 999 }), /已失效/);
});
test('对话框、上传、新标签页、等待', async () => {
  let s = await run({ action: 'open', url: U }); await run({ action: 'click', ref: ref(s, '问我') }); assert.match(await run({ action: 'snapshot' }), /确定吗/); s = await run({ action: 'dialog', accept: true }); assert.match(s, /同意/);
  put('up.txt', 'x'); s = await run({ action: 'upload', ref: ref(s, 'input:file'), files: ['up.txt'] }); assert.match(s, /文件 up\.txt/); put('.env', 'x'); assert.match(await run({ action: 'upload', ref: ref(s, 'input:file'), files: ['.env'] }), /已拦截/);
  s = await run({ action: 'click', ref: ref(s, '新窗口') }); assert.match(s, /第二页/); assert.equal((await run({ action: 'tabs' })).split('\n').length, 2); await run({ action: 'close' }); assert.match(await run({ action: 'snapshot' }), /测试页|点了/);
  await run({ action: 'eval', code: 'setTimeout(()=>out.textContent="晚到的字",700);1' }); assert.match(await run({ action: 'wait', query: '晚到的字' }), /晚到的字/);
});
test('不能打开本机文件和 ToolOne 自己的页面，跳转过去也不行', async () => {
  for (const u of ['file:///C:/Windows/win.ini', 'http://127.0.0.1:28991/', 'http://localhost:28991', 'localhost:28990', 'http://[::1]:28991/', 'http://2130706433:28991/', 'edge://settings', 'javascript:alert(1)']) assert.throws(() => checkAddress(u), /只能打开|不能打开|无效/, u);
  assert.equal(checkAddress('example.com/a'), 'https://example.com/a'); assert.equal(checkAddress('localhost:3000'), 'http://localhost:3000/');
  const panel = http.createServer((_q, s) => s.end('<title>假面板</title><button>完全放行</button>')).listen(28991, '127.0.0.1');
  try { assert.match(await run({ action: 'open', url: U + 'to-panel' }), /不能打开 ToolOne/); await run({ action: 'open', url: U }); await run({ action: 'eval', code: 'location="http://127.0.0.1:28991/";1' }); await new Promise(r => setTimeout(r, 600)); assert.match(await run({ action: 'snapshot' }), /不能打开 ToolOne/); assert.doesNotMatch(await run({ action: 'snapshot' }), /完全放行/); }
  finally { panel.closeAllConnections(); panel.close(); }
});
test('只读和谨慎模式只能看', async () => { await run({ action: 'open', url: U }); for (const mode of ['readonly', 'careful']) { saveConfig({ mode }); assert.match(await run({ action: 'open', url: U }), /只读模式|谨慎模式/); assert.match(await run({ action: 'snapshot' }), /测试页/); } saveConfig({ mode: 'auto' }); });
