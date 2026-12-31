// Two assistants connected at once: separate limits, revoking one, fixed keys.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { root, outside, data, setConfig, put, has } from './setup.mjs';
const P = 28960, A = 28961, O = 'http://127.0.0.1:' + P, U = 'http://127.0.0.1:' + A;
let child, key, log = '', one, two;
const pause = ms => new Promise(r => setTimeout(r, ms));
const panel = async (name, body) => { const r = await fetch(U + '/api/' + name, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { 'x-toolone': key } }); return { status: r.status, ...(await r.json()) }; };
const say = r => (r.isError ? '错误 ' : '') + r.content.map(c => c.text ?? '').join('\n');
const use = async (c, name, args = {}) => say(await c.client.callTool({ name, arguments: args }));
async function login(redirect) {
  const s = {}, auth = { redirectUrl: redirect, clientMetadata: { client_name: 'x', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' },
    clientInformation: () => s.client, saveClientInformation: c => { s.client = c; }, tokens: () => s.tokens, saveTokens: t => { s.tokens = t; }, redirectToAuthorization: u => { s.url = u; }, saveCodeVerifier: v => { s.v = v; }, codeVerifier: () => s.v };
  const t = new StreamableHTTPClientTransport(new URL(O + '/mcp'), { authProvider: auth });
  await assert.rejects(new Client({ name: 'x', version: '1' }).connect(t));
  const id = /name="id" value="([^"]+)"/.exec(await (await fetch(s.url)).text())[1], code = (await panel('state')).pairing.at(-1).code;
  const done = await fetch(O + '/pair', { method: 'POST', body: new URLSearchParams({ id, code }) });
  await t.finishAuth(new URL(done.headers.get('refresh').slice(7)).searchParams.get('code'));
  const client = new Client({ name: 'x', version: '1' }); await client.connect(new StreamableHTTPClientTransport(new URL(O + '/mcp'), { authProvider: auth }));
  return { client, s, id: (await panel('state')).connections.sort((a, b) => b.created - a.created || (b.seen - a.seen)).find(c => c.service === (redirect.includes('claude') ? 'Claude' : 'Gemini')).id };
}
before(async () => {
  setConfig({ mode: 'auto', port: P, panelPort: A });
  child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'main.mjs')], { env: process.env });
  child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  for (let i = 0; i < 100 && !log.includes('已启动'); i++) await pause(100);
  key = process.platform==='linux'?JSON.parse(fs.readFileSync(path.join(data,'panel-session.json'),'utf8')).key : /KEY='([^']+)'/.exec(await (await fetch(U)).text())[1];
  one = await login('https://claude.ai/api/mcp/auth_callback'); two = await login('https://oauth-redirect.googleusercontent.com/r/x');
});
after(() => child.kill());

test('列表显示每个助手，权限可以单独收紧，互不影响', async () => {
  put('a.txt', '甲'); await use(one, 'read_files', { files: [{ path: 'a.txt' }] });
  let s = await panel('state'); assert.equal(s.connections.length, 2);
  const c = s.connections.find(c => c.id === one.id); assert.equal(c.name, 'Claude'); assert.equal(c.calls, 1); assert.equal(c.last, '读取文件'); assert.ok(c.ip && c.seen); assert.equal(s.attempts.length, 2); assert.match(s.attempts[0].result, /已连接/);
  s = (await panel('client', { id: one.id, name: '我的 Claude', mode: 'readonly' })).state; assert.equal(s.connections.find(c => c.id === one.id).name, '我的 Claude');
  assert.match(await use(one, 'write_file', { path: 'x1.txt', content: 'x' }), /只读模式/); assert.match(await use(one, 'run_command', { command: 'echo 1' }), /只读模式/); assert.match(await use(two, 'write_file', { path: 'x2.txt', content: 'x' }), /已新建/);
  // A looser setting than the overall mode has no effect.
  await panel('client', { id: one.id, mode: 'full' }); assert.match(await use(one, 'run_command', { command: 'Remove-Item a.txt', wait: 0 }), /等待用户/); assert.equal((await panel('state')).approvals[0].who, '我的 Claude');
  await panel('answer', { id: (await panel('state')).approvals[0].id, choice: 'no' });
  await panel('client', { id: one.id, mode: 'inherit', groups: { command: false } });
  assert.ok(!(await one.client.listTools()).tools.some(t => t.name === 'run_command')); assert.ok((await two.client.listTools()).tools.some(t => t.name === 'run_command'));
  assert.match(await use(one, 'batch', { steps: [{ tool: 'run_command', args: { command: 'echo 1' } }, { tool: 'list_dir', args: {} }] }), /没有对你开放/); assert.match(await use(one, 'edit_files', { edits: [{ path: 'a.txt', old_text: '甲', new_text: '乙' }], verify: { command: 'exit 0' } }), /没有对你开放命令/);
  await panel('client', { id: one.id, groups: {} });
  await panel('client', { id: one.id, paused: true }); assert.match(await use(one, 'list_dir'), /暂停了这个连接/); await panel('client', { id: one.id, paused: false });
  assert.equal((await panel('client', { id: one.id, mode: 'toString' })).status, 400); assert.equal((await panel('client', { id: 'nope', mode: 'auto' })).status, 400);
});
test('限定文件夹后只剩文件工具，即使总设置开放了全部文件', async () => {
  fs.mkdirSync(path.join(root, '子')); put('子/in.txt', '里面'); fs.writeFileSync(path.join(outside, 'o.txt'), '外面');
  await panel('allFiles', { on: true }); await panel('unlocked', { on: true });
  assert.equal((await panel('client', { id: one.id, roots: [path.join(root, '子')] })).status, 200);
  assert.match(await use(one, 'read_files', { files: [{ path: 'in.txt' }] }), /里面/);
  for (const p of [path.join(root, 'a.txt'), path.join(outside, 'o.txt'), '../a.txt']) assert.match(await use(one, 'read_files', { files: [{ path: p }] }), /不在共享/, p);
  assert.match(await use(one, 'search', { query: '外面', path: outside }), /不在共享/); assert.match(await use(one, 'search', { query: '里面' }), /in\.txt/);
  const names = (await one.client.listTools()).tools.map(t => t.name); for (const n of ['run_command', 'terminal', 'git_action', 'run_checks', 'system_info', 'git_inspect', 'notes', 'process', 'ask_user']) assert.ok(!names.includes(n), n);
  assert.match(await use(two, 'read_files', { files: [{ path: path.join(outside, 'o.txt') }] }), /外面/);
  await panel('allFiles', { on: false }); await panel('unlocked', { on: false });
  assert.equal((await panel('client', {id: one.id, roots: [outside]})).status, 400);
  await panel('removeRoot', {path: root});
  assert.match(await use(one, 'list_dir'), /没有可用/);
  const restored=await panel('addRoot', {path: root});
  assert.equal(restored.status,200,restored.error);
  await panel('client', { id: one.id, roots: null });
});
test('任务只有自己看得到；吊销立即生效并停止它的命令，不影响别人', async () => {
  const j = /\[(j\w+)\]/.exec(await use(one, 'run_command', { command: process.platform === 'win32' ? 'Start-Sleep 60' : 'sleep 60', wait: 0 }))[1], k = /\[(j\w+)\]/.exec(await use(two, 'run_command', { command: process.platform === 'win32' ? 'Start-Sleep 60' : 'sleep 60', wait: 0 }))[1];
  assert.match(await use(two, 'process', { action: 'read', job: j, wait: 0 }), /没有这个任务/);
  const slow = use(one, 'batch', { steps: [{ tool: 'run_command', args: { command: process.platform === 'win32' ? 'Start-Sleep 3' : 'sleep 3' } }, { tool: 'write_file', args: { path: 'late.txt', content: 'x' } }] }).catch(() => ''); await pause(900);
  await panel('revoke', { id: one.id }); await slow; await pause(300); assert.equal(has('late.txt'), false);
  const s = await panel('state'); assert.deepEqual(s.connections.map(c => c.id), [two.id]); assert.deepEqual(s.jobs.map(x => x.id), [k]);
  const t = one.s.tokens; assert.equal((await fetch(O + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + t.access_token } })).status, 401);
  assert.equal((await fetch(O + '/token', { method: 'POST', body: new URLSearchParams({ client_id: one.s.client.client_id, grant_type: 'refresh_token', refresh_token: t.refresh_token }) })).status, 400);
  assert.match(await use(two, 'process', { action: 'stop', job: k }), /已停止/);
});
test('专属密钥：MCP、网址形式和 OpenAPI 都能用，吊销后失效', async () => {
  await panel('newMode', { mode: 'readonly' }); const { data: k } = await panel('createKey', { name: 'Open WebUI', days: 30 }); await panel('newMode', { mode: 'inherit' });
  assert.match(k.key, /^tok1_[\w-]{43}$/); assert.ok(!fs.readFileSync(path.join(data, 'auth.json'), 'utf8').includes(k.key)); assert.ok(!JSON.stringify(await panel('state')).includes(k.key));
  const h = { authorization: 'Bearer ' + k.key, 'content-type': 'application/json' };
  const c = new Client({ name: 'x', version: '1' }); await c.connect(new StreamableHTTPClientTransport(new URL(O + '/k/' + k.key + '/mcp'))); assert.match(say(await c.callTool({ name: 'write_file', arguments: { path: 'k.txt', content: 'x' } })), /只读模式/); await c.close();
  const api = await (await fetch(O + '/openapi.json', { headers: h })).json(); assert.equal(api.paths['/rest/write_file'].post['x-openai-isConsequential'], true); assert.equal(api.openapi, '3.1.0'); assert.equal(api.paths['/rest/read_files'].post.requestBody.content['application/json'].schema.properties.files.type, 'array'); assert.equal(api.servers[0].url, O);
  assert.equal((await (await fetch(O + '/k/' + k.key + '/openapi.json')).json()).servers[0].url, O + '/k/' + k.key);
  const rest = (n, b, headers = h) => fetch(O + '/rest/' + n, { method: 'POST', headers, body: JSON.stringify(b) });
  const badBatch = await (await rest('batch', { steps: [{ tool: 'list_dir', args: { dirPath: '.' } }, { tool: 'list_dir' }] })).json();
  assert.equal(badBatch.ok, false);
  assert.equal(badBatch.structuredContent.skipped, 1);
  const r = await (await rest('list_dir', {})).json(); assert.equal(r.ok, true); assert.match(r.text, /a\.txt/); assert.equal((await (await rest('nope', {})).json()).ok, false);
  assert.ok(r.structuredContent.entries.some(entry => entry.name === 'a.txt'));
  assert.equal(api.paths['/rest/edit_files'].post.requestBody.content['application/json'].schema.properties.dryRun.type,'boolean');
  assert.ok(api.paths['/rest/process'].post.requestBody.content['application/json'].schema.properties.action.enum.includes('wait_many'));
  for (const bad of [{}, { authorization: 'Bearer tok1_' + 'x'.repeat(43) }]) { assert.equal((await rest('list_dir', {}, { ...bad, 'content-type': 'application/json' })).status, 401); assert.equal((await fetch(O + '/openapi.json', { headers: bad })).status, 401); }
  await panel('revoke', { id: k.id }); assert.equal((await rest('list_dir', {})).status, 401); assert.equal((await fetch(O + '/k/' + k.key + '/openapi.json')).status, 401);
});
test('插件授权按连接区分，MCP 与 REST 发现、工具调用和收回权限同步', async () => {
  const a=(await panel('createKey',{name:'A',days:7})).data;
  const b=(await panel('createKey',{name:'B',days:7})).data;
  const connect=async k=>{
    const c=new Client({name:'plugin-test',version:'1'});
    await c.connect(new StreamableHTTPClientTransport(new URL(O+'/k/'+k.key+'/mcp')));
    return c;
  };
  const allow=(name,body)=>panel(name,body).then(r=>{assert.equal(r.status,200,r.error);return r.state});
  const spec={command:process.execPath,args:[path.join(import.meta.dirname,'plugin.mjs')],env:{API_KEY:'synthetic-credential-not-for-panel'}};
  await allow('group',{id:'plugins',on:true});
  const state=await allow('addPlugins',{text:JSON.stringify({math:spec})});
  assert.ok(!JSON.stringify(state).includes(spec.env.API_KEY));
  const rev=state.plugins[0].rev;
  assert.equal((await fetch(O+'/api/probePlugin',{method:'POST'})).status,404);
  assert.equal((await fetch(U+'/api/probePlugin',{method:'POST'})).status,401);
  const tested=await allow('probePlugin',{name:'math',rev});
  const policy={name:'math',rev:tested.plugins[0].rev,on:true,exposure:'always',local:false,ask:false,allowed:['add'],grants:[a.id]};
  const saved=await allow('configurePlugin',policy);
  const first=await connect(a),second=await connect(b);
  const listed=async c=>(await c.listTools()).tools.some(t=>t.name==='plugins');
  const rest=async(k,action)=>fetch(O+'/rest/plugins',{method:'POST',headers:{authorization:'Bearer '+k.key,'content-type':'application/json'},body:JSON.stringify(action)}).then(r=>r.json());
  try{
    assert.equal(await listed(first),true);assert.equal(await listed(second),false);
    assert.match(first.getInstructions(),/math/);assert.doesNotMatch(second.getInstructions(),/math/);
    const add={action:'call',server:'math',tool:'add',args:{a:4,b:5}};
    const native=(await first.listTools()).tools.find(t=>t.name.startsWith('ext_math_add_'));
    assert.equal(native.inputSchema.properties.b.type,'number');
    const direct={name:native.name,arguments:add.args};
    assert.match(say(await first.callTool(direct)),/退出码 0[\s\S]*9/);
    assert.equal((await second.callTool(direct)).isError,true);
    assert.match((await first.readResource({uri:'toolone://session/plugins'})).contents[0].text,/math/);
    assert.match(say(await first.callTool({name:'plugins',arguments:add})),/退出码 0[\s\S]*9/);
    assert.equal((await rest(a,add)).ok,true);
    assert.equal((await rest(b,add)).ok,false);
    assert.equal((await rest(a,{...add,tool:'missing'})).ok,false);
    const demand=await allow('configurePlugin',{...policy,rev:saved.plugins[0].rev,exposure:'demand'});
    assert.equal(demand.plugins[0].mode,'demand');
    assert.doesNotMatch(JSON.stringify(await first.listTools()),/ext_math|\bmath\b/i);
    assert.equal((await first.callTool(direct)).isError,true);
    assert.equal((await rest(a,add)).ok,true);
    assert.equal((await rest(b,add)).ok,false);
    await allow('plugin',{name:'math',rev:demand.plugins[0].rev,on:false});
    assert.equal(await listed(first),false);
    assert.equal((await first.callTool(direct)).isError,true);
    assert.equal((await rest(a,add)).ok,false);
    assert.equal((await panel('configurePlugin',policy)).status,400);
  }finally{
    await first.close();await second.close();
    await panel('revoke',{id:a.id});await panel('revoke',{id:b.id});
    await panel('plugin',{name:'math',on:null});await panel('group',{id:'plugins',on:false});
  }
});
test('只有名单里的网站能跨站调用；可疑设置被拒绝', async () => {
  const pre = o => fetch(O + '/mcp', { method: 'OPTIONS', headers: { origin: o, 'access-control-request-method': 'POST' } });
  assert.equal((await pre('https://a.example')).status, 403);
  assert.equal((await pre('https://a.example')).headers.get('access-control-allow-origin'), null);
  assert.equal((await panel('origins', { text: 'https://a.example' })).status, 200); const r = await pre('https://a.example'); assert.equal(r.status, 204); assert.equal(r.headers.get('access-control-allow-origin'), 'https://a.example'); assert.equal((await pre('https://b.example')).headers.get('access-control-allow-origin'), null);
  for (const t of ['*', 'http://a.example', 'https://a.example/x']) assert.equal((await panel('origins', { text: t })).status, 400, t);
  for (const [n, b] of [['group', { id: 'constructor', on: true }], ['agent', { id: '__proto__', on: true }], ['addPlugins', { text: '{"x":{"command":"node","args":["main.mjs"]}}' }], ['addPlugins', { text: '{"a b":{"command":"x"}}' }], ['preset', { name: 'toString' }]]) assert.equal((await panel(n, b)).status, 400, n);
});
test('可以拒绝正在等待的连接请求', async () => {
  const reg = await (await fetch(O + '/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], token_endpoint_auth_method: 'none' }) })).json();
  const page = await (await fetch(O + '/authorize?' + new URLSearchParams({ client_id: reg.client_id, response_type: 'code', redirect_uri: reg.redirect_uris[0], code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' }))).text();
  const w = (await panel('state')).pairing[0]; assert.equal((await panel('refuse', { id: w.id })).state.pairing.length, 0);
  assert.equal((await fetch(O + '/pair', { method: 'POST', body: new URLSearchParams({ id: /name="id" value="([^"]+)"/.exec(page)[1], code: w.code }) })).status, 400); assert.match((await panel('state')).attempts[0].result, /你已拒绝/);
});
test('记录可以按助手筛选，体检能运行', async () => {
  const { data: d } = await panel('logs', { client: two.id }); assert.ok(d.logs.length && d.logs.every(l => l.client === two.id)); assert.ok(d.metrics.some(m => m.tool === '运行命令' && m.p95 >= 0));
  const { data: c } = await panel('doctor', {}); assert.ok(c.some(x => x.name === 'Node.js' && x.ok));
});

test('快速直连只接受面板实际地址和共享目录，凭据不落明文，无 OAuth 即可读取', async()=>{
  const options={name:'直连测试',days:7,root,resource:O+'/mcp'};
  for (const invalid of [{resource:'https://example.org/mcp'},{root:outside},{days:0},{days:365}])
    assert.equal((await panel('createDirect',{...options,...invalid})).status,400);
  assert.equal((await fetch(U+'/api/createDirect',{method:'POST',body:JSON.stringify(options)})).status,401);
  const {data:d,state}=await panel('createDirect',options);
  const secret=new URL(d.url).pathname.split('/')[2];
  assert.ok(secret.startsWith('tok1_')&&!JSON.stringify(state).includes(secret));
  assert.ok(!fs.readFileSync(path.join(data,'auth.json'),'utf8').includes(secret));
  const link=state.connections.find(c=>c.id===d.id);
  assert.equal(link.kind,'direct');
  assert.equal(link.perm.mode,'readonly');
  assert.deepEqual(link.perm.roots,[root]);
  assert.equal(link.until-link.created,7*86400);
  assert.equal((await fetch(d.url.replace('/mcp','/openapi.json'))).status,403);
  assert.equal((await fetch(O+'/mcp',{headers:{authorization:'Bearer '+secret}})).status,403);
  const client=new Client({name:'direct',version:'1'});
  await client.connect(new StreamableHTTPClientTransport(new URL(d.url)));
  const call=(name,args={})=>use({client},name,args);
  assert.match(await call('list_dir'),/a\.txt/);
  assert.match(await call('write_file',{path:'direct.txt',content:'x'}),/只读/);
  assert.ok(!(await client.listTools()).tools.some(t=>t.name==='run_command'));
  assert.doesNotMatch(client.getInstructions(), /run_command|ask_user|edit_files/);
  const prompt = await client.getPrompt({ name: 'workspace' });
  assert.match(prompt.messages[0].content.text, /仅可访问授权/);
  assert.doesNotMatch(prompt.messages[0].content.text, /run_command|ask_user|edit_files/);
  const progress = [];
  const steps = [{ tool: 'read_files', args: { files: [{ path: 'absent.txt' }] } }, { tool: 'list_dir' }];
  const b = await client.callTool({ name: 'batch', arguments: { steps, continue_on_error: true } }, undefined,
    { onprogress: p => progress.push([p.progress, p.total]) });
  assert.deepEqual(progress, [[1, 2], [2, 2]]);
  assert.equal(b.isError, true);
  assert.equal(b.structuredContent.failed, 1);
  assert.equal(b.structuredContent.skipped, 0);
  assert.equal((await panel('state')).pairing.length,0);
  await panel('client',{id:d.id,paused:true});
  assert.match(await call('list_dir'),/暂停/);
  await client.close();
  await panel('revoke',{id:d.id});
  assert.equal((await fetch(d.url)).status,401);
});
test('公网直连仅限生成时的地址，拒绝用同一密钥改写成本机链接',async()=>{
  const origin='https://direct.example.org';
  try{
    await panel('tunnel',{kind:'custom',customUrl:origin});
    const {data:d}=await panel('createDirect',{days:1,root,resource:origin+'/mcp'});
    assert.ok(d.url.startsWith(origin+'/k/'));
    assert.equal((await fetch(O+new URL(d.url).pathname)).status,401);
    await panel('tunnel',{kind:'none'});
    assert.equal((await panel('state')).connections.find(c=>c.id===d.id).stale,true);
    await panel('revoke',{id:d.id});
  }finally{await panel('tunnel',{kind:'none'});}
});
