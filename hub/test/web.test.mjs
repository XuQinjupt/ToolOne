// Plays the part of claude.ai with the official SDK client against a real server process.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { root, setConfig, data, has } from './setup.mjs';
const P = 28930, A = 28931, O = 'http://127.0.0.1:' + P, U = 'http://127.0.0.1:' + A;
let child, key, log = '';
const raw = (port, opt, body) => new Promise((ok, no) => { const r = http.request({ host: '127.0.0.1', port, ...opt }, res => { let s = ''; res.on('data', d => s += d).on('end', () => ok({ status: res.statusCode, headers: res.headers, text: s })); }); r.on('error', no); r.end(body); });
const panel = async (name, body, headers = {}) => { const r = await fetch(U + '/api/' + name, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { 'x-toolone': key, ...headers } }); return { status: r.status, ...(await r.json()) }; };
before(async () => {
  setConfig({ mode: 'auto', port: P, panelPort: A });
  child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'main.mjs')], { env: process.env });
  child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  for (let i = 0; i < 100 && !log.includes('已启动'); i++) await new Promise(r => setTimeout(r, 100));
  key = process.platform==='linux'?JSON.parse(fs.readFileSync(path.join(data,'panel-session.json'),'utf8')).key : /KEY='([^']+)'/.exec(await (await fetch(U)).text())[1];
});
after(() => child.kill());

test('面板只提供内置语言包，语言包不含会话信息，也不更改 AI 语言', async () => {
  const before = (await panel('state')).aiLanguage;
  const html = await (await fetch(U)).text();
  const picker = html.match(/<select id="panelLanguage"[^>]*>([\s\S]*?)<\/select>/)[1];
  const locales = Array.from(picker.matchAll(/value="([a-zA-Z-]+)"/g),m=>m[1]);
  assert.deepEqual(locales,['zh-CN','zh-TW','en','ja','ko','es','fr','de']);
  let keys;
  for (const locale of locales.slice(1)) {
    const response = await fetch(U+'/panel-languages/'+locale+'.json');
    assert.equal(response.status,200);
    assert.match(response.headers.get('content-type'),/^application\/json/);
    const text = await response.text();
    assert.ok(!text.includes(key));
    const messages = JSON.parse(text);
    const all = Object.keys(messages).sort();
    keys ??= all;
    assert.deepEqual(all,keys,locale);
    for (const name of ['界面语言','总览','插件管理','权限','一键添加','凭据管理中心','存储管理','确认永久清理','AI 消息语言']) {
      assert.ok(messages[name]?.trim(),locale+' '+name);
    }
    for (const [source,translation] of Object.entries(messages)) {
      assert.equal(typeof translation,'string',source);
      assert.ok(translation.trim(),locale+' '+source);
    }
  }
  for (const bad of ['../package.json','other.json','en.json?path=config','%2e%2e%2fpackage.json']) {
    const r = await fetch(U+'/panel-languages/'+bad);
    assert.ok([401,403,404].includes(r.status));
  }
  assert.equal((await fetch(U+'/panel-languages/en.json',{headers:{origin:'https://other.invalid'}})).status,403);
  assert.equal((await panel('state')).aiLanguage,before);
});


function oauth(redirect = 'https://claude.ai/api/mcp/auth_callback') {
  const s = {};
  return { s, redirectUrl: redirect, clientMetadata: { client_name: 'Claude', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' },
    clientInformation: () => s.client, saveClientInformation: c => { s.client = c; }, tokens: () => s.tokens, saveTokens: t => { s.tokens = t; }, redirectToAuthorization: u => { s.url = u; }, saveCodeVerifier: v => { s.v = v; }, codeVerifier: () => s.v, state: () => 'st&1' };
}
const pair = (id, code) => fetch(O + '/pair', { method: 'POST', redirect: 'manual', body: new URLSearchParams({ id, code }) });
async function login() {
  const auth = oauth(), t = new StreamableHTTPClientTransport(new URL(O + '/mcp'), { authProvider: auth });
  await assert.rejects(new Client({ name: 'x', version: '1' }).connect(t));
  const page = await fetch(auth.s.url), html = await page.text(), id = /name="id" value="([^"]+)"/.exec(html)[1];
  assert.ok(html.includes('http://127.0.0.1:'+(process.platform==='linux'?(process.env.TOOLONE_FORWARD_PORT||38811):A)));
  const wait = (await panel('state')).pairing.at(-1); assert.equal(wait.service, 'Claude');
  assert.equal((await pair(id, '00000000' === wait.code ? '1' : '00000000')).status, 403);
  const done = await pair(id, wait.code.slice(0, 4) + ' ' + wait.code.slice(4)); assert.equal(done.status, 200);
  const back = new URL(done.headers.get('refresh').slice(7)); assert.equal(back.origin, 'https://claude.ai'); assert.equal(back.searchParams.get('state'), 'st&1');
  await t.finishAuth(back.searchParams.get('code'));
  assert.equal((await pair(id, wait.code)).status, 400);
  const client = new Client({ name: 'x', version: '1' }); await client.connect(new StreamableHTTPClientTransport(new URL(O + '/mcp'), { authProvider: auth }));
  return { client, auth, code: back.searchParams.get('code') };
}
test('完整流程：配对 → 列工具 → 读写 → 命令 → 面板可见 → 断开', async () => {
  const { client, auth, code } = await login();
  assert.equal((await client.listTools()).tools.length, 19); assert.match(client.getInstructions(), /workspace_info/);
  const info = (await client.callTool({ name: 'workspace_info', arguments: {} })).content[0].text;
  assert.match(info, /workspace/);
  assert.ok(!info.includes(root) && !info.includes(root.replaceAll('\\', '/')));
  await client.callTool({ name: 'write_file', arguments: { path: 'web.txt', content: '来自网页' } }); assert.equal(has('web.txt'), true);
  const preview = await client.callTool({ name: 'edit_files', arguments: { dryRun:true, edits:[{path:'web.txt',old_text:'来自网页',new_text:'预演'}] } });
  assert.equal(preview.structuredContent.applied,false);
  assert.equal(preview.structuredContent.files[0].path,'web.txt');
  const progress = [];
  const command = await client.callTool({ name: 'run_command', arguments: { command: process.platform === 'win32' ? 'gc web.txt -Encoding UTF8' : 'cat web.txt' } },
    undefined, { onprogress: p => progress.push(p) });
  assert.match(command.content[0].text, /来自网页/);
  assert.equal(command.structuredContent.exitCode, 0);
  assert.ok(progress.length >= 1);
  assert.ok(progress[0].message.includes(command.structuredContent.job));
  assert.ok(progress.every((p, i) => !i || p.progress > progress[i - 1].progress));
  const s = await panel('state'); assert.equal(s.activity[0].who, 'Claude'); assert.equal(s.activity[0].status, 'ok'); assert.equal(s.connections.length, 1); assert.equal(s.changes.length, 1);
  assert.equal((await panel('undo', { id: s.changes[0].id })).status, 200); assert.equal(has('web.txt'), false);
  // Authorization codes work once. Refresh rotates, with a short grace period.
  const token = p => fetch(O + '/token', { method: 'POST', body: new URLSearchParams({ client_id: auth.s.client.client_id, ...p }) });
  assert.equal((await token({ grant_type: 'authorization_code', code, code_verifier: auth.s.v })).status, 400);
  const old = auth.s.tokens.refresh_token, r = await (await token({ grant_type: 'refresh_token', refresh_token: old })).json(); assert.ok(r.access_token && r.refresh_token !== old);
  assert.equal((await token({ grant_type: 'refresh_token', refresh_token: old })).status, 200);
  await panel('revoke', { id: s.connections[0].id });
  assert.equal((await fetch(O + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + r.access_token } })).status, 401);
  await client.close();
});
test('未授权、错误来源和可疑登录都被拒绝', async () => {
  const r = await fetch(O + '/mcp', { method: 'POST', body: '{}' }); assert.equal(r.status, 401); assert.match(r.headers.get('www-authenticate'), /resource_metadata="http:\/\/127\.0\.0\.1:28930\/\.well-known/);
  assert.equal((await fetch(O + '/mcp', { method: 'POST', headers: { authorization: 'Bearer x' } })).status, 401);
  assert.equal((await raw(P, { path: '/mcp', method: 'POST', headers: { host: 'evil.example' } })).status, 421);
  const reg = u => fetch(O + '/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [u], token_endpoint_auth_method: 'none' }) }).then(x => x.status);
  for (const u of ['https://evil.example/cb', 'https://claude.ai.evil.example/cb', 'https://x@claude.ai/cb', 'http://claude.ai/cb', 'https://claude.ai:444/cb', 'javascript:alert(1)']) assert.equal(await reg(u), 400, u);
  assert.equal(await reg('https://claude.ai/api/mcp/auth_callback'), 201);
  for (const p of ['/', '/api/state', '/ping']) assert.equal((await fetch(O + p)).status, 404, p);
});
test('配对码输错五次作废', async () => {
  const auth = oauth(), t = new StreamableHTTPClientTransport(new URL(O + '/mcp'), { authProvider: auth }); await assert.rejects(new Client({ name: 'x', version: '1' }).connect(t));
  const id = /name="id" value="([^"]+)"/.exec(await (await fetch(auth.s.url)).text())[1], good = (await panel('state')).pairing.at(-1).code;
  for (let i = 0; i < 5; i++) assert.equal((await pair(id, good === '11111111' ? '22222222' : '11111111')).status, 403);
  assert.equal((await pair(id, good)).status, 400);
});
test('控制面板拒绝其他网站和无密钥的请求', async () => {
  assert.equal((await raw(A, { path: '/', headers: { host: 'evil.example' } })).status, 403);
  assert.equal((await panel('mode', { mode: 'auto' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(U + '/api/state')).status, 401);
  assert.equal((await panel('mode', { mode: 'toString' })).status, 400); assert.equal((await panel('addRoot', { path: 'C:\\Windows' })).status, 400);
  assert.equal((await panel('constructor', {})).status, 404);
  assert.equal((await panel('allFiles', { on: 'yes' })).state.allFiles, false); assert.equal((await panel('allFiles', { on: true })).state.allFiles, true); assert.equal((await panel('allFiles', { on: false })).state.allFiles, false);
});
test('重复启动只打开面板，不会起第二份', { timeout: 20000 }, async () => {
  const c = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'main.mjs')], { env: { ...process.env, TOOLONE_NO_DIALOG: '1' } }); let s = ''; c.stdout.on('data', d => s += d); c.stderr.on('data', d => s += d);
  assert.equal(await new Promise(r => c.on('exit', r)), 0, s); assert.match(s, /已经在运行/);
});


const geminiUri = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test123';
test('Gemini 发现接口与六种正式、沙箱、测试回调一起注册', async () => {
  const root = await (await fetch(O+'/.well-known/oauth-protected-resource')).json();
  assert.equal(root.resource, O+'/mcp');
  for (const base of [O, O+'/mcp']) for (const path of ['oauth-authorization-server','openid-configuration']) {
    const meta = await (await fetch(base+'/.well-known/'+path)).json();
    assert.equal(meta.registration_endpoint,O+'/register');
    assert.ok(meta.token_endpoint_auth_methods_supported.includes('client_secret_basic'));
  }
  const uris = ['', '-sandbox','-test'].flatMap(env => ['a','r'].map(p => 'https://oauth-redirect'+env+'.googleusercontent.com/'+p+'/user_bound_custom-mcp-test123'));
  const res = await fetch(O+'/register', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
    redirect_uris:uris, client_name:'Gemini', token_endpoint_auth_method:'none', grant_types:['authorization_code','refresh_token'],response_types:['code']
  })});
  assert.equal(res.status,201);
  const c=await res.json();
  assert.deepEqual(c.redirect_uris,uris);
  assert.equal(c.client_secret,undefined);
  assert.equal((await panel('state')).registration.status,201);
});
test('手动注册只允许指定 Google 回调，需本机面板密钥', async () => {
  const body = {redirectUri:geminiUri};
  assert.equal((await fetch(U+'/api/createOAuth',{method:'POST',body:JSON.stringify(body)})).status,401);
  assert.equal((await fetch(O+'/api/createOAuth',{method:'POST',body:JSON.stringify(body)})).status,404);
  for (const redirectUri of ['','https://example.com/mcp','https://claude.ai/api/mcp/auth_callback',geminiUri.replace('https:','http:'),geminiUri.replace('.com/','.com.other.test/'),geminiUri.replace('/r/','/other/'),geminiUri+'#fragment',geminiUri+'?x=1']) {
    assert.equal((await panel('createOAuth',{redirectUri})).status,400);
  }
});
test('手动 OAuth 配对、密钥、PKCE、Basic 刷新和删除客户端', async () => {
  const {data:{id,secret}}=await panel('createOAuth',{redirectUri:geminiUri});
  assert.ok(id.startsWith('toolone_') && secret.startsWith('tos1_'));
  const state=await panel('state');
  assert.equal(state.oauthClients[0].redirectUri,geminiUri);
  assert.ok(!JSON.stringify(state).includes(secret));
  assert.ok(!fs.readFileSync(path.join(data,'auth.json'),'utf8').includes(secret));
  assert.ok(!state.connections.length);
  const verifier=crypto.randomBytes(32).toString('base64url');
  const challenge=crypto.createHash('sha256').update(verifier).digest('base64url');
  const auth=uri=>fetch(O+'/authorize?'+new URLSearchParams({client_id:id,redirect_uri:uri,response_type:'code',state:'local-test',code_challenge:challenge,code_challenge_method:'S256',resource:O+'/mcp'}),{redirect:'manual'});
  assert.equal((await auth(geminiUri+'2')).status,400);
  const page=await auth(geminiUri);
  assert.equal(page.status,200);
  const formId=/name="id" value="([^"]+)"/.exec(await page.text())[1];
  const p=(await panel('state')).pairing.at(-1);
  assert.equal(p.service,'Gemini');
  const paired=await pair(formId,p.code);
  const uri=new URL(paired.headers.get('refresh').slice(7));
  assert.equal(uri.origin+uri.pathname,geminiUri);
  assert.equal(uri.searchParams.get('state'),'local-test');
  const exchange=(params,headers={})=>fetch(O+'/token',{method:'POST',headers,body:new URLSearchParams(params)});
  const grant={client_id:id,grant_type:'authorization_code',code:uri.searchParams.get('code'),code_verifier:verifier,redirect_uri:geminiUri};
  assert.equal((await exchange(grant)).status,400);
  assert.equal((await exchange({...grant,client_secret:'incorrect'})).status,400);
  assert.equal((await exchange({...grant,client_secret:secret,code_verifier:'x'.repeat(43)})).status,400);
  const issued=await exchange({...grant,client_secret:secret});
  assert.equal(issued.status,200);
  const tokens=await issued.json();
  const basic={authorization:'Basic '+Buffer.from(id+':'+secret).toString('base64')};
  const renewed=await exchange({grant_type:'refresh_token',refresh_token:tokens.refresh_token},basic);
  assert.equal(renewed.status,200);
  const fresh=await renewed.json();
  const check=()=>fetch(O+'/openapi.json',{headers:{authorization:'Bearer '+fresh.access_token}});
  assert.equal((await check()).status,200);
  await auth(geminiUri);
  assert.equal((await panel('deleteOAuth',{id})).status,200);
  const end=await panel('state');
  assert.ok(!end.pairing.length&&!end.oauthClients.length&&!end.connections.length);
  assert.equal((await check()).status,401);
  assert.equal((await auth(geminiUri)).status,400);
  assert.equal((await exchange({grant_type:'refresh_token',refresh_token:fresh.refresh_token},basic)).status,400);
});


test('网页目录选择只允许通过已认证的面板接口访问',async()=>{
  assert.equal((await fetch(O+'/api/folders',{method:'POST'})).status,404);
  assert.equal((await fetch(U+'/api/folders',{method:'POST'})).status,401);
  assert.equal((await panel('folders',{path:data})).status,400);
  assert.equal((await panel('folders',{path:'.'})).status,400);
  assert.equal((await panel('folders',{path:root})).data.current,root);
});
test('模拟公网转发，带密钥的网址可以直接初始化 MCP',async()=>{
  const host='link.example.org', origin='https://'+host;
  const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}}});
  const send=url=>raw(P,{method:'POST',path:new URL(url).pathname,headers:{Host:host,Accept:'application/json, text/event-stream','content-type':'application/json'}},body);
  try {
    await panel('tunnel',{kind:'custom',customUrl:origin});
    const {data:d}=await panel('createDirect',{name:'browser',root,days:7,resource:origin+'/mcp'});
    const result=await send(d.url);
    assert.equal(result.status,200);
    assert.ok(JSON.parse(result.text).result.serverInfo);
    assert.ok(!result.headers['www-authenticate']);
    assert.equal((await panel('state')).pairing.length,0);
    await panel('revoke',{id:d.id});
    assert.equal((await send(d.url)).status,401);
  }finally{await panel('tunnel',{kind:'none'});}
});
test('AI language switches on live MCP, REST and OpenAPI connections without translating data', async t => {
  const {client,auth} = await login();
  t.after(async () => {
    await panel('aiLanguage', {language:'zh'});
    await client.close();
  });
  assert.equal((await panel('state')).aiLanguage, 'zh');
  assert.equal((await panel('aiLanguage', {language:'fr'})).status, 400);
  assert.equal((await panel('state')).aiLanguage, 'zh');
  const headers = {authorization:'Bearer '+auth.s.tokens.access_token, 'content-type':'application/json'};
  const api = async () => (await fetch(O+'/openapi.json', {headers})).json();
  const rest = async name => (await fetch(O+'/rest/'+name, {method:'POST',headers,body:'{}'})).json();
  const zh = (await client.listTools()).tools;
  assert.equal((await panel('aiLanguage',{language:'en'})).state.aiLanguage, 'en');
  const english = (await client.listTools()).tools;
  assert.deepEqual(english.map(t=>t.name), zh.map(t=>t.name));
  const noChinese = data => assert.doesNotMatch(JSON.stringify(data), /\p{Script=Han}/u);
  noChinese(english);
  noChinese(await client.listPrompts());
  noChinese(await client.listResources());
  noChinese(await client.readResource({uri:'toolone://session/guide'}));
  noChinese(await api());
  assert.match((await rest('workspace_info')).text, /Shared folder/);
  assert.match((await rest('missing')).text, /Unknown tool/);
  const raw = '没有找到匹配。用户原话';
  const prompt = await client.getPrompt({name:'workspace',arguments:{request:raw}});
  assert.ok(prompt.messages[0].content.text.endsWith(raw));
  fs.writeFileSync(path.join(root,'中文.txt'),raw);
  const invoke = (name,args={}) => client.callTool({name, arguments:args});
  const read = await invoke('read_files',{files:[{path:'中文.txt'},{path:'missing-file.txt'}]});
  assert.ok(read.content[0].text.includes(raw));
  assert.equal(read.structuredContent.items[0].path,'中文.txt');
  noChinese(read.structuredContent.items[1]);
  noChinese(await invoke('search',{query:'[',regex:true}));
  noChinese(await invoke('batch',{steps:[{tool:'process',args:{action:'list'}},{tool:'notes',args:{action:'search',text:'no such text'}}]}));
  assert.match((await invoke('run_command',{shell:'node',command:'console.log("你好")'})).content[0].text,/exit code 0[\s\S]*你好/);
  await panel('aiLanguage',{language:'zh'});
  assert.deepEqual((await client.listTools()).tools,zh);
  assert.match((await rest('missing')).text,/没有这个工具/);
  assert.match((await api()).paths['/rest/list_dir'].post.summary,/列出文件夹/);
});
test('只在最后一个面板标签页断开后退出，刷新不会误退出', {timeout:25000},async()=>{
  if(process.platform==='linux'){
    assert.equal((await panel('exitOnClose',{on:true})).status,400);
    assert.equal((await panel('state')).exitOnClose,false);
    return;
  }
  assert.equal((await panel('state')).trackTabs, true);
  const url=U+'/api/panel-tab';
  assert.equal((await fetch(url)).status,401);
  // Keep the client socket and response alive until the simulated tab closes.
  const connect=()=>new Promise((resolve,reject)=>{
    http.get(url,{agent:false,headers:{'x-toolone':key}},res=>{
      if(res.statusCode!==200){res.destroy();return reject(new Error('panel tab stream '+res.statusCode));}
      res.on('error',reject);
      res.once('data',()=>resolve(res));
      res.resume();
    }).on('error',reject);
  });
  const first=await connect(), second=await connect();
  assert.equal((await panel('exitOnClose',{on:true})).state.exitOnClose,true);
  first.destroy();
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  await sleep(5300);
  assert.equal((await fetch(U+'/ping')).status,200);
  second.destroy();
  await sleep(300);
  const replacement=await connect();
  await sleep(5300);
  assert.equal((await fetch(U+'/ping')).status,200);
  const exit=new Promise(resolve=>child.once('exit',resolve));
  replacement.destroy();
  assert.equal(await exit,0);
  await assert.rejects(fetch(U+'/ping'));
  await assert.rejects(fetch(O+'/mcp'));
});
