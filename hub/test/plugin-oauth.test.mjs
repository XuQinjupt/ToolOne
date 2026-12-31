import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {data,setConfig} from './setup.mjs';
setConfig({mode:'auto',groups:{plugins:true}});
const {config,WIN,SERVER}=await import('../config.mjs');
const {addRemote,remotePlugins,probePlugin,manageCredential,manageVault,addPlugins,pluginLogin,endLogin,finishLogin,pluginState,configurePlugin,setPlugin,visiblePlugins,closePlugins}=await import('../plugins.mjs');
const {call}=await import('../tools.mjs');
const origin='https://mcp.example.test',url=origin+'/mcp',panel='http://127.0.0.1:28991';
const name='login-demo';
const state=()=>pluginState().find(p=>p.name===name);
const ref=()=>({name,rev:state().rev});
const add=()=>addPlugins(JSON.stringify({[name]:{url,browserOAuth:true}}));
const reply=({url,cookie})=>{
  const q=new URL(url).searchParams;
  assert.equal(q.get('code_challenge_method'),'S256');
  assert.equal(q.get('redirect_uri'),panel+'/plugin-oauth/callback');
  return [new URL(q.get('redirect_uri')+'?state='+q.get('state')+'&code=sample-code&iss='+encodeURIComponent(origin)),cookie.split(';')[0]];
};
function mock(t){
  const stat={refresh:0,exchanges:0,blocked:false,foreign:false};
  const fake=async(input,opts={})=>{
    const endpoint=new URL(input);
    assert.equal(endpoint.origin,origin);
    assert.ok(['manual','error'].includes(opts.redirect));
    const json=value=>Response.json(value);
    if(endpoint.pathname.startsWith('/.well-known/oauth-protected-resource'))return json({resource:url,authorization_servers:[origin],scopes_supported:['default']});
    if(endpoint.pathname.startsWith('/.well-known/oauth-authorization-server'))return json({
      issuer:origin,revocation_endpoint:origin+'/revoke',authorization_endpoint:origin+'/authorize',registration_endpoint:origin+'/register',
      token_endpoint:stat.foreign?'https://other.example.test/token':origin+'/token',response_types_supported:['code'],
      grant_types_supported:['authorization_code','refresh_token'],token_endpoint_auth_methods_supported:['none'],code_challenge_methods_supported:['S256']});
    if(endpoint.pathname==='/register')return json({...JSON.parse(opts.body),client_id:'test-client'});
    if(endpoint.pathname==='/revoke'){
      assert.equal(new URLSearchParams(opts.body).get('token'),'test-private-refresh');
      stat.revoked=true;
      return new Response(null,{status:200});
    }
    if(endpoint.pathname==='/token'){
      const params=new URLSearchParams(opts.body);
      if(params.get('grant_type')==='refresh_token'){
        assert.equal(params.get('refresh_token'),'test-private-refresh');
        stat.refresh++;
        return json({access_token:'test-private-rotated',token_type:'Bearer'});
      }
      assert.equal(params.get('code'),'sample-code');
      assert.ok(params.get('code_verifier')?.length>=43);
      stat.exchanges++;
      return json({access_token:'test-private-access',expires_in:3600,refresh_token:'test-private-refresh',token_type:'Bearer'});
    }
    assert.equal(endpoint.href,url);
    const header=new Headers(opts.headers).get('authorization');
    assert.ok(header?.startsWith('Bearer test-private-'));
    if(stat.blocked&&header!=='Bearer test-private-rotated')return new Response(null,{status:401});
    const {method,params,id}=JSON.parse(opts.body);
    if(id===undefined)return new Response(null,{status:202});
    let result;
    if(method==='initialize')result={protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'mock',version:'1'}};
    if(method==='tools/list')result={tools:[{name:'get-self',inputSchema:{type:'object'},description:'read account'}]};
    if(method==='tools/call')result={content:[{type:'text',text:'sample result '+header}]};
    return json({jsonrpc:'2.0',id,result});
  };
  t.mock.method(globalThis,'fetch',fake);
  t.after(async()=>{await closePlugins();if(state())setPlugin(name,null,state().rev)});
  return stat;
}
test('插件 OAuth 登录仅接受同一浏览器和一次回调，授权与工具权限分离，自动续期并可退出',async t=>{
  const stat=mock(t);add();
  assert.equal(state().login.signedIn,false);

  const ticket=reply(await pluginLogin(ref(),panel));
  assert.equal(state().login.pending,true);
  await assert.rejects(finishLogin(ticket[0],'invalid-cookie'));
  const bad=new URL(ticket[0]);bad.searchParams.set('state','wrong');
  await assert.rejects(finishLogin(bad,ticket[1]));
  assert.equal(stat.exchanges,0);
  assert.equal(await finishLogin(...ticket),1);
  await assert.rejects(finishLogin(...ticket));
  assert.equal(stat.exchanges,1);
  assert.equal(state().login.signedIn,true);
  assert.deepEqual(visiblePlugins(),[]);
  assert.doesNotMatch(JSON.stringify(pluginState())+fs.readFileSync(path.join(data,'config.json'),'utf8'),/test-private|sample-code/);
  const vault=path.join(data,'plugin-logins',config().plugins[name].loginId+(WIN?'.dpapi':'.enc'));
  assert.ok(!fs.readFileSync(vault).includes(Buffer.from('test-private')));
  {
    const cold=await import('../plugin-oauth.mjs?reload');
    const send=cold.authenticatedFetch(name,config().plugins[name].loginId,url);
    const check=await send(url,{method:'POST',body:JSON.stringify({jsonrpc:'2.0',method:'tools/list',id:1})});
    assert.equal(check.status,200);
  }
  configurePlugin({...ref(),ask:false,local:true,grants:[],allowed:['get-self'],on:true},[]);
  stat.blocked=true;
  const r=await call('plugins',{action:'call',server:name,tool:'get-self',args:{}},'local');
  assert.match(JSON.stringify(r),/sample result/);assert.doesNotMatch(JSON.stringify(r),/test-private/);
  assert.equal(stat.refresh,1);
  stat.blocked=false;
  const next=reply(await pluginLogin(ref(),panel));
  assert.equal(await finishLogin(...next),1);
  assert.deepEqual(state().allowed,[]);assert.equal(state().on,false);assert.equal(state().local,false);
  assert.ok(!fs.existsSync(vault));
  endLogin(ref(),true);
  assert.equal(state().login.signedIn,false);
  assert.equal(state().tools.length,0);
  assert.ok(!fs.readdirSync(path.dirname(vault)).length);
});
test('独立账号不继承授权，重新解锁后可读取有效期、续期与撤销',async t=>{
  const stat=mock(t);add();
  await finishLogin(...reply(await pluginLogin(ref(),panel)));
  configurePlugin({...ref(),ask:false,local:true,grants:[],allowed:['get-self'],on:true},[]);
  await manageCredential({...ref(),action:'account',alias:'second'});
  const other=pluginState().find(p=>p.name==='second');
  assert.ok(!other.login.signedIn&&!other.on&&!other.local);
  setPlugin('second',null,other.rev);
  await manageVault({action:'lock'});
  assert.deepEqual(visiblePlugins(),[]);
  await manageVault({action:'unlock'});
  await manageCredential({...ref(),action:'info'});
  assert.ok(state().login.expiresAt>Date.now()&&state().login.revocable&&state().login.refreshable);
  await manageCredential({...ref(),action:'refresh'});
  assert.equal(stat.refresh,1);
  await manageCredential({...ref(),action:'revoke'});
  assert.ok(stat.revoked&&!state().login.signedIn&&!state().on);
});
test('远程目录固定服务地址，令牌只发目标，撤销后再添加不会继承权限',async t=>{
  const name='github',secret='sample-test-credential';
  const plugin=()=>pluginState().find(p=>p.name===name);
  const current=()=>({name,rev:plugin().rev});
  let requests=0;
  t.mock.method(globalThis,'fetch',async(input,opts)=>{
    requests++;
    assert.equal(new URL(input).href,'https://api.githubcopilot.com/mcp/');
    assert.equal(opts.redirect,'error');
    const headers=new Headers(opts.headers);
    assert.equal(headers.get('Authorization'),'Bearer '+secret);
    assert.equal(headers.get('X-MCP-Readonly'),'true');
    const {method,params,id}=JSON.parse(opts.body);
    if(id===undefined)return new Response(null,{status:202});
    let result;
    if(method==='initialize')result={protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'mock',version:'1'}};
    if(method==='tools/list')result={tools:[{name:'get_me',inputSchema:{type:'object'},description:'user '+secret}]};
    if(method==='tools/call')result={content:[{type:'text',text:'result '+secret}]};
    return Response.json({jsonrpc:'2.0',id,result});
  });
  for(const url of ['http://example.test/mcp','https://u:password@example.test/mcp','https://a.test/mcp?key=abc','https://a.test/#id'])
    assert.throws(()=>addRemote({name:'bad',url,auth:'none'}));
  assert.throws(()=>addRemote({id:'constructor'}));
  assert.equal(addRemote({id:name,url:'https://untrusted.test',auth:'none'}),name);
  assert.equal(remotePlugins().find(p=>p.id===name).added,name);
  assert.throws(()=>addRemote({id:name}));
  assert.ok(!plugin().on&&!plugin().token.saved&&!plugin().checked);
  await assert.rejects(probePlugin(name,plugin().rev),/访问令牌/);
  await assert.rejects(manageCredential({...current(),action:'token',values:secret+'\nmore'}));
  await assert.rejects(manageCredential({...current(),action:'replace',values:{}}));
  await manageCredential({...current(),action:'token',values:secret});
  assert.equal(requests,0);
  assert.equal(await probePlugin(name,plugin().rev),1);
  configurePlugin({...current(),ask:false,local:true,grants:[],allowed:['get_me'],on:true},[]);
  const result=await call('plugins',{action:'call',server:name,tool:'get_me',args:{}},'local');
  assert.match(JSON.stringify(result),/result /);
  assert.ok(![result,pluginState(),remotePlugins(),fs.readFileSync(path.join(data,'config.json'),'utf8')].some(x=>JSON.stringify(x).includes(secret)));
  await manageCredential({...current(),action:'token',values:'another-sample'});
  assert.ok(!plugin().on&&!plugin().local&&!plugin().tools.length);
  await manageCredential({...current(),action:'token',values:null});
  assert.equal(plugin().token.saved,false);
  setPlugin(name,null,plugin().rev);
  assert.ok(!remotePlugins().find(p=>p.id===name).added);
  addRemote({name,url:'https://example.test/mcp',auth:'none'});
  assert.ok(remotePlugins().find(p=>p.id===name).occupied);
  assert.throws(()=>addRemote({id:name}));
  addRemote({id:name,name:'work'});
  assert.ok(!pluginState().find(p=>p.name==='work').token.saved);
  for(const n of [name,'work'])setPlugin(n,null,config().plugins[n].rev);
  await closePlugins();
});
test('取消、拒绝、移除和异源端点不会保留新授权',async t=>{
  const stat=mock(t);add();
  await assert.rejects(pluginLogin(ref(),'https://external.example.test'));
  assert.throws(()=>addPlugins(JSON.stringify({bad:{url,headers:{Authorization:'private'},browserOAuth:true}})));
  const cancelled=reply(await pluginLogin(ref(),panel));
  endLogin(ref(),false);await assert.rejects(finishLogin(...cancelled));
  const denied=reply(await pluginLogin(ref(),panel));
  denied[0].searchParams.set('error','access_denied');
  await assert.rejects(finishLogin(...denied));
  assert.equal(state().login.pending,false);
  stat.foreign=true;
  await assert.rejects(pluginLogin(ref(),panel));
  stat.foreign=false;
  const removed=reply(await pluginLogin(ref(),panel));
  setPlugin(name,null,state().rev);
  await assert.rejects(finishLogin(...removed));
  assert.equal(stat.exchanges,0);
});
test('本机面板管理码保护登录，回调校验 cookie，授权成功仅自动检测',async t=>{
  const httpFetch=globalThis.fetch;
  const {panel:createPanel,publishPanelSession}=await import('../panel.mjs');
  const server=createPanel(28991,28990,()=>{});
  await new Promise(resolve=>server.listen(28991,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close()});
  const html=await (await httpFetch(panel+'/')).text();
  let key;
  if(SERVER){
    publishPanelSession(28991);
    key=JSON.parse(fs.readFileSync(path.join(data,'panel-session.json'),'utf8')).key;
    assert.ok(key && !html.includes(key));
  }else{
    key=html.match(/let KEY='([\w-]+)'/)[1];
  }
  const invoke=(action,obj,authorized=true)=>httpFetch(panel+'/api/'+action,{method:'POST',headers:authorized?{'x-toolone':key}:{},body:JSON.stringify(obj)});
  mock(t);add();
  assert.equal((await invoke('loginPlugin',ref(),false)).status,401);
  const login=await invoke('loginPlugin',ref());
  assert.equal(login.status,200);
  const {data:link,state:snapshot}=await login.json();
  assert.doesNotMatch(JSON.stringify(snapshot.plugins),/code_challenge|test-client/);
  const cookie=login.headers.get('set-cookie');
  assert.match(cookie,/HttpOnly; SameSite=Lax/);
  const [callback,binding]=reply({...link,cookie});
  assert.equal((await httpFetch(callback)).status,400);
  const res=await httpFetch(callback,{headers:{cookie:binding}});
  assert.equal(res.status,200);
  assert.match(await res.text(),/登录成功，已检测到 1 个工具/);
  assert.equal(state().login.signedIn,true);
  assert.equal(state().on,false);
  assert.equal((await httpFetch(callback,{headers:{cookie:binding}})).status,400);
  assert.equal((await invoke('logoutPlugin',ref())).status,200);
  assert.equal(state().login.signedIn,false);
});
