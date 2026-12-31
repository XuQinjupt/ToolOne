import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {promisify} from 'node:util';

const derive=promisify(crypto.scrypt);
const random=()=>crypto.randomBytes(32);
const encode=b=>b.toString('base64');
const decode=s=>Buffer.from(s,'base64');
const passwordKey=(password,salt)=>derive(password,decode(salt),32,{N:65536,r:8,p:2,maxmem:96*1024*1024});
function encrypt(key,value,context){
  const iv=crypto.randomBytes(12);
  const c=crypto.createCipheriv('aes-256-gcm',key,iv);
  c.setAAD(Buffer.from('ToolOne/v1/'+context));
  const data=Buffer.concat([c.update(value),c.final()]);
  return {iv:encode(iv),data:encode(data),tag:encode(c.getAuthTag())};
}
function decrypt(key,box,context){
  const iv=decode(box.iv),tag=decode(box.tag);
  if(iv.length!==12||tag.length!==16)throw Error();
  const c=crypto.createDecipheriv('aes-256-gcm',key,iv);
  c.setAAD(Buffer.from('ToolOne/v1/'+context));c.setAuthTag(tag);
  return Buffer.concat([c.update(decode(box.data)),c.final()]);
}
// Never put a password or an encryption key in a process argument.
function run(exe,args,input=''){
  const r=spawnSync(exe,args,{input,encoding:'utf8',timeout:20000,windowsHide:true,maxBuffer:65536});
  if(r.status!==0||r.error)throw Error();
  return r.stdout.trim();
}
function windowsKey(input,opening){
  const code="$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;"+
    "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd());"+
    "$r=[System.Security.Cryptography.ProtectedData]::"+(opening?'Unprotect':'Protect')+
    "($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);"+
    "[Console]::Write([Convert]::ToBase64String($r))";
  return decode(run(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command',code],encode(input)));
}
function desktopKey(kind,id,initial){
  if(!/^[a-f0-9-]{36}$/.test(id))throw Error();
  let hex;
  if(kind==='keychain'){
    const bin='/usr/bin/security';
    if(initial)run(bin,['-i'],'add-generic-password -a '+id+' -s ToolOne -w '+initial.toString('hex')+'\n');
    hex=run(bin,['find-generic-password','-a',id,'-s','ToolOne','-w']);
  }else{
    const bin='/usr/bin/secret-tool',attrs=['application','ToolOne','vault',id];
    if(initial)run(bin,['store','--label=ToolOne',...attrs],initial.toString('hex'));
    hex=run(bin,['lookup',...attrs]);
  }
  if(!/^[a-f0-9]{64}$/.test(hex))throw Error();
  const key=Buffer.from(hex,'hex');
  if(initial&&!key.equals(initial))throw Error();
  return key;
}
export function makeVault({dir,home,atomic,Failure=Error,platform=process.platform,keyFile=process.env.TOOLONE_VAULT_KEY_FILE}){
  const file=path.join(dir,'vault.json'),marker=path.join(dir,'vault.locked');
  const native=platform==='win32'?'dpapi':platform==='darwin'?'keychain':null;
  const defaults=keyFile?'file':native||'password';
  let key=null,observedLock=false,attempted=false,version=0,busy=false,meta=null,problem='',retry=0;
  const fail=msg=>{throw new Failure(msg)};
  const session=()=>{key?.fill(0);key=null;version++};
  function external(){
    if(!keyFile||!path.isAbsolute(keyFile))throw Error();
    const resolved=fs.realpathSync.native(keyFile);
    const inside=root=>{const rel=path.relative(root,resolved);return !path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep)};
    if(resolved!==keyFile||inside(dir)||inside(home))throw Error();
    const st=fs.lstatSync(resolved);
    if(!st.isFile()||st.size>128||st.nlink!==1||(platform!=='win32'&&(st.uid!==process.getuid()||(st.mode&0o077))))throw Error();
    const raw=fs.readFileSync(resolved,'utf8').trim();
    if(!/^[a-fA-F0-9]{64}$/.test(raw))throw Error();
    return Buffer.from(raw,'hex');
  }
  function load(){
    if(!fs.existsSync(file)){
      const config=path.join(dir,'config.json');
      if(fs.existsSync(config)&&Object.values(JSON.parse(fs.readFileSync(config,'utf8').replace(/^\uFEFF/,'')).plugins||{}).some(p=>p?.sealed))throw Error();
      return null;
    }
    const m=JSON.parse(fs.readFileSync(file,'utf8'));
    if(m.v!==1||!/^[a-f0-9-]{36}$/.test(m.id)||!['file','password','dpapi','keychain','secret-service'].includes(m.kind))throw Error();
    return m;
  }
  function create(m){
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const tmp=file+'.'+crypto.randomUUID()+'.tmp';
    fs.writeFileSync(tmp,JSON.stringify(m),{flag:'wx',mode:0o600});
    try{fs.linkSync(tmp,file)}finally{fs.unlinkSync(tmp)}
  }
  function commit(m,bytes){
    if(bytes.length!==32)throw Error();
    fs.rmSync(marker,{force:true});
    session();observedLock=false;meta=m;key=bytes;attempted=true;problem='';retry=0;
  }
  function openNative(kind){
    const old=load(),m=old||{v:1,id:crypto.randomUUID(),kind};
    if((old&&kind!==old.kind)||!['dpapi','keychain','secret-service','file'].includes(kind))throw Error();
    if(kind!=='file'&&kind!==native&&!(platform==='linux'&&kind==='secret-service'))throw Error();
    const context=m.id+'/'+kind;
    let raw;
    if(kind==='dpapi'){
      raw=old?windowsKey(decode(m.protected),true):random();
      if(!old)m.protected=encode(windowsKey(raw,false));
    }else{
      const wrapping=kind==='file'?external():desktopKey(kind,m.id,old?null:random());
      try{
        raw=old?decrypt(wrapping,m.box,context):random();
        if(!old)m.box=encrypt(wrapping,raw,context);
      }finally{wrapping.fill(0)}
    }
    if(!old)create(m);
    commit(m,raw);
  }
  function sync(){
    if(fs.existsSync(marker)){if(key)session();observedLock=true;attempted=true;return}
    if(observedLock){observedLock=false;attempted=false}
    if(key&&!fs.existsSync(file)){session();problem='凭据库元数据丢失，请从备份恢复。'}
    if(attempted)return;
    attempted=true;
    try{
      meta=load();
      if(meta&&meta.kind!=='password')openNative(meta.kind);
      else if(!meta&&keyFile)openNative('file');
    }catch{problem='凭据库不可用，请检查系统账户、密钥文件或系统密钥环。'}
  }
  function state(){
    sync();
    let m;
    try{m=load()}catch{problem='凭据库元数据损坏，请从备份恢复。'}
    return {kind:m?.kind||defaults,initialized:fs.existsSync(file),unlocked:!!key,problem,
      desktop:platform==='linux'&&fs.existsSync('/usr/bin/secret-tool')&&!!process.env.DBUS_SESSION_BUS_ADDRESS,
      epoch:version};
  }
  function requireKey(){
    sync();
    if(!key&&!fs.existsSync(file)&&defaults!=='password'&&!problem){
      try{openNative(defaults)}catch{fail('系统密钥不可用，未保存。请在凭据中心检查设置。')}
    }
    if(!key)fail('请先在凭据中心初始化或解锁凭据库。');
    return key;
  }
  async function manage(action,{password,next,kind}={}){
    if(busy)fail('凭据库正在处理其他请求。');
    if(action==='lock'){
      if(!fs.existsSync(file))fail('请先初始化。');
      atomic(marker,'locked');observedLock=true;session();attempted=true;return;
    }
    if(!['init','unlock','change'].includes(action))fail('不支持此凭据操作。');
    if(Date.now()<retry)fail('请稍后再试。');
    busy=true;
    try{
      const old=load();
      if((action==='init')===!!old)fail('凭据库状态已变化，请刷新页面。');
      const m=old||{v:1,id:crypto.randomUUID(),kind:kind||defaults};
      if(m.kind!=='password'){
        if(action==='change')fail('只有主密码模式可以更改密码。');
        if(!old&&m.kind==='file'&&defaults!=='file')fail('请先配置外部密钥文件。');
        openNative(m.kind);return;
      }
      const valid=p=>typeof p==='string'&&p.trim().length>0&&p.length>=12&&p.length<=512;
      if(!valid(password)||(action==='change'&&!valid(next)))fail('主密码需为 12 至 512 个字符。');
      const context=m.id+'/password';
      let raw=random();
      if(old){
        const k=await passwordKey(password,m.salt);
        try{raw=decrypt(k,m.box,context)}finally{k.fill(0)}
      }
      if(!old||action==='change'){
        const updated={...m,salt:encode(crypto.randomBytes(16))};
        const k=await passwordKey(old?next:password,updated.salt);
        try{updated.box=encrypt(k,raw,context)}finally{k.fill(0)}
        if(old)atomic(file,JSON.stringify(updated));else create(updated);
        commit(updated,raw);
      }else commit(m,raw);
    }catch(e){
      if(e instanceof Failure&&Failure!==Error)throw e;
      retry=Date.now()+1000;
      fail('未能打开凭据库，请检查主密码、密钥文件或系统密钥环。原数据未更改。');
    }finally{busy=false}
  }
  return {state,manage,requireKey:()=>{requireKey()},epoch:()=>{sync();return version},
    seal:(context,value)=>encrypt(requireKey(),Buffer.from(JSON.stringify(value)),meta.id+'/'+context),
    open:(context,box)=>{
      const bytes=requireKey();
      try{return JSON.parse(decrypt(bytes,box,meta.id+'/'+context).toString())}
      catch{fail('凭据损坏或与当前插件不匹配。')}
    }
  };
}
