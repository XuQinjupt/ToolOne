import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import {root,data,setConfig} from './setup.mjs';

const host='127.0.0.1';
test('Serve 同私网模式只接受本网络设备地址，刷新后移除旧设备，查询异常拒绝访问',async()=>{
  const {tailnetAccess}=await import('../panel.mjs');
  const peer=(name,ip,other={})=>({DNSName:name,InNetworkMap:true,TailscaleIPs:[ip],...other});
  const status={BackendState:'Running',Self:{DNSName:'server.demo.ts.net.'},CurrentTailnet:{MagicDNSSuffix:'demo.ts.net'},Peer:{
    a:peer('pc.demo.ts.net.','100.64.1.20',{AllowedIPs:['10.0.0.0/8']}),
    b:peer('mobile.demo.ts.net.','fd7a:115c:a1e0::1'),
    c:peer('shared.other.ts.net.','100.64.1.21'),
    d:peer('old.demo.ts.net.','100.64.1.22',{Expired:true}),
    e:peer('gone.demo.ts.net.','100.64.1.23',{InNetworkMap:false}),
    f:peer('malicious.more.demo.ts.net.','100.64.1.24')
  }};
  let now=1,calls=0,fail=false;
  const allows=tailnetAccess('server.demo.ts.net',async()=>{calls++;if(fail)throw Error();return status},()=>now);
  assert.deepEqual(await Promise.all(['100.64.1.20','fd7a:115c:a1e0::1'].map(allows)),[true,true]);
  assert.equal(calls,1);
  for(const ip of ['100.64.1.21','100.64.1.22','100.64.1.23','100.64.1.24','10.0.0.1','100.64.1.20, 100.64.1.22',undefined])assert.equal(await allows(ip),false);
  status.Peer.a=peer('new.demo.ts.net.','100.64.1.25');now+=11000;
  assert.equal(await allows('100.64.1.20'),false);
  assert.equal(await allows('100.64.1.25'),true);
  fail=true;now+=11000;
  assert.equal(await allows('100.64.1.25'),false);
  fail=false;now+=11000;status.CurrentTailnet.MagicDNSSuffix='other.ts.net';
  assert.equal(await allows('100.64.1.25'),false);
});
async function listen(onConnection){
  const server=net.createServer(onConnection).listen(0,host);
  await once(server,'listening');
  return server;
}
test('无界面单机：经端口转发登录、限制目录、批准任务、退出、轮换管理码', {timeout:45000},async t=>{
  const ui=await listen(), mcp=await listen(), panelPort=ui.address().port, port=mcp.address().port;
  const sockets=new Set();
  const forward=await listen(socket=>{
    const peer=net.connect(panelPort,host);
    for(const s of [socket,peer]){
      sockets.add(s);
      s.on('error',()=>{socket.destroy();peer.destroy()}).on('close',()=>sockets.delete(s));
    }
    socket.pipe(peer).pipe(socket);
  });
  let child,log='',key;
  t.after(()=>{child?.kill();forward.close();for(const s of sockets)s.destroy()});
  const local=forward.address().port, origin='http://'+host+':'+local;
  ui.close();mcp.close();
  setConfig({port,panelPort,mode:'readonly',exitOnClose:true,popup:true,awake:true});
  const file=path.join(data,'panel-session.json');
  const served='https://server.demo.ts.net:8443';
  fs.writeFileSync(path.join(data,'serve.json'),JSON.stringify({origin:served,clients:['100.64.1.20']}));
  const proxy=(headers={},method='GET',path='/api/state')=>new Promise((resolve,reject)=>{
    const request=http.request({hostname:host,port:panelPort,path,method,headers:{
      host:'server.demo.ts.net:8443','x-forwarded-host':'server.demo.ts.net:8443',
      'x-forwarded-proto':'https','x-forwarded-for':'100.64.1.20','x-toolone':key,origin:served,...headers
    }},r=>{r.resume();resolve(r.statusCode)});
    request.on('error',reject);request.end(method==='POST'?'{}':undefined);
  });
  async function start(){
    child=spawn(process.execPath,[path.join(import.meta.dirname,'..','main.mjs'),'--headless-server','--open'],{
      env:{...process.env,TOOLONE_VAULT_KEY_FILE:'',HOME:path.join(data,'absent'),USERPROFILE:path.join(data,'absent'),TOOLONE_FORWARD_PORT:String(local)}
    });
    for(const s of [child.stdout,child.stderr])s.on('data',d=>log+=d);
    for(let i=0;i<150&&!fs.existsSync(file)&&child.exitCode===null;i++)await delay(100);
    assert.ok(fs.existsSync(file),log);
    const session=JSON.parse(fs.readFileSync(file,'utf8'));
    assert.equal(session.forward,local);
    if(process.platform!=='win32')assert.equal(fs.statSync(file).mode&0o777,0o600);
    key=session.key;
    assert.ok(!log.includes(key));
  }
  const api=async(name,body,token=key,from=origin)=>{
    const res=await fetch(origin+'/api/'+name,{headers:{origin:from,'x-toolone':token},method:body?'POST':'GET',body:body&&JSON.stringify(body)});
    return {status:res.status,...await res.json()};
  };
  const stop=async()=>{
    const end=once(child,'close');
    assert.equal((await api('quit',{})).status,200);
    await end;
    assert.equal(fs.existsSync(file),false);
  };
  await start();
  assert.equal(await proxy(),200);
  assert.equal(await proxy({},'POST','/api/folders'),200);
  assert.equal(await proxy({'x-toolone':''}),401);
  for(const bad of [{'x-forwarded-for':'100.64.1.21'},{'x-forwarded-for':'100.64.1.20, 100.64.1.21'},
    {'x-forwarded-proto':'http'},{'x-forwarded-host':'other.demo.ts.net:8443'},{host:'bad.example'},
    {origin:'https://other.demo.ts.net:8443'},{'tailscale-funnel-request':'?1'}])assert.equal(await proxy(bad),403);
  const html=await (await fetch(origin)).text();
  assert.ok(html.includes('serverLogin')&&!html.includes(key));
  assert.equal((await fetch(origin+'/api/state')).status,401);
  assert.equal((await api('state',null,'wrong')).status,401);
  assert.equal((await api('mode',{mode:'full'},key,'http://'+host+':'+panelPort)).status,403);
  const state=await api('state');
  assert.ok(state.headless&&!state.exitOnClose&&!state.groups.desktop);
  assert.equal(state.mode,'readonly');
  const password='temporary only password';
  const vaultCli=async(op,input='')=>{
    const cli=spawn(process.execPath,[path.join(import.meta.dirname,'../../scripts/server.mjs'),'vault-'+op],{env:{...process.env,TOOLONE_VAULT_KEY_FILE:''}});
    let out='';for(const s of [cli.stdout,cli.stderr])s.on('data',b=>out+=b);
    cli.stdin.end(input);
    const [code]=await once(cli,'close');
    assert.equal(code,0,out);
    assert.ok(!out.includes(password));
    return out;
  };
  assert.equal((await api('vault',{action:'init',password},'wrong')).status,401);
  assert.equal(await proxy({},'POST','/api/vault'),400);
  assert.match(await vaultCli('init',password+'\n'),/已解锁/);
  assert.match(await vaultCli('lock'),/已锁定/);
  assert.match(await vaultCli('unlock',password+'\n'),/已解锁/);
  assert.match(await vaultCli('change',password+'\n'+password+'-new\n'),/已解锁/);
  assert.ok(!JSON.stringify(await api('state')).includes(password));
  const folders=await api('folders',{});
  assert.equal(folders.status,200);
  assert.ok(fs.statSync(folders.data.current).isDirectory());
  assert.equal((await api('folders',{path:data})).status,400);
  assert.deepEqual((await api('state')).roots.map(r=>r.path),[root]);
  assert.equal((await api('exitOnClose',{on:true})).status,400);
  assert.equal((await api('mode',{mode:'careful'})).state.mode,'careful');
  const {data:k}=await api('createKey',{name:'Test',days:7});
  const folder=path.join(root,'共享');
  fs.mkdirSync(folder);
  const result=await api('clientFolder',{id:k.id,path:folder});
  assert.deepEqual(result.state.connections.find(c=>c.id===k.id).perm.roots,[folder]);
  const rest=(name,body)=>fetch('http://'+host+':'+port+'/rest/'+name,{method:'POST',headers:{authorization:'Bearer '+k.key,'content-type':'application/json'},body:JSON.stringify(body)}).then(r=>r.json());
  const hidden=await rest('run_command',{shell:'node',command:'console.log("unavailable")'});
  assert.match(hidden.text,/没有这个工具/);
  assert.equal((await api('client',{id:k.id,roots:null})).status,200);
  const pending=await rest('run_command',{shell:'node',command:'console.log("approved")',wait:0});
  const [approval]=(await api('state')).approvals;
  assert.ok(approval,pending.text);
  assert.equal((await api('answer',{id:approval.id,choice:'once'})).status,200);
  const done=await rest('process',{action:'read',job:pending.structuredContent.job,wait:8});
  assert.match(done.text,/approved/);
  const old=key;
  await stop();await start();
  assert.equal((await api('state',null,old)).status,401);
  assert.equal((await api('state')).mode,'careful');
  assert.match(await vaultCli('status'),/已锁定/);
  assert.match(await vaultCli('unlock',password+'-new\n'),/已解锁/);
  assert.ok(!log.includes(password));
  await stop();
});
