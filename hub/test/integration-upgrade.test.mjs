import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { root, outside, data, put, get } from './setup.mjs';
const { saveConfig, HUB } = await import('../config.mjs');
const { mappingRoots, validateMappings } = await import('../paths.mjs');

test('真实 stdio 接口：映射 → 搜索 → 批量 → 预演 → 版本提交 → 回读 → 撤销', async t => {
  put('src/settings.txt','max=2\n');
  put('src/todo.txt','TODO TODO\nTODO\n');
  const descriptors = mappingRoots();
  const pathMappings = validateMappings([{id:'project-src',sourceStyle:'posix',sourcePrefix:'/mnt/work/app',
    targetRootId:descriptors.find(d=>d.root===root).id,targetSubdir:'src'}],descriptors);
  saveConfig({rootBindings:descriptors.map(({root,id})=>({root,id})),pathMappings});
  const client = new Client({name:'rc6-integration',version:'1'});
  t.after(()=>client.close());
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(HUB,'main.mjs'),'--stdio'],
    cwd:outside,env:{TOOLONE_DATA:data,TOOLONE_NO_DIALOG:'1'}}));
  const {tools} = await client.listTools();
  for (const name of ['list_dir','search','read_files','write_file','edit_files','batch','run_command','process','run_checks'])
    assert.equal(tools.find(t=>t.name===name)?.outputSchema?.type,'object',name);
  async function invoke(name,args) {
    const r = await client.callTool({name,arguments:args});
    assert.ok(!r.isError, JSON.stringify(r.content));
    assert.equal(JSON.stringify(r).includes(root.split(path.sep).at(-2)),false);
    if (r.structuredContent) {
      assert.deepEqual(JSON.parse(r.content.at(-1).text),r.structuredContent);
      assert.equal(r.content.filter(c=>c.text===r.content.at(-1).text).length,1);
    }
    return r.structuredContent;
  }
  const b=await invoke('batch',{steps:[{id:'scan',tool:'search',args:{query:'TODO',path:'/mnt/work/app'}},
    {tool:'write_file',args:{path:'reports/count.txt',content:'{{steps.scan.json.hitCount}}'}}],returnMode:'summary'});
  assert.equal(get('reports/count.txt'),'2'); assert.ok(b.steps[1].changeId);
  const edit={path:'/mnt/work/app/settings.txt',old_text:'max=2',new_text:'max=4',matchMode:'exact'};
  const preview=await invoke('edit_files',{dryRun:true,edits:[edit]});
  assert.equal(get('src/settings.txt'),'max=2\n');
  assert.equal(preview.files[0].afterSha256,'7033f8b91daa89a8f8b5f58c073295ae1364f181a355a153f02c6daacddf9539');
  const args={edits:[{...edit,path:'src/settings.txt',expectedSha256:preview.files[0].beforeSha256}],idempotencyKey:'unique-operation'};
  const written=await invoke('edit_files',args);
  const repeat=await invoke('edit_files',args);
  assert.equal(repeat.replayed,true);assert.equal(repeat.changeId,written.changeId);
  const read=await invoke('read_files',{files:[{path:edit.path}]});
  assert.equal(read.items[0].path,'src/settings.txt');
  assert.equal(read.versions[0].sha256,preview.files[0].afterSha256);
  await invoke('undo',{action:'revert',id:written.changeId});
  assert.equal(get('src/settings.txt'),'max=2\n');
  const job=await invoke('run_command',{shell:'node',command:"process.stdout.write('ok');process.stderr.write('warning')",outputMode:'both',wait:0});
  const end=await invoke('process',{action:'wait_many',jobs:[job.job],wait:10,outputMode:'both'});
  assert.equal(end.results[0].streams.stdout.output,'ok');
  assert.equal(end.results[0].streams.stderr.output,'warning');
  assert.equal(end.completed,1);
});
