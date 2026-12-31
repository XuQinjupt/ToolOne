import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {base,root,data} from './setup.mjs';
const {config,saveConfig,scope}=await import('../config.mjs');
const {call,available}=await import('../tools.mjs');
const {discover,adoptPlugin,addPlugins,pluginState,probePlugin,configurePlugin,setPlugin,closePlugins}=await import('../plugins.mjs');
const {jobs,approvals,answer}=await import('../jobs.mjs');
const marker=path.join(base,'marker.log');
const spec={command:process.execPath,args:[path.join(import.meta.dirname,'plugin.mjs')],env:{TEST_PLUGIN_MARKER:marker}};
const rev=name=>pluginState().find(p=>p.name===name).rev;
const starts=()=>fs.existsSync(marker)?fs.readFileSync(marker,'utf8').split('start\n').length-1:0;
const invoke=(args,who='local')=>call('plugins',args,who);
const add={action:'call',server:'calc',tool:'add',args:{a:3,b:7}};
const allows=patch=>configurePlugin({name:'calc',rev:rev('calc'),on:true,ask:false,local:true,grants:[],allowed:['add'],...patch},[{id:'alice',perm:{}}]);
const remote=(grant,perm,fn)=>scope.run({name:'client',grant,perm:()=>perm},fn);
const exposed=()=>available().some(t=>t.name==='plugins');
after(()=>closePlugins());
test('独立安装扫描：优先显式启动配置，识别 npm、pip、uv，不运行程序或返回私密参数',async()=>{
  const {inventory,runInventory}=await import('../plugin-inventory.mjs');
  const {importDiscovered}=await import('../plugins.mjs');
  const top=path.join(base,'scan-only'),proj=path.join(top,'devtools-mcp');
  const write=(file,v)=>{
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,typeof v==='string'?v:JSON.stringify(v));
  };
  const pkg=path.join(proj,'node_modules','chrome-devtools-mcp');
  const script=path.join(pkg,'cli.js');
  write(script,'throw Error("must not run")');
  write(path.join(pkg,'package.json'),{name:'chrome-devtools-mcp',version:'1.17.0',bin:{'chrome-devtools-mcp':'cli.js'}});
  const recipe=path.join(proj,'mcp-example.json');
  write(recipe,{mcpServers:{'chrome-devtools':{command:process.execPath,args:[script,'--isolated','secret-test-arg']}}});
  const other=path.join(proj,'node_modules','@scope','mcp-ping');
  write(path.join(other,'package.json'),{name:'@scope/mcp-ping',bin:{'ping-mcp':'run.mjs'}});
  write(path.join(other,'run.mjs'),'');
  const fake=path.join(proj,'node_modules','mcp-escape');
  write(path.join(fake,'package.json'),{name:'mcp-escape',bin:'../chrome-devtools-mcp/cli.js'});
  const py=(env,name)=>{
    const win=process.platform==='win32';
    write(path.join(env,win?'Lib':'lib/python3.12','site-packages',name+'-1.2.dist-info','entry_points.txt'),'[console_scripts]\n'+name+' = module:main\n');
    write(path.join(env,win?'Scripts':'bin',name+(win?'.exe':'')),'');
  };
  py(path.join(proj,'.venv'),'mcp-timer');
  py(path.join(top,'.local','share','uv','tools','mcp-tool'),'uv-mcp');
  const opts={home:top,app:top,siblings:top};
  const r=inventory(opts),item=r.found.find(f=>f.name==='chrome-devtools');
  assert.equal(item.version,'1.17.0');
  assert.equal(r.found.filter(f=>f.entry===script).length,1);
  assert.ok(r.found.some(f=>f.name==='ping-mcp'&&f.from==='npm'));
  assert.ok(!r.found.some(f=>f.name==='mcp-escape'));
  assert.ok(r.found.some(f=>f.name==='mcp-timer'&&f.from==='pip'&&f.version==='1.2'));
  if(!process.env.UV_TOOL_DIR&&!process.env.XDG_DATA_HOME)assert.ok(r.found.some(f=>f.name==='uv-mcp'&&f.from==='uv'));
  assert.throws(()=>inventory({...opts,addDir:path.parse(top).root}),/整盘/);
  assert.throws(()=>inventory({...opts,addDir:'relative'}),/绝对路径/);
  const old=config().roots;
  saveConfig({pluginScanFolders:[top]});
  const result=await runInventory();
  assert.equal(JSON.stringify(result).includes('secret-test-arg'),false);
  assert.equal(result.settings,undefined);
  const entry=result.found.find(f=>f.file===recipe);
  await importDiscovered(entry.id,'import-test');
  const saved=config().plugins['import-test'];
  assert.equal(saved.on,false);
  assert.deepEqual(saved.grants,[]);
  assert.equal(saved.args[1],'--isolated');
  assert.deepEqual(config().roots,old);
  write(recipe,{mcpServers:{'chrome-devtools':{command:'other'}}});
  await assert.rejects(importDiscovered(entry.id,'different'),/重新扫描/);
  setPlugin('import-test',null,saved.rev);
  saveConfig({pluginScanFolders:[]});
});
test('只读扫描 JSONC / TOML、多来源、空文件、无效配置，导入保持停用，原配置不改动',()=>{
  const opts={home:base,app:base},secret='fixture-HIDDEN-SECRET-12345';
  function write(file,content){
    const dest=path.join(base,file);
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.writeFileSync(dest,content);
    return dest;
  }
  const content='\uFEFF{// comment\n"servers":{"docs":{"url":"https://example.org/mcp?token='+secret+'","headers":{"X-Test":"'+secret+'"}},}}';
  const file=write('Code/User/mcp.json',content);
  write('.codex/config.toml','[mcp_servers.docs]\ncommand="node"\nargs=["'+secret+'"]\nenabled=false\n[plugins."sheet@demo"]\nenabled=true');
  write('.claude.json','{invalid');write('.gemini/settings.json','');
  write('.cursor/mcp.json',JSON.stringify({mcpServers:{run:spec}}));
  const d=discover(opts);
  assert.ok(!JSON.stringify(d).includes(secret));
  assert.equal(d.extensions[0].name,'sheet');
  assert.equal(d.found.filter(f=>f.name==='docs').length,2);
  assert.ok(d.sources.some(v=>v.status==='配置为空') && d.sources.some(v=>v.status==='无法读取或解析'));
  const id=d.found.find(f=>f.from==='VS Code').id;
  adoptPlugin(id,'docs',opts);
  assert.equal(fs.readFileSync(file,'utf8'),content);
  assert.equal(config().plugins.docs.on,false);
  assert.ok(!JSON.stringify(pluginState()).includes(secret));
  assert.throws(()=>adoptPlugin(id,'docs',opts),/同名/);
  write('Code/User/mcp.json','{}');
  assert.throws(()=>adoptPlugin(id,'copy',opts),/重新扫描/);
  assert.equal(starts(),0);
});
test('拒绝非法名称、回环递归、明文外网及嵌入凭据，旧版自动开启配置必须复核',async()=>{
  for(const url of ['http://example.org','https://me:pass@example.org','http://127.0.0.1:'+config().port+'/mcp'])
    assert.throws(()=>addPlugins(JSON.stringify({bad:{url}})));
  assert.throws(()=>addPlugins('{"__proto__":{"command":"node"}}'));
  saveConfig({groups:{plugins:true},plugins:{legacy:{...spec,on:true}}});
  assert.ok(!exposed());
  assert.ok((await invoke({...add,server:'legacy'})).isError);
  assert.equal(starts(),0);
  setPlugin('legacy',null);
});
test('检测与授权分离，目录和搜索不执行程序，授权按助手和工具过滤，禁止跨连接复用会话',async()=>{
  addPlugins(JSON.stringify({calc:spec}));
  assert.ok(!exposed());
  assert.throws(()=>setPlugin('calc',true),/先检测/);
  assert.equal(await probePlugin('calc',rev('calc')),3);
  assert.equal(starts(),1);
  assert.ok(!exposed());
  allows({grants:['alice']});
  for(const action of ['list','search']){
    const r=await invoke({action});
    assert.match(r.content[0].text,/add/);
    assert.doesNotMatch(r.content[0].text,/unselected|delay/);
  }
  assert.equal((await invoke({...add,tool:'unselected'})).isError,true);
  for(const [grant,perm] of [['bob',{}],['alice',{roots:[root]}],['alice',{groups:{plugins:false}}],['alice',{paused:true}],['alice',{mode:'readonly'}],['alice',null]]){
    await remote(grant,perm,async()=>{assert.ok(!exposed());assert.equal((await invoke(add)).isError,true)});
  }
  assert.equal(starts(),1);
  assert.match((await invoke(add)).content[0].text,/退出码 0[\s\S]*10/);
  await remote('alice',{},async()=>{
    assert.ok(exposed());
    const r=await invoke(add);
    assert.match(r.content[0].text,/退出码 0[\s\S]*10/);
  });
  assert.equal(starts(),3);
  const old=rev('calc');
  allows({local:false,grants:['alice']});
  assert.throws(()=>setPlugin('calc',true,old),/更新/);
  assert.ok(!exposed());
  assert.equal((await invoke(add)).isError,true);
});
test('每次确认优先于完全放行，拒绝和待批时撤权均不启动，已同意一次不能自动重用',async()=>{
  saveConfig({mode:'full'});
  allows({ask:true});
  const initial=starts();
  const approval=()=>[...approvals.values()][0];
  const submit=async()=>{
    const r=await invoke({...add,wait:0});
    assert.ok(!r.isError);assert.ok(approval());assert.equal(approval().remember,false);
    return jobs.get(approval().job);
  };
  let current=await submit();
  answer(approval().id,'no');await current.done;
  assert.equal(starts(),initial);
  current=await submit();
  answer(approval().id,'once');await current.done;
  assert.equal(starts(),initial+1);
  current=await submit();
  setPlugin('calc',false);
  await current.done;
  assert.equal(approvals.size,0);
  assert.equal(starts(),initial+1);
  assert.equal((await call('process',{action:'read',job:current.id},'local')).isError,true);
  saveConfig({mode:'auto'});
});
test('停用时终止活动任务，进程接口、批量和过期会话均不能取得结果',async()=>{
  allows({allowed:['delay']});
  const late=invoke({...add,tool:'delay',args:{}});
  for(let i=0;i<100&&!fs.readFileSync(marker,'utf8').includes('called');i++)await delay(40);
  assert.ok(fs.readFileSync(marker,'utf8').includes('called'));
  const job=[...jobs.values()].find(j=>j.plugin&&!j.ended);
  const reading=call('process',{action:'read',job:job.id,wait:4},'local');
  setPlugin('calc',false);
  assert.ok((await late).isError);
  assert.ok((await reading).isError);
  assert.ok(!job.out.includes('late-output'));
  assert.equal(pluginState().find(p=>p.name==='calc').active,false);
  assert.ok((await call('batch',{steps:[{tool:'plugins',args:add},{tool:'list_dir'}]},'local')).isError);
  assert.equal(fs.existsSync(path.join(data,'jobs')),false);
});
test('Streamable HTTP 读取多页目录，隐藏请求头，只授权已选工具并拒绝目录漂移',async t=>{
  const secret='sample-private-value-for-test';
  let changed=false,calls=0;
  const server=http.createServer(async(req,res)=>{
    if(req.method!=='POST'){res.writeHead(405);return res.end()}
    assert.equal(req.headers['x-fixture'],secret);
    let raw='';for await(const b of req)raw+=b;
    const {id,method,params}=JSON.parse(raw);
    if(id===undefined){res.writeHead(202);return res.end()}
    let result;
    if(method==='initialize')result={protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'sample',version:'1'}};
    if(method==='tools/list'){
      const name=params?.cursor?'second':'first';
      result={tools:[{name,inputSchema:{type:'object'},description:changed?'changed':secret}],...(!params?.cursor&&{nextCursor:'more'})};
    }
    if(method==='tools/call'){calls++;result={content:[{type:'text',text:'hello '+secret}]} }
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({jsonrpc:'2.0',id,result}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{closePlugins();server.closeAllConnections();server.close()});
  addPlugins(JSON.stringify({web:{url:'http://127.0.0.1:'+server.address().port+'/mcp',headers:{'X-Fixture':secret}}}));
  assert.equal(await probePlugin('web',rev('web')),2);
  assert.ok(!JSON.stringify(pluginState()).includes(secret));
  const grant=()=>configurePlugin({name:'web',rev:rev('web'),allowed:['second'],grants:[],local:true,ask:false,on:true},[]);
  grant();
  const req={action:'call',server:'web',tool:'second'};
  assert.ok((await invoke({...req,tool:'first'})).isError);
  const r=await invoke(req);
  assert.ok(!r.isError); assert.match(r.content[0].text,/hello/);
  assert.ok(!JSON.stringify(r).includes(secret));
  assert.equal(calls,1);
  changed=true;closePlugins();
  const refused=await invoke(req);
  assert.match(refused.content[0].text,/声明已变化/);
  assert.equal(calls,1);
  await probePlugin('web',rev('web'));
  assert.equal(pluginState().find(p=>p.name==='web').on,false);
});
