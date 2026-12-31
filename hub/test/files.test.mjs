import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { root, outside, data, put, get, has, setConfig } from './setup.mjs';
const { call } = await import('../tools.mjs');
const { checkRoot, blocked, vital } = await import('../paths.mjs');
const { saveConfig } = await import('../config.mjs');
const run = async (t, a) => { const r = await call(t, a, 'Claude'); return { bad: !!r.isError, text: r.content.map(c => c.text ?? '[' + c.type + ']').join('\n'), content: r.content }; };
const ok = async (t, a) => { const r = await run(t, a); assert.equal(r.bad, false, r.text); return r.text; };
const no = async (t, a, re) => { const r = await run(t, a); assert.equal(r.bad, true, '应当失败：' + r.text); assert.match(r.text, re); return r.text; };

test('持久写入回执按授权隔离，同键并发只追加一次；冲突和撤销拒绝重放', async () => {
  const { scope } = await import('../config.mjs');
  const a = { path: 'receipt.txt', mode: 'append', content: 'once', idempotencyKey: 'private-unique-request' };
  const send = (args, grant = 'alpha') => scope.run({ grant }, () => call('write_file', args, 'same'));
  const [first, replay] = await Promise.all([send(a), send(a)]);
  assert.equal(first.structuredContent.replayed, false);
  assert.equal(replay.structuredContent.replayed, true);
  assert.equal(replay.structuredContent.changeId, first.structuredContent.changeId);
  assert.equal(get(a.path), 'once');
  assert.equal((await send({ ...a, content: 'different' })).isError, true);
  const second = await send(a, 'beta');
  assert.equal(second.structuredContent.replayed, false);
  assert.equal(get(a.path), 'onceonce');
  assert.equal((await send(a)).isError, true);
  await ok('undo', { action: 'revert', id: second.structuredContent.changeId });
  assert.equal((await send(a, 'beta')).isError, true);
  assert.equal(get(a.path), 'once');
  for (const f of fs.readdirSync(path.join(data, 'receipts')))
    assert.doesNotMatch(getReceipt(f), /private-unique-request|once/);
  function getReceipt(f) { return fs.readFileSync(path.join(data, 'receipts', f), 'utf8'); }
});

test('已写入但回执不完整时阻止二次执行', async () => {
  const args = { path: 'pending.txt', mode: 'append', idempotencyKey: 'pending', content: 'x' };
  const r = await call('write_file', args, 'test');
  const record = path.join(data, 'changes', r.structuredContent.changeId + '.json');
  const previous = fs.readFileSync(record);
  try {
    fs.writeFileSync(record, '{');
    const retry = await call('write_file', args, 'test');
    assert.equal(retry.isError, true);
    assert.match(retry.content[0].text, /结果未确认/);
    assert.equal(get('pending.txt'), 'x');
  } finally { fs.writeFileSync(record, previous); }
});

test('版本基于完整原始字节，过期覆盖和跨文件编辑不写入，失败后可重试', async () => {
  const { sha } = await import('../config.mjs');
  const raw = Buffer.from('\ufeff甲\r\n乙\r\n');
  put('ver-a.txt', raw); put('ver-b.txt', 'abc');
  const r = await call('read_files', { files: [{ path: 'ver-a.txt', end: 1 }] }, 'Claude');
  const expectedSha256 = r.structuredContent.versions[0].sha256;
  assert.equal(expectedSha256, sha(raw));
  const edits = [{ path: 'ver-b.txt', old_text: 'abc', new_text: 'def', expectedSha256: sha('abc') },
    { path: 'ver-a.txt', old_text: '甲', new_text: '丙', expectedSha256 }];
  const args = { edits, idempotencyKey: 'edit-version' };
  put('ver-a.txt', '甲 Changed');
  await no('edit_files', args, /版本冲突/);
  await no('write_file', { path: 'ver-a.txt', mode: 'overwrite', content: 'x', expectedSha256 }, /版本冲突/);
  assert.equal(get('ver-b.txt'), 'abc'); assert.equal(get('ver-a.txt'), '甲 Changed');
  put('ver-a.txt', raw);
  const done = await call('edit_files', args, 'Claude');
  assert.equal(done.structuredContent.versions.length, 2);
  assert.equal((await call('edit_files', args, 'Claude')).structuredContent.replayed, true);
  assert.equal(get('ver-b.txt'), 'def');
});

test('检查过程中外部写入不会被自动回滚覆盖', async () => {
  const files = await import('../files.mjs');
  put('race.txt', 'old');
  await assert.rejects(files.edit('local', { edits: [{ path: 'race.txt', old_text: 'old', new_text: 'mine' }] },
    async () => { put('race.txt', 'theirs'); throw new Error('check failed'); }), /保留后来被改动/);
  assert.equal(get('race.txt'), 'theirs');
});

test('新建、覆盖、追加并逐次撤销', async () => {
  await ok('write_file', { path: '子/a.txt', content: '一\n' });
  await no('write_file', { path: '子/a.txt', content: 'x' }, /已存在/);
  await ok('write_file', { path: '子/a.txt', content: '二\n', mode: 'overwrite' });
  await ok('write_file', { path: '子/a.txt', content: '三\n', mode: 'append' });
  assert.equal(get('子/a.txt'), '二\n三\n');
  await ok('undo', { action: 'revert' }); assert.equal(get('子/a.txt'), '二\n');
  await ok('undo', { action: 'revert' }); assert.equal(get('子/a.txt'), '一\n');
  await ok('undo', { action: 'revert' }); assert.equal(has('子'), false);
  assert.match(await ok('undo', {}), /已撤销/);
});
test('多文件修改要么全成要么全不改', async () => {
  put('m1.js', 'const a=1;\n'); put('m2.js', 'const b=2;\n');
  await no('edit_files', { edits: [{ path: 'm1.js', old_text: 'a=1', new_text: 'a=9' }, { path: 'm2.js', old_text: '没有', new_text: 'x' }] }, /找不到/);
  assert.equal(get('m1.js'), 'const a=1;\n');
  await ok('edit_files', { edits: [{ path: 'm1.js', old_text: 'a=1', new_text: 'a=9' }, { path: 'm1.js', old_text: 'a=9', new_text: 'a=10' }, { path: 'm2.js', old_text: 'b=2', new_text: 'b=$&3' }] });
  assert.equal(get('m1.js'), 'const a=10;\n'); assert.equal(get('m2.js'), 'const b=$&3;\n');
});
test('verify 失败自动还原，成功则保留', async () => {
  put('v.txt', 'good');
  const edits = [{ path: 'v.txt', old_text: 'good', new_text: 'bad' }];
  await no('edit_files', { edits, verify: { command: process.platform === 'win32' ? 'if((gc v.txt) -ne "good"){exit 3}' : 'grep -q good v.txt || exit 3' } }, /自动还原[\s\S]*退出码 3/);
  assert.equal(get('v.txt'), 'good');
  await ok('edit_files', { edits, verify: { command: 'exit 0' } }); assert.equal(get('v.txt'), 'bad');
});
test('换行、BOM、编码保持不变', async () => {
  put('crlf.txt', '\ufeffa\r\nb  \r\nc\r\n');
  await ok('edit_files', { edits: [{ path: 'crlf.txt', old_text: 'a\nb\n', new_text: 'A\nB\n' }] });
  assert.equal(get('crlf.txt'), '\ufeffA\r\nB\r\nc\r\n');
  fs.writeFileSync(path.join(root, 'u16.txt'), Buffer.from('\ufeff中文\n', 'utf16le'));
  await ok('edit_files', { edits: [{ path: 'u16.txt', old_text: '中文', new_text: '汉字' }] });
  assert.equal(fs.readFileSync(path.join(root, 'u16.txt')).toString('utf16le'), '\ufeff汉字\n');
  fs.writeFileSync(path.join(root, 'gbk.txt'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]));
  assert.match(await ok('read_files', { files: [{ path: 'gbk.txt' }] }), /中文/);
  await no('edit_files', { edits: [{ path: 'gbk.txt', old_text: '中', new_text: 'x' }] }, /GBK/);
});
test('匹配不唯一时停止，并给出相近的行', async () => {
  put('d.txt', 'x\nx\n  foo(1)\n');
  await no('edit_files', { edits: [{ path: 'd.txt', old_text: 'x', new_text: 'y' }] }, /2 处/);
  await no('edit_files', { edits: [{ path: 'd.txt', old_text: 'foo(1)\nbar', new_text: 'y' }] }, /3\t {2}foo/);
  await ok('edit_files', { edits: [{ path: 'd.txt', old_text: 'x', new_text: 'y', replace_all: true }] });
  assert.equal(get('d.txt'), 'y\ny\n  foo(1)\n');
});
test('移动、复制、删除不覆盖且可撤销', async () => {
  put('o/1.txt', '1'); put('o/2.txt', '2');
  await no('manage_files', { operations: [{ action: 'move', path: 'o/1.txt', to: 'o/3.txt' }, { action: 'move', path: 'o/3.txt', to: 'o/2.txt' }] }, /目标已存在/);
  assert.equal(get('o/1.txt'), '1');
  await ok('manage_files', { operations: [{ action: 'copy', path: 'o', to: 'o2' }, { action: 'delete', path: 'o' }] });
  assert.equal(has('o'), false); assert.equal(get('o2/2.txt'), '2');
  await ok('undo', { action: 'revert' });
  assert.equal(get('o/2.txt'), '2'); assert.equal(has('o2'), false);
  await ok('manage_files', { operations: [{ action: 'move', path: 'o/1.txt', to: '新/1.txt' }] }); await ok('undo', { action: 'revert' }); assert.equal(get('o/1.txt'), '1'); assert.equal(has('新'), false);
  await no('manage_files', { operations: [{ action: 'delete', path: '.' }] }, /共享文件夹本身/);
  await no('manage_files', { operations: [{ action: 'move', path: 'o', to: 'o/x' }] }, /自己里面/);
});
test('后来又改过时不会被撤销覆盖', async () => {
  await ok('write_file', { path: 'c.txt', content: '1' }); put('c.txt', '用户改的');
  await no('undo', { action: 'revert' }, /又被改过/); assert.equal(get('c.txt'), '用户改的');
  await ok('undo', { action: 'revert', force: true }); assert.equal(has('c.txt'), false);
});
test('拒绝共享范围以外和特殊路径', async () => {
  fs.writeFileSync(path.join(outside, 's.txt'), 'secret');
  fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
  for (const p of ['../outside/s.txt', path.join(outside, 's.txt'), 'link/s.txt', 'link/new.txt', ...(process.platform === 'win32' ? ['a.txt:x', '\\\\?\\C:\\x', '//server/x', 'C:x', 'NUL', 'con.txt', 'a./b'] : ['//server/x']), root + ' 二/x.txt', 'a\u202eb'])
    for (const [t, a] of [['read_files', { files: [{ path: p }] }], ['write_file', { path: p, content: 'x', mode: 'overwrite' }]]) assert.equal((await run(t, a)).bad, true, t + ' ' + p);
  assert.equal(fs.readFileSync(path.join(outside, 's.txt'), 'utf8'), 'secret'); assert.equal(fs.readdirSync(outside).length, 1);
  await no('manage_files', { operations: [{ action: 'delete', path: 'link' }] }, /链接|范围|共享/);
  assert.equal((await ok('search', { query: 'secret' })).includes('s.txt'), false);
  await no('search', { query: 'x', path: '..' }, /不在共享/);
});
test('密钥文件和 ToolOne 自身受保护', async () => {
  put('.env', 'K=needle'); put('.env.example', 'K=needle'); put('.ssh/id_rsa', 'needle'); put('.git/hooks/x', 'needle'); put('k.pem', 'needle');
  for (const p of ['.env', '.ENV', '.ssh/id_rsa', 'k.pem']) await no('read_files', { files: [{ path: p }] }, /已拦截/);
  await no('write_file', { path: '.git/hooks/pre-commit', content: 'x' }, /已拦截/);
  const s = await ok('search', { query: 'needle' }); assert.match(s, /\.env\.example/); assert.match(s, /1 处匹配/);
  assert.throws(() => checkRoot(data), /不能共享/); if (process.platform === 'win32') { assert.throws(() => checkRoot('C:\\'), /范围太大/); assert.throws(() => checkRoot(process.env.SystemRoot), /系统/);
  assert.throws(() => checkRoot(process.env.USERPROFILE), /范围太大/); } else assert.throws(() => checkRoot('/'), /范围太大/);
  put('s.json', '{"bearerToken": "abcdefghij0123456789", "name": "abcdefghij0123456789"}'); const j = await ok('read_files', { files: [{ path: 's.json' }] }); assert.match(j, /"bearerToken": "\[已遮盖密钥\]", "name": "abcdefghij/);
  put('t.txt', 'token=ghp_' + 'a'.repeat(36) + '\nb\n');
  assert.doesNotMatch(await ok('read_files', { files: [{ path: 't.txt' }] }), /ghp_a/);
  await no('write_file', { path: 't.txt', mode: 'overwrite', content: 'token=[已遮盖密钥]\nc\n' }, /遮盖标记/);
  await ok('edit_files', { edits: [{ path: 't.txt', old_text: 'b\n', new_text: 'c\n' }] }); assert.match(get('t.txt'), /ghp_a/);
});
test('读取分页、图片、二进制', async () => {
  put('big.txt', Array.from({ length: 30000 }, (_, i) => 'line ' + (i + 1)).join('\n'));
  const next = /start: (\d+)/.exec(await ok('read_files', { files: [{ path: 'big.txt' }] }))[1];
  assert.match(await ok('read_files', { files: [{ path: 'big.txt', start: +next, end: +next }] }), new RegExp(next + '\\tline ' + next + '\\n'));
  const { default: sharp } = await import('sharp');
  put('i.png', await sharp({ create: { width: 1, height: 1, channels: 3, background: 'white' } }).png().toBuffer());
  assert.equal((await run('read_files', { files: [{ path: 'i.png' }] })).content[1].type, 'image');
  put('invalid.png', Buffer.from('89504e470d0a1a0a00', 'hex'));
  const invalid = await call('read_files', { files: [{ path: 'invalid.png' }] }, 'Claude');
  assert.equal(invalid.isError, true);
  assert.equal(invalid.structuredContent.items[0].error.code, 'IMAGE_INVALID');
  assert.equal(invalid.content.some(c => c.type === 'image'), false);
  put('b.bin', Buffer.from([1, 0, 2])); await no('read_files', { files: [{ path: 'b.bin' }] }, /二进制/);
  const two = await ok('read_files', { files: [{ path: '不存在' }, { path: 'big.txt', end: 1 }] }); assert.match(two, /文件不存在[\s\S]*line 1/);
});
test('搜索：通配、正则、上下文、失控正则会被终止', { timeout: 60000 }, async () => {
  put('src/x/a.ts', '1\nfoo(bar)\n3\n'); put('src/b.css', 'foo(bar)'); put('node_modules/z.ts', 'foo(bar)');
  const s = await ok('search', { query: 'foo(', glob: 'src/**/*.{ts,js}', context: 1 }); assert.match(s, /1- 1\n {2}2: foo\(bar\)\n {2}3- 3/); assert.match(s, /1 处匹配/);
  assert.match(await ok('search', { query: 'A.TS', names: true }), /src\/x\/a\.ts/);
  await no('search', { query: '(', regex: true }, /正则/);
  put('evil.txt', 'a'.repeat(60) + '!');
  await no('search', { query: '^(a+)+$', regex: true, path: 'evil.txt' }, /超过 4 秒/);
});
test('只读与暂停', async () => {
  saveConfig({ mode: 'readonly' });
  await no('write_file', { path: 'r.txt', content: 'x' }, /只读/); await no('run_command', { command: 'echo 1' }, /只读/);
  assert.match((await run('batch', { steps: [{ tool: 'list_dir' }, { tool: 'write_file', args: { path: 'r.txt', content: 'x' } }] })).text, /只读/); assert.equal(has('r.txt'), false);
  await ok('list_dir', {});
  saveConfig({ mode: 'auto', paused: true }); await no('list_dir', {}, /暂停/);
  fs.writeFileSync(path.join(data, 'config.json'), '{坏'); await new Promise(r => setTimeout(r, 30));
  assert.equal((await run('write_file', { path: 'r.txt', content: 'x' })).bad, true);
  setConfig({ mode: 'auto' });
});
