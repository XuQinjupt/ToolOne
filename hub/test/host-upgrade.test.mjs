import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {ToolListChangedNotificationSchema} from '@modelcontextprotocol/sdk/types.js';
import {base,root,put,get,has} from './setup.mjs';
const {config,saveConfig,scope}=await import('../config.mjs');
const {mcpServer,call}=await import('../tools.mjs');
const {inventory}=await import('../plugin-inventory.mjs');
const {addPlugins,probePlugin,configurePlugin,pluginState,setPlugin,closePlugins}=await import('../plugins.mjs');
async function connect(t,identity){
  const server=mcpServer(identity),client=new Client({name:'test',version:'1'});
  const [a,b]=InMemoryTransport.createLinkedPair();
  t.after(async()=>{await client.close();await server.close()});
  await server.connect(a);await client.connect(b);return client;
}
const result=r=>r.content.map(c=>c.text).join('\n');
const invoke=(name,args)=>call(name,args,'test');
test('目录通配符可穿过不匹配的父目录，分页、隐藏和深度可控',async()=>{
  put('scan/a/a.txt','find_this');
  put('scan/b.txt','find_this');
  put('scan/c.md','no');
  put('scan/.hidden.txt','find_this');
  const list=async offset=>(await invoke('list_dir',{path:'scan',depth:2,pattern:'*.txt',includeHidden:false,limit:1,offset})).structuredContent;
  const a=await list(0),b=await list(a.nextOffset);
  assert.equal(a.nextOffset,1);assert.equal(b.truncated,false);
  assert.deepEqual([a.entries[0].name,b.entries[0].name].sort(),['a.txt','b.txt']);
  for(const maxDepth of [1,2]){
    const r=await invoke('search',{path:'scan',query:'find_this',maxDepth,includeHidden:false});
    assert.equal(r.structuredContent.returned,maxDepth);
  }
});
test('Cage 主机清单只提取有效 stdio 服务，拒绝越界入口与必需设置',()=>{
  put('pack/server.py','raise Exception()');
  const pkg={kind:'host',name:'sample',version:'1.0',contributes:{mcpServers:[
    {id:'clock',command:['python3','server.py']},{id:'bad',command:['python3','../hidden.py']}
  ]}};
  const scan=()=>inventory({automatic:false,folders:[root],home:base,app:base}).found;
  put('pack/plugin.json',JSON.stringify(pkg));
  let found=scan();
  assert.ok(found.some(f=>f.name==='sample-clock'&&f.id&&f.host));
  assert.ok(found.some(f=>f.name==='sample-bad'&&f.problem&&!f.id));
  pkg.contributes.settings=[{id:'key',env:'SECRET'}];
  put('pack/plugin.json',JSON.stringify(pkg));
  found=scan();assert.ok(found.every(f=>!f.id));
  pkg.kind='guest';pkg.engines={cage:'*'};
  put('pack/plugin.json',JSON.stringify(pkg));assert.equal(scan().length,0);
});
test('逐次文件确认：拒绝、取消、超时和权限变化均不落盘，预演免审批',async t=>{
  const {approvals,answer}=await import('../jobs.mjs');
  saveConfig({confirmFiles:true,mode:'auto'});
  t.after(()=>saveConfig({confirmFiles:false,mode:'auto'}));
  const write={path:'approval.txt',content:'only after approval'};
  const pending=()=>{assert.equal(approvals.size,1);return [...approvals.values()][0]};
  let r=invoke('write_file',write);
  assert.equal(pending().remember,false);
  assert.ok(!has(write.path));answer(pending().id,'no');
  assert.ok((await r).isError);assert.ok(!has(write.path));
  const controller=new AbortController();
  r=call('write_file',write,'demo',Date.now()+10000,{signal:controller.signal});
  controller.abort();assert.ok((await r).isError);assert.equal(approvals.size,0);
  assert.ok((await call('write_file',write,'demo',Date.now()+650)).isError);
  assert.equal(approvals.size,0);assert.ok(!has(write.path));
  r=invoke('write_file',write);
  saveConfig({mode:'readonly'});answer(pending().id,'once');
  assert.ok((await r).isError);assert.ok(!has(write.path));
  saveConfig({mode:'auto'});
  r=invoke('write_file',write);
  answer(pending().id,'once');assert.ok(!(await r).isError);
  assert.equal(get(write.path),write.content);
  const dry=await invoke('edit_files',{dryRun:true,edits:[{path:write.path,old_text:'only',new_text:'after'}]});
  assert.equal(dry.structuredContent.dryRun,true);
  assert.equal(approvals.size,0);
  for(const [tool,args] of [['undo',{action:'revert'}],['manage_files',{operations:[{action:'delete',path:write.path}]}]]){
    const op=invoke(tool,args);
    answer(pending().id,'no');assert.ok((await op).isError);assert.ok(has(write.path));
  }
});
test('诊断计划不会执行命令，只读连接可预览；备忘录支持尾行和字符预算',async()=>{
  put('syntax/a.js','throw Error()');
  put('game/assets/a.txt','sample');
  put('game/package.json','{}');
  put('game/tools/build-wechat.json','{}');
  await invoke('notes',{action:'replace',text:'first\nsecond\nthird'});
  assert.equal(result(await invoke('notes',{action:'read',tailLines:1,maxChars:4})),'hird');
  await scope.run({grant:'read',perm:()=>({mode:'readonly'})},async()=>{
    const args={path:'syntax',kind:'node_syntax'};
    const r=await invoke('run_checks',{...args,plan:true});
    assert.deepEqual(r.structuredContent.planned,['node --check ./a.js']);
    assert.equal(r.structuredContent.jobs.length,0);
    assert.equal((await invoke('run_checks',args)).isError,true);
    const cocos=await invoke('run_checks',{kind:'cocos',path:'game',plan:true,platform:'web-mobile'});
    assert.match(cocos.structuredContent.planned[0],/CocosCreator.*platform=web-mobile/);
    assert.equal(cocos.structuredContent.jobs.length,0);
    const wechat=await invoke('run_checks',{kind:'cocos',path:'game',plan:true,platform:'wechatgame'});
    assert.ok(wechat.structuredContent.planned[0].includes('configPath=./tools/build-wechat.json;platform=wechatgame'));
  });
});
test('离线时钟插件通过检测并按工具授权换算时间',async t=>{
  saveConfig({groups:{...config().groups,plugins:true},mode:'auto'});
  addPlugins(JSON.stringify({clock:{builtin:'local-clock'}}));
  const rev=()=>pluginState().find(p=>p.name==='clock').rev;
  t.after(()=>setPlugin('clock',null,rev()));
  assert.equal(await probePlugin('clock',rev()),1);
  configurePlugin({name:'clock',rev:rev(),on:true,ask:false,local:true,grants:[],allowed:['current_time']},[]);
  const r=await invoke('plugins',{action:'call',server:'clock',tool:'current_time',args:{timeZone:'Asia/Shanghai',instant:'2020-01-01T00:00:00Z'}});
  assert.match(result(r),/08:00:00/);
});
test('终端按连接续读，不重复执行上一次命令',async()=>{
  const r=await invoke('terminal',{action:'open',shell:'node'});
  const id=result(r).match(/\bt[a-f0-9]{4}\b/)?.[0];
  assert.ok(id,result(r));
  try{
    await invoke('terminal',{action:'send',id,input:'console.log("read-session")',wait:5});
    const read=()=>invoke('terminal',{action:'read',id,from:0,wait:0});
    assert.match(result(await read()),/read-session/);
    const denied=await scope.run({grant:'other',perm:()=>({})},read);
    assert.equal(denied.isError,true);
  }finally{await invoke('terminal',{action:'close',id})}
});
test('脚本参数保持原样，文件批量属性只按需计算校验值',async()=>{
  const args=['含 空格','--inspect','a&b','"quotes"'];
  const script=await invoke('run_command',{shell:'node',command:'console.log(JSON.stringify(process.argv.slice(2)),typeof require)',args,esm:true,wait:8});
  assert.ok(result(script).includes(JSON.stringify(args)+' undefined'),result(script));
  assert.ok((await invoke('run_command',{command:'echo bad',args})).isError);
  put('info/d.txt','text');
  const read=includeSha256=>invoke('system_info',{action:'file_info',paths:['info/d.txt','missing'],includeSha256});
  assert.doesNotMatch(result(await read(false)),/SHA-256/);
  assert.match(result(await read(true)),/SHA-256 [a-f0-9]{64}[\s\S]*第 2 项不可读/);
});
test('各插件独立切换。旧授权默认按需，清单和提示不预载，停用后拒绝网关与旧别名',async t=>{
  saveConfig({groups:{...config().groups,plugins:true},mode:'auto'});
  addPlugins(JSON.stringify({smallclock:{builtin:'local-clock'},wordcount:{builtin:'local-text'}}));
  const info=name=>pluginState().find(p=>p.name===name);
  const policy=(name,allowed,extra={})=>configurePlugin({name,rev:info(name).rev,local:true,grants:[],allowed,on:true,ask:false,...extra},[]);
  for(const n of ['smallclock','wordcount']){
    t.after(()=>setPlugin(n,null,info(n).rev));
    assert.equal(info(n).mode,'disabled');
    await probePlugin(n,info(n).rev);
    assert.equal(info(n).firstSetup,true);
    assert.equal(info(n).on,false);
  }
  assert.throws(()=>policy('smallclock',['current_time'],{exposure:'invalid'}),/模式/);
  policy('smallclock',['current_time']);
  assert.equal(info('smallclock').mode,'demand');
  const saved=structuredClone(config().plugins);
  delete saved.smallclock.exposure;
  saveConfig({plugins:saved});
  assert.equal(info('smallclock').mode,'demand');
  policy('wordcount',['count_text'],{exposure:'always'});
  const client=await connect(t,()=> 'local-mixed');
  const guide=async()=>client.readResource({uri:'toolone://session/guide'});
  const map=async()=>client.readResource({uri:'toolone://session/plugins'});
  const tools=async()=>(await client.listTools()).tools;
  const meta=JSON.stringify([client.getInstructions(),await tools(),await client.listPrompts(),await guide(),await map()]);
  assert.doesNotMatch(meta,/smallclock|current_time|unique_lines/);
  assert.match(meta,/ext_wordcount_count_text/);
  const via=args=>client.callTool({name:'plugins',arguments:args});
  assert.match(result(await via({action:'search',query:'smallclock'})),/current_time/);
  const clock={action:'call',server:'smallclock',tool:'current_time',args:{timeZone:'UTC'}};
  assert.match(result(await via(clock)),/UTC/);
  policy('smallclock',['current_time'],{exposure:'always'});
  const alias=(await tools()).find(row=>row.name.startsWith('ext_smallclock_')).name;
  assert.match(result(await client.callTool({name:alias,arguments:clock.args})),/UTC/);
  saveConfig({aiLanguage:'en'});
  try {
    assert.doesNotMatch(JSON.stringify(await tools()), /\p{Script=Han}/u);
    assert.doesNotMatch(result(await via({action:'search',query:'clock'})), /\p{Script=Han}/u);
    assert.doesNotMatch(result(await client.callTool({name:alias,arguments:clock.args})), /\p{Script=Han}/u);
    const counts = await via({action:'call',server:'wordcount',tool:'count_text',args:{text:'测试'}});
    assert.match(result(counts), /Characters: 2/);
    assert.equal((await via({action:'call',server:'wordcount',tool:'unique_lines',args:{text:'a'}})).isError,true);
  } finally { saveConfig({aiLanguage:'zh'}); }
  policy('smallclock',['current_time'],{exposure:'demand'});
  assert.equal((await client.callTool({name:alias,arguments:{}})).isError,true);
  assert.match(result(await via(clock)),/UTC/);
  policy('smallclock',['current_time'],{on:false});
  assert.equal((await via(clock)).isError,true);
  assert.doesNotMatch(result(await via({action:'list'})),/smallclock/);
  assert.equal(info('wordcount').mode,'always');
  policy('wordcount',['count_text'],{exposure:'demand'});
  assert.ok(!(await tools()).some(t=>t.name.startsWith('ext_')));
  await assert.rejects(map());
  assert.ok(!(await client.listPrompts()).prompts.some(p=>p.name.startsWith('plugin_')));
  assert.doesNotMatch(JSON.stringify(await guide()),/smallclock|wordcount/);
  setPlugin('wordcount',false,info('wordcount').rev);
  assert.ok(!(await tools()).some(t=>t.name==='plugins'));
});
test('MCP 直列插件保留参数，拒绝未选工具、跨用户、失效别名及过期提示词',async t=>{
  saveConfig({groups:{...config().groups,plugins:true},mode:'auto'});
  addPlugins(JSON.stringify({demo:{command:process.execPath,args:[path.join(import.meta.dirname,'plugin.mjs')],env:{TEST_PLUGIN_MARKER:path.join(base,'marker')}}}));
  const rev=()=>pluginState().find(x=>x.name==='demo').rev;
  await probePlugin('demo',rev());
  configurePlugin({name:'demo',rev:rev(),local:true,grants:['alice'],allowed:['add'],on:true,exposure:'always',ask:false},[{id:'alice',perm:{}}]);
  t.after(()=>closePlugins());
  const alice=await connect(t,{name:'alice',grant:'alice',perm:()=>({})});
  const other=await connect(t,{name:'bob',grant:'bob',perm:()=>({})});
  const local=await connect(t,()=> 'local-test');
  let notified=0;
  local.setNotificationHandler(ToolListChangedNotificationSchema,()=>{notified++});
  const native=(await alice.listTools()).tools.filter(t=>t.name.startsWith('ext_'));
  assert.equal(native.length,1);assert.equal(native[0].inputSchema.properties.a.type,'number');
  const req={name:native[0].name,arguments:{a:7,b:8}};
  assert.doesNotMatch(JSON.stringify(await other.listTools()),/ext_demo/);
  assert.equal((await other.callTool(req)).isError,true);
  assert.match(result(await alice.callTool(req)),/15/);
  const prompt=(await alice.listPrompts()).prompts.find(p=>p.name.startsWith('plugin_'));
  assert.ok(prompt);assert.ok((await alice.getPrompt({name:prompt.name})).messages.length);
  const uri='toolone://session/plugins';
  assert.match((await alice.readResource({uri})).contents[0].text,/demo/);
  await assert.rejects(other.readResource({uri}));
  const reset=await alice.callTool({name:'plugins',arguments:{action:'reconnect',server:'demo'}});
  assert.match(result(reset),/重新连接/);
  setPlugin('demo',false,rev());
  assert.equal((await alice.callTool(req)).isError,true);
  await assert.rejects(alice.getPrompt({name:prompt.name}));
  await assert.rejects(alice.readResource({uri}));
  for(let i=0;i<30&&!notified;i++)await delay(100);
  assert.ok(notified);assert.doesNotMatch(JSON.stringify(await local.listTools()),/ext_demo/);
});

test('AI language stays fixed during approvals, updates lists and preserves user input', async t => {
  const {approvals,answer,questions,reply}=await import('../jobs.mjs');
  saveConfig({aiLanguage:'zh',mode:'auto',confirmFiles:true});
  t.after(()=>saveConfig({aiLanguage:'zh',confirmFiles:false}));
  const client=await connect(t,()=> 'language-test');
  let notified=false;
  client.setNotificationHandler(ToolListChangedNotificationSchema,()=>{notified=true});
  saveConfig({aiLanguage:'en'});
  for(let i=0;i<30&&!notified;i++)await delay(100);
  assert.ok(notified);
  assert.match((await client.listTools()).tools[0].title,/workspace/i);
  const shared = {name:'demo',grant:'folder',perm:()=>({roots:[root],mode:'readonly'})};
  const restricted=await connect(t,shared);
  assert.match(restricted.getInstructions(),/authorized shared folders/);
  assert.doesNotMatch(restricted.getInstructions(),/run_command|write_file/);
  assert.ok(!(await restricted.listTools()).tools.some(tool=>tool.name==='run_command'));
  const write=invoke('write_file',{path:'language-test.txt',content:'保留原文'});
  saveConfig({aiLanguage:'zh'});
  answer([...approvals.keys()][0],'once');
  assert.match(result(await write),/Created/);
  assert.equal(get('language-test.txt'),'保留原文');
  saveConfig({aiLanguage:'en'});
  const denied=invoke('write_file',{path:'denied.txt',content:'test'});
  answer([...approvals.keys()][0],'no');
  assert.match(result(await denied),/not approved/);
  const question=invoke('ask_user',{message:'Continue?'});
  const q=[...questions.values()][0];
  assert.deepEqual(q.choices,['Done']);
  reply(q.id,'没有找到匹配。');
  assert.match(result(await question),/User replied: 没有找到匹配。/);
});
