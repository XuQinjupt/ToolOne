// Read installed metadata only. Never invoke npm, Python, shell wrappers or discovered programs.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Worker, workerData, parentPort } from 'node:worker_threads';
import { parse as jsonc } from 'jsonc-parser';
import { config, HOME, WIN, MAC, sha, UserError } from './config.mjs';
import { blocked, within } from './paths.mjs';
import { scan, normalize, describe, validName } from './plugin-sources.mjs';

const join=path.join;
const marker=/(?:^|[-_.@/])mcp(?:$|[-_./])/i;
const key=p=>WIN?path.normalize(p).toLowerCase():path.normalize(p);
const local=p=>typeof p==='string'&&path.isAbsolute(p)&&!/^[/\\]{2}/.test(p)&&(!WIN||/^[a-z]:[\\/]/i.test(p));
const dir=p=>{try{return fs.lstatSync(p).isDirectory()}catch{return false}};
const plain=p=>{try{return fs.lstatSync(p).isFile()}catch{return false}};
const real=p=>{try{return fs.realpathSync.native(p)}catch{return ''}};
const version=v=>typeof v==='string'&&/^[0-9][a-z0-9_.+-]{0,39}$/i.test(v)?v:'';
const cleanName=name=>name.replace(/^@/,'').replaceAll('/','-').slice(0,64);
export function scanFolders(){
  const list=config().pluginScanFolders;
  return Array.isArray(list)?list.filter(local).slice(0,12):[];
}
function checkedRoot(input){
  const p=typeof input==='string'?input.trim().replace(/^"|"$/g,''):'';
  if(!local(p)||!dir(p))throw new UserError('请输入存在的本机目录绝对路径，不支持网络地址或目录链接。');
  const resolved=real(p);
  if(!local(resolved)||resolved===path.parse(resolved).root||blocked(resolved))
    throw new UserError('请选择具体的插件目录，不能扫描整盘或受保护的目录。');
  return resolved;
}

// All traversal is bounded, including packages in large development environments.
export function inventory({folders=[],automatic=true,siblings=path.dirname(HOME),home=os.homedir(),app,addDir,removeDir}={}){
  if(addDir!==undefined){
    const selected=checkedRoot(addDir);
    folders=[selected,...folders.filter(f=>key(f)!==key(selected))];
    if(folders.length>12)throw new UserError('最多保存 12 个扫描目录。');
  }
  if(removeDir!==undefined)folders=folders.filter(f=>f!==removeDir);
  const result=scan({home,app});
  const {found,sources,settings}=result;
  const seen=new Set(),entries=new Set(),scripts=new Set();
  let left=18000,bytes=24*1024*1024,limited=false,remaining=250;
  const list=(p,max=1200)=>{
    if(!dir(p))return [];
    const dirs=[];
    let h;
    try{
      h=fs.opendirSync(p);
      for(let d;(d=h.readSync());){
        if(--left<0||dirs.length>=max){limited=true;break}
        if(d.isDirectory()&&!d.isSymbolicLink())dirs.push(d.name);
      }
    }catch{}finally{h?.closeSync()}
    return dirs.sort();
  };
  function read(file){
    try{
      const stat=fs.lstatSync(file);
      if(!stat.isFile()||key(real(file))!==key(file))return '';
      if(stat.size>524288||stat.size>bytes){limited=true;return ''}
      bytes-=stat.size;
      return fs.readFileSync(file,'utf8').replace(/^\uFEFF/,'');
    }catch{return ''}
  }
  function json(file){
    const raw=read(file);
    if(!raw)return;
    const errors=[];
    const value=jsonc(raw,errors,{allowTrailingComma:true});
    if(!errors.length&&value&&typeof value==='object'&&!Array.isArray(value))return value;
  }
  function emit(name,spec,from,file,meta={}){
    if(!validName(name)||!remaining||entries.has(key(file)+'|'+name))return;
    const setting=normalize(name,spec);
    const id=sha(JSON.stringify([file,name,setting,meta]));
    entries.add(key(file)+'|'+name);remaining--;
    settings.set(id,setting);
    found.push({name,from,id,file,...describe(setting),...meta});
  }
  function configFile(folder){
    for(const filename of ['mcp.json','.mcp.json','mcp-config.json','mcp_config.json','mcp-example.json','mcp-servers.json']){
      const file=join(folder,filename),data=json(file);
      const group=data?.mcpServers??data?.servers??data?.mcp_servers??data?.externalMcpServers;
      if(!group||typeof group!=='object'||Array.isArray(group))continue;
      for(const [name,value] of Object.entries(group).slice(0,100)){
        if(!validName(name))continue;
        try{
          const s=normalize(name,value);
          if(s.command&&!s.cwd)s.cwd=folder;
          // Prefer an explicit launch recipe over an inferred npm command, keeping its flags.
          const js=s.args?.find(a=>/\.[cm]?js$/i.test(a)&&!a.startsWith('-'));
          const target=js&&path.resolve(s.cwd,js);
          const script=target&&local(target)&&within(target,folder)&&plain(target)?real(target):'';
          const meta={disabled:value.disabled===true||value.enabled===false};
          if(script&&within(script,folder)){
            scripts.add(key(script));
            meta.entry=script;
            for(let d=path.dirname(script);within(d,folder);d=path.dirname(d)){
              const pkg=json(join(d,'package.json'));
              if(pkg?.version){meta.version=version(pkg.version);break}
              if(d===path.dirname(d))break;
            }
          }
          emit(name,s,'目录配置',file,meta);
        }catch(e){
          if(e instanceof UserError && remaining>0){remaining--;found.push({name,from:'目录配置',file,problem:e.message})}
        }
      }
    }
  }
  // Only the stdio part of a Cage host manifest is portable. Never activate
  // extensions, install dependencies, load an icon, or infer secret settings.
  function hostManifest(folder){
    const file=join(folder,'plugin.json'),pkg=json(file);
    if(!pkg||!validName(pkg.name)||!(pkg.kind==='host'||(!pkg.kind&&pkg.engines?.cage)))return;
    const from='Cage 主机插件',spec=pkg.contributes;
    const servers=Array.isArray(spec?.mcpServers)?spec.mcpServers:
      Array.isArray(pkg.command)?[{id:'main',command:pkg.command}]:[];
    const platform=WIN?'windows':process.platform;
    for(const row of servers.slice(0,50)){
      if(!remaining)return;
      const name=servers.length===1?pkg.name:cleanName(pkg.name+'-'+row?.id);
      if(!validName(name))continue;
      try{
        if(Array.isArray(pkg.platforms)&&pkg.platforms.length&&!pkg.platforms.includes(platform))
          throw new UserError('清单未声明支持当前操作系统。');
        if(spec?.settings?.length)throw new UserError('需要主机专属设置。请核对所需环境变量后手动配置。');
        if(!Array.isArray(row?.command)||!row.command.length||row.command.some(v=>typeof v!=='string'||/[\0\r\n]/.test(v)))
          throw new UserError('启动参数不完整，请手动配置。');
        let [command,...args]=row.command;
        if(/[\\/]/.test(command)){
          const target=path.resolve(folder,command);
          if(path.isAbsolute(command)||!within(target,folder)||!plain(target)||key(real(target))!==key(target))
            throw new UserError('相对入口必须是插件目录内的普通文件。');
          command=target;
        }
        const script=args.find(v=>/\.(?:[cm]?js|py|sh|ps1)$/i.test(v));
        const entry=script?path.resolve(folder,script):undefined;
        if(entry&&(!within(entry,folder)||!plain(entry)||key(real(entry))!==key(entry)))
          throw new UserError('插件脚本不存在或超出目录。');
        emit(name,{command,args,cwd:folder},from,file,{version:version(pkg.version),entry,host:true});
      }catch(e){
        if(e instanceof UserError){remaining--;found.push({name,from,file,problem:e.message})}
      }
    }
  }
  function npmPackage(folder){
    if(!dir(folder)||blocked(folder))return;
    const manifest=join(folder,'package.json'),pkg=json(manifest);
    if(typeof pkg?.name!=='string'||!pkg.bin)return;
    const name=pkg.name.split('/').pop();
    const bins=typeof pkg.bin==='string'?{[name]:pkg.bin}:pkg.bin;
    const preferred=Object.keys(bins).find(n=>marker.test(n))||(marker.test(pkg.name)?Object.keys(bins)[0]:null);
    if(!preferred||typeof bins[preferred]!=='string'||!/\.[cm]?js$/i.test(bins[preferred]))return;
    const file=path.resolve(folder,bins[preferred]);
    if(!within(file,folder)||!plain(file)||key(real(file))!==key(file)||scripts.has(key(file)))return;
    const alias=cleanName(preferred);
    if(!validName(alias))return;
    const flags=pkg.name==='chrome-devtools-mcp'?['--isolated','--no-usage-statistics','--no-performance-crux']:[];
    emit(alias,{command:process.execPath,args:[file,...flags],cwd:folder},'npm',manifest,{version:version(pkg.version),entry:file,inferred:true});
    scripts.add(key(file));
  }
  function modules(root){
    if(!dir(root)||seen.has('npm:'+key(root)))return;
    seen.add('npm:'+key(root));
    for(const n of list(root)){
      if(n.startsWith('@')){
        for(const child of list(join(root,n)))if(marker.test(n+'/'+child))npmPackage(join(root,n,child));
      }else if(marker.test(n))npmPackage(join(root,n));
    }
  }
  function site(packages,bin,source){
    if(!dir(packages)||!dir(bin)||seen.has('py:'+key(packages))||key(real(packages))!==key(packages))return;
    seen.add('py:'+key(packages));
    for(const n of list(packages,3000)){
      if(!n.endsWith('.dist-info'))continue;
      const file=join(packages,n,'entry_points.txt');
      const text=read(file).split(/^\s*\[console_scripts\]\s*$/mi)[1]?.split(/^\s*\[/m)[0];
      if(!text)continue;
      for(const [,name] of text.matchAll(/^\s*([\w.-]+)\s*=/gm)){
        if(!marker.test(name)||!validName(name)||/^mcp$/i.test(name))continue;
        const command=join(bin,name+(WIN?'.exe':''));
        if(!plain(command)||key(real(command))!==key(command))continue;
        emit(name,{command,args:[]},source,file,{version:version(n.slice(0,-10).split('-').pop()),entry:command,inferred:true});
      }
    }
  }
  function environment(root,source='pip'){
    if(!dir(root))return;
    if(WIN) {
      site(join(root,'Lib','site-packages'),join(root,'Scripts'),source);
      site(join(root,'site-packages'),join(root,'Scripts'),source);
    } else for(const v of list(join(root,'lib')).filter(n=>/^python\d+\.\d+$/.test(n))){
      for(const leaf of ['site-packages','dist-packages'])site(join(root,'lib',v,leaf),join(root,'bin'),source);
    }
  }
  function walk(root,depth){
    if(left<=0||!remaining||seen.has(key(root))||!dir(root)||blocked(root))return;
    seen.add(key(root));
    configFile(root);
    hostManifest(root);
    npmPackage(root);
    modules(join(root,'node_modules'));
    if(path.basename(root)==='node_modules'){modules(root);return}
    if(plain(join(root,'pyvenv.cfg'))||dir(join(root,'Scripts')))environment(root);
    for(const v of ['.venv','venv'])environment(join(root,v));
    if(depth>0)for(const n of list(root,350)){
      if(n.startsWith('.')||/^(node_modules|venv|__pycache__|\.git|dist|build|coverage|vendor|target|data|@eaDir)$/i.test(n))continue;
      walk(join(root,n),depth-1);
    }
  }
  function source(from,fn){
    const before=found.length;
    let status='已检查';
    try{fn()}catch(e){status=e instanceof UserError?e.message:'无法读取或解析'}
    sources.push({from,count:found.length-before,status});
  }
  // Prefer configured folders and explicit JSON over global defaults.
  for(const folder of folders)source(folder,()=>walk(checkedRoot(folder),2));
  if(automatic){
    source('安装位置旁的 MCP 目录',()=>{
      if(siblings===path.parse(siblings).root||blocked(siblings))return;
      for(const name of list(siblings,400))if(marker.test(name))walk(join(siblings,name),0);
    });
    source('npm 常用安装位置',()=>{
      const prefix=path.dirname(process.execPath);
      const roots=WIN?[join(prefix,'node_modules'),join(app||process.env.APPDATA||home,'npm','node_modules')]:
        [join(prefix,'../lib/node_modules'),'/opt/homebrew/lib/node_modules','/usr/local/lib/node_modules','/usr/lib/node_modules',join(home,'.npm-global/lib/node_modules')];
      const custom=process.env.npm_config_prefix||process.env.NPM_CONFIG_PREFIX;
      if(local(custom))roots.push(join(custom,WIN?'node_modules':'lib/node_modules'));
      for(const root of roots)modules(root);
    });
    source('pip / uv 常用安装位置',()=>{
      const tools=process.env.UV_TOOL_DIR||join(process.env.XDG_DATA_HOME||join(home,'.local','share'),'uv','tools');
      if(local(tools))for(const n of list(tools))environment(join(tools,n),'uv');
      if(WIN){
        for(const base of [join(app||process.env.APPDATA||home,'Python'),join(process.env.LOCALAPPDATA||home,'Programs','Python')])
          for(const n of list(base))if(/^Python[\d.]+$/i.test(n))environment(join(base,n));
      }else{
        for(const root of [join(home,'.local'),'/usr/local','/usr','/opt/homebrew'])environment(root);
        if(MAC)for(const v of list(join(home,'Library/Python')))environment(join(home,'Library/Python',v));
      }
      if(local(process.env.VIRTUAL_ENV))environment(process.env.VIRTUAL_ENV);
    });
  }
  if(limited||!remaining||left<=0)sources.push({from:'扫描范围',count:0,status:'已达读取上限，请改选更具体的目录。'});
  return {...result,folders};
}

// Discovery happens in a short-lived worker. Only a selected, freshly matched
// setting can cross back for import. The UI never receives credentials.
if(workerData?.toolOneInventory===true && parentPort){
  try{
    const {settings,...result}=inventory(workerData.options);
    const id=workerData.id;
    parentPort.postMessage(id?{item:result.found.find(f=>f.id===id),setting:settings.get(id)}:result);
  }catch(e){parentPort.postMessage({error:e instanceof UserError?e.message:'扫描未完成，请检查目录。'})}
}
let busy=false;
export async function runInventory(options={},id){
  if(busy)throw new UserError('扫描正在进行，请稍后再试。');
  busy=true;
  try{
    return await new Promise((resolve,reject)=>{
      const worker=new Worker(new URL(import.meta.url),{workerData:{toolOneInventory:true,options:{folders:scanFolders(),...options},id},execArgv:[]});
      const timeout=setTimeout(()=>{reject(new UserError('扫描超时，请缩小扫描范围。'));void worker.terminate()},15000);
      worker.once('message',r=>r.error?reject(new UserError(r.error)):resolve(r));
      worker.once('error',()=>reject(new UserError('扫描失败，请检查插件目录。')));
      worker.once('exit',()=>{clearTimeout(timeout);reject(new UserError('扫描进程已退出。'))});
    });
  }finally{busy=false}
}
