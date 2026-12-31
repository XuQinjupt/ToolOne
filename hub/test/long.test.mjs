import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { root, put, data } from './setup.mjs';
const { call } = await import('../tools.mjs');
const run = async (t, a) => { const r = await call(t, a, 'Claude'); return (r.isError ? '错误 ' : '') + r.content.map(c => c.text).join('\n'); };
const id = s => /\[(j\w+)\]/.exec(s)[1], pause = ms => new Promise(r => setTimeout(r, ms));

test('长任务返回编号、可继续等待、停止会清理子进程', async () => {
  put('tick.js', "const fs=require('fs');setInterval(()=>fs.appendFileSync('tick.log','x'),100);setTimeout(()=>process.exit(0),20000);console.log('ready')");
  let s = await run('run_command', { command: 'cmd /c node tick.js', wait: 3 }); assert.match(s, /运行中/); assert.match(s, /ready/);
  s = await run('process', { action: 'stop', job: id(s) }); assert.match(s, /已停止/);
  await pause(500); const n = fs.statSync(path.join(root, 'tick.log')).size; await pause(600); assert.equal(fs.statSync(path.join(root, 'tick.log')).size, n);
  s = await run('run_command', { command: 'Start-Sleep 2; "完成了"', wait: 0 }); assert.match(await run('process', { action: 'read', job: id(s) }), /退出码 0[\s\S]*完成了/);
  assert.match(await run('run_command', { command: 'Start-Sleep 30', timeout: 1 }), /超时/);
});
test('全部停止时不留下临时脚本', async () => {
  const { stopAll, jobs } = await import('../jobs.mjs');
  const s = await run('run_command', { command: 'Start-Sleep 20', wait: 1 }), job = jobs.get(id(s)); assert.equal(fs.existsSync(job.temp), true);
  stopAll(); assert.equal(fs.existsSync(job.temp), false); assert.match(await run('process', { action: 'read', job: job.id }), /已停止/);
});
test('交互程序可以逐行输入', async () => {
  let s = await run('run_command', { command: 'node -i', interactive: true, wait: 10 }); const job = id(s);
  s = await run('process', { action: 'write', job, input: '6*7', wait: 10 }); assert.match(s, /42/);
  await run('process', { action: 'stop', job });
});
test('历史输出尾部截断有明确偏移，授权隔离，过期记录不可读取', async () => {
  const { scope } = await import('../config.mjs');
  const { jobs } = await import('../jobs.mjs');
  const invoke = (grant, tool, args) => scope.run({ grant }, () => call(tool, args, 'same'));
  const command = 'process.stdout.write("Q".repeat(130000))';
  const r = await invoke('a', 'run_command', { command, shell: 'node', saveOutput: true });
  const job = r.structuredContent.job;
  jobs.delete(job); // Force the history lookup.
  const read = grant => invoke(grant, 'process', { job, action: 'read', from: 0 });
  assert.equal((await read('b')).isError, true);
  const { page } = (await read('a')).structuredContent;
  assert.equal(page.skipped, 2000);
  assert.equal(page.nextOffset, 26000);
  assert.equal(page.total, 130000);
  const dir = path.join(data, 'jobs');
  const file = path.join(dir, fs.readdirSync(dir).find(f => f.endsWith(job + '.json')));
  fs.utimesSync(file, new Date(0), new Date(0));
  assert.equal((await read('a')).isError, true);
});

test('连续分页不遗漏空白或拆分表情，缓冲淘汰和跨页密钥显式处理', async () => {
  const { page, push } = await import('../jobs.mjs');
  const j = { id: 'jtest', dropped: 0, seen: 0, out: '', status: 'done', code: 0, watch: new Set() };
  const source = 'a'.repeat(7999) + '😀' + 'b'.repeat(23998) + '😀' + '中文 '.repeat(11000) + '  \n';
  push(j, source);
  let cursor = page(j).cursor, combined = cursor.output;
  assert.equal(cursor.summary, true);
  assert.equal(cursor.nextOffset, 7999);
  while (cursor.more) {
    const start = cursor.nextOffset;
    cursor = page(j, start).cursor;
    assert.ok(cursor.nextOffset > start);
    assert.equal(cursor.skipped, 0);
    assert.equal(cursor.output.isWellFormed(), true);
    combined += cursor.output;
  }
  assert.equal(combined, source);
  assert.equal(page(j, source.length + 100).cursor.nextOffset, source.length);
  push(j, 'x'.repeat(2000050));
  cursor = page(j, 0).cursor;
  assert.equal(cursor.skipped, source.length + 50);
  assert.equal(cursor.offset, cursor.skipped);
  assert.equal(cursor.truncated, true);
  j.out = ' '.repeat(23990) + 'tok1_' + 's'.repeat(43);
  j.dropped = 0;
  assert.ok(!page(j, 24000).cursor.output.includes('ssss'));
});

test('超长输出保留首尾并可翻页', async () => {
  const s = await run('run_command', { command: '1..9000 | % { "row$_" }' }); assert.match(s, /row1\r?\n/); assert.match(s, /row9000/); assert.match(s, /省略/);
  assert.match(await run('process', { action: 'read', job: id(s), from: 8000 }), /row1[0-9]{3}/);
});
