import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {base,data,setConfig} from './setup.mjs';
import {makeVault} from '../vault.mjs';
import {randomBytes} from 'node:crypto';
const {config,saveConfig,migrateCredentials,vaultSummary,scope}=await import('../config.mjs');
const {pluginState,manageVault,manageCredential,configurePlugin,probePlugin,closePlugins}=await import('../plugins.mjs');
const {call}=await import('../tools.mjs');
const options=label=>({dir:path.join(base,label),home:path.join(base,'app'),keyFile:'',
  atomic:(f,s)=>fs.writeFileSync(f,s,{mode:0o600})});
test('无桌面的主密码模式支持重启、锁定、改密、拒绝错误密码与篡改',async()=>{
  const options1={...options('manual'),platform:'linux'};
  const first=makeVault(options1),password='a test password 1',next='another test password 2';
  assert.throws(()=>first.seal('a',{}));
  await first.manage('init',{password});
  const box=first.seal('a',{value:42});
  assert.throws(()=>first.open('b',box));
  assert.throws(()=>first.open('a',{...box,tag:''}));
  const second=makeVault(options1);
  assert.equal(second.state().unlocked,false);
  await assert.rejects(makeVault(options1).manage('unlock',{password:next}));
  await second.manage('unlock',{password});
  await second.manage('change',{password,next});
  await second.manage('lock');
  assert.throws(()=>first.open('a',box));
  await assert.rejects(makeVault(options1).manage('unlock',{password}));
  await second.manage('unlock',{password:next});
  assert.equal(second.open('a',box).value,42);
});
test('独立密钥文件开机解锁，显式锁定跨重启，错误密钥不会重建凭据库',async()=>{
  const keyFile=path.join(base,'separate-key'),o={...options('auto'),keyFile};
  const bytes=randomBytes(32).toString('hex');
  fs.writeFileSync(keyFile,bytes,{mode:0o600});
  const v=makeVault(o),box=v.seal('p','secret');
  assert.equal(makeVault(o).open('p',box),'secret');
  assert.throws(()=>makeVault({...options('inside'),home:base,keyFile}).requireKey());
  if(process.platform!=='win32'){
    fs.chmodSync(keyFile,0o644);
    assert.throws(()=>makeVault(o).open('p',box));
    fs.chmodSync(keyFile,0o600);
  }
  await v.manage('lock');
  assert.equal(makeVault(o).state().unlocked,false);
  await v.manage('unlock');
  fs.writeFileSync(keyFile,randomBytes(32).toString('hex'));
  assert.throws(()=>makeVault(o).open('p',box));
  fs.writeFileSync(keyFile,bytes);
  assert.equal(makeVault(o).open('p',box),'secret');
});
test('迁移旧配置，锁定时不丢数据，助手可按工具分别授权，换密钥后重新授权',async t=>{
  t.after(()=>closePlugins());
  setConfig({mode:'auto',groups:{plugins:true},plugins:{
    demo:{command:process.execPath,args:[path.join(import.meta.dirname,'plugin.mjs')],env:{TEST_PLUGIN_MARKER:path.join(base,'private-marker')},rev:'old'},
    api:{url:'https://example.test/mcp',headers:{Authorization:'Bearer private-value'},rev:'prior'}}});
  migrateCredentials();
  const disk=()=>fs.readFileSync(path.join(data,'config.json'),'utf8');
  assert.doesNotMatch(disk()+JSON.stringify(pluginState()),/private-marker|private-value/);
  assert.equal(vaultSummary().protectedCount,2);
  const sealed=JSON.parse(disk()).plugins.demo.sealed;
  await manageVault({action:'lock'});
  assert.ok(pluginState().every(p=>p.locked));
  saveConfig({paused:false});
  assert.deepEqual(JSON.parse(disk()).plugins.demo.sealed,sealed);
  await manageVault({action:'unlock'});
  assert.equal(config().plugins.api.headers.Authorization,'Bearer private-value');
  await probePlugin('demo','old');
  const ref=()=>({name:'demo',rev:config().plugins.demo.rev});
  configurePlugin({...ref(),on:true,ask:false,local:true,grants:['alice'],allowed:['add','unselected'],
    limits:{local:['add'],alice:['unselected']}},[{id:'alice',perm:{}}]);
  const list=async()=>JSON.stringify(await call('plugins',{action:'list'},'test'));
  const local=await list();
  assert.match(local,/add/);assert.doesNotMatch(local,/unselected/);
  await scope.run({name:'client',grant:'alice',perm:()=>({})},async()=>{
    assert.match(await list(),/unselected/);
    assert.equal((await call('plugins',{action:'call',server:'demo',tool:'add',args:{a:1,b:2}},'test')).isError,true);
  });
  await manageCredential({...ref(),action:'replace',values:{EXAMPLE_KEY:'new-private-value'}});
  assert.equal(config().plugins.demo.on,false);
  assert.deepEqual(config().plugins.demo.grants,[]);
  assert.doesNotMatch(disk()+JSON.stringify(pluginState()),/new-private-value/);
});
