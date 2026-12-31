import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { base, root, outside, put } from './setup.mjs';

const { config, saveConfig, scope, WIN, MAC, HUB, hide, DEFAULT_SHELL } = await import('../config.mjs');
const { available, call, schema } = await import('../tools.mjs');
const { blocked, within } = await import('../paths.mjs');
const run = async (name, args) => (await call(name, args, 'local')).content.map(c => c.text).join('\n');

test('私网在线不依赖 DNS 名，未授权读取与缺少命令分别提示',async()=>{
  const {tailscaleReport}=await import('../tunnel.mjs');
  assert.equal(tailscaleReport('Running').tailscale,true);
  assert.match(tailscaleReport('unknown',true).tailscaleNote,/无权/);
  assert.match(tailscaleReport('missing').tailscaleNote,/未找到/);
  assert.match(tailscaleReport('NeedsLogin').tailscaleNote,/需登录/);
  assert.equal(tailscaleReport('Stopped').tailscale,false);
});

test('全新 stdio 配置使用安装位置，不依赖当前目录，默认只读', async t => {
  const dir = path.join(base, '首次 使用');
  const client = new Client({ name: 'test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(HUB, 'main.mjs'), '--stdio'], cwd: outside, env: { TOOLONE_DATA: dir, TOOLONE_NO_DIALOG: '1' } });
  t.after(() => client.close());
  await client.connect(transport);
  const c = JSON.parse(fs.readFileSync(path.join(dir, 'config.json')));
  assert.deepEqual(c.roots, ['./workspace']);
  assert.equal(c.mode, 'readonly');
  assert.equal(c.aiLanguage, 'en');
  assert.match(client.getInstructions(), /read-only/);
  assert.equal(c.tunnel.auto, false);
  const r = await client.callTool({ name: 'workspace_info', arguments: {} });
  assert.match(r.content[0].text, /workspace/);
  assert.match((await client.callTool({ name: 'run_command', arguments: { command: 'echo x' } })).content[0].text, /Read-only/);
  assert.ok(client.getServerCapabilities().prompts);
  assert.deepEqual((await client.listPrompts()).prompts.map(p => p.name), ['workspace']);
  const prompt = await client.getPrompt({ name: 'workspace', arguments: { request: '检查目录' } });
  assert.match(prompt.messages[0].content.text, /检查目录/);
  assert.doesNotMatch(prompt.messages[0].content.text, /run_command|edit_files/);
  const { tools } = await client.listTools();
  assert.equal(tools.find(t => t.name === 'list_dir').inputSchema.additionalProperties, false);
  for (const name of ['run_command', 'process', 'run_checks', 'batch']) assert.equal(tools.find(t => t.name === name).outputSchema.type, 'object');
  for (const [name, args] of [['list_dir', { dirPath: 'wrong' }], ['read_files', { files: [{ path: 'x', startLine: 1 }] }]]) {
    const bad = await client.callTool({ name, arguments: args });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /dirPath|startLine/);
  }
  for (let attempt=0;attempt<5;attempt++) {
    const progress = [];
    const b = await client.callTool({ name: 'batch', arguments: { steps: [{ tool: 'list_dir' }, { tool: 'list_dir' }] } },
      undefined, { onprogress: p => progress.push(p.progress) });
    assert.equal(b.structuredContent.status, 'ok');
    assert.deepEqual(progress, [1, 2]);
    assert.deepEqual(JSON.parse(b.content.at(-1).text), b.structuredContent);
  }
  if (!WIN) assert.equal(fs.statSync(path.join(dir, 'config.json')).mode & 0o077, 0);
});

test('两个独立 stdio 服务共享目录，同一原始版本只能成功写一次', async t => {
  const dir = path.join(base, 'multi-data'), project = path.join(base, 'multi-project');
  fs.mkdirSync(dir); fs.mkdirSync(project);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ roots: [project], mode: 'auto' }));
  fs.writeFileSync(path.join(project, 'shared.txt'), 'base');
  const clients = await Promise.all(['writer-one', 'writer-two'].map(async name => {
    const client = new Client({ name, version: '1' });
    t.after(() => client.close());
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(HUB, 'main.mjs'), '--stdio'],
      cwd: outside, env: { TOOLONE_DATA: dir, TOOLONE_NO_DIALOG: '1' } }));
    await client.listTools();
    return client;
  }));
  const read = async client => (await client.callTool({ name: 'read_files', arguments: { files: [{ path: 'shared.txt' }] } })).structuredContent.versions[0].sha256;
  const old = await read(clients[0]);
  const editing = clients[0].callTool({ name: 'edit_files', arguments: {
    edits: [{ path: 'shared.txt', old_text: 'base', new_text: 'first', expectedSha256: old }],
    verify: { command: WIN ? 'Start-Sleep 2' : 'sleep 2' } } });
  for (let i = 0; i < 100 && fs.readFileSync(path.join(project, 'shared.txt'), 'utf8') !== 'first'; i++)
    await new Promise(resolve => setTimeout(resolve, 20));
  const write = () => clients[1].callTool({ name: 'write_file', arguments: { path: 'shared.txt', content: 'second', mode: 'overwrite', expectedSha256: old } });
  const busy = await write();
  assert.equal(busy.isError, true);
  assert.match(busy.content[0].text, /另一个 ToolOne/);
  const first = await editing;
  assert.ok(!first.isError, first.content[0].text);
  assert.match((await write()).content[0].text, /版本冲突/);
  assert.equal(fs.readFileSync(path.join(project, 'shared.txt'), 'utf8'), 'first');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'writers')), []);
});

test('真实 stdio 重启后找回任务和写入回执，输出按需保存，历史不能停止', async t => {
  const dir = path.join(base, 'restart-data'), project = path.join(base, 'restart-project');
  fs.mkdirSync(dir); fs.mkdirSync(project);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ roots: [project], mode: 'auto' }));
  const connect = async name => {
    const c = new Client({ name, version: '1' });
    t.after(() => c.close());
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(HUB, 'main.mjs'), '--stdio'],
      cwd: outside, env: { TOOLONE_DATA: dir, TOOLONE_NO_DIALOG: '1' } }));
    await c.listTools();
    return c;
  };
  const first = await connect('history-a');
  const write = { name: 'write_file', arguments: { path: 'journal.txt', content: 'once', mode: 'append', idempotencyKey: 'restart-test' } };
  const receipt = (await first.callTool(write)).structuredContent;
  const run = args => first.callTool({ name: 'run_command', arguments: { shell: 'node', ...args } });
  const secret = 'tok1_' + 'x'.repeat(43);
  const saved = (await run({ command: 'console.log("history-ok ' + secret + '")', saveOutput: true })).structuredContent;
  const privateJob = (await run({ command: 'console.log("do-not-persist")' })).structuredContent;
  assert.equal(saved.persisted, true);
  assert.equal(privateJob.saveOutput, false);
  assert.equal((await run({ command: 'console.log("x")', stdin: 'hello', saveOutput: true })).isError, true);
  await first.close();
  const history = path.join(dir, 'jobs');
  const files = fs.readdirSync(history);
  assert.equal(files.length, 2);
  for (const file of files) {
    const bytes = fs.readFileSync(path.join(history, file), 'utf8');
    assert.ok(!bytes.includes(secret) && !bytes.includes('do-not-persist') && !bytes.includes('console.log'));
  }
  const second = await connect('history-a');
  const again = (await second.callTool(write)).structuredContent;
  assert.equal(again.replayed, true);
  assert.equal(again.changeId, receipt.changeId);
  assert.equal(fs.readFileSync(path.join(project, 'journal.txt'), 'utf8'), 'once');
  const read = (c, job, action = 'read') => c.callTool({ name: 'process', arguments: { action, job } });
  const found = (await read(second, saved.job)).structuredContent;
  assert.equal(found.jobs[0].archived, true);
  assert.equal(found.jobs[0].exitCode, 0);
  assert.match(found.page.output, /history-ok.*已遮盖/);
  assert.equal((await read(second, privateJob.job)).structuredContent.page.output, '');
  assert.equal((await read(second, saved.job, 'stop')).isError, true);
  const other = await connect('history-b');
  assert.equal((await read(other, saved.job)).isError, true);
  const file = path.join(history, files.find(f => f.endsWith(saved.job + '.json')));
  const record = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify({ ...record, status: 'running', pid: 0, ended: null, code: null }));
  const interrupted = await read(second, saved.job);
  assert.equal(interrupted.structuredContent.jobs[0].state, 'interrupted');
  assert.equal(interrupted.isError, true);
  fs.writeFileSync(file, '{');
  assert.equal((await read(second, saved.job)).isError, true);
});

test('批量调用取消、超时后跳过剩余写入，进度令牌可为零', async () => {
  const control = new AbortController(), steps = [{ tool: 'list_dir' }, { tool: 'write_file', args: { path: 'never.txt', content: 'x' } }];
  const seen = [];
  const r = await call('batch', { steps }, 'local', undefined, { signal: control.signal, _meta: { progressToken: 0 },
    sendNotification: async n => { seen.push(n.params.progressToken); control.abort(); } });
  assert.deepEqual(seen, [0]);
  assert.equal(r.structuredContent.status, 'incomplete');
  assert.equal(r.structuredContent.skipped, 1);
  assert.equal(r.isError, true);
  assert.equal(fs.existsSync(path.join(root, 'never.txt')), false);
  const timeout = await call('batch', { steps }, 'local', Date.now());
  assert.equal(timeout.structuredContent.skipped, 2);
  assert.equal(timeout.isError, true);
});

test('文件夹连接不暴露全局记录、共享备忘录或其他任务', async () => {
  put('child/hello.txt', 'ok');
  await run('write_file', { path: 'private-name.js', content: 'a' });
  await run('notes', { action: 'replace', text: 'not-for-child' });
  await scope.run({ grant: 'limited', perm: () => ({ roots: [path.join(root, 'child')] }) }, async () => {
    assert.doesNotMatch(await run('workspace_info', {}), /private-name|not-for-child/);
    assert.doesNotMatch(await run('undo', {action: 'list'}), /private-name/);
    assert.match(await run('notes', { action: 'read' }), /仅限/);
    assert.match(await run('write_file', { path: 'inner.js', content: 'x' }), /已新建/);
    assert.match(await run('undo', {action: 'list'}), /inner.js/);
  });
  assert.ok(!hide('https://host/k/tok1_' + 'a'.repeat(43) + '/mcp').includes('tok1_'));
});

test('端口冲突返回失败而非误认已有实例', () => {
  const dir = path.join(base, 'badconfig');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({port: 28965, panelPort: 28965}));
  const r = spawnSync(process.execPath, [path.join(HUB,'main.mjs')], { env: { ...process.env, TOOLONE_DATA: dir }, timeout: 8000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr.toString(), /不同的有效端口号/);
});

test('MCP 端口被占用时不会把自己刚开的面板当作另一个实例', async t => {
  const listen = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => resolve(s)); });
  const busy = await listen(), free = await listen();
  t.after(() => busy.close());
  const panelPort = free.address().port;
  await new Promise(done => free.close(done));
  const dir = path.join(base, 'occupied');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port: busy.address().port, panelPort }));
  const r = spawnSync(process.execPath, [path.join(HUB, 'main.mjs')], { env: { ...process.env, TOOLONE_DATA: dir }, timeout: 8000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr.toString(), /被其他程序占用/);
});

test('文件写入排队期间收回权限后不能继续写', async () => {
  const { exclusive } = await import('../files.mjs');
  let release;
  const busy = exclusive(() => new Promise(done => { release = done; }));
  await Promise.resolve();
  const write = run('write_file', { path: 'late.txt', content: 'x' });
  saveConfig({ mode: 'readonly' });
  release();
  await busy;
  assert.match(await write, /权限已经更改/);
  assert.equal(fs.existsSync(path.join(root, 'late.txt')), false);
  saveConfig({ mode: 'auto' });
});

test('平台能力和默认命令与声明一致', async () => {
  const list = available();
  assert.equal(schema(list.find(t => t.name === 'run_command')).properties.shell.default, DEFAULT_SHELL);
  assert.match(await run('run_command', {command: 'echo portable-ok'}), /退出码 0[\s\S]*portable-ok/);
  if (WIN) return;
  assert.equal(DEFAULT_SHELL, 'bash');
  assert.equal(within('/tmp/A', '/tmp/a'), false);
  assert.ok(blocked('/Users/test/Library/Keychains/a'));
  assert.ok(blocked('/Users/test/.zshrc', true));
  assert.ok(blocked('/Applications/test', true));
  assert.match(await run('system_info', {action: 'overview'}), /内存/);
  if (MAC) assert.match(await run('system_info', {action: 'overview'}), /macOS/);
  const id = /终端 (t\w+)/.exec(await run('terminal', { action: 'open' }))[1];
  try {
    await run('terminal', { action: 'send', id, input: 'x=42' });
    assert.match(await run('terminal', { action: 'send', id, input: 'echo "$x"' }), /42/);
  } finally { await run('terminal', {action:'close', id}); }
  saveConfig({ groups: {desktop: true} });
  assert.equal(config().groups.desktop, false);
  assert.ok(!available().some(t => t.name === 'desktop'));
});
