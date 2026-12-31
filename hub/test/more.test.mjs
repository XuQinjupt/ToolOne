import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { root, base, data, put, get, has } from './setup.mjs';
process.env.TOOLONE_STARTUP = path.join(base, 'startup'); fs.mkdirSync(process.env.TOOLONE_STARTUP);
const { call } = await import('../tools.mjs');
const { approvals, questions, answer, reply } = await import('../jobs.mjs');
const { saveConfig } = await import('../config.mjs');
const { closeAll } = await import('../terminal.mjs');
const { closeDesktop } = await import('../desktop.mjs');
const { closePlugins, addPlugins, setPlugin, pluginState, probePlugin, configurePlugin } = await import('../plugins.mjs');
const { setAutostart, autostart } = await import('../health.mjs');
const run = async (t, a) => { const r = await call(t, a, 'Claude'); return (r.isError ? '错误 ' : '') + r.content.map(c => c.text ?? '<' + c.type + '>').join('\n'); };
const pause = ms => new Promise(r => setTimeout(r, ms));
after(() => { closeAll(); closeDesktop(); closePlugins(); });

test('常驻终端保留变量和目录，中文和报错正常', async () => {
  const open = async shell => /终端 (t\w+)/.exec(await run('terminal', { action: 'open', shell }))[1], send = (id, input) => run('terminal', { action: 'send', id, input });
  const [p, b, n] = await Promise.all(['powershell', 'bash', 'node'].map(open)); fs.mkdirSync(path.join(root, 'sub'));
  await send(p, '$x = "你好"\nSet-Location sub'); let s = await send(p, '"$x ✓"; (Get-Location).Path; function f { 7 }; f'); assert.match(s, /退出码 0/); assert.match(s, /你好 ✓/); assert.match(s, /sub/); assert.match(s, /7/);
  assert.match(await send(p, 'Get-Item 不存在'), /退出码 1[\s\S]*不存在/); assert.match(await send(p, 'cmd /c exit 5'), /退出码 5/); assert.match(await send(p, '$x'), /你好/);
  await send(b, 'y=汉字; cd sub'); s = await send(b, 'echo "$y"; pwd; false'); assert.match(s, /退出码 1/); assert.match(s, /汉字[\s\S]*sub/);
  await send(n, 'const z = 41; const fs2 = require("fs")'); assert.match(await send(n, 'z + 1'), /42/); assert.match(await send(n, 'await Promise.resolve("异步")\nconsole.log(await 5)'), /5/); assert.match(await send(n, 'throw new Error("坏")'), /退出码 1[\s\S]*坏/);
  assert.match(await run('terminal', { action: 'send', id: p, input: 'Remove-Item y.txt', wait: 0 }), /等待用户/); answer([...approvals.keys()][0], 'no');
  const j = /\[(j\w+)\]/.exec(await run('terminal', { action: 'send', id: p, input: 'Start-Sleep 30', wait: 0 }))[1]; assert.match(await send(p, '1'), /还没结束/); assert.match(await run('process', { action: 'stop', job: j }), /已停止/); assert.match(await send(p, '1'), /没有这个终端/);
  await run('terminal', { action: 'close', id: b });
});
test('直接运行 Node 源代码，能用项目里的模块', async () => {
  put('node_modules/mm/index.js', 'module.exports = "模块"');
  assert.match(await run('run_command', { shell: 'node', command: 'console.log(require("mm"), `"引号" $x`, process.cwd().endsWith("一"))' }), /模块 "引号" \$x true/);
  assert.match(await run('run_command', { shell: 'node', command: 'import fs from "node:fs";\nconst r = await Promise.resolve(3); console.log(r + typeof fs.readFileSync); process.exit(6)' }), /退出码 6[\s\S]*3function/);
});
test('并行检查：自动识别，汇总通过和失败', async () => {
  put('pj/package.json', JSON.stringify({ scripts: { lint: 'node -e "console.log(1)"', test: 'node -e "console.log(\'坏了\');process.exit(2)"' } }));
  const s = await run('run_checks', { path: 'pj' }); assert.match(s, /1 项没有通过/); assert.match(s, /✓ npm run lint/); assert.match(s, /✗ npm run test[\s\S]*坏了/);
  assert.match(await run('run_checks', { commands: [{ command: 'exit 0' }, { command: 'exit 0', shell: 'bash' }] }), /全部通过/); assert.match(await run('run_checks', {}), /没有识别到/);
});
test('Git 操作：拦下密钥，提交、分支，推送要确认', async () => {
  const g = (action, a = {}) => run('git_action', { action, path: 'repo', ...a }); put('repo/.env', 'A=1'); put('repo/a b.txt', '1'); assert.match(await g('init'), /退出码 0/);
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: path.join(root, 'repo') }); execFileSync('git', ['config', 'user.name', 't'], { cwd: path.join(root, 'repo') });
  assert.match(await g('add'), /可能含有密钥[\s\S]*\.env/); put('repo/.gitignore', '.env'); assert.match(await g('add'), /退出码 0/); assert.match(await g('commit', { message: '第一次 "提交"' }), /退出码 0/);
  assert.match(await run('git_inspect', { action: 'log', path: 'repo' }), /第一次 "提交"/); assert.match(await g('new_branch', { branch: 'feature/x' }), /退出码 0/); assert.match(await g('switch', { branch: '--orphan' }), /无效/);
  assert.match(await g('push', { branch: 'feature/x', wait: 0 }), /等待用户/); answer([...approvals.keys()][0], 'no');
  assert.match(await run('workspace_info', { path: 'repo' }), /feature\/x[\s\S]*第一次/);
});
test('大纲、系统信息', async () => {
  put('src/a.ts', 'export class Foo {\n  async bar(x: number) {\n    if (x) { }\n  }\n}\nexport const baz = async () => 1;\n'); put('src/b.py', 'class A:\n    def go(self):\n        pass\n'); put('src/c.md', '# 标题\n```\n# 不是\n```\n');
  const s = await run('outline', { paths: ['src', 'src/c.md'] }); assert.match(s, /1\texport class Foo/); assert.match(s, /2\t  async bar/); assert.doesNotMatch(s, /if \(x\)/); assert.match(s, /6\texport const baz/); assert.match(s, /def go/); assert.match(s, /# 标题/); assert.doesNotMatch(s, /不是/);
  const [o, d, f, i, pr, po] = await Promise.all([['overview'], ['disks'], ['folder_size', { path: 'src' }], ['file_info', { path: 'src/a.ts' }], ['processes', { query: 'node' }], ['ports']].map(([action, a]) => run('system_info', { action, ...a })));
  assert.match(o, /Windows[\s\S]*内存/); assert.match(d, /C:\\/); assert.match(f, /3 个文件/); assert.match(i, /SHA-256 [0-9a-f]{64}[\s\S]*LF/); assert.match(pr, /node/); assert.match(po, /\d+  /);
});
function zip(files) { // The smallest valid archive.
  const parts = [], dir = []; let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const n = Buffer.from(name), raw = Buffer.from(text), z = zlib.deflateRawSync(raw), h = Buffer.alloc(30), c = Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(8, 8); h.writeUInt32LE(zlib.crc32(raw), 14); h.writeUInt32LE(z.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(8, 10); c.writeUInt32LE(z.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
    parts.push(h, n, z); dir.push(c, n); at += 30 + n.length + z.length;
  }
  const d = Buffer.concat(dir), e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(Object.keys(files).length, 10); e.writeUInt32LE(d.length, 12); e.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, d, e]);
}
test('读取 Word、Excel、PPT 和超大文本', async () => {
  fs.writeFileSync(path.join(root, 'a.docx'), zip({ 'word/document.xml': '<w:document><w:body><w:p><w:pPr><w:pStyle w:val="1"/></w:pPr><w:r><w:t>标题</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">甲 &amp; </w:t></w:r><w:r><w:t>乙</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>一</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>二</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>' }));
  fs.writeFileSync(path.join(root, 'b.xlsx'), zip({ 'xl/workbook.xml': '<workbook><sheets><sheet name="成绩" sheetId="1" r:id="rId1"/></sheets></workbook>', 'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>', 'xl/sharedStrings.xml': '<sst><si><t>姓名</t></si></sst>', 'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><f>1+1</f><v>2</v></c></row></sheetData></worksheet>' }));
  fs.writeFileSync(path.join(root, 'c.pptx'), zip({ 'ppt/slides/slide10.xml': '<p><a:p><a:r><a:t>第十</a:t></a:r></a:p></p>', 'ppt/slides/slide2.xml': '<p><a:p><a:r><a:t>第二</a:t></a:r></a:p></p>' }));
  fs.writeFileSync(path.join(root, 'bad.docx'), 'x'.repeat(100));
  const s = await run('read_files', { files: ['a.docx', 'b.xlsx', 'c.pptx', 'bad.docx'].map(path => ({ path })) });
  assert.match(s, /# 标题[\s\S]*甲 & 乙[\s\S]*\| 一 \| 二 \|/); assert.match(s, /工作表 成绩[\s\S]*A1=姓名\tB1=2（公式 1\+1）/); assert.match(s, /第 2 页[\s\S]*第二[\s\S]*第 10 页[\s\S]*第十/); assert.match(s, /bad\.docx[\s\S]*不是新版 Office/);
  put('big.log', Array.from({ length: 200000 }, (_, i) => '第' + (i + 1) + '行 ' + 'x'.repeat(30)).join('\n')); const b = await run('read_files', { files: [{ path: 'big.log', start: 150000, end: 150002 }] }); assert.match(b, /150000\t第150000行/); assert.match(b, /150002\t/); assert.doesNotMatch(b, /150003\t/);
});
test('读取 PDF：显示页面并识别文字', async () => {
  const objs = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R 5 0 R]/Count 2>>', '<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 200]/Contents 4 0 R/Resources<</Font<</F 6 0 R>>>>>>', '<</Length 48>>stream\nBT /F 36 Tf 40 100 Td (HELLO 12345) Tj ET      \nendstream', '<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 200]>>', '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'];
  let s = '%PDF-1.4\n'; const at = objs.map((o, i) => { const p = s.length; s += (i + 1) + ' 0 obj' + o + 'endobj\n'; return p; }); const x = s.length; s += 'xref\n0 7\n0000000000 65535 f \n' + at.map(p => String(p).padStart(10, '0') + ' 00000 n \n').join('') + 'trailer<</Size 7/Root 1 0 R>>\nstartxref\n' + x + '\n%%EOF';
  fs.writeFileSync(path.join(root, 'd.pdf'), s); const r = await run('read_files', { files: [{ path: 'd.pdf', ocr: true }] }); assert.match(r, /共 2 页/); assert.match(r, /HELLO\s*12345/); assert.equal(r.match(/<image>/g).length, 2); fs.writeFileSync(path.join(root, 'e.pdf'), 'x'); assert.match(await run('read_files', { files: [{ path: 'e.pdf' }] }), /PDF 打不开/);
});
test('网页提问的等待、回答和取回', async () => {
  const s = await run('ask_user', { message: '请扫码', choices: ['扫好了', '不行'], wait: 0 }), j = /\[(j\w+)\]/.exec(s)[1]; assert.match(await run('ask_user', { message: '再问', wait: 0 }), /还没有得到回答/);
  reply([...questions.keys()][0], '扫好了：谢谢'); assert.match(await run('process', { action: 'read', job: j }), /用户回答：扫好了：谢谢/);
  saveConfig({ mode: 'readonly' }); assert.match(await run('ask_user', { message: '只读也能问', wait: 0 }), /运行中/); reply([...questions.keys()][0], null); saveConfig({ mode: 'auto' });
});
test('连续执行可以引用前一步结果，但不能塞进命令；拼错工具名有提示', async () => {
  const s = await run('batch', { steps: [{ tool: 'run_command', args: { command: 'echo 结果甲' } }, { tool: 'write_file', args: { path: 'r.txt', content: '得到：{{1}}' } }, { tool: 'run_command', args: { command: 'echo "{{1}}"' } }] });
  assert.equal(get('r.txt').trim(), '得到：结果甲'); assert.match(s, /\{\{1\}\}/); assert.match(await run('read_file', {}), /是不是 read_files/);
});
test('保护开关：关闭时拦住密钥和系统目录，打开后可读写，ToolOne 自己始终不开放', async () => {
  put('.env', 'KEY=1'); const sys = path.join(process.env.SystemRoot, 'win.ini'); saveConfig({ allFiles: true }); assert.match(await run('read_files', { files: [{ path: '.env' }] }), /已拦截/);
  const { blocked, vital } = await import('../paths.mjs'); assert.ok(blocked(sys, true));
  saveConfig({ unlocked: true }); assert.match(await run('read_files', { files: [{ path: '.env' }] }), /KEY=1/); assert.match(await run('edit_files', { edits: [{ path: '.env', old_text: 'KEY=1', new_text: 'KEY=2' }] }), /已修改/); assert.equal(get('.env'), 'KEY=2'); assert.equal(blocked(sys, true), '');
  assert.match(await run('read_files', { files: [{ path: path.join(data, 'config.json') }] }), /ToolOne 自身/); assert.equal(vital('C:\\'), true); saveConfig({ allFiles: false, unlocked: false }); assert.match(await run('read_files', { files: [{ path: '.env' }] }), /已拦截/);
  const k = 'sk-ant-' + 'a'.repeat(30); put('key.txt', k); assert.match(await run('read_files', { files: [{ path: 'key.txt' }] }), /已遮盖/); saveConfig({ mask: false }); assert.match(await run('read_files', { files: [{ path: 'key.txt' }] }), new RegExp(k)); saveConfig({ mask: true });
});
test('重复追加同样内容会被拦下', async () => { put('l.txt', '1\n'); await run('write_file', { path: 'l.txt', content: '2\n', mode: 'append' }); assert.match(await run('write_file', { path: 'l.txt', content: '2\n', mode: 'append' }), /刚追加过/); assert.equal(get('l.txt'), '1\n2\n'); });
test('派活：要先打开，说明完整传到，权限跟随模式', async () => {
  const fake = path.join(base, 'bin'); fs.mkdirSync(fake); fs.writeFileSync(path.join(fake, 'claude.cmd'), '@node "%~dp0fake.js" %*\r\n'); fs.writeFileSync(path.join(fake, 'fake.js'), 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log("收到",s,process.argv.slice(2).join(" ")))');
  process.env.PATH = fake + path.delimiter + process.env.PATH; const go = () => run('local_agents', { action: 'run', agent: 'claude', prompt: '写 "测试" & echo %PATH%\n第二行', model: 'haiku', wait: 40 });
  assert.match(await go(), /没有对你开放/); saveConfig({ groups: { agents: true } }); assert.match(await go(), /还没有打开/); saveConfig({ agents: { claude: true } });
  let s = await go(); assert.match(s, /收到 写 "测试" & echo %PATH%\n第二行/); assert.match(s, /acceptEdits --model haiku/); saveConfig({ mode: 'full' }); assert.match(await go(), /bypassPermissions/); saveConfig({ mode: 'auto' });
  assert.match(await run('local_agents', { action: 'run', agent: 'claude', prompt: 'x', model: 'a & b' }), /model 格式/); assert.match(await run('local_agents', { action: 'list' }), /claude  Claude Code  可用/);
});
test('外部插件：列出、查找、调用、出错提示', async () => {
  const file = path.join(import.meta.dirname, 'plugin.mjs'), own = path.join(import.meta.dirname, '..', 'main.mjs'); saveConfig({ groups: { plugins: true } });
  assert.throws(() => addPlugins(JSON.stringify({ me: { command: 'node', args: [own.toUpperCase(), '--stdio'] } })), /ToolOne 自己/); addPlugins(JSON.stringify({ other: { command: 'node', args: [path.join(base, 'extras', 'main.mjs')] } })); setPlugin('other', null); assert.match(await run('plugins', {}), /还没有添加/);
  addPlugins(JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [file] }, broken: { command: process.execPath, args: ['-e', 'console.error("起不来");process.exit(1)'] } } }));
  const rev = name => pluginState().find(x => x.name === name).rev;
  await assert.rejects(probePlugin('broken',rev('broken')), /连接失败/);
  await probePlugin('demo',rev('demo'));
  configurePlugin({name:'demo',rev:rev('demo'),on:true,ask:false,allowed:['add'],local:true,grants:[]},[]);
  const s = await run('plugins', { action: 'search', query: '相加' }); assert.match(s, /add：[\s\S]*"a"/); assert.doesNotMatch(s, /broken/); assert.match(await run('plugins', { action: 'call', server: 'demo', tool: 'add', args: { a: 2, b: 3 } }), /退出码 0[\s\S]*5/);
  assert.match(await run('plugins', { action: 'call', server: 'demo', tool: 'zzz' }), /未授权/); saveConfig({ mode: 'careful' }); assert.match(await run('plugins', { action: 'call', server: 'demo', tool: 'add', args: { a: 1, b: 1 }, wait: 0 }), /等待用户/); answer([...approvals.keys()][0], 'no'); saveConfig({ mode: 'auto' });
});
test('开机启动只在测试文件夹里写一个文件，可以删除', () => { assert.equal(autostart(), false); assert.throws(() => { setAutostart(true); if (!autostart()) throw new Error('x'); fs.readFileSync(path.join(process.env.TOOLONE_STARTUP, 'ToolOne.vbs')).readUInt16LE(0) === 0xfeff ? (() => { throw new Error('ok'); })() : 0; }, /ok/); setAutostart(false); assert.equal(autostart(), false); });
