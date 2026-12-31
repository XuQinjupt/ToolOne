// Windows and macOS launchers return after the browser service is ready.
// The supervisor owns only this child, and exits with it unless the UI requested restart.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DATA,HUB } from '../hub/config.mjs';

const quiet=process.argv.includes('--quiet');
if(process.argv.includes('--supervise')){
  const run=open=>{
    const child=spawn(process.execPath,[path.join(HUB,'main.mjs'),...(open?['--open']:[])],{
      cwd:HUB,windowsHide:true,stdio:['ignore','inherit','inherit','ipc'],
      env:{...process.env,TOOLONE_LOOP:'1'}
    });
    child.once('error',e=>{console.error(e.message);process.exitCode=1});
    child.once('message',msg=>{
      if(process.connected)process.send(msg,()=>process.disconnect());
    });
    child.once('exit',code=>{
      if(code===75)run(false);
      else process.exitCode=code??1;
    });
  };
  run(!quiet);
}else{
  fs.mkdirSync(DATA,{recursive:true,mode:0o700});
  const log=path.join(DATA,'server.log');
  const fd=fs.openSync(log,'a',0o600);
  const supervisor=spawn(process.execPath,[import.meta.filename,'--supervise',...(quiet?['--quiet']:[])],{
    cwd:HUB,detached:true,windowsHide:true,stdio:['ignore',fd,fd,'ipc']
  });
  fs.closeSync(fd);
  supervisor.once('message',msg=>{
    console.log('ToolOne  http://127.0.0.1:'+msg.port+'/');
    supervisor.unref();
  });
  supervisor.once('exit',code=>{
    if(code!==0){console.error('启动失败，请查看 '+log);process.exitCode=1}
  });
}
