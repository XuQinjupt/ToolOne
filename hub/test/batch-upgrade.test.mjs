import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { data, put, get, has, root } from './setup.mjs';
const { call } = await import('../tools.mjs');
const { scope } = await import('../config.mjs');
const jobs = await import('../jobs.mjs');
const batch = (steps, opts = {}, extra) => call('batch', { steps, ...opts }, 'accept', undefined, extra);
const write = (path, content, id) => ({ tool: 'write_file', args: { path, content }, ...(id && { id }) });
const list = { tool: 'list_dir', args: {} };
const read = (files, id = 'input') => ({ tool: 'read_files', id, args: { files: files.map(path => ({ path })) } });
const scan = { tool: 'search', args: { path: 'demo.txt', query: 'TODO' }, id: 'scan' };

test('09 命名、编号、零值、简单字段和摘要回执，输入内容不回显', async () => {
  put('demo.txt','TODO TODO\nTODO\n');
  const r = await batch([scan, write('count.txt', '{{steps.scan.json.hitCount}}/{{steps.1.json.truncated}}')], { returnMode: 'summary' });
  assert.equal(r.structuredContent.status, 'ok', JSON.stringify(r.content));
  assert.equal(get('count.txt'),'2/false');
  assert.ok(r.structuredContent.steps[1].changeId);
  assert.ok(!r.structuredContent.steps[1].args);
  const plain = await batch([{ tool:'search', args:{ query:'NEVER', path:'demo.txt' } }, write('zero.txt', '{{steps.1.json.hitCount}}')]);
  assert.ok(!plain.isError); assert.equal(get('zero.txt'), '0');
  const marker = 'SYNTHETIC_VALUE_FOR_LOCAL_ONLY_555555';
  const result = await batch([write('local.txt','Bearer ' + marker),list]);
  assert.ok(!JSON.stringify(result).includes(marker));
  assert.ok(!fs.readFileSync(path.join(data,'activity.jsonl'),'utf8').includes(marker));
});
test('09 预检拒绝危险段、前向引用和禁止字段，先前写入为零', async () => {
  const first = write('never.txt','1','one');
  for (const bad of [write('b','{{steps.one.json.constructor}}'),write('b','{{steps.one.json.value.__proto__}}'),
    write('b','{{steps.2.text}}'),write('b','{{steps.zero.text}}'),write('b','x','one'),
    write('{{steps.one.text}}','x'), { tool:'run_command',args:{ command:'{{steps.one.text}}' } },
    { tool:'edit_files',args:{ edits:[], verify:{ command:'{{steps.one.text}}' } } },
    { tool:'batch',args:{} }]) {
    const r = await batch([first, bad]);
    assert.equal(r.isError,true); assert.equal(r.structuredContent.executed,0);
    assert.equal(has('never.txt'),false);
  }
});
test('09 只展开原始模板一轮，保留转义文本、数组下标和旧编号', async () => {
  put('raw.txt','keep {{1}} / {{steps.x.text}}');
  const r = await batch([list,read(['raw.txt']), write('copy.txt','{{steps.input.text}}\n{{steps.input.json.items.0.path}}\n\\{{steps.input.text}}')]);
  assert.ok(!r.isError,JSON.stringify(r.content));
  assert.match(get('copy.txt'),/keep \{\{1\}\} \/ \{\{steps.x.text\}\}/);
  assert.ok(get('copy.txt').endsWith('raw.txt\n{{steps.input.text}}'));
});
test('09 部分失败项、截断和未结束任务的正文均不能写入', async () => {
  put('valid.txt','yes'); put('truncated.txt','a'.repeat(4100));
  const job = jobs.run('accept', { command:'test', launch:()=>{}, free:true });
  try {
    jobs.push(job,'unfinished');
    for (const [first,ref] of [[read(['valid.txt','absent.txt']),'json.items.1.path'], [read(['truncated.txt']),'text'],
      [{tool:'process',id:'input',onError:'continue',args:{action:'read',job:job.id,wait:0}}, 'json.page.output']]) {
      const r = await batch([first,write('unsafe.txt','{{steps.input.' + ref + '}}')]);
      assert.equal(r.structuredContent.status,'failed');
      assert.equal(r.structuredContent.steps[1].invoked,false);
      assert.equal(has('unsafe.txt'),false);
    }
  } finally { jobs.settle(job,'done',0); }
});
test('09 继续、停止、last、截断保留回执和失败状态', async () => {
  const bad = read(['no-such.txt']);
  const r = await batch([{...bad,onError:'continue'},write('continued.txt','saved'),list],{returnMode:'last'});
  assert.equal(r.structuredContent.failed,1); assert.equal(r.structuredContent.executed,3);
  assert.equal(r.isError,true); assert.ok(has('continued.txt'));
  const s = await batch([{...bad,onError:'stop'},write('skip.txt','saved')],{continue_on_error:true});
  assert.equal(s.structuredContent.skipped,1); assert.equal(has('skip.txt'),false);
  put('big.txt','x'.repeat(1900));
  const limited = await batch([read(['big.txt']),write('receipt.txt','ok')],{maxOutputChars:1000});
  assert.ok(limited.structuredContent.truncated);
  assert.ok(limited.structuredContent.steps[1].changeId);
});
test('权限终检：搜索与批量步骤进行中撤销连接不再披露结果或写入', async () => {
  put('revoked.txt','private-result');
  let perm = {mode:'auto'};
  const context = { grant:'test-only', perm:()=>perm };
  const pending = scope.run(context,()=>call('search',{query:'private-result',path:'revoked.txt'},'accept'));
  perm = null;
  const response = await pending;
  assert.equal(response.isError,true); assert.ok(!JSON.stringify(response).includes('private-result'));
  perm = {mode:'auto'};
  const r = await scope.run(context,()=>batch([list,write('late.txt','oops')],{},{
    _meta:{progressToken:0},sendNotification:async()=>{perm={mode:'readonly',roots:[root]};}
  }));
  assert.equal(r.isError,true); assert.equal(has('late.txt'),false);
});
test('权限终检：等待任务中变成仅文件夹连接时不再返回正文', async () => {
  let perm = {mode:'auto'};
  const context = {grant:'test-b',perm:()=>perm};
  const job = scope.run(context,()=>jobs.run('accept',{command:'test',launch:()=>{},free:true}));
  const pending = scope.run(context,()=>call('process',{action:'wait_many',jobs:[job.id],wait:1},'accept'));
  perm = {mode:'auto',roots:[root]};
  jobs.push(job,'unavailable-output'); jobs.settle(job,'done',0);
  const r = await pending;
  assert.equal(r.isError,true); assert.ok(!JSON.stringify(r).includes('unavailable-output'));
});
