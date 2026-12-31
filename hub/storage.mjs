// Local administrator operations only. Never accept a path to remove from a client.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {DATA,HOME,UserError,writeAtomic,sha} from './config.mjs';
import {checkRoot,resolveLocal,within} from './paths.mjs';
import {trashTransaction} from './files.mjs';

const trash=path.join(DATA,'trash'), changes=path.join(DATA,'changes');
const policyFile=path.join(DATA,'storage-policy.json');
const backupRoot=path.join(HOME,'data'), backups=path.join(backupRoot,'backups');
const standard=path.relative(path.join(backupRoot,'hub'),DATA)==='';
const day=86400000,MiB=1048576;
const fail=message=>{throw new UserError(message)};
const stale=()=>fail('项目已变化或不可用，请刷新后重新选择。');
const defaults={days:0,limitMB:1024};
const valid=p=>[0,7,30].includes(p?.days)&&Number.isSafeInteger(p.limitMB)&&p.limitMB>=0&&p.limitMB<=1048576;
let notice=null, running=false, checking=false, preview, lastRun=null;
export const storageNotice=()=>notice;
function stat(f){return fs.lstatSync(f,{throwIfNoEntry:false})}
function same(a,b){return path.relative(a,b)===''}
function safe(f,s=stat(f)){
  return !!s&&!s.isSymbolicLink()&&(s.isDirectory()||s.isFile())&&same(fs.realpathSync.native(f),f);
}
function policy(){
  try{
    const s=stat(policyFile);
    if(!s)return defaults;
    if(s.isFile()&&safe(policyFile,s)&&s.size<4096){
      const p=JSON.parse(fs.readFileSync(policyFile,'utf8'));
      if(valid(p))return {days:p.days,limitMB:p.limitMB};
    }
  }catch{}
  return {...defaults,invalid:true};
}
function updateNotice(list,p){
  const bytes=list.reduce((sum,x)=>sum+x.bytes,0);
  notice=p.limitMB&&bytes>=p.limitMB*MiB?{bytes,limitMB:p.limitMB}:null;
}
function names(dir){
  const s=stat(dir);
  if(!s)return [];
  if(!safe(dir,s)||!s.isDirectory())fail('存储目录异常，无法安全访问。');
  return fs.readdirSync(dir).sort();
}
function tag(s,device=s.dev){
  return [device,s.ino,s.mode,s.size,s.mtimeMs,s.ctimeMs,s.nlink].join(':');
}
// Yield between small batches so large browser caches do not stall MCP requests.
// A link, mount or incomplete scan makes the entire item ineligible for mutation.
async function measure(file,details=false){
  const tree=[],sum=crypto.createHash('sha256'),queue=[file];
  let bytes=0,files=0,unsafe=false,count=0,device;
  while(queue.length){
    const f=queue.pop();
    if(++count>250000){unsafe=true;break}
    if(count%96===0)await yieldTurn();
    try{
      const s=stat(f);
      if(!s||s.isSymbolicLink()||(!s.isFile()&&!s.isDirectory())||
        (device!==undefined&&s.dev!==device)||((details||count===1)&&!safe(f,s))){
        unsafe=true;continue;
      }
      device=s.dev;
      if(details){
        const stamp=tag(s);
        sum.update(JSON.stringify([path.relative(file,f),stamp]));
        tree.push({f,stamp,s});
      }
      if(s.isDirectory()){
        for(const name of fs.readdirSync(f).sort().reverse())queue.push(path.join(f,name));
      }else{
        if(s.nlink>1&&details)unsafe=true;
        bytes+=s.size;files++;
      }
    }catch{unsafe=true}
  }
  return {bytes,files,unsafe,tree,hash:sum.digest('hex')};
}
function record(wrapper,child){
  const match=/^(\d{15}-[a-f0-9]{6})-(\d+)$/.exec(wrapper);
  if(!match)return null;
  try{
    const file=path.join(changes,match[1]+'.json'),s=stat(file);
    if(!s?.isFile()||s.size>8*MiB||s.nlink!==1||!safe(file,s))return null;
    const raw=fs.readFileSync(file,'utf8'),meta=JSON.parse(raw),op=meta.ops[Number(match[2])];
    if(meta.id!==match[1]||meta.undone||!Array.isArray(meta.ops)||op?.kind!=='move'||op.storageResolved||
      op.to!==child||!path.isAbsolute(op.from)||path.basename(op.from)!==path.basename(child))return null;
    return {file,meta,op,stamp:sha(JSON.stringify([meta.id,meta.time,op])),time:Date.parse(meta.time)};
  }catch{return null}
}
function sources(kind){
  if(kind==='trash')return names(trash).map(n=>path.join(trash,n));
  if(kind==='logs')return ['activity.jsonl.old','activity.jsonl','server.log'].map(n=>path.join(DATA,n)).filter(f=>stat(f)?.isFile());
  if(kind==='backups'&&standard){
    return [...names(backupRoot).filter(n=>/^upgrade-backup-\d+\.\d+\.\d+(?:-rc\.\d+)?-\d{8}-\d{4,6}$/.test(n)).map(n=>path.join(backupRoot,n)),
      ...names(backups).filter(n=>/^rc\d+-before-rc\d+-\d{8}-\d{6}$/.test(n)).map(n=>path.join(backups,n))];
  }
  return [];
}
async function inspect(kind,file,keep=false){
  const item=await measure(file,true);
  let name=path.basename(file),child,rec,original=null,time=item.tree[0]?.s.mtimeMs||0,estimated=false;
  const top=item.tree[0]?.s;
  if(kind==='trash'){
    estimated=true;
    time=top?.birthtimeMs>0?top.birthtimeMs:top?.mtimeMs||0;
    const children=item.tree.filter(n=>path.dirname(n.f)===file);
    if(!top?.isDirectory()||children.length!==1||!/^(\d{15}-[a-f0-9]{6}-\d+|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/.test(name))item.unsafe=true;
    else{
      child=children[0].f;
      rec=record(name,child);
      name=path.basename(child);
      if(rec){
        original=rec.op.from;
        if(Number.isFinite(rec.time)){time=rec.time;estimated=false}
      }else if(time>Date.now()-5*60000)item.unsafe=true;
    }
  }
  if(kind==='backups'&&!top?.isDirectory())item.unsafe=true;
  // Node 22.12 on Windows can report dev=0 for lstat even on the drive
  // root. Bind the preview to the actual volume and full file ID via a
  // read-only handle, then require the same identity before truncation.
  let identity;
  if(kind==='logs'&&!name.endsWith('.old')&&!item.unsafe){
    try{
      const fd=fs.openSync(file,'r');
      try{identity=logIdentity(fd,item.tree[0])}finally{fs.closeSync(fd)}
    }catch{item.unsafe=true}
  }
  const id=sha(JSON.stringify([kind,file,item.hash,rec?.stamp,identity]));
  const row={id,kind,name,original,time,estimated,bytes:item.bytes,files:item.files,unsafe:item.unsafe,
    active:kind==='logs'&&!name.endsWith('.old')};
  return keep?{row,file,tree:item.tree,rec,child,identity}:row;
}
async function entries(kind){
  const out=[];
  for(const f of sources(kind))out.push(await inspect(kind,f));
  return out;
}
async function report(){
  const items=[],groups=[];
  let partial=false;
  for(const kind of ['trash','logs','backups']){
    try{items.push(...await entries(kind))}catch{partial=true}
  }
  const trashList=items.filter(i=>i.kind==='trash'),p=policy();
  updateNotice(trashList,p);
  for(const [kind,label] of [['trash','回收站'],['logs','运行日志'],['backups','升级备份']]){
    groups.push({label,bytes:items.filter(x=>x.kind===kind).reduce((n,x)=>n+x.bytes,0)});
  }
  const skip=new Set([trash,changes,...sources('logs')]);
  async function group(label,files){
    let bytes=0;
    for(const file of files){
      try{
        if(!stat(file))continue;
        const size=await measure(file);
        bytes+=size.bytes; partial||=size.unsafe;
      }catch{partial=true}
    }
    groups.push({label,bytes});
  }
  await group('撤销记录',[changes]);
  await group('其他运行数据',names(DATA).map(n=>path.join(DATA,n)).filter(f=>!skip.has(f)));
  if(standard){
    await group('程序及依赖',names(HOME).filter(n=>!['data','dist','workspace'].includes(n)).map(n=>path.join(HOME,n)));
    await group('发布文件',[path.join(HOME,'dist')]);
    await group('示例与工作区',[path.join(HOME,'workspace')]);
    try{
      const roots=new Set(sources('backups'));
      await group('其他数据',[...names(backupRoot).map(n=>path.join(backupRoot,n)).filter(f=>f!==DATA&&f!==backups&&!roots.has(f)),
        ...names(backups).map(n=>path.join(backups,n)).filter(f=>!roots.has(f))]);
    }catch{partial=true}
  }
  return {groups,items:items.sort((a,b)=>b.bytes-a.bytes),policy:p,lastRun,standard,
    partial:partial||items.some(x=>x.unsafe),at:Date.now()};
}

// Only remove the exact, rechecked tree, bottom up. Never recurse through new entries.
function verify(node,dir=false){
  const current=stat(node.f);
  if(!safe(node.f,current)||current.ino!==node.s.ino||current.dev!==node.s.dev||
     (!dir&&tag(current)!==node.stamp))stale();
}
function finish(item,reason){
  if(!item.rec)return;
  const current=record(path.basename(item.file),item.child);
  if(!current||current.stamp!==item.rec.stamp)stale();
  current.op.storageResolved=reason;
  writeAtomic(current.file,JSON.stringify(current.meta));
}
function logIdentity(fd,node){
  const handle=fs.fstatSync(fd);
  const device=process.platform==='win32'&&node.s.dev===0?handle.dev:node.s.dev;
  if(tag(handle)!==tag(node.s,device))stale();
  const exact=fs.fstatSync(fd,{bigint:true});
  if(exact.ino!==fs.lstatSync(node.f,{bigint:true}).ino)stale();
  verify(node);
  return [exact.dev,exact.ino,exact.mtimeNs,exact.ctimeNs].join(':');
}
async function removeItem(item,reason){
  const {tree,row}=item;
  if(row.active){
    verify(tree[0]);
    const fd=fs.openSync(item.file,'r+');
    try{
      if(logIdentity(fd,tree[0])!==item.identity)stale();
      fs.ftruncateSync(fd,0);
    }finally{fs.closeSync(fd)}
    return;
  }
  for(let i=tree.length-1;i>=0;i--){
    const n=tree[i],dir=n.s.isDirectory();
    verify(n,dir);
    if(dir)fs.rmdirSync(n.f);else fs.unlinkSync(n.f);
    if(i%96===0&&i)await yieldTurn();
  }
  finish(item,reason);
}
async function refresh(item){
  const again=await inspect(item.row.kind,item.file,true);
  if(again.row.unsafe||again.row.id!==item.row.id)stale();
  return again;
}
function destination(item,folder){
  if(!folder&&!item.row.original)fail('缺少原路径，请选择恢复目录。');
  const parent=folder||path.dirname(item.row.original);
  const dir=checkRoot(parent);
  if(!same(dir,parent))fail('目标目录包含链接，请选择真实目录。');
  const target=path.join(dir,item.row.name);
  if(within(target,DATA)||within(target,backupRoot)||!same(target,resolveLocal(target,{anywhere:true,write:true,noLink:true})))stale();
  if(stat(target))fail('目标已存在，不会覆盖。请选择另一个目录。');
  return target;
}
async function restore(item,folder){
  const target=destination(item,folder);
  // Exclusive creates prevent replacing unrelated data, including on another volume.
  // Keep the source intact until the entire copy has succeeded.
  const output=n=>{
    const dest=path.join(target,path.relative(item.child,n.f));
    if(!within(dest,target)||!same(dest,resolveLocal(dest,{anywhere:true,write:true,noLink:true})))stale();
    return dest;
  };
  // Check protected descendants before beginning a potentially long copy.
  for(let i=1;i<item.tree.length;i++){
    output(item.tree[i]);
    if(i%96===0)await yieldTurn();
  }
  for(const n of item.tree.slice(1)){
    verify(n);
    const dest=output(n);
    if(n.s.isDirectory())fs.mkdirSync(dest,{mode:(n.s.mode&0o777)|0o700});
    else{
      await fs.promises.copyFile(n.f,dest,fs.constants.COPYFILE_EXCL|fs.constants.COPYFILE_FICLONE);
      if(!safe(dest)||stat(dest).size!==n.s.size)stale();
      fs.utimesSync(dest,n.s.atime,n.s.mtime);
    }
  }
  await removeItem(await refresh(item),'restored');
}
function expired(x,days,now){
  return days>0&&!x.unsafe&&!!x.original&&!x.estimated&&x.time>0&&x.time<=now-days*day;
}
async function clean(list,automatic=false){
  let removed=0,bytes=0,clearedActivity=false;
  const errors=[];
  for(const entry of list){
    try{
      const item=await refresh(entry);
      if(automatic&&!expired(item.row,policy().days,Date.now()))continue;
      await removeItem(item,'purged');
      if(item.row.kind==='logs'&&item.row.name==='activity.jsonl')clearedActivity=true;
      removed++;bytes+=item.row.bytes;
    }catch{errors.push(entry.row.name)}
  }
  return {removed,bytes,errors,clearedActivity};
}
async function mutate(o){
  if(o.action==='policy'){
    if(!valid(o)||o.days&&o.confirm!==true)fail('保留期限或提醒容量不正确，或未确认自动清理。');
    const policy={days:o.days,limitMB:o.limitMB};
    writeAtomic(policyFile,JSON.stringify(policy));
    return {policy};
  }
  if(o.action==='purge'){
    const p=preview;
    if(!p||o.token!==p.token||p.until<Date.now()||o.confirm!==true)fail('清理确认无效或已过期，请重新预览。');
    preview=null;
    return clean(p.list);
  }
  const {kind,id,action}=o;
  if(!['trash','logs','backups'].includes(kind)||!['restore','preview'].includes(action))fail('不支持的存储操作。');
  if(action==='restore'&&(kind!=='trash'||id==='all'||(o.folder!==undefined&&typeof o.folder!=='string')))stale();
  const list=[];
  for(const file of sources(kind)){
    const row=await inspect(kind,file);
    if(id===row.id||id==='all'&&!row.unsafe){
      if(row.unsafe)stale();
      list.push({row,file});
    }
  }
  if(!list.length)stale();
  if(action==='restore'){
    if(list.length!==1)stale();
    await restore(await refresh(list[0]),o.folder);
    return {restored:true};
  }
  preview={list,token:crypto.randomUUID(),until:Date.now()+120000};
  return {token:preview.token,items:list.map(x=>x.row)};
}
export async function storageAction(o){
  if(running)fail('存储管理正在处理其他请求，请稍后再试。');
  running=true;
  try{
    if(o.action==='report')return await report();
    const data=await trashTransaction(()=>mutate(o));
    if(o.action!=='preview')updateNotice(await entries('trash'),policy());
    return data;
  }catch(e){
    if(e instanceof UserError)throw e;
    fail('操作未全部完成，请刷新并检查目录权限、占用和剩余空间。恢复失败时请核对目标目录，避免重复复制。');
  }finally{running=false}
}
// Called only by the running HTTP service. No background process or OS task.
export async function checkStorage(now=Date.now()){
  if(checking||running)return;
  checking=true;
  try{
    const p=policy();
    if(!p.days&&!p.limitMB){notice=null;return}
    const list=[];
    for(const file of sources('trash')){
      const row=await inspect('trash',file);
      list.push({row,file});
    }
    updateNotice(list.map(x=>x.row),p);
    if(running)return;
    const due=list.filter(x=>expired(x.row,p.days,now));
    if(!due.length)return;
    running=true;
    try{
      const result=await trashTransaction(()=>clean(due,true));
      lastRun={time:Date.now(),removed:result.removed,failed:result.errors.length};
      updateNotice(await entries('trash'),policy());
    }finally{running=false}
  }catch{lastRun={time:Date.now(),removed:0,failed:1}}
  finally{checking=false}
}
export function startStorage(){
  setTimeout(()=>void checkStorage(),3000).unref();
  setInterval(()=>void checkStorage(),5*60000).unref();
}
