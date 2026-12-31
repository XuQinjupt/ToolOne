// Manage just this installation. Never kill a PID or print credentials to logs.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { DATA, HUB, VERSION } from '../hub/config.mjs';

const sessionFile=path.join(DATA,'panel-session.json');
const log=path.join(DATA,'server.log');
async function session(){
  try {
    const s=JSON.parse(fs.readFileSync(sessionFile,'utf8'));
    if(!Number.isInteger(s.port)||!s.id||!/^[\w-]{32}$/.test(s.key))return;
    const url='http://127.0.0.1:'+s.port;
    const response=await fetch(url+'/ping',{redirect:'error',signal:AbortSignal.timeout(1500)});
    if(response.headers.get('x-toolone-instance')===s.id && await response.text()==='toolone')return {...s,url};
  }catch{}
}
async function main(action){
  let current=await session();
  if(action==='start'&&!current){
    fs.mkdirSync(DATA,{recursive:true,mode:0o700});
    const fd=fs.openSync(log,'a',0o600);
    const child=spawn(process.execPath,[path.join(HUB,'main.mjs'),'--headless-server'],{
      cwd:HUB,detached:true,windowsHide:true,stdio:['ignore',fd,fd],env:{...process.env,TOOLONE_NO_DIALOG:'1',TOOLONE_LOOP:''}
    });
    fs.closeSync(fd);
    child.unref();
    for(let i=0;i<150;i++){
      await delay(100);
      current=await session();
      if(current||child.exitCode!==null)break;
    }
    if(!current)throw new Error('没有确认启动成功，请检查 '+log+' 以及监听端口。');
  }
  if(!current){
    console.log('当前安装目录没有可连接的 ToolOne 服务。');
    if(action!=='stop')process.exitCode=1;
    return;
  }
  if(action.startsWith('vault-')){
    const op=action.slice(6),status=op==='status';
    if(!['status','lock','init','unlock','change'].includes(op))throw new Error('未知凭据操作。');
    let input='';
    if(!status&&op!=='lock'){
      if(process.stdin.isTTY)throw new Error('请用 bash start.sh 输入主密码。');
      process.stdin.setEncoding('utf8');
      for await(const chunk of process.stdin){input+=chunk;if(input.length>2048)throw new Error('主密码过长。')}
    }
    const [password,next]=input.split('\n');
    const r=await fetch(current.url+'/api/'+(status?'state':'vault'),{
      method:status?'GET':'POST',headers:{'x-toolone':current.key},redirect:'error',signal:AbortSignal.timeout(45000),
      body:status?undefined:JSON.stringify({action:op,kind:'password',password,next})});
    const response=await r.json();
    if(!r.ok)throw new Error(response.error||'凭据操作失败。');
    const v=(status?response:response.state).vault;
    console.log('凭据库',v.kind,!v.initialized?'未初始化':v.unlocked?'已解锁':'已锁定','已加密',v.protectedCount,'待迁移',v.migration,'异常',v.damaged);
    if(v.problem)console.log(v.problem);
    return;
  }
  if(action==='stop'){
    const r=await fetch(current.url+'/api/quit',{method:'POST',headers:{'x-toolone':current.key},body:'{}',redirect:'error',signal:AbortSignal.timeout(4000)});
    if(!r.ok)throw new Error('退出请求未获授权。');
    await r.text();
    for(let i=0;i<90;i++){
      await delay(100);
      if((await session())?.id!==current.id){console.log('ToolOne 已停止。');return}
    }
    throw new Error('尚未确认退出，请检查服务日志。');
  }
  if(!['start','code','status'].includes(action))throw new Error('未知操作。');
  console.log('ToolOne '+(current.version||VERSION)+' 正在运行。');
  if(current.serveOrigin) console.log('Tailscale 私网面板  '+current.serveOrigin+'/');
  else {
    console.log('SSH 参数  -L 127.0.0.1:'+current.forward+':127.0.0.1:'+current.port);
    console.log('本机浏览器  http://127.0.0.1:'+current.forward+'/');
  }
  if(action!=='status' && process.stdout.isTTY)console.log('管理码（仅自己使用）  '+current.key);
  else console.log('请在 SSH 交互终端执行 bash start.sh code 查看管理码。');
}
main(process.argv[2]).catch(e=>{console.error(e.message);process.exitCode=1});
