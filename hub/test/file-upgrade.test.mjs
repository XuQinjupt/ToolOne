import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { data, root, put, get } from './setup.mjs';

const { call, mcpServer } = await import('../tools.mjs');
const { scope, config } = await import('../config.mjs');
const run = (name, args) => call(name, args, 'file-upgrade');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const ok = result => {
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  return result.structuredContent;
};
const edit = (file, old_text, new_text, extra = {}) => ({ path: file, old_text, new_text, ...extra });

test('预演无写入，旧配置不迁移，同一个键可随后提交；提交后撤销', async () => {
  // Match server startup. With an external test key the first config read initializes the vault.
  config();
  put('plan.txt', 'max=2\n');
  const file = path.join(root, 'plan.txt'), configFile = path.join(data, 'config.json');
  const configBefore = fs.readFileSync(configFile);
  const dataBefore = fs.readdirSync(data).filter(n => n !== 'activity.jsonl').sort();
  const modified = fs.statSync(file).mtimeMs;
  const args = { idempotencyKey: 'preview-key', edits: [edit('plan.txt', 'max=2', 'max=4', { matchMode: 'exact' })] };
  const r = await scope.run({ grant: 'readonly', perm: () => ({ mode: 'readonly' }) },
    () => run('edit_files', { ...args, dryRun: true }));
  const preview = ok(r);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.applied, false);
  assert.equal(preview.keyUnused, true);
  assert.ok(!Object.hasOwn(preview, 'changeId'));
  assert.equal(preview.files[0].beforeSha256, sha('max=2\n'));
  assert.equal(preview.files[0].afterSha256, sha('max=4\n'));
  assert.equal(fs.statSync(file).mtimeMs, modified);
  assert.equal(get('plan.txt'), 'max=2\n');
  assert.deepEqual(fs.readFileSync(configFile), configBefore);
  assert.deepEqual(fs.readdirSync(data).filter(n => n !== 'activity.jsonl').sort(), dataBefore);
  assert.equal((await run('edit_files', { ...args, dryRun: true, verify: { command: 'echo never-run' } })).isError, true);
  assert.equal((await run('edit_files', { ...args, dryRun: 'true' })).isError, true);
  const commit = ok(await run('edit_files', {
    ...args, edits: [{ ...args.edits[0], expectedSha256: preview.files[0].beforeSha256 }]
  }));
  assert.equal(commit.applied, true);
  assert.equal(commit.versions[0].sha256, preview.files[0].afterSha256);
  assert.equal(get('plan.txt'), 'max=4\n');
  assert.equal((await run('undo', { action: 'revert', id: commit.changeId })).isError, undefined);
  assert.equal(get('plan.txt'), 'max=2\n');
});

test('严格换行、唯一尾空白回退、非重叠全量替换', async () => {
  put('repeat.txt', 'aa \r\naa \r\naa \r\nEND\r\n');
  const ambiguous = { edits: [edit('repeat.txt', 'aa\naa', 'XX', { replace_all: true })] };
  for (const dryRun of [true, false]) assert.equal((await run('edit_files', { ...ambiguous, dryRun })).isError, true);
  assert.equal(get('repeat.txt'), 'aa \r\naa \r\naa \r\nEND\r\n');
  assert.equal((await run('edit_files', { dryRun: true, edits: [
    edit('repeat.txt', 'aa \nEND', 'bad', { matchMode: 'exact' })
  ] })).isError, true);
  put('literal-repeat.txt', 'aaa');
  const r = ok(await run('edit_files', { edits: [edit('literal-repeat.txt', 'aa', '$&', { replace_all: true })] }));
  assert.equal(r.files[0].replacements, 1);
  assert.equal(get('literal-repeat.txt'), '$&a');
});

test('公共缩进允许层级变化，空白目标和混合缩进被拒绝', async () => {
  put('indent.txt', 'block\n  one\n    two\n  three\nend\n');
  assert.equal((await run('edit_files', { dryRun: true, edits: [edit('indent.txt', '  ', 'X', { matchMode: 'indent' })] })).isError, true);
  assert.equal((await run('edit_files', { dryRun: true, edits: [edit('indent.txt', 'one\n \ttwo\nthree', 'X', { matchMode: 'indent' })] })).isError, true);
  const r = ok(await run('edit_files', { edits: [edit('indent.txt', 'one\n  two\nthree', 'one\n  new\nthree', { matchMode: 'indent' })] }));
  assert.equal(r.files[0].edits[0].matchedBy, 'indent');
  assert.equal(get('indent.txt'), 'block\n  one\n    new\n  three\nend\n');
});

test('同文件按输入顺序编辑，预演摘要截断与位点一致', async () => {
  const original = Array.from({ length: 50 }, (_, i) => '删除 ' + i).join('\n');
  put('many.txt', original);
  const staged = ok(await run('edit_files', { dryRun: true, edits: [
    edit('many.txt', original, 'one'), edit('many.txt', 'one', 'two')
  ] }));
  assert.deepEqual(staged.files[0].edits.map(x => x.index), [1, 2]);
  assert.equal(staged.files[0].diffTruncated, true);
  assert.match(staged.files[0].diff, /省略/);
  assert.equal(staged.files[0].afterSha256, sha('two'));
  assert.equal(get('many.txt'), original);
});

test('目录额度只在还有真实项目时标记截断', async () => {
  for (let i = 0; i < 500; i++) put('tree/' + i + '.txt', '甲');
  const first = ok(await run('list_dir', { path: 'tree' }));
  assert.equal(first.returned, 500);
  assert.equal(first.truncated, false);
  assert.equal(first.entries[0].sizeBytes, 3);
  put('tree/last.txt', '末');
  const more = ok(await run('list_dir', { path: 'tree' }));
  assert.equal(more.returned, 500);
  assert.equal(more.truncated, true);
  assert.equal(more.reason, 'limit');
});

test('混合读取保留索引，截断和原始版本一致；整批无成功时失败', async () => {
  const value = '字'.repeat(4100) + '\n下一行\n';
  put('long.txt', value);
  const r = await run('read_files', { files: [{ path: 'long.txt', end: 1 }, { path: 'missing.txt' }] });
  const out = ok(r);
  assert.equal(out.partial, true);
  assert.equal(out.truncated, true);
  assert.equal(out.items[0].partialLine, true);
  assert.equal(out.items[0].nextStart, 2);
  assert.deepEqual(out.items.map(i => i.contentIndexes), [[0], [1]]);
  assert.equal(out.versions[0].sha256, sha(value));
  assert.equal(out.items[1].error.code, 'FILE_NOT_FOUND');
  assert.equal((await run('read_files', { files: [{ path: 'missing.txt' }] })).isError, true);
});

test('搜索以实际额外命中判断截断，正文和结构只包含脱敏内容', async () => {
  const secret = 's' + 'ecret'.repeat(5);
  put('search.txt', '前文\nNOTE Bearer ' + secret + ' ' + root + '\nNOTE NOTE\n');
  const r = await run('search', { path: 'search.txt', query: 'NOTE', limit: 1, context: 1 });
  const out = ok(r);
  assert.equal(out.returned, 1);
  assert.equal(out.truncated, true);
  assert.equal(out.hitCount, 2);
  assert.equal(out.matches[0].line, 2);
  assert.equal(out.matches[0].before[0].line, 1);
  assert.ok(!JSON.stringify(r).includes(secret));
  assert.ok(!JSON.stringify(r).includes(JSON.stringify(root).slice(1, -1)));
  const exact = ok(await run('search', { path: 'search.txt', query: '前文', limit: 1 }));
  assert.equal(exact.returned, 1);
  assert.equal(exact.truncated, false);
});

test('流式分页跳过 PEM 头部仍遮盖后页，读取小文件保持相同行号', async () => {
  const privateLine = 'DUMMY-PAYLOAD-WITHOUT-SEPARATORS';
  const content = 'head\n-----BEGIN ' + 'PRIVATE KEY-----\n' + privateLine + '\n-----END PRIVATE KEY-----\ntail\n';
  put('mask-small.log', content);
  put('mask-large.log', content + ('line padding content repeated\n').repeat(190000));
  for (const target of ['mask-small.log', 'mask-large.log']) {
    const r = await run('read_files', { files: [{ path: target, start: 3, end: 3 }] });
    assert.equal(ok(r).items[0].returnedRange.start, 3);
    assert.ok(!JSON.stringify(r).includes(privateLine));
  }
});

test('真实 SDK 能发现并校验文件工具成功和失败的结构', async () => {
  const [left, right] = InMemoryTransport.createLinkedPair();
  const server = mcpServer('file-upgrade-mcp'), client = new Client({ name: 'file-test', version: '1' });
  try {
    await server.connect(right);
    await client.connect(left);
    const { tools } = await client.listTools();
    for (const name of ['list_dir', 'read_files', 'search', 'write_file', 'edit_files'])
      assert.equal(tools.find(x => x.name === name).outputSchema.type, 'object');
    const result = await client.callTool({ name: 'read_files', arguments: { files: [
      { path: 'plan.txt' }, { path: 'missing-mcp.txt' }
    ] } });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.items[1].error.code, 'FILE_NOT_FOUND');
    assert.equal(result.content.length, 3);
    const failed = await client.callTool({ name: 'read_files', arguments: { files: [{ path: 'missing-mcp.txt' }] } });
    assert.equal(failed.isError, true);
    assert.equal(failed.structuredContent.items[0].error.code, 'FILE_NOT_FOUND');
  } finally {
    await client.close();
    await server.close();
  }
});
